"use strict";

var { savedModeOrDefault } = require("./permission-mode-policy");
var { logField } = require("./log-field");
var { CODEX_KEYS, codexSessionField, isCodexValue, setSavedCodexDefault } = require("./codex-values");

// The per-session settings other than model and permission mode: effort, betas,
// thinking and the thinking token budget, plus the Codex approval policy,
// sandbox and web search (resolved by lib/codex-defaults.js from the same saved
// defaults, kept through lib/codex-values.js). A session holds its own value (saved
// with it, lib/sessions.js); the saved defaults live on the session manager as
// sm._savedDefaultEffort / _savedDefaultBetas / _savedDefaultThinking /
// _savedDefaultThinkingBudget (loaded from the project, else the server, at
// project start and reloaded in every project when a server default changes).
// There is no shared "current" field for any of them, so one
// session's pick cannot reach another session's request or its clients.
//
// Precedence at query start: loop settings > session > project default >
// server default > fallback (lib/sdk-bridge.js applies the loop layer).

// What a picker shows for a setting nothing has set.
var FALLBACKS = { effort: "medium", thinking: "adaptive", thinkingBudget: 10000 };

/**
 * @param {?object} session
 * @param {?object} sm - the session manager (or a double) carrying the saved defaults.
 * @returns {{effort: string, betas: string[], thinking: string, thinkingBudget: number}}
 *   what this session runs with and its clients are shown.
 */
function effectiveSessionSettings(session, sm) {
  var s = session || {};
  var d = sm || {};
  return {
    effort: s.effort || d._savedDefaultEffort || FALLBACKS.effort,
    // An empty array is the session's choice of "no betas", not "unset".
    betas: Array.isArray(s.betas) ? s.betas : (Array.isArray(d._savedDefaultBetas) ? d._savedDefaultBetas : []),
    thinking: s.thinking || d._savedDefaultThinking || FALLBACKS.thinking,
    thinkingBudget: s.thinkingBudget || d._savedDefaultThinkingBudget || FALLBACKS.thinkingBudget,
  };
}

/**
 * The config_state push for a session: its model and mode (as the caller
 * resolved them) with its effective settings. Every sender that describes a
 * session builds the push here, so none can read a shared field instead.
 */
function configStateFor(session, sm, model, mode) {
  return Object.assign({
    type: "config_state",
    model: model,
    mode: mode,
    modeChosen: !!(session ? session.permissionMode : mode),
    // Modes the vendor refused for this session, { mode: refusal text }, so the
    // pickers show them disabled with the vendor's reason.
    unavailableModes: (session && session.unavailableModes) || {},
  }, effectiveSessionSettings(session, sm));
}

// What a new session takes over from the one it comes out of, where that one has it.
function carriedSessionSettings(session) {
  var keys = ["vendor", "agentName", "settingsFile", "model", "effort", "betas", "thinking", "thinkingBudget", "promptExpiryMinutes"]
    .concat(CODEX_KEYS.map(codexSessionField)).filter(function (key) { return session[key] !== undefined && session[key] !== null; });
  return Object.fromEntries(keys.map(function (key) { return [key, Array.isArray(session[key]) ? session[key].slice() : session[key]]; }));
}

// The model, settings above and prompt expiry that a session's stored record
// (its meta line) holds, each checked: a record can hold anything.
function storedSessionSettings(m) {
  var out = {};
  if (m.model) out.model = m.model;
  if (typeof m.effort === "string" && m.effort) out.effort = m.effort;
  if (Array.isArray(m.betas)) out.betas = m.betas.filter(function (b) { return typeof b === "string"; });
  if (typeof m.thinking === "string" && m.thinking) out.thinking = m.thinking;
  if (typeof m.thinkingBudget === "number" && m.thinkingBudget > 0) out.thinkingBudget = m.thinkingBudget;
  // Every session used to be stored with "default"; without the mark nobody is known to have chosen it.
  if (m.permissionMode && (m.permissionMode !== "default" || m.modeChosen)) out.permissionMode = m.permissionMode;
  else if ("permissionMode" in m || "modeChosen" in m) out.permissionMode = null; // nobody chose; left out: an older record, which takes the default
  CODEX_KEYS.forEach(function (key) {
    var field = codexSessionField(key);
    if (m[field] === undefined || m[field] === "") return;
    if (isCodexValue(key, m[field])) out[field] = m[field];
    else console.warn("[sessions] saved Codex " + key + " " + logField(m[field]) + " of session " + logField(m.cliSessionId) + " refused; using the default");
  });
  if (typeof m.promptExpiryMinutes === "number") out.promptExpiryMinutes = m.promptExpiryMinutes;
  return out;
}

function readOne(getter, arg) {
  return typeof getter === "function" ? getter(arg) : null;
}

/**
 * The Codex defaults one level stores, each null when the level names none. A
 * stored value that is not an allowed one (daemon.json edited by hand, or from
 * another build) counts as none, so it is never run with or shown.
 * @param {?object} stored - what onGet{Server,Project}DefaultCodex answered.
 */
function codexLevel(stored) {
  var out = {};
  CODEX_KEYS.forEach(function (key) { out[key] = (stored && isCodexValue(key, stored[key]) && stored[key]) || null; });
  return out;
}

/**
 * The saved defaults a project starts with, read from the project's own store
 * and the server's: the project default when it names a value, else the server
 * default, else null (effort falls back to "medium"). Betas count as named only
 * when non-empty (an empty list is stored as no key). Thinking carries its
 * budget from the same level as the mode.
 * @param {object} opts - the onGet*DefaultEffort / Betas / Thinking callbacks.
 * @param {string} slug
 * @returns {{effort: string, betas: string[], thinking: ?string, thinkingBudget: ?number}}
 */
function readSavedDefaults(opts, slug) {
  var o = opts || {};
  var projEffort = readOne(o.onGetProjectDefaultEffort, slug);
  var srvEffort = readOne(o.onGetServerDefaultEffort);
  var projBetas = readOne(o.onGetProjectDefaultBetas, slug);
  var srvBetas = readOne(o.onGetServerDefaultBetas);
  var projThinking = readOne(o.onGetProjectDefaultThinking, slug);
  var srvThinking = readOne(o.onGetServerDefaultThinking);
  var thinkingSource = (projThinking && projThinking.thinking) ? projThinking : ((srvThinking && srvThinking.thinking) ? srvThinking : null);
  return {
    effort: (projEffort && projEffort.effort) || (srvEffort && srvEffort.effort) || FALLBACKS.effort,
    betas: (projBetas && projBetas.betas && projBetas.betas.length > 0 && projBetas.betas) || (srvBetas && srvBetas.betas) || [],
    thinking: thinkingSource ? thinkingSource.thinking : null,
    thinkingBudget: thinkingSource && thinkingSource.thinkingBudget ? thinkingSource.thinkingBudget : null,
  };
}

/**
 * Loads the saved defaults (mode, model, effort, betas, thinking) from the stores onto
 * the session manager: the project's own default, else the server's. Run at
 * project start and again in every project when a server default changes, so a
 * project never keeps a stale server default until restart. The model default
 * also becomes the manager's fallback model when one is named, as at start.
 * @param {object} sm - the session manager.
 * @param {object} opts - the onGet*Default* callbacks.
 * @param {string} slug
 */
function refreshSavedDefaults(sm, opts, slug) {
  var o = opts || {};
  loadSavedDefaultMode(sm, o, slug);
  var saved = readSavedDefaults(o, slug);
  sm._savedDefaultEffort = saved.effort;
  sm._savedDefaultBetas = saved.betas;
  sm._savedDefaultThinking = saved.thinking;
  sm._savedDefaultThinkingBudget = saved.thinkingBudget;
  var projCodex = codexLevel(readOne(o.onGetProjectDefaultCodex, slug));
  var srvCodex = codexLevel(readOne(o.onGetServerDefaultCodex));
  CODEX_KEYS.forEach(function (key) { setSavedCodexDefault(sm, key, projCodex[key] || srvCodex[key]); });
  var projModel = readOne(o.onGetProjectDefaultModel, slug);
  var srvModel = readOne(o.onGetServerDefaultModel);
  sm._savedDefaultModel = (projModel && projModel.model) || (srvModel && srvModel.model) || null;
  if (sm._savedDefaultModel) sm.currentModel = sm._savedDefaultModel;
}

/**
 * Loads the saved default permission mode onto the session manager: the
 * project's own default, else the server's, else "default". A saved value
 * (daemon.json, hand-edited or from an older build) goes through the same check
 * as a client's request and a refused one is replaced by "default" with a
 * warning. The vendor check is left to query start: no vendor has reported its
 * capabilities yet. Shared by project start and the reload after a server
 * default changes, so the two cannot drift. No session is touched; the manager's
 * current mode is only the fallback for one that has no mode of its own.
 * @param {object} sm - the session manager.
 * @param {object} opts - the onGetProjectDefaultMode / onGetServerDefaultMode callbacks.
 * @param {string} slug
 */
function loadSavedDefaultMode(sm, opts, slug) {
  var o = opts || {};
  var projMode = readOne(o.onGetProjectDefaultMode, slug);
  var srvMode = readOne(o.onGetServerDefaultMode);
  var named = (projMode && projMode.mode) || (srvMode && srvMode.mode) || null;
  // Nobody chose one: none is given on, and Claude's own settings decide.
  var checked = named ? savedModeOrDefault(named) : { mode: null, error: null };
  if (checked.error) {
    console.warn("[project] saved default permission mode " + logField(named) + " refused in " + slug + " (" + checked.error + "); using default");
  }
  sm._savedDefaultMode = checked.mode;
  sm.currentPermissionMode = checked.mode;
}

// The saved values of one level, each null (betas []) when that level names none.
function savedLevel(model, effort, betas, thinking, mode, codex, features) {
  var named = codexLevel(codex);
  // The agent features are there only on a level that has a choice.
  return Object.assign(features && Object.keys(features).length ? { agentFeatures: features } : {}, {
    codexApproval: named.approval,
    codexSandbox: named.sandbox,
    codexWebSearch: named.webSearch,
    model: (model && model.model) || null,
    mode: (mode && mode.mode) || null,
    effort: (effort && effort.effort) || null,
    betas: (betas && Array.isArray(betas.betas) && betas.betas) || [],
    thinking: (thinking && thinking.thinking) || null,
    thinkingBudget: (thinking && thinking.thinkingBudget) || null,
  });
}

/**
 * The saved_defaults push: the model, effort, betas and thinking saved for the
 * server and for this project, each as stored and not merged. The Settings
 * pickers show these and not any session's values (which config_state carries).
 * @param {object} opts - the onGet*Default* callbacks.
 * @param {string} slug
 */
function savedDefaultsMessage(opts, slug) {
  var o = opts || {};
  return {
    type: "saved_defaults",
    server: savedLevel(readOne(o.onGetServerDefaultModel), readOne(o.onGetServerDefaultEffort),
      readOne(o.onGetServerDefaultBetas), readOne(o.onGetServerDefaultThinking), readOne(o.onGetServerDefaultMode),
      readOne(o.onGetServerDefaultCodex), readOne(o.onGetServerAgentFeatures)),
    project: savedLevel(readOne(o.onGetProjectDefaultModel, slug), readOne(o.onGetProjectDefaultEffort, slug),
      readOne(o.onGetProjectDefaultBetas, slug), readOne(o.onGetProjectDefaultThinking, slug), readOne(o.onGetProjectDefaultMode, slug),
      readOne(o.onGetProjectDefaultCodex, slug), readOne(o.onGetProjectAgentFeatures, slug)),
  };
}

module.exports = {
  savedDefaultsMessage: savedDefaultsMessage,
  effectiveSessionSettings: effectiveSessionSettings,
  configStateFor: configStateFor,
  carriedSessionSettings: carriedSessionSettings,
  storedSessionSettings: storedSessionSettings,
  readSavedDefaults: readSavedDefaults,
  refreshSavedDefaults: refreshSavedDefaults,
  FALLBACKS: FALLBACKS,
};
