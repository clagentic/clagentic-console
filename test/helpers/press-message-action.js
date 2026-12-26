// One press on a message action, on a list wired by the page's rewind module.

"use strict";

var { JSDOM } = require("jsdom");

// `buttonMarkup` is the action's <button>. Answers what was sent, what the
// reader was told (in the conversation or by a notice), and how often the press
// reached the list's other handlers.
function pressMessageAction(rewind, buttonMarkup) {
  var doc = new JSDOM('<div id="list"><div class="msg-user" data-uuid="u1">' + buttonMarkup + "</div></div>").window.document;
  var list = doc.getElementById("list");
  var seen = { sent: [], notes: [], reached: 0 };
  rewind.initRewind({
    $: function () { return doc.createElement("button"); },
    ws: { send: function (text) { seen.sent.push(JSON.parse(text)); } },
    connected: true,
    messagesEl: list,
    addSystemMessage: function (text) { seen.notes.push(text); },
  });
  list.addEventListener("click", function () { seen.reached++; });
  // A notice is drawn into whatever the global document is at the press.
  var had = { document: globalThis.document, window: globalThis.window };
  globalThis.document = doc;
  globalThis.window = doc.defaultView;
  try {
    list.querySelector("button").click();
  } finally {
    globalThis.document = had.document;
    globalThis.window = had.window;
  }
  doc.querySelectorAll(".overlay-text").forEach(function (el) { seen.notes.push(el.textContent); });
  return seen;
}

module.exports = { pressMessageAction: pressMessageAction };
