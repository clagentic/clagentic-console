/**
 * Every way a Clagentic: Console daemon can be shut down or restarted ends in
 * the same place: shutdownProjects() -> relay.destroyAll() -> project destroy().
 * Each case here boots a real daemon.js in a child process and drives one real
 * entry (OS signal, IPC command, or the admin WebSocket message the web UI
 * sends), then asserts the shutdown reached the session-reclaim announcer
 * (its one summary line is in the journal) and finished inside the 10 s
 * force-exit backstop.
 *
 * Not driven here, and why:
 *  - A live background agent needs a running claude child, which a test cannot
 *    start. The announcer's effect on such a session (marker, agent names,
 *    synchronous persist) is asserted in shutdown-reclaim-lr-8f12ca.test.js
 *    through the same relay.destroyAll() these entries call.
 *  - SIGHUP is registered on win32 only; uncaughtException cannot be injected
 *    into a child from outside. Both call the same gracefulShutdown() as the
 *    SIGTERM case below.
 *  - The IPC "update" command installs from npm. Its debug-mode branch (same
 *    gracefulShutdown call, no install) is driven instead.
 */

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var http = require("http");
var { spawn } = require("child_process");
var WebSocket = require("ws");
var { sendIPCCommand } = require("../lib/ipc");
var { unsupervisedEnv } = require("../lib/supervisor");
var childReap = require("../lib/child-reap");
var { bootDaemon: bootHarness, waitForJournalLine, waitForJournalEnd } =require("./fixtures/daemon-harness");
var { TOKEN_ENV, newHarnessToken, verifyOwnedPid } = require("./fixtures/process-ownership");
var { makeInstall } = require("./fixtures/install-fixture");
var { removeTempHome } = require("./helpers/remove-temp-home");
var {
  waitForServer,
  waitForDaemonListening,
  startOnFreePort,
} = require("./helpers/daemon-readiness");

var DAEMON_SCRIPT = path.resolve(__dirname, "..", "lib", "daemon.js");
var SETUP_CODE = "SHUTDOWNENTRY";
var SUMMARY = /\[session-reclaim\] Shutdown: 0 session\(s\) with background agents recorded as resumable, 0 could not be persisted/;
var SHUTDOWN_BUDGET_MS = 9000;
var EXIT_CLEAN = 0;
var EXIT_HANDOFF = 120;
var NO_RESTART_GRACE_MS = 3000;
var DAEMON_READY_MS = 20000;
var HTTP_READY_MS = 10000; // after the listen line, HTTP must answer promptly
var PORT_ATTEMPTS = 5;

function httpRequest(opts, body) {
  return new Promise(function (resolve, reject) {
    var req = http.request(opts, function (res) {
      var chunks = [];
      res.on("data", function (c) { chunks.push(c); });
      res.on("end", function () { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }); });
    });
    req.on("error", reject);
    req.setTimeout(2000, function () { req.destroy(new Error("request timeout")); });
    if (body) req.write(body);
    req.end();
  });
}

function waitForExit(proc, ms) {
  return new Promise(function (resolve, reject) {
    // A process killed by a signal has exitCode null and signalCode set, and its
    // "exit" event has already fired by the time a cleanup that awaited it returns.
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve(proc.exitCode);
    var timer = setTimeout(function () { reject(new Error("daemon did not exit within " + ms + " ms")); }, ms);
    proc.once("exit", function (code) { clearTimeout(timer); resolve(code); });
  });
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
  }
}

// Starts a daemon over a private home. Returns what a case needs to drive it
// and to clean up after it, including the detached successor a restart spawns.
async function bootDaemon(config, extraEnv) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-shutdown-"));
  var consoleDir = path.join(home, "console");
  var projectDir = path.join(home, "project");
  fs.mkdirSync(consoleDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(consoleDir, "users.json"), JSON.stringify({
    multiUser: true, setupCode: SETUP_CODE, users: [], invites: [], smtp: null,
  }, null, 2), { mode: 0o600 });

  var configPath = path.join(consoleDir, "daemon.json");
  var log = [];
  var port = null;
  var token = newHarnessToken();
  var env = Object.assign(unsupervisedEnv(), { CLAGENTIC_CONSOLE_HOME: home, HOME: home, USERPROFILE: home }, extraEnv || {});
  env[TOKEN_ENV] = token; // the detached successor inherits it; the reaper trusts nothing else
  var proc = null;
  // Readiness is the daemon's own listen line, then HTTP. A port taken between
  // the probe and the bind restarts the boot on a fresh port (bounded), so a
  // foreign server is never mistaken for the daemon.
  async function startOn(p) {
    port = p;
    log = [];
    fs.writeFileSync(configPath, JSON.stringify(Object.assign({
      port: port, host: "127.0.0.1", tls: false, debug: false,
      projects: [{ path: projectDir, slug: "entry-project", addedAt: Date.now(), visibility: "public" }],
    }, config || {}), null, 2), { mode: 0o600 });
    var mine = log;
    proc = spawn(process.execPath, [DAEMON_SCRIPT], {
      // HOME too: legacy-path reads (~/.clagentic, ~/.clagentic-rc, ~/clagentic-projects)
      // must not reach the operator's real home.
      // The test runner may itself run under a service unit; an inherited
      // supervisor variable would turn every restart case into a supervised one.
      env: env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout.on("data", function (d) { mine.push(d.toString()); });
    proc.stderr.on("data", function (d) { mine.push(d.toString()); });
    await waitForDaemonListening(proc, function () { return log.join(""); }, DAEMON_READY_MS);
    await waitForServer(port, HTTP_READY_MS);
  }
  await startOnFreePort(startOn, function () { return proc; }, PORT_ATTEMPTS);

  var d = {
    token: token,
    home: home,
    port: port,
    proc: proc,
    sock: path.join(consoleDir, "daemon.sock"),
    journal: function () { return log.join(""); },
    waitForJournal: function (pattern, o) { return waitForJournalLine(function () { return log.join(""); }, pattern, o); },
    waitForJournalEnd: function (ms) { return waitForJournalEnd(proc, ms); },
    // The pid a restart records for its successor, written before the parent exits.
    successorPid: function () { return readSuccessorPid(configPath, proc.pid); },
    // Admin session cookie, as the web UI holds it.
    adminCookie: async function () {
      var body = JSON.stringify({ setupCode: SETUP_CODE, username: "entryadmin", pin: "123456" });
      var res = await httpRequest({
        hostname: "127.0.0.1", port: port, path: "/auth/setup", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, body);
      assert.equal(res.status, 200, "admin setup: " + res.body.slice(0, 200));
      // users.json is written asynchronously; the next request reads it from disk.
      await new Promise(function (r) { setTimeout(r, 200); });
      return res.headers["set-cookie"][0].split(";")[0];
    },
    cleanup: function () { return reapDaemon(proc, home, configPath, token); },
  };
  return d;
}

// The pid a restart records for its successor, or null when the file names the
// daemon itself. Throws when the file cannot be read or parsed: a successor
// cannot be ruled out from a file that cannot be read.
function readSuccessorPid(configPath, ownPid) {
  var cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return cfg.pid && cfg.pid !== ownPid ? cfg.pid : null;
}

// Kills the spawned daemon and its detached successor and removes the temp
// home. When the successor cannot be established the daemon and the home are
// still cleaned up, then this rejects naming the daemon.json path, so a
// possibly-live successor fails the test instead of leaking silently.
async function reapDaemon(proc, home, configPath, token) {
  var successor = null;
  var unreadable = null;
  try {
    successor = readSuccessorPid(configPath, proc.pid);
  } catch (e) {
    unreadable = e;
  }
  if (proc.exitCode === null) signalPid(proc.pid, "SIGKILL");
  // daemon.json is data the test does not control: signal only a pid that is
  // verifiably this test's daemon.
  var unverified = null;
  var children = [proc];
  if (successor) {
    var verdict = verifyOwnedPid(successor, token);
    if (verdict.ok) {
      children.push(successor);
      signalPid(successor, "SIGTERM");
      await new Promise(function (r) { setTimeout(r, 1500); });
      signalPid(successor, "SIGKILL");
    } else if (fs.existsSync("/proc/" + successor)) {
      unverified = "pid " + successor + " recorded in " + configPath + " was not signalled: " + verdict.reason;
    }
  }
  // The daemon starts a claude process that can outlive it (re-parented, so
  // proc has no handle to it) and keeps writing ~/.claude.json under the home;
  // the helper stops what carries the token and waits for it before removing.
  var problems = [];
  try {
    await removeTempHome(home, { children: children, token: token });
  } catch (e) {
    problems.push(e.message);
  }
  if (unverified) problems.push(unverified);
  if (unreadable) {
    problems.push("could not establish the restart successor from " + configPath
      + " (a detached daemon may still be running): " + unreadable.message);
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
}

function openWs(d, cookie) {
  return new Promise(function (resolve, reject) {
    var ws = new WebSocket("ws://127.0.0.1:" + d.port + "/p/entry-project/ws", { headers: { Cookie: cookie } });
    var timer = setTimeout(function () { ws.terminate(); reject(new Error("websocket did not open")); }, 10000);
    ws.once("open", function () { clearTimeout(timer); resolve(ws); });
    ws.once("error", function (e) { clearTimeout(timer); reject(e); });
  });
}

async function sendWs(d, cookie, message) {
  var ws = await openWs(d, cookie);
  ws.send(JSON.stringify(message));
  return ws;
}

// --- A claude child must not outlive the daemon ---
// The stand-in carries the harness token (the SDK passes the daemon's
// environment on), catches SIGTERM and ignores the end of its stdin, so it
// leaves only if the daemon makes it. It lives in its own temp root, named by
// CLAUDE_CODE_PATH.
var HAVE_PROC = fs.existsSync("/proc/self/status");
var CHILD_GONE_BOUND_MS = 2000; // after the daemon's exit
var CHILD_POLL_MS = 50;
var CHILD_REPORT_OFFSETS_MS = [2500, 5000, 30000]; // report data once the bound was missed
var SIGTERM_MASK = 1 << 14; // SigCgt bit for signal 15
var STAND_IN_SOURCE = path.resolve(__dirname, "fixtures", "stand-in-claude.js");

function makeStandIn() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-standin-"));
  var file = path.join(dir, "claude");
  fs.copyFileSync(STAND_IN_SOURCE, file);
  fs.chmodSync(file, 0o755);
  return {
    path: file,
    seen: [],
    remove: function () { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

// The daemon creates its claude adapter only when `which claude` finds an
// install on PATH; CLAUDE_CODE_PATH alone is read later, to pick the binary.
// Where that lookup finds nothing (a CI runner without claude, or a lookup lost
// to its 3 s timeout under load) no adapter exists and no warmup runs: the
// journal then has no "[yoke] Adapter created" line. The stand-in's own
// directory therefore leads PATH too, and the case does not depend on what
// else the host has installed.
function standInEnv(standIn) {
  return {
    CLAUDE_CODE_PATH: standIn.path,
    PATH: path.dirname(standIn.path) + path.delimiter + (process.env.PATH || ""),
  };
}

function procStatus(pid) {
  var text;
  try { text = fs.readFileSync("/proc/" + pid + "/status", "utf8"); } catch (e) { return null; }
  function field(name) {
    var m = text.match(new RegExp("^" + name + ":\\s*(.*)$", "m"));
    return m ? m[1].trim() : "?";
  }
  return { pid: pid, ppid: field("PPid"), state: field("State"), sigCgt: field("SigCgt") };
}

var SDK_SESSION_FLAG = "--input-format"; // how the fixture tells an SDK session from a probe

// Live (not zombie) SDK-session processes that carry the harness token and run
// the stand-in. The daemon's vendor updater also runs CLAUDE_CODE_PATH, as
// --version and update probes, with the daemon's environment; a probe that is
// still starting matches the path and the token but is not a claude child of a
// session, so only an argument vector holding the session flag counts.
function standInPids(d, standIn) {
  var out = [];
  fs.readdirSync("/proc").forEach(function (name) {
    if (!/^\d+$/.test(name)) return;
    var pid = Number(name);
    var cmdline;
    try { cmdline = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8"); } catch (e) { return; }
    if (cmdline.indexOf(standIn.path) === -1) return;
    if (cmdline.split("\0").indexOf(SDK_SESSION_FLAG) === -1) return;
    if (!verifyOwnedPid(pid, d.token).ok) return;
    var st = procStatus(pid);
    if (st && st.state.charAt(0) !== "Z") out.push(pid);
  });
  return out;
}

// What a failed child assertion prints: each matched pid with its command line,
// so a stray match can be told from a session child without a daemon log.
function describePids(pids) {
  if (pids.length === 0) return "no matching process";
  return pids.map(function (pid) {
    var cmdline;
    try { cmdline = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0").join(" ").trim(); } catch (e) { cmdline = "(gone: " + e.code + ")"; }
    return "pid " + pid + ": " + cmdline;
  }).join("\n");
}

async function waitForStandIn(d, standIn) {
  var end = Date.now() + 15000;
  while (Date.now() < end) {
    var pids = standInPids(d, standIn);
    if (pids.length > 0) { standIn.seen = pids; return; }
    await new Promise(function (r) { setTimeout(r, 100); });
  }
  throw new Error("the warmup never started the stand-in claude; journal:\n" + d.journal().slice(-1500));
}

// Opens the project socket (the first connection starts the warmup child) and
// waits for the child to exist, so a later shutdown has something to reap.
async function openWithWarmupChild(d, standIn) {
  var ws = await openWs(d, await d.adminCookie());
  await waitForStandIn(d, standIn);
  return ws;
}

// After the daemon has exited (at exitedAt): watch the stand-in continuously
// through the whole bound and record when it actually disappeared. A leak that
// lasts only part of the bound, or ends just before it, is seen either way. When
// it is still there at the deadline, the failure message carries what it was
// doing (its state and whether it caught SIGTERM) and the offsets table.
async function assertChildGone(d, standIn, exitedAt) {
  var deadline = exitedAt + CHILD_GONE_BOUND_MS;
  var goneAfterMs = null;
  var deadlinePids = [];
  for (;;) {
    deadlinePids = standInPids(d, standIn);
    if (deadlinePids.length === 0) { goneAfterMs = Date.now() - exitedAt; break; }
    if (Date.now() >= deadline) break;
    await new Promise(function (r) { setTimeout(r, CHILD_POLL_MS); });
  }
  if (goneAfterMs !== null) return goneAfterMs;
  var rows = [];
  for (var i = 0; i < CHILD_REPORT_OFFSETS_MS.length; i++) {
    var wait = exitedAt + CHILD_REPORT_OFFSETS_MS[i] - Date.now();
    if (wait > 0) await new Promise(function (r) { setTimeout(r, wait); });
    var pids = standInPids(d, standIn);
    if (pids.length === 0) { rows.push("t=" + CHILD_REPORT_OFFSETS_MS[i] / 1000 + "s gone"); break; }
    pids.forEach(function (pid) {
      var st = procStatus(pid);
      if (!st) { rows.push("t=" + CHILD_REPORT_OFFSETS_MS[i] / 1000 + "s pid=" + pid + " gone"); return; }
      var caught = (parseInt(st.sigCgt, 16) & SIGTERM_MASK) !== 0;
      rows.push("t=" + CHILD_REPORT_OFFSETS_MS[i] / 1000 + "s pid=" + pid + " ppid=" + st.ppid +
        " State=" + st.state + " SigCgt=0x" + st.sigCgt + " SIGTERM-caught=" + caught);
    });
  }
  assert.fail("a claude child outlived the daemon by more than " + CHILD_GONE_BOUND_MS + " ms; later samples:\n" + rows.join("\n") +
    "\nmatched at the deadline:\n" + describePids(deadlinePids));
}

// One case: boot, run `drive`, then expect the daemon to exit with `expected`
// inside the backstop, the announcer's summary in the journal, and no forced exit.
// With opts.standIn the daemon runs against the stand-in claude, `drive` gets it
// as its second argument, and no stand-in process may remain after the exit.
function entryCase(name, expected, config, drive, opts) {
  var o = opts || {};
  var skip = o.standIn && !HAVE_PROC ? "needs /proc to find the claude child" : false;
  test(name, { timeout: o.standIn ? 90000 : 60000, skip: skip }, async function (t) {
    var standIn = o.standIn ? makeStandIn() : null;
    var d = await bootDaemon(config, standIn ? standInEnv(standIn) : o.env || null);
    try {
      var started = Date.now();
      // A drive that first has to set up (open a socket, wait for the child)
      // returns the moment it triggered the shutdown, so the budget counts from there.
      var triggeredAt = await drive(d, standIn);
      if (typeof triggeredAt === "number") started = triggeredAt;
      var code = await waitForExit(d.proc, 15000);
      var exitedAt = Date.now();
      var elapsed = exitedAt - started;
      assert.equal(code, expected, "exit code; journal:\n" + d.journal().slice(-1500));
      // Debug mode leaves the respawn to the dev watcher; every other handoff
      // spawns a detached successor that cleanup() can only reap if its pid is known.
      if (expected === EXIT_HANDOFF && !(config && config.debug)) {
        assert.ok(d.successorPid(), "a restart must record its successor pid; journal:\n" + d.journal().slice(-1500));
      }
      await d.waitForJournalEnd(); // the absence check below needs the whole journal
      await d.waitForJournal(SUMMARY);
      assert.doesNotMatch(d.journal(), /Forced exit/, "the announcer must not push the shutdown to the backstop");
      assert.ok(elapsed < SHUTDOWN_BUDGET_MS, "shutdown took " + elapsed + " ms");
      if (standIn) {
        var goneAfterMs = await assertChildGone(d, standIn, exitedAt);
        t.diagnostic("claude child gone " + goneAfterMs + " ms after the daemon exited");
      }
    } finally {
      await d.cleanup();
      if (standIn) standIn.remove();
    }
  });
}

entryCase("SIGTERM (systemd stop) reaches the announcer", EXIT_CLEAN, null, async function (d) {
  d.proc.kill("SIGTERM");
});

var RAISE = { NODE_OPTIONS: "--require " + path.join(__dirname, "fixtures", "throw-on-signal.js") };

entryCase("an error that no web request caused shuts the console down", EXIT_CLEAN, null, async function (d) {
  d.proc.kill("SIGHUP");
  await d.waitForJournal(/\[daemon\] Uncaught exception/);
}, { env: RAISE });

entryCase("SIGINT reaches the announcer", EXIT_CLEAN, null, async function (d) {
  d.proc.kill("SIGINT");
});

entryCase("IPC shutdown reaches the announcer", EXIT_CLEAN, null, async function (d) {
  var resp = await sendIPCCommand(d.sock, { cmd: "shutdown" });
  assert.equal(resp.ok, true);
});

entryCase("IPC restart reaches the announcer", EXIT_HANDOFF, null, async function (d) {
  var resp = await sendIPCCommand(d.sock, { cmd: "restart" });
  assert.equal(resp.ok, true);
});

entryCase("IPC update handoff (debug-mode branch) reaches the announcer", EXIT_HANDOFF, { debug: true }, async function (d) {
  var resp = await sendIPCCommand(d.sock, { cmd: "update" });
  assert.equal(resp.ok, true);
});

entryCase("web-UI shutdown_server reaches the announcer", EXIT_CLEAN, null, async function (d) {
  var ws = await sendWs(d, await d.adminCookie(), { type: "shutdown_server" });
  d.proc.once("exit", function () { ws.terminate(); });
});

entryCase("web-UI restart_server reaches the announcer", EXIT_HANDOFF, null, async function (d) {
  var ws = await sendWs(d, await d.adminCookie(), { type: "restart_server" });
  d.proc.once("exit", function () { ws.terminate(); });
});

// The claude child the first connection's warmup starts must not outlive the
// daemon, whichever way the daemon is stopped. The control has no connection,
// so no child ever starts: it shows the sampling does not flag a clean exit.
var WITH_STAND_IN = { standIn: true };

entryCase("web-UI shutdown_server leaves no claude child running", EXIT_CLEAN, null, async function (d, standIn) {
  var ws = await openWithWarmupChild(d, standIn);
  var at = Date.now();
  ws.send(JSON.stringify({ type: "shutdown_server" }));
  d.proc.once("exit", function () { ws.terminate(); });
  return at;
}, WITH_STAND_IN);

entryCase("IPC shutdown with a connection open leaves no claude child running", EXIT_CLEAN, null, async function (d, standIn) {
  var ws = await openWithWarmupChild(d, standIn);
  d.proc.once("exit", function () { ws.terminate(); });
  var at = Date.now();
  var resp = await sendIPCCommand(d.sock, { cmd: "shutdown" });
  assert.equal(resp.ok, true);
  return at;
}, WITH_STAND_IN);

entryCase("SIGTERM with a connection open leaves no claude child running", EXIT_CLEAN, null, async function (d, standIn) {
  var ws = await openWithWarmupChild(d, standIn);
  d.proc.once("exit", function () { ws.terminate(); });
  var at = Date.now();
  d.proc.kill("SIGTERM");
  return at;
}, WITH_STAND_IN);

entryCase("IPC shutdown with no connection (control) leaves no claude child", EXIT_CLEAN, null, async function (d, standIn) {
  var at = Date.now();
  var resp = await sendIPCCommand(d.sock, { cmd: "shutdown" });
  assert.equal(resp.ok, true);
  var matched = standInPids(d, standIn);
  assert.deepEqual(matched, [], "no connection, so no warmup child; matched:\n" + describePids(matched));
  return at;
}, WITH_STAND_IN);

// The matcher itself, against two live processes that carry the stand-in path
// and the harness token: one started as the vendor updater starts it (a probe,
// no session flag) and one as the SDK does. The real stand-in exits at once for
// a probe, too fast to sample, so a node process holds each command line open;
// "--" keeps node from reading the probe's --version as its own option.
test("stand-in matcher counts an SDK session and not a version probe", { timeout: 30000, skip: HAVE_PROC ? false : "needs /proc" }, async function () {
  var standIn = makeStandIn();
  var d = { token: newHarnessToken() };
  var env = Object.assign({}, process.env);
  env[TOKEN_ENV] = d.token;
  var hold = "setTimeout(function () {}, 30000)";
  var probe = spawn(process.execPath, ["-e", hold, "--", standIn.path, "--version"], { env: env, stdio: "ignore" });
  var session = spawn(process.execPath, ["-e", hold, "--", standIn.path, SDK_SESSION_FLAG, "stream-json"], { env: env, stdio: "ignore" });
  try {
    var end = Date.now() + 10000;
    while (Date.now() < end && standInPids(d, standIn).indexOf(session.pid) === -1) {
      await new Promise(function (r) { setTimeout(r, 50); });
    }
    // The probe is sampled while it is provably alive and carries the token.
    assert.equal(fs.existsSync("/proc/" + probe.pid), true, "the probe is still running at the sample");
    assert.equal(verifyOwnedPid(probe.pid, d.token).ok, true, "the probe carries the token, so only the flag keeps it out");
    var matched = standInPids(d, standIn);
    assert.deepEqual(matched, [session.pid], "only the SDK session is counted");
    var text = describePids([probe.pid, session.pid]);
    assert.match(text, new RegExp("pid " + probe.pid + ": .*" + standIn.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " --version"));
    assert.match(text, new RegExp("pid " + session.pid + ": .* " + SDK_SESSION_FLAG + " stream-json"));
  } finally {
    signalPid(probe.pid, "SIGKILL");
    signalPid(session.pid, "SIGKILL");
    standIn.remove();
  }
});

// "Restart to apply update" is a two-step, confirm-gated offer: a request
// without a token never restarts, and with no newer build installed there is
// nothing to offer.
test("web-UI restart-to-apply-update with nothing to apply restarts nothing", { timeout: 60000 }, async function () {
  var d = await bootDaemon(null);
  try {
    var ws = await sendWs(d, await d.adminCookie(), { type: "restart_for_build_update", requestId: "bu-echo-1" });
    var result = await new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error("no restart_for_build_update_result")); }, 10000);
      ws.on("message", function (raw) {
        var m = JSON.parse(raw.toString());
        if (m.type === "restart_for_build_update_result") { clearTimeout(timer); resolve(m); }
      });
    });
    ws.terminate();
    assert.equal(result.ok, false);
    assert.equal(result.requestId, "bu-echo-1", "the result echoes the request id so the client can correlate it");
    // A restart would reply and then exit; give it a bounded grace period to
    // do so, so a reply-then-schedule-restart defect cannot pass by being early.
    await new Promise(function (r) { setTimeout(r, NO_RESTART_GRACE_MS); });
    assert.equal(d.proc.exitCode, null, "an unconfirmed request must not restart the daemon");
  } finally {
    await d.cleanup();
  }
});

// The confirmed entry point: a stale install, the operator's first click (the
// offer) and second click (its token) end in the handoff exit. Run as a
// supervised daemon so the exit is observable with no self-spawned successor.
test("web-UI restart-to-apply-update with a stale install, confirmed, exits with the handoff code", { timeout: 120000 }, async function () {
  var inst = makeInstall("a".repeat(40));
  var h = await bootHarness({
    script: inst.daemonScript,
    env: { CLAGENTIC_CONSOLE_BUILD_CHECK_MS: "300", INVOCATION_ID: "test-unit" },
  });
  try {
    var sock = await h.openAdminSocket();
    inst.installBuild("b".repeat(40), "marker-new");
    await pollFor(async function () {
      var s = await sendIPCCommand(h.sock, { cmd: "get_build_status" });
      return s.state === "stale";
    }, 15000, "the installed build to be seen as stale");
    sock.ws.send(JSON.stringify({ type: "restart_for_build_update" }));
    var offer = await pollFor(function () {
      return sock.messages.find(function (m) {
        return m.type === "diagnostic" && m.source === "build-update" && m.buildUpdate && m.buildUpdate.token;
      });
    }, 15000, "the confirmation offer");
    assert.equal(h.proc.exitCode, null, "asking for the offer restarts nothing");
    sock.ws.send(JSON.stringify({ type: "restart_for_build_update", confirmToken: offer.buildUpdate.token }));
    var code = await waitForExit(h.proc, 30000);
    assert.equal(code, EXIT_HANDOFF, "exit code; journal:\n" + h.journal().slice(-1500));
    assert.equal(h.successorPid(), null, "a supervised restart spawns no replacement");
    sock.ws.terminate();
  } finally {
    await h.cleanup();
    inst.cleanup();
  }
});

async function pollFor(attempt, ms, what) {
  var end = Date.now() + ms;
  while (Date.now() < end) {
    var v = await attempt();
    if (v) return v;
    await new Promise(function (r) { setTimeout(r, 300); });
  }
  throw new Error("timed out waiting for " + what);
}

// Under a supervisor a restart is an exit with the restart code and no
// self-spawned successor, and it still passes through the announcer first.
test("supervised IPC restart reaches the announcer and spawns no successor", { timeout: 60000 }, async function () {
  var d = await bootDaemon(null, { INVOCATION_ID: "test-unit-invocation" });
  try {
    var resp = await sendIPCCommand(d.sock, { cmd: "restart" });
    assert.equal(resp.ok, true);
    var code = await waitForExit(d.proc, 15000);
    assert.equal(code, EXIT_HANDOFF, "exit code; journal:\n" + d.journal().slice(-1500));
    assert.equal(d.successorPid(), null, "no self-spawned successor");
    await d.waitForJournalEnd(); // the absence check below needs the whole journal
    await d.waitForJournal(SUMMARY);
    assert.doesNotMatch(d.journal(), /Forced exit/);
  } finally {
    await d.cleanup();
  }
});

// Cleanup must fail, not skip, when the successor pid cannot be established.
// The stand-in process plays the spawned daemon; the config shapes are the
// two ways daemon.json can be unusable mid-restart.
function cleanupCase(name, writeConfig) {
  test(name, async function () {
    var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-cleanup-"));
    var configPath = path.join(home, "console", "daemon.json");
    fs.mkdirSync(path.join(home, "console"), { recursive: true });
    writeConfig(configPath);
    var proc = spawn(process.execPath, ["-e", "setInterval(function () {}, 1000)"], { stdio: "ignore" });
    try {
      await assert.rejects(reapDaemon(proc, home, configPath), function (err) {
        assert.ok(err.message.indexOf(configPath) !== -1, "names the daemon.json path: " + err.message);
        return true;
      });
      await waitForExit(proc, 5000);
      assert.equal(fs.existsSync(home), false, "the temp home is still removed");
    } finally {
      if (proc.exitCode === null) signalPid(proc.pid, "SIGKILL");
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

cleanupCase("cleanup fails naming the path when daemon.json is unreadable", function (configPath) {
  // A directory at the path makes the read fail for any uid, root included.
  fs.mkdirSync(configPath);
});

cleanupCase("cleanup fails naming the path when daemon.json is partial", function (configPath) {
  fs.writeFileSync(configPath, '{"port": 1234, "pid": 99');
});

// An OS-user worker cannot be started here: spawnWorker runs the worker as
// another account (resolveLinuxUser, then asUser at lib/yoke/adapters/claude.js
// spawnWorker), which needs a second system user. What shutdown depends on is
// the wait that follows worker.kill(): SIGTERM to the detached group, SIGKILL
// when a member ignores it, and a return only once the group is empty. This
// runs that wait on a real detached group of two processes, as a worker and its
// claude child are.
var GROUP_LEADER_SOURCE = [
  "var ignore = process.argv[1] === 'ignore';",
  "if (ignore) process.on('SIGTERM', function () {});",
  "var child = require('child_process').spawn(process.execPath, ['-e',",
  "  (ignore ? \"process.on('SIGTERM', function () {});\" : '') + 'setTimeout(function () {}, 30000)'",
  "], { stdio: 'ignore' });",
  "if (process.argv[1] === 'orphan') process.exit(0);", // the leader leaves, its member stays
  "setTimeout(function () { process.exit(0); }, 30000);",
].join("\n");

// One row per way a group can end. "orphan" is the leader exiting while its
// member runs: the group must stay registered, so the shutdown sweep still
// reaches the member, and its handle must stop signalling once the group is
// empty (the id may then belong to another process).
var GROUP_ROWS = [
  { name: "SIGTERM ends a group that leaves, no SIGKILL", mode: "leave", expectKilled: false },
  { name: "SIGKILL ends a group member that ignores SIGTERM, before returning", mode: "ignore", expectKilled: true },
  { name: "a member that outlives its leader is still reaped through the registered handle", mode: "orphan", expectKilled: false },
];

test("worker group wait", { skip: HAVE_PROC ? false : "needs /proc to see the group's members" }, async function (t) {
  for (var row of GROUP_ROWS) {
    await t.test(row.name, async function () {
      var leader = spawn(process.execPath, ["-e", GROUP_LEADER_SOURCE, row.mode], { detached: true, stdio: "ignore" });
      var left = new Promise(function (resolve) { leader.once("exit", resolve); });
      var handle = childReap.trackGroup(leader.pid);
      try {
        // Every member must exist before the signal, or the grandchild is missed.
        var wanted = row.mode === "orphan" ? 1 : 2;
        var deadline = Date.now() + 5000;
        while (Date.now() < deadline && groupMembers(leader.pid) < wanted) {
          await new Promise(function (r) { setTimeout(r, 50); });
        }
        assert.ok(groupMembers(leader.pid) >= wanted, "the group never had " + wanted + " live member(s)");
        if (row.mode === "orphan") {
          await left;
          childReap.releaseGroup(handle);
          assert.equal(childReap.isTracked(handle), true, "the group stays registered while a member runs");
        }
        var started = Date.now();
        var res = await childReap.reapHandle(handle, { termGraceMs: 400, killWaitMs: 1500 });
        assert.equal(res.gone, true, "the group is empty when the reap returns");
        assert.equal(res.killed, row.expectKilled, "SIGKILL sent exactly when a member ignored SIGTERM");
        assert.ok(Date.now() - started < 400 + 1500 + 500, "bounded by the grace and the kill wait");
        assert.equal(childReap.signalHandle(handle, "SIGKILL"), false, "an emptied group is never signalled again");
        assert.equal(childReap.isTracked(handle), false, "the emptied group's handle is dropped");
      } finally {
        signalPid(-leader.pid, "SIGKILL");
      }
    });
  }
});

function groupMembers(pgid) {
  var n = 0;
  fs.readdirSync("/proc").forEach(function (name) {
    if (!/^\d+$/.test(name)) return;
    try {
      var stat = fs.readFileSync("/proc/" + name + "/stat", "utf8");
      var f = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
      if (Number(f[2]) === pgid && f[0] !== "Z") n++;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  });
  return n;
}
