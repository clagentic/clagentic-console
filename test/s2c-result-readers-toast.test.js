"use strict";

// The server answers a few client controls with a result or an error that had
// no reader, so the control looked dead: the image-retention select, a new
// terminal, and the loop Re-run button. Each row drives the real registered
// handler (through app-messages.js's registry) and reads the toast it raises.
// No browser: the real modules run over the hand-built DOM.

var test = require("node:test");
var assert = require("node:assert/strict");

var dom = require("./fake-dom-prompt-cards");

function toastTexts() {
  var stack = global.document.body.querySelector(".overlay-stack");
  if (!stack) return [];
  return stack.querySelectorAll(".overlay-text").map(function (el) { return el.textContent; });
}

var ROWS = [
  { name: "image retention saved", msg: { type: "set_image_retention_result", ok: true, days: 7 }, toast: "Image retention saved" },
  { name: "image retention refused", msg: { type: "set_image_retention_result", ok: false }, toast: "Could not save image retention" },
  { name: "terminal refused, server text shown", msg: { type: "term_error", error: "Terminal access is not permitted" }, toast: "Terminal access is not permitted" },
  { name: "terminal refused, no text", msg: { type: "term_error" }, toast: "Terminal error" },
  { name: "loop re-run accepted", msg: { type: "loop_rerun_started", recordId: "r1" }, toast: "Re-run started" },
];

test("a result the server sends to a live control reaches the user as a toast", async function (t) {
  await dom.setupToolsEnv(t);
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  var find = function (node, id) {
    return node.id === id ? node : node._children.reduce(function (hit, c) { return hit || find(c, id); }, null);
  };
  global.document.getElementById = function (id) { return find(global.document.body, id); };
  var messages = await import(dom.moduleUrl("app-messages.js"));
  await import(dom.moduleUrl("server-settings.js"));

  ROWS.forEach(function (row) {
    var before = toastTexts().length;
    messages.processMessage(row.msg);
    var after = toastTexts();
    assert.equal(after.length, before + 1, row.name + ": one toast raised");
    assert.equal(after[after.length - 1], row.toast, row.name);
  });
});
