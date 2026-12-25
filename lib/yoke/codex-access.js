"use strict";

// What a thread/start or thread/resume answer says against the sandbox and
// approval policy asked for. Both lists run from the tightest value to the loosest.
var APPROVALS = require("./codex-protocol").APPROVAL_POLICIES;
var SANDBOXES = ["readOnly", "workspaceWrite", "dangerFullAccess"];
var VALUES = ["read-only", "workspace-write", "danger-full-access"];
var NAMES = { readOnly: "Read Only", workspaceWrite: "Workspace", dangerFullAccess: "Full Access", never: "Auto", "on-request": "Ask" };

/**
 * @returns {{looser: string[], told: boolean}} the values Codex holds that are
 *   looser than wanted (an unknown sandbox counts), and whether it told both.
 */
function compareAccess(answer, wanted) {
  var sandbox = answer && answer.sandbox && answer.sandbox.type;
  var approval = APPROVALS.indexOf(answer && answer.approvalPolicy);
  var held = SANDBOXES.indexOf(sandbox);
  var looser = [];
  if (sandbox && (held === -1 || held > VALUES.indexOf(wanted.sandboxMode))) looser.push("the sandbox " + (NAMES[sandbox] || sandbox));
  if (approval > APPROVALS.indexOf(wanted.approvalPolicy)) looser.push("the approval policy " + NAMES[answer.approvalPolicy]);
  return { looser: looser, told: !!sandbox && approval !== -1 };
}

// The tighter of two values of "sandbox" or "approval". A value whose place in
// the order is not known counts as the looser one.
function tighter(key, own, other) {
  var order = key === "sandbox" ? VALUES : APPROVALS;
  var mine = order.indexOf(own);
  return mine !== -1 && mine <= order.indexOf(other) ? own : other;
}

var SEARCHES = ["disabled", "cached", "live"];

// The web_search to send for a chosen value, given Codex's own setting (null
// when it has none): "disabled" always, another only when it is not looser.
function webSearchToSend(chosen, own) {
  if (chosen === "disabled") return chosen;
  var held = own == null ? SEARCHES.length : SEARCHES.indexOf(own);
  return held >= SEARCHES.indexOf(chosen) ? chosen : null;
}

module.exports = { compareAccess: compareAccess, tighter: tighter, webSearchToSend: webSearchToSend };
