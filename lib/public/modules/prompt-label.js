// prompt-label.js - how a prompt says whose it is: its project, its session
// and, when a background agent raised it, that agent. The server builds the
// label (lib/prompt-label.js) and sends it on every prompt and its
// notification; the card and the banner both draw it from here so the two
// cannot disagree.
//
// Deliberately free of DOM globals and of imports beyond escape-html, so the
// banner and tests can load it without the rest of the frontend module graph.

import { escapeHtml } from './escape-html.js';

var FIELD_MAX = 80;
var UNKNOWN_AGENT = "background agent";

// The server's rules (lib/prompt-label.js), applied again here because a label
// recorded before it applied them is replayed as it was.
function oneLine(raw) {
  if (typeof raw !== "string") return "";
  var one = raw.replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/[\p{Bidi_Control}\u200B\u2060\uFEFF]/gu, "")
    .replace(/[|\u00A6\u01C0\u2223\u2502\u2503\u2758\u2759\u23D0\uFF5C\uFFE8]/g, "/")
    .replace(/["\u00AB\u00BB\u201C-\u201F\u2033\u2036\u275D\u275E\u301D-\u301F\uFF02]/g, "'")
    .trim();
  var chars = Array.from(one);
  return chars.length > FIELD_MAX ? chars.slice(0, FIELD_MAX - 3).join("") + "..." : one;
}

/**
 * A label with `agent` and no `agentKind` was recorded when the task text stood
 * for the agent: it is a background agent of unknown kind with that task.
 *
 * @param {?{project?: string, session?: string, agent?: string, agentKind?: string}} label
 * @returns {{name: string, value: string}[]} the parts that are present, in order.
 */
export function promptLabelParts(label) {
  if (!label || typeof label !== "object") return [];
  var parts = [];
  var project = oneLine(label.project);
  var session = oneLine(label.session);
  var task = oneLine(label.agent);
  var kind = oneLine(label.agentKind) || (task ? UNKNOWN_AGENT : "");
  if (project) parts.push({ name: "Project", value: project });
  if (session) parts.push({ name: "Session", value: session });
  if (kind) parts.push({ name: "Agent", value: kind });
  if (task && task !== UNKNOWN_AGENT) parts.push({ name: "Task", value: '"' + task + '"' });
  return parts;
}

/** The label as one line of plain text; "" when there is none. */
export function promptLabelText(label) {
  return promptLabelParts(label).map(function (p) { return p.name + ": " + p.value; }).join(" | ");
}

/** The label as an element for a card, or null when there is none. */
export function promptLabelElement(label) {
  var text = promptLabelText(label);
  if (!text) return null;
  var el = document.createElement("div");
  el.className = "prompt-label";
  el.textContent = text;
  return el;
}

/** The label as escaped HTML for a banner, or "" when there is none. */
export function promptLabelHtml(label) {
  var text = promptLabelText(label);
  return text ? '<div class="notif-banner-label">' + escapeHtml(text) + '</div>' : "";
}
