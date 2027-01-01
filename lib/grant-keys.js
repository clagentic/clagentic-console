"use strict";

// What an "Allow for Session" answer grants, and how a later tool call is
// matched against it. One function builds the key for a call; the same key is
// what is stored when the operator grants it and what a later call is looked
// up by.
//
// Key shapes (stored as keys of session.allowedTools, persisted in the session
// meta record, always with the value true):
//   <Tool>        the whole tool: every later call of it in the session skips
//                 the prompt. This holds for file tools and Bash alike.
//   Skill:<name>  one skill (the Skill tool is one name over many skills).
//   <Tool>:<action>  one action of a built-in tool that is one name over
//                 reading and changing (ACTION_TOOLS).
//   browser:<Tool>  a tool of a server the person's browser reports. A bare
//                 MCP key never counts for it, so a yes does not pass between
//                 two servers of one name.
//
// Bash=<command> keys were written by builds that scoped a Bash grant to one
// command line. No call produces one now, so they are dropped on load rather
// than left as grants nothing can match.

var SCOPED_BASH_KEY = /^Bash=/;
var BROWSER_KEY = "browser:";

// Claude's built-in artifact tools: each takes an `action`, and a yes to one
// that reads must not be a yes to one that publishes, writes or deletes. The
// value is the action of a call that names none ("": the tool does not say, so
// such a call can read or write and no grant answers it).
var ACTION_TOOLS = new Map([["Artifact", "publish"], ["ArtifactComments", ""], ["ArtifactData", ""]]);

/**
 * Whether a persisted value is one a grant under this key can hold: true, and
 * not the retired exact-command Bash key.
 */
function isGrantValue(key, value) {
  return value === true && !SCOPED_BASH_KEY.test(key);
}

/**
 * The key a call is granted and matched by.
 *
 * Most tools are discriminated by bare tool name alone: MCP tools already fold
 * server and tool into the name. The Claude `Skill` tool is the exception:
 * every skill arrives as toolName "Skill" with a different `input.skill`, so a
 * bare "Skill" key would authorize every skill. Falls back to the bare name
 * when the call names no skill. The ACTION_TOOLS carry `input.action` alike.
 * @param {string} toolName
 * @param {?object} input
 * @param {?object} [mcpServedBy] - who serves each tool server's name
 * @returns {string}
 */
function permissionGrantKey(toolName, input, mcpServedBy) {
  if (toolName === "Skill" && input && typeof input.skill === "string" && input.skill) {
    return "Skill:" + input.skill;
  }
  if (ACTION_TOOLS.has(toolName)) {
    var action = input && typeof input.action === "string" && input.action;
    return toolName + ":" + (action || ACTION_TOOLS.get(toolName));
  }
  var fromBrowser = Object.keys(mcpServedBy || {}).some(function (name) {
    // The agent writes other characters of a server's name as "_".
    return mcpServedBy[name] !== "host" && toolName.indexOf("mcp__" + name.replace(/[^a-zA-Z0-9_-]/g, "_") + "__") === 0;
  });
  return fromBrowser ? BROWSER_KEY + toolName : toolName;
}

/**
 * Describe a stored key for the operator.
 * @param {string} key
 * @returns {{key: string, tool: string, wholeTool: boolean, text: string}}
 */
function describeGrantKey(key) {
  if (key.indexOf("Skill:") === 0) {
    return { key: key, tool: "Skill", wholeTool: false, text: "Skill " + key.slice(6) };
  }
  var colon = key.indexOf(":");
  if (colon !== -1 && ACTION_TOOLS.has(key.slice(0, colon))) {
    var named = key.slice(colon + 1);
    return {
      key: key, tool: key.slice(0, colon), wholeTool: false,
      text: key.slice(0, colon) + (named ? " calls with the action " + named + ", not its other actions" : " calls that name no action"),
    };
  }
  var browsers = key.indexOf(BROWSER_KEY) === 0;
  var tool = browsers ? key.slice(BROWSER_KEY.length) : key;
  return {
    key: key, tool: tool, wholeTool: true,
    text: "Every " + tool + " call" + (browsers ? " of your browser's server" : "") + ", whatever it does (whole-tool grant)",
  };
}

/**
 * Whether a session grant can answer an ask: the one definition every reader
 * uses (the auto-answer, the card and banner choices, the response parser).
 * The SDK's hints say the ask must be put to the operator itself:
 * suppressAlwaysAllowRule (a standing approval grants more than this ask),
 * defaultToNo (a silent approval would bypass the No default) and
 * matchedAskRule (a user-written ask rule forced the prompt). Such an ask is
 * never answered by a grant, so offering or storing one would be a grant
 * nothing can use. Neither is a call of an ACTION_TOOLS tool whose action
 * nobody knows. The Claude Code CLI offers no persistent choice its own
 * rules will not honour; this holds the console to the same invariant.
 * @param {?object} hints - an ask's options or a stored prompt record, with
 *   its toolName and toolInput.
 * @returns {boolean}
 */
function sessionGrantCanAnswer(hints) {
  var h = hints || {};
  if (ACTION_TOOLS.get(h.toolName) === "" && !(h.toolInput && typeof h.toolInput.action === "string" && h.toolInput.action)) return false;
  return !(h.suppressAlwaysAllowRule === true || h.defaultToNo === true || !!h.matchedAskRule);
}

module.exports = {
  sessionGrantCanAnswer: sessionGrantCanAnswer,
  permissionGrantKey: permissionGrantKey,
  describeGrantKey: describeGrantKey,
  isGrantValue: isGrantValue,
};
