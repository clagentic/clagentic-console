"use strict";
// What a Codex thread is asked to run with when the sandbox, approval policy or
// web search of its session changes. The app-server is a stand-in that, like Codex, keeps
// the values of a thread it has loaded when it is resumed again, and takes new
// ones only after thread/unsubscribe, cannot resume a thread on which nothing
// ran, and tells a thread's events to that thread's handler. No Codex is run.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var codexAppServerModule = require("../lib/yoke/codex-app-server");

var TYPES = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
var current = null;

// faults: held (values Codex answers whatever is asked), untold, unsubscribe,
// resume (errors), status (of a loaded thread), late (a turn whose end is told
// after its thread reads idle), own (Codex's own web_search), look (config/read
// fails).
function FakeAppServer() {
  this.resolution = { path: "/usr/local/bin/codex", version: "0.162.1", source: "path" };
  this.started = false;
  this.calls = [];
  this.turns = [];
  this.handlers = [];
  this.exits = [];
  this.threads = new Map();
  this.born = new Set();
  this.history = {};
  this.faults = {};
  this.count = 0;
  current = this;
}
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () { this.started = false; };
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.respond = function () {};
FakeAppServer.prototype.onExit = function (fn) { this.exits.push(fn); return function () {}; };
FakeAppServer.prototype.die = function () { this.started = false; this.exits.forEach(function (fn) { fn(); }); };
FakeAppServer.prototype.addEventHandler = function (fn) { var h = { fn: fn }; this.handlers.push(h); return h; };
FakeAppServer.prototype.removeEventHandler = function (h) { this.handlers = this.handlers.filter(function (x) { return x !== h; }); };
FakeAppServer.prototype.updateHandlerThreadId = function (h, id) { h.threadId = id; };
FakeAppServer.prototype.emit = function (method, params) {
  this.handlers.slice().forEach(function (h) { if (!h.threadId || h.threadId === params.threadId) h.fn({ method: method, params: params }); });
};
// Puts something on a thread, which from then on can be resumed.
FakeAppServer.prototype.ran = function (threadId, what) {
  (this.history[threadId] || (this.history[threadId] = [])).push(what);
};
FakeAppServer.prototype.answer = function (id) {
  var held = this.faults.held || this.threads.get(id);
  if (this.faults.untold) return { thread: { id: id } };
  return { thread: { id: id }, sandbox: { type: TYPES[held.sandbox] }, approvalPolicy: held.approvalPolicy };
};
FakeAppServer.prototype.send = function (method, params) {
  var self = this;
  this.calls.push({ method: method, params: params });
  if (method === "initialize") return Promise.resolve({ userAgent: "clagentic-console/0.162.1 (test)" });
  if (method === "model/list") return Promise.resolve({ data: [{ model: "gpt-test", isDefault: true }] });
  if (method === "skills/list") return Promise.resolve({ data: [] });
  if (method === "thread/start" || method === "thread/resume") {
    var id = params.threadId || "thread-" + (++this.count);
    if (method === "thread/resume" && this.faults.resume) return Promise.reject(new Error(this.faults.resume));
    if (method === "thread/start") this.born.add(id);
    else if (this.born.has(id) && !this.history[id]) return Promise.reject(new Error("no rollout found for thread id " + id));
    if (!this.threads.has(id)) this.threads.set(id, { sandbox: params.sandbox, approvalPolicy: params.approvalPolicy, search: params.config && params.config.web_search });
    return Promise.resolve(this.answer(id));
  }
  if (method === "thread/read") return Promise.resolve({ thread: { id: params.threadId, status: { type: this.faults.status || "idle" } } });
  if (method === "thread/unsubscribe") {
    if (this.faults.unsubscribe) return Promise.reject(new Error("cannot unsubscribe"));
    this.threads.delete(params.threadId);
    if (this.faults.late) this.emit("turn/completed", { threadId: params.threadId, turn: { id: "old", status: "completed" } });
    return Promise.resolve({ status: "unsubscribed" });
  }
  if (method === "config/read") {
    if (this.faults.look) return Promise.reject(new Error("no config"));
    return Promise.resolve({ config: { web_search: this.faults.own || null } });
  }
  if (method === "thread/fork") {
    var forked = "thread-" + (++this.count);
    this.history[forked] = this.history[params.threadId].slice();
    this.threads.set(forked, { sandbox: "danger-full-access", approvalPolicy: "never" });
    return Promise.resolve({ thread: { id: forked } });
  }
  if (method === "thread/shellCommand") {
    this.ran(params.threadId, "! " + params.command);
    var shell = { threadId: params.threadId, turn: { id: "shell-1", status: "completed" } };
    this.endShell = function () {
      self.emit("turn/started", shell);
      self.emit("item/completed", { threadId: params.threadId, turnId: "shell-1", item: { id: "c1", type: "commandExecution", command: params.command, aggregatedOutput: "out", exitCode: 0, status: "completed" } });
      self.emit("turn/completed", shell);
    };
    if (!this.faults.holdShell) setImmediate(this.endShell);
    return Promise.resolve({});
  }
  if (method === "turn/start") {
    var values = this.threads.get(params.threadId);
    this.ran(params.threadId, params.input[0].text);
    this.turns.push({ thread: params.threadId, search: values.search, history: this.history[params.threadId].slice(), sandbox: values.sandbox, approvalPolicy: values.approvalPolicy });
    var turnId = "turn-" + this.turns.length;
    setImmediate(function () { self.emit("item/agentMessage/delta", { threadId: params.threadId, itemId: "m" + turnId, delta: "answer on " + params.threadId }); });
    setImmediate(function () { self.emit("turn/completed", { threadId: params.threadId, turn: { id: turnId, status: "completed" } }); });
    return Promise.resolve({ turn: { id: turnId } });
  }
  return Promise.resolve({});
};
codexAppServerModule.CodexAppServer = FakeAppServer;

var codexModule = require("../lib/yoke/adapters/codex");
var { createSDKBridge } = require("../lib/sdk-bridge");
var { attachSessions } = require("../lib/project-sessions");
var { createProjectAccess } = require("../lib/project-access");

var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-access-"));
fs.mkdirSync(path.join(tmp, ".claude", "skills", "deploy"), { recursive: true });
fs.writeFileSync(path.join(tmp, ".claude", "skills", "deploy", "SKILL.md"), "# deploy\n");

function until(predicate, label) {
  return new Promise(function (resolve, reject) {
    var deadline = Date.now() + 2000;
    (function poll() {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error("timed out waiting for " + label));
      setTimeout(poll, 5);
    })();
  });
}

function makeAdapter() {
  return codexModule.createCodexAdapter({ cwd: tmp, slug: "p", binaryProbe: {
    locate: function () { return "/usr/local/bin/codex"; },
    fileId: function () { return "1"; },
    resolve: function () { return { path: "/usr/local/bin/codex", version: "0.162.1" }; },
  } });
}

var FULL = { approvalPolicy: "never", sandboxMode: "danger-full-access" };
var READ = { approvalPolicy: "on-request", sandboxMode: "read-only" };
var OPEN_FULL = { sandbox: "danger-full-access", approvalPolicy: "never" };
var TIGHT = { sandbox: "read-only", approvalPolicy: "on-request" };

// One query on the adapter, with everything it says kept.
async function query(adapter, values, more) {
  var handle = await adapter.createQuery(Object.assign({ cwd: tmp, runtimeEnv: null, adapterOptions: { CODEX: values } }, more));
  var q = { handle: handle, events: [], server: current };
  q.done = (async function () { for await (var e of handle) q.events.push(e); })();
  q.results = function () { return q.events.filter(function (e) { return e.yokeType === "result"; }); };
  q.said = function (pattern) { return q.events.filter(function (e) { return pattern.test(JSON.stringify(e)); }); };
  q.turn = async function (text) {
    var was = q.results().length;
    handle.pushMessage(text || "go");
    await until(function () { return q.results().length > was; }, "the end of " + (text || "go"));
    return q.server.turns[q.server.turns.length - 1];
  };
  return q;
}
function ran(turn) { return { sandbox: turn.sandbox, approvalPolicy: turn.approvalPolicy }; }
function methods(server) { return server.calls.map(function (c) { return c.method; }).filter(function (m) { return /unsubscribe|resume/.test(m); }); }

// The page's message, through the session handlers, the bridge and the adapter.
async function page() {
  var adapter = makeAdapter();
  var viewed = null;
  var noop = function () {};
  var sm = {
    sessions: new Map(), modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "codex", currentBetas: [],
    saveSessionFile: noop, broadcastSessionList: noop, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: noop, sendAndRecord: noop, sendToSession: noop,
  };
  var bridge = createSDKBridge({ cwd: tmp, slug: "p", sessionManager: sm, send: noop, adapter: adapter, adapters: { codex: adapter }, onProcessingChanged: noop, getConfig: null });
  var handlers = attachSessions({
    cwd: tmp, slug: "p", osUsers: false, sm: sm, sdk: bridge, clients: new Set(), send: noop, sendTo: noop,
    sendToSession: noop, sendToSessionOthers: noop, opts: {}, usersModule: { getEffectivePermissions: function () { return {}; } },
    getSessionForWs: function () { return viewed; }, adapter: adapter, onProcessingChanged: noop,
    projectAccess: createProjectAccess({ users: {}, onGetProjectAccess: null, isMultiUser: function () { return false; } }),
  });
  viewed = {
    localId: 1, vendor: "codex", history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {}, pendingAskUser: {},
    pendingElicitations: {}, activeTaskToolIds: {}, messageUUIDs: [], _isCountedLive: false,
    codexSandbox: "danger-full-access", codexApproval: "never",
  };
  sm.sessions.set(1, viewed);
  return {
    session: viewed,
    pick: function (type, field, value) {
      var message = { type: type };
      message[field] = value;
      handlers.handleSessionsMessage({ readyState: 1, send: noop }, message);
    },
    say: async function (text) {
      var was = current && !viewed.isProcessing ? current.turns.length : 0;
      viewed.isProcessing = true;
      if (viewed.queryInstance) bridge.pushMessage(viewed, text);
      else await bridge.startQuery(viewed, text, null, null);
      await until(function () { return current.turns.length > was && !viewed.isProcessing; }, "the turn of " + text);
      viewed.cliSessionId = viewed.cliSessionId || "thread-1";
      return ran(current.turns[current.turns.length - 1]);
    },
    close: function () {
      viewed.queryInstance.close();
      return until(function () { return !viewed.queryInstance; }, "the end of the query");
    },
    adapter: adapter,
  };
}

var ROWS = [
  { name: "page: a tighter sandbox and approval policy reach an open query", run: async function () {
    var p = await page();
    assert.deepEqual(await p.say("one"), OPEN_FULL);
    p.pick("set_codex_sandbox", "sandbox", "read-only");
    p.pick("set_codex_approval", "approval", "on-request");
    assert.deepEqual(await p.say("two"), TIGHT);
    await p.adapter.shutdown();
  } },
  { name: "page: they reach a query that continues the session on the same server", run: async function () {
    var p = await page();
    await p.say("one");
    await p.close();
    p.pick("set_codex_sandbox", "sandbox", "read-only");
    p.pick("set_codex_approval", "approval", "on-request");
    assert.deepEqual(await p.say("two"), TIGHT);
    await p.adapter.shutdown();
  } },
  { name: "page: web search reaches an open query and a continued one, and clearing it gives Codex its own again", run: async function () {
    var p = await page();
    var searched = function () { return current.turns[current.turns.length - 1].search; };
    await p.say("one");
    assert.equal(searched(), undefined);
    p.pick("set_codex_websearch", "webSearch", "disabled");
    await p.say("two");
    assert.equal(searched(), "disabled");
    p.pick("set_codex_websearch", "webSearch", "");
    await p.say("three");
    assert.equal(searched(), undefined);
    await p.close();
    p.pick("set_codex_websearch", "webSearch", "cached");
    await p.say("four");
    assert.equal(searched(), "cached");
    await p.close();
    p.pick("set_codex_websearch", "webSearch", "");
    await p.say("five");
    assert.equal(searched(), undefined);
    await p.adapter.shutdown();
  } },
  { name: "web search: what is sent is never looser than Codex's own, and nothing is when the look fails", run: async function (adapter) {
    var rows = [
      // chosen, Codex's own, the look fails, sent
      ["disabled", "live", false, "disabled"], ["disabled", null, true, "disabled"],
      ["live", null, false, "live"], ["live", "live", false, "live"], ["live", "cached", false, undefined],
      ["live", "disabled", false, undefined], ["cached", "live", false, "cached"], ["cached", "disabled", false, undefined],
      ["cached", "indexed", false, undefined], ["live", null, true, undefined], [undefined, "live", false, undefined],
    ];
    await query(adapter, READ);
    for (var row of rows) {
      current.faults = { own: row[1], look: row[2] };
      var q = await query(adapter, Object.assign({ webSearchMode: row[0] }, READ));
      assert.equal((await q.turn()).search, row[3], row.join(" "));
      q.handle.close();
    }
  } },
  { name: "web search changed before a thread's first turn: a new thread has it, with the console's tools", run: async function (adapter) {
    var answer = null;
    var q = await query(adapter, FULL, { toolBridgeCredential: "credential", canUseTool: function () { return new Promise(function (resolve) { answer = resolve; }); } });
    var turn = q.turn("run $deploy");
    await until(function () { return answer; }, "the question");
    q.handle.setAccess(Object.assign({ webSearchMode: "disabled" }, FULL));
    answer({ behavior: "allow" });
    assert.equal((await turn).search, "disabled");
    assert.equal((await turn).thread, "thread-2");
    var last = q.server.calls.filter(function (c) { return c.method === "thread/start"; }).pop();
    assert.deepEqual(Object.keys(last.params.config).sort(), ["mcp_servers.clay-tools", "web_search"]);
  } },
  { name: "a fork's first turn runs with the values of its session, web search among them", run: async function (adapter) {
    var values = Object.assign({ webSearchMode: "disabled" }, READ);
    var first = await query(adapter, FULL);
    await first.turn();
    var fork = await adapter.forkSession("thread-1", { runtimeEnv: null });
    var q = await query(adapter, values, { resumeSessionId: fork.sessionId });
    var turn = await q.turn();
    assert.deepEqual(ran(turn), TIGHT);
    assert.equal(turn.search, "disabled");
  } },
  { name: "the approval policy alone, there and back", run: async function (adapter) {
    var q = await query(adapter, { approvalPolicy: "never", sandboxMode: "read-only" });
    assert.equal((await q.turn()).approvalPolicy, "never");
    q.handle.setAccess(READ);
    assert.equal((await q.turn()).approvalPolicy, "on-request");
    q.handle.setAccess({ approvalPolicy: "never", sandboxMode: "read-only" });
    assert.equal((await q.turn()).approvalPolicy, "never");
  } },
  { name: "a change of nothing lets no thread go", run: async function (adapter) {
    var q = await query(adapter, READ);
    await q.turn();
    q.handle.setAccess(READ);
    await q.turn();
    assert.deepEqual(methods(q.server), []);
  } },
  { name: "a change made while a skill question is open holds for that turn", run: async function (adapter) {
    var answer = null;
    var q = await query(adapter, FULL, { canUseTool: function () { return new Promise(function (resolve) { answer = resolve; }); } });
    await q.turn();
    var turn = q.turn("run $deploy");
    await until(function () { return answer; }, "the question");
    q.handle.setAccess(READ);
    answer({ behavior: "allow" });
    assert.deepEqual(ran(await turn), TIGHT);
    assert.equal(q.server.turns.length, 2);
  } },
  { name: "the same at a thread's first message: a new thread, with the console's tools, whose turn ends", run: async function (adapter) {
    var answer = null;
    var q = await query(adapter, FULL, { toolBridgeCredential: "credential", canUseTool: function () { return new Promise(function (resolve) { answer = resolve; }); } });
    var turn = q.turn("run $deploy");
    await until(function () { return answer; }, "the question");
    q.handle.setAccess(READ);
    answer({ behavior: "allow" });
    assert.deepEqual(ran(await turn), TIGHT);
    assert.equal((await turn).thread, "thread-2");
    assert.equal(q.said(/answer on thread-2/).length, 1);
    assert.equal(q.results()[0].sessionId, "thread-2");
    assert.deepEqual(methods(q.server), []);
    var starts = q.server.calls.filter(function (c) { return c.method === "thread/start"; });
    assert.ok(starts[1].params.config["mcp_servers.clay-tools"]);
    assert.deepEqual(starts[1].params.config, starts[0].params.config);
  } },
  { name: "a command typed before the first turn keeps its thread; a change made while it runs waits for it", run: async function (adapter) {
    var answer = null;
    var q = await query(adapter, FULL, { canUseTool: function () { return new Promise(function (resolve) { answer = resolve; }); } });
    var turn = q.turn("run $deploy");
    await until(function () { return answer; }, "the question");
    q.server.faults.holdShell = true;
    var command = q.handle.runUserShellCommand("make", tmp, 10000, 1000);
    q.handle.setAccess(READ);
    answer({ behavior: "allow" });
    await new Promise(function (resolve) { setTimeout(resolve, 30); });
    assert.deepEqual(methods(q.server), []);
    assert.equal(q.server.turns.length, 0);
    q.server.endShell();
    assert.equal((await command).output, "out");
    var done = await turn;
    assert.deepEqual(ran(done), TIGHT);
    assert.equal(done.thread, "thread-1");
    assert.deepEqual(done.history, ["! make", "run $deploy"]);
  } },
  { name: "a refusal before the first turn names no thread, and the next message works", run: async function (adapter) {
    var q = await query(adapter, FULL);
    await q.turn();
    q.server.faults.held = OPEN_FULL;
    var other = await query(adapter, READ);
    other.handle.pushMessage("go");
    await until(function () { return other.results().length === 1; }, "the refusal");
    assert.match(other.results()[0].errors[0], /looser than chosen/);
    assert.equal(other.results()[0].sessionId, null);
    assert.equal(other.server.turns.length, 1);
    other.server.faults.held = null;
    assert.deepEqual(ran(await other.turn("again")), TIGHT);
    assert.equal(other.results()[1].sessionId, "thread-3");
  } },
  { name: "the tool policy allow-all asks never, and what was chosen holds after it", run: async function (adapter) {
    var q = await query(adapter, READ, { toolPolicy: "allow-all" });
    assert.equal((await q.turn()).approvalPolicy, "never");
    q.handle.setToolPolicy("ask");
    assert.equal((await q.turn()).approvalPolicy, "on-request");
  } },
  { name: "looser values: no turn, each message gets its word, the kept value lets one run", run: async function (adapter) {
    var q = await query(adapter, FULL);
    await q.turn();
    q.server.faults.held = OPEN_FULL;
    q.handle.setAccess(READ);
    q.handle.pushMessage("first");
    q.handle.pushMessage("second");
    await until(function () { return q.results().length === 3; }, "both refusals");
    q.results().slice(1).forEach(function (r) { assert.match(r.errors[0], /Full Access and the approval policy Auto/); });
    assert.equal(q.server.turns.length, 1);
    q.handle.setAccess(FULL);
    assert.deepEqual(ran(await q.turn("third")), OPEN_FULL);
  } },
  { name: "tighter values are no fault", run: async function (adapter) {
    var q = await query(adapter, READ);
    await q.turn();
    q.server.faults.held = TIGHT;
    q.handle.setAccess(FULL);
    await q.turn();
    assert.equal(q.server.turns.length, 2);
  } },
  { name: "an answer without the values: the turn runs and the session is told nothing", run: async function (adapter) {
    var q = await query(adapter, FULL);
    await q.turn();
    q.server.faults.untold = true;
    q.handle.setAccess(READ);
    assert.deepEqual(ran(await q.turn()), TIGHT);
    assert.equal(q.said(/diagnostic/).length, 0);
  } },
  { name: "an unsubscribe that fails: the resume follows and its answer decides", run: async function (adapter) {
    var q = await query(adapter, FULL);
    await q.turn();
    q.server.faults.unsubscribe = true;
    q.handle.setAccess(READ);
    q.handle.pushMessage("go");
    await until(function () { return q.results().length === 2; }, "the refusal");
    assert.deepEqual(methods(q.server), ["thread/unsubscribe", "thread/resume"]);
    assert.match(q.results()[1].errors[0], /looser than chosen/);
  } },
  { name: "a resume that fails after an unsubscribe: no turn, and the next message takes it up", run: async function (adapter) {
    var q = await query(adapter, FULL);
    await q.turn();
    q.server.faults.resume = "resume failed";
    q.handle.setAccess(READ);
    q.handle.pushMessage("lost");
    await until(function () { return q.results().length === 2; }, "the error");
    assert.match(q.results()[1].errors[0], /resume failed/);
    q.server.faults.resume = null;
    assert.deepEqual(ran(await q.turn("again")), TIGHT);
    assert.equal(q.server.turns.length, 2);
  } },
  { name: "an earlier turn is waited for and said once; its end is not this one's; usage passes", run: async function (adapter) {
    var first = await query(adapter, FULL);
    await first.turn();
    first.handle.close();
    first.server.faults.status = "active";
    var q = await query(adapter, READ, { resumeSessionId: "thread-1" });
    q.handle.pushMessage("later");
    await until(function () { return q.said(/still running/).length === 1; }, "the line");
    q.server.emit("turn/completed", { threadId: "thread-1", turn: { id: "old", status: "completed" } });
    q.server.emit("warning", { threadId: "thread-1", message: "a notice" });
    await until(function () { return q.said(/a notice/).length === 1; }, "the notice");
    assert.deepEqual(methods(q.server), []);
    assert.equal(q.results().length, 0);
    q.server.faults.status = "idle";
    q.server.faults.late = true;
    q.server.emit("thread/status/changed", { threadId: "thread-1", status: { type: "idle" } });
    await until(function () { return q.results().length === 1; }, "the turn");
    assert.deepEqual(ran(q.server.turns[1]), TIGHT);
    assert.equal(q.said(/still running/).length, 1);
    assert.equal(q.server.calls.filter(function (c) { return c.method === "thread/resume"; })[0].params.excludeTurns, true);
  } },
  { name: "a stop ends the wait for an earlier turn", run: async function (adapter) {
    var first = await query(adapter, FULL);
    await first.turn();
    first.server.faults.status = "active";
    var q = await query(adapter, READ, { resumeSessionId: "thread-1" });
    q.handle.pushMessage("later");
    await until(function () { return q.said(/still running/).length === 1; }, "the line");
    q.handle.abort();
    await q.done;
    assert.deepEqual(methods(q.server), []);
  } },
  { name: "the end of the server ends the wait with an error", run: async function (adapter) {
    var first = await query(adapter, FULL);
    await first.turn();
    first.server.faults.status = "active";
    var q = await query(adapter, READ, { resumeSessionId: "thread-1" });
    q.handle.pushMessage("later");
    await until(function () { return q.said(/still running/).length === 1; }, "the line");
    q.server.die();
    await q.done;
    assert.equal(q.results().length, 1);
    assert.equal(q.results()[0].subtype, "error_during_execution");
  } },
];

ROWS.forEach(function (row) {
  test(row.name, async function () {
    var adapter = makeAdapter();
    try {
      await adapter.init({ cwd: tmp, runtimeEnv: null, clayPort: 1 });
      await row.run(adapter);
    } finally {
      await adapter.shutdown();
    }
  });
});
