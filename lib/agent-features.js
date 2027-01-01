"use strict";

// What a person chose for an agent's optional features, and what holds for a
// session that starts now. An agent declares its features in its registry
// descriptor (docs/guides/AGENT-FEATURES.md); everything here knows them by
// agent id, feature id and true or false alone.
//
// A level (the server's config, or one project's) stores a choice only where
// somebody made one, as agentFeatures.<agent>.<feature>. A stored entry for an
// agent or a feature this build does not know is left as it is and has no
// effect.

var { registry } = require("./yoke");

function own(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function declaredFor(agent) {
  return registry.isKnown(agent) ? registry.get(agent).optionalFeatures : [];
}

/**
 * Why a change may not be stored, or null when it may.
 * @param {*} agent
 * @param {*} feature
 * @param {*} value  true, false, or null to take the choice away
 * @returns {?string}
 */
function refusalFor(agent, feature, value) {
  var features = declaredFor(agent);
  if (!features.length) return "Unknown agent, or one with no optional features.";
  if (!features.some(function (f) { return f.id === feature; })) return "Unknown agent feature.";
  if (value !== true && value !== false && value !== null) return "An agent feature is on, off or not chosen.";
  return null;
}

/**
 * Stores or takes away one choice on a level. Returns false, storing nothing,
 * for a change refusalFor refuses.
 */
function writeChoice(level, agent, feature, value) {
  if (!level || refusalFor(agent, feature, value)) return false;
  var all = Object.assign({}, level.agentFeatures);
  var ofAgent = Object.assign({}, own(all, agent));
  if (value === null) delete ofAgent[feature];
  else ofAgent[feature] = value;
  if (Object.keys(ofAgent).length) all[agent] = ofAgent;
  else delete all[agent];
  if (Object.keys(all).length) level.agentFeatures = all;
  else delete level.agentFeatures;
  return true;
}

/**
 * What holds for a session of `agent`: for each feature it declares, the
 * project's choice, else the server's, else the declared default. A stored
 * value that is not true or false (a file edited by hand) is no choice.
 * @param {string} agent
 * @param {?{server: ?object, project: ?object}} stored  each level's agentFeatures
 * @returns {?object} feature id -> boolean; null for an agent with no features
 */
function resolveChoices(agent, stored) {
  var features = declaredFor(agent);
  if (!features.length) return null;
  var server = own(stored && stored.server, agent);
  var project = own(stored && stored.project, agent);
  var out = {};
  features.forEach(function (f) {
    out[f.id] = [own(project, f.id), own(server, f.id), f.defaultOn].find(function (v) { return typeof v === "boolean"; });
  });
  return out;
}

module.exports = {
  refusalFor: refusalFor,
  writeChoice: writeChoice,
  resolveChoices: resolveChoices,
};
