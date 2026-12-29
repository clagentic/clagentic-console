"use strict";

require("./helpers/per-process-tmpdir");

// The page's side of the export: the menu entry, the question, a no, a refusal
// and the saved file. No browser: the real modules run over the hand-built DOM.

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");

var NAMED = "attachment; filename=\"a_.md\"; filename*=UTF-8''a%C3%A9.md";

var ROWS = [
  { name: "a no asks the server nothing", button: ".confirm-cancel", asked: false },
  { name: "a yes saves the answer under its name", answer: { ok: true, status: 200 }, saved: "a\u00e9.md" },
  { name: "a refusal is one sentence", answer: { ok: false, status: 404 }, says: "This session is not available." },
  { name: "a lost project, which redirects, reads the same", answer: { ok: false, status: 0, type: "opaqueredirect" }, says: "This session is not available." },
  { name: "a failure says so", answer: { ok: false, status: 500 }, says: "The conversation could not be saved." },
  { name: "a broken answer says so", broken: true, says: "The conversation could not be saved." },
];

test("Export conversation in the session menu", async function (t) {
  await dom.setupToolsEnv(t);
  (await import(dom.moduleUrl("store.js"))).store.set({ basePath: "/p/demo/", permissions: null });
  var sidebar = await import(dom.moduleUrl("sidebar-sessions.js"));
  var body = global.document.body;
  // The menu is placed beside its button, which this DOM does not measure.
  dom.FakeElement.prototype.getBoundingClientRect = function () { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; };
  function click(el) { (el._listeners.click || []).slice().forEach(function (fn) { fn({ stopPropagation: function () {}, preventDefault: function () {} }); }); }

  var asked = [];
  var saved = [];
  var row;
  var realFetch = global.fetch;
  var create = URL.createObjectURL;
  var revoke = URL.revokeObjectURL;
  t.after(function () { global.fetch = realFetch; URL.createObjectURL = create; URL.revokeObjectURL = revoke; });
  global.fetch = function (url, options) {
    asked.push({ url: url, redirect: options.redirect });
    if (row.broken) return Promise.reject(new TypeError("network"));
    return Promise.resolve(Object.assign({ blob: function () { return "data"; }, headers: { get: function () { return NAMED; } } }, row.answer));
  };
  URL.createObjectURL = function () { return "blob:x"; };
  URL.revokeObjectURL = function () {};
  var createElement = global.document.createElement;
  global.document.createElement = function (tag) {
    var el = createElement(tag);
    if (tag === "a") { el.click = function () { saved.push(el.download); }; el.remove = function () {}; }
    return el;
  };
  var error = console.error;
  t.after(function () { console.error = error; });
  console.error = function () {};

  for (var i = 0; i < ROWS.length; i++) {
    row = ROWS[i];
    asked.length = 0;
    saved.length = 0;
    // Notices of earlier rows that are still on screen are not this row's.
    var before = body.querySelectorAll(".overlay-text");
    sidebar.showSessionCtxMenu(new dom.FakeElement("button"), 7, "Title", "conversation-1", {});
    var item = body.querySelectorAll(".session-ctx-export")[0];
    assert.ok(item, "the menu has the entry");
    click(item);
    assert.match(body.querySelectorAll(".confirm-text")[0].textContent, /including anything secret in it\.\n\nLeft out: .*thinking, plans put up for approval, /, row.name);
    assert.deepEqual(asked, [], row.name + ": nothing is asked before the answer");
    click(body.querySelectorAll(row.button || ".confirm-ok")[0]);
    await new Promise(function (resolve) { setImmediate(resolve); });
    assert.deepEqual(asked, row.asked === false ? [] :
      [{ url: "/p/demo/api/session-export?session=7&conversation=conversation-1", redirect: "manual" }], row.name);
    assert.deepEqual(saved, row.saved ? [row.saved] : [], row.name);
    var said = body.querySelectorAll(".overlay-text").filter(function (el) { return before.indexOf(el) === -1; })
      .map(function (el) { return el.textContent; });
    assert.deepEqual(said, row.says ? [row.says] : [], row.name);
    // Let the menu, the question and the notice leave.
    t.mock.timers.tick(10000);
  }
});
