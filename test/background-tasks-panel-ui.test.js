"use strict";
// The client side of the background tasks panel and the subagent view, on the
// real modules over the hand-built DOM: the panel is drawn from the list the
// server sent, a per-task Stop sends stop_task, Stop all is the one action that
// sends stop_all_tasks, and a subagent's transcript is reached from its tool
// card and drawn read-only.

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");

var NOW = 1700000000000;

function task(id, type, label, ageMs) {
  return { id: id, type: type, label: label, started: NOW - (ageMs || 0), status: "running" };
}

async function load(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dom.setupGlobals();
  var storeMod = await import(dom.moduleUrl("store.js"));
  storeMod.createStore({ activeSessionId: 3 });
  var panel = await import(dom.moduleUrl("background-tasks-panel.js"));
  var view = await import(dom.moduleUrl("subagent-view.js"));
  return { store: storeMod.store, panel: panel, view: view };
}

function host(sent, opts) {
  return {
    send: function (m) { sent.push(m); return !(opts && opts.refuse); },
    openSubagents: function () { sent.push({ opened: "subagents" }); },
    now: NOW,
  };
}

var panelRows = [
  {
    name: "two or more tasks: one row each with its type, label and elapsed time, a Stop per task and a Stop all",
    tasks: [task("t1", "local_bash", "npm run build", 75000), task("mon-1", "monitor_mcp", "watch deploy", 5000)],
    check: function (container, sent) {
      assert.equal(container.classList.contains("hidden"), false);
      var rows = container.querySelectorAll(".bgt-row");
      assert.deepEqual(rows.map(function (r) { return r.dataset.taskId; }), ["t1", "mon-1"]);
      assert.equal(rows[0].querySelector(".bgt-type").textContent, "Command");
      assert.equal(rows[1].querySelector(".bgt-type").textContent, "Monitor", "a Monitor is listed like any other task");
      assert.equal(rows[0].querySelector(".bgt-label").textContent, "npm run build");
      assert.equal(rows[0].querySelector(".bgt-elapsed").textContent, "1m 15s");

      rows[1].querySelector(".bgt-stop").click();
      assert.deepEqual(sent, [{ type: "stop_task", taskId: "mon-1" }], "Stop stops that task only");
      assert.equal(rows[1].querySelector(".bgt-stop").disabled, true, "disabled while the stop is in flight");
      assert.equal(rows[0].querySelector(".bgt-stop").disabled, false, "the other task's Stop is untouched");

      container.querySelector(".bgt-stop-all").click();
      assert.deepEqual(sent[1], { type: "stop_all_tasks" }, "Stop all is the session abort");
    },
  },
  {
    name: "one task: no Stop all, since stopping the task is the whole action",
    tasks: [task("t1", "local_agent", "survey", 1000)],
    check: function (container) {
      assert.equal(container.querySelector(".bgt-stop-all"), null);
      assert.ok(container.querySelector(".bgt-stop"));
    },
  },
  {
    name: "no tasks: the panel is hidden and holds nothing",
    tasks: [],
    check: function (container) {
      assert.equal(container.classList.contains("hidden"), true);
      assert.equal(container.querySelectorAll(".bgt-row").length, 0);
    },
  },
  {
    name: "a type the panel does not name is shown as it came, never hidden",
    tasks: [task("w1", "local_workflow", "release", 0), task("x1", "remote_thing", "far away", 0)],
    check: function (container) {
      assert.deepEqual(container.querySelectorAll(".bgt-type").map(function (n) { return n.textContent; }), ["Workflow", "remote_thing"]);
    },
  },
  {
    name: "a Stop that could not be sent re-enables its button",
    tasks: [task("t1", "local_bash", "x", 0)],
    refuse: true,
    check: function (container) {
      var stop = container.querySelector(".bgt-stop");
      stop.click();
      assert.equal(stop.disabled, false);
      assert.equal(stop.textContent, "Stop");
    },
  },
];

panelRows.forEach(function (row) {
  test("panel: " + row.name, async function (t) {
    var env = await load(t);
    var container = new dom.FakeElement("div");
    var sent = [];
    env.panel.renderTaskPanel(container, row.tasks, host(sent, row));
    row.check(container, sent);
  });
});

test("panel: the list the server sends is what is kept, for the session on screen only", async function (t) {
  var env = await load(t);
  env.panel.handleBackgroundTasks({ localId: 9, tasks: [task("other", "local_bash", "another session", 0)] });
  assert.equal(env.store.get("backgroundTasks"), undefined, "a list for another session is ignored");
  env.panel.handleBackgroundTasks({ localId: 3, tasks: [task("t1", "local_bash", "mine", 0)] });
  assert.deepEqual(env.store.get("backgroundTasks").map(function (x) { return x.id; }), ["t1"]);
  env.panel.handleBackgroundTasks({ localId: 3, tasks: [] });
  assert.deepEqual(env.store.get("backgroundTasks"), [], "an empty list clears it: a completed task leaves");
  env.panel.handleBackgroundTasks({ localId: 3, tasks: [task("t2", "local_bash", "again", 0)] });
  env.panel.resetBackgroundTasks();
  assert.deepEqual(env.store.get("backgroundTasks"), [], "a session switch starts empty");
});

test("panel: elapsed times advance without redrawing the rows", async function (t) {
  var env = await load(t);
  var container = new dom.FakeElement("div");
  env.panel.renderTaskPanel(container, [task("t1", "local_bash", "x", 0)], host([]));
  var row = container.querySelector(".bgt-row");
  env.panel.refreshElapsed(container, NOW + 125000);
  assert.equal(container.querySelector(".bgt-elapsed").textContent, "2m 5s");
  assert.strictEqual(container.querySelector(".bgt-row"), row, "the same row node");
});

test("subagent view: the list marks a running subagent and Read opens it; a transcript is drawn read-only", async function (t) {
  var env = await load(t);
  var list = new dom.FakeElement("div");
  var opened = [];
  env.view.renderSubagentList(list, [{ id: "a1", running: false, label: null }, { id: "a2", running: true, label: "survey" }], function (id) { opened.push(id); });
  var rows = list.querySelectorAll(".subagent-view-row");
  assert.equal(rows[1].classList.contains("subagent-view-running"), true);
  assert.equal(rows[1].querySelector(".subagent-view-state").textContent, "running");
  assert.equal(rows[0].querySelector(".subagent-view-state").textContent, "finished");
  rows[1].querySelector(".subagent-view-open").click();
  assert.deepEqual(opened, ["a2"]);

  var thread = new dom.FakeElement("div");
  env.view.renderTranscriptMessages(thread, [
    { uuid: "m1", role: "user", parentAgentId: null, blocks: [{ kind: "text", text: "survey the repo" }] },
    { uuid: "m2", role: "assistant", parentAgentId: "child", blocks: [{ kind: "text", text: "looking" }, { kind: "tool_use", name: "Bash", summary: "{}" }, { kind: "tool_result", text: "a.txt", isError: true }] },
  ]);
  assert.equal(thread.querySelectorAll(".subagent-view-message").length, 2);
  assert.match(thread.textContent, /from nested agent child/);
  assert.equal(thread.querySelector(".subagent-view-tool-name").textContent, "Bash");
  assert.ok(thread.querySelector(".subagent-view-result.subagent-view-error"));
  assert.equal(thread.querySelectorAll("button, input, textarea").length, 0, "the transcript has no controls to act on the session");
});

test("the Task tool card links to its subagent's transcript", async function (t) {
  await load(t);
  var refWs = await import(dom.moduleUrl("ws-ref.js"));
  var wire = [];
  refWs.setWs({ readyState: 1, send: function (body) { wire.push(JSON.parse(body)); } });
  var subagents = await import(dom.moduleUrl("subagents.js"));
  var card = new dom.FakeElement("div");
  var header = new dom.FakeElement("div");
  header.className = "tool-header";
  card.appendChild(header);
  subagents.initSubagents({ ctx: { ws: { send: function () {} } }, getTool: function () { return { el: card }; }, scrollToBottom: function () {} });
  subagents.initSubagentStop("toolu_1", "agent-7");
  var link = header.querySelector(".subagent-transcript-btn");
  assert.ok(link, "the card carries a Transcript link");
  link._listeners.click[0]({ stopPropagation: function () {} });
  assert.deepEqual(wire, [{ type: "get_subagent_messages", agentId: "agent-7" }]);
});
