"use strict";
/**
 * A query that is ending, or that was replaced, never takes in the operator's
 * next message or tears down its replacement's state; a close, abort or kill
 * that throws is logged with the session id and the error message.
 *
 * One table, driven through the real idle-reaper tick and processQueryStream
 * (via startQuery) with a fake adapter query.
 */

var test = require("node:test");
var assert = require("node:assert/strict");

var TICK_MS = 60 * 1000;
var settle = function () { return new Promise(function (r) { setImmediate(r); }); };

function makeHandle(opts) {
  opts = opts || {};
  var resolveNext;
  var handle = {
    _adapterState: opts.adapterState || null,
    pushed: [],
    [Symbol.asyncIterator]: function () {
      return {
        next: function () {
          return new Promise(function (resolve) {
            resolveNext = function () { resolve({ value: undefined, done: true }); };
          });
        },
      };
    },
    pushMessage: function (text) { handle.pushed.push(text); },
    close: function () {
      if (opts.closeThrows) throw new Error(opts.closeThrows);
      if (resolveNext) resolveNext();
    },
    endInput: function () {},
    abort: function () { if (resolveNext) resolveNext(); },
    _unblock: function () { if (resolveNext) resolveNext(); },
  };
  return handle;
}

function makeSm() {
  return {
    sessions: new Map(),
    currentModel: null,
    currentPermissionMode: null,
    currentEffort: null,
    currentBetas: [],
    modelsByVendor: {},
    availableVendors: [],
    installedVendors: [],
    defaultVendor: "claude",
    saveSessionFile: function () {},
    broadcastSessionList: function () {},
    getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function () {},
    sendToSession: function () {},
  };
}

var seq = 638969;
function makeSession() {
  return {
    localId: seq++,
    queryInstance: null,
    messageQueue: null,
    abortController: null,
    isProcessing: false,
    cliSessionId: null,
    history: [],
    blocks: {},
    sentToolResults: {},
    pendingPermissions: {},
    pendingAskUser: {},
    pendingElicitations: {},
    activeTaskToolIds: {},
    singleTurn: false,
    lastActivityAt: Date.now(),
    _isCountedLive: false,
    _adapterWorkerState: null,
    _workerExitPromise: null,
  };
}

function makeBridge(handles) {
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var sm = makeSm();
  var idx = 0;
  var adapter = {
    vendor: "claude",
    createQuery: function () { return Promise.resolve(handles[idx++]); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    generateTitle: null,
    renameSession: null,
    forkSession: null,
  };
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: "/tmp/test-project",
    slug: "test-project",
    sessionManager: sm,
    send: function () {},
    adapter: adapter,
    adapters: { claude: adapter },
    onProcessingChanged: function () {},
    getConfig: null,
  });
  return { bridge: bridge, sm: sm };
}

function makeWorkerState(killFn) {
  return { worker: { process: { pid: 1 }, kill: killFn }, exitPromise: Promise.resolve("exit") };
}

function ageSession(session) {
  session.lastActivityAt = Date.now() - 40 * 60 * 1000;
}

var rows = [
  {
    name: "AC1: a message sent after the reaper ends the query starts a new query and is not given to the ending one",
    run: async function (t) {
      var handleA = makeHandle();
      var handleB = makeHandle();
      var ctx = makeBridge([handleA, handleB]);
      var session = makeSession();
      ctx.sm.sessions.set(session.localId, session);
      await ctx.bridge.startQuery(session, "first", null, null);
      ageSession(session);
      session.isProcessing = false;

      t.mock.timers.enable({ apis: ["setInterval"] });
      ctx.bridge.startIdleReaper();
      t.mock.timers.tick(TICK_MS);
      ctx.bridge.stopIdleReaper();

      // The stream's finally has not run: no await since the tick.
      assert.equal(session.queryInstance, null, "the reaped query is no longer the session's query");
      await ctx.bridge.startQuery(session, "second", null, null);
      assert.equal(session.queryInstance, handleB, "the next message runs on a new query");
      assert.deepEqual(handleB.pushed, ["second"]);
      assert.deepEqual(handleA.pushed, ["first"], "the ending query took in nothing after the reap");

      await settle();
      assert.equal(session.queryInstance, handleB, "the ending stream's late finally leaves the new query attached");
      handleB._unblock();
      await settle();
    },
  },
  {
    name: "AC2: a superseded stream's late finally leaves the replacement's queue, worker state and slot alone",
    run: async function () {
      var killed = [];
      var sharedState = makeWorkerState(function () { killed.push("worker"); });
      var handleA = makeHandle({ adapterState: sharedState });
      var handleB = makeHandle({ adapterState: sharedState });
      var ctx = makeBridge([handleA, handleB]);
      var session = makeSession();
      ctx.sm.sessions.set(session.localId, session);
      await ctx.bridge.startQuery(session, "first", null, null);

      // Rewind: the session drops A and starts B before A's stream unwinds.
      session.queryInstance = null;
      await ctx.bridge.startQuery(session, "second", null, null);
      assert.equal(session.queryInstance, handleB);
      var exitPromise = Promise.resolve("b-exit");
      session._workerExitPromise = exitPromise;
      session.messageQueue = "worker";
      session._isCountedLive = true;
      session.taskStopRequested = true;

      handleA._unblock();
      await settle();
      await settle();

      assert.equal(session.messageQueue, "worker", "B's message queue survives");
      assert.equal(session._adapterWorkerState, sharedState, "B's worker state survives");
      assert.ok(session.worker, "B's worker reference survives");
      assert.equal(session._workerExitPromise, exitPromise, "B's exit promise survives");
      assert.deepEqual(killed, [], "B's worker is not killed");
      assert.equal(session._isCountedLive, true, "B's live slot survives");
      assert.equal(session.taskStopRequested, true, "B's stop flag survives");

      handleB._unblock();
      await settle();
    },
  },
  {
    name: "AC3: a failing idle-reaper close is logged with the session id and message, and the query stays attached",
    run: async function (t) {
      var handleA = makeHandle({ closeThrows: "close boom" });
      var ctx = makeBridge([handleA]);
      var session = makeSession();
      ctx.sm.sessions.set(session.localId, session);
      await ctx.bridge.startQuery(session, "first", null, null);
      ageSession(session);
      session.isProcessing = false;

      var logged = [];
      t.mock.method(console, "error", function () { logged.push(Array.prototype.join.call(arguments, " ")); });
      t.mock.timers.enable({ apis: ["setInterval"] });
      ctx.bridge.startIdleReaper();
      t.mock.timers.tick(TICK_MS);
      ctx.bridge.stopIdleReaper();

      assert.ok(
        logged.some(function (l) { return l.indexOf(String(session.localId)) !== -1 && l.indexOf("close boom") !== -1; }),
        "the close failure is logged with the session id and the error message: " + JSON.stringify(logged)
      );
      assert.equal(session.queryInstance, handleA, "a close that threw leaves the query attached for the next tick");
      handleA.close = function () {};
      handleA._unblock();
      await settle();
    },
  },
  {
    name: "AC3: a failing worker kill in the finally is logged with the session id and message",
    run: async function (t) {
      var state = makeWorkerState(function () { throw new Error("kill boom"); });
      var handleA = makeHandle({ adapterState: state });
      var ctx = makeBridge([handleA]);
      var session = makeSession();
      ctx.sm.sessions.set(session.localId, session);
      await ctx.bridge.startQuery(session, "first", null, null);

      var logged = [];
      t.mock.method(console, "error", function () { logged.push(Array.prototype.join.call(arguments, " ")); });
      handleA._unblock();
      await settle();
      await settle();

      assert.ok(
        logged.some(function (l) { return l.indexOf(String(session.localId)) !== -1 && l.indexOf("kill boom") !== -1; }),
        "the kill failure is logged with the session id and the error message: " + JSON.stringify(logged)
      );
      assert.equal(session._adapterWorkerState, null, "cleanup continues as before");
    },
  },
];

rows.forEach(function (row) {
  test(row.name, async function (t) {
    try {
      await row.run(t);
    } finally {
      t.mock.timers.reset();
    }
  });
});
