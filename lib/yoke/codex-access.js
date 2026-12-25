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

module.exports = { compareAccess: compareAccess };
