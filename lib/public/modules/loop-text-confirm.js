// loop-text-confirm.js - asks a person to take on a loop's files.
//
// The server sends the files as they are, with the request it did not carry out.
// On a yes the same request goes back with the fingerprint of what was shown.
// The file texts are untrusted and are only ever set as text.

import { showOverlay } from './overlay.js';
import { getWs } from './ws-ref.js';

var handle = null;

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
  [["PROMPT.md", msg.prompt], ["JUDGE.md", msg.judge], ["LOOP.json", msg.loopJson]].forEach(function (file) {
    body.appendChild(el("div", "loop-text-name", file[0]));
    var missing = file[1] === null || file[1] === undefined;
    body.appendChild(el("pre", "paste-modal-body", missing ? "(no such file)" : file[1]));
  });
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
