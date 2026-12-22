"use strict";

// The question before a loop's files are taken on: the files are shown as text,
// and only a yes sends the request again, with what was shown. No browser: the
// real module runs over the hand-built DOM.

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
];

test("the question about a loop's files", async function (t) {
  await dom.setupToolsEnv(t);
  var sent = [];
  (await import(dom.moduleUrl("ws-ref.js"))).setWs({ readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } });
  var mod = await import(dom.moduleUrl("loop-text-confirm.js"));
  ROWS.forEach(function (row) {
    sent.length = 0;
    mod.showLoopTextConfirm(QUESTION);
    var modal = global.document.body.querySelectorAll(".loop-text-files")[0];
    assert.deepEqual(modal.querySelectorAll("pre").map(function (p) { return p.textContent; }),
      [QUESTION.prompt, "(no such file)", "{}"], row.name);
    var button = global.document.body.querySelectorAll(row.button)[0];
    (button._listeners.click || []).forEach(function (fn) { fn({ stopPropagation: function () {} }); });
    assert.deepEqual(sent, row.sent, row.name);
    assert.equal(global.document.body.querySelectorAll(".loop-text-files").length, 0, row.name + ": closed");
  });
});
