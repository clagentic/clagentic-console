// instructions-panel.js — Project Settings > Instructions: the files the
// project's agent loads, viewed and edited with a diff before save.
//
// The server lists the files (and refuses what the caller may not reach); this
// module only shows what it is sent. A file is asked for by the id the server
// listed. A save carries the hash of the text that was read, so a file that
// changed on disk since is refused instead of overwritten.

import { registerHandlers } from './message-registry.js';
import { activeVendorId } from './vendor-registry.js';
import { diffLines, hasChanges, collapseContext } from './instructions-diff.js';

export var APPLY_NOTE = "Changes apply on the next turn or the next session.";

var SCOPE_LABELS = { project: "Project", user: "User", memory: "Auto-memory", "import": "Imported" };
var CONTEXT_LINES = 3;
var NOT_CONNECTED = "Not connected";
var TRUNCATED_NOTE = "The list is cut off: more files are imported than are shown.";

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Builds the panel inside `root`.
 *   deps.send(msg)  sends a message to the server; false when it could not
 *   deps.vendor()   the agent id whose files are shown
 */
export function createInstructionsPanel(root, deps) {
  var state = {
    files: [], truncated: false, selected: null, base: null, original: "", exists: false, writable: false,
    loading: false, reviewing: false, reviewedText: null, saving: null,
  };

  root.textContent = "";
  var note = el("p", "settings-hint instr-note", APPLY_NOTE);
  var list = el("div", "instr-list");
  var pathEl = el("div", "instr-path");
  var statusEl = el("div", "settings-hint instr-status");
  var editor = el("textarea", "ps-textarea ps-textarea-mono instr-editor");
  editor.rows = 18;
  editor.spellcheck = false;
  var actions = el("div", "ps-textarea-actions");
  var reviewBtn = el("button", "settings-btn-sm instr-review", "Review changes");
  var reloadBtn = el("button", "settings-btn-sm instr-reload", "Reload");
  var resultEl = el("span", "ps-save-status instr-result");
  var diffBox = el("div", "instr-diff hidden");
  var diffBody = el("div", "instr-diff-body");
  var diffActions = el("div", "ps-textarea-actions");
  var saveBtn = el("button", "settings-btn-sm instr-save", "Save");
  var backBtn = el("button", "settings-btn-sm instr-keep-editing", "Keep editing");
  actions.appendChild(reviewBtn);
  actions.appendChild(reloadBtn);
  actions.appendChild(resultEl);
  diffActions.appendChild(saveBtn);
  diffActions.appendChild(backBtn);
  diffBox.appendChild(diffBody);
  diffBox.appendChild(diffActions);
  [note, list, pathEl, statusEl, editor, actions, diffBox].forEach(function (n) { root.appendChild(n); });

  function setStatus(text, isError) {
    statusEl.textContent = text || "";
    statusEl.classList.toggle("ps-save-status-error", !!isError);
  }

  function setResult(text, isError) {
    resultEl.textContent = text || "";
    resultEl.classList.toggle("ps-save-status-error", !!isError);
  }

  function selectedEntry() {
    return state.files.filter(function (f) { return f.id === state.selected; })[0] || null;
  }

  function syncControls() {
    var usable = !!state.selected && !state.loading && !state.reviewing;
    editor.disabled = !usable;
    editor.readOnly = !state.writable;
    reviewBtn.disabled = !usable || !state.writable;
    reloadBtn.disabled = !state.selected || state.loading || !!state.saving;
    saveBtn.disabled = !!state.saving;
    backBtn.disabled = !!state.saving;
    diffBox.classList.toggle("hidden", !state.reviewing);
  }

  function renderList() {
    list.textContent = "";
    state.files.forEach(function (f) {
      var tag = SCOPE_LABELS[f.scope] || f.scope;
      if (!f.accessible || !f.id) {
        var blocked = el("div", "instr-file instr-file-blocked", f.label + " (" + tag + ") - not accessible");
        blocked.title = f.reason || "";
        list.appendChild(blocked);
        return;
      }
      var row = el("button", "instr-file" + (f.id === state.selected ? " active" : ""), f.label + " (" + tag + ")" + (f.exists ? "" : " - not created yet"));
      row.dataset.id = f.id;
      row.title = f.path;
      row.addEventListener("click", function () { select(f.id); });
      list.appendChild(row);
    });
    if (state.truncated) list.appendChild(el("div", "settings-hint instr-truncated", TRUNCATED_NOTE));
  }

  function open() {
    state.loading = true;
    setStatus("Loading...");
    syncControls();
    if (!deps.send({ type: "instructions_list", vendor: deps.vendor() })) {
      state.loading = false;
      setStatus(NOT_CONNECTED, true);
      syncControls();
    }
  }

  function select(id) {
    if (state.saving) return;
    state.selected = id;
    state.reviewing = false;
    state.reviewedText = null;
    state.loading = true;
    setResult("");
    setStatus("Loading...");
    renderList();
    syncControls();
    var entry = selectedEntry();
    pathEl.textContent = entry ? entry.path : "";
    sendOrFail({ type: "instructions_read", vendor: deps.vendor(), id: id }, function () {
      state.loading = false;
      clearFile();
      setStatus(NOT_CONNECTED, true);
      syncControls();
    });
  }

  // A send that could not go out must not leave the panel waiting for an answer.
  function sendOrFail(msg, onFail) {
    if (deps.send(msg)) return true;
    onFail();
    return false;
  }

  function clearFile() {
    state.original = "";
    state.base = null;
    state.writable = false;
    editor.value = "";
  }

  function reload() {
    if (state.selected) select(state.selected);
  }

  function onList(msg) {
    state.loading = false;
    if (!msg.ok) {
      state.files = [];
      renderList();
      setStatus(msg.error || "The instruction files could not be listed", true);
      syncControls();
      return;
    }
    state.files = msg.files || [];
    state.truncated = !!msg.truncated;
    var keep = state.files.filter(function (f) { return f.id && f.id === state.selected; })[0];
    var first = keep || state.files.filter(function (f) { return f.accessible && f.id; })[0];
    if (first) {
      select(first.id);
    } else {
      state.selected = null;
      renderList();
      setStatus("No instruction files are available for this agent");
      syncControls();
    }
  }

  function onRead(msg) {
    if (msg.id !== state.selected) return;
    state.loading = false;
    if (!msg.ok) {
      clearFile();
      setStatus(msg.error || "The file could not be read", true);
      syncControls();
      return;
    }
    state.original = msg.content || "";
    state.base = msg.hash || null;
    state.exists = !!msg.exists;
    state.writable = !!msg.writable;
    editor.value = state.original;
    setStatus(state.exists ? "" : "This file does not exist yet. Saving creates it.");
    syncControls();
  }

  function review() {
    var ops = diffLines(state.original, editor.value);
    if (!hasChanges(ops)) {
      setResult("No changes to save");
      return;
    }
    state.reviewing = true;
    state.reviewedText = editor.value;
    diffBody.textContent = "";
    collapseContext(ops, CONTEXT_LINES).forEach(function (o) {
      var text = o.op === "skip" ? o.count + " unchanged lines" : o.text;
      var prefix = o.op === "add" ? "+ " : o.op === "del" ? "- " : o.op === "same" ? "  " : "";
      diffBody.appendChild(el("div", "instr-diff-line instr-diff-" + o.op, prefix + text));
    });
    setResult("");
    syncControls();
  }

  function keepEditing() {
    if (state.saving) return;
    state.reviewing = false;
    state.reviewedText = null;
    syncControls();
  }

  // What was reviewed is what is saved, whatever the editor holds now.
  function save() {
    if (state.saving || !state.reviewing || state.reviewedText === null) return;
    var request = { type: "instructions_write", vendor: deps.vendor(), id: state.selected, content: state.reviewedText, base: state.base };
    setResult("Saving...");
    state.saving = request;
    syncControls();
    sendOrFail(request, function () {
      state.saving = null;
      setResult(NOT_CONNECTED, true);
      syncControls();
    });
  }

  function onWrite(msg) {
    var sent = state.saving;
    if (sent && sent.id === msg.id) {
      state.saving = null;
      syncControls();
    }
    if (msg.id !== state.selected) return;
    if (msg.ok) {
      if (!sent || sent.id !== msg.id) return;
      // The text the server accepted is the text that was sent, not review state.
      state.original = sent.content;
      state.base = msg.hash;
      state.exists = true;
      var entry = selectedEntry();
      if (entry) entry.exists = true;
      state.reviewing = false;
      state.reviewedText = null;
      renderList();
      setStatus("");
      setResult((msg.created ? "Created. " : "Saved. ") + APPLY_NOTE);
      syncControls();
      return;
    }
    setResult(msg.error || "The file could not be saved", true);
    if (msg.conflict) setStatus("Reload to load the current version. Your edits stay in the editor until you do.", true);
  }

  reviewBtn.addEventListener("click", review);
  reloadBtn.addEventListener("click", reload);
  saveBtn.addEventListener("click", save);
  backBtn.addEventListener("click", keepEditing);
  syncControls();

  return {
    open: open, select: select, onList: onList, onRead: onRead, onWrite: onWrite,
    state: state, editor: editor, list: list, diffBody: diffBody, buttons: { review: reviewBtn, reload: reloadBtn, save: saveBtn, back: backBtn },
    status: statusEl, result: resultEl,
  };
}

// --- Project Settings wiring ---
var panel = null;

export function initInstructionsPanel(appCtx) {
  var root = document.getElementById("ps-instructions-root");
  if (!root) return;
  panel = createInstructionsPanel(root, {
    send: function (msg) {
      if (!appCtx.ws || appCtx.ws.readyState !== 1) return false;
      appCtx.ws.send(JSON.stringify(msg));
      return true;
    },
    vendor: activeVendorId,
  });
}

export function openInstructionsPanel() {
  if (panel) panel.open();
}

registerHandlers({
  instructions_list_result: function (msg) { if (panel) panel.onList(msg); },
  instructions_read_result: function (msg) { if (panel) panel.onRead(msg); },
  instructions_write_result: function (msg) { if (panel) panel.onWrite(msg); },
});
