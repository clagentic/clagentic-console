"use strict";
// The shared temp-home removal: a writer that is still running when a test
// thinks it is done must be waited for, never raced with, and a writer that
// does not stop must fail the test naming its pid.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { spawn } = require("child_process");

var { removeTempHome, pidAlive, startTimeOf, stillOwned, stopOwned } = require("./helpers/remove-temp-home");
var { TOKEN_ENV, newHarnessToken } = require("./fixtures/process-ownership");

// Decided once at load: tests that read another process's /proc entries cannot
// run where /proc is absent or unreadable (macOS).
var NO_PROC = (function () {
  try {
    fs.readdirSync("/proc");
    fs.readFileSync("/proc/self/environ");
    return false;
  } catch (e) {
    return "/proc is not readable on this platform";
  }
})();

// lib/store loads lib/config, which reads and may migrate files under the
// console home; keep that off the operator's real one.
var STORE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "console-remove-home-cfg-"));
process.env.CLAGENTIC_CONSOLE_HOME = STORE_HOME;
delete process.env.CLAGENTIC_HOME;
var { writeJsonAt } = require("../lib/store");

test.after(function () { fs.rmSync(STORE_HOME, { recursive: true, force: true }); });

var LATE_WRITER = [
  "var fs = require('fs'); var home = process.argv[1];",
  "setTimeout(function () {",
  "  fs.mkdirSync(home + '/console/late', { recursive: true });",
  "  fs.writeFileSync(home + '/console/late/state.json', '{}');",
  "}, 300);",
].join("\n");

function makeHome() {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "console-remove-home-"));
  fs.mkdirSync(path.join(home, "console"), { recursive: true });
  return home;
}

// Polls until the condition holds or the bound passes; resolves its last value.
async function waitFor(condition, ms) {
  var end = Date.now() + ms;
  while (!condition() && Date.now() < end) {
    await new Promise(function (resolve) { setTimeout(resolve, 20); });
  }
  return condition();
}

function lateWriter(home) {
  return spawn(process.execPath, ["-e", LATE_WRITER, home], { stdio: "ignore" });
}

test("a bare removal races a writer that finishes after it: the home comes back", async function () {
  var home = makeHome();
  var child = lateWriter(home);
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.equal(fs.existsSync(home), false, "the bare removal itself succeeded");
    await new Promise(function (resolve) { child.once("exit", resolve); });
    assert.equal(fs.existsSync(home), true, "the late write recreated the removed home");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("removeTempHome waits for a child that writes late, then leaves the home gone", async function () {
  var home = makeHome();
  var child = lateWriter(home);
  await removeTempHome(home, { children: [child] });
  assert.equal(child.exitCode, 0, "the child finished its write before the removal");
  assert.equal(fs.existsSync(home), false);
});

test("removeTempHome waits for a bare pid to exit", async function () {
  var home = makeHome();
  var child = lateWriter(home);
  await removeTempHome(home, { children: [child.pid] });
  assert.equal(fs.existsSync(home), false);
});

test("removeTempHome fails naming the pid of a child that outlives the bound", async function () {
  var home = makeHome();
  var child = spawn(process.execPath, ["-e", "setInterval(function () {}, 1000)"], { stdio: "ignore" });
  try {
    await assert.rejects(removeTempHome(home, { children: [child], waitMs: 200 }), function (err) {
      assert.ok(err.message.indexOf("pid " + child.pid) !== -1, "names the pid: " + err.message);
      return true;
    });
  } finally {
    child.kill("SIGKILL");
    await new Promise(function (resolve) { child.once("exit", resolve); });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A launcher that starts a detached writer and exits at once: the writer is
// re-parented, as the claude process a daemon started is when the daemon exits
// first, so the test has no handle to it. Only its environment ties it back.
// A removal can land between its two steps; it then goes on at the next tick,
// as a program does that makes its folder again.
var ORPHAN_WRITER = [
  "var fs = require('fs'); var home = process.argv[1];",
  "setInterval(function () {",
  "  try {",
  "    fs.mkdirSync(home + '/console', { recursive: true });",
  "    fs.writeFileSync(home + '/console/state.json', String(Date.now()));",
  "  } catch (e) {",
  "    if (e.code !== 'ENOENT') throw e;",
  "  }",
  "}, 10);",
].join("\n");

var ORPHAN_LAUNCHER = [
  "var cp = require('child_process');",
  "var writer = " + JSON.stringify(ORPHAN_WRITER) + ";",
  "var w = cp.spawn(process.execPath, ['-e', writer, process.argv[1]], { detached: true, stdio: 'ignore' });",
  "w.unref();",
  "process.stdout.write(String(w.pid));",
].join("\n");

test("the stand-in writer goes on when its folder is removed between its two steps", async function () {
  var home = makeHome();
  var forced = [
    "var real = require('fs').mkdirSync; var once = true;",
    "require('fs').mkdirSync = function (dir, opts) {",
    "  real(dir, opts);",
    "  if (once) { once = false; require('fs').rmSync(dir, { recursive: true, force: true }); }",
    "};",
  ].join("\n");
  var child = spawn(process.execPath, ["-e", forced + "\n" + ORPHAN_WRITER, home], { stdio: "ignore" });
  var exited = new Promise(function (resolve) { child.once("exit", resolve); });
  try {
    assert.equal(await waitFor(function () { return fs.existsSync(path.join(home, "console", "state.json")); }, 15000), true,
      "it wrote after the removal");
  } finally {
    child.kill("SIGKILL");
    await exited;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("removeTempHome stops an orphaned writer that carries the harness token", { skip: NO_PROC }, async function () {
  var home = makeHome();
  var token = newHarnessToken();
  var env = Object.assign({}, process.env);
  env[TOKEN_ENV] = token;
  var launcher = spawn(process.execPath, ["-e", ORPHAN_LAUNCHER, home], { env: env, stdio: ["ignore", "pipe", "ignore"] });
  var out = "";
  launcher.stdout.on("data", function (c) { out += c; });
  await new Promise(function (resolve) { launcher.once("exit", resolve); });
  var orphan = Number(out);
  assert.ok(orphan > 1, "the launcher reported the writer's pid: " + out);
  // Wait for the writer's first write instead of a fixed delay: under load a
  // node process can take longer than any fixed delay to boot, and a bare
  // removal made before it runs wins, so the "loses to the writer" premise
  // below would not hold.
  assert.equal(await waitFor(function () { return fs.existsSync(path.join(home, "console", "state.json")); }, 15000), true,
    "the orphaned writer started writing");
  try {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (e) {
    assert.equal(e.code, "ENOTEMPTY");
  }
  // The writer rewrites every 10 ms when scheduled; a starved one needs time.
  assert.equal(await waitFor(function () { return fs.existsSync(home); }, 15000), true, "a bare removal loses to the live writer");

  await removeTempHome(home, { token: token });
  assert.equal(pidAlive(orphan), false, "the orphaned writer was stopped");
  await new Promise(function (resolve) { setTimeout(resolve, 100); });
  assert.equal(fs.existsSync(home), false, "and nothing recreated the home");
});

test("removeTempHome lets an in-flight store write finish instead of racing it", async function () {
  var home = makeHome();
  var write = writeJsonAt(path.join(home, "console", "loops", "state.json"), { a: 1 });
  await removeTempHome(home);
  await write;
  // Give any chain step that escaped the wait a turn to recreate the home.
  await new Promise(function (resolve) { setTimeout(resolve, 100); });
  assert.equal(fs.existsSync(home), false);
});

// --- writers that start their write from a timer ---

// The drain sees fs requests that exist; a timer that has not fired has none.
function timerWriter(home, delayMs) {
  var timer = setTimeout(function () {
    writeJsonAt(path.join(home, "console", "late.json"), { a: 1 }).catch(function () {});
  }, delayMs);
  return { cancel: function () { clearTimeout(timer); } };
}

test("removeTempHome cannot see a timer-scheduled write: the caller must quiesce it (the contract's limit)", async function () {
  var home = makeHome();
  var writer = timerWriter(home, 150);
  try {
    await removeTempHome(home);
    assert.equal(fs.existsSync(home), false, "gone when the helper returns");
    await new Promise(function (resolve) { setTimeout(resolve, 400); });
    assert.equal(fs.existsSync(home), true, "the unquiesced timer wrote after the helper returned");
  } finally {
    writer.cancel();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("removeTempHome runs the caller's quiesce first, so a timer-scheduled write never recreates the home", async function () {
  var home = makeHome();
  var writer = timerWriter(home, 150);
  var order = [];
  await removeTempHome(home, {
    quiesce: function () { order.push("quiesce"); writer.cancel(); },
  });
  order.push("returned");
  await new Promise(function (resolve) { setTimeout(resolve, 400); });
  assert.deepEqual(order, ["quiesce", "returned"]);
  assert.equal(fs.existsSync(home), false, "nothing recreated the home");
});

test("removeTempHome awaits an async quiesce and reports one that throws", async function () {
  var home = makeHome();
  var done = false;
  await removeTempHome(home, {
    quiesce: async function () { await new Promise(function (resolve) { setTimeout(resolve, 50); }); done = true; },
  });
  assert.equal(done, true);
  var home2 = makeHome();
  await assert.rejects(removeTempHome(home2, { quiesce: function () { throw new Error("close failed"); } }), /quiesce failed: close failed/);
  assert.equal(fs.existsSync(home2), false, "the home is still removed");
});

// --- a recycled pid is never signalled ---

test("stillOwned accepts the process it found and refuses a pid whose start time differs", { skip: NO_PROC }, async function () {
  var token = newHarnessToken();
  var env = Object.assign({}, process.env);
  env[TOKEN_ENV] = token;
  var child = spawn(process.execPath, ["-e", "setInterval(function () {}, 1000)"], { env: env, stdio: "ignore" });
  try {
    var start = startTimeOf(child.pid);
    assert.ok(start, "the start time is readable from /proc");
    assert.equal(stillOwned({ pid: child.pid, start: start }, token), true);
    assert.equal(stillOwned({ pid: child.pid, start: String(Number(start) + 1) }, token), false, "a different start time is another process");
    assert.equal(stillOwned({ pid: child.pid, start: null }, token), false, "an unverified start time is not owned");
    assert.equal(stillOwned({ pid: child.pid, start: start }, newHarnessToken()), false, "another token is not owned");
  } finally {
    child.kill("SIGKILL");
    await new Promise(function (resolve) { child.once("exit", resolve); });
  }
});

// The stop path itself, with the scan, identity check and signals faked so no
// real process is touched: a pid whose identity fails between SIGTERM and the
// SIGKILL step must never receive the SIGKILL.
// `aliveFn` defaults to the identity answer; a case passes its own to model a
// process that is still alive while its identity check already fails.
function fakeStop(ownedFn, aliveFn) {
  var signals = [];
  var t0 = Date.now();
  var io = {
    scan: function () { return { scanned: true, procs: [{ pid: 4242, start: "1" }] }; },
    owned: function () { return ownedFn(Date.now() - t0); },
    alive: function () { return (aliveFn || ownedFn)(Date.now() - t0); },
    startOf: function () { return "1"; },
    signal: function (pids, sig) { signals.push(sig + ":" + pids.join(",")); },
  };
  return { io: io, signals: signals };
}

test("stopOwned sends no SIGKILL to a pid that stopped being the owned process after SIGTERM", async function () {
  var fake = fakeStop(function (elapsed) { return elapsed < 30; });
  var survivors = await stopOwned("tok", 200, function () {}, fake.io);
  assert.deepEqual(survivors, []);
  assert.deepEqual(fake.signals, ["SIGTERM:4242"], "only SIGTERM; the recycled pid was not killed");
});

test("stopOwned escalates to SIGKILL for a pid that is still the owned process, and reports it if it survives", async function () {
  var fake = fakeStop(function () { return true; });
  var survivors = await stopOwned("tok", 100, function () {}, fake.io);
  assert.deepEqual(survivors, [4242]);
  assert.deepEqual(fake.signals, ["SIGTERM:4242", "SIGKILL:4242"]);
});

test("stopOwned keeps waiting while the pid is alive even though the identity check already fails", async function () {
  // An exiting process has released its memory, so its environ reads empty
  // (identity false) while kill(pid, 0) still succeeds.
  var fake = fakeStop(function () { return false; }, function (elapsed) { return elapsed < 80; });
  var t0 = Date.now();
  var survivors = await stopOwned("tok", 400, function () {}, fake.io);
  assert.deepEqual(survivors, []);
  assert.ok(Date.now() - t0 >= 80, "the wait lasted until the pid was gone");
  assert.deepEqual(fake.signals, ["SIGTERM:4242"], "no SIGKILL for a pid whose identity check fails");
});

test("stopOwned reports a pid that stays alive past the bound without ever SIGKILLing it when identity fails", async function () {
  var fake = fakeStop(function () { return false; }, function () { return true; });
  var survivors = await stopOwned("tok", 100, function () {}, fake.io);
  assert.deepEqual(survivors, [4242]);
  assert.deepEqual(fake.signals, ["SIGTERM:4242"]);
});

// The clock and the sleep are faked, so a loaded host is modelled exactly: the
// first sleep ends `stall` ms later, past the whole limit, with no real wait.
[
  { name: "a stalled sleep, still owned", stall: 1000, owned: true, signals: ["SIGTERM:4242", "SIGKILL:4242"], survivors: [4242] },
  { name: "a stalled sleep, gone one poll after SIGKILL", stall: 1000, owned: true, goesAfterKill: true, signals: ["SIGTERM:4242", "SIGKILL:4242"], survivors: [] },
  { name: "a stalled sleep, identity check fails", stall: 1000, owned: false, signals: ["SIGTERM:4242"], survivors: [4242] },
  { name: "no stall", stall: 0, owned: true, signals: ["SIGTERM:4242", "SIGKILL:4242"], survivors: [4242] },
].forEach(function (row) {
  test("stopOwned escalation and bound: " + row.name, async function (t) {
    var limit = 110; // not a multiple of the poll, so an overshoot shows
    var clock = 0;
    var stall = row.stall;
    var killedAt = null;
    var fake = fakeStop(
      function () { return row.owned; },
      function () { return !(row.goesAfterKill && killedAt !== null && clock > killedAt); }
    );
    var record = fake.io.signal;
    fake.io.signal = function (pids, sig) {
      if (sig === "SIGKILL") killedAt = clock;
      record(pids, sig);
    };
    t.mock.method(Date, "now", function () { return clock; });
    t.mock.method(global, "setTimeout", function (fn, ms) {
      clock += stall || ms;
      stall = 0;
      setImmediate(fn);
    });
    var survivors = await stopOwned("tok", limit, function () {}, fake.io);
    assert.deepEqual(fake.signals, row.signals);
    assert.deepEqual(survivors, row.survivors);
    assert.ok(clock <= row.stall + limit + 25, "bounded: " + clock);
  });
});

// --- no /proc ---

test("without /proc the helper still waits for listed children, skips the token scan and says so once", async function () {
  var home = makeHome();
  var child = lateWriter(home);
  var realReaddir = fs.readdirSync;
  var notices = [];
  fs.readdirSync = function (dir) {
    if (dir === "/proc") { var e = new Error("ENOENT: no such file or directory, scandir '/proc'"); e.code = "ENOENT"; throw e; }
    return realReaddir.apply(this, arguments);
  };
  try {
    await removeTempHome(home, { children: [child], token: newHarnessToken(), log: function (m) { notices.push(m); } });
  } finally {
    fs.readdirSync = realReaddir;
  }
  assert.equal(child.exitCode, 0, "the listed child was still waited for");
  assert.equal(fs.existsSync(home), false);
  assert.equal(notices.length, 1, "one notice: " + JSON.stringify(notices));
  assert.match(notices[0], /token scan skipped/);
});
