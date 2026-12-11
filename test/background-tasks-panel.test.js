"use strict";
// The background tasks panel's server side: the task list every client of a
// session is told (AC2, AC4, AC6), and a session's subagents and their
// read-only transcripts (AC5). Driven through the real message processor, session
// manager, SDK bridge and WS handlers of the shared harness, with the real
// Claude query handles on the in-process and worker paths.

var test = require("node:test");
var assert = require("node:assert/strict");
var world = require("./prompt-harness-world");
var claudeAdapter = require("../lib/yoke/adapters/claude");
var taskControl = require("../lib/yoke/adapters/claude-task-control");
var backgroundTasks = require("../lib/session-background-tasks");
var sessionReclaim = require("../lib/session-reclaim");
var { createProjectAccess } = require("../lib/project-access");
var { attachSessionTasks } = require("../lib/project-session-tasks");

var flatten = claudeAdapter._test_flattenEvent;

function changed(server, tasks) {
  server.sdk(flatten({
    type: "system", subtype: "background_tasks_changed", uuid: "bt", session_id: "cli-1",
    tasks: tasks.map(function (t) { return { task_id: t[0], task_type: t[1], description: t[2] || ("d " + t[0]) }; }),
  }));
}

function notify(server, taskId) {
  server.sdk({ yokeType: "task_notification", taskId: taskId, status: "completed", summary: "" });
}

function viewer(server) {
  var c = world.client();
  c.ws._clagenticAuthenticated = true;
  server.connect(c.ws);
  return c;
}

function listsOf(c) {
  return c.inbox.filter(function (m) { return m.type === "background_tasks"; });
}

function lastList(c) {
  var all = listsOf(c);
  return all[all.length - 1];
}

function ids(message) {
  return message.tasks.map(function (t) { return t.id; });
}

// A lane on the default agent, which declares backgroundTasks.
async function withLane(fn) {
  await world.withServer(async function (server) {
    server.sm.defaultVendor = "claude";
    await fn(server);
  });
}

// --- AC2 / AC4 / AC6: the list every client is told -------------------------

var listRows = [
  {
    name: "AC2 a change reaches every client of the session, with id, type, label, started and status",
    run: async function (server) {
      var a = viewer(server);
      var b = viewer(server);
      changed(server, [["t1", "local_bash", "npm run build"], ["t2", "monitor_mcp", "watch deploy"]]);
      [a, b].forEach(function (c) {
        var m = lastList(c);
        assert.deepEqual(ids(m), ["t1", "t2"]);
        assert.equal(m.localId, server.session.localId);
        assert.deepEqual(m.tasks.map(function (t) { return [t.type, t.label, t.status]; }),
          [["local_bash", "npm run build", "running"], ["monitor_mcp", "watch deploy", "running"]]);
        assert.equal(typeof m.tasks[0].started, "number");
      });
      assert.deepEqual(lastList(a).tasks, lastList(b).tasks, "both clients see the same list");
    },
  },
  {
    name: "AC2 a client that connects or reconnects mid-task is told the same list",
    run: async function (server) {
      var a = viewer(server);
      changed(server, [["t1", "local_bash"]]);
      var late = viewer(server);
      assert.deepEqual(lastList(late).tasks, lastList(a).tasks);
      server.disconnect(late.ws);
      var again = viewer(server);
      assert.deepEqual(lastList(again).tasks, lastList(a).tasks, "a reconnect is told again");
    },
  },
  {
    name: "AC2 a task that completes leaves the list, and a client that connects after is not told it",
    run: async function (server) {
      var a = viewer(server);
      changed(server, [["t1", "local_bash"], ["t2", "local_agent"]]);
      notify(server, "t1");
      assert.deepEqual(ids(lastList(a)), ["t2"]);
      changed(server, []);
      assert.deepEqual(lastList(a).tasks, []);
      assert.deepEqual(lastList(viewer(server)).tasks, [], "the later client holds no ended task");
    },
  },
  {
    name: "AC2 the Bash launch and notification fallback feeds the same list",
    run: async function (server) {
      var a = viewer(server);
      server.sdk(flatten({
        type: "user", uuid: "u1", parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tb", content: "running", is_error: false }] },
        tool_use_result: { backgroundTaskId: "bgbash01" },
      }));
      assert.deepEqual(ids(lastList(a)), ["bgbash01"]);
      assert.equal(lastList(a).tasks[0].type, "local_bash");
      notify(server, "bgbash01");
      assert.deepEqual(lastList(a).tasks, []);
    },
  },
  {
    name: "AC2 a list that did not change sends nothing, and a task that stays keeps its start time",
    run: async function (server) {
      var a = viewer(server);
      changed(server, [["t1", "local_bash"]]);
      var first = lastList(a).tasks[0];
      var count = listsOf(a).length;
      changed(server, [["t1", "local_bash"]]);
      assert.equal(listsOf(a).length, count, "an identical list is not sent again");
      changed(server, [["t1", "local_bash"], ["t2", "local_bash"]]);
      assert.equal(lastList(a).tasks[0].started, first.started, "t1 keeps the time it was first seen");
    },
  },
  {
    name: "AC2 the query ending clears the list and tells the clients",
    run: async function (server) {
      var a = viewer(server);
      changed(server, [["t1", "local_bash"]]);
      await server.endQuery();
      assert.deepEqual(lastList(a).tasks, []);
    },
  },
  {
    name: "AC6 a Monitor task is listed and stoppable under third-party provider auth",
    run: async function (server) {
      var prior = process.env.CLAUDE_CODE_USE_BEDROCK;
      process.env.CLAUDE_CODE_USE_BEDROCK = "1";
      try {
        var stopped = [];
        server.session.queryInstance.stopTask = function (id) { stopped.push(id); return Promise.resolve(); };
        var a = viewer(server);
        changed(server, [["mon-1", "monitor_mcp", "tail the log"]]);
        assert.deepEqual(lastList(a).tasks.map(function (t) { return [t.id, t.type]; }), [["mon-1", "monitor_mcp"]]);
        server.handlers.handleSessionsMessage(a.ws, { type: "stop_task", taskId: "mon-1" });
        await world.flush();
        assert.deepEqual(stopped, ["mon-1"]);
      } finally {
        if (prior === undefined) delete process.env.CLAUDE_CODE_USE_BEDROCK;
        else process.env.CLAUDE_CODE_USE_BEDROCK = prior;
      }
    },
  },
  {
    name: "AC4 an agent without background tasks is sent no list, and nothing is logged as an error",
    run: async function (server) {
      assert.equal(server.sm.capabilitiesByVendor.codex.backgroundTasks, false, "precondition: codex declares none");
      server.session.vendor = "codex";
      var errors = [];
      var original = console.error;
      console.error = function () { errors.push(Array.prototype.join.call(arguments, " ")); };
      try {
        var a = viewer(server);
        changed(server, [["t1", "local_bash"]]);
        server.sdk({ yokeType: "task_notification", taskId: "t1", status: "completed", summary: "" });
        viewer(server);
        assert.equal(listsOf(a).length, 0);
      } finally {
        console.error = original;
      }
      assert.deepEqual(errors, []);
    },
  },
  {
    name: "the idle reaper and reclaim notice read the same set: count and non-agent labels are unchanged",
    run: async function (server) {
      changed(server, [["t1", "local_bash", "build"], ["t2", "local_agent", "an agent"], ["t3", "monitor_mcp", "watch"]]);
      assert.equal(backgroundTasks.count(server.session), 3);
      assert.deepEqual(backgroundTasks.nonAgentLabels(server.session), ["build", "watch"]);
      var recorded = [];
      var out = sessionReclaim.announceLiveAgentReclaim({
        session: server.session,
        sm: { saveSessionFile: function () {}, sendAndRecord: function (s, o) { recorded.push(o); } },
        send: null, slug: "harness", reason: "memory_shed", source: "memory-shed", cause: "Memory is low.",
      });
      assert.deepEqual(out.tasks, ["build", "watch"]);
    },
  },
];

listRows.forEach(function (row) {
  test(row.name, function () { return withLane(row.run); });
});

// --- AC5: subagents and their read-only transcripts -------------------------

var AGENT_MESSAGES = [
  { type: "user", uuid: "m1", parent_tool_use_id: null, parent_agent_id: null, message: { role: "user", content: "survey the repo" } },
  {
    type: "assistant", uuid: "m2", parent_tool_use_id: null, parent_agent_id: "child-1",
    message: { role: "assistant", content: [{ type: "text", text: "looking" }, { type: "tool_use", name: "Bash", input: { command: "ls" } }, { type: "thinking", thinking: "private" }] },
  },
  {
    type: "user", uuid: "m3", parent_tool_use_id: null, parent_agent_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "text", text: "a.txt" }], is_error: false }] },
  },
];

var SHAPED_MESSAGES = [
  { uuid: "m1", role: "user", parentAgentId: null, blocks: [{ kind: "text", text: "survey the repo" }] },
  { uuid: "m2", role: "assistant", parentAgentId: "child-1", blocks: [{ kind: "text", text: "looking" }, { kind: "tool_use", name: "Bash", summary: "{\"command\":\"ls\"}" }] },
  { uuid: "m3", role: "user", parentAgentId: null, blocks: [{ kind: "tool_result", text: "a.txt", isError: false }] },
];

// The SDK's module-level reads, over a fixed transcript set.
function fakeSdk(calls) {
  return {
    listSubagents: function (sessionId, opts) { calls.push(["list", sessionId, opts]); return Promise.resolve(["agent-1", "child-1"]); },
    getSubagentMessages: function (sessionId, agentId, opts) { calls.push(["messages", sessionId, agentId, opts]); return Promise.resolve(AGENT_MESSAGES); },
  };
}

// The worker handle with the worker's own request handlers on the other end of
// the IPC pair, so each request travels as the worker would receive it.
function workerPath(sdk) {
  var worker = { process: null, exitPromise: null, handler: null };
  worker.onMessage = function (fn) { worker.handler = fn; };
  var fakeQuery = { stopTask: function () { return Promise.resolve(); } };
  var peer = taskControl.createWorkerTaskHandlers({
    getQuery: function () { return fakeQuery; },
    getSdk: function () { return Promise.resolve(sdk); },
    sendToDaemon: function (msg) { worker.handler(JSON.parse(JSON.stringify(msg))); },
  });
  worker.send = function (msg) {
    var wire = JSON.parse(JSON.stringify(msg));
    if (wire.type === "list_subagents") peer.handleListSubagents(wire);
    else if (wire.type === "get_subagent_messages") peer.handleGetSubagentMessages(wire);
  };
  return claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null);
}

var queue = { push: function () {}, end: function () {} };

var subagentPaths = [
  { name: "in-process handle", setup: function (server, sdk) { claudeAdapter._test_setSdk(sdk); server.session.queryInstance = claudeAdapter._test_createQueryHandle({}, queue, null, {}); } },
  { name: "worker handle over IPC", setup: function (server, sdk) { server.session.queryInstance = workerPath(sdk); } },
  {
    name: "no live query (the adapter reads the transcript files)",
    setup: function (server, sdk) {
      server.session.queryInstance = null;
      server.adapter.listSubagents = function (id, opts) { return taskControl.listSubagents(sdk, id, opts); };
      server.adapter.getSubagentMessages = function (id, agent, opts) { return taskControl.getSubagentMessages(sdk, id, agent, opts); };
    },
  },
];

subagentPaths.forEach(function (p) {
  test("AC5 " + p.name + ": the client is sent the subagent list and one subagent's transcript", async function () {
    await withLane(async function (server) {
      var calls = [];
      p.setup(server, fakeSdk(calls));
      try {
        var c = viewer(server);
        changed(server, [["child-1", "local_agent", "survey"]]);
        c.inbox.length = 0;

        server.handlers.handleSessionsMessage(c.ws, { type: "list_subagents" });
        await world.flush();
        await world.flush();
        var list = c.inbox.filter(function (m) { return m.type === "subagent_list"; })[0];
        assert.deepEqual(list.subagents, [
          { id: "agent-1", running: false, label: null },
          { id: "child-1", running: true, label: "survey" },
        ], "a still-running subagent is marked from the task set");
        assert.equal(list.sessionId, server.session.localId);

        server.handlers.handleSessionsMessage(c.ws, { type: "get_subagent_messages", agentId: "child-1" });
        await world.flush();
        await world.flush();
        var transcript = c.inbox.filter(function (m) { return m.type === "subagent_transcript"; })[0];
        assert.equal(transcript.error, undefined);
        assert.deepEqual(transcript.messages, SHAPED_MESSAGES, "tool calls summarised, thinking dropped, nested agent id kept");
        assert.equal(transcript.hasMore, false);
        var readCalls = calls.filter(function (x) { return x[0] === "messages"; });
        assert.equal(readCalls[0][1], server.session.cliSessionId, "the session's own transcript is read");
        assert.equal(readCalls[0][2], "child-1");
      } finally {
        claudeAdapter._test_setSdk(null);
      }
    });
  });
});

test("AC5 a user without access to the session gets nothing, and an id the session does not list is refused", async function () {
  await withLane(async function (server) {
    var calls = [];
    claudeAdapter._test_setSdk(fakeSdk(calls));
    try {
      server.session.queryInstance = claudeAdapter._test_createQueryHandle({}, queue, null, {});
      server.session.ownerId = "u-owner";
      server.session.sessionVisibility = "private";
      var projectAccess = createProjectAccess({
        users: { canAccessSession: function (userId, session) { return session.ownerId === userId; } },
        isMultiUser: function () { return true; },
      });
      var tasks = attachSessionTasks({
        sm: server.sm, sdk: server.bridge, sendTo: server.handlerContext.sendTo, projectAccess: projectAccess,
        getSessionForWs: function () { return server.session; },
      });
      var stranger = world.client();
      stranger.ws._clagenticUser = { id: "u-other" };
      var owner = world.client();
      owner.ws._clagenticUser = { id: "u-owner" };

      tasks.handleTaskMessage(stranger.ws, { type: "list_subagents", sessionId: server.session.localId });
      tasks.handleTaskMessage(stranger.ws, { type: "get_subagent_messages", sessionId: server.session.localId, agentId: "agent-1" });
      await world.flush();
      stranger.inbox.forEach(function (m) {
        assert.equal(typeof m.error, "string", m.type + " is answered with an error");
        assert.equal(m.subagents, undefined);
        assert.equal(m.messages, undefined);
      });
      assert.equal(stranger.inbox.length, 2);
      assert.deepEqual(calls, [], "nothing was read for the stranger");

      tasks.handleTaskMessage(owner.ws, { type: "get_subagent_messages", sessionId: server.session.localId, agentId: "../../other-session" });
      await world.flush();
      await world.flush();
      assert.match(owner.inbox[0].error, /does not belong/);
      assert.equal(calls.filter(function (x) { return x[0] === "messages"; }).length, 0, "an unlisted id is never read");
    } finally {
      claudeAdapter._test_setSdk(null);
    }
  });
});

test("AC5 a query that ends before the worker answers rejects the request", async function () {
  var worker = { process: null, exitPromise: null, handler: null, send: function () {} };
  worker.onMessage = function (fn) { worker.handler = fn; };
  var handle = claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null);
  var pending = handle.listSubagents("cli-1", {});
  worker.handler({ type: "query_done" });
  await assert.rejects(pending, /ended before the subagent request was answered/);
});

test("a stop for one task reaches the worker's query and nothing else", async function () {
  var stopped = [];
  var sent = [];
  var peer = taskControl.createWorkerTaskHandlers({
    getQuery: function () { return { stopTask: function (id) { stopped.push(id); return Promise.resolve(); } }; },
    getSdk: function () { return Promise.resolve({}); },
    sendToDaemon: function (m) { sent.push(m); },
  });
  await peer.handleStopTask({ type: "stop_task", taskId: "t-9" });
  assert.deepEqual(stopped, ["t-9"]);
  assert.deepEqual(sent, [], "no abort and no answer: the session keeps running");
});
