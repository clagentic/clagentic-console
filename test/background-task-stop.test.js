"use strict";
// Stopping one background task never ends the session; Stop all does; an agent
// without per-task stop keeps the whole-session abort it always had.
//
// One table, driven through the real stop_task / stop_all_tasks WS handlers, the
// real SDK bridge, and the real Claude query handles (in-process over a fake SDK
// Query, worker over a fake worker socket).

var test = require("node:test");
var assert = require("node:assert/strict");
var world = require("./prompt-harness-world");
var claudeAdapter = require("../lib/yoke/adapters/claude");

function settle() {
  return world.flush().then(world.flush);
}

function inProcessHandle(log) {
  var rawQuery = {
    stopTask: function (taskId) { log.stopped.push(taskId); return Promise.resolve(); },
  };
  return claudeAdapter._test_createQueryHandle(rawQuery, { push: function () {}, end: function () {} }, null, {});
}

function workerHandle(log) {
  var worker = { process: null, exitPromise: null, onMessage: function () {}, send: function (msg) { log.ipc.push(msg); } };
  return claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null);
}

var STOP_ONE = { type: "stop_task", taskId: "task-1" };

var rows = [
  {
    name: "AC1 in-process handle: stopping one task calls stopTask(taskId) and does not abort the session",
    handle: inProcessHandle,
    message: STOP_ONE,
    check: function (log, session) {
      assert.deepEqual(log.stopped, ["task-1"]);
      assert.equal(session.abortController.signal.aborted, false, "the session keeps running");
      assert.equal(session.taskStopRequested, false, "no interrupt is recorded for a per-task stop");
    },
  },
  {
    name: "AC1 worker handle: stopping one task sends stop_task over IPC and does not abort the session",
    handle: workerHandle,
    message: STOP_ONE,
    check: function (log, session) {
      assert.deepEqual(log.ipc, [{ type: "stop_task", taskId: "task-1" }], "stop_task is the only IPC sent; no abort");
      assert.equal(session.abortController.signal.aborted, false, "the session keeps running");
    },
  },
  {
    name: "AC3 Stop all aborts the session, as the existing session stop does",
    handle: inProcessHandle,
    message: { type: "stop_all_tasks" },
    check: function (log, session) {
      assert.deepEqual(log.stopped, [], "no per-task stop is issued");
      assert.equal(session.abortController.signal.aborted, true);
    },
  },
  {
    name: "an agent without per-task stop keeps the whole-session abort",
    handle: inProcessHandle,
    vendor: "codex",
    message: STOP_ONE,
    check: function (log, session) {
      assert.equal(session.abortController.signal.aborted, true);
      assert.equal(session.taskStopRequested, true);
    },
  },
];

rows.forEach(function (row) {
  test(row.name, async function () {
    await world.withServer(async function (server) {
      var session = server.session;
      var log = { stopped: [], ipc: [] };
      session.queryInstance = row.handle(log);
      if (row.vendor) session.vendor = row.vendor;
      session.isProcessing = true;
      var c = world.client();
      server.connect(c.ws);
      server.handlers.handleSessionsMessage(c.ws, row.message);
      await settle();
      row.check(log, session);
    });
  });
});
