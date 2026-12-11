// subagent-view.js - the session's subagents and a read-only transcript of
// each. The server reads them from the session's transcript files and sends
// what was asked for (lib/project-session-tasks.js): this draws the list, draws
// one subagent's messages, and asks for the next page. Nothing here changes the
// session; there is no input in the transcript view.

import { store } from './store.js';
import { sendWs } from './ws-ref.js';
import { showOverlay } from './overlay.js';

var MODAL_ID = "subagent-view-modal";
var openHandle = null;
// What the open view is showing, so an answer for anything else is ignored.
var view = { mode: "list", agentId: null, loaded: 0 };

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function body() {
  var modal = document.getElementById(MODAL_ID);
  return modal ? modal.querySelector(".subagent-view-body") : null;
}

function title() {
  var modal = document.getElementById(MODAL_ID);
  return modal ? modal.querySelector(".subagent-view-title") : null;
}

function close() {
  if (openHandle) openHandle.close();
}

function setBody(nodes) {
  var b = body();
  if (!b) return null;
  b.textContent = "";
  nodes.forEach(function (n) { b.appendChild(n); });
  return b;
}

function ensureOpen(heading) {
  if (!document.getElementById(MODAL_ID)) {
    var head = el("div", "subagent-view-title", heading);
    var bodyEl = el("div", "subagent-view-body", "Loading...");
    var done = el("button", "confirm-btn confirm-cancel", "Close");
    done.addEventListener("click", close);
    var handle = showOverlay({
      kind: "modal",
      id: MODAL_ID,
      dialogClass: "subagent-view-dialog",
      content: [head, bodyEl, done],
      onRemove: function () { if (openHandle === handle) openHandle = null; },
    });
    openHandle = handle;
  } else {
    title().textContent = heading;
    setBody([el("div", "subagent-view-note", "Loading...")]);
  }
}

/** Open the list of the session's subagents. */
export function openSubagentList() {
  view = { mode: "list", agentId: null, loaded: 0 };
  ensureOpen("Subagents");
  sendWs({ type: "list_subagents" });
}

/** Open one subagent's transcript, linked from the Task and Agent tool cards. */
export function openSubagentTranscript(agentId) {
  if (typeof agentId !== "string" || !agentId) return;
  view = { mode: "transcript", agentId: agentId, loaded: 0 };
  ensureOpen("Subagent " + agentId);
  sendWs({ type: "get_subagent_messages", agentId: agentId });
}

/**
 * Draw the subagent list into container; exported for tests.
 * @param {Element} container
 * @param {{id: string, running: boolean, label: ?string}[]} subagents
 * @param {function(string)} onOpen
 */
export function renderSubagentList(container, subagents, onOpen) {
  container.textContent = "";
  if (!subagents.length) {
    container.appendChild(el("div", "subagent-view-note", "This session has not spawned any subagents."));
    return;
  }
  subagents.forEach(function (s) {
    var row = el("div", "subagent-view-row" + (s.running ? " subagent-view-running" : ""));
    row.dataset.agentId = s.id;
    row.appendChild(el("span", "subagent-view-id", s.id));
    row.appendChild(el("span", "subagent-view-label", s.label || ""));
    row.appendChild(el("span", "subagent-view-state", s.running ? "running" : "finished"));
    var open = el("button", "subagent-view-open", "Read");
    open.type = "button";
    open.addEventListener("click", function () { onOpen(s.id); });
    row.appendChild(open);
    container.appendChild(row);
  });
}

function blockNode(block) {
  if (block.kind === "tool_use") {
    var call = el("div", "subagent-view-block subagent-view-tool");
    call.appendChild(el("span", "subagent-view-tool-name", block.name));
    call.appendChild(el("span", "subagent-view-tool-input", block.summary));
    return call;
  }
  if (block.kind === "tool_result") {
    return el("pre", "subagent-view-block subagent-view-result" + (block.isError ? " subagent-view-error" : ""), block.text);
  }
  return el("div", "subagent-view-block subagent-view-text", block.text);
}

/**
 * Draw transcript messages into container, after what it already holds;
 * exported for tests.
 * @param {Element} container
 * @param {{uuid: ?string, role: string, parentAgentId: ?string, blocks: object[]}[]} messages
 */
export function renderTranscriptMessages(container, messages) {
  messages.forEach(function (m) {
    var item = el("div", "subagent-view-message subagent-view-" + (m.role === "assistant" ? "assistant" : "user"));
    if (m.parentAgentId) item.appendChild(el("div", "subagent-view-nested", "from nested agent " + m.parentAgentId));
    m.blocks.forEach(function (b) { item.appendChild(blockNode(b)); });
    container.appendChild(item);
  });
}

function showError(text) {
  var back = el("button", "subagent-view-open", "Back to subagents");
  back.type = "button";
  back.addEventListener("click", openSubagentList);
  setBody([el("div", "subagent-view-note subagent-view-error", text), back]);
}

/** The server's subagent_list message. */
export function handleSubagentList(msg) {
  if (view.mode !== "list" || !document.getElementById(MODAL_ID)) return;
  if (msg.sessionId !== null && msg.sessionId !== store.get("activeSessionId")) return;
  if (typeof msg.error === "string" && msg.error) {
    setBody([el("div", "subagent-view-note subagent-view-error", "Could not read subagents: " + msg.error)]);
    return;
  }
  var holder = el("div", "subagent-view-list");
  renderSubagentList(holder, Array.isArray(msg.subagents) ? msg.subagents : [], openSubagentTranscript);
  setBody([holder]);
}

/** The server's subagent_transcript message. */
export function handleSubagentTranscript(msg) {
  if (view.mode !== "transcript" || msg.agentId !== view.agentId || !document.getElementById(MODAL_ID)) return;
  if (msg.sessionId !== null && msg.sessionId !== store.get("activeSessionId")) return;
  if (typeof msg.error === "string" && msg.error) {
    showError("Could not read this subagent: " + msg.error);
    return;
  }
  var messages = Array.isArray(msg.messages) ? msg.messages : [];
  var b = body();
  if (!b) return;
  var thread = b.querySelector(".subagent-view-thread");
  if (!thread || msg.offset === 0) {
    thread = el("div", "subagent-view-thread");
    var back = el("button", "subagent-view-open", "Back to subagents");
    back.type = "button";
    back.addEventListener("click", openSubagentList);
    setBody([back, thread]);
    view.loaded = 0;
  }
  var more = b.querySelector(".subagent-view-more");
  if (more) more.remove();
  if (!messages.length && view.loaded === 0) {
    thread.appendChild(el("div", "subagent-view-note", "This subagent has no messages yet."));
  }
  renderTranscriptMessages(thread, messages);
  view.loaded += messages.length;
  if (msg.hasMore) {
    var next = el("button", "subagent-view-more", "Load more");
    next.type = "button";
    next.addEventListener("click", function () {
      next.disabled = true;
      sendWs({ type: "get_subagent_messages", agentId: view.agentId, offset: view.loaded });
    });
    b.appendChild(next);
  }
}
