var pty;
try {
  pty = require("@lydell/node-pty");
} catch (e) {
  pty = null;
}

var childProcess = require("child_process");
var fs = require("fs");
var path = require("path");

var { buildUserEnv } = require("./build-user-env");
var { asUser } = require("./os-users");

var HOST = path.join(__dirname, "terminal-host.js");
// How long the shell of a process that ended by itself has before it is killed.
var ORPHAN_GRACE_MS = 500;
var STDERR_KEPT = 500;

/**
 * Starts a terminal. Answers null when the terminal library is missing, and
 * throws a refusal that is known before the start (see os-users asUser).
 *
 * The terminal it answers with has onData(cb), onExit(cb), write, resize and
 * kill. On Linux it is opened in a process of its own and is still opening when
 * this returns: what is written and the last size reach it in order.
 *
 * mayStart: asked once the shell is about to be started; false starts none.
 * A terminal opened in this process has started by then and does not ask.
 * onData gives, after the text, a function to call when the text is dealt with:
 * the shell's output is read only as fast as those calls come. Where the
 * terminal is opened in this process there is no such function.
 */
function createTerminal(cwd, cols, rows, osUserInfo, mayStart) {
  if (!pty) return null;

  // Determine shell: prefer target user's shell, then $SHELL, then platform default
  var shell = (osUserInfo && osUserInfo.shell)
    || process.env.SHELL
    || (process.platform === "win32" ? process.env.COMSPEC || "cmd.exe" : "/bin/sh");

  var spawnOpts = {
    name: "xterm-256color",
    cols: cols || 80,
    rows: rows || 24,
    cwd: cwd,
  };

  var command = shell;
  var args = osUserInfo ? ["-l"] : [];
  if (osUserInfo) {
    // A pty child keeps the daemon's supplementary groups when only uid/gid are
    // given, so the account's identity is set through the shared helper, which
    // starts it through setpriv whenever the groups would otherwise be wrong.
    var spec = asUser(osUserInfo, shell, args, { cwd: cwd }, { inheritsDaemonGroups: true });
    command = spec.command;
    args = spec.args;
    spawnOpts.env = spec.options.env;
    if (spec.options.uid !== undefined) {
      spawnOpts.uid = spec.options.uid;
      spawnOpts.gid = spec.options.gid;
    }
  } else {
    // Build a minimal, isolated environment (no daemon env leakage)
    spawnOpts.env = buildUserEnv(null);
  }

  if (process.platform !== "linux") return pty.spawn(command, args, spawnOpts);
  return openInHost({ file: command, args: args, options: spawnOpts }, mayStart);
}

// What the terminal's process itself needs to run, and nothing else: the
// shell's environment goes over the channel.
function hostEnv() {
  var env = {};
  ["PATH", "LD_LIBRARY_PATH"].forEach(function (key) {
    if (process.env[key]) env[key] = process.env[key];
  });
  return env;
}

// When the process `pid` was started, or null when there is none. With the pid
// it names one process, so a reused pid is not taken for it.
function startedAt(pid) {
  try {
    var stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ESRCH") throw e;
    return null;
  }
}

function killOrphan(pid, start) {
  function signal(name) {
    if (startedAt(pid) !== start) return;
    try {
      process.kill(pid, name);
    } catch (e) {
      if (e.code !== "ESRCH") console.error("[terminal] could not end a shell:", e.message);
    }
  }
  signal("SIGHUP");
  setTimeout(function () { signal("SIGKILL"); }, ORPHAN_GRACE_MS);
}

// A terminal held by a process of its own (terminal-host.js).
function openInHost(start, mayStart) {
  var dataListener = function () {};
  var exitListener = function () {};
  // What was typed before the shell was asked for; null from then on.
  var typed = [];
  var ended = false;
  var exited = false;
  var shellPid = null;
  var shellStart = null;
  var said = "";

  // detached: a signal to the console's process group is the console's to
  // handle; this process ends when the console closes the channel.
  var host = childProcess.spawn(process.execPath, [HOST], {
    cwd: "/",
    env: hostEnv(),
    detached: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });

  function send(message) {
    if (host.connected) host.send(message, function () {});
  }

  // An ended terminal does not keep the console running.
  function release() {
    host.unref();
    if (host.channel) host.channel.unref();
    if (host.stderr && host.stderr.unref) host.stderr.unref();
  }

  function finish(exitCode, signal) {
    if (exited) return;
    exited = true;
    typed = null;
    release();
    exitListener({ exitCode: exitCode, signal: signal });
  }

  function failed(reason) {
    console.error("[terminal] A terminal could not be opened: " + reason);
    if (!ended) dataListener("\r\nThe terminal could not be opened: " + reason + "\r\n");
    shellPid = null;
    finish(1);
  }

  var terminal = {
    get pid() { return shellPid; },
    onData: function (listener) { dataListener = listener; },
    onExit: function (listener) { exitListener = listener; },
    write: function (data) {
      if (ended || exited) return;
      var text = typeof data === "string" ? data : Buffer.from(data).toString();
      if (typed) typed.push(text);
      else send({ type: "write", data: text });
    },
    resize: function (cols, rows) {
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) throw new Error("A terminal size is two numbers");
      start.options.cols = cols;
      start.options.rows = rows;
      if (!typed) send({ type: "resize", cols: cols, rows: rows });
    },
    kill: function () {
      if (ended) return;
      ended = true;
      typed = null;
      send({ type: "end" });
      release();
    },
  };

  var HANDLERS = {
    ready: function () {
      if (ended) return;
      if (mayStart && !mayStart()) return terminal.kill();
      send({ type: "open", file: start.file, args: start.args, options: start.options });
      typed.forEach(function (text) { send({ type: "write", data: text }); });
      typed = null;
    },
    opened: function (message) {
      shellPid = message.pid;
      shellStart = startedAt(shellPid);
    },
    data: function (message) {
      if (ended) return;
      var length = message.data.length;
      dataListener(message.data, function () { send({ type: "taken", length: length }); });
    },
    exit: function (message) {
      shellPid = null;
      finish(message.exitCode, message.signal);
    },
    failed: function (message) { failed(message.reason); },
  };

  // First: a process that could not be started says so here, and may then have
  // no stderr to listen to.
  host.on("error", function (e) { failed(e.message); });
  host.on("message", function (message) { HANDLERS[message.type](message); });
  if (host.stderr) {
    host.stderr.on("data", function (chunk) {
      said = (said + chunk).slice(0, STDERR_KEPT);
    });
  }
  // "close" comes after everything the process sent has arrived.
  host.on("close", function (code, signal) {
    if (code === 0) return finish(null);
    if (shellPid !== null && shellStart !== null) killOrphan(shellPid, shellStart);
    if (exited) return;
    console.error("[terminal] The process of a terminal ended by itself (" +
      (signal ? "signal " + signal : "status " + code) + "); its shell is ended with it." +
      (said ? " It said: " + said.trim() : ""));
    finish(null);
  });

  return terminal;
}

module.exports = { createTerminal: createTerminal };
