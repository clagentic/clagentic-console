"use strict";

// Who a prompt is from: the project, the session and, when a background agent
// raised it, that agent. Every surface that shows a prompt (card, banner, push
// notification) shows these, because a banner reaches every connected client
// whatever project it is viewing, and a tool request alone does not say whose
// it is.

var FIELD_MAX = 80;
var UNTITLED = "(untitled session)";
var UNKNOWN_AGENT = "background agent";

// Titles, agent kinds and task descriptions are authored outside the console,
// so each is reduced to one bounded line that cannot break out of its part: no
// control or direction-changing character, no bar that reads as the separator
// and no mark that reads as the end of the quoted task.
// The page applies the same rules (lib/public/modules/prompt-label.js).
function oneLine(raw) {
  if (typeof raw !== "string") return "";
  var one = raw.replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/[\p{Bidi_Control}\u200B\u2060\uFEFF]/gu, "")
    .replace(/[|\u00A6\u01C0\u2223\u2502\u2503\u2758\u2759\u23D0\uFF5C\uFFE8\u2016\u2551\u275A\u2506\u05C0]/g, "/")
    .replace(/["\u00AB\u00BB\u201C-\u201F\u2033\u2036\u275D\u275E\u301D-\u301F\uFF02\u02BA\u02DD\u05F4\u3003]/g, "'")
    .trim();
  var chars = Array.from(one);
  return chars.length > FIELD_MAX ? chars.slice(0, FIELD_MAX - 3).join("") + "..." : one;
}

/**
 * @param {{project: ?string, sessionTitle: ?string, asker: ?{kind: string, task: string}}} parts
 *   asker is the background agent that asks, absent for the session itself.
 * @returns {{project: string, session: string, agent: string, agentKind: (string|undefined)}}
 *   agent is that agent's task text and agentKind its kind, which every
 *   background agent's label carries.
 */
function promptLabel(parts) {
  var p = parts || {};
  var label = {
    project: oneLine(p.project),
    session: oneLine(p.sessionTitle) || UNTITLED,
    agent: oneLine(p.asker && p.asker.task),
  };
  if (p.asker) label.agentKind = oneLine(p.asker.kind) || UNKNOWN_AGENT;
  return label;
}

/**
 * The agent and, as a separate quoted part, its task.
 * @param {string} kind
 * @param {string} task
 * @returns {string} "" when neither is present.
 */
function formatAgent(kind, task) {
  if (!kind && !task) return "";
  return "Agent: " + (kind || UNKNOWN_AGENT) + (task ? ' | Task: "' + task + '"' : "");
}

/**
 * The label as one line for a push notification.
 * @param {?object} label - as promptLabel built it.
 * @returns {string} "" for no label.
 */
function formatPromptLabel(label) {
  if (!label) return "";
  var out = [];
  if (label.project) out.push("Project: " + label.project);
  if (label.session) out.push("Session: " + label.session);
  var agent = formatAgent(label.agentKind, label.agent);
  if (agent) out.push(agent);
  return out.join(" | ");
}

/**
 * A push body that says whose prompt it is on its first line.
 * @param {?object} label
 * @param {string} body
 */
function withPromptLabel(label, body) {
  var line = formatPromptLabel(label);
  if (!line) return body || "";
  return body ? line + "\n" + body : line;
}

module.exports = {
  UNKNOWN_AGENT: UNKNOWN_AGENT,
  oneLine: oneLine,
  promptLabel: promptLabel,
  formatAgent: formatAgent,
  formatPromptLabel: formatPromptLabel,
  withPromptLabel: withPromptLabel,
};
