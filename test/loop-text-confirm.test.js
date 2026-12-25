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

// What the question shows of files that do not look like what they are. A yes
// still carries the fingerprint the server sent.
var BLANK = "\n\n\n\n\n\n";
var SHOWN_ROWS = [
  { name: "characters without a visible form are markers", prompt: "a\u200Bb\u202Ec\u00A0d\u3164e\u0007f\rg",
    shows: "a<U+200B>b<U+202E>c<U+00A0>d<U+3164>e<U+0007>f<U+000D>g", found: [6, 0] },
  { name: "tabs, spaces and line breaks of either kind are shown as they are", prompt: "a\tb c\r\nd\n\n\ne", shows: "a\tb c\r\nd\n\n\ne", found: null },
  { name: "a long run of blank lines is one line that says how many", prompt: "a" + BLANK + "b", shows: "a\n(5 blank lines)\nb", found: [0, 5] },
  { name: "a character outside the basic plane", prompt: "a\u{E0041}b", shows: "a<U+E0041>b", found: [1, 0] },
  { name: "a file that cannot be read is called that", prompt: null, unreadable: ["PROMPT.md"], shows: "(cannot be read)", found: null },
  { name: "a link is called that", prompt: null, links: ["PROMPT.md"], shows: "(a link: put a copy of the file in its place)", found: null },
];

test("the question shows what has no visible form", async function (t) {
  await dom.setupToolsEnv(t);
  var sent = [];
  (await import(dom.moduleUrl("ws-ref.js"))).setWs({ readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } });
  var mod = await import(dom.moduleUrl("loop-text-confirm.js"));
  SHOWN_ROWS.forEach(function (row) {
    sent.length = 0;
    mod.showLoopTextConfirm(Object.assign({}, QUESTION, { prompt: row.prompt, unreadable: row.unreadable, links: row.links }));
    assert.equal(global.document.body.querySelectorAll("pre")[0].textContent, row.shows, row.name);
    var line = global.document.body.querySelectorAll(".loop-text-found")[0];
    assert.equal(line ? line.textContent : null, row.found && "Characters without a visible form, shown as markers: " + row.found[0] +
      ". Blank lines folded away: " + row.found[1] + ".", row.name);
    click(global.document.body.querySelectorAll(".confirm-ok")[0]);
    assert.equal(sent[0].seenText, QUESTION.fingerprint, row.name);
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
  { name: "the answer to an earlier form leaves the open one, which is not sent twice", stale: true, result: { ok: true }, open: true, says: "" },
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
    else mod.handleWizardResult(Object.assign({ formId: row.stale ? sent[0].formId - 1 : sent[0].formId }, row.result));
    if (row.stale) {
      click(next);
      assert.equal(sent.length, 1, row.name);
    }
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

// The page's discard and start: which draft they name, whose choice and settings
// a start carries, and what the bar keeps. The bar is drawn with markup the fake
// document does not parse, so its buttons are stand-ins handed out by name.
test("the page's loop bars and preview", async function (t) {
  await dom.setupToolsEnv(t);
  global.location = { pathname: "/p/test/", hash: "" };
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  global.fetch = function () { return Promise.resolve({ json: function () { return { dirty: false }; } }); };
  var element = byId();
  var tabs = ["prompt", "model"].map(function (name) {
    var tab = make("button", null, "ralph-tab");
    tab.setAttribute("data-tab", name);
    return tab;
  });
  global.document.querySelectorAll = function (sel) { return /ralph-tab/.test(sel) ? tabs : []; };
  var sent = [];
  (await import(dom.moduleUrl("ws-ref.js"))).setWs({ readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } });
  var store = (await import(dom.moduleUrl("store.js"))).store;
  var mod = await import(dom.moduleUrl("app-loop-ui.js"));
  mod.initLoopUi();
  var bar = element("ralph-sticky");
  var buttons = {};
  bar.querySelector = function (sel) { return buttons[sel] || (buttons[sel] = make("button")); };

  function shows(id) { store.set({ wizardData: { loopId: id }, ralphCraftingSource: "ralph", ralphFilesReady: { bothReady: true }, ralphPreviewContent: { prompt: "p", judge: "j" } }); }
  function openPreview(id) { shows(id); mod.openRalphPreviewModal(); }
  function chooseToAsk() {
    click(tabs[1]);
    element("rp-approve-tools").checked = false;
    element("rp-approve-tools").onchange();
  }
  // The stand-ins are handed out anew for the draw, as new markup would be.
  function drawBar(draw, id) {
    shows(id);
    store.set({ ralphPhase: draw });
    buttons = {};
    if (draw === "crafting") mod.showRalphCraftingBar(true);
    else mod.showRalphApprovalBar(true);
  }
  function yes() { click(global.document.body.querySelectorAll(".confirm-delete")[0]); }
  async function settled() { for (var turn = 0; turn < 10; turn++) await Promise.resolve(); }
  function carried() { return sent.map(function (m) { return [m.type, m.loopId, m.approveToolsAutomatically]; }); }

  var ROWS = [
    { name: "a discard from the preview names the draft it was opened for", does: function () {
      openPreview("loop_a"); shows("loop_b"); click(element("ralph-preview-delete")); yes();
    }, sends: [["ralph_wizard_cancel", "loop_a", undefined]] },
    { name: "a start from the preview names the draft it was opened for", does: function () {
      openPreview("loop_c"); shows("loop_d"); click(element("ralph-preview-run"));
    }, sends: [["loop_start", "loop_c", true]] },
    { name: "the choice stays when the same draft's preview is opened again", does: function () {
      openPreview("loop_e"); chooseToAsk(); openPreview("loop_e"); click(element("ralph-preview-run"));
    }, sends: [["loop_start", "loop_e", false]] },
    { name: "another draft's preview starts with its own choice", does: function () {
      openPreview("loop_f"); chooseToAsk(); openPreview("loop_g"); click(element("ralph-preview-run"));
    }, sends: [["loop_start", "loop_g", true]] },
    { name: "a start from the bar of another draft carries no choice", does: async function () {
      openPreview("loop_h"); chooseToAsk(); drawBar("approval", "loop_i"); click(buttons[".ralph-sticky-start"]);
    }, sends: [["loop_start", "loop_i", undefined]] },
    { name: "a discard from the bar names the draft seen when it was pressed", does: function () {
      drawBar("approval", "loop_j"); click(buttons[".ralph-sticky-dismiss"]); shows("loop_k"); yes();
    }, sends: [["ralph_wizard_cancel", "loop_j", undefined]] },
    { name: "a cancel from the crafting bar names the draft on screen", does: function () {
      drawBar("crafting", "loop_l"); click(buttons[".ralph-sticky-cancel"]);
    }, sends: [["ralph_cancel_crafting", "loop_l", undefined]] },
  ];
  // Drawn once, so that no row's first look at a loop draws the bars anew.
  shows("loop_first");
  for (var row of ROWS) {
    await t.test(row.name, async function () {
      sent.length = 0;
      bar.className = "";
      await row.does();
      await settled();
      assert.deepEqual(carried(), row.sends);
      assert.equal(bar.classList.contains("hidden"), false, "the bar is left to the server");
    });
  }

  await t.test("a hidden bar keeps no mark of a ready loop", function () {
    drawBar("approval", "loop_m");
    bar.classList.add("ralph-ready");
    store.set({ ralphPhase: "idle" });
    mod.updateRalphBars();
    assert.equal(bar.classList.contains("hidden"), true);
    assert.equal(bar.classList.contains("ralph-ready"), false);
  });

  var wizard = await import(dom.moduleUrl("app-loop-wizard.js"));
  wizard.initLoopWizard();
  await t.test("the wizard leaves the id of the draft on screen", async function () {
    shows("loop_n");
    wizard.openRalphWizard("ralph");
    await settled();
    assert.equal(store.get("wizardData").loopId, "loop_n", "when it opens");
    element("ralph-task").value = "typed task";
    store.set({ connected: true });
    var next = element("ralph-wizard-next");
    for (var i = 0; i < 4; i++) click(next);
    assert.equal(store.get("wizardData").loopId, "loop_n", "when its data are collected");
    wizard.closeRalphWizard();
  });
});
