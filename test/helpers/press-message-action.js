// One press on a message action, on a list wired by the page's rewind module.

"use strict";

var { JSDOM } = require("jsdom");

// `buttonMarkup` is the action's <button>. Answers what was sent, the notes the
// conversation got, and how often the press reached the list's other handlers.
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
  list.querySelector("button").click();
  return seen;
}

module.exports = { pressMessageAction: pressMessageAction };
