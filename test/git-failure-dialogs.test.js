// The two dialogs that ask git before they act: the check for uncommitted
// changes before a loop, and the branch list of a new worktree. One table, the
// real modules over the hand-built DOM; a row says what the route answered.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");

var dom = require("./fake-dom-prompt-cards");

var sent = [];

async function page(t, answer) {
  await dom.setupToolsEnv(t);
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  var originalFetch = global.fetch;
  global.fetch = function () {
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ json: function () { return Promise.resolve(answer); } });
  };
  t.after(function () { global.fetch = originalFetch; });
  var store = (await import(dom.moduleUrl("store.js"))).store;
  store.set({ basePath: "/p/x/", connected: true });
  sent = [];
  (await import(dom.moduleUrl("ws-ref.js"))).setWs({ readyState: 1, send: function (m) { sent.push(JSON.parse(m).type); } });
}

async function settle() { for (var i = 0; i < 20; i++) await null; }
function text(sel) { var el = global.document.body.querySelector(sel); return el ? el.textContent : null; }

async function startLoop(t, answer) {
  await page(t, answer);
  (await import(dom.moduleUrl("app-loop-ui.js"))).startLoopFromUi();
  await settle();
}

var ROWS = [
  { id: "a check that failed says it could not tell and asks before starting", run: async function (t) {
    await startLoop(t, { error: "fatal: broken" });
    assert.equal(text(".confirm-text"), "Could not check for uncommitted changes.\n\nfatal: broken\n\nStart anyway?");
    assert.deepEqual(sent, [], "nothing is started before the answer");
  } },
  { id: "a check whose request failed asks too", run: async function (t) {
    await startLoop(t, new Error("offline"));
    assert.match(text(".confirm-text"), /Could not check for uncommitted changes\.\n\noffline/);
    assert.deepEqual(sent, []);
  } },
  { id: "a clean answer starts without asking", run: async function (t) {
    await startLoop(t, { dirty: false, files: [] });
    assert.equal(text(".confirm-text"), null);
    assert.deepEqual(sent, ["loop_start"]);
  } },
  { id: "a branch list that failed says why", run: async function (t) {
    await page(t, { error: "fatal: broken" });
    (await import(dom.moduleUrl("sidebar-worktree-modal.js"))).showWorktreeModal("x", "X");
    await settle();
    assert.equal(text(".wt-modal-error"), "Branches could not be listed: fatal: broken");
  } },
];

ROWS.forEach(function (row) {
  test(row.id, row.run);
});
