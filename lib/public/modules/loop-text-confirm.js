// loop-text-confirm.js - asks a person to take on a loop's files.
//
// The server sends the files as they are, with the request it did not carry out.
// On a yes the same request goes back with the fingerprint of what was shown.
// The file texts are untrusted and are only ever set as text.

import { showOverlay } from './overlay.js';
import { getWs } from './ws-ref.js';

var handle = null;

// Characters that show as nothing, or as a space that is not one: controls but
// for tab and line break, format and other default-ignorable characters, line
// and paragraph separators, and every space but the plain one.
var UNSEEN = /\r(?!\n)|(?![\t\n\r ])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/gu;
// A run of more blank lines than this is folded into one line.
var BLANK_LINES_SHOWN = 3;

// The text as the question shows it, and how much of each kind it holds. Only
// the display: what is taken on is the file as it is.
function visible(text) {
  var found = { marked: 0, folded: 0 };
  var lines = [];
  var blank = [];
  function flush() {
    if (blank.length > BLANK_LINES_SHOWN) {
      found.folded += blank.length;
      lines.push("(" + blank.length + " blank lines)");
    } else {
      lines.push.apply(lines, blank);
    }
    blank = [];
  }
  text.replace(UNSEEN, function (c) {
    found.marked++;
    var hex = c.codePointAt(0).toString(16).toUpperCase();
    return "<U+" + ("000" + hex).slice(-Math.max(4, hex.length)) + ">";
  }).split("\n").forEach(function (line) {
    if (/^[\t\r ]*$/.test(line)) {
      blank.push(line);
      return;
    }
    flush();
    lines.push(line);
  });
  flush();
  found.text = lines.join("\n");
  return found;
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

// `onSent` is told the request that went again, once it has.
export function showLoopTextConfirm(msg, onSent) {
  if (handle) handle.close();
  var content = [el("div", "confirm-text loop-text-reason", msg.reason)];
  var body = el("div", "loop-text-files");
  var marked = 0;
  var folded = 0;
  [["PROMPT.md", msg.prompt], ["JUDGE.md", msg.judge], ["LOOP.json", msg.loopJson]].forEach(function (file) {
    body.appendChild(el("div", "loop-text-name", file[0]));
    var text = (msg.unreadable || []).indexOf(file[0]) !== -1 ? "(cannot be read)" : "(no such file)";
    if ((msg.links || []).indexOf(file[0]) !== -1) text = "(a link: put a copy of the file in its place)";
    if (file[1] !== null && file[1] !== undefined) {
      var shownText = visible(file[1]);
      marked += shownText.marked;
      folded += shownText.folded;
      text = shownText.text;
    }
    body.appendChild(el("pre", "paste-modal-body", text));
  });
  if (marked || folded) {
    content.push(el("div", "confirm-text loop-text-found", "Characters without a visible form, shown as markers: " + marked +
      ". Blank lines folded away: " + folded + "."));
  }
  content.push(body);

  var failed = el("div", "loop-form-error loop-text-error hidden");
  content.push(failed);

  var cancel = el("button", "confirm-btn confirm-cancel", "Cancel");
  var ok = el("button", "confirm-btn confirm-ok", "Take these files on");
  var actions = el("div", "confirm-actions");
  actions.appendChild(cancel);
  actions.appendChild(ok);
  content.push(actions);

  var shown = null;
  cancel.addEventListener("click", function () { shown.close(); });
  ok.addEventListener("click", function () {
    var ws = getWs();
    if (!ws || ws.readyState !== 1) {
      failed.textContent = "The connection is not open.";
      failed.classList.remove("hidden");
      return;
    }
    shown.close();
    ws.send(JSON.stringify(Object.assign({}, msg.request, { seenText: msg.fingerprint })));
    if (onSent) onSent(msg.request);
  });
  shown = showOverlay({
    kind: "modal",
    id: "loop-text-modal",
    dialogClass: "loop-text-dialog",
    content: content,
    closeLabel: "Cancel",
    onRemove: function () { if (handle === shown) handle = null; },
  });
  handle = shown;
}
