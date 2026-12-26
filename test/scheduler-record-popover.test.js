"use strict";

// A schedule-source event on the calendar opens the record popover (Edit,
// Pause/Enable, Re-run, Move to..., Delete). No browser: the real scheduler
// module runs over the hand-built DOM, which has no HTML parser, so this file
// gives each element created here one (calendar and popover markup are innerHTML).
// Each row of ACTIONS is one popover action, driven from a click on a rendered
// event in both calendar views.

var test = require("node:test");
var assert = require("node:assert/strict");

var dom = require("./fake-dom-prompt-cards");

var VOID_TAGS = { br: 1, img: 1, input: 1, hr: 1 };
var instance = 0;

function applyAttrs(el, attrText) {
  var re = /([\w-]+)(?:="([^"]*)")?/g;
  var m;
  while ((m = re.exec(attrText))) {
    var value = m[2] === undefined ? "" : m[2];
    if (m[1] === "class") el.className = value;
    else if (m[1] === "id") { el.id = value; el.setAttribute("data-id", value); }
    else el.setAttribute(m[1], value);
  }
}

// Builds the elements of `html` under `root`; text lands in the nearest element.
function parseInto(root, html, make) {
  var stack = [root];
  var re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  var m;
  while ((m = re.exec(html))) {
    var top = stack[stack.length - 1];
    if (m[5] !== undefined) { top._text += m[5]; continue; }
    var tag = m[2].toLowerCase();
    if (m[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    var el = make(tag);
    applyAttrs(el, m[3]);
    top.appendChild(el);
    if (!m[4] && !VOID_TAGS[tag]) stack.push(el);
  }
}

function make(tag) {
  var el = new dom.FakeElement(tag);
  var rect = { top: 100, left: 100, width: 50, height: 30, right: 150, bottom: 130 };
  el.getBoundingClientRect = function () { return rect; };
  // The fake selector engine has no #id; the parser records each id as data-id.
  var baseQuery = dom.FakeElement.prototype.querySelectorAll;
  el.querySelectorAll = function (sel) {
    return baseQuery.call(this, sel.replace(/#([\w-]+)/g, '[data-id="$1"]'));
  };
  Object.defineProperty(el, "innerHTML", {
    get: function () { return this._html || ""; },
    set: function (v) {
      this._html = String(v);
      this._children = [];
      this._text = "";
      parseInto(this, this._html, make);
    },
  });
  return el;
}

function fire(el) {
  assert.ok(el, "the control exists");
  (el._listeners.click || []).slice().forEach(function (fn) { fn({ stopPropagation: function () {}, target: el }); });
}

// Set by a row to hold back what waits for the skill check.
var held = null;

// A browser with the real scheduler open on the calendar; `sent` is every frame
// the page put on the socket since it opened.
async function scheduler(t, view, records) {
  t.mock.timers.reset();
  await dom.setupToolsEnv(t, ["setTimeout", "setInterval"]);
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  global.history = { pushState: function () {}, replaceState: function () {}, back: function () {} };
  global.location = { pathname: "/p/test/", hash: "" };
  var byId = {};
  global.document.createElement = make;
  global.document.body = make("body");
  global.document.querySelectorAll = function () { return []; };
  global.document.getElementById = function (id) {
    if (!byId[id]) {
      byId[id] = make("div");
      byId[id].id = id;
      if (id === "schedule-popover" || id === "schedule-create-popover") byId[id].className = "hidden";
    }
    return byId[id];
  };

  var registry = await import(dom.moduleUrl("overlay-registry.js"));
  registry.closeOpenMenu();
  var mod = await import(dom.moduleUrl("scheduler.js") + "?record-popover=" + (++instance));
  var sent = [];
  mod.initScheduler({
    currentSlug: "proj-a",
    ws: { readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } },
    requireClayRalph: function (fn) { if (held) held.push(fn); else fn(); },
    getProjects: function () { return [{ slug: "proj-a", title: "A" }, { slug: "proj-b", title: "B" }]; },
  });
  mod.openSchedulerToTab("calendar");
  mod.handleLoopRegistryUpdated({ records: records });
  var panel = byId["app"].children[0];
  if (view === "week") fire(panel.querySelector('.scheduler-view-btn[data-view="week"]'));
  sent.length = 0;
  var config = await import(dom.moduleUrl("scheduler-config.js"));
  var store = (await import(dom.moduleUrl("store.js"))).store;
  return { store: store, config: config, mod: mod, sent: sent, byId: byId, panel: panel, popover: byId["schedule-popover"] };
}

var SCHEDULE = { id: "s1", name: "Nightly", source: "schedule", cron: "0 9 * * *", enabled: true, projectSlug: "proj-a" };
var OTHER = { id: "r1", name: "Ralph loop", source: "ralph", cron: "0 9 * * *", enabled: true, projectSlug: "proj-a" };

function eventFor(s, id) {
  var hit = s.panel.querySelectorAll(".scheduler-event[data-rec-id], .scheduler-week-event[data-rec-id]")
    .filter(function (el) { return el.dataset.recId === id; });
  assert.ok(hit.length > 0, "a rendered event for " + id);
  return hit[0];
}

function popoverButton(s, action) {
  return s.popover.querySelectorAll('[data-action="' + action + '"]')[0];
}

function popoverOpen(s) { return !s.popover.classList.contains("hidden"); }

var VIEWS = ["month", "week"];

// The server's answer to a form request.
function answerTo(request, result) {
  return Object.assign({ request: request.type, formId: request.formId }, result);
}

var ACTIONS = [
  { name: "Edit opens the edit modal for the record",
    run: function (s) {
      fire(popoverButton(s, "edit"));
      assert.equal(s.byId["sched-create-title"].value, "Nightly", "the edit modal is filled from the record");
      assert.equal(s.byId["schedule-create-popover"].classList.contains("hidden"), false, "the edit modal is shown");
      assert.equal(popoverOpen(s), false, "the record popover closed");
      return [];
    } },
  { name: "an edit saved keeps the form open until the server has taken it",
    run: function (s) {
      fire(popoverButton(s, "edit"));
      var form = s.byId["schedule-create-popover"];
      var submit = s.byId["sched-create-submit"];
      s.byId["sched-create-task"].value = "loop_a";
      s.byId["sched-create-date"].value = "2999-01-01";
      s.byId["sched-create-date-picker"].value = "2999-01-01";
      fire(submit);
      assert.equal(form.classList.contains("hidden"), false, "open while the answer is to come");
      fire(submit);
      assert.equal(s.sent.length, 1, "not sent twice meanwhile");
      s.config.handleScheduleFormAsked(s.sent[0]);
      assert.equal(form.classList.contains("hidden"), false, "open through a question");
      s.config.handleScheduleFormResult(answerTo(s.sent[0], { ok: true }));
      assert.equal(form.classList.contains("hidden"), true, "closed once taken");
      return [s.sent[0]];
    } },
  { name: "an error answer or a lost connection keeps the form, says why and lets it be sent again",
    run: function (s) {
      fire(popoverButton(s, "edit"));
      var form = s.byId["schedule-create-popover"];
      var submit = s.byId["sched-create-submit"];
      ["sched-create-date", "sched-create-date-picker"].forEach(function (id) { s.byId[id].value = "2999-01-01"; });
      s.byId["sched-create-task"].value = "loop_a";
      fire(submit);
      s.config.handleScheduleFormResult(answerTo(s.sent[0], { ok: false, text: "Record not found" }));
      assert.equal(s.byId["sched-create-error"].textContent, "Record not found");
      assert.equal(form.classList.contains("hidden"), false);
      fire(submit);
      s.store.set({ connected: false });
      assert.match(s.byId["sched-create-error"].textContent, /connection was lost/);
      s.store.set({ connected: true });
      fire(submit);
      assert.equal(s.sent.length, 3);
      assert.equal(s.byId["sched-create-title"].value, "Nightly");
      return s.sent.slice();
    } },
  { name: "a yes to the question sends the form again, so a second click does not; after a cancel it does",
    run: function (s) {
      fire(popoverButton(s, "edit"));
      var submit = s.byId["sched-create-submit"];
      ["sched-create-date", "sched-create-date-picker"].forEach(function (id) { s.byId[id].value = "2999-01-01"; });
      s.byId["sched-create-task"].value = "loop_a";
      fire(submit);
      s.config.handleScheduleFormAsked(s.sent[0]);
      s.config.handleScheduleFormResent(s.sent[0]);
      fire(submit);
      assert.equal(s.sent.length, 1, "not sent again after a yes");
      s.config.handleScheduleFormAsked(s.sent[0]);
      fire(submit);
      assert.equal(s.sent.length, 2, "sent again after a cancel");
      return s.sent.slice();
    } },
  { name: "a form closed and opened again takes neither the answer nor the question of the one before",
    run: function (s) {
      var form = s.byId["schedule-create-popover"];
      var submit = s.byId["sched-create-submit"];
      function open() {
        fire(eventFor(s, "s1"));
        fire(popoverButton(s, "edit"));
        ["sched-create-date", "sched-create-date-picker"].forEach(function (id) { s.byId[id].value = "2999-01-01"; });
        s.byId["sched-create-task"].value = "loop_a";
        fire(submit);
      }
      fire(popoverButton(s, "edit"));
      ["sched-create-date", "sched-create-date-picker"].forEach(function (id) { s.byId[id].value = "2999-01-01"; });
      s.byId["sched-create-task"].value = "loop_a";
      fire(submit);
      s.config.closeCreateModal();
      open();
      assert.notEqual(s.sent[0].formId, s.sent[1].formId, "each request has its own id");
      s.config.handleScheduleFormAsked(s.sent[0]);
      s.config.handleScheduleFormResult(answerTo(s.sent[0], { ok: true }));
      assert.equal(form.classList.contains("hidden"), false, "the open form stays");
      fire(submit);
      assert.equal(s.sent.length, 2, "and is not sent twice");
      s.config.handleScheduleFormResult(answerTo(s.sent[1], { ok: true }));
      assert.equal(form.classList.contains("hidden"), true, "its own answer closes it");
      return s.sent.slice();
    } },
  { name: "a form submitted twice at once is sent once",
    run: function (s) {
      fire(popoverButton(s, "edit"));
      ["sched-create-date", "sched-create-date-picker"].forEach(function (id) { s.byId[id].value = "2999-01-01"; });
      s.byId["sched-create-task"].value = "loop_a";
      held = [];
      fire(s.byId["sched-create-submit"]);
      fire(s.byId["sched-create-submit"]);
      var waiting = held;
      held = null;
      assert.equal(waiting.length, 2);
      waiting.forEach(function (fn) { fn(); });
      assert.equal(s.sent.length, 1);
      return s.sent.slice();
    } },
  { name: "Pause sends loop_registry_toggle",
    run: function (s) { fire(popoverButton(s, "toggle")); return [{ type: "loop_registry_toggle", id: "s1" }]; } },
  { name: "Re-run sends loop_registry_rerun",
    run: function (s) { fire(popoverButton(s, "rerun")); return [{ type: "loop_registry_rerun", id: "s1" }]; } },
  { name: "Move then a project sends schedule_move",
    run: function (s) {
      fire(popoverButton(s, "move"));
      assert.equal(s.sent.length, 0, "choosing Move alone sends nothing");
      var targets = s.popover.querySelectorAll('[data-action="move-to"]');
      assert.deepEqual(targets.map(function (b) { return b.dataset.slug; }), ["proj-b"], "the current project is not offered");
      fire(targets[0]);
      return [{ type: "schedule_move", recordId: "s1", fromSlug: "proj-a", toSlug: "proj-b" }];
    } },
  { name: "Delete confirmed sends loop_registry_remove",
    confirm: true,
    run: function (s) { fire(popoverButton(s, "delete")); return [{ type: "loop_registry_remove", id: "s1" }]; } },
  { name: "Delete declined sends nothing",
    confirm: false,
    run: function (s) { fire(popoverButton(s, "delete")); return []; } },
];

test("a schedule-source event opens the record popover with its five actions, in the month and week views", async function (t) {
  for (var v = 0; v < VIEWS.length; v++) {
    var s = await scheduler(t, VIEWS[v], [SCHEDULE]);
    fire(eventFor(s, "s1"));
    assert.equal(popoverOpen(s), true, VIEWS[v] + ": the popover is shown");
    assert.deepEqual(
      s.popover.querySelectorAll(".schedule-popover-btn").map(function (b) { return b.textContent; }),
      ["Edit", "Pause", "Re-run", "Move to…", "Delete"], VIEWS[v] + ": the actions");
    assert.equal(s.byId["schedule-create-popover"].classList.contains("hidden"), true, VIEWS[v] + ": the click no longer opens the edit modal directly");
    assert.deepEqual(s.sent, [], VIEWS[v] + ": opening it sends nothing");
  }
});

test("record popover actions, from a click on the rendered event", async function (t) {
  for (var a = 0; a < ACTIONS.length; a++) {
    var row = ACTIONS[a];
    for (var v = 0; v < VIEWS.length; v++) {
      var at = row.name + " (" + VIEWS[v] + ")";
      var s = await scheduler(t, VIEWS[v], [SCHEDULE]);
      global.confirm = function () { return row.confirm; };
      fire(eventFor(s, "s1"));
      var expected = row.run(s);
      assert.deepEqual(s.sent, expected, at);
    }
  }
});

test("a non-schedule event still opens the detail view, not the record popover", async function (t) {
  for (var v = 0; v < VIEWS.length; v++) {
    var s = await scheduler(t, VIEWS[v], [OTHER]);
    var detail = s.panel.querySelector(".scheduler-content-detail");
    assert.equal(detail.classList.contains("hidden"), true, VIEWS[v] + ": calendar first");
    fire(eventFor(s, "r1"));
    assert.equal(detail.classList.contains("hidden"), false, VIEWS[v] + ": the detail view is shown");
    assert.equal(popoverOpen(s), false, VIEWS[v] + ": no record popover");
  }
});

// Parsed apart, with a memory limit: a text read here is read by every page that
// opens the calendar.
var PAGE_CRONS = [
  { name: "a range far past its field", cron: "0-999999999999 * * * *", field: "minutes", count: 60 },
  { name: "the same with a step", cron: "0 0-999999999999/2 * * *", field: "hours", count: 12 },
  { name: "a step that starts below the field", cron: "0 9 0-31/5 * *", field: "daysOfMonth", count: 7 },
];

test("the page reads a range only up to the end of its field", function () {
  var script = "var m = await import(process.argv[1]); console.log(JSON.stringify(JSON.parse(process.argv[2]).map(m.parseCronSimple)));";
  var out = require("node:child_process").execFileSync(process.execPath,
    ["--max-old-space-size=128", "--input-type=module", "-e", script, dom.moduleUrl("scheduler-config.js"), JSON.stringify(PAGE_CRONS.map(function (row) { return row.cron; }))],
    { timeout: 20000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  JSON.parse(out).forEach(function (parsed, i) {
    assert.equal(parsed[PAGE_CRONS[i].field].length, PAGE_CRONS[i].count, PAGE_CRONS[i].name);
  });
});
