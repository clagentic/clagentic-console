"use strict";

// Who a permission card, its banner and its push say is asking: the kind the
// SDK reports for the ask's agent, with the task text apart from it. Drives the
// real adapter flattening, message processor, prompt registry and bridge.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

// Set before anything under lib/ is loaded, so no real home is read or written.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "acting-agent-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(process.env.HOME, "console");

var { createSDKBridge } = require("../lib/sdk-bridge");
var { promptsFor, createPromptRegistry } = require("../lib/prompt-registry");
var relay = require("../lib/yoke/adapters/permission-relay");
var { _test_flattenEvent: flattenEvent } = require("../lib/yoke/adapters/claude");
var testFeed = require("./helpers/test-feed");

var feed = null;
test.beforeEach(function () { feed = testFeed.installFeed(); });
test.afterEach(function () { testFeed.removeFeed(feed); });

function world() {
  var pushes = [];
  var sent = [];
  var sm = {
    sessions: new Map(), currentModel: null, currentBetas: [], modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "claude",
    saveSessionFile: function () {}, broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function (s, obj) { s.history.push(obj); sent.push(obj); },
    sendToSession: function () {},
    permissionRequestIndex: Object.create(null),
  };
  var push = { sendPush: function (p) { pushes.push(p); }, sendPushToUser: function (u, p) { pushes.push(p); } };
  sm.prompts = createPromptRegistry({
    index: sm.permissionRequestIndex,
    getSession: function (id) { return sm.sessions.get(id); },
    sendAndRecord: sm.sendAndRecord, saveSessionFile: sm.saveSessionFile,
    getProjectSlug: function () { return "proj"; },
    getProjectName: function () { return "Proj"; },
    getPushModule: function () { return push; },
  });
  var bridge = createSDKBridge({
    cwd: process.cwd(), slug: "proj", sessionManager: sm, send: function () {},
    adapter: { vendor: "claude" }, adapters: {}, onProcessingChanged: function () {}, getConfig: null,
    pushModule: push,
  });
  var session = {
    localId: 1, ownerId: "owner-1", title: "Title", vendor: "claude", history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
    pendingAskUser: {}, pendingElicitations: {}, activeTaskToolIds: {}, taskIdMap: {}, queryInstance: null,
  };
  sm.sessions.set(1, session);

  var asked = 0;
  function notes() { return feed.list(function (i) { return i.kind === "permission"; }); }
  // Asks and leaves the question open. shown() reads everything the person is
  // shown about it as it stands; answer() answers it.
  async function open(opts) {
    var known = notes().map(function (n) { return n.id; });
    var use = "use-" + (++asked);
    var toolUseId = opts.toolUseID || use;
    var pending = bridge.handleCanUseTool(session, "Bash", { command: "rm -rf build-" + asked }, Object.assign({ toolUseID: use, signal: new AbortController().signal }, opts));
    var request = session.history.filter(function (e) { return e.type === "prompt_request" && e.toolUseId === toolUseId; })[0];
    var noteId = notes().map(function (n) { return n.id; }).filter(function (id) { return known.indexOf(id) === -1; })[0];
    await new Promise(function (resolve) { setImmediate(resolve); });
    return {
      shown: function () {
        var note = notes().filter(function (n) { return n.id === noteId; })[0];
        var push = pushes.filter(function (p) { return p.type === "permission_request" && p.target.requestId === request.requestId; })
          .map(function (p) { return p.body; }).join("\n");
        return { label: request.label, reason: request.decisionReason, title: note ? note.title : "", push: push };
      },
      // The question as a client connecting now is given it.
      again: function () {
        return promptsFor(sm).pendingMessages(session).filter(function (m) { return m.requestId === request.requestId; })[0];
      },
      answer: function () {
        promptsFor(sm).respond(request.requestId, { decision: "deny" });
        return pending;
      },
    };
  }

  return {
    sm: sm,
    session: session,
    // An SDK message as the CLI sends it, through the adapter's flattening.
    sdk: function (raw) { bridge.processSDKMessage(session, flattenEvent(raw)); },
    // The parent's dispatch of a sub-agent, whose input the agent wrote.
    dispatch: function (toolId, input) {
      bridge.processSDKMessage(session, { yokeType: "tool_start", blockId: 0, toolId: toolId, toolName: "Agent" });
      bridge.processSDKMessage(session, { yokeType: "tool_input_delta", blockId: 0, partialJson: JSON.stringify(input) });
      bridge.processSDKMessage(session, { yokeType: "block_stop", blockId: 0 });
    },
    open: open,
    ask: async function (opts) {
      var question = await open(opts);
      var shown = question.shown();
      await question.answer();
      return shown;
    },
  };
}

function started(tool, id, kind, description) {
  return { type: "system", subtype: "task_started", tool_use_id: tool, task_id: id, subagent_type: kind, description: description };
}
function spoke(tool, id, kind, content) {
  return { type: "assistant", parent_tool_use_id: tool, agent_id: id, subagent_type: kind, message: { content: content || [{ type: "text", text: "." }] } };
}

// Each row: what the stream says, then asks and what each must show.
var ROWS = [
  {
    name: "AC1: the reported kind, with the task apart from it",
    run: function (w) { w.dispatch("t1", { description: "scan the repo" }); w.sdk(started("t1", "a1", "reviewer-agent", "scan the repo")); },
    asks: [{ opts: { agentID: "a1" }, kind: "reviewer-agent", task: "scan the repo" }],
  },
  {
    name: "AC2: the launch call's kind is never shown, the reported one is",
    run: function (w) { w.dispatch("t1", { description: "d", subagent_type: "claimed-agent" }); w.sdk(started("t1", "a1", "real-agent", "d")); },
    asks: [{ opts: { agentID: "a1" }, kind: "real-agent", task: "d" }],
  },
  {
    name: "AC2: with nothing reported it is a background agent",
    run: function (w) { w.dispatch("t1", { description: "d", subagent_type: "claimed-agent" }); w.sdk(started("t1", "a1", undefined, "d")); },
    asks: [{ opts: { agentID: "a1" }, kind: "background agent", task: "d" }],
  },
  {
    name: "AC3: an unknown agent id carries no other agent's name or task",
    run: function (w) { w.dispatch("t1", { description: "d" }); w.sdk(started("t1", "a1", "real-agent", "d")); w.sdk(spoke("t1", "a1", "real-agent", [{ type: "tool_use", id: "sub-use", name: "Bash", input: {} }])); },
    asks: [{ opts: { agentID: "a9", toolUseID: "sub-use" }, kind: "background agent", task: "" }],
  },
  {
    name: "AC3: without an agent id (older CLI), a tracked sub-agent with no reported kind",
    run: function (w) { w.dispatch("t1", { description: "d" }); w.sdk(spoke("t1", undefined, undefined, [{ type: "tool_use", id: "sub-use", name: "Bash", input: {} }])); },
    asks: [{ opts: { toolUseID: "sub-use" }, kind: "background agent", task: "d" }],
  },
  {
    name: "without an agent id, the tool call's owner leads to the reported kind",
    run: function (w) { w.dispatch("t1", { description: "d" }); w.sdk(started("t1", "a1", "real-agent", "d")); w.sdk(spoke("t1", "a1", "real-agent", [{ type: "tool_use", id: "sub-use", name: "Bash", input: {} }])); },
    asks: [{ opts: { toolUseID: "sub-use" }, kind: "real-agent", task: "d" }],
  },
  {
    name: "AC4: two agents, one started by the other",
    run: function (w) {
      w.dispatch("t1", { description: "outer task" });
      w.sdk(started("t1", "a1", "outer-agent", "outer task"));
      w.sdk(spoke("t1", "a1", "outer-agent", [{ type: "tool_use", id: "t2", name: "Agent", input: { description: "inner task" } }]));
      w.sdk(started("t2", "a2", "inner-agent", "inner task"));
      w.sdk(spoke("t2", "a2", "inner-agent"));
    },
    asks: [{ opts: { agentID: "a2" }, kind: "inner-agent", task: "inner task" }, { opts: { agentID: "a1" }, kind: "outer-agent", task: "outer task" }],
  },
  {
    name: "AC4: the same with their messages in the other order",
    run: function (w) {
      w.dispatch("t1", { description: "outer task" });
      w.sdk(spoke("t2", "a2", "inner-agent"));
      w.sdk(started("t2", "a2", "inner-agent", "inner task"));
      w.sdk(spoke("t1", "a1", "outer-agent"));
      w.sdk(started("t1", "a1", "outer-agent", "outer task"));
    },
    asks: [{ opts: { agentID: "a1" }, kind: "outer-agent", task: "outer task" }, { opts: { agentID: "a2" }, kind: "inner-agent", task: "inner task" }],
  },
  {
    name: "the session's own ask names no agent",
    run: function (w) { w.dispatch("t1", { description: "d" }); w.sdk(started("t1", "a1", "real-agent", "d")); },
    asks: [{ opts: {}, kind: undefined, task: "" }],
  },
];

function assertShown(shown, ask, where) {
  assert.equal(shown.label.agentKind, ask.kind, where + ": kind");
  assert.equal(shown.label.agent, ask.task, where + ": task");
  var line = ask.kind ? "Agent: " + ask.kind + (ask.task ? ' | Task: "' + ask.task + '"' : "") : "";
  assert.equal(shown.push.split("\n")[0], ["Project: Proj", "Session: Title", line].filter(Boolean).join(" | "), where + ": push");
  var named = !ask.kind ? "" : ask.kind === "background agent" ? "Background agent: " : 'Background agent "' + ask.kind + '": ';
  assert.ok(named ? shown.title.indexOf(named) === 0 : shown.title && !/agent/i.test(shown.title), where + ": title " + shown.title);
  var reason = !ask.kind ? "" : ask.kind === "background agent" ? "Requested by a background agent. " : 'Requested by background agent "' + ask.kind + '". ';
  assert.equal(shown.reason, reason, where + ": reason");
}

// A row's questions are all open together before any of them is answered.
test("a permission ask names the asking agent's kind and keeps its task apart", async function () {
  for (var row of ROWS) {
    var w = world();
    row.run(w);
    var questions = [];
    for (var ask of row.asks) {
      questions.push({ ask: ask, where: row.name + " / " + (ask.opts.agentID || "no id"), question: await w.open(ask.opts) });
    }
    assert.equal(promptsFor(w.sm).pendingMessages(w.session).length, row.asks.length, row.name + ": all open");
    questions.forEach(function (q) { assertShown(q.question.shown(), q.ask, q.where + ", all open"); });
    while (questions.length) {
      await questions.shift().question.answer();
      questions.forEach(function (q) {
        var where = q.where + ", after an answer";
        assertShown(q.question.shown(), q.ask, where);
        assert.deepEqual(q.question.again().label, q.question.shown().label, where + ": prompt_pending label");
        assert.equal(q.question.again().decisionReason, q.question.shown().reason, where + ": prompt_pending reason");
      });
    }
  }
});

test("AC1 through the worker: the agent id of an ask crosses both ways, a non-empty string only", function () {
  var signal = new AbortController().signal;
  [["a1", "a1"], ["", undefined], [7, undefined], [undefined, undefined]].forEach(function (row) {
    var message = JSON.parse(JSON.stringify(relay.toRequestMessage("r", "Bash", {}, { toolUseID: "u", agentID: row[0] })));
    assert.equal(message.agentID, row[1], "sent: " + String(row[0]));
    assert.equal(relay.toCanUseToolOptions(Object.assign(message, { agentID: row[0] }), signal).agentID, row[1], "received: " + String(row[0]));
  });
});

test("the page is told the reported kind on a sub-agent's task events, and none otherwise", function () {
  var w = world();
  w.dispatch("t1", { description: "d" });
  w.sdk(started("t1", "a1", "real-agent", "d"));
  w.sdk({ type: "system", subtype: "task_progress", tool_use_id: "t1", task_id: "a1", subagent_type: "real-agent", description: "reading" });
  w.sdk(started("t1", "a1", undefined, "d"));
  var kinds = w.session.history.filter(function (e) { return /^task_/.test(e.type); }).map(function (e) { return e.subagentType; });
  assert.deepEqual(kinds, ["real-agent", "real-agent", undefined]);
});

test("the table of kinds is bounded, and an evicted agent reads as a background agent", async function () {
  var w = world();
  w.sdk(spoke("t1", "first", "first-agent"));
  for (var i = 0; i < 256; i++) w.sdk(spoke("t1", "a" + i, "k" + i));
  assert.equal(w.session.agentKinds.size, 256);
  assert.equal((await w.ask({ agentID: "first" })).label.agentKind, "background agent");
  assert.equal((await w.ask({ agentID: "a255" })).label.agentKind, "k255");
});
