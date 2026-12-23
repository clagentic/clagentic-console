"use strict";
// What a stopped Codex turn does until it has ended, through the real bridge and
// the real Codex adapter. The app-server is a stand-in that takes, refuses or
// does not answer turn/interrupt and can end; no Codex is run.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var codexAppServerModule = require("../lib/yoke/codex-app-server");
var servers = [];
// What turn/interrupt does: "take", "refuse", "silent" or "completes".
var interrupt = "take";

function FakeAppServer() {
  this.resolution = { path: "/usr/local/bin/codex", version: "0.162.1", source: "path" };
  this.started = false;
  this.stopped = false;
  this.calls = [];
  this.answers = [];
  this.handlers = [];
  this.exitListeners = [];
  this.threads = 0;
  this.turns = 0;
  servers.push(this);
}
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () {
  var self = this;
  this.started = false;
  this.stopped = true;
  setImmediate(function () { self.die(); });
};
FakeAppServer.prototype.die = function () {
  this.started = false;
  this.exitListeners.slice().forEach(function (fn) { fn(); });
};
FakeAppServer.prototype.onExit = function (fn) {
  var self = this;
  this.exitListeners.push(fn);
  return function () { self.exitListeners = self.exitListeners.filter(function (x) { return x !== fn; }); };
};
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.respond = function (id, result) { this.answers.push({ id: id, result: result }); };
FakeAppServer.prototype.send = function (method, params, timeoutMs) {
  var self = this;
  this.calls.push({ method: method, params: params });
  if (method === "initialize") return Promise.resolve({ userAgent: "clagentic-console/0.162.1 (test)" });
  if (method === "model/list") return Promise.resolve({ data: [{ model: "gpt-test", isDefault: true }] });
  if (method === "skills/list") return Promise.resolve({ data: [] });
  if (method === "thread/start") return Promise.resolve({ thread: { id: "thread-" + (++this.threads) } });
  if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId } });
  if (method === "turn/start") return Promise.resolve({ turn: { id: params.threadId + "/turn-" + (++this.turns) } });
  if (method === "turn/interrupt") {
    if (interrupt === "take") return Promise.resolve({});
    if (interrupt === "refuse") return Promise.reject(new Error("that turn cannot be stopped"));
    if (interrupt === "completes") setImmediate(function () { self.complete(params.threadId, params.turnId); });
    return new Promise(function (resolve, reject) {
      setTimeout(function () { reject(new Error("Request timeout: turn/interrupt")); }, timeoutMs);
    });
  }
  return Promise.resolve({});
};
FakeAppServer.prototype.emit = function (msg) {
  this.handlers.slice().forEach(function (h) { if (h.threadId === null || h.threadId === msg.params.threadId) h.fn(msg); });
};
FakeAppServer.prototype.complete = function (threadId, turnId) {
  this.emit({ method: "turn/completed", params: { threadId: threadId, turn: { id: turnId, status: "completed" } } });
};
FakeAppServer.prototype.addEventHandler = function (fn) { var h = { fn: fn, threadId: null }; this.handlers.push(h); return h; };
FakeAppServer.prototype.removeEventHandler = function (h) { this.handlers = this.handlers.filter(function (x) { return x !== h; }); };
FakeAppServer.prototype.updateHandlerThreadId = function (h, id) { h.threadId = id; };
codexAppServerModule.CodexAppServer = FakeAppServer;

var codexModule = require("../lib/yoke/adapters/codex");
var { createSDKBridge } = require("../lib/sdk-bridge");
var sessionEnd = require("../lib/session-end");

var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-stop-"));
var localIds = 0;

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
function pause() { return new Promise(function (resolve) { setTimeout(resolve, 60); }); }

async function world() {
  servers.length = 0;
  var adapter = codexModule.createCodexAdapter({ cwd: tmp, slug: "p", stopTimeoutMs: 20 });
  var sm = {
    sessions: new Map(), modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "codex",
    currentBetas: [],
    saveSessionFile: function () {}, broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function (session, message) { session.told.push(message); },
    sendToSession: function () {},
  };
  var bridge = createSDKBridge({
    cwd: tmp, slug: "p", sessionManager: sm, send: function () {}, adapter: adapter, adapters: { codex: adapter },
    onProcessingChanged: function () {}, getConfig: null,
  });

  // A session with a turn under way, as a message from the page starts it.
  async function running(text) {
    var session = {
      localId: ++localIds, vendor: "codex", isProcessing: true, history: [], blocks: {}, sentToolResults: {},
      pendingPermissions: {}, pendingAskUser: {}, pendingElicitations: {}, activeTaskToolIds: {},
      told: [], _isCountedLive: false,
    };
    sm.sessions.set(session.localId, session);
    var before = turnsOf().length;
    await bridge.startQuery(session, text, null, null);
    await until(function () { return turnsOf().length > before; }, "the turn of " + text);
    var call = turnsOf()[before];
    session.threadId = call.params.threadId;
    session.server = servers[servers.length - 1];
    session.turnId = session.threadId + "/turn-" + session.server.turns;
    return session;
  }
  function turnsOf() {
    return servers.reduce(function (all, s) { return all.concat(s.calls.filter(function (c) { return c.method === "turn/start"; })); }, []);
  }
  function texts() { return turnsOf().map(function (c) { return c.params.input[0].text; }); }
  return { bridge: bridge, sm: sm, adapter: adapter, running: running, texts: texts };
}

function count(session, type) { return session.told.filter(function (m) { return m.type === type; }).length; }
function unconfirmed(session) {
  return session.told.filter(function (m) { return /did not confirm the stop/.test(JSON.stringify(m)); }).length;
}
function ended(session) { return until(function () { return !session.isProcessing; }, "the end of the turn"); }
function assertEndedOnce(session) {
  assert.equal(session.isProcessing, false);
  assert.equal(count(session, "done"), 1, "ended once");
}
function assertStillRunning(session) {
  assert.equal(session.isProcessing, true, "stays shown as running");
  assert.equal(count(session, "done"), 0);
  assert.equal(unconfirmed(session), 1, "one line");
}

var rows = [
  { name: "a stop Codex takes ends the turn with nothing added", interrupt: "take", run: async function (w, a) {
    w.bridge.stopAllTasks(a);
    await ended(a);
    await pause();
    assertEndedOnce(a);
    assert.equal(unconfirmed(a), 0);
    assert.equal(a.server.stopped, false);
  } },
  { name: "a turn Codex completes without answering the stop ends", interrupt: "completes", run: async function (w, a) {
    w.bridge.stopAllTasks(a);
    await ended(a);
    await pause();
    assertEndedOnce(a);
    assert.equal(unconfirmed(a), 0);
    assert.equal(a.server.stopped, false);
  } },
  { name: "refused with nothing else running: the process is ended and no line said", interrupt: "refuse", run: async function (w, a) {
    w.bridge.stopAllTasks(a);
    await ended(a);
    await pause();
    assertEndedOnce(a);
    assert.equal(unconfirmed(a), 0);
    assert.equal(a.server.stopped, true);
  } },
  { name: "not answered with nothing else running: the process is ended", interrupt: "silent", run: async function (w, a) {
    w.bridge.stopAllTasks(a);
    await pause();
    await ended(a);
    assertEndedOnce(a);
    assert.equal(a.server.stopped, true);
  } },
  ...["refuse", "silent"].map(function (how) {
    return { name: how + " beside another turn: one line, running until that turn is done", interrupt: how, run: async function (w, a) {
      var b = await w.running("other");
      w.bridge.stopAllTasks(a);
      await pause();
      assertStillRunning(a);
      w.bridge.stopAllTasks(a);
      await pause();
      assertStillRunning(a);
      assert.equal(a.server.calls.filter(function (c) { return c.method === "turn/interrupt"; }).length, 2, "asked again");
      assert.equal(a.server.stopped, false, "the other turn is not cut");
      assert.equal(b.isProcessing, true);
      b.server.complete(b.threadId, b.turnId);
      await ended(a);
      await pause();
      assertEndedOnce(a);
      assertEndedOnce(b);
      assert.equal(a.server.stopped, true);
    } };
  }),
  { name: "a second stop that Codex takes ends the turn", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    assertStillRunning(a);
    interrupt = "take";
    w.bridge.stopAllTasks(a);
    await ended(a);
    assertEndedOnce(a);
    assert.equal(b.isProcessing, true);
    b.server.complete(b.threadId, b.turnId);
  } },
  { name: "a stopped turn gets no approval, and one already open is declined", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    function ask(id) {
      a.server.emit({ id: id, method: "item/commandExecution/requestApproval", params: { threadId: a.threadId, itemId: "i" + id, command: "rm x" } });
    }
    ask(1);
    assert.equal(a.server.answers.length, 0, "the person is asked");
    w.bridge.stopAllTasks(a);
    ask(2);
    await pause();
    assert.deepEqual(a.server.answers, [{ id: 1, result: { decision: "decline" } }, { id: 2, result: { decision: "decline" } }]);
    b.server.complete(b.threadId, b.turnId);
  } },
  { name: "a new turn starts in a new process beside the one that waits", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    var c = await w.running("third");
    assert.notEqual(c.server, a.server);
    b.server.complete(b.threadId, b.turnId);
    await ended(a);
    assert.equal(c.server.stopped, false);
  } },
  { name: "a message after the stop waits and starts when the turn has ended", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    w.bridge.pushMessage(a, "after the stop");
    assert.equal(w.texts().indexOf("after the stop"), -1, "no second turn beside the stopped one");
    b.server.complete(b.threadId, b.turnId);
    await until(function () { return w.texts().indexOf("after the stop") !== -1; }, "the waiting message");
    assert.equal(a.isProcessing, true);
    assert.notEqual(servers[servers.length - 1], a.server);
  } },
  { name: "a message queued in a conversation that leaves the process is sent from a new one", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.pushMessage(b, "queued");
    w.bridge.stopAllTasks(a);
    await pause();
    b.server.complete(b.threadId, b.turnId);
    await until(function () { return w.texts().indexOf("queued") !== -1; }, "the queued message");
    var sent = servers[servers.length - 1];
    assert.notEqual(sent, a.server);
    assert.equal(sent.calls.filter(function (c) { return c.method === "thread/resume"; })[0].params.threadId, b.threadId);
  } },
  { name: "the process ending by itself ends a turn nobody stopped, with a line", interrupt: "take", run: async function (w, a) {
    a.server.die();
    await ended(a);
    await pause();
    assertEndedOnce(a);
    assert.match(JSON.stringify(a.told), /The Codex process ended before the turn did/);
  } },
  { name: "the process ending while a stop is waited for ends the turn", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    a.server.die();
    await ended(a);
    await ended(b);
    assertEndedOnce(a);
    assertEndedOnce(b);
  } },
  ...["end-session", "lost access"].map(function (how) {
    return { name: how + " with a stop Codex refuses: running until it ends, then the end is told once", interrupt: "refuse", run: async function (w, a) {
      var b = await w.running("other");
      a.pendingMessages = [{ text: "never" }];
      sessionEnd.endLiveSession({ session: a, sm: w.sm, slug: "p", source: "user", notice: how === "lost access" ? "Access ended." : undefined });
      await pause();
      assertStillRunning(a);
      b.server.complete(b.threadId, b.turnId);
      await ended(a);
      await pause();
      assertEndedOnce(a);
      assert.equal(w.texts().indexOf("never"), -1);
    } };
  }),
  { name: "a fork is refused while the stop is not confirmed", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    a.cliSessionId = a.threadId;
    await assert.rejects(w.bridge.forkSession(a, null, null, {}), /has not confirmed the stop/);
    b.server.complete(b.threadId, b.turnId);
  } },
  { name: "the shutdown of the adapter ends a waiting turn at once", interrupt: "refuse", run: async function (w, a) {
    await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    await w.adapter.shutdown();
    await ended(a);
  } },
];

rows.forEach(function (row) {
  test("a stopped Codex turn: " + row.name, async function () {
    interrupt = row.interrupt;
    var warn = console.warn;
    console.warn = function () {};
    var w = await world();
    try {
      await row.run(w, await w.running("first"));
    } finally {
      await w.adapter.shutdown();
      console.warn = warn;
    }
  });
});
