// Sub-agent (Task tool) log: the live log, progress line, Stop button and
// final status rendered inside a Task tool item. tools.js owns the tool map
// and configures this module through initSubagents(); nothing is imported
// from tools.js.

import { openSubagentTranscript } from './subagent-view.js';

var ctx = null;
var getTool = function () { return null; };
var maybeScrollToBottom = function () {};

export function initSubagents(opts) {
  ctx = opts.ctx;
  getTool = opts.getTool;
  maybeScrollToBottom = opts.scrollToBottom;
}

// --- Backgrounded subagent (Task tool) liveness tracking ---
// lr-255e originally added this (keyed by parentToolId, the same id used for
// the stop-button dedup guard below) so callers could avoid clearing the
// "thinking dots" indicator out from under a still-running subagent. lr-66c118
// removed the last such caller (hasActiveSubagents() had no consumers left
// once setActivity collapsed to a single optimistic raise site) but the
// tracking dict itself is still load-bearing for the Stop button UI
// (initSubagentStop/updateSubagentTaskStatus/markSubagentDone below).
var activeSubagentToolIds = {};

export function resetSubagentState() {
  activeSubagentToolIds = {};
}

// --- Sub-agent (Task tool) log ---

export function updateSubagentActivity(parentToolId, text) {
  var tool = getTool(parentToolId);
  if (!tool || !tool.el) return;

  // Update subtitle text with current activity
  var subtitleText = tool.el.querySelector(".tool-subtitle-text");
  if (subtitleText) subtitleText.textContent = text;

  // Update or create the subagent log
  var log = tool.el.querySelector(".subagent-log");
  if (!log) {
    log = document.createElement("div");
    log.className = "subagent-log";
    tool.el.appendChild(log);
  }

  maybeScrollToBottom();
}

export function addSubagentToolEntry(parentToolId, toolName, toolId, text) {
  var tool = getTool(parentToolId);
  if (!tool || !tool.el) return;

  // Update subtitle
  var subtitleText = tool.el.querySelector(".tool-subtitle-text");
  if (subtitleText) subtitleText.textContent = text;

  // Create log if needed
  var log = tool.el.querySelector(".subagent-log");
  if (!log) {
    log = document.createElement("div");
    log.className = "subagent-log";
    tool.el.appendChild(log);
  }

  // Add entry
  var entry = document.createElement("div");
  entry.className = "subagent-log-entry";
  entry.innerHTML =
    '<span class="subagent-log-bullet"></span>' +
    '<span class="subagent-log-tool"></span>' +
    '<span class="subagent-log-text"></span>';
  entry.querySelector(".subagent-log-tool").textContent = toolName;
  entry.querySelector(".subagent-log-text").textContent = text;
  log.appendChild(entry);

  // Auto-scroll to latest entry
  log.scrollTop = log.scrollHeight;

  maybeScrollToBottom();
}

function fmtTokens(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return String(n);
}

function fmtDuration(ms) {
  var secs = Math.floor(ms / 1000);
  if (secs >= 60) return Math.floor(secs / 60) + "m " + (secs % 60) + "s";
  return secs + "s";
}

export function updateSubagentProgress(parentToolId, usage, lastToolName, summary) {
  var tool = getTool(parentToolId);
  if (!tool || !tool.el) return;
  var progressEl = tool.el.querySelector(".subagent-progress");
  if (!progressEl) {
    progressEl = document.createElement("div");
    progressEl.className = "subagent-progress";
    var log = tool.el.querySelector(".subagent-log");
    if (log) tool.el.insertBefore(progressEl, log);
    else tool.el.appendChild(progressEl);
  }
  var parts = [];
  if (usage) {
    if (usage.total_tokens) parts.push(fmtTokens(usage.total_tokens) + " tokens");
    if (usage.tool_uses) parts.push(usage.tool_uses + " tools");
    if (usage.duration_ms) parts.push(fmtDuration(usage.duration_ms));
  }
  if (lastToolName) parts.push(lastToolName);
  progressEl.textContent = parts.join(" · ");

  // AI-generated progress summary (agentProgressSummaries)
  if (summary) {
    var summaryEl = tool.el.querySelector(".subagent-summary");
    if (!summaryEl) {
      summaryEl = document.createElement("div");
      summaryEl.className = "subagent-summary";
      progressEl.parentNode.insertBefore(summaryEl, progressEl.nextSibling);
    }
    summaryEl.textContent = summary;
  }
}

export function initSubagentStop(parentToolId, taskId) {
  activeSubagentToolIds[parentToolId] = true;
  var tool = getTool(parentToolId);
  if (!tool || !tool.el) return;
  var header = tool.el.querySelector(".tool-header");
  if (!header || header.querySelector(".subagent-stop-btn")) return;
  // The task id is the subagent's id: the card links to its read-only transcript.
  var transcriptBtn = document.createElement("button");
  transcriptBtn.className = "subagent-transcript-btn";
  transcriptBtn.textContent = "Transcript";
  transcriptBtn.addEventListener("click", function(e) {
    e.stopPropagation();
    openSubagentTranscript(taskId);
  });
  header.appendChild(transcriptBtn);
  var btn = document.createElement("button");
  btn.className = "subagent-stop-btn";
  btn.textContent = "Stop";
  btn.addEventListener("click", function(e) {
    e.stopPropagation();
    if (ctx.ws) ctx.ws.send(JSON.stringify({ type: "stop_task", taskId: taskId, parentToolId: parentToolId }));
    btn.disabled = true;
    btn.textContent = "Stopping...";
  });
  header.appendChild(btn);
}

export function updateSubagentTaskStatus(parentToolId, patch) {
  if (patch.status === "failed" || patch.status === "killed") {
    delete activeSubagentToolIds[parentToolId];
  }
  var tool = getTool(parentToolId);
  if (!tool || !tool.el) return;
  if (patch.description) {
    var summaryEl = tool.el.querySelector(".subagent-summary");
    if (!summaryEl) {
      var progressEl = tool.el.querySelector(".subagent-progress");
      if (progressEl) {
        summaryEl = document.createElement("div");
        summaryEl.className = "subagent-summary";
        progressEl.parentNode.insertBefore(summaryEl, progressEl.nextSibling);
      }
    }
    if (summaryEl) summaryEl.textContent = patch.description;
  }
  if (patch.status === "failed" || patch.status === "killed") {
    var subtitleText = tool.el.querySelector(".tool-subtitle-text");
    if (subtitleText) subtitleText.textContent = patch.status === "failed" ? "Agent failed" : "Agent killed";
    var stopBtn = tool.el.querySelector(".subagent-stop-btn");
    if (stopBtn) stopBtn.remove();
  }
}

export function markSubagentDone(parentToolId, status, summary, usage) {
  delete activeSubagentToolIds[parentToolId];
  // lr-66c118: the lr-255e hasActiveSubagents()-gated setActivity clear
  // call is removed — setActivity collapses to ONE optimistic raise
  // (input.js). activeSubagentToolIds tracking itself is unchanged and
  // still governs the real per-tool subagent UI below.

  var tool = getTool(parentToolId);
  if (!tool || !tool.el) return;

  var label = "Agent finished";
  if (status === "failed") label = "Agent failed";
  else if (status === "stopped") label = "Agent stopped";

  var subtitleText = tool.el.querySelector(".tool-subtitle-text");
  if (subtitleText) subtitleText.textContent = label;

  // Remove stop button
  var stopBtn = tool.el.querySelector(".subagent-stop-btn");
  if (stopBtn) stopBtn.remove();

  // Final usage update
  if (usage) updateSubagentProgress(parentToolId, usage, null);
}
