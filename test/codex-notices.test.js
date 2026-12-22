"use strict";

// What a Codex session shows for web searches, usage limits, warnings and
// failed turns. The app-server is a stand-in process speaking the protocol over
// stdio, so the rows drive the real CodexAppServer dispatch and the real adapter
// event path; no Codex is run.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var FAKE_APP_SERVER = [
  'var threads = 0;',
  'var calls = [];',
  'var holding = false;',
  'var held = [];',
  'function write(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }',
  'require("readline").createInterface({ input: process.stdin }).on("line", function (line) {',
  '  var msg = JSON.parse(line);',
  '  if (msg.id === undefined) return;',
  '  if (!msg.method) return calls.push("response:" + msg.id);',
  '  calls.push(msg.method);',
  '  var result = {};',
  '  if (msg.method === "initialize") {',
  '    result = { userAgent: "x/0.167.2" };',
  '    (JSON.parse(process.env.FAKE_STARTUP || "[]")).forEach(write);',
  '  }',
  '  if (msg.method === "thread/start") result = { thread: { id: "thread-" + (++threads) } };',
  '  if (msg.method === "thread/resume") result = { thread: { id: msg.params.threadId } };',
  '  if (msg.method === "account/rateLimits/read") {',
  '    if (!process.env.FAKE_LIMITS) return write({ id: msg.id, error: { code: -32600, message: "no limits for this account" } });',
  '    result = { rateLimits: JSON.parse(process.env.FAKE_LIMITS) };',
  '  }',
  '  if (msg.method === "test/emit") msg.params.messages.forEach(write);',
  '  if (msg.method === "test/calls") result = { calls: calls };',
  '  if (msg.method === "test/hold") holding = true;',
  '  if (msg.method === "test/release") { holding = false; held.splice(0).forEach(write); }',
  '  if (holding && /^thread\\/(start|resume)$/.test(msg.method)) return held.push({ id: msg.id, result: result });',
  '  write({ id: msg.id, result: result });',
  '});',
].join("\n");

var appServerModule = require("../lib/yoke/codex-app-server");
var RealAppServer = appServerModule.CodexAppServer;
var servers = [];

function ProcessAppServer(executablePath, opts) {
  RealAppServer.call(this, process.execPath, opts);
  this.resolution = { path: process.execPath, version: "0.167.2" };
  servers.push(this);
}
ProcessAppServer.prototype = RealAppServer.prototype;
appServerModule.CodexAppServer = ProcessAppServer;

var codexModule = require("../lib/yoke/adapters/codex");
var { attachMessageProcessor } = require("../lib/sdk-message-processor");

var roots = [];
var adapters = [];
// Also after a failed row, whose app-server would otherwise keep the run open.
test.afterEach(function () { return Promise.all(adapters.splice(0).map(function (a) { return a.shutdown(); })); });
test.after(function () { roots.forEach(function (d) { fs.rmSync(d, { recursive: true, force: true }); }); });

function until(predicate, label) {
  return new Promise(function (resolve, reject) {
    var deadline = Date.now() + 5000;
    (function poll() {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error("timed out waiting for " + label));
      setTimeout(poll, 5);
    })();
  });
}

async function startAdapter(env) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-notices-"));
  roots.push(dir);
  fs.writeFileSync(path.join(dir, "app-server"), FAKE_APP_SERVER);
  var saved = { FAKE_LIMITS: process.env.FAKE_LIMITS, FAKE_STARTUP: process.env.FAKE_STARTUP };
  if (env && env.limits) process.env.FAKE_LIMITS = JSON.stringify(env.limits);
  if (env && env.startup) process.env.FAKE_STARTUP = JSON.stringify(env.startup);
  var adapter = codexModule.createCodexAdapter({
    cwd: dir,
    slug: "p",
    binaryProbe: { locate: function () { return null; }, fileId: function () { return null; } },
  });
  adapters.push(adapter);
  try {
    await adapter.init({ runtimeEnv: null });
  } finally {
    Object.keys(saved).forEach(function (key) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  }
  var server = servers[servers.length - 1];

  async function called(method) {
    return (await server.send("test/calls", {})).calls.filter(function (m) { return m === method; }).length;
  }

  // Resolves once the session's first request of the awaited method is out.
  async function session(awaited, options) {
    var method = awaited || "turn/start";
    var handle = await adapter.createQuery(Object.assign({ runtimeEnv: null, cwd: dir }, options));
    var events = [];
    (async function () { for await (var event of handle) events.push(event); })();
    var before = await called(method);
    handle.pushMessage("hello");
    var deadline = Date.now() + 5000;
    while (await called(method) === before) {
      if (Date.now() > deadline) throw new Error(method + " was not sent");
    }
    return { handle: handle, events: events, of: function (type) { return events.filter(function (e) { return e.yokeType === type; }); } };
  }

  function emit(messages) { return server.send("test/emit", { messages: messages }); }

  // Dispatch is synchronous and in order, so this has seen everything the server
  // wrote before it.
  function settle() { return new Promise(function (r) { setTimeout(r, 30); }); }

  return { adapter: adapter, server: server, session: session, emit: emit, settle: settle };
}

function note(method, params) { return { method: method, params: params }; }
function turnEnd(status, error) {
  return note("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: status, error: error || null } });
}
function item(phase, fields) {
  return note("item/" + phase, { threadId: "thread-1", turnId: "turn-1", item: Object.assign({ id: "ws-1", type: "webSearch" }, fields) });
}

// --- Web search ---

var SEARCH_ROWS = [
  { name: "search named at the start", started: { query: "codex", action: { type: "search", query: "codex" } }, completed: { query: "codex", action: { type: "search", query: "codex" } }, inputs: [{ query: "codex" }], result: "" },
  { name: "query only at completion", started: { query: "", action: null }, completed: { query: "late query", action: { type: "other" }, results: [{}, {}] }, inputs: [{ query: "late query" }], result: "2 results" },
  { name: "opened page", started: { query: "" }, completed: { query: "", action: { type: "openPage", url: "https://example.test/a" } }, inputs: [{ url: "https://example.test/a" }], result: "" },
  { name: "find in page", started: { query: "", action: { type: "findInPage", url: "https://example.test/a", pattern: "steer" } }, completed: { query: "", action: { type: "findInPage", url: "https://example.test/a", pattern: "steer" } }, inputs: [{ url: "https://example.test/a", pattern: "steer" }], result: "" },
];

SEARCH_ROWS.forEach(function (row) {
  test("web search card: " + row.name, async function () {
    var run = await startAdapter();
    var s = await run.session();
    await run.emit([item("started", row.started), item("completed", row.completed)]);
    await run.settle();
    assert.equal(s.of("tool_start").length, 1);
    assert.deepEqual(s.of("tool_executing").map(function (e) { return e.input; }), row.inputs);
    assert.deepEqual(s.of("tool_result").map(function (e) { return [e.toolId, e.content, e.isError]; }), [["ws-1", row.result, false]]);
  });
});

// --- Warnings, errors and failed turns ---

var NOTICE_ROWS = [
  { name: "warning", send: [note("warning", { threadId: "thread-1", message: "w" })], diagnostics: ["w"] },
  { name: "guardianWarning", send: [note("guardianWarning", { threadId: "thread-1", message: "g" })], diagnostics: ["g"] },
  { name: "configWarning keeps the path out", send: [note("configWarning", { summary: "s", details: "d", path: "/home/u/.codex/config.toml" })], diagnostics: ["s\nd"] },
  { name: "deprecationNotice", send: [note("deprecationNotice", { summary: "old" })], diagnostics: ["old"] },
  { name: "retried error", send: [note("error", { threadId: "thread-1", turnId: "turn-1", willRetry: true, error: { message: "reconnecting" } })], diagnostics: ["reconnecting"] },
  { name: "final error then failed turn is one chat error", send: [note("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error: { message: "boom" } }), turnEnd("failed", { message: "boom" })], diagnostics: [], errors: ["boom"] },
  { name: "failed turn that names no error", send: [note("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error: { message: "boom" } }), turnEnd("failed")], diagnostics: [], errors: ["boom"] },
  { name: "final error in a turn that does not fail", send: [note("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error: { message: "boom" } }), turnEnd("completed")], diagnostics: ["boom"] },
];

NOTICE_ROWS.forEach(function (row) {
  test("codex notice: " + row.name, async function () {
    var run = await startAdapter();
    var s = await run.session();
    await run.emit(row.send);
    await run.settle();
    assert.deepEqual(s.of("diagnostic").map(function (e) { return e.message; }), row.diagnostics);
    s.of("diagnostic").forEach(function (e) { assert.deepEqual([e.severity, e.source], ["warning", "codex"]); });
    var errors = s.of("result").filter(function (e) { return e.subtype === "error_during_execution"; });
    assert.deepEqual(errors.map(function (e) { return e.errors[0]; }), row.errors || []);
    assert.equal(s.of("error").length, 0);
  });
});

test("a warning sent before any session is listening reaches the first turn", async function () {
  var run = await startAdapter({ startup: [note("configWarning", { summary: "early" })] });
  var s = await run.session();
  await run.settle();
  assert.deepEqual(s.of("diagnostic").map(function (e) { return e.message; }), ["early"]);
});

// --- Which session hears what ---

var LIMITS = { primary: { usedPercent: 100, resetsAt: 1900000000 }, secondary: { usedPercent: 10 } };

var ROUTING_ROWS = [
  { name: "rate limit update", send: note("account/rateLimits/updated", { rateLimits: LIMITS }), type: "rate_limit", counts: [2, 2] },
  { name: "configWarning", send: note("configWarning", { summary: "s" }), type: "diagnostic", counts: [1, 1] },
  { name: "deprecationNotice", send: note("deprecationNotice", { summary: "s" }), type: "diagnostic", counts: [1, 1] },
  { name: "warning with no thread", send: note("warning", { threadId: null, message: "s" }), type: "diagnostic", counts: [1, 1] },
  { name: "warning for one thread", send: note("warning", { threadId: "thread-2", message: "s" }), type: "diagnostic", counts: [0, 1] },
  { name: "unknown server notification", send: note("skills/changed", {}), type: "diagnostic", counts: [0, 0] },
];

ROUTING_ROWS.forEach(function (row) {
  test("routing on a shared app-server: " + row.name, async function () {
    var run = await startAdapter();
    var sessions = [await run.session(), await run.session()];
    await run.emit([row.send]);
    await run.settle();
    assert.deepEqual(sessions.map(function (s) { return s.of(row.type).length; }), row.counts);
  });
});

// --- Usage limits ---

function statuses(s) { return s.of("rate_limit").map(function (e) { return e.rateLimitInfo.status; }); }

test("limits are read once per app-server and each session is shown them once without reading as a hit", async function () {
  var run = await startAdapter({ limits: LIMITS });
  var first = await run.session();
  var second = await run.session();
  await run.settle();
  assert.deepEqual(statuses(first), ["allowed_warning", "allowed"]);
  assert.deepEqual(statuses(second), ["allowed_warning", "allowed"]);
  var reads = (await run.server.send("test/calls", {})).calls.filter(function (m) { return m === "account/rateLimits/read"; });
  assert.equal(reads.length, 1);
});

test("a session that starts later is shown the latest limits, not the ones first read", async function () {
  var run = await startAdapter({ limits: LIMITS });
  await run.session();
  await run.emit([note("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 90, resetsAt: 1900000000 } } })]);
  var later = await run.session();
  await run.settle();
  assert.deepEqual(later.of("rate_limit").map(function (e) { return e.rateLimitInfo.utilization; }), [0.9, 0.1]);
});

test("a failed limits read shows nothing and the turn runs", async function () {
  var run = await startAdapter();
  var s = await run.session();
  await run.emit([turnEnd("completed")]);
  await run.settle();
  assert.deepEqual(statuses(s), []);
  assert.equal(s.of("result").length, 1);
});

// The message processor the console runs, with auto-continue on; resumes lists
// the (session, time) pairs it scheduled.
function processorWithResumes() {
  var resumes = [];
  var sm = {
    skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null,
    currentModel: null, _savedDefaultModel: null,
    sendAndRecord: function () {}, sendToSession: function () {},
    saveSessionFile: function () {}, broadcastSessionList: function () {},
    modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
  };
  var processor = attachMessageProcessor({
    sm: sm, send: function () {}, slug: "t", cwd: os.tmpdir(), pushModule: null,
    getNotificationsModule: function () { return null; },
    adapter: { vendor: "codex" }, onProcessingChanged: function () {}, onTurnDone: null,
    opts: {
      getAutoContinueSetting: function () { return true; },
      scheduleRateLimitResume: function (session, at) { resumes.push([session.localId, at]); },
    },
    discoverSkillDirs: function () { return []; }, mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; }, discoverSkillsWithMeta: function () { return []; },
    mergeSkillsWithMeta: function () { return []; }, getSDK: null,
  });
  function run(localId, events) {
    var session = {
      localId: localId, cliSessionId: null, vendor: "codex", history: [], messageUUIDs: [], blocks: {},
      sentToolResults: {}, pendingPermissions: {}, pendingElicitations: {}, pendingAskUser: {},
      activeTaskToolIds: {}, taskIdMap: {}, streamedText: false, responsePreview: "", isProcessing: true,
      loop: null, queryInstance: {},
    };
    events.forEach(function (event) { processor.processSDKMessage(session, event); });
  }
  return { run: run, resumes: resumes };
}

var REACHED = note("account/rateLimits/updated", { rateLimits: { primary: LIMITS.primary } });
var HIT = { message: "limit", codexErrorInfo: "usageLimitExceeded" };
var SCHEDULED = [[1, 1900000000000]];
function finalError(error) { return note("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error: error }); }

var LIMIT_HIT_ROWS = [
  { name: "failed turn", send: [REACHED, turnEnd("failed", HIT)], resumes: SCHEDULED },
  { name: "cause named by the final error", send: [REACHED, finalError(HIT), turnEnd("failed")], resumes: SCHEDULED },
  { name: "turn/failed", send: [REACHED, note("turn/failed", { threadId: "thread-1", turn: { id: "turn-1" }, error: HIT })], resumes: SCHEDULED },
  { name: "final error's cause, null on the failed turn", send: [REACHED, finalError(HIT), turnEnd("failed", { message: "limit", codexErrorInfo: null })], resumes: SCHEDULED },
  { name: "final error's cause, null on turn/failed", send: [REACHED, finalError(HIT), note("turn/failed", { threadId: "thread-1", turn: { id: "turn-1" }, error: { message: "limit", codexErrorInfo: null } })], resumes: SCHEDULED },
  { name: "rate limit that is not the usage limit", send: [REACHED, turnEnd("failed", { message: "slow down", codexErrorInfo: "rateLimitExceeded" })], resumes: [] },
  { name: "no reached window known", send: [turnEnd("failed", HIT)], resumes: [] },
];

LIMIT_HIT_ROWS.forEach(function (row) {
  test("auto-continue follows the turn the limit stopped: " + row.name, async function () {
    var run = await startAdapter();
    var sessions = [await run.session(), await run.session()];
    await run.emit(row.send.concat(note("turn/completed", { threadId: "thread-2", turn: { id: "turn-2", status: "completed" } })));
    await run.settle();
    var processor = processorWithResumes();
    sessions.forEach(function (s, i) { processor.run(i + 1, s.events); });
    assert.deepEqual(processor.resumes, row.resumes);
  });
});

// --- A session that is starting ---

function approval(id, threadId) {
  return { id: id, method: "item/commandExecution/requestApproval", params: { threadId: threadId, turnId: "t", itemId: "c" + id, command: threadId } };
}

// Everything another thread can send that a session would show or act on.
var THEIRS = [
  note("thread/started", { thread: { id: "thread-other" } }),
  note("turn/completed", { threadId: "thread-other", turn: { id: "t", status: "failed", error: { message: "their failure" } } }),
  note("turn/failed", { threadId: "thread-other", turn: { id: "t" }, error: { message: "their failure" } }),
  note("item/completed", { threadId: "thread-other", turnId: "t", item: { id: "e", type: "error", message: "their item" } }),
  note("turn/completed", { threadId: "thread-other", turn: { id: "u", status: "failed", error: HIT } }),
  note("warning", { threadId: "thread-other", message: "their warning" }),
  approval(901, "thread-other"),
];

var STARTING_ROWS = [
  { name: "thread/start", thread: "thread-1", resume: null },
  { name: "thread/resume", thread: "thread-mine", resume: "thread-mine" },
];

STARTING_ROWS.forEach(function (row) {
  test("another thread has no effect on a session during " + row.name, async function () {
    var run = await startAdapter();
    await run.server.send("test/hold", {});
    var asked = [];
    var s = await run.session(row.name, {
      resumeSessionId: row.resume,
      canUseTool: function (tool, input) { asked.push(input.command); return Promise.resolve({ behavior: "allow" }); },
    });
    await run.emit([REACHED, note("warning", { threadId: row.thread, message: "first" })]
      .concat(THEIRS)
      .concat(approval(902, row.thread), note("warning", { threadId: row.thread, message: "second" })));
    await run.settle();
    await run.server.send("test/release", {});
    await run.settle();
    assert.deepEqual(s.of("diagnostic").map(function (e) { return e.message; }), ["first", "second"]);
    assert.deepEqual(s.of("result"), []);
    // The account's own limits still arrive; the other thread's hit does not.
    assert.equal(statuses(s).indexOf("rejected"), -1);
    assert.deepEqual(asked, [row.thread]);
    var answered = (await run.server.send("test/calls", {})).calls.filter(function (c) { return c.indexOf("response:") === 0; });
    assert.deepEqual(answered, ["response:902"]);
  });
});
