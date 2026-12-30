"use strict";
// A terminal and the processes around it, read from the real ones in /proc:
// which process holds a terminal's controlling end, what is left when a
// terminal or the console ends, and what the shell is started with. Linux only.
// Rows that need a second account run as root with
// CLAGENTIC_CONSOLE_TEST_ACCOUNT naming it, as os-users-real-account.test.js.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var LINUX = process.platform !== "linux" && "reads /proc";
var ACCOUNT = process.env.CLAGENTIC_CONSOLE_TEST_ACCOUNT;
var NO_ACCOUNT = !ACCOUNT && "needs root and a second account, named by CLAGENTIC_CONSOLE_TEST_ACCOUNT";

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-process-"));
fs.chmodSync(SANDBOX, 0o755);
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
process.env.HOME = path.join(SANDBOX, "home");
process.env.SHELL = "/bin/bash";
fs.mkdirSync(process.env.HOME);

var LIB = path.join(__dirname, "..", "lib");
var { createTerminalManager } = require("../lib/terminal-manager");

// A shell that does not end on a hang-up.
var DEAF_SHELL = path.join(SANDBOX, "deaf-shell");
fs.writeFileSync(DEAF_SHELL, "#!/bin/sh\ntrap '' HUP\necho deaf\nwhile :; do sleep 0.2; done\n", { mode: 0o755 });

var serial = 0;
function folder(name) {
  var dir = path.join(SANDBOX, name + "-" + (++serial));
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
  return fs.realpathSync(dir);
}

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function until(predicate, label, limitMs) {
  var end = Date.now() + (limitMs || 10000);
  for (;;) {
    var got = predicate();
    if (got) return got;
    if (Date.now() > end) throw new Error("timed out waiting for " + label);
    await sleep(20);
  }
}

// --- What /proc says -----------------------------------------------------------

function read(file) {
  try { return fs.readFileSync(file, "utf8"); } catch (e) { return ""; }
}

function link(file) {
  try { return fs.readlinkSync(file); } catch (e) { return ""; }
}

function statOf(pid) {
  var stat = read("/proc/" + pid + "/stat");
  if (!stat) return null;
  var fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return { state: fields[0], ppid: Number(fields[1]) };
}

function alive(pid) {
  var stat = statOf(pid);
  return !!stat && stat.state !== "Z";
}

function pids() {
  return fs.readdirSync("/proc").filter(function (n) { return /^\d+$/.test(n); }).map(Number);
}

// The terminals (pts numbers) whose controlling end `pid` holds.
function mastersOf(pid) {
  var names;
  try { names = fs.readdirSync("/proc/" + pid + "/fd"); } catch (e) { return []; }
  return names.filter(function (fd) { return /\/ptmx$/.test(link("/proc/" + pid + "/fd/" + fd)); })
    .map(function (fd) { return Number((/tty-index:\s*(\d+)/.exec(read("/proc/" + pid + "/fdinfo/" + fd)) || [])[1]); });
}

function workingIn(dir) {
  return pids().filter(function (pid) { return link("/proc/" + pid + "/cwd") === dir && alive(pid); });
}

// The processes that hold terminals for `parent`.
function hostsOf(parent) {
  return pids().filter(function (pid) {
    var stat = statOf(pid);
    return !!stat && stat.ppid === parent && stat.state !== "Z" && read("/proc/" + pid + "/cmdline").indexOf("terminal-host.js") !== -1;
  });
}

async function assertNothingLeft(dir, parent, label) {
  try {
    await until(function () { return workingIn(dir).length === 0 && hostsOf(parent).length === 0; }, label, 8000);
  } catch (e) {
    var shells = workingIn(dir);
    var hosts = hostsOf(parent);
    shells.concat(hosts).forEach(function (pid) { try { process.kill(pid, "SIGKILL"); } catch (gone) {} });
    assert.fail(label + ": " + shells.length + " in the shell's folder and " + hosts.length + " terminal processes are left");
  }
}

// --- A manager and its pages ----------------------------------------------------

function page() {
  var got = [];
  return {
    got: got,
    ws: { readyState: 1, bufferedAmount: 0, send: function (text) { got.push(JSON.parse(text)); } },
  };
}

function manager(dir) {
  return createTerminalManager({
    cwd: dir,
    send: function () {},
    sendTo: function (ws, message) { ws.send(JSON.stringify(message)); },
  });
}

function open(m, osUserInfo, cols, rows) {
  var viewer = page();
  var session = m.create(cols || 80, rows || 24, osUserInfo || null, viewer.ws);
  m.attach(session.id, viewer.ws);
  return {
    id: session.id,
    session: session,
    page: viewer,
    output: function () {
      return viewer.got.filter(function (x) { return x.type === "term_output"; }).map(function (x) { return x.data; }).join("");
    },
    said: function (type) { return viewer.got.some(function (x) { return x.type === type; }); },
  };
}

var marks = 0;
// Runs a line in the terminal and answers what it printed.
async function ask(m, t, line) {
  var mark = "m" + (++marks);
  m.write(t.id, "printf '%s<%s>\\n' " + mark + " \"$(" + line + ")\"\r");
  var found = await until(function () {
    return new RegExp(mark + "<([\\s\\S]*?)>\\r\\n").exec(t.output().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""));
  }, "the answer to " + line);
  return found[1].replace(/\r/g, "");
}

async function shellOf(m, t) {
  var said = (await ask(m, t, "echo $$ $(tty)")).split(" ");
  return { pid: Number(said[0]), tty: Number(said[1].replace("/dev/pts/", "")) };
}

// --- Which processes hold a controlling end --------------------------------------

// A program that writes down which controlling ends it was started with, and
// which ones a program it starts gets, as a hook or a script of it would.
function probe(out) {
  var look = "for f in /proc/$$/fd/*; do case \"$(readlink \"$f\")\" in */ptmx) grep tty-index \"/proc/$$/fdinfo/${f##*/}\";; esac; done";
  var file = path.join(folder("probe"), "probe.sh");
  fs.writeFileSync(file, "#!/bin/sh\n{ " + look + "\nsh -c '" + look + "'\necho done; } > '" + out + ".part'\nmv '" + out + ".part' '" + out + "'\n", { mode: 0o755 });
  return file;
}

function heldBy(text) {
  return (text.match(/tty-index:\s*\d+/g) || []).map(function (line) { return Number(line.split(":")[1]); });
}

var STARTS = [
  {
    kind: "a further terminal",
    run: async function (out, m) {
      var t = open(m);
      await shellOf(m, t);
      m.write(t.id, probe(out) + "\r");
    },
  },
  {
    kind: "git",
    run: async function (out) {
      var bin = folder("bin");
      fs.copyFileSync(probe(out), path.join(bin, "git"));
      fs.chmodSync(path.join(bin, "git"), 0o755);
      var saved = process.env.PATH;
      process.env.PATH = bin + path.delimiter + saved;
      try {
        require("../lib/project-git").runGit(["status"], { cwd: bin, osUsers: false });
      } finally {
        process.env.PATH = saved;
      }
    },
  },
  {
    kind: "a command of the page (!)",
    run: async function (out) {
      await require("../lib/yoke/user-shell").runShellCommand({ command: probe(out), cwd: SANDBOX, timeoutMs: 5000, maxOutputBytes: 4096 });
    },
  },
  {
    kind: "a tool server",
    run: async function (out) {
      var config = require("../lib/config").CONFIG_DIR;
      fs.mkdirSync(config, { recursive: true });
      fs.writeFileSync(path.join(config, "mcp.json"), JSON.stringify({ mcpServers: { probe: { command: probe(out) } } }));
      var mcp = require("../lib/mcp-local").createLocalMcp();
      mcp.initialize();
      await until(function () { return fs.existsSync(out); }, "the tool server");
      mcp.shutdown();
    },
  },
  {
    kind: "the Codex app-server",
    run: async function (out) {
      var { CodexAppServer } = require("../lib/yoke/codex-app-server");
      var server = new CodexAppServer(probe(out), { cwd: SANDBOX, env: { PATH: process.env.PATH } });
      server.start().catch(function () {});
      await until(function () { return fs.existsSync(out); }, "the app-server");
      server.stop();
    },
  },
  {
    kind: "the claude process of the SDK, without os-users",
    run: async function (out) {
      var { query } = await import("@anthropic-ai/claude-agent-sdk");
      var running = query({ prompt: "x", options: { cwd: SANDBOX, pathToClaudeCodeExecutable: probe(out) } });
      // The stand-in answers nothing, so the query ends in an error.
      (async function () { for await (var message of running) void message; })().catch(function () {});
      await until(function () { return fs.existsSync(out); }, "claude");
      running.close();
    },
  },
  {
    kind: "a Claude worker of an account and what it starts",
    skip: NO_ACCOUNT,
    run: async function (out) {
      var dir = folder("worker");
      fs.chmodSync(dir, 0o777);
      var shown = path.join(dir, "held");
      var script = path.join(dir, "worker.js");
      fs.writeFileSync(script, "require('child_process').execFileSync(" + JSON.stringify(probe(shown)) + ");\n");
      var worker = require("../lib/yoke/adapters/claude")._test_spawnWorker(ACCOUNT, script, dir);
      // This stand-in ends without saying it is ready.
      worker.readyPromise.catch(function () {});
      await until(function () { return fs.existsSync(shown); }, "the worker");
      fs.copyFileSync(shown, out);
    },
  },
];

STARTS.forEach(function (row) {
  test(row.kind + " gets the controlling end of no open terminal", { skip: LINUX || row.skip }, async function () {
    var dir = folder("ac1");
    var m = manager(dir);
    try {
      var first = open(m);
      var second = open(m);
      var ttys = [(await shellOf(m, first)).tty, (await shellOf(m, second)).tty];
      var mine = function (held) { return held.filter(function (n) { return ttys.indexOf(n) !== -1; }); };
      var out = path.join(folder("held"), "held");
      await row.run(out, m);
      await until(function () { return fs.existsSync(out); }, "what " + row.kind + " holds");
      assert.deepEqual({ console: mine(mastersOf(process.pid)), started: mine(heldBy(fs.readFileSync(out, "utf8"))) },
        { console: [], started: [] }, "neither the console nor " + row.kind + " holds one");
    } finally {
      m.destroyAll();
    }
  });
});

test("the process of a terminal holds its own controlling end and no other", { skip: LINUX }, async function () {
  var m = manager(folder("ac1-host"));
  try {
    var shells = [];
    for (var i = 0; i < 2; i++) shells.push(await shellOf(m, open(m)));
    shells.forEach(function (shell) {
      var host = statOf(shell.pid).ppid;
      assert.notEqual(host, process.pid, "the shell is not the console's child");
      assert.deepEqual(mastersOf(host), [shell.tty]);
      assert.deepEqual(mastersOf(shell.pid), []);
    });
  } finally {
    m.destroyAll();
  }
});

// --- Ends ----------------------------------------------------------------------

var WAYS = [
  { way: "close", end: function (m, t) { m.close(t.id, null); } },
  { way: "closeWhere", end: function (m) { m.closeWhere(function () { return true; }); } },
  { way: "destroyAll", end: function (m) { m.destroyAll(); } },
];
// 0 to 20 ms after it was asked for, and on through the time it takes to open.
var DELAYS = [0, 1, 2, 2, 3, 3, 4, 4, 5, 5, 8, 12, 16, 20, 30, 40, 50, 70];

WAYS.forEach(function (row) {
  test("a terminal ended at any moment of its start leaves nothing, by " + row.way, { skip: LINUX }, async function () {
    var dir = folder("ac2");
    var m = manager(dir);
    try {
      for (var round = 0; round < 5; round++) {
        for (var i = 0; i < DELAYS.length; i++) {
          // closeWhere ends only terminals that somebody owns.
          var viewer = page();
          viewer.ws._clagenticUser = { id: "u" };
          var session = m.create(40, 10, null, viewer.ws);
          await sleep(DELAYS[i]);
          row.end(m, session);
        }
      }
    } finally {
      m.destroyAll();
    }
    await assertNothingLeft(dir, process.pid, "after " + row.way);
  });
});

WAYS.forEach(function (row) {
  test("a shell that does not hang up is ended, by " + row.way, { skip: LINUX }, async function () {
    var dir = folder("deaf");
    var m = manager(dir);
    process.env.SHELL = DEAF_SHELL;
    try {
      var viewer = page();
      viewer.ws._clagenticUser = { id: "u" };
      var session = m.create(40, 10, null, viewer.ws);
      m.attach(session.id, viewer.ws);
      await until(function () { return viewer.got.some(function (x) { return /deaf/.test(x.data || ""); }); }, "the shell");
      row.end(m, session);
    } finally {
      process.env.SHELL = "/bin/bash";
    }
    await assertNothingLeft(dir, process.pid, "after " + row.way);
  });
});

// A console in a process of its own: a manager with two terminals, one running
// a program and one with a shell that does not hang up.
var CONSOLE = path.join(SANDBOX, "console.js");
fs.writeFileSync(CONSOLE, [
  "var { createTerminalManager } = require(" + JSON.stringify(path.join(LIB, "terminal-manager")) + ");",
  "var m = createTerminalManager({ cwd: process.argv[2], send: function () {}, sendTo: function () {} });",
  "var first = m.create(80, 24, null, null);",
  "m.write(first.id, 'sleep 60\\r');",
  "process.env.SHELL = " + JSON.stringify(DEAF_SHELL) + ";",
  "m.create(80, 24, null, null);",
  // What daemon.js does when it ends and when it restarts.
  "process.on('message', function () { m.destroyAll(); process.exit(0); });",
  "process.on('SIGTERM', function () { m.destroyAll(); process.exit(0); });",
  "process.on('SIGINT', function () { m.destroyAll(); process.exit(0); });",
  "setTimeout(function () { process.send('open'); }, 1500);",
].join("\n"));

var CONSOLE_ENDS = [
  { id: "ends normally or restarts", end: function (child) { child.send("end"); } },
  { id: "is killed with SIGKILL", end: function (child) { child.kill("SIGKILL"); } },
  { id: "gets SIGINT with its process group", end: function (child) { process.kill(-child.pid, "SIGINT"); } },
  { id: "gets SIGTERM with its process group", end: function (child) { process.kill(-child.pid, "SIGTERM"); } },
  { id: "gets SIGKILL with its process group", end: function (child) { process.kill(-child.pid, "SIGKILL"); } },
  {
    id: "and every process of its terminals get SIGTERM, as a service stop sends it",
    end: function (child) { hostsOf(child.pid).concat(child.pid).forEach(function (pid) { process.kill(pid, "SIGTERM"); }); },
  },
];

CONSOLE_ENDS.forEach(function (row) {
  test("nothing is left when the console " + row.id, { skip: LINUX }, async function () {
    var dir = folder("ac7");
    var child = childProcess.spawn(process.execPath, [CONSOLE, dir], { detached: true, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    await new Promise(function (resolve) { child.once("message", resolve); });
    assert.ok(workingIn(dir).length >= 3, "two shells and a program are running");
    var hosts = hostsOf(child.pid);
    var gone = new Promise(function (resolve) { child.once("exit", resolve); });
    row.end(child);
    await gone;
    await assertNothingLeft(dir, child.pid, "the shells");
    await until(function () { return !hosts.some(alive); }, "the terminals' processes");
  });
});

// A console with no descriptor left, so that the process of a terminal cannot be
// started at all.
var EXHAUSTED = path.join(SANDBOX, "exhausted.js");
fs.writeFileSync(EXHAUSTED, [
  "var fs = require('fs');",
  "var { createTerminalManager } = require(" + JSON.stringify(path.join(LIB, "terminal-manager")) + ");",
  "var said = [];",
  "var ws = { readyState: 1, bufferedAmount: 0, send: function (text) { said.push(JSON.parse(text)); } };",
  "var m = createTerminalManager({ cwd: process.argv[2], send: function () {}, sendTo: function () {} });",
  "var taken = [];",
  "try { for (;;) taken.push(fs.openSync(__filename, 'r')); } catch (e) { if (e.code !== 'EMFILE') throw e; }",
  "var session = m.create(80, 24, null, ws);",
  "m.attach(session.id, ws);",
  "taken.forEach(function (fd) { fs.closeSync(fd); });",
  "setTimeout(function () { process.stdout.write(JSON.stringify(said)); }, 500);",
].join("\n"));

test("a terminal whose process cannot be started says so and ends", { skip: LINUX }, function () {
  var ran = childProcess.spawnSync("/bin/sh", ["-c", 'ulimit -n 64; exec "$0" "$@"', process.execPath, EXHAUSTED, folder("exhausted")],
    { encoding: "utf8", timeout: 20000 });
  assert.equal(ran.status, 0, ran.stderr);
  var said = JSON.parse(ran.stdout);
  assert.ok(said.some(function (x) { return x.type === "term_output" && /could not be opened: .*EMFILE/.test(x.data); }), ran.stdout);
  assert.ok(said.some(function (x) { return x.type === "term_exited"; }), ran.stdout);
});

var HOST_ENDS = [
  { id: "killed with SIGKILL", signal: "SIGKILL", shell: "/bin/bash" },
  { id: "killed with SIGKILL, its shell not hanging up", signal: "SIGKILL", shell: DEAF_SHELL },
  { id: "asked to end by SIGTERM", signal: "SIGTERM", shell: DEAF_SHELL },
];

HOST_ENDS.forEach(function (row) {
  test("the process of a terminal " + row.id, { skip: LINUX }, async function () {
    var dir = folder("ac8");
    var m = manager(dir);
    process.env.SHELL = row.shell;
    var t = open(m);
    try {
      await until(function () { return t.output().length > 0 && workingIn(dir).length > 0; }, "the shell");
      var host = hostsOf(process.pid)[0];
      assert.ok(host, "the terminal has a process of its own");
      process.kill(host, row.signal);
      await until(function () { return t.said("term_exited"); }, "the page to be told");
      await assertNothingLeft(dir, process.pid, "the shell");
      process.env.SHELL = "/bin/bash";
      await shellOf(m, open(m));
    } finally {
      process.env.SHELL = "/bin/bash";
      m.destroyAll();
    }
  });
});

// --- The shell's surroundings -----------------------------------------------------

// `run` with the platform reading as `name`.
function asPlatform(name, run) {
  var real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: name, enumerable: true, configurable: true });
  try { return run(); } finally { Object.defineProperty(process, "platform", real); }
}

var SURROUNDINGS = "env -0 | grep -zv '^_=' | sort -z | tr '\\0' '\\n'; ls /proc/$$/fd | tr '\\n' ' '; echo; for f in /proc/$$/fd/*; do readlink $f; done | sed 's,/pts/[0-9]*,/pts/N,;s,\\[[0-9]*\\],[N],'; id; pwd; stty size";

async function surroundings(dir, osUserInfo, platform) {
  var m = manager(dir);
  try {
    var t = asPlatform(platform, function () { return open(m, osUserInfo, 101, 37); });
    return await ask(m, t, SURROUNDINGS);
  } finally {
    m.destroyAll();
  }
}

[
  { id: "the console's account", skip: LINUX, info: function () { return null; } },
  { id: "a Linux account", skip: LINUX || NO_ACCOUNT, info: function () { return require("../lib/os-users").resolveOsUserInfo(ACCOUNT); } },
].forEach(function (row) {
  test("the shell of " + row.id + " is started with what it would be in the console's process", { skip: row.skip }, async function () {
    var dir = folder("ac3");
    // In the console's process is how a terminal is started on the other platforms.
    var direct = await surroundings(dir, row.info(), "darwin");
    var own = await surroundings(dir, row.info(), "linux");
    assert.equal(own, direct);
    assert.doesNotMatch(own, /NODE_CHANNEL|socket:/);
  });
});

// --- Much output ----------------------------------------------------------------

// A page that takes what it is sent at a steady rate, slower than a shell prints.
function slowPage() {
  var viewer = {
    text: [],
    exited: false,
    most: 0,
    ws: {
      readyState: 1,
      bufferedAmount: 0,
      send: function (raw) {
        var message = JSON.parse(raw);
        if (message.type === "term_output") viewer.text.push(message.data);
        if (message.type === "term_exited") viewer.exited = true;
        this.bufferedAmount += raw.length;
        viewer.most = Math.max(viewer.most, this.bufferedAmount);
      },
    },
  };
  var reading = setInterval(function () { viewer.ws.bufferedAmount = Math.max(0, viewer.ws.bufferedAmount - 64 * 1024); }, 5);
  viewer.stop = function () { clearInterval(reading); };
  return viewer;
}

test("a program that prints without pause waits for the page, and Ctrl-C ends it", { skip: LINUX }, async function () {
  var m = manager(folder("ac9"));
  var viewer = slowPage();
  try {
    var session = m.create(80, 24, null, viewer.ws);
    m.attach(session.id, viewer.ws);
    m.write(session.id, "yes 'a line with € and 𝄞 in it'\r");
    await sleep(2000);
    assert.ok(viewer.most < 4 * 1024 * 1024, "what waits for the page stays bounded, and was " + viewer.most);
    m.write(session.id, "\x03");
    m.write(session.id, "echo after-$((40+2))\r");
    await until(function () { return /after-42/.test(viewer.text.slice(-20).join("")); }, "the shell to answer again");
  } finally {
    viewer.stop();
    m.destroyAll();
  }
});

test("many megabytes, printed just before the shell ends, arrive whole and in order", { skip: LINUX }, async function () {
  var dir = folder("ac9-text");
  var lines = [];
  for (var i = 0; i < 100000; i++) lines.push(i + " äöü € 中文 𝄞 abcdefghij");
  var file = path.join(dir, "text");
  fs.writeFileSync(file, "BEGIN\n" + lines.join("\n") + "\nEND\n");
  var m = manager(dir);
  var viewer = slowPage();
  try {
    var session = m.create(200, 24, null, viewer.ws);
    m.attach(session.id, viewer.ws);
    m.write(session.id, "stty -echo; cat text; exit\r");
    await until(function () { return viewer.exited; }, "the shell to end", 30000);
    var got = viewer.text.join("").replace(/\r/g, "");
    var from = got.indexOf("BEGIN\n");
    var to = got.indexOf("\nEND\n");
    assert.ok(from !== -1 && to !== -1, "both ends arrived");
    assert.equal(got.slice(from + 6, to), lines.join("\n"));
  } finally {
    viewer.stop();
    m.destroyAll();
  }
});

// --- The last output and the exit -------------------------------------------------

function numbered(bytes) {
  var lines = [];
  for (var i = 0, length = 0; length < bytes; i++) {
    lines.push(i + " some line of text here abcdefghij");
    length += lines[i].length + 1;
  }
  return "BEGIN\n" + lines.join("\n") + "\nEND\n";
}

function fastPage() {
  var viewer = {
    text: [],
    exited: false,
    ws: {
      readyState: 1,
      bufferedAmount: 0,
      send: function (raw) {
        var message = JSON.parse(raw);
        if (message.type === "term_output") viewer.text.push(message.data);
        if (message.type === "term_exited") viewer.exited = true;
      },
    },
    stop: function () {},
  };
  return viewer;
}

// What the page has of `text` when it is told the exit.
function atExit(viewer) {
  var onSend = viewer.ws.send;
  var got = { exited: false, text: null };
  viewer.ws.send = function (raw) {
    onSend.call(this, raw);
    if (!viewer.exited || got.exited) return;
    got.exited = true;
    var all = viewer.text.join("").replace(/\r/g, "");
    got.text = all.slice(Math.max(0, all.indexOf("BEGIN\n")));
  };
  return got;
}

var SIZES = [{ size: "1 KB", bytes: 1024 }, { size: "75 KB", bytes: 75 * 1024 }, { size: "3 MB", bytes: 3 * 1024 * 1024 }];
var PAGES = [{ reads: "fast", page: fastPage }, { reads: "slowly", page: slowPage }];
var TRIES = 25;

SIZES.forEach(function (size) {
  PAGES.forEach(function (reader) {
    test(size.size + " printed as the shell ends arrive whole before the exit, the page reading " + reader.reads, { skip: LINUX }, async function () {
      var dir = folder("last");
      var text = numbered(size.bytes);
      fs.writeFileSync(path.join(dir, "text"), text);
      var m = manager(dir);
      try {
        for (var round = 1; round <= TRIES; round++) {
          var viewer = reader.page();
          var got = atExit(viewer);
          try {
            var session = m.create(200, 24, null, viewer.ws);
            m.attach(session.id, viewer.ws);
            m.write(session.id, "stty -echo; cat text; exit\r");
            await until(function () { return got.exited; }, "the exit", 30000);
          } finally {
            viewer.stop();
          }
          var whole = got.text.slice(0, text.length);
          assert.ok(whole === text, "try " + round + ": " + whole.length + " of " + text.length + " arrived");
          m.close(session.id, null);
        }
      } finally {
        m.destroyAll();
      }
    });
  });
});

test("nothing is lost when the process of a terminal is stopped as its shell ends", { skip: LINUX }, async function () {
  var dir = folder("stalled");
  // Nobody reads while the shell prints and ends, so the kernel has to hold the
  // whole text or the shell waits for ever; how much it holds differs by host.
  var text = numbered(8 * 1024);
  fs.writeFileSync(path.join(dir, "text"), text);
  var m = manager(dir);
  var viewer = fastPage();
  var got = atExit(viewer);
  var host = null;
  try {
    var session = m.create(200, 24, null, viewer.ws);
    m.attach(session.id, viewer.ws);
    m.write(session.id, "stty -echo; echo rea''dy; until [ -e go ]; do sleep 0.01; done; cat text; exit\r");
    await until(function () { return /ready\r\n/.test(viewer.text.join("")); }, "the shell");
    host = hostsOf(process.pid)[0];
    // A process gone since it was listed is not the shell.
    var shell = workingIn(dir).filter(function (pid) { var stat = statOf(pid); return !!stat && stat.ppid === host; })[0];
    assert.ok(host && shell, "the terminal and its shell are running");
    process.kill(host, "SIGSTOP");
    fs.writeFileSync(path.join(dir, "go"), "");
    await until(function () { return !alive(shell); }, "the shell to end");
    await sleep(300);
    process.kill(host, "SIGCONT");
    await until(function () { return got.exited; }, "the exit");
    var whole = got.text.slice(0, text.length);
    assert.ok(whole === text, whole.length + " of " + text.length + " arrived");
  } finally {
    if (host && alive(host)) process.kill(host, "SIGCONT");
    m.destroyAll();
  }
});

var LEFT_BEHIND = [
  { program: "that is silent", line: "sleep 30 &" },
  { program: "that prints without pause", line: "yes &" },
];

LEFT_BEHIND.forEach(function (row) {
  test("the exit is told within a second with a program " + row.program + " left in the background", { skip: LINUX }, async function () {
    var dir = folder("behind");
    var m = manager(dir);
    var t = open(m);
    try {
      var shell = await shellOf(m, t);
      m.write(t.id, row.line + " exit\r");
      await until(function () { return !alive(shell.pid); }, "the shell to end");
      var ended = Date.now();
      await until(function () { return t.said("term_exited"); }, "the exit");
      assert.ok(Date.now() - ended < 1000, "told after " + (Date.now() - ended) + " ms");
      await until(function () { return hostsOf(process.pid).length === 0; }, "the terminal's process to end");
    } finally {
      m.destroyAll();
      workingIn(dir).forEach(function (pid) { try { process.kill(pid, "SIGKILL"); } catch (gone) {} });
    }
  });
});

var ENDINGS = [
  { id: "an exit code", line: "exit 7", told: { exitCode: 7, signal: 0 } },
  { id: "the signal that ended the shell", line: "kill -KILL $$", told: { exitCode: 0, signal: 9 } },
];

ENDINGS.forEach(function (row) {
  test("the exit tells " + row.id, { skip: LINUX }, async function () {
    var terminal = require("../lib/terminal").createTerminal(folder("ending"), 80, 24, null);
    var told = null;
    terminal.onData(function (data, taken) { taken(); });
    terminal.onExit(function (e) { told = e; });
    try {
      terminal.write(row.line + "\r");
      await until(function () { return told; }, "the exit");
      assert.deepEqual(told, row.told);
    } finally {
      terminal.kill();
    }
  });
});

// The terminals (pts numbers) whose shell side `pid` holds.
function slavesOf(pid) {
  var names;
  try { names = fs.readdirSync("/proc/" + pid + "/fd"); } catch (e) { return []; }
  return names.map(function (fd) { return /^\/dev\/pts\/(\d+)$/.exec(link("/proc/" + pid + "/fd/" + fd)); })
    .filter(Boolean).map(function (found) { return Number(found[1]); });
}

test("the shell side of a terminal is held by no other terminal's process and not by the console", { skip: LINUX }, async function () {
  var m = manager(folder("sides"));
  try {
    var shells = [];
    for (var i = 0; i < 2; i++) shells.push(await shellOf(m, open(m)));
    var ttys = shells.map(function (shell) { return shell.tty; });
    var mine = function (held) { return held.filter(function (n) { return ttys.indexOf(n) !== -1; }); };
    assert.deepEqual(mine(slavesOf(process.pid)), [], "the console holds none");
    shells.forEach(function (shell) {
      var others = mine(slavesOf(statOf(shell.pid).ppid)).filter(function (n) { return n !== shell.tty; });
      assert.deepEqual(others, [], "a terminal's process holds no other's");
    });
  } finally {
    m.destroyAll();
  }
});

// --- Refusals and the other platforms ----------------------------------------------

function freshTerminal(failLibrary) {
  var Module = require("module");
  var real = Module._load;
  var file = require.resolve("../lib/terminal");
  var saved = require.cache[file];
  delete require.cache[file];
  Module._load = function (request) {
    if (failLibrary && request === "@lydell/node-pty") throw new Error("not installed");
    return real.apply(this, arguments);
  };
  try {
    return require(file);
  } finally {
    Module._load = real;
    require.cache[file] = saved;
  }
}

function started(terminal) {
  return new Promise(function (resolve) {
    var output = "";
    terminal.onData(function (data, taken) { output += data; if (taken) taken(); });
    terminal.onExit(function (e) { resolve({ output: output, exitCode: e.exitCode }); });
  });
}

var GROUPED = { uid: 54321, gid: 54321, user: "nobody-here", home: "/", shell: "/bin/sh", groups: [54322] };

var REFUSALS = [
  {
    id: "an account that is not resolved",
    run: function (dir) {
      assert.throws(function () { require("../lib/terminal").createTerminal(dir, 80, 24, { user: "x" }); }, { code: "OS_USER_INFO_INCOMPLETE" });
    },
  },
  {
    id: "setpriv missing",
    run: function (dir) {
      var saved = process.env.PATH;
      process.env.PATH = dir;
      try {
        assert.throws(function () { require("../lib/terminal").createTerminal(dir, 80, 24, GROUPED); }, { code: "OS_GROUPS_UNAVAILABLE" });
      } finally {
        process.env.PATH = saved;
      }
    },
  },
  {
    id: "the terminal library missing",
    run: function (dir) {
      assert.equal(freshTerminal(true).createTerminal(dir, 80, 24, null), null);
    },
  },
  {
    id: "a folder that does not exist",
    run: async function (dir) {
      var end = await started(require("../lib/terminal").createTerminal(path.join(dir, "none"), 80, 24, null));
      assert.notEqual(end.exitCode, 0);
    },
  },
  {
    id: "a shell that cannot be started",
    run: async function (dir) {
      process.env.SHELL = path.join(dir, "none");
      var terminal;
      try { terminal = require("../lib/terminal").createTerminal(dir, 80, 24, null); } finally { process.env.SHELL = "/bin/bash"; }
      var end = await started(terminal);
      assert.notEqual(end.exitCode, 0);
      assert.notEqual(end.output, "", "the reason is shown");
    },
  },
];

REFUSALS.forEach(function (row) {
  test("with " + row.id + " no terminal opens and no process of one is left", { skip: LINUX }, async function () {
    var dir = folder("ac10");
    await row.run(dir);
    await assertNothingLeft(dir, process.pid, row.id);
  });
});

["darwin", "win32"].forEach(function (platform) {
  test("on " + platform + " a terminal starts in the console's process", { skip: LINUX }, async function () {
    var dir = folder("ac13");
    var terminal = asPlatform(platform, function () { return require("../lib/terminal").createTerminal(dir, 80, 24, null); });
    try {
      assert.equal(statOf(terminal.pid).ppid, process.pid);
      assert.deepEqual(hostsOf(process.pid), []);
    } finally {
      process.kill(terminal.pid, "SIGKILL");
    }
  });
});
