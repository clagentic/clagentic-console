"use strict";

// The page's side of taking a loop on: the question and the new-loop form. No browser: the real modules run over the hand-built DOM.

var test = require("node:test");
var assert = require("node:assert/strict");

var dom = require("./fake-dom-prompt-cards");

var QUESTION = {
  type: "loop_text_confirm",
  request: { type: "loop_registry_rerun", id: "loop_a" },
  reason: "These files are not the ones you last took on.",
  fingerprint: "abc",
  prompt: "<img src=x onerror=alert(1)>",
  judge: null,
  loopJson: "{}",
};

var ROWS = [
  { name: "a yes sends the same request with the fingerprint of what was shown", button: ".confirm-ok",
    sent: [{ type: "loop_registry_rerun", id: "loop_a", seenText: "abc" }] },
  { name: "a cancel sends nothing", button: ".confirm-cancel", sent: [] },
  { name: "a yes without a connection keeps the question open and says so", button: ".confirm-ok", closed: true,
    sent: [], says: "The connection is not open." },
];

test("the question about a loop's files", async function (t) {
  await dom.setupToolsEnv(t);
  var sent = [];
  var socket = { readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } };
  (await import(dom.moduleUrl("ws-ref.js"))).setWs(socket);
  var mod = await import(dom.moduleUrl("loop-text-confirm.js"));
  ROWS.forEach(function (row) {
    sent.length = 0;
    socket.readyState = row.closed ? 3 : 1;
    var resent = [];
    mod.showLoopTextConfirm(QUESTION, function (request) { resent.push(request); });
    var modal = global.document.body.querySelectorAll(".loop-text-files")[0];
    assert.deepEqual(modal.querySelectorAll("pre").map(function (p) { return p.textContent; }),
      [QUESTION.prompt, "(no such file)", "{}"], row.name);
    var button = global.document.body.querySelectorAll(row.button)[0];
    (button._listeners.click || []).forEach(function (fn) { fn({ stopPropagation: function () {} }); });
    assert.deepEqual(sent, row.sent, row.name);
    assert.deepEqual(resent, row.sent.length ? [QUESTION.request] : [], row.name + ": told once sent");
    assert.equal(global.document.body.querySelectorAll(".loop-text-files").length, row.says ? 1 : 0, row.name + ": open only when it says why");
    if (row.says) assert.equal(global.document.body.querySelectorAll(".loop-text-error")[0].textContent, row.says, row.name);
  });
});

function make(tag, id, className) {
  var el = new dom.FakeElement(tag);
  if (id) el.id = id;
  if (className) el.className = className;
  global.document.body.appendChild(el);
  return el;
}

function click(el) {
  (el._listeners.click || []).slice().forEach(function (fn) { fn.call(el, { stopPropagation: function () {} }); });
}

// Elements by id, made on first use; the fake document has no index of them.
function byId() {
  var found = {};
  global.document.getElementById = function (id) {
    if (!found[id]) found[id] = make("div", id);
    return found[id];
  };
  return global.document.getElementById;
}

var WIZARD_ROWS = [
  { name: "a refusal keeps the form open, with its text and the reason", result: { ok: false, text: "A loop is already running in this project: rec." }, open: true, says: "A loop is already running in this project: rec." },
  { name: "a lost connection keeps the form open and it can be sent again", lost: true, open: true, says: "The connection was lost before the console answered. Check your loops, then send it again." },
  { name: "a taken loop closes the form", result: { ok: true }, open: false, says: "" },
];

test("the new-loop form waits for its answer", async function (t) {
  await dom.setupToolsEnv(t);
  global.location = { pathname: "/p/test/", hash: "" };
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  global.fetch = function () { return Promise.resolve({ json: function () { return { results: [] }; } }); };
  global.document.querySelectorAll = function () { return []; };
  var element = byId();
  var sent = [];
  (await import(dom.moduleUrl("ws-ref.js"))).setWs({ readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } });
  var store = (await import(dom.moduleUrl("store.js"))).store;
  var mod = await import(dom.moduleUrl("app-loop-wizard.js"));
  mod.initLoopWizard();
  for (var i = 0; i < WIZARD_ROWS.length; i++) {
    var row = WIZARD_ROWS[i];
    store.set({ connected: true });
    mod.openRalphWizard("ralph");
    for (var turn = 0; turn < 5; turn++) await Promise.resolve();
    element("ralph-task").value = "typed task";
    sent.length = 0;
    var next = element("ralph-wizard-next");
    click(next); click(next); click(next); click(next);
    assert.equal(sent.length, 1, row.name + ": sent once while the answer is to come");
    if (row.lost) store.set({ connected: false });
    else mod.handleWizardResult(row.result);
    assert.equal(global.document.body.contains(element("ralph-wizard")) && !element("ralph-wizard").classList.contains("hidden"), row.open, row.name);
    assert.equal(element("ralph-task").value, "typed task", row.name);
    assert.equal(element("ralph-wizard-error").textContent, row.says, row.name);
    if (row.lost) {
      store.set({ connected: true });
      click(next);
      assert.equal(sent.length, 2, row.name + ": sent again");
    }
    mod.closeRalphWizard();
  }
});
