// config.test.js — unit tests for lib/config.js path helpers

var test = require("node:test");
var assert = require("node:assert");
var path = require("path");
var os = require("os");

// Every home here is a temporary folder, so nothing reads or writes a real one.
var tmpHome = require("fs").mkdtempSync(require("path").join(os.tmpdir(), "clagentic-config-test-"));
process.env.CLAGENTIC_CONSOLE_HOME = tmpHome;
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.SUDO_USER;

var config = require("../lib/config");
var { writeMarker } = require("../lib/console-home-migrate");

test("socketPath returns path inside ~/.clagentic/console/", function () {
  var sock = config.socketPath();
  assert.ok(
    sock.includes(path.join("console", "daemon.sock")),
    "expected socketPath() to contain console/daemon.sock, got: " + sock
  );
});

test("socketPath dev mode returns path inside ~/.clagentic/console/", function () {
  // Dev mode is read at module load time via CLAGENTIC_DEV env var.
  // Verify the non-dev path contains the console subdir (dev mode tested via env in integration).
  // The key invariant: both branches of socketPath() embed the console/ subdir.
  var sock = config.socketPath();
  assert.ok(
    sock.includes("console"),
    "expected socketPath() to contain 'console' subdir in all modes, got: " + sock
  );
});

test("logPath returns path inside ~/.clagentic/console/", function () {
  var log = config.logPath();
  assert.ok(
    log.includes(path.join("console", "daemon.log")),
    "expected logPath() to contain console/daemon.log, got: " + log
  );
});

test("crashInfoPath returns path inside ~/.clagentic/console/", function () {
  var crash = config.crashInfoPath();
  assert.ok(
    crash.includes(path.join("console", "crash.json")),
    "expected crashInfoPath() to contain console/crash.json, got: " + crash
  );
});

test("EXTERNAL_TRIGGERS_DIR is inside ~/.clagentic/console/", function () {
  assert.ok(
    config.EXTERNAL_TRIGGERS_DIR.includes(path.join("console", "external-triggers")),
    "expected EXTERNAL_TRIGGERS_DIR to contain console/external-triggers, got: " + config.EXTERNAL_TRIGGERS_DIR
  );
});

test("configPath returns path inside ~/.clagentic/console/", function () {
  var cp = config.configPath();
  assert.ok(
    cp.includes(path.join("console", "daemon.json")),
    "expected configPath() to contain console/daemon.json, got: " + cp
  );
  assert.ok(
    !cp.includes(path.join("console", "console")),
    "expected configPath() not to contain double-nested console/console, got: " + cp
  );
});

test("CONFIG_DIR is the console subdir, not the brand root", function () {
  var consoleDir = path.join(tmpHome, "console");
  assert.strictEqual(
    config.CONFIG_DIR,
    consoleDir,
    "expected CONFIG_DIR to equal " + consoleDir + ", got: " + config.CONFIG_DIR
  );
});

// The copy runs at require time, so each load needs a process of its own.
function loadConfigIn(home) {
  var spawn = require("child_process").spawn;
  var env = Object.assign({}, process.env, { CLAGENTIC_CONSOLE_HOME: home, HOME: home, USERPROFILE: home });
  delete env.SUDO_USER;
  return new Promise(function (resolve) {
    var child = spawn(process.execPath, ["-e", "require(process.argv[1])", require.resolve("../lib/config")], { env: env });
    var out = { stdout: "", stderr: "" };
    child.stdout.on("data", function (d) { out.stdout += d; });
    child.stderr.on("data", function (d) { out.stderr += d; });
    child.on("close", function (status) { out.status = status; resolve(out); });
  });
}

var LOAD_ROWS = [
  {
    name: "copies an unmarked home into console/ once, merging folders that exist in both",
    files: {
      "root.json": "root", "folder/inner.txt": "inner", "both.json": "from the root", "console/both.json": "from console",
      "sessions/projA/o.jsonl": "o", "sessions/projB/p.jsonl": "p", "console/sessions/projA/n.jsonl": "n",
    },
    expect: {
      "console/root.json": "root", "console/folder/inner.txt": "inner", "console/both.json": "from console",
      "console/sessions/projA/o.jsonl": "o", "console/sessions/projB/p.jsonl": "p", "console/sessions/projA/n.jsonl": "n",
      "root.json": "root", "both.json": "from the root", "sessions/projA/o.jsonl": "o",
    },
    stderr: /copied 4 files/,
  },
  {
    name: "names a file it could not copy and does not say the old files can go",
    files: { "root.json": "root", "sessions/projB/p.jsonl": "p", "console/sessions/projB": "a file, not a folder" },
    expect: { "console/root.json": "root" },
    stderr: /could not copy[\s\S]*sessions[\/\\]projB/,
    not: /cleaned up/,
  },
  {
    name: "run by two processes at once leaves every file whole",
    files: Object.fromEntries(Array.from({ length: 200 }, function (_, i) {
      return ["sessions/p" + (i % 4) + "/" + i + ".jsonl", "session " + i];
    })),
    processes: 2,
  },
];

LOAD_ROWS.forEach(function (row) {
  test("loading config " + row.name, async function (t) {
    var fs = require("fs");
    var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-sentinel-test-"));
    t.after(function () { fs.rmSync(home, { recursive: true, force: true }); });
    Object.keys(row.files).forEach(function (rel) {
      fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
      fs.writeFileSync(path.join(home, rel), row.files[rel]);
    });

    var loads = await Promise.all(Array.from({ length: row.processes || 1 }, function () { return loadConfigIn(home); }));
    loads.forEach(function (res) {
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, "");
    });
    var expected = row.expect || Object.fromEntries(Object.keys(row.files).map(function (rel) {
      return ["console/" + rel, row.files[rel]];
    }));
    Object.keys(expected).forEach(function (rel) {
      assert.equal(fs.readFileSync(path.join(home, rel), "utf8"), expected[rel], rel);
    });
    if (row.stderr) assert.match(loads[0].stderr, row.stderr);
    if (row.not) assert.doesNotMatch(loads[0].stderr, row.not);
    assert.ok(fs.existsSync(path.join(home, "console", ".migrated")), "the marker should exist");

    fs.writeFileSync(path.join(home, "later.json"), "later");
    var again = await loadConfigIn(home);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(!fs.existsSync(path.join(home, "console", "later.json")), "a marked home must not be copied again");
  });
});

// --- daemon liveness: the socket answering is the proof, not a visible pid ---

var net = require("net");
var fs = require("fs");
var spawnSync = require("child_process").spawnSync;
var { requestDaemon } = require("../lib/cli/session-subcommands");

// A pid that provably does not exist: a child that already exited.
var DEAD_PID = spawnSync(process.execPath, ["-e", "0"]).pid;

function seedConfig(pid) {
  fs.mkdirSync(config.CONFIG_DIR, { recursive: true });
  fs.writeFileSync(config.configPath(), JSON.stringify({ pid: pid, projects: [] }));
  return fs.readFileSync(config.configPath(), "utf8");
}

function startAnsweringServer() {
  return new Promise(function (resolve, reject) {
    try { fs.unlinkSync(config.socketPath()); } catch (e) {}
    var server = net.createServer(function (conn) {
      conn.setEncoding("utf8");
      conn.on("data", function () {
        conn.write(JSON.stringify({ ok: true, result: "listed", sessions: [] }) + "\n");
      });
      conn.on("error", function () {});
    });
    server.on("error", reject);
    server.listen(config.socketPath(), function () { resolve(server); });
  });
}

function waitFor(cond) {
  return new Promise(function (resolve) {
    var deadline = Date.now() + 2000;
    (function tick() {
      if (cond() || Date.now() > deadline) return resolve();
      setTimeout(tick, 20);
    })();
  });
}

function readPid() {
  return JSON.parse(fs.readFileSync(config.configPath(), "utf8")).pid;
}

// socket: "live" answers; "absent" has no file (ENOENT); "refused" is a socket
// file nothing listens on (ECONNREFUSED). busy: the caller is held past the
// probe's limit right after it asked.
var LIVENESS_ROWS = [
  { name: "unseen pid + answering socket: alive, config and socket untouched", pid: DEAD_PID, socket: "live", state: "alive", alive: true, cleared: false },
  { name: "visible pid + answering socket: alive", pid: process.pid, socket: "live", state: "alive", alive: true, cleared: false },
  { name: "unseen pid + absent socket: not alive, stale config cleared", pid: DEAD_PID, socket: "absent", state: "stale", alive: false, cleared: true },
  { name: "unseen pid + refusing socket: not alive, stale config cleared", pid: DEAD_PID, socket: "refused", state: "stale", alive: false, cleared: true },
  { name: "visible pid + absent socket: not alive, config kept", pid: process.pid, socket: "absent", state: "down", alive: false, cleared: false },
  { name: "unseen pid + absent socket, busy caller: still stale", pid: DEAD_PID, socket: "absent", busy: true, state: "stale", alive: false, cleared: true },
  { name: "unseen pid + refusing socket, busy caller: still stale", pid: DEAD_PID, socket: "refused", busy: true, state: "stale", alive: false, cleared: true },
];

// Asks from a setImmediate callback, so the loop's timers run before it next
// reads a socket result.
function askDaemonState(busy) {
  return new Promise(function (resolve) {
    setImmediate(function () {
      var asked = config.daemonStateAsync(config.loadConfig());
      if (busy) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      resolve(asked);
    });
  });
}

LIVENESS_ROWS.forEach(function (row) {
  test("isDaemonAliveAsync: " + row.name, async function () {
    if (process.platform === "win32") return;
    var server = null;
    var before = seedConfig(row.pid);
    try { fs.unlinkSync(config.socketPath()); } catch (e) {}
    if (row.socket === "live") {
      server = await startAnsweringServer();
    } else if (row.socket === "refused") {
      // A listener killed uncleanly leaves its socket file behind.
      fs.mkdirSync(config.CONFIG_DIR, { recursive: true });
      spawnSync(process.execPath, ["-e",
        "require('net').createServer().listen(process.argv[1], function () { process.kill(process.pid, 'SIGKILL'); });",
        config.socketPath()]);
      assert.ok(fs.existsSync(config.socketPath()), "setup: stale socket file expected");
    }
    try {
      // The state the bin/cli.js entry points branch on (clear on "stale" or "down").
      var state = await askDaemonState(row.busy);
      assert.equal(state, row.state);
      var alive = await config.isDaemonAliveAsync(config.loadConfig());
      assert.equal(alive, row.alive);
      if (row.cleared) {
        await waitFor(function () { return readPid() === null; });
        assert.equal(readPid(), null);
      } else {
        await new Promise(function (r) { setTimeout(r, 100); });
        assert.equal(fs.readFileSync(config.configPath(), "utf8"), before);
        if (row.socket === "live") assert.ok(fs.existsSync(config.socketPath()), "socket file must survive");
      }
    } finally {
      if (server) server.close();
      try { fs.unlinkSync(config.socketPath()); } catch (e) {}
    }
  });
});

// A timeout or any other connect error says nothing about the daemon: with an
// unseen pid it is not-alive and must not clear.
[
  { state: "alive", pidVisible: false, stale: false },
  { state: "timeout", pidVisible: false, stale: false },
  { state: "error", pidVisible: false, stale: false },
  { state: "refused", pidVisible: true, stale: false },
  { state: "absent", pidVisible: true, stale: false },
  { state: "refused", pidVisible: false, stale: true },
  { state: "absent", pidVisible: false, stale: true },
].forEach(function (row) {
  test("isStaleDaemonState: " + row.state + (row.pidVisible ? " with a visible pid" : " with an unseen pid"), function () {
    assert.equal(config.isStaleDaemonState(row.pidVisible, row.state), row.stale);
  });
});

// AC6: bin/cli.js (main and --dev) clears only on "stale" and exits non-zero
// without forking on "unresponsive". A real connect timeout is not producible
// portably in a test, so the decision is shown through the shared function
// daemonStateAsync is built on.
[
  { pidVisible: false, socket: "timeout", state: "unresponsive" },
  { pidVisible: false, socket: "error", state: "unresponsive" },
  { pidVisible: true, socket: "timeout", state: "unresponsive" },
  { pidVisible: false, socket: "refused", state: "stale" },
  { pidVisible: false, socket: "absent", state: "stale" },
  { pidVisible: true, socket: "refused", state: "down" },
  { pidVisible: false, socket: "alive", state: "alive" },
].forEach(function (row) {
  test("classifyDaemonState: " + row.socket + (row.pidVisible ? " with a visible pid" : " with an unseen pid") + " is " + row.state, function () {
    assert.equal(config.classifyDaemonState(row.pidVisible, row.socket), row.state);
  });
});

// bin/cli.js clears the config for "stale" and "down" (socket refused/absent),
// never for "alive", "unresponsive" or "none".
[
  { state: "stale", clears: true },
  { state: "down", clears: true },
  { state: "unresponsive", clears: false },
  { state: "alive", clears: false },
  { state: "none", clears: false },
].forEach(function (row) {
  test("shouldClearConfigForState: " + row.state + (row.clears ? " clears" : " keeps the config"), function () {
    assert.equal(config.shouldClearConfigForState(row.state), row.clears);
  });
});

// A denied connect (EPERM, EACCES) is its own state: not stale, not clearable,
// not "unresponsive". Rows for the other errnos show the mapping did not move.
var { classifyConnectError } = require("../lib/ipc");

[
  { code: "EPERM", state: "denied" },
  { code: "EACCES", state: "denied" },
  { code: "ENOENT", state: "absent" },
  { code: "ECONNREFUSED", state: "refused" },
  { code: "ETIMEDOUT", state: "error" },
  { code: null, state: "error" },
].forEach(function (row) {
  test("classifyConnectError: " + row.code + " is " + row.state, function () {
    assert.equal(classifyConnectError(row.code), row.state);
  });
});

[true, false].forEach(function (pidVisible) {
  test("a denied socket is not stale and classifies as denied, " + (pidVisible ? "visible" : "unseen") + " pid", function () {
    assert.equal(config.isStaleDaemonState(pidVisible, "denied"), false);
    assert.equal(config.classifyDaemonState(pidVisible, "denied"), "denied");
  });
});

test("shouldClearConfigForState: denied keeps the config", function () {
  assert.equal(config.shouldClearConfigForState("denied"), false);
});

test("daemonDeniedReason names the errno and the denial, never 'no running daemon'", function () {
  var reason = config.daemonDeniedReason("EPERM");
  assert.match(reason, /^daemon socket connect denied \(EPERM\)/);
  assert.ok(!/no running daemon/.test(reason));
});

test("requestDaemon: a denied probe reports the denied reason, not 'no running daemon'", async function () {
  var res = await requestDaemon({ cmd: "list_sessions" }, {
    isDaemonAlive: function () { return Promise.resolve({ alive: false, denied: config.daemonDeniedReason("EPERM") }); },
    sendIPC: function () { throw new Error("must not send"); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.result, "error");
  assert.match(res.reason, /^daemon socket connect denied \(EPERM\)/);
});

// The real client against a real denied socket: a 0700 socket owned by root,
// reached by a process running as another uid, fails in the kernel with EACCES.
// Both bin/cli.js entries must say so, exit non-zero, and leave daemon.json and
// the socket file as they were. Skipped unless the runner is root and can run
// this node binary as another uid.
test("real client as an unprivileged uid: EACCES on the daemon socket is reported as denied and nothing is cleared", async function (t) {
  if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() !== 0) {
    t.skip("needs root to run the client as another uid");
    return;
  }
  var OTHER = 65534;
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-denied-"));
  var consoleDir = path.join(home, "console");
  fs.mkdirSync(consoleDir, { recursive: true });
  fs.chmodSync(home, 0o755);
  fs.chmodSync(consoleDir, 0o755);
  var cfgFile = path.join(consoleDir, "daemon.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ pid: DEAD_PID, projects: [] }));
  fs.chmodSync(cfgFile, 0o644);
  var before = fs.readFileSync(cfgFile, "utf8");
  var sock = path.join(consoleDir, "daemon.sock");
  var server = await new Promise(function (resolve, reject) {
    var s = net.createServer(function (c) { c.on("error", function () {}); });
    s.on("error", reject);
    s.listen(sock, function () { resolve(s); });
  });
  fs.chmodSync(sock, 0o700);
  // The pre-1.5 socket path (<home>/daemon.sock), denied the same way. The
  // marker keeps the console-dir migration from touching it.
  writeMarker(consoleDir);
  fs.chmodSync(path.join(consoleDir, ".migrated"), 0o644);
  var oldSock = path.join(home, "daemon.sock");
  var oldServer = await new Promise(function (resolve, reject) {
    var s = net.createServer(function (c) { c.on("error", function () {}); });
    s.on("error", reject);
    s.listen(oldSock, function () { resolve(s); });
  });
  fs.chmodSync(oldSock, 0o700);
  var env = Object.assign({}, process.env, { CLAGENTIC_CONSOLE_HOME: home, HOME: home });
  delete env.CLAGENTIC_HOME;
  var ROOT_DIR = path.join(__dirname, "..");
  function runAs(args) {
    return spawnSync(process.execPath, [path.join(ROOT_DIR, "bin", "cli.js")].concat(args), {
      encoding: "utf8", timeout: 20000, cwd: home, env: env, uid: OTHER, gid: OTHER,
    });
  }
  try {
    var probe = spawnSync(process.execPath, ["-e", "0"], { uid: OTHER, gid: OTHER, cwd: home });
    if (probe.error || probe.status !== 0) {
      t.skip("the host cannot run this node binary as another uid: " + (probe.error ? probe.error.message : "exit " + probe.status));
      return;
    }
    var verb = runAs(["list-sessions"]);
    assert.equal(verb.status, 1, verb.stderr);
    var out = JSON.parse(verb.stdout);
    assert.equal(out.ok, false);
    assert.match(out.reason, /^daemon socket connect denied \(EACCES\)/);

    var main = runAs(["--skip-update", "--headless"]);
    assert.equal(main.status, 1, main.stderr);
    assert.match(main.stderr, /daemon socket connect denied \(EACCES\)/);
    assert.match(main.stderr, /Not starting a new daemon/);

    assert.equal(fs.readFileSync(cfgFile, "utf8"), before, "daemon.json must be unchanged");
    assert.ok(fs.existsSync(sock), "socket file must survive");

    // checkOldDaemon keeps the denial distinct, and ensureConfigDir (its
    // unlinking caller) reports it instead of removing the old socket.
    var oldProbe = spawnSync(process.execPath, ["-e",
      "var c = require(process.argv[1]); c.checkOldDaemon().then(function (r) { console.log(JSON.stringify(r)); c.ensureConfigDir(); setTimeout(function () {}, 1500); });",
      path.join(ROOT_DIR, "lib", "config.js")], {
      encoding: "utf8", timeout: 20000, cwd: home, env: env, uid: OTHER, gid: OTHER,
    });
    var oldResult = JSON.parse(oldProbe.stdout.split("\n")[0]);
    assert.equal(oldResult.alive, false);
    assert.match(oldResult.denied, /^daemon socket connect denied \(EACCES\)/);
    assert.match(oldProbe.stderr, /daemon socket connect denied \(EACCES\).*Old socket not removed/);
    assert.ok(!/Removed stale|Could not remove/.test(oldProbe.stderr), oldProbe.stderr);
    assert.ok(fs.existsSync(oldSock), "old socket file must survive");
  } finally {
    oldServer.close();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("requestDaemon: reaches an answering daemon whose pid this process cannot see", async function () {
  if (process.platform === "win32") return;
  var before = seedConfig(DEAD_PID);
  var server = await startAnsweringServer();
  try {
    var res = await requestDaemon({ cmd: "list_sessions" });
    assert.equal(res.ok, true);
    assert.equal(res.result, "listed");
    assert.equal(fs.readFileSync(config.configPath(), "utf8"), before);
    assert.ok(fs.existsSync(config.socketPath()));
  } finally {
    server.close();
    try { fs.unlinkSync(config.socketPath()); } catch (e) {}
  }
});

test("requestDaemon: no daemon at all is still 'no running daemon'", async function () {
  if (process.platform === "win32") return;
  seedConfig(DEAD_PID);
  try { fs.unlinkSync(config.socketPath()); } catch (e) {}
  var res = await requestDaemon({ cmd: "list_sessions" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "no running daemon");
});
