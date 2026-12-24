"use strict";
// What a stopped Codex turn does until it has ended, and which process a
// conversation resumes on, through the real bridge and the real Codex adapter.
// The app-server is a stand-in that takes, refuses or does not answer
// turn/interrupt, can end, and refuses to resume a thread another living one has
// loaded, as Codex does; no Codex is run.

// First: a home of its own, also when this file is started by hand.
require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { EventEmitter } = require("events");

// The console's data folder, set before lib/ is loaded: the tool server rows
// write an mcp.json there.
process.env.CLAGENTIC_CONSOLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "codex-stop-home-"));
var CONSOLE_DIR = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "console");
fs.mkdirSync(CONSOLE_DIR, { recursive: true });
fs.writeFileSync(path.join(CONSOLE_DIR, "mcp.json"), JSON.stringify({ mcpServers: { stand: { command: "s" }, other: { command: "o" } } }));
// The servers switched on for the project, what runs as a process starts, and
// whether a new thread is given a looser sandbox than asked for.
var switched = [];
var onStart = null;
var looseStart = false;

var codexAppServerModule = require("../lib/yoke/codex-app-server");
var servers = [];
// What turn/interrupt does: "take", "refuse", "silent" or "completes".
var interrupt = "take";
var threadCount = 0;

function FakeAppServer(executablePath, opts) {
  this.opts = opts || {};
  this.resolution = { path: "/usr/local/bin/codex", version: "0.162.1", source: "path" };
  this.started = false;
  this.stopped = false;
  this.calls = [];
  this.answers = [];
  this.handlers = [];
  this.exitListeners = [];
  this.loaded = new Set();
  this.turns = 0;
  this.alive = true;
  this.proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: function () {} });
  servers.push(this);
}
FakeAppServer.prototype.start = function () { this.started = true; if (onStart) onStart(); return Promise.resolve(); };
// The process takes a moment to go, and keeps its threads until it has.
FakeAppServer.prototype.stop = function () {
  var self = this;
  this.started = false;
  this.stopped = true;
  setTimeout(function () { self.die(); }, 30);
};
FakeAppServer.prototype.die = function () {
  if (!this.alive) return;
  this.started = false;
  this.alive = false;
  this.proc.exitCode = 0;
  this.exitListeners.slice().forEach(function (fn) { fn(); });
  this.proc.emit("exit");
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
  if (method === "thread/start") {
    var started = "thread-" + (++threadCount);
    this.loaded.add(started);
    return Promise.resolve(looseStart ? { thread: { id: started }, sandbox: { type: "dangerFullAccess" } } : { thread: { id: started } });
  }
  if (method === "thread/resume") {
    var held = servers.some(function (s) { return s !== self && s.alive && s.loaded.has(params.threadId); });
    if (held) return Promise.reject(new Error("thread " + params.threadId + " already has an active writer"));
    this.loaded.add(params.threadId);
    return Promise.resolve({ thread: { id: params.threadId } });
  }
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
var { registry: yokeRegistry } = require("../lib/yoke");
var { createSDKBridge, getActiveLiveCount } = require("../lib/sdk-bridge");
var { createSessionManager } = require("../lib/sessions");
var sessionEnd = require("../lib/session-end");
var { createSessionInput } = require("../lib/session-input");
var { createOutboundLedger } = require("../lib/outbound-ledger");
var { attachLoop } = require("../lib/project-loop");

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

// stored: the console's own session manager, with its files, instead of a
// stand-in that only keeps what a session was told.
async function world(stored) {
  servers.length = 0;
  var binary = { path: "/usr/local/bin/codex", fileId: "1", version: "0.162.1" };
  var adapter = codexModule.createCodexAdapter({ cwd: tmp, slug: "p", stopTimeoutMs: 20, getEnabledMcpServers: function () { return switched.slice(); }, binaryProbe: {
    locate: function () { return binary.path; },
    fileId: function () { return binary.fileId; },
    resolve: function () { return { path: binary.path, version: binary.version }; },
  } });
  var rights = { refusal: null };
  var sm = stored ? createSessionManager({ cwd: tmp, send: function () {} }) : {
    sessions: new Map(), modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "codex",
    currentBetas: [],
    saveSessionFile: function () {}, broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function (session, message) { session.told.push(message); },
    sendToSession: function () {},
  };
  var bridge = createSDKBridge({
    cwd: tmp, slug: "p", sessionManager: sm, send: function () {}, adapter: adapter, adapters: { codex: adapter },
    onProcessingChanged: function () {}, getConfig: null, getRightsRefusal: function () { return rights.refusal; },
  });

  function create() {
    var session = stored ? sm.createSession({ vendor: "codex", activate: false }) : {
      localId: ++localIds, vendor: "codex", history: [], blocks: {}, sentToolResults: {},
      pendingPermissions: {}, pendingAskUser: {}, pendingElicitations: {}, activeTaskToolIds: {}, messageUUIDs: [],
      told: [], _isCountedLive: false,
    };
    if (!stored) sm.sessions.set(session.localId, session);
    return session;
  }

  // A session with a turn under way, as a message from the page starts it.
  async function running(text) {
    var session = create();
    session.isProcessing = true;
    var before = turnsOf().length;
    await bridge.startQuery(session, text, null, null);
    await until(function () { return turnsOf().length > before; }, "the turn of " + text);
    var call = turnsOf()[before];
    session.threadId = call.params.threadId;
    session.server = servers[servers.length - 1];
    session.turnId = session.threadId + "/turn-" + session.server.turns;
    session.cliSessionId = session.threadId;
    return session;
  }

  // A further message, delivered as one from the page is.
  function say(session, text) {
    var queried = !!session.queryInstance;
    session.isProcessing = true;
    if (queried) bridge.pushMessage(session, text);
    else bridge.startQuery(session, text, null, null);
  }

  // The process and the turn that took a message, once one has.
  async function taken(text) {
    await until(function () { return texts().indexOf(text) !== -1; }, "the turn of " + text);
    var server = servers.filter(function (s) {
      return s.calls.some(function (c) { return c.method === "turn/start" && c.params.input[0].text === text; });
    })[0];
    return { server: server, turnId: function (session) { return session.threadId + "/turn-" + server.turns; } };
  }
  function turnsOf() {
    return servers.reduce(function (all, s) { return all.concat(s.calls.filter(function (c) { return c.method === "turn/start"; })); }, []);
  }
  function texts() { return turnsOf().map(function (c) { return c.params.input[0].text; }); }
  // end-session and send-input, as the daemon's socket calls them.
  var input = createSessionInput({
    getProject: function () {
      return { cwd: tmp, sm: sm, sdk: bridge, send: function () {}, onProcessingChanged: function () {},
        getLinuxUserForSession: function () { return null; } };
    },
    outboundLedger: createOutboundLedger({ getBaseDir: function () { return tmp; }, now: Date.now,
      log: { error: function () {}, warn: function () {}, log: function () {} } }),
    now: Date.now,
  });
  function end(session) { return input.endSession({ projectSlug: "p", sessionId: String(session.localId) }); }
  function send(session, prompt) { return input.sendInput({ projectSlug: "p", sessionId: String(session.localId), prompt: prompt }); }

  // Keeps a start back until the row lets it go: at the adapter's createQuery,
  // or earlier, at its init, while the agent is being made ready and the start
  // has no abort signal yet.
  function holdStart(point) {
    var gate = { reached: false, made: false, closed: false };
    var held = new Promise(function (resolve, reject) { gate.release = resolve; gate.fail = reject; });
    var create = adapter.createQuery;
    adapter.createQuery = function (queryOpts) {
      adapter.createQuery = create;
      return create.call(adapter, queryOpts).then(function (handle) {
        gate.made = true;
        var close = handle.close;
        handle.close = function () { gate.closed = true; return close.apply(this, arguments); };
        return handle;
      });
    };
    var real = adapter[point];
    if (point === "init") sm.modelsByVendor = {};
    adapter[point] = function (arg) {
      adapter[point] = real;
      gate.reached = true;
      return held.then(function () { return real.call(adapter, arg); });
    };
    return gate;
  }

  return { create: create, end: end, send: send, holdStart: holdStart, bridge: bridge, sm: sm, adapter: adapter, running: running, say: say, taken: taken, texts: texts, binary: binary, rights: rights };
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

// A turn that is being started and has no query yet: the first message of a
// new session, or one that waited for a's stopped turn.
var STARTS = {
  "a first message": async function (w, a, point) {
    var session = w.create();
    var gate = w.holdStart(point);
    var sent = w.send(session, "held");
    await until(function () { return gate.reached; }, "the start");
    return { session: session, gate: gate, sent: sent };
  },
  "a waiting message": async function (w, a, point) {
    w.bridge.stopAllTasks(a);
    w.bridge.pushMessage(a, "held");
    var gate = w.holdStart(point);
    await until(function () { return gate.reached; }, "the start of the waiting message");
    return { session: a, gate: gate };
  },
};
var POINTS = { init: "while the agent is made ready", createQuery: "while the query is made" };

function assertNotStarted(w, start) {
  assert.equal(w.texts().indexOf("held"), -1, "no turn runs");
  assert.ok(!start.gate.made || start.gate.closed, "no query stays open");
  assert.equal(start.session.isProcessing, false, "not shown as running");
  assert.equal(start.session.queryInstance || null, null);
}

var startRows = [];
Object.keys(STARTS).forEach(function (kind) {
  Object.keys(POINTS).forEach(function (point) {
    var when = kind + " is being started (" + POINTS[point] + ")";
    startRows.push({ name: "deleted while " + when + ": no turn runs and nothing is saved", interrupt: "take", stored: true, run: async function (w, a) {
      var live = getActiveLiveCount();
      var start = await STARTS[kind](w, a, point);
      var s = start.session;
      var file = s.cliSessionId ? path.join(w.sm.sessionsDir, s.cliSessionId + ".jsonl") : null;
      if (file) w.sm.saveSessionFile(s);
      var files = fs.readdirSync(w.sm.sessionsDir).length;
      w.sm.deleteSession(s.localId);
      start.gate.release();
      await start.sent;
      await pause();
      assertNotStarted(w, start);
      assert.equal(getActiveLiveCount(), kind === "a first message" ? live : live - 1, "the slot is given back");
      assert.equal(fs.readdirSync(w.sm.sessionsDir).length, file ? files - 1 : files, "no file comes");
    } });
    startRows.push({ name: "stopped while " + when + ": it does not run, and what was sent after the Stop starts once", interrupt: "take", stored: true, run: async function (w, a) {
      var start = await STARTS[kind](w, a, point);
      var s = start.session;
      w.bridge.pushMessage(s, "before the stop");
      w.bridge.stopTurn(s, true);
      w.bridge.pushMessage(s, "after the stop");
      start.gate.release();
      await start.sent;
      await until(function () { return w.texts().indexOf("after the stop") !== -1; }, "the later message");
      await pause();
      assert.equal(w.texts().indexOf("held"), -1, "the stopped turn does not run");
      assert.equal(w.texts().indexOf("before the stop"), -1);
      assert.equal(w.texts().filter(function (t) { return t === "after the stop"; }).length, 1, "once");
      assert.equal(s.isProcessing, true);
    } });
    startRows.push({ name: "its loop stopped while " + when + ": it does not run", interrupt: "take", stored: true, run: async function (w, a) {
      var live = getActiveLiveCount();
      var start = await STARTS[kind](w, a, point);
      var s = start.session;
      var loop = loopOn(w);
      loop.loopState.active = true;
      loop.loopState.currentSessionId = s.localId;
      stopLoopNow(loop);
      start.gate.release();
      await start.sent;
      await pause();
      assertNotStarted(w, start);
      assert.equal(getActiveLiveCount(), kind === "a first message" ? live : live - 1, "the slot is given back");
      var line = yokeRegistry.get("codex").interruptMessage;
      assert.ok(s.history.some(function (m) { return m.type === "info" && m.text === line; }), "said to be interrupted");
    } });
    startRows.push({ name: "ended while " + when + ": it does not run", interrupt: "take", stored: true, run: async function (w, a) {
      var start = await STARTS[kind](w, a, point);
      var s = start.session;
      if (kind === "a waiting message") w.bridge.pushMessage(s, "behind it");
      assert.equal(w.end(s).result, "ended");
      var history = s.history.length;
      start.gate.release();
      await start.sent;
      await pause();
      assertNotStarted(w, start);
      assert.equal(w.texts().indexOf("behind it"), -1);
      assert.equal((s.pendingMessages || []).length, 0);
      assert.equal(s.endedBy, "user", "the end record stays");
      assert.ok(s.history.length >= history, "the history stays");
    } });
    [["has not returned", "release"], ["is about to fail", "fail"]].forEach(function (how) {
      startRows.push({ name: "a message sent after the end of " + when + ", as the old start " + how[0] + ": it alone starts, once", interrupt: "take", stored: true, run: async function (w, a) {
        var start = await STARTS[kind](w, a, point);
        var s = start.session;
        w.end(s);
        await w.send(s, "afterwards");
        start.gate[how[1]](new Error("no Codex"));
        await until(function () { return w.texts().indexOf("afterwards") !== -1; }, "the later message");
        await pause();
        assert.equal(w.texts().filter(function (t) { return t === "afterwards"; }).length, 1, "once");
        assert.equal(w.texts().indexOf("held"), -1, "nothing from before the end");
        assert.equal(s.isProcessing, true);
      } });
    });
  });
});

function loopOn(w) {
  var loop = attachLoop({ cwd: tmp, slug: "p", sm: w.sm, sdk: w.bridge, send: function () {}, sendTo: function () {},
    sendToSession: function () {}, pushModule: null, notificationsModule: null,
    getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; },
    getStatus: function () {}, getLinuxUserForSession: function () { return null; },
    onProcessingChanged: function () {}, hydrateImageRefs: function () {} });
  loop.stopTimer();
  return loop;
}
// Without the fallback that finishes a stopped loop after five seconds.
function stopLoopNow(loop) {
  var real = global.setTimeout;
  global.setTimeout = function (fn, delay) { return delay === 5000 ? 0 : real.apply(null, arguments); };
  try { loop.stopLoop(); } finally { global.setTimeout = real; }
}

var rows = [
  { name: "a waiting message cannot be started, then end-session: the others are never sent", interrupt: "take", stored: true, run: async function (w, a) {
    w.bridge.stopAllTasks(a);
    w.bridge.pushMessage(a, "first waiting");
    w.bridge.pushMessage(a, "second waiting");
    var gate = w.holdStart("createQuery");
    await until(function () { return gate.reached; }, "the start of the waiting message");
    gate.fail(new Error("no Codex"));
    await ended(a);
    await pause();
    assert.equal(w.end(a).result, "already-ended");
    await w.send(a, "afterwards");
    var later = await w.taken("afterwards");
    later.server.complete(a.cliSessionId, later.turnId({ threadId: a.cliSessionId }));
    await pause();
    assert.equal(w.texts().indexOf("second waiting"), -1);
  } },
  ...startRows,
  ...["stopLoop", "ralph_cancel_crafting"].map(function (how) {
    return { name: "a refused stop is asked again when the loop is stopped by " + how, interrupt: "refuse", stored: true, run: async function (w, a) {
      var b = await w.running("other");
      var loop = loopOn(w);
      w.bridge.stopAllTasks(a);
      await pause();
      assert.equal(a.isProcessing, true, "stays shown as running");
      if (how === "stopLoop") {
        loop.loopState.active = true;
        loop.loopState.currentSessionId = a.localId;
        stopLoopNow(loop);
      } else {
        Object.assign(loop.loopState, { phase: "crafting", loopId: "loop_draft", craftingSessionId: a.localId });
        loop.handleLoopMessage({}, { type: "ralph_cancel_crafting" });
      }
      await pause();
      assert.equal(a.server.calls.filter(function (c) { return c.method === "turn/interrupt"; }).length, 2, "asked again");
      b.server.complete(b.threadId, b.turnId);
    } };
  }),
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
  { name: "a second stop Codex takes: the waiting message runs on the process that holds the conversation", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    w.say(a, "waiting");
    interrupt = "take";
    w.bridge.stopAllTasks(a);
    assert.equal((await w.taken("waiting")).server, a.server);
    await pause();
    assert.equal(count(a, "error"), 0, JSON.stringify(a.told));
    assert.equal(b.isProcessing, true);
  } },
  { name: "conversations without a turn stay until the process ends, then resume on a new one", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    var c = await w.running("third");
    c.server.complete(c.threadId, c.turnId);
    await ended(c);
    w.bridge.stopAllTasks(a);
    await pause();
    w.say(c, "while it waits");
    var more = await w.taken("while it waits");
    assert.equal(more.server, a.server);
    b.server.complete(b.threadId, b.turnId);
    await pause();
    assert.equal(a.server.stopped, false, "a further turn postpones the end");
    more.server.complete(c.threadId, more.turnId(c));
    await ended(a);
    await until(function () { return !c.queryInstance; }, "the query to end with the process");
    var told = c.told.length;
    w.say(c, "afterwards");
    var after = await w.taken("afterwards");
    assert.notEqual(after.server, a.server);
    assert.equal(after.server.calls.filter(function (x) { return x.method === "thread/resume"; })[0].params.threadId, c.threadId);
    await pause();
    assert.equal(c.told.slice(told).filter(function (m) { return m.type === "error"; }).length, 0, JSON.stringify(c.told));
  } },
  { name: "a message that arrives while the process is being ended waits and then starts", interrupt: "refuse", run: async function (w, a) {
    var c = await w.running("third");
    c.server.complete(c.threadId, c.turnId);
    await ended(c);
    w.bridge.stopAllTasks(a);
    await until(function () { return a.server.stopped; }, "the process to be ended");
    assert.equal(a.server.alive, true, "not gone yet");
    w.say(c, "late");
    w.say(a, "late too");
    assert.notEqual((await w.taken("late")).server, a.server);
    assert.notEqual((await w.taken("late too")).server, a.server);
    await pause();
    assert.equal(count(c, "error") + count(a, "error"), 0, JSON.stringify(c.told.concat(a.told)));
  } },
  { name: "a changed Codex binary: an idle conversation resumes on the old process while it lives", interrupt: "take", run: async function (w, a) {
    var b = await w.running("other");
    a.server.complete(a.threadId, a.turnId);
    await ended(a);
    a.queryInstance.close();
    w.bridge.detachQuery(a, "idle reap");
    w.binary.fileId = "2";
    w.binary.version = "0.163.0";
    var c = await w.running("new conversation");
    assert.notEqual(c.server, a.server);
    w.say(a, "again");
    await until(function () { return w.texts().indexOf("again") !== -1 || count(a, "error") > 0; }, "the resume");
    assert.equal(count(a, "error"), 0, JSON.stringify(a.told));
    assert.equal((await w.taken("again")).server, b.server);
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
  ...["deleteSession", "deleteSessionQuiet", "deleteSessionsBulk"].map(function (remove) {
    return { name: remove + " while a stop is pending: nothing waiting is started and no file comes back", interrupt: "refuse", stored: true, run: async function (w, a, live) {
      var b = await w.running("other");
      var file = path.join(w.sm.sessionsDir, a.threadId + ".jsonl");
      w.sm.saveSessionFile(a);
      w.bridge.stopAllTasks(a);
      await pause();
      w.say(a, "waiting");
      w.sm[remove](remove === "deleteSessionsBulk" ? [a.localId] : a.localId);
      assert.equal(fs.existsSync(file), false);
      assert.equal(a.server.calls.filter(function (c) { return c.method === "turn/interrupt"; }).length, 2, "asked again");
      b.server.complete(b.threadId, b.turnId);
      await until(function () { return a.server.stopped; }, "the process to be ended");
      await pause();
      assert.equal(w.texts().indexOf("waiting"), -1);
      assert.equal(fs.existsSync(file), false, "no file comes back");
      assert.equal(getActiveLiveCount(), live, "each slot is given back once");
    } };
  }),
  { name: "a full buffer says that the oldest waiting message was dropped", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    for (var i = 0; i <= 20; i++) w.say(a, "waiting " + i);
    assert.match(JSON.stringify(a.told), /At most 20 messages can wait; the oldest one was dropped/);
    assert.equal(a.pendingMessages.length, 20);
    b.server.complete(b.threadId, b.turnId);
  } },
  { name: "a refused message leaves a turn that may still run shown as running", interrupt: "refuse", run: async function (w, a) {
    var b = await w.running("other");
    w.bridge.stopAllTasks(a);
    await pause();
    w.rights.refusal = { text: "Not now." };
    w.say(a, "refused");
    assertStillRunning(a);
    assert.match(JSON.stringify(a.told), /Not now/);
    w.rights.refusal = null;
    b.server.complete(b.threadId, b.turnId);
    await ended(a);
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
    var w = await world(row.stored);
    var live = getActiveLiveCount();
    try {
      await row.run(w, await w.running("first"), live);
    } finally {
      await w.adapter.shutdown();
      console.warn = warn;
    }
  });
});

// ---------- A process that no longer has the project's tool servers ----------

function hostServersOf(server) { return Object.keys((server.opts.config || {}).mcp_servers || {}); }
function resumes(server) { return server.calls.filter(function (c) { return c.method === "thread/resume"; }); }

// Two conversations on one process, both idle and their queries open.
async function twoIdle(w) {
  var a = await w.running("first");
  a.server.complete(a.threadId, a.turnId);
  await ended(a);
  var b = await w.running("other");
  b.server.complete(b.threadId, b.turnId);
  await ended(b);
  assert.equal(b.server, a.server);
  return [a, b];
}

async function replaced(w, before, after) {
  switched = before;
  var pair = await twoIdle(w);
  var a = pair[0], b = pair[1];
  switched = after;
  w.say(a, "after");
  var first = await w.taken("after");
  assert.notEqual(first.server, a.server);
  assert.equal(a.server.stopped, true, "the outdated process ends");
  assert.deepEqual(hostServersOf(first.server), after);
  assert.equal(resumes(first.server)[0].params.threadId, a.threadId, "under the same thread");
  first.server.complete(a.threadId, first.turnId(a));
  await ended(a);
  w.say(b, "next");
  var second = await w.taken("next");
  assert.equal(second.server, first.server);
  second.server.complete(b.threadId, second.turnId(b));
  await ended(b);
  await pause();
  assert.equal(w.texts().filter(function (t) { return t === "after" || t === "next"; }).length, 2, "each runs once");
  assert.equal(count(a, "error") + count(b, "error"), 0, JSON.stringify(a.told.concat(b.told)));
}

var serverRows = [
  { name: "one switched off, both conversations open and idle", run: function (w) { return replaced(w, ["stand"], []); } },
  { name: "one switched on", run: function (w) { return replaced(w, [], ["stand"]); } },
  { name: "a turn under way elsewhere is not cut, and the process ends after it", run: async function (w) {
    switched = ["stand"];
    var a = await w.running("first");
    a.server.complete(a.threadId, a.turnId);
    await ended(a);
    var b = await w.running("other");
    switched = [];
    w.say(a, "after");
    var run = await w.taken("after");
    assert.equal(b.server.stopped, false, "not cut");
    assert.equal(b.isProcessing, true);
    b.server.complete(b.threadId, b.turnId);
    await ended(b);
    run.server.complete(a.threadId, run.turnId(a));
    await ended(a);
    await until(function () { return b.server.stopped; }, "the outdated process to be ended");
    assert.equal(w.texts().filter(function (t) { return t === "after"; }).length, 1);
    assert.equal(count(a, "error") + count(b, "error"), 0);
  } },
  { name: "two changes while the process starts still give a process with the latest set", run: async function (w) {
    var changes = [["stand"], ["other", "stand"]];
    switched = [];
    onStart = function () { if (changes.length) switched = changes.shift(); };
    var a = await w.running("first");
    assert.deepEqual(hostServersOf(a.server), ["other", "stand"]);
    assert.equal(count(a, "error"), 0, JSON.stringify(a.told));
    a.server.complete(a.threadId, a.turnId);
  } },
  { name: "Read Only chosen just before the message is given to the new process with the thread", run: async function (w) {
    switched = ["stand"];
    var pair = await twoIdle(w);
    var a = pair[0];
    a.codexSandbox = "read-only";
    switched = [];
    w.say(a, "after");
    var run = await w.taken("after");
    assert.notEqual(run.server, a.server);
    assert.equal(resumes(run.server)[0].params.sandbox, "read-only");
  } },
  { name: "a thread that was started and never used is started anew", run: async function (w) {
    switched = ["stand"];
    var a = w.create();
    a.isProcessing = true;
    looseStart = true;
    await w.bridge.startQuery(a, "refused", null, null);
    await ended(a);
    looseStart = false;
    var old = servers[servers.length - 1];
    switched = [];
    w.say(a, "after");
    var run = await w.taken("after");
    assert.notEqual(run.server, old);
    assert.equal(resumes(run.server).length, 0, "not resumed");
    assert.equal(w.texts().filter(function (t) { return t === "after"; }).length, 1);
  } },
];

serverRows.forEach(function (row) {
  test("a changed set of tool servers: " + row.name, async function () {
    var warn = console.warn;
    console.warn = function () {};
    var w = await world(false);
    try {
      await row.run(w);
    } finally {
      await w.adapter.shutdown();
      console.warn = warn;
      switched = [];
      onStart = null;
      looseStart = false;
    }
  });
});
