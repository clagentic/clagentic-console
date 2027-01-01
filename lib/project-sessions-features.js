"use strict";

// The messages that switch an agent's optional features (lib/agent-features.js),
// one for the server and one for the project. Who may send them is who may
// change the default permission mode at that level.

var { logField } = require("./log-field");
var agentFeatures = require("./agent-features");

var SERVER_MESSAGE = "set_server_default_agent_feature";
var PROJECT_MESSAGE = "set_project_default_agent_feature";

/**
 * ctx fields:
 *   slug, opts, sendTo, settingsGate, getProjectOwnerId, maySetDefault,
 *   pushSavedDefaults, serverDefaultChanged, getAccessOwnerId (a worktree
 *   only: its project's owner as it is now)
 */
function attachSessionFeatures(ctx) {
  var slug = ctx.slug;
  var opts = ctx.opts;
  var sendTo = ctx.sendTo;

  function refuse(ws, msg, text) {
    console.warn("[project-sessions] refused " + msg.type + " " + logField(msg.agent) + " " + logField(msg.feature) + " in " + slug + ": " + text);
    sendTo(ws, { type: "error", text: text });
    return true;
  }

  function handleFeatureMessage(ws, msg) {
    var serverWide = msg.type === SERVER_MESSAGE;
    if (!serverWide && msg.type !== PROJECT_MESSAGE) return false;
    // A worktree's change lands on its project, so that project's owner counts,
    // not the one the worktree was made under.
    var readOwner = ctx.getAccessOwnerId || ctx.getProjectOwnerId;
    var ownerId = readOwner ? readOwner() : null;
    if (!serverWide && ctx.settingsGate.refuse(ws, msg.type, slug, ownerId)) return true;
    if (!ctx.maySetDefault(ws, !serverWide, ownerId)) {
      return refuse(ws, msg, serverWide
        ? "Only admins can change the server default agent features."
        : "Only project owners or admins can change the project's agent features.");
    }
    var refusal = agentFeatures.refusalFor(msg.agent, msg.feature, msg.value);
    if (refusal) return refuse(ws, msg, refusal);
    var setter = serverWide ? opts.onSetServerAgentFeature : opts.onSetProjectAgentFeature;
    var args = (serverWide ? [] : [slug]).concat(msg.agent, msg.feature, msg.value);
    var answer = typeof setter === "function" ? setter.apply(opts, args) : { ok: false, error: "Not supported" };
    if (answer && answer.ok === false) {
      refuse(ws, msg, "The change was not saved: " + answer.error + ".");
    } else {
      // Every other project reloads: a server's choice holds in all of them, a
      // project's in its worktrees and, changed there, in the project.
      ctx.serverDefaultChanged();
    }
    // Saved or not, the pages are told what holds.
    ctx.pushSavedDefaults();
    return true;
  }

  return { handleFeatureMessage: handleFeatureMessage };
}

module.exports = { attachSessionFeatures: attachSessionFeatures };
