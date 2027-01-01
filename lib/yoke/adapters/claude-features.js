"use strict";

// The optional features of a Claude session: what a person can switch in
// Settings, and what each one adds to the environment Claude starts with. One
// entry is one feature; the registry, the stored choices and the pages take
// everything else from this list. See docs/guides/AGENT-FEATURES.md.

var providerCredentials = require("../provider-credentials");
var claudeSettingsEnv = require("../../claude-settings-env");

// The variables that put Claude on another login than the claude.ai one.
var OTHER_LOGIN_ENV_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].concat(providerCredentials.allCredentialNames());

// A switch set to one of these, or to nothing, is off.
var OFF_VALUE = /^(0|false|no|off)?$/i;

// Read as Claude reads it: its settings file's env block over what it was
// handed. The file is the one of the account this process runs as.
function onOtherLogin(env) {
  var seen = claudeSettingsEnv.applyUserSettingsEnv(env, {});
  return OTHER_LOGIN_ENV_NAMES.some(function (name) {
    return typeof seen[name] === "string" && !OFF_VALUE.test(seen[name].trim());
  });
}

// `variables(env, on)` answers what to add to the environment Claude is handed.
var FEATURES = [
  {
    id: "artifacts",
    label: "claude.ai artifacts",
    description: "Claude can read, publish and change pages on claude.ai with your Claude login. Adds about 8,000 tokens to each session.",
    defaultOn: true,
    variables: function (env, on) {
      // Whoever named either variable has decided; the console stays out.
      if (env.CLAUDE_CODE_ARTIFACT !== undefined || env.CLAUDE_CODE_DISABLE_ARTIFACT !== undefined) return {};
      if (!on) return { CLAUDE_CODE_DISABLE_ARTIFACT: "1" };
      return onOtherLogin(env) ? {} : { CLAUDE_CODE_ARTIFACT: "1" };
    },
  },
];

/**
 * Adds to a complete environment what the features of one session ask for.
 * @param {object} env  changed and returned
 * @param {?object} choices  feature id -> true or false; a feature with neither
 *   adds nothing, and so does a start given no choices at all
 * @returns {object} env
 */
function addFeatureEnv(env, choices) {
  if (!choices) return env;
  var handed = Object.assign({}, env);
  FEATURES.forEach(function (feature) {
    if (typeof choices[feature.id] === "boolean") Object.assign(env, feature.variables(handed, choices[feature.id]));
  });
  return env;
}

module.exports = {
  FEATURES: FEATURES,
  OTHER_LOGIN_ENV_NAMES: OTHER_LOGIN_ENV_NAMES,
  addFeatureEnv: addFeatureEnv,
};
