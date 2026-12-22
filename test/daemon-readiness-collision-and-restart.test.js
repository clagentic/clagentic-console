// Regression rows for daemon readiness in the test harnesses.
//
// Defect: each private waitForServer counted ANY HTTP response as "the daemon is
// up", so a foreign server that took a probed port between findFreePort() and
// the daemon's bind was read as the daemon, and a restart wait was satisfied by
// the first boot's still-answering server. Readiness is now the spawned
// daemon's own "[daemon] Listening on" line, then HTTP.
//
// Helper rows use stand-in child processes that print the daemon's log lines;
// fixture rows drive the real daemon through test/fixtures/daemon-harness.js.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var http = require("http");
var { spawn } = require("child_process");
var {
  waitForServer,
  boundedRequest,
  waitForDaemonListening,
  killAndWait,
  captureLog,
  startOnFreePort,
} = require("./helpers/daemon-readiness");
var { describeProcess } = require("./helpers/describe-process");
var { bootDaemon, pidAlive, waitForExit } = require("./fixtures/daemon-harness");
var { makeInstall } = require("./fixtures/install-fixture");
var { sendIPCCommand } = require("../lib/ipc");

function listenForeign() {
  return new Promise(function (resolve) {
    var srv = http.createServer(function (req, res) { res.writeHead(404); res.end("foreign"); });
    srv.listen(0, "127.0.0.1", function () { resolve(srv); });
  });
}

function closeServer(srv) {
  return new Promise(function (resolve) { srv.close(function () { resolve(); }); });
}

var REQUEST_MS = 10000; // below the fixture test's 60000 ms whole-test timeout

function get(port) {
  return boundedRequest("fixture GET / on the booted daemon", REQUEST_MS, {
    hostname: "127.0.0.1", port: port, path: "/",
  }).then(function (res) { return res.body; });
}

// A child that prints `lines` to stdout, then stays alive until killed.
function standIn(lines) {
  var script = "var l = " + JSON.stringify(lines) + "; l.forEach(function (x) { console.log(x); }); setInterval(function () {}, 1000);";
  var proc = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  var log = [];
  proc.stdout.on("data", function (c) { log.push(c.toString()); });
  return { proc: proc, getLog: function () { return log.join(""); } };
}

test("a foreign server answering HTTP on the port is a collision, not readiness", async function () {
  var foreign = await listenForeign();
  var port = foreign.address().port;
  var d = standIn(["[daemon] Port " + port + " in use, retrying (1/10)..."]);
  try {
    // The premise of the defect: an HTTP-only probe is satisfied by the foreign server.
    await waitForServer(port, 2000);
    await assert.rejects(
      waitForDaemonListening(d.proc, d.getLog, 5000),
      function (err) { assert.equal(err.portInUse, true, err.message); return true; }
    );
  } finally {
    await killAndWait(d.proc);
    await closeServer(foreign);
  }
});

test("a listen line from before fromOffset does not satisfy readiness", async function () {
  var d = standIn(["[daemon] Listening on http://127.0.0.1:1"]);
  try {
    await waitForDaemonListening(d.proc, d.getLog, 5000);
    var offset = d.getLog().length;
    await assert.rejects(
      waitForDaemonListening(d.proc, d.getLog, 600, { fromOffset: offset }),
      function (err) { assert.match(err.message, /never bound/); return true; }
    );
  } finally {
    await killAndWait(d.proc);
  }
});

test("tolerateInUse waits out the daemon's own retry until its listen line", async function () {
  var proc = spawn(process.execPath, ["-e",
    "console.log('[daemon] Port 1 in use, retrying (1/10)...'); setTimeout(function () { console.log('[daemon] Listening on http://127.0.0.1:1'); }, 300); setInterval(function () {}, 1000);"],
  { stdio: ["ignore", "pipe", "pipe"] });
  var log = [];
  proc.stdout.on("data", function (c) { log.push(c.toString()); });
  try {
    await waitForDaemonListening(proc, function () { return log.join(""); }, 5000, { tolerateInUse: true });
  } finally {
    await killAndWait(proc);
  }
});

test("a timeout says the daemon never bound; an exit says it exited; both carry the log", async function () {
  var silent = standIn(["booting"]);
  try {
    // Start the timeout only once the child has printed, so a slow node start
    // under host load cannot expire it before the log has content.
    var deadline = Date.now() + 30000;
    while (silent.getLog().indexOf("booting") === -1 && Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 20); });
    }
    assert.match(silent.getLog(), /booting/, "premise: the child printed before the timeout starts");
    await assert.rejects(
      waitForDaemonListening(silent.proc, silent.getLog, 500),
      function (err) {
        assert.match(err.message, /never bound/);
        assert.match(err.message, /within 500 ms/);
        assert.match(err.message, /booting/);
        assert.match(err.message, new RegExp("pid " + silent.proc.pid + ": alive"));
        if (fs.existsSync("/proc/self/stat")) {
          assert.match(err.message, /state: \S/);
          assert.match(err.message, /processor time: user \d+, system \d+ clock ticks/);
          assert.match(err.message, /loadavg: [\d.]+ [\d.]+ [\d.]+/);
        }
        ["cpu", "io", "memory"].forEach(function (kind) {
          assert.match(err.message, new RegExp("pressure/" + kind + ": (some |not available)"));
        });
        assert.match(err.message, /longest gap between two polls: \d+ ms/);
        return true;
      }
    );
  } finally {
    await killAndWait(silent.proc);
  }
  var proc = spawn(process.execPath, ["-e", "console.log('dying words'); process.exit(3);"], { stdio: ["ignore", "pipe", "pipe"] });
  var log = [];
  proc.stdout.on("data", function (c) { log.push(c.toString()); });
  await assert.rejects(
    waitForDaemonListening(proc, function () { return log.join(""); }, 5000),
    function (err) {
      assert.match(err.message, /exited with code 3/);
      return true;
    }
  );
});

test("a listen line still in the pipe when the time is up is shown, and the wait still fails", async function () {
  var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-late-line-"));
  var written = path.join(tmp, "written");
  var proc = spawn(process.execPath, ["-e",
    "process.stdin.once('data', function () { var fs = require('fs'); fs.writeSync(1, '[daemon] Listening on late\\n'); fs.writeFileSync(" +
    JSON.stringify(written) + ", ''); }); setInterval(function () {}, 1000);"], { stdio: ["pipe", "pipe", "pipe"] });
  var cap = captureLog(proc);
  try {
    var waiting = waitForDaemonListening(proc, cap.getLog, 100);
    proc.stdin.write("go\n");
    // Hold this process past the limit, until the line is in the pipe unread.
    var pause = new Int32Array(new SharedArrayBuffer(4));
    var called = Date.now();
    while ((!fs.existsSync(written) || Date.now() - called < 300) && Date.now() - called < 20000) {
      Atomics.wait(pause, 0, 0, 20);
    }
    await assert.rejects(waiting, function (err) {
      assert.match(err.message, /never bound/);
      assert.match(err.message, /Listening on late/);
      assert.ok(Number(/longest gap between two polls: (\d+) ms/.exec(err.message)[1]) >= 200, err.message);
      return true;
    });
  } finally {
    await killAndWait(proc);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a host without /proc, or without /proc/pressure, is described by naming what is not available", function () {
  var procRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-proc-"));
  try {
    var none = describeProcess(process.pid, { procRoot: procRoot });
    assert.match(none, new RegExp("pid " + process.pid + ": alive"));
    ["state", "processor time", "wait point \\(wchan\\)", "read/write counts", "loadavg", "pressure/cpu", "pressure/io", "pressure/memory"].forEach(function (name) {
      assert.match(none, new RegExp(name + ": not available \\(ENOENT\\)"));
    });
    fs.writeFileSync(path.join(procRoot, "loadavg"), "1.00 2.00 3.00 1/2 3\n");
    var noPressure = describeProcess(process.pid, { procRoot: procRoot });
    assert.match(noPressure, /loadavg: 1\.00 2\.00 3\.00/);
    assert.match(noPressure, /pressure\/io: not available/);
  } finally {
    fs.rmSync(procRoot, { recursive: true, force: true });
  }
});

test("startWhen starts the bound at the condition, not at the call", async function () {
  var proc = spawn(process.execPath, ["-e", "setTimeout(function () { console.log('late line'); }, 800); setInterval(function () {}, 1000);"], { stdio: ["ignore", "pipe", "pipe"] });
  var cap = captureLog(proc);
  try {
    await assert.rejects(
      waitForDaemonListening(proc, cap.getLog, 300, { startWhen: function () { return /late line/.test(cap.getLog()); } }),
      function (err) {
        assert.match(err.message, /never bound/);
        assert.match(err.message, /late line/, "the bound expired after the condition, with the line in the log");
        return true;
      }
    );
  } finally {
    await killAndWait(proc);
  }
});

test("a request to a server that accepts and never responds rejects naming its step and bound", async function () {
  var sockets = [];
  var silent = http.createServer(function () { /* accept, never respond */ });
  silent.on("connection", function (s) { sockets.push(s); });
  await new Promise(function (resolve) { silent.listen(0, "127.0.0.1", resolve); });
  var started = Date.now();
  try {
    await assert.rejects(
      boundedRequest("probe step", 300, { hostname: "127.0.0.1", port: silent.address().port, path: "/" }),
      function (err) {
        assert.match(err.message, /probe step/);
        assert.match(err.message, /300 ms/);
        return true;
      }
    );
    assert.ok(Date.now() - started < 3000, "rejects within the bound plus a small margin");
  } finally {
    sockets.forEach(function (s) { s.destroy(); });
    await closeServer(silent);
  }
});

test("fixture: a foreign server on the first probed port restarts the boot on a fresh port", { timeout: 60000 }, async function () {
  var foreign = await listenForeign();
  var foreignPort = foreign.address().port;
  var d = null;
  try {
    d = await bootDaemon({ findPort: function () { return Promise.resolve(foreignPort); } });
    assert.notEqual(d.port, foreignPort, "the daemon must not be reported on the foreign server's port");
    assert.notEqual(await get(d.port), "foreign", "the port the fixture reports must answer as the daemon");
    assert.match(d.journal(), /\[daemon\] Listening on /);
  } finally {
    if (d) await d.cleanup();
    await closeServer(foreign);
  }
});

test("fixture: the restart wait is not satisfied by the first boot's listen line or its still-answering server", { timeout: 60000 }, async function () {
  var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-restart-wait-"));
  var silentScript = path.join(tmp, "silent-daemon.js");
  fs.writeFileSync(silentScript, "setInterval(function () {}, 1000);\n");
  var d = await bootDaemon();
  var first = d.proc;
  try {
    assert.match(d.journal(), /\[daemon\] Listening on /, "premise: the first boot's listen line is in the journal");
    await assert.rejects(
      d.respawn(silentScript, 1500),
      function (err) { assert.match(err.message, /never bound/); return true; }
    );
  } finally {
    if (first.exitCode === null) {
      first.kill("SIGKILL");
      await new Promise(function (r) { first.once("exit", r); });
    }
    await d.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a killed collided attempt's late 'in use' output does not fail or restart the retry", { timeout: 30000 }, async function () {
  var attempts = [];
  var procs = [];
  var collided = "console.log('[daemon] Port 1 in use, retrying (1/10)...'); setInterval(function () {}, 1000);";
  var bound = "setTimeout(function () { console.log('[daemon] Listening on http://127.0.0.1:1'); }, 400); setInterval(function () {}, 1000);";
  function startOn() {
    var proc = spawn(process.execPath, ["-e", attempts.length === 0 ? collided : bound], { stdio: ["ignore", "pipe", "pipe"] });
    procs.push(proc);
    var cap = captureLog(proc);
    attempts.push(cap);
    if (attempts.length === 2) {
      // What killAndWait cannot rule out: the first attempt's stdout delivers
      // another 'in use' chunk after its exit was observed and the retry began.
      procs[0].stdout.emit("data", Buffer.from("[daemon] Port 1 in use, retrying (2/10)...\n"));
    }
    return waitForDaemonListening(proc, cap.getLog, 5000);
  }
  try {
    await startOnFreePort(startOn, function () { return procs[procs.length - 1]; }, 3);
    assert.equal(attempts.length, 2, "exactly one restart: the late line must not trigger another");
    assert.doesNotMatch(attempts[1].getLog(), /in use/, "the retry's log holds only its own output");
  } finally {
    await Promise.all(procs.map(killAndWait));
  }
});

// A script that records its pid and the home it was given, then never listens
// (hang) or exits at once (exit).
function recorderScript(dir, behavior) {
  var script = path.join(dir, behavior + "-daemon.js");
  fs.writeFileSync(script,
    "require('fs').writeFileSync(process.env.RECORD_FILE, JSON.stringify({ pid: process.pid, home: process.env.CLAGENTIC_CONSOLE_HOME }));\n" +
    (behavior === "hang" ? "setInterval(function () {}, 1000);\n" : "process.exit(1);\n"));
  return script;
}

// True once the recorder script has written a complete record. Used as startWhen
// so the short readiness bound counts from the script's first line, not from
// spawn, which a loaded host can delay past the bound.
function recordWritten(file) {
  return function () {
    try { JSON.parse(fs.readFileSync(file, "utf8")); return true; } catch (e) { return false; }
  };
}

["hang", "exit"].forEach(function (behavior) {
  test("fixture: a boot that rejects (" + behavior + ") leaves no child and no temp home", { timeout: 30000 }, async function () {
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-failed-boot-"));
    var record = path.join(tmp, "record.json");
    var script = recorderScript(tmp, behavior);
    var rec = null;
    try {
      await assert.rejects(
        bootDaemon({ script: script, readyMs: 1000, startWhen: recordWritten(record), env: { RECORD_FILE: record } }),
        behavior === "hang" ? /never bound/ : /exited with code 1/
      );
      rec = JSON.parse(fs.readFileSync(record, "utf8"));
      assert.equal(pidAlive(rec.pid), false, "the spawned child is dead");
      assert.equal(fs.existsSync(rec.home), false, "the temp home the boot created is removed");
    } finally {
      if (rec && pidAlive(rec.pid)) process.kill(rec.pid, "SIGKILL");
      if (rec) fs.rmSync(rec.home, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

test("fixture: a respawn that rejects leaves no child it spawned", { timeout: 60000 }, async function () {
  var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-failed-respawn-"));
  var record = path.join(tmp, "record.json");
  var script = recorderScript(tmp, "hang");
  var d = await bootDaemon({ env: { RECORD_FILE: record } });
  var first = d.proc;
  try {
    await assert.rejects(d.respawn(script, 1000, recordWritten(record)), /never bound/);
    var rec = JSON.parse(fs.readFileSync(record, "utf8"));
    assert.equal(pidAlive(rec.pid), false, "the restart's child is dead");
  } finally {
    if (first.exitCode === null) {
      first.kill("SIGKILL");
      await new Promise(function (r) { first.once("exit", r); });
    }
    await d.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The replacement an unsupervised daemon starts itself, replaced on disk after
// the old daemon loaded its own code: one that never answers, one that ends.
[
  { behavior: "stays silent", after: "setInterval(function () {}, 1000);\n", ended: false },
  { behavior: "has ended", after: "", ended: true },
].forEach(function (row) {
  test("fixture: the wait for a self-spawned replacement that " + row.behavior + " says how far it got", { timeout: 90000 }, async function () {
    var inst = makeInstall("a".repeat(40));
    var d = null;
    var successor = null;
    try {
      d = await bootDaemon({ script: inst.daemonScript });
      fs.writeFileSync(inst.daemonScript, "console.log('replacement got this far');\n" + row.after);
      d.expectSelfSpawn();
      assert.equal((await sendIPCCommand(d.sock, { cmd: "restart" })).ok, true);
      await waitForExit(d.proc, 20000);
      successor = d.successorPid();
      var logFile = path.join(d.consoleDir, "daemon.log");
      // The short limit below must not expire before the replacement has got where the row needs it.
      var deadline = Date.now() + 30000;
      while (Date.now() < deadline && !(fs.existsSync(logFile) && /got this far/.test(fs.readFileSync(logFile, "utf8")) &&
        (!row.ended || !pidAlive(successor)))) {
        await new Promise(function (r) { setTimeout(r, 50); });
      }
      await assert.rejects(d.waitForSuccessor(1000), function (err) {
        assert.match(err.message, /self-spawned daemon/);
        assert.match(err.message, /last answer from the socket: \{"ok":false,"error":"[^"]+/);
        assert.match(err.message, new RegExp("recorded pid: " + successor + "\n"));
        assert.match(err.message, new RegExp("pid " + successor + ": " + (row.ended ? "not alive" : "alive")));
        assert.match(err.message, /loadavg: /);
        assert.match(err.message, /replacement got this far/);
        if (!row.ended && fs.existsSync("/proc/self/stat")) assert.match(err.message, /state: [RSD]\n/);
        return true;
      });
      var home = d.home;
      await d.cleanup();
      d = null;
      assert.equal(pidAlive(successor), false, "cleanup stopped the replacement");
      assert.equal(fs.existsSync(home), false, "cleanup removed the home");
    } finally {
      if (d) await d.cleanup();
      inst.cleanup();
    }
  });
});

test("fixture: a daemon busy before its first loop turn still takes its socket", { timeout: 60000 }, async function () {
  var preload = path.join(__dirname, "fixtures", "busy-start.js");
  var d = await bootDaemon({
    env: { NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require " + JSON.stringify(preload)].filter(Boolean).join(" ") },
  });
  try {
    var status = await sendIPCCommand(d.sock, { cmd: "get_status" });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.pid, d.proc.pid);
    await d.waitForJournal(/\[busy-start\] holding/);
    assert.doesNotMatch(d.journal(), /Refusing to start/);
  } finally {
    await d.cleanup();
  }
});
