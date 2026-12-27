"use strict";

// The new-loop form's "who writes the instructions?" step, over the page's own markup and the real module, so that the
// values the buttons carry and the values the module asks for cannot part.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var dom = require("./fake-dom-prompt-cards");
var parseHtml = require("./helpers/html-dom").parseHtml;

var HTML = fs.readFileSync(path.join(__dirname, "..", "lib", "public", "index.html"), "utf8");
var WIZARD = HTML.slice(HTML.indexOf('<div id="ralph-wizard"'), HTML.indexOf('<div id="ralph-preview-modal"'));
var REFUSED = "Fill in every field marked * before Launch.";

var ROWS = [
  { name: "the step opens with Console marked for both files", picks: [], marked: ["Console", "Console"] },
  { name: "Me, then Console again, asks for the task and sends it", picks: ["prompt me", "prompt console"],
    type: { "ralph-task": "a task" }, shown: ["task"], sends: { mode: "draft", task: "a task", promptText: null, judgeText: null } },
  { name: "a click on Console alone asks for the task and sends it", picks: ["prompt console", "judge console"],
    type: { "ralph-task": "a task" }, shown: ["task"], sends: { mode: "draft", task: "a task", promptText: null, judgeText: null } },
  { name: "Me for both files asks for both and sends them", picks: ["prompt me", "judge me"],
    type: { "ralph-prompt-input": "a prompt", "ralph-judge-input": "a judge" }, shown: ["prompt", "judge"],
    sends: { mode: "own", task: "", promptText: "a prompt", judgeText: "a judge" } },
  { name: "an empty task is said to be missing", picks: ["prompt console"], type: {}, shown: ["task"], marks: "ralph-task" },
  { name: "an empty prompt is said to be missing", picks: ["prompt me"], type: {}, shown: ["prompt"], marks: "ralph-prompt-input" },
  { name: "an empty judge is said to be missing", picks: ["judge me"], type: { "ralph-task": "a task" }, shown: ["task", "judge"], marks: "ralph-judge-input" },
];

test("who writes the instructions of a new loop", async function (t) {
  await dom.setupToolsEnv(t);
  var body = global.document.body;
  parseHtml(WIZARD).forEach(function (el) { body.appendChild(el); });
  Object.defineProperty(dom.FakeElement.prototype, "parentElement", { configurable: true, get: function () { return this._parent; } });
  var everything = function () { var out = []; (function walk(n) { n._children.forEach(function (c) { out.push(c); walk(c); }); })(body); return out; };
  // The parsed markup names its ids by attribute; the module and the overlay read the property.
  everything().forEach(function (el) { if (el.getAttribute("id")) el.id = el.getAttribute("id"); });
  global.document.getElementById = function (id) { return everything().filter(function (el) { return el.id === id; })[0] || null; };
  global.document.querySelector = function (sel) { return body.querySelector(sel); };
  global.document.querySelectorAll = function (sel) { return body.querySelectorAll(sel); };
  global.location = { pathname: "/p/test/", hash: "" };
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  global.fetch = function () { return Promise.resolve({ json: function () { return { results: [] }; } }); };
  var $ = global.document.getElementById;
  var click = function (el) { (el._listeners.click || []).slice().forEach(function (fn) { fn.call(el, { stopPropagation: function () {} }); }); };
  var sent = [];
  (await import(dom.moduleUrl("ws-ref.js"))).setWs({ readyState: 1, send: function (b) { sent.push(JSON.parse(b)); } });
  var mod = await import(dom.moduleUrl("app-loop-wizard.js"));
  mod.initLoopWizard();

  var open = async function () {
    mod.openRalphWizard("ralph");
    for (var turn = 0; turn < 5; turn++) await Promise.resolve();
  };
  var line = function () { return $("ralph-wizard-error").classList.contains("hidden") ? "" : $("ralph-wizard-error").textContent; };

  var check = async function (row) {
    await open();
    assert.equal(line(), "", "opens with no line");
    var next = $("ralph-wizard-next");
    click(next);
    if (row.marked) {
      assert.deepEqual(body.querySelectorAll(".ralph-authorship-toggle .active").map(function (b) { return b.textContent; }), row.marked);
    }
    for (var pick of row.picks) {
      var [file, who] = pick.split(" ");
      var buttons = body.querySelectorAll('.ralph-authorship-toggle[data-file="' + file + '"] .config-segment-btn');
      click(buttons.filter(function (b) { return b.textContent.toLowerCase() === who; })[0]);
    }
    if (!row.type) return;
    click(next);
    assert.deepEqual(["task", "prompt", "judge"].filter(function (s) { return !$("ralph-input-" + s + "-section").classList.contains("hidden"); }), row.shown);
    Object.keys(row.type).forEach(function (id) { $(id).value = row.type[id]; });
    sent.length = 0;
    click(next);
    if (row.marks) {
      assert.equal(sent.length, 0);
      assert.equal($(row.marks).style.borderColor, "var(--error)");
      assert.equal(line(), REFUSED);
      // Filled in and launched, the line goes.
      $(row.marks).value = "now filled in";
      click(next);
      assert.equal(sent.length, 1);
    } else {
      assert.equal(sent.length, 1);
      var got = {};
      Object.keys(row.sends).forEach(function (k) { got[k] = sent[0].data[k]; });
      assert.deepEqual(got, row.sends);
    }
    assert.equal(line(), "");
    mod.handleWizardResult({ formId: sent[0].formId, ok: true });
  };
  for (var row of ROWS) {
    await t.test(row.name, async function () {
      try { await check(row); } finally { mod.closeRalphWizard(); }
    });
  }

  await t.test("a form left with the line showing opens again without it", async function () {
    await open();
    click($("ralph-wizard-next"));
    click($("ralph-wizard-next"));
    click($("ralph-wizard-next"));
    assert.equal(line(), REFUSED, "refused before closing");
    mod.closeRalphWizard();
    await open();
    assert.equal(line(), "", "opened again");
  });
});
