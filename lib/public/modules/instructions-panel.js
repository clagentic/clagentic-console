// instructions-panel.js — Project Settings > Instructions: the files the
// project's agent loads, viewed and edited with a diff before save.
//
// The server lists the files (and refuses what the caller may not reach); this
// module only shows what it is sent. A file is asked for by the id the server
// listed. A save carries the hash of the text that was read, so a file that
// changed on disk since is refused instead of overwritten.
//
// State model: at most one request (list, read or save) is in flight. It carries
// a request id the server echoes; any reply with another id is ignored. While it
// is in flight every control is disabled. A lost connection drops it.

import { registerHandlers } from './message-registry.js';
import { activeVendorId } from './vendor-registry.js';
import { diffLines, hasChanges, collapseContext } from './instructions-diff.js';

export var APPLY_NOTE = "Changes apply on the next turn or the next session.";

var SCOPE_LABELS = { project: "Project", user: "User", memory: "Auto-memory", "import": "Imported" };
var CONTEXT_LINES = 3;
var NOT_CONNECTED = "Not connected";
var CONNECTION_LOST = "Connection lost. Try again.";
var SAVE_CONNECTION_LOST = "Connection lost. The save may not have completed: Save again, or Reload to check.";
var TRUNCATED_NOTE = "The list is cut off: more files are imported than are shown.";
var DISCARD_PROMPT = "Discard your unsaved changes?";

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Builds the panel inside `root`.
 *   deps.send(msg)     sends a message to the server; false when it could not
 *   deps.vendor()      the agent id whose files are shown
 *   deps.confirm(text) asks before unsaved edits are discarded; true to go on
 *   deps.notify(text)  tells a failed save of a project the panel has left
 */
export function createInstructionsPanel(root, deps) {
  var state = {
    files: [], truncated: false, selected: null, loadedId: null, base: null, original: "", exists: false, writable: false,
    reviewing: false, reviewedText: null, pending: null,
    // Whose files these are, and the saves of other projects not answered yet.
    project: null, projectName: "", leftSaves: {},
  };
  var requestSeq = 0;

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

  // Edits in the editor that were never saved.
  function hasDraft() {
    return !!state.loadedId && state.writable && editor.value !== state.original;
  }

  function syncControls() {
    var busy = !!state.pending;
    var usable = !!state.selected && !busy && !state.reviewing;
    editor.disabled = !usable;
    editor.readOnly = !state.writable;
    reviewBtn.disabled = !usable || !state.writable;
    reloadBtn.disabled = !state.selected || busy;
    saveBtn.disabled = busy;
    backBtn.disabled = busy;
    diffBox.classList.toggle("hidden", !state.reviewing);
    // children is an HTMLCollection: no forEach.
    Array.prototype.forEach.call(list.children, function (row) {
      if (row.tagName === "BUTTON") row.disabled = busy;
    });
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
    syncControls();
  }

  // Sends one request and marks it in flight; false when one already is or the
  // message could not go out.
  function request(kind, body, extra) {
    if (state.pending) return false;
    var rid = "ir" + (++requestSeq);
    state.pending = Object.assign({ rid: rid, kind: kind }, extra);
    if (!deps.send(Object.assign({ rid: rid, vendor: deps.vendor() }, body))) {
      state.pending = null;
      return false;
    }
    return true;
  }

  // The in-flight request a reply answers, now no longer in flight; null for a
  // reply to anything else.
  function accept(kind, msg) {
    var p = state.pending;
    if (!p || p.kind !== kind || msg.rid !== p.rid) return null;
    state.pending = null;
    return p;
  }

  function open() {
    if (state.pending) return;
    setStatus("Loading...");
    if (!request("list", { type: "instructions_list" })) setStatus(NOT_CONNECTED, true);
    syncControls();
  }

  // Choosing a file, or the same one again (Reload), replaces the editor; unsaved
  // edits are only dropped once the user agrees.
  function select(id) {
    if (state.pending) return;
    if (hasDraft() && !deps.confirm(DISCARD_PROMPT)) {
      // A reply that led here already freed the request: the controls follow.
      renderList();
      return;
    }
    state.selected = id;
    state.reviewing = false;
    state.reviewedText = null;
    clearFile();
    setResult("");
    setStatus("Loading...");
    var entry = selectedEntry();
    pathEl.textContent = entry ? entry.path : "";
    if (!request("read", { type: "instructions_read", id: id }, { id: id })) setStatus(NOT_CONNECTED, true);
    renderList();
  }

  function clearFile() {
    state.loadedId = null;
    state.original = "";
    state.base = null;
    state.writable = false;
    editor.value = "";
  }

  // The panel holds one project's files. Another project starts empty, once
  // unsaved edits are given up; false when they are kept.
  function showProject(slug, name) {
    if (slug !== state.project) {
      if (hasDraft() && !deps.confirm(DISCARD_PROMPT)) return false;
      var p = state.pending;
      if (p && p.kind === "save") state.leftSaves[p.rid] = state.projectName;
      state.project = slug;
      state.pending = null;
      state.files = [];
      state.truncated = false;
      state.selected = null;
      state.reviewing = false;
      state.reviewedText = null;
      clearFile();
      pathEl.textContent = "";
      diffBody.textContent = "";
      setStatus("");
      setResult("");
      renderList();
    }
    state.projectName = name;
    return true;
  }

  function reload() {
    if (state.selected) select(state.selected);
  }

  function onList(msg) {
    if (!accept("list", msg)) return;
    if (!msg.ok) {
      state.files = [];
      renderList();
      setStatus(msg.error || "The instruction files could not be listed", true);
      return;
    }
    state.files = msg.files || [];
    state.truncated = !!msg.truncated;
    var keep = state.files.filter(function (f) { return f.id && f.id === state.selected; })[0];
    var first = state.files.filter(function (f) { return f.accessible && f.id; })[0];
    if (keep && keep.id === state.loadedId) {
      // The open file and any edits in it stay as they are.
      setStatus("");
      renderList();
    } else if (keep || first) {
      select((keep || first).id);
    } else {
      state.selected = null;
      renderList();
      setStatus("No instruction files are available for this agent");
    }
  }

  function onRead(msg) {
    var p = accept("read", msg);
    if (!p) return;
    if (!msg.ok) {
      clearFile();
      setStatus(msg.error || "The file could not be read", true);
      syncControls();
      return;
    }
    state.loadedId = p.id;
    state.original = msg.content || "";
    state.base = msg.hash || null;
    state.exists = !!msg.exists;
    state.writable = !!msg.writable;
    editor.value = state.original;
    setStatus(state.exists ? "" : "This file does not exist yet. Saving creates it.");
    syncControls();
  }

  function review() {
    if (state.pending) return;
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
    if (state.pending) return;
    state.reviewing = false;
    state.reviewedText = null;
    syncControls();
  }

  // What was reviewed is what is saved, whatever the editor holds now.
  function save() {
    if (!state.reviewing || state.reviewedText === null) return;
    setResult("Saving...");
    var sent = request("save", { type: "instructions_write", id: state.selected, content: state.reviewedText, base: state.base },
      { id: state.selected, content: state.reviewedText });
    if (!sent) setResult(NOT_CONNECTED, true);
    syncControls();
  }

  function onWrite(msg) {
    var p = accept("save", msg);
    if (!p) {
      var left = state.leftSaves[msg.rid];
      delete state.leftSaves[msg.rid];
      if (left !== undefined && !msg.ok) deps.notify("Instructions of " + left + " not saved: " + (msg.error || "The file could not be saved"));
      return;
    }
    if (msg.ok) {
      // The text the server accepted is the text that was sent, not review state.
      state.original = p.content;
      state.base = msg.hash;
      state.exists = true;
      var entry = selectedEntry();
      if (entry) entry.exists = true;
      state.reviewing = false;
      state.reviewedText = null;
      renderList();
      setStatus("");
      setResult((msg.created ? "Created. " : "Saved. ") + APPLY_NOTE);
      return;
    }
    setResult(msg.error || "The file could not be saved", true);
    if (msg.conflict) setStatus("Reload to load the current version. Your edits stay in the editor until you do.", true);
    syncControls();
  }

  // The socket dropped: no answer to the request in flight will come.
  function connectionLost() {
    var p = state.pending;
    var unanswered = Object.values(state.leftSaves);
    state.leftSaves = {};
    if (p && p.kind === "save") unanswered.push(state.projectName);
    if (deps.notify) unanswered.forEach(function (name) { deps.notify("Connection lost. Instructions of " + name + " may not have been saved."); });
    if (!p) return;
    state.pending = null;
    if (p.kind === "save") setResult(SAVE_CONNECTION_LOST, true);
    else setStatus(CONNECTION_LOST, true);
    syncControls();
  }

  reviewBtn.addEventListener("click", review);
  reloadBtn.addEventListener("click", reload);
  saveBtn.addEventListener("click", save);
  backBtn.addEventListener("click", keepEditing);
  syncControls();

  return {
    open: open, select: select, onList: onList, onRead: onRead, onWrite: onWrite, connectionLost: connectionLost,
    showProject: showProject,
    state: state, editor: editor, list: list, diffBody: diffBody, buttons: { review: reviewBtn, reload: reloadBtn, save: saveBtn, back: backBtn },
    status: statusEl, result: resultEl,
  };
}

// --- Project Settings wiring ---
var panel = null;

// `send` is the panel's one way to the project it names.
export function initInstructionsPanel(send, notify) {
  var root = document.getElementById("ps-instructions-root");
  if (!root) return;
  panel = createInstructionsPanel(root, {
    send: send,
    vendor: activeVendorId,
    confirm: function (text) { return window.confirm(text); },
    notify: notify,
  });
}

export function showInstructionsOf(slug, name) {
  return !panel || panel.showProject(slug, name);
}

export function openInstructionsPanel() {
  if (panel) panel.open();
}

// Called when the socket closes or reopens, so a request that can no longer be
// answered does not leave the panel disabled.
export function instructionsConnectionLost() {
  if (panel) panel.connectionLost();
}

// A refused request is the failed answer of the request with its id.
var ANSWERS_OF = { instructions_list: "onList", instructions_read: "onRead", instructions_write: "onWrite" };

registerHandlers({
  error: function (msg) {
    var refused = msg.refused;
    if (panel && refused && Object.prototype.hasOwnProperty.call(ANSWERS_OF, refused.type)) {
      panel[ANSWERS_OF[refused.type]]({ rid: refused.rid, ok: false, error: msg.text });
    }
  },
  instructions_list_result: function (msg) { if (panel) panel.onList(msg); },
  instructions_read_result: function (msg) { if (panel) panel.onRead(msg); },
  instructions_write_result: function (msg) { if (panel) panel.onWrite(msg); },
});
