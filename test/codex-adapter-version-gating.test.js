"use strict";
// The Codex adapter against recorded app-server answers, per running version:
// which config keys the app-server is started with, which turn field a turn
// carries, that a rewind is a fork and never a revert, and what happens to a
// Codex that is too old. The app-server is a stand-in that reports the version
// it is told to and records every call; no Codex is run. Caller shapes:
// 0.148.x-0.150.x (no turn trigger), 0.151.x (turn trigger), 0.152.x and 0.162.x
// (plan tool), plus session create, resume, rewind (fork), model switch, plan
// display and abort.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var codexAppServerModule = require("../lib/yoke/codex-app-server");
var servers = [];
var scenario = { version: "0.162.1", reportedUserAgent: null, models: null };

function FakeAppServer(executablePath, opts) {
  this.opts = opts || {};
  this.resolution = { path: "/usr/local/bin/codex", version: scenario.version, source: "path" };
  this.started = false;
  this.stopped = false;
  this.calls = [];
  this.handlers = [];
  servers.push(this);
}
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () { this.started = false; this.stopped = true; };
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.respond = function () {};
FakeAppServer.prototype.send = function (method, params) {
  var self = this;
  this.calls.push({ method: method, params: params });
  if (method === "initialize") {
    var ua = scenario.reportedUserAgent || ("clagentic-console/" + scenario.version + " (Ubuntu 24.4.0; x86_64) test");
    return Promise.resolve({ userAgent: ua, codexHome: "/home/u/.codex", platformFamily: "unix", platformOs: "linux" });
  }
  if (method === "model/list") {
    return Promise.resolve({ data: scenario.models || [{ model: "gpt-test", displayName: "GPT Test", isDefault: true }] });
  }
  if (method === "skills/list") return Promise.resolve({ data: [] });
  if (method === "thread/start") return Promise.resolve({ thread: { id: "thread-1" } });
  if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId } });
  if (method === "thread/read") return Promise.resolve({ thread: { id: params.threadId, turns: [{ id: "turn-a" }, { id: "turn-b" }, { id: "turn-c" }] } });
  if (method === "thread/fork") return Promise.resolve({ thread: { id: "fork-of-" + params.threadId } });
  if (method === "turn/interrupt") {
    if (!params.turnId) return Promise.reject(new Error("Invalid request: missing field `turnId`"));
    if (scenario.refuseInterrupt) return Promise.reject(new Error(scenario.refuseInterrupt));
    return Promise.resolve({});
  }
  if (method === "turn/start") {
    // The answer is kept back until the test gives it.
    if (scenario.lateStart) return new Promise(function (resolve) { self.answerStart = function () { resolve({ turn: { id: "turn-x" } }); }; });
    // A held turn stays in flight until the test releases it.
    if (scenario.holdTurn) return Promise.resolve({ turn: { id: "turn-x" } });
    setImmediate(function () {
      var named = scenario.namedTurn ? { id: "turn-x" } : {};
      self.emit({ method: "turn/started", params: { threadId: "thread-1", turn: Object.assign({ status: "inProgress" }, named) } });
      if (scenario.plan) self.emit({ method: "turn/plan/updated", params: Object.assign({ threadId: "thread-1", turnId: "turn-x" }, scenario.plan) });
      self.emit({ method: "turn/completed", params: { threadId: "thread-1", turn: Object.assign({ status: "completed" }, named) } });
    });
    return Promise.resolve({ turn: { id: "turn-x" } });
  }
  return Promise.resolve({});
};
FakeAppServer.prototype.emit = function (msg) {
  this.handlers.forEach(function (h) { if (h.threadId === null || h.threadId === "thread-1") h.fn(msg); });
};
FakeAppServer.prototype.addEventHandler = function (fn, threadId) { var h = { fn: fn, threadId: threadId || null }; this.handlers.push(h); return h; };
FakeAppServer.prototype.removeEventHandler = function (h) { this.handlers = this.handlers.filter(function (x) { return x !== h; }); };
FakeAppServer.prototype.updateHandlerThreadId = function (h, id) { h.threadId = id || null; };
codexAppServerModule.CodexAppServer = FakeAppServer;

var codexModule = require("../lib/yoke/adapters/codex");
var { INITIATORS } = require("../lib/turn-initiator");

var tmpRoots = [];
test.after(function () { tmpRoots.forEach(function (d) { fs.rmSync(d, { recursive: true, force: true }); }); });
function projectDir() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-gating-"));
  tmpRoots.push(dir);
  return dir;
}

function setScenario(version, extra) {
  scenario = Object.assign({ version: version, reportedUserAgent: null, models: null }, extra);
}

function callsOf(server, method) { return server.calls.filter(function (c) { return c.method === method; }); }
function lastServer() { return servers[servers.length - 1]; }
function until(predicate, label) {
  return new Promise(function (resolve, reject) {
    var deadline = Date.now() + 3000;
    (function poll() {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error("timed out waiting for " + label));
      setTimeout(poll, 5);
    })();
  });
}

async function startAdapter(version, adapterOptions, extra) {
  setScenario(version, extra);
  var dir = projectDir();
  var adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "p" });
  var init = await adapter.init({ runtimeEnv: null, adapterOptions: adapterOptions });
  return { adapter: adapter, dir: dir, server: lastServer(), init: init };
}

// --- The config the app-server is started with ---

test("0.162.1: the plan tool is enabled and no project trust is set", async function () {
  var run = await startAdapter("0.162.1");
  assert.deepEqual(run.server.opts.config.tools, { update_plan: { enabled: true } });
  assert.equal(run.server.opts.config.projects, undefined);
  await run.adapter.shutdown();
});

test("0.152.0: the plan tool key is sent; 0.151.x and below do not get it", async function () {
  var at = await startAdapter("0.152.0");
  assert.deepEqual(at.server.opts.config.tools, { update_plan: { enabled: true } });
  await at.adapter.shutdown();
  var below = await startAdapter("0.151.4");
  assert.equal(below.server.opts.config.tools, undefined);
  await below.adapter.shutdown();
});

test("no version gets a project trust key in its start config", async function () {
  var versions = ["0.148.0", "0.149.9", "0.150.0", "0.150.2", "0.151.0", "0.152.0", "0.162.1"];
  for (var i = 0; i < versions.length; i++) {
    var run = await startAdapter(versions[i]);
    assert.equal(run.server.opts.config.projects, undefined, versions[i]);
    await run.adapter.shutdown();
  }
});

test("0.148.0, the floor: no console config keys at all", async function () {
  var run = await startAdapter("0.148.0");
  assert.equal(run.server.opts.config.tools, undefined);
  assert.equal(run.server.opts.config.projects, undefined);
  await run.adapter.shutdown();
});

test("a config the caller supplies wins over the console's, and the removed trustProject option sets nothing", async function () {
  var off = await startAdapter("0.162.1", { CODEX: { trustProject: true, config: { tools: { update_plan: { enabled: false } } } } });
  assert.equal(off.server.opts.config.projects, undefined);
  assert.deepEqual(off.server.opts.config.tools, { update_plan: { enabled: false } });
  await off.adapter.shutdown();
});

// --- Who started a turn ---

async function turnsWith(version, initiators) {
  setScenario(version);
  var dir = projectDir();
  var adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "p" });
  var handle = await adapter.createQuery({ cwd: dir, model: "gpt-test", runtimeEnv: null });
  var server = lastServer();
  initiators.forEach(function (initiator, i) {
    handle.pushMessage("turn " + i, undefined, initiator);
  });
  await until(function () { return callsOf(server, "turn/start").length >= initiators.length; }, "the turns");
  var turns = callsOf(server, "turn/start").map(function (c) { return c.params; });
  handle.close();
  await adapter.shutdown();
  return turns;
}

test(">= 0.151.0: a typed turn carries no trigger and every other kind of turn carries the automation trigger, per turn", async function () {
  var turns = await turnsWith("0.162.1", [INITIATORS.HUMAN, INITIATORS.SCHEDULED, INITIATORS.HUMAN, INITIATORS.LOOP, INITIATORS.SCHEDULED_NOW, INITIATORS.TRIGGER, undefined]);
  assert.deepEqual(turns.map(function (t) { return t.turnTrigger; }), [
    undefined, "automation_heartbeat_scheduled", undefined, "automation_heartbeat_scheduled",
    "automation_heartbeat_scheduled", "automation_heartbeat_scheduled", undefined,
  ]);
  turns.forEach(function (t) { assert.equal("turn_trigger" in t, false); });
});

test("0.151.0 sends the trigger; 0.150.x and 0.148.x never do, whatever started the turn", async function () {
  var at = await turnsWith("0.151.0", [INITIATORS.SCHEDULED]);
  assert.equal(at[0].turnTrigger, "automation_heartbeat_scheduled");
  var below = await turnsWith("0.150.9", [INITIATORS.SCHEDULED, INITIATORS.LOOP]);
  below.forEach(function (t) { assert.equal("turnTrigger" in t, false); });
  var floor = await turnsWith("0.148.0", [INITIATORS.TRIGGER]);
  assert.equal("turnTrigger" in floor[0], false);
});

// --- Starting, resuming and approving ---

async function threadParamsFor(adapterOptions, resume) {
  setScenario("0.162.1");
  var dir = projectDir();
  var adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "p" });
  var handle = await adapter.createQuery({ cwd: dir, model: "gpt-test", runtimeEnv: null, adapterOptions: adapterOptions, resumeSessionId: resume });
  var server = lastServer();
  handle.pushMessage("go");
  await until(function () { return callsOf(server, resume ? "thread/resume" : "thread/start").length > 0; }, "the thread");
  var params = callsOf(server, resume ? "thread/resume" : "thread/start")[0].params;
  handle.close();
  await adapter.shutdown();
  return params;
}

test("a session starts and resumes with an approval policy the running Codex accepts, never on-failure", async function () {
  var created = await threadParamsFor({ CODEX: { approvalPolicy: "on-failure" } });
  assert.equal(created.approvalPolicy, "on-request");
  var resumed = await threadParamsFor({ CODEX: { approvalPolicy: "on-failure" } }, "thread-9");
  assert.equal(resumed.approvalPolicy, "on-request");
  assert.equal(resumed.threadId, "thread-9");
  var untouched = await threadParamsFor({ CODEX: { approvalPolicy: "never" } });
  assert.equal(untouched.approvalPolicy, "never");
  var defaulted = await threadParamsFor({});
  assert.equal(defaulted.approvalPolicy, "on-request", "the default is the explicit value");
});

// --- Rewind ---

test("a rewind is a fork cut at a turn on every supported version, and thread/revert and thread/rollback are never sent", async function () {
  var versions = ["0.148.0", "0.151.0", "0.152.0", "0.162.1"];
  for (var i = 0; i < versions.length; i++) {
    var run = await startAdapter(versions[i]);
    var forked = await run.adapter.forkSession("thread-1", { runtimeEnv: null, lastTurnId: "turn-b" });
    assert.deepEqual(forked, { sessionId: "fork-of-thread-1", turnIds: ["turn-a", "turn-b", "turn-c"] }, versions[i] + ": the new thread's turn ids come from a read when the fork names none");
    assert.deepEqual(callsOf(run.server, "thread/fork").map(function (c) { return c.params; }), [{ threadId: "thread-1", lastTurnId: "turn-b" }], versions[i] + ": the cut is the turn's id");
    await run.adapter.forkSession("thread-1", { runtimeEnv: null });
    assert.deepEqual(callsOf(run.server, "thread/fork")[1].params, { threadId: "thread-1" }, versions[i] + ": no cut, the whole thread");
    var callsBefore = run.server.calls.length;
    await assert.rejects(run.adapter.rollbackThread("thread-1", 1, { runtimeEnv: null }), { code: "CODEX_ROLLBACK_UNAVAILABLE" }, versions[i]);
    assert.equal(run.server.calls.length, callsBefore, versions[i] + ": a rollback sends the server nothing");
    ["thread/revert", "thread/rollback"].forEach(function (method) {
      assert.equal(callsOf(run.server, method).length, 0, versions[i] + ": " + method + " is never sent");
    });
    await run.adapter.shutdown();
  }
});

// --- The running version ---

test("a Codex whose app-server reports a version under the floor is refused, with the stated message, and stopped", async function () {
  setScenario("0.150.0", { reportedUserAgent: "clagentic-console/0.147.2 (Linux) test" });
  var adapter = codexModule.createCodexAdapter({ cwd: projectDir(), slug: "p" });
  await assert.rejects(adapter.init({ runtimeEnv: null }), function (e) {
    return e.code === "CODEX_TOO_OLD" && /Codex 0\.147\.2 is too old; Clagentic: Console needs 0\.148\.0 or newer/.test(e.message);
  });
  assert.equal(lastServer().stopped, true);
  await adapter.shutdown();
});

test("the version the app-server reports decides, over the one the binary reported", async function () {
  var run = await startAdapter("0.150.0", null, { reportedUserAgent: "clagentic-console/0.162.1 (Linux) test" });
  var handle = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  handle.pushMessage("go", undefined, INITIATORS.SCHEDULED);
  await until(function () { return callsOf(run.server, "turn/start").length > 0; }, "the turn");
  assert.equal(callsOf(run.server, "turn/start")[0].params.turnTrigger, "automation_heartbeat_scheduled");
  handle.close();
  await run.adapter.shutdown();
});

test("an app-server whose userAgent cannot be read falls back to the binary's version", async function () {
  var run = await startAdapter("0.152.0", null, { reportedUserAgent: "garbled" });
  var handle = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  handle.pushMessage("go", undefined, INITIATORS.LOOP);
  await until(function () { return callsOf(run.server, "turn/start").length > 0; }, "the turn");
  assert.equal(callsOf(run.server, "turn/start")[0].params.turnTrigger, "automation_heartbeat_scheduled");
  handle.close();
  await run.adapter.shutdown();
});

test("a server that reports a version when the binary did not is trusted; neither reporting one gets the oldest protocol", async function () {
  var reportedOnly = await startAdapter(undefined, null, { reportedUserAgent: "clagentic-console/0.162.1 (Linux) test" });
  var handle = await reportedOnly.adapter.createQuery({ cwd: reportedOnly.dir, model: "gpt-test", runtimeEnv: null });
  handle.pushMessage("go", undefined, INITIATORS.SCHEDULED);
  await until(function () { return callsOf(reportedOnly.server, "turn/start").length > 0; }, "the turn");
  assert.equal(callsOf(reportedOnly.server, "turn/start")[0].params.turnTrigger, "automation_heartbeat_scheduled");
  handle.close();
  await reportedOnly.adapter.shutdown();

  var neither = await startAdapter(undefined, null, { reportedUserAgent: "nonsense" });
  var quiet = await neither.adapter.createQuery({ cwd: neither.dir, model: "gpt-test", runtimeEnv: null });
  quiet.pushMessage("go", undefined, INITIATORS.SCHEDULED);
  await until(function () { return callsOf(neither.server, "turn/start").length > 0; }, "the turn");
  assert.equal("turnTrigger" in callsOf(neither.server, "turn/start")[0].params, false);
  quiet.close();
  await neither.adapter.shutdown();
});

// --- A Codex upgraded under a running app-server ---

// A stand-in for the binary lookup: what is on disk now, and a count of the
// times Codex was asked for its version.
function fakeBinary(initial) {
  var disk = Object.assign({ path: "/opt/codex/bin/codex", fileId: "1:100:7", version: "0.150.0" }, initial);
  return {
    disk: disk,
    probes: 0,
    locate: function () { return disk.path; },
    fileId: function () { return disk.fileId; },
    resolve: function () { this.probes++; return { path: disk.path, version: disk.version }; },
  };
}

async function adapterOver(binary) {
  setScenario(binary.disk.version);
  var dir = projectDir();
  var adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "p", binaryProbe: {
    locate: function () { return binary.locate(); },
    fileId: function (p) { return binary.fileId(p); },
    resolve: function () { return binary.resolve(); },
  } });
  return { adapter: adapter, dir: dir };
}

function captureLog() {
  var lines = [];
  var original = console.log;
  console.log = function () { lines.push(Array.prototype.join.call(arguments, " ")); };
  return { lines: lines, stop: function () { console.log = original; } };
}

[
  { name: "a version change", change: { fileId: "2:200:7", version: "0.162.1" } },
  { name: "a path change", change: { path: "/usr/local/bin/codex", fileId: "3:100:9" } },
].forEach(function (row) {
  test(row.name + " of the resolved codex gives the next turn a fresh app-server and retires the old one unforced", async function () {
    var binary = fakeBinary();
    var run = await adapterOver(binary);
    var first = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
    var old = lastServer();
    first.close();
    await until(function () { return old.calls.length > 0; }, "the old server to be used");

    Object.assign(binary.disk, row.change);
    setScenario(binary.disk.version);
    var second = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
    var fresh = lastServer();
    assert.notEqual(fresh, old, "the new turn runs on a new app-server");
    await until(function () { return old.stopped; }, "the old server to be retired");
    assert.equal(fresh.stopped, false);
    second.close();
    await run.adapter.shutdown();
  });
});

test("a turn in flight when the binary changes completes on the old app-server, which is retired only after it", async function () {
  var binary = fakeBinary();
  var run = await adapterOver(binary);
  setScenario(binary.disk.version, { holdTurn: true });
  var inFlight = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  var old = lastServer();
  inFlight.pushMessage("long turn");
  await until(function () { return callsOf(old, "turn/start").length > 0; }, "the turn");

  Object.assign(binary.disk, { fileId: "2:200:7", version: "0.162.1" });
  setScenario("0.162.1");
  var next = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  assert.notEqual(lastServer(), old);
  await new Promise(function (resolve) { setTimeout(resolve, 50); });
  assert.equal(old.stopped, false, "the server with a turn on it is not stopped");
  assert.equal(callsOf(old, "turn/interrupt").length, 0, "the turn is not interrupted");

  inFlight.close();
  await until(function () { return old.stopped; }, "the old server to be retired once its turn ended");
  next.close();
  await run.adapter.shutdown();
});

test("an unchanged binary is reused for every turn and Codex is never asked for its version", async function () {
  var binary = fakeBinary();
  var run = await adapterOver(binary);
  var handles = [];
  for (var i = 0; i < 4; i++) handles.push(await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null }));
  assert.equal(servers.filter(function (s) { return s.opts.cwd === run.dir; }).length, 1);
  assert.equal(binary.probes, 0);
  handles.forEach(function (h) { h.close(); });
  await run.adapter.shutdown();
});

test("a touched file reporting the same version at the same path keeps its app-server, after one version check", async function () {
  var binary = fakeBinary();
  var run = await adapterOver(binary);
  var first = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  var server = lastServer();
  binary.disk.fileId = "9:100:7";
  var second = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  var third = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  assert.equal(lastServer(), server);
  assert.equal(binary.probes, 1, "the changed file is checked once, then remembered");
  [first, second, third].forEach(function (h) { h.close(); });
  await run.adapter.shutdown();
});

test("the retirement is logged with the old and the new binary identity", async function () {
  var binary = fakeBinary();
  var run = await adapterOver(binary);
  var first = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  first.close();
  Object.assign(binary.disk, { fileId: "2:200:7", version: "0.162.1" });
  setScenario("0.162.1");
  var log = captureLog();
  var second;
  try {
    second = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  } finally {
    log.stop();
  }
  var line = log.lines.filter(function (l) { return /codex binary changed/.test(l); })[0];
  assert.ok(line, "a line names the retirement");
  assert.match(line, /changed from \/opt\/codex\/bin\/codex \(version 0\.150\.0, file 1:100:7\) to \/opt\/codex\/bin\/codex \(version 0\.162\.1, file 2:200:7\)/);
  second.close();
  await run.adapter.shutdown();
});

// --- Model switch, capabilities, plan display, abort ---

test("each running version lists its own models, and a switch is sent on the next turn", async function () {
  var newer = [{ model: "gpt-new", displayName: "GPT New", isDefault: true }, { model: "gpt-new-mini", displayName: "GPT New Mini" }];
  var run = await startAdapter("0.162.1", null, { models: newer });
  assert.deepEqual(run.init.models.map(function (m) { return m.value; }), ["gpt-new", "gpt-new-mini"]);
  assert.equal(run.init.defaultModel, "gpt-new");
  var handle = await run.adapter.createQuery({ cwd: run.dir, runtimeEnv: null });
  await handle.setModel("gpt-new-mini");
  handle.pushMessage("go");
  await until(function () { return callsOf(run.server, "turn/start").length > 0; }, "the turn");
  assert.equal(callsOf(run.server, "turn/start")[0].params.model, "gpt-new-mini");
  handle.close();
  await run.adapter.shutdown();
});

test("the session advertises rewinding and forking as available and rolling back as unavailable, on every supported version", async function () {
  var versions = ["0.148.0", "0.162.1"];
  for (var i = 0; i < versions.length; i++) {
    var run = await startAdapter(versions[i]);
    assert.equal(run.init.capabilities.rewind, true);
    assert.equal(run.init.capabilities.rollback, false);
    assert.equal(run.init.capabilities.fork, true);
    await run.adapter.shutdown();
  }
});

test("a plan the app-server streams is shown, with statuses normalized", async function () {
  var run = await startAdapter("0.162.1", null, { plan: { explanation: "because", plan: [
    { step: "one", status: "completed" }, { step: "two", status: "inProgress" }, { step: "three", status: "pending" } ] } });
  var handle = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  var seen = [];
  var reader = (async function () { for await (var evt of handle) { seen.push(evt); if (evt.yokeType === "result") break; } })();
  handle.pushMessage("plan it");
  await reader;
  var plan = seen.filter(function (e) { return e.yokeType === "plan_updated"; })[0];
  assert.ok(plan, "a plan_updated event reached the console");
  assert.deepEqual(plan.plan, [{ step: "one", status: "completed" }, { step: "two", status: "in_progress" }, { step: "three", status: "pending" }]);
  handle.close();
  await run.adapter.shutdown();
});

test("a turn's id rides its turn_start and its result, whoever started the turn, for a rewind to name", async function () {
  var run = await startAdapter("0.162.1", null, { namedTurn: true });
  var handle = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  var seen = [];
  var reader = (async function () { for await (var evt of handle) { seen.push(evt); if (evt.yokeType === "result") break; } })();
  handle.pushMessage("go");
  await reader;
  var start = seen.filter(function (e) { return e.yokeType === "turn_start"; })[0];
  var result = seen.filter(function (e) { return e.yokeType === "result"; })[0];
  assert.equal(start.turnId, "turn-x");
  assert.equal(result.turnId, "turn-x");
  handle.close();
  await run.adapter.shutdown();
});

test("an abort interrupts the running turn on the thread", async function () {
  // The turn is held in flight (no turn/completed), so the abort lands on a turn that is running.
  var run = await startAdapter("0.162.1", null, { holdTurn: true });
  var handle = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  handle.pushMessage("go");
  await until(function () { return callsOf(run.server, "turn/start").length > 0; }, "the turn");
  assert.equal(callsOf(run.server, "turn/interrupt").length, 0, "nothing is interrupted before the abort");
  handle.abort();
  await until(function () { return callsOf(run.server, "turn/interrupt").length > 0; }, "the interrupt");
  assert.deepEqual(callsOf(run.server, "turn/interrupt")[0].params, { threadId: "thread-1", turnId: "turn-x" });
  await run.adapter.shutdown();
});

function tick() { return new Promise(function (resolve) { setTimeout(resolve, 10); }); }

function turnEvent(server, method, status) {
  server.emit({ method: method, params: { threadId: "thread-1", turn: { id: "turn-x", status: status } } });
}

[
  { name: "while the turn runs", scenario: { lateStart: true }, sent: 1,
    drive: async function (handle, server) { turnEvent(server, "turn/started", "inProgress"); handle.abort(); } },
  { name: "before the id is known, the stream already over", scenario: { lateStart: true }, sent: 1,
    drive: async function (handle, server) {
      handle.abort();
      await tick();
      assert.equal(callsOf(server, "turn/interrupt").length, 0, "no turn to name yet");
      server.answerStart();
    } },
  { name: "before the id is known, told by turn/started", scenario: { lateStart: true }, sent: 1,
    drive: async function (handle, server) {
      handle.abort();
      turnEvent(server, "turn/started", "inProgress");
      server.answerStart();
    } },
  { name: "after the turn ended", scenario: { namedTurn: true }, sent: 0,
    drive: async function (handle) { await tick(); handle.abort(); } },
  { name: "refused by Codex", scenario: { holdTurn: true, refuseInterrupt: "that turn cannot be stopped" }, sent: 1,
    logged: /turn\/interrupt for turn turn-x failed: that turn cannot be stopped/,
    drive: async function (handle) { await tick(); handle.abort(); } },
].forEach(function (row) {
  test("interrupting a model turn: " + row.name, async function () {
    var run = await startAdapter("0.162.1", null, row.scenario);
    var handle = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
    var warned = [];
    var warn = console.warn;
    console.warn = function () { warned.push(Array.prototype.join.call(arguments, " ")); };
    try {
      handle.pushMessage("go");
      await until(function () { return callsOf(run.server, "turn/start").length > 0; }, "the turn");
      await row.drive(handle, run.server);
      await tick();
      handle.abort();
      await tick();
      var calls = callsOf(run.server, "turn/interrupt");
      assert.equal(calls.length, row.sent);
      if (row.sent) assert.deepEqual(calls[0].params, { threadId: "thread-1", turnId: "turn-x" });
      var lines = warned.filter(function (l) { return l.indexOf("turn/interrupt") !== -1; });
      if (row.logged) assert.match(lines.join("\n"), row.logged);
      else assert.deepEqual(lines, []);
    } finally {
      console.warn = warn;
      await run.adapter.shutdown();
    }
  });
});

test("the next turn on the same thread works after an interrupt", async function () {
  var run = await startAdapter("0.162.1", null, { holdTurn: true });
  var first = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null });
  first.pushMessage("go");
  await until(function () { return callsOf(run.server, "turn/start").length > 0; }, "the turn");
  first.abort();
  await tick();
  turnEvent(run.server, "turn/completed", "interrupted");
  first.close();
  scenario.holdTurn = false;
  scenario.namedTurn = true;
  var next = await run.adapter.createQuery({ cwd: run.dir, model: "gpt-test", runtimeEnv: null, resumeSessionId: "thread-1" });
  var seen = [];
  var reader = (async function () { for await (var evt of next) { seen.push(evt); if (evt.yokeType === "result") break; } })();
  next.pushMessage("again");
  await reader;
  assert.equal(seen.some(function (e) { return e.yokeType === "interrupted"; }), false);
  assert.equal(callsOf(run.server, "turn/interrupt").length, 1, "only the first turn was stopped");
  next.close();
  await run.adapter.shutdown();
});
