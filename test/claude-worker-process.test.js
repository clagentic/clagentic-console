"use strict";
// A real claude-worker.js process, over its real channel, with the Claude
// Agent SDK swapped for a stand-in (test/fixtures/fake-agent-sdk) whose Query
// has applyFlagSettings and setPermissionMode and no setEffort, as the real
// 0.3.x Query. What the worker puts on the channel is what the daemon-side
// relay (lib/yoke/adapters/claude.js) receives in OS-isolated multi-user mode.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { startWorkerProcess } = require("./helpers/worker-process");
var claudeAdapter = require("../lib/yoke/adapters/claude");

var WAIT_MS = 20000;

// Starts a fresh worker; returns helpers to talk to it.
function startWorker() {
  return startWorkerProcess({ prefix: "clagentic-worker-test-", waitMs: WAIT_MS });
}

async function withQuery(fn) {
  var worker = await startWorker();
  try {
    worker.send({ type: "query_start", prompt: null, options: { cwd: os.tmpdir() }, singleTurn: false });
    await worker.next(function (m) { return m.type === "sdk_event" && m.event.subtype === "init"; }, "the query's first event");
    await fn(worker);
  } finally {
    await worker.stop();
  }
}

var REWIND_TIMING = [
  { id: "right behind query_start, while the SDK is still loading", env: { FAKE_AGENT_SDK_LOAD_MS: "200" }, expected: { result: true } },
  { id: "behind a query_start whose SDK fails to load", env: { FAKE_AGENT_SDK_FAIL_ONCE: "fail-once" }, failOnce: true, expected: { error: true } },
];

REWIND_TIMING.forEach(function (row) {
  test("a rewind asked " + row.id + " is answered", async function () {
    var env = Object.assign({}, row.env);
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-worker-rewind-"));
    if (row.failOnce) {
      env.FAKE_AGENT_SDK_FAIL_ONCE = path.join(dir, "fail-once");
      fs.writeFileSync(env.FAKE_AGENT_SDK_FAIL_ONCE, "");
    }
    var worker = await startWorkerProcess({ prefix: "clagentic-worker-test-", waitMs: WAIT_MS, env: env });
    try {
      worker.send({ type: "query_start", prompt: null, options: { cwd: os.tmpdir() } });
      worker.send({ type: "rewind_files", requestId: "r-1", uuid: "u-1", opts: { dryRun: true }, awaitQuery: true });
      var answer = await worker.next(function (m) { return m.type === "rewind_files_response"; }, "rewind_files_response");
      assert.equal(answer.requestId, "r-1");
      assert.equal(!!answer.result, !!row.expected.result);
      assert.equal(!!answer.error, !!row.expected.error);
    } finally {
      await worker.stop();
    }
  });
});

[{ type: "query_done" }, { type: "query_error", error: "the query failed" }].forEach(function (end) {
  test("a rewind the worker never answered is refused at " + end.type, async function () {
    var sent = [];
    var relay = { send: function (msg) { sent.push(msg); }, onMessage: function (fn) { relay.handler = fn; }, process: null, exitPromise: null };
    var handle = claudeAdapter._test_createWorkerQueryHandle(relay, null, null, null);
    var rewind = handle.rewindFiles("u-1", { dryRun: true });
    assert.equal(sent[0].awaitQuery, true, "the worker is asked to wait for its query");
    relay.handler(end);
    await assert.rejects(rewind, /ended before the rewind was answered/);
  });
});

// What the daemon's handle sends goes to the real worker as it is.
[
  { name: "a Stop interrupts with what waits cancelled, ahead of the abort", stop: function (handle) { handle.requestStop(); handle.abort(); }, calls: [["interrupt", { cancelQueued: true }], ["abort", undefined]], shown: "Interrupted. Anything it had already changed stays changed." },
  { name: "Send now interrupts with the queue kept", stop: function (handle) { handle.interruptKeepingQueued(); }, calls: [["interrupt", null]], shown: "The user doesn't want to proceed with this tool use. Rejected." },
].forEach(function (row) {
  test("in the worker, " + row.name, async function () {
    await withQuery(async function (worker) {
      var relay = { send: function (msg) { worker.send(msg); }, onMessage: function (fn) { relay.handler = fn; }, process: null, exitPromise: null };
      var handle = claudeAdapter._test_createWorkerQueryHandle(relay, null, null, null);
      row.stop(handle);
      var calls = [];
      while (calls.length < row.calls.length) {
        var event = (await worker.next(function (m) { return m.type === "sdk_event" && (m.event.call === "interrupt" || m.event.call === "abort"); }, "the query's interrupt or abort")).event;
        calls.push([event.call, event.args]);
      }
      clearTimeout(relay._abortTimeout);
      assert.deepEqual(calls, row.calls);
      // The answer to a stop's interrupt matches no request and is left.
      relay.handler(await worker.next(function (m) { return m.type === "interrupt_response"; }, "interrupt_response"));
      // What the worker's Claude says of a call reaches the daemon as the stop leaves it.
      var refusal = { type: "tool_result", tool_use_id: "tu-1", is_error: true, content: [{ type: "text", text: "The user doesn't want to proceed with this tool use. Rejected." }] };
      relay.handler({ type: "sdk_event", event: { type: "user", message: { role: "user", content: [refusal] } } });
      var said = (await handle[Symbol.asyncIterator]().next()).value.content[0].content;
      assert.equal(Array.isArray(said) ? said[0].text : said, row.shown);
    });
  });
});

test("a tool-permission ask in the worker reaches the daemon with its presentation hints, and the answer comes back", async function () {
  await withQuery(async function (worker) {
    worker.send({ type: "push_message", content: { type: "user", message: { role: "user", content: [{ type: "text", text: "ask" }] } } });
    var request = await worker.next(function (m) { return m.type === "permission_request"; }, "permission_request");

    assert.equal(request.toolName, "Bash");
    assert.deepEqual(request.input, { command: "make" });
    assert.equal(request.toolUseId, "tu-fake");
    assert.equal(request.decisionReason, "a rule asks");
    assert.equal(request.suppressAlwaysAllowRule, true, "no persistent choice");
    assert.equal(request.defaultToNo, true, "opens on No");
    assert.deepEqual(request.matchedAskRule, { source: "projectSettings", toolName: "Bash", ruleContent: "make:*" });

    worker.send({ type: "permission_response", requestId: request.requestId, result: { behavior: "deny", message: "no" } });
    var answered = await worker.probe("canUseTool");
    assert.deepEqual(answered.event.result, { behavior: "deny", message: "no" });
  });
});

test("an effort change reaches the running query through applyFlagSettings and is confirmed with its requestId", async function () {
  await withQuery(async function (worker) {
    worker.send({ type: "set_effort", requestId: "e-1", effort: "high" });
    var confirmed = await worker.next(function (m) { return m.type === "effort_changed"; }, "effort_changed");
    assert.equal(confirmed.requestId, "e-1");
    assert.equal(confirmed.effort, "high");
    var probe = await worker.probe("applyFlagSettings");
    assert.deepEqual(probe.event.args, { effortLevel: "high" });
  });
});

test("an effort change the SDK refuses, or the console does not know, is reported as a failure with its requestId", async function () {
  await withQuery(async function (worker) {
    worker.send({ type: "set_effort", requestId: "e-2", effort: "max" });
    var refused = await worker.next(function (m) { return m.type === "worker_error" && m.requestId === "e-2"; }, "worker_error for e-2");
    assert.match(refused.error, /organization effort limit/);

    worker.send({ type: "set_effort", requestId: "e-3", effort: "minimal" });
    var unknown = await worker.next(function (m) { return m.type === "worker_error" && m.requestId === "e-3"; }, "worker_error for e-3");
    assert.match(unknown.error, /Unknown effort level/);
  });
});

test("an effort change with no running query is a failure, not silence", async function () {
  var worker = await startWorker();
  try {
    worker.send({ type: "set_effort", requestId: "e-4", effort: "low" });
    var failure = await worker.next(function (m) { return m.type === "worker_error" && m.requestId === "e-4"; }, "worker_error for e-4");
    assert.match(failure.error, /no running query/);
  } finally {
    await worker.stop();
  }
});

test("a permission mode change is answered with its requestId, and a refusal carries the SDK's errorClass", async function () {
  await withQuery(async function (worker) {
    worker.send({ type: "set_permission_mode", requestId: "p-1", mode: "plan" });
    var confirmed = await worker.next(function (m) { return m.type === "permission_mode_changed" && m.requestId === "p-1"; }, "permission_mode_changed for p-1");
    assert.equal(confirmed.mode, "plan");

    worker.send({ type: "set_permission_mode", requestId: "p-2", mode: "bypassPermissions" });
    var refused = await worker.next(function (m) { return m.type === "worker_error" && m.requestId === "p-2"; }, "worker_error for p-2");
    assert.equal(refused.error, "Cannot set permission mode to bypassPermissions: disabled by settings");
    assert.equal(refused.errorClass, "control_request_failed");
  });
});

test("a permission mode change with no running query is a failure, not silence", async function () {
  var worker = await startWorker();
  try {
    worker.send({ type: "set_permission_mode", requestId: "p-3", mode: "plan" });
    var failure = await worker.next(function (m) { return m.type === "worker_error" && m.requestId === "p-3"; }, "worker_error for p-3");
    assert.match(failure.error, /no running query/);
    assert.equal(failure.errorClass, undefined);
  } finally {
    await worker.stop();
  }
});

test("the new permission modes are passed to the running query as the SDK names them", async function () {
  await withQuery(async function (worker) {
    var modes = ["auto", "dontAsk"];
    for (var i = 0; i < modes.length; i++) {
      worker.send({ type: "set_permission_mode", mode: modes[i] });
      var probe = await worker.probe("setPermissionMode");
      assert.equal(probe.event.args, modes[i]);
      var confirmed = await worker.next(function (m) { return m.type === "permission_mode_changed"; }, "permission_mode_changed");
      assert.equal(confirmed.mode, modes[i]);
    }
  });
});
