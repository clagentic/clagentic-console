"use strict";
// A worker session's permission-mode change settles on the worker's own
// answer, so a mode the vendor refuses is a rejection carrying the vendor's
// errorClass, exactly as in-process, and the bridge records it as a refusal.

var test = require("node:test");
var assert = require("node:assert/strict");
var world = require("./prompt-harness-world");
var claudeAdapter = require("../lib/yoke/adapters/claude");
var { claudeCapabilities } = require("../lib/yoke/adapters/claude-capabilities");

var REFUSAL = "Cannot set permission mode to auto: auto mode disabled by settings";

function fakeWorker() {
  var worker = { sent: [], handler: null, process: null, exitPromise: null };
  worker.onMessage = function (fn) { worker.handler = fn; };
  worker.send = function (msg) { worker.sent.push(msg); };
  return worker;
}

function workerHandle() {
  var worker = fakeWorker();
  return { worker: worker, handle: claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null) };
}

var CALLS = [
  { name: "setPermissionMode", call: function (h) { return h.setPermissionMode("auto"); }, mode: "auto" },
  { name: "setToolPolicy allow-all", call: function (h) { return h.setToolPolicy("allow-all"); }, mode: "bypassPermissions" },
  { name: "setToolPolicy ask", call: function (h) { return h.setToolPolicy("ask"); }, mode: "default" },
];

CALLS.forEach(function (row) {
  test("worker " + row.name + ": resolves on the worker's confirmation, rejects with the vendor's errorClass", async function () {
    var a = workerHandle();
    var accepted = row.call(a.handle);
    var state = world.isSettled(accepted);
    assert.equal(a.worker.sent.length, 1);
    assert.equal(a.worker.sent[0].type, "set_permission_mode");
    assert.equal(a.worker.sent[0].mode, row.mode);
    assert.equal(typeof a.worker.sent[0].requestId, "string");
    await Promise.resolve();
    assert.equal(state.settled, false, "not settled until the worker answers");
    a.worker.handler({ type: "permission_mode_changed", mode: row.mode, requestId: a.worker.sent[0].requestId });
    await accepted;

    var b = workerHandle();
    var refused = row.call(b.handle);
    b.worker.handler({ type: "worker_error", error: REFUSAL, errorClass: "control_request_failed", requestId: b.worker.sent[0].requestId });
    await assert.rejects(refused, function (e) {
      assert.equal(e.message, REFUSAL);
      assert.equal(e.errorClass, "control_request_failed");
      return true;
    });
  });
});

test("worker permission mode: an answer for another request, or none, rejects after a bounded wait with no errorClass", async function (t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  var w = workerHandle();
  var outcome = null;
  var change = w.handle.setPermissionMode("plan").then(function () { outcome = "resolved"; }, function (e) { outcome = e; });

  w.worker.handler({ type: "permission_mode_changed", mode: "plan", requestId: "someone-else" });
  w.worker.handler({ type: "worker_error", error: "other", requestId: "__proto__" });
  w.worker.handler({ type: "permission_mode_changed", mode: "plan" });
  await Promise.resolve();
  assert.equal(outcome, null);

  t.mock.timers.tick(15000);
  await change;
  assert.match(outcome.message, /did not confirm the permission mode change/);
  assert.equal(outcome.errorClass, undefined, "a silence is not recorded as the vendor's refusal");
});

test("worker permission mode: a query that ends first rejects the change still waiting", async function () {
  var w = workerHandle();
  var change = w.handle.setPermissionMode("plan");
  w.worker.handler({ type: "query_error", error: "worker died" });
  await assert.rejects(change, /ended before the permission mode change/);
});

var REQUESTS = [
  { what: "a model change", call: function (h) { return h.setModel("m"); }, otherwise: "Failed to set model" },
  { what: "an effort change", call: function (h) { return h.setEffort("high"); }, otherwise: "Failed to set effort" },
  { what: "a permission mode change", call: function (h) { return h.setPermissionMode("auto"); }, otherwise: "Failed to set permission mode" },
];

test("a worker error that is no text still settles the request it answers", async function (t) {
  for (var i = 0; i < REQUESTS.length; i++) {
    var row = REQUESTS[i];
    await t.test(row.what, async function () {
      var w = workerHandle();
      var state = world.isSettled(row.call(w.handle).catch(function (e) { assert.equal(e.message, row.otherwise); }));

      w.worker.handler({ type: "worker_error", error: { toString: 1 }, requestId: w.worker.sent[0].requestId });
      await world.flush();

      assert.equal(state.settled, true);
    });
  }
});

test("set_permission_mode through the real handler: a worker session's refused mode fills the refusal record", async function () {
  await world.withServer(async function (server) {
    var c = world.client();
    server.connect(c.ws);
    server.sm.capabilitiesByVendor = { claude: claudeCapabilities() };
    server.session.vendor = "claude";
    server.session.permissionMode = "plan";
    server.session.unavailableModes = {};

    var w = workerHandle();
    server.session.queryInstance = w.handle;
    c.inbox.length = 0;

    server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: "auto" });
    await world.flush();
    assert.equal(w.worker.sent.length, 1, "the mode went to the worker");
    w.worker.handler({ type: "worker_error", error: REFUSAL, errorClass: "control_request_failed", requestId: w.worker.sent[0].requestId });
    await world.flush();

    assert.equal(server.session.permissionMode, "plan", "the previous mode is kept");
    assert.deepEqual(server.session.unavailableModes, { auto: REFUSAL });
    var states = c.inbox.filter(function (m) { return m.type === "config_state"; });
    assert.deepEqual(states[states.length - 1].unavailableModes, { auto: REFUSAL });
  });
});
