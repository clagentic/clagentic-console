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
 *   pushSavedDefaults, serverDefaultChanged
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
    var ownerId = ctx.getProjectOwnerId ? ctx.getProjectOwnerId() : null;
    if (!serverWide && ctx.settingsGate.refuse(ws, msg.type, slug, ownerId)) return true;
    if (!ctx.maySetDefault(ws, !serverWide)) {
      return refuse(ws, msg, serverWide
        ? "Only admins can change the server default agent features."
        : "Only project owners or admins can change the project's agent features.");
    }
    var refusal = agentFeatures.refusalFor(msg.agent, msg.feature, msg.value);
    if (refusal) return refuse(ws, msg, refusal);
    if (serverWide) {
      if (typeof opts.onSetServerAgentFeature === "function") opts.onSetServerAgentFeature(msg.agent, msg.feature, msg.value);
      ctx.serverDefaultChanged();
    } else if (typeof opts.onSetProjectAgentFeature === "function") {
      opts.onSetProjectAgentFeature(slug, msg.agent, msg.feature, msg.value);
    }
    ctx.pushSavedDefaults();
    return true;
  }

  return { handleFeatureMessage: handleFeatureMessage };
}

module.exports = { attachSessionFeatures: attachSessionFeatures };
