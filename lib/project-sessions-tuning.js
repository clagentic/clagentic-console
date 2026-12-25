var { getCodexConfig } = require("./codex-defaults");
var { CODEX_VALUES, isCodexValue, codexSessionField, setSavedCodexDefault } = require("./codex-values");

/**
 * Attach the betas, thinking and Codex approval/sandbox/web-search handlers.
 * Each has a session tier and a server and project default tier; the shared
 * default plumbing comes from project-sessions-config.js through ctx.
 *
 * ctx fields:
 *   slug, sm, opts, sendTo, sendToSession, settingsGate, getSessionForWs,
 *   configStateFor, pushSavedDefaults, pushSessionSettings, saveServerDefault,
 *   serverDefaultChanged, refuseNonAdminServerWide
 */
function attachSessionTuning(ctx) {
  var slug = ctx.slug;
  var sm = ctx.sm;
  var opts = ctx.opts;
  var sendTo = ctx.sendTo;
  var sendToSession = ctx.sendToSession;
  var settingsGate = ctx.settingsGate;
  var getSessionForWs = ctx.getSessionForWs;
  var configStateFor = ctx.configStateFor;
  var pushSavedDefaults = ctx.pushSavedDefaults;
  var pushSessionSettings = ctx.pushSessionSettings;
  var saveServerDefault = ctx.saveServerDefault;
  var serverDefaultChanged = ctx.serverDefaultChanged;
  var refuseNonAdminServerWide = ctx.refuseNonAdminServerWide;

  // A beta list from a client: strings only, an absent or malformed value is the
  // empty list ("no betas"), never a shared reference to the request.
  function cleanBetas(betas) {
    return Array.isArray(betas) ? betas.filter(function (b) { return typeof b === "string" && b; }) : [];
  }

  // The codex_config a client is sent: the approval policy, sandbox and web
  // search of the session it views (its own, else the saved default, else the
  // built-in one), never another session's. With no session, the saved defaults.
  function codexConfigFor(session) {
    return Object.assign({ type: "codex_config" }, getCodexConfig(session, sm));
  }

  // The Codex approval policy, sandbox and web search follow the same three
  // tiers as effort: set_codex_* change the viewed session only (saved with it,
  // answered to that session's clients); set_server_default_codex_* and
  // set_project_default_codex_* save a default for new sessions and change no
  // running session. `key` is the field of the message and of the stores.
  var CODEX_MESSAGES = [
    { key: "approval", label: "approval policy", session: "set_codex_approval", server: "set_server_default_codex_approval", project: "set_project_default_codex_approval" },
    { key: "sandbox", label: "sandbox", session: "set_codex_sandbox", server: "set_server_default_codex_sandbox", project: "set_project_default_codex_sandbox" },
    { key: "webSearch", label: "web search", session: "set_codex_websearch", server: "set_server_default_codex_websearch", project: "set_project_default_codex_websearch" },
  ];

  function handleCodexMessage(ws, msg) {
    for (var i = 0; i < CODEX_MESSAGES.length; i++) {
      var c = CODEX_MESSAGES[i];
      if (msg.type !== c.session && msg.type !== c.server && msg.type !== c.project) continue;
      // An absent value (or an empty one) is a clear; anything else must be one
      // of the allowed values and is refused, answered and never stored, as a
      // refused permission mode is.
      var raw = msg[c.key];
      var value = typeof raw === "string" ? raw : "";
      var badValue = (raw !== undefined && raw !== null && typeof raw !== "string") || (value !== "" && !isCodexValue(c.key, value));
      // Answered after the tier's own permission check, so a caller who may not
      // change the setting learns nothing about its values.
      var refuseBadValue = function () {
        if (!badValue) return false;
        console.warn("[project-sessions] refused " + msg.type + " in " + slug + ": value is not an allowed Codex " + c.label);
        sendTo(ws, { type: "error", text: "Codex " + c.label + " must be one of: " + CODEX_VALUES[c.key].join(", ") + "." });
        return true;
      };
      if (msg.type === c.session) {
        var codexSession = getSessionForWs(ws);
        if (refuseBadValue()) {
          // The picker goes back to what the session still runs with.
          sendTo(ws, codexConfigFor(codexSession));
          return true;
        }
        if (!codexSession) {
          sendTo(ws, codexConfigFor(null));
          return true;
        }
        // A clear removes the session's own value, so it inherits the project
        // default, then the server default, then the built-in default; storing
        // the built-in default here would shadow the saved ones.
        if (value) codexSession[codexSessionField(c.key)] = value;
        else delete codexSession[codexSessionField(c.key)];
        sm.saveSessionFile(codexSession);
        if (ctx.sdk && ctx.sdk.applyAccess) ctx.sdk.applyAccess(codexSession);
        sendToSession(codexSession.localId, codexConfigFor(codexSession));
        return true;
      }
      if (msg.type === c.server) {
        if (refuseNonAdminServerWide(ws, msg.type, "Only admins can change the server default Codex " + c.label + ".")) return true;
        if (refuseBadValue()) return true;
        if (typeof opts.onSetServerDefaultCodex === "function") opts.onSetServerDefaultCodex(c.key, value);
        // A server default does not displace this project's own default.
        var ownCodex = typeof opts.onGetProjectDefaultCodex === "function" ? opts.onGetProjectDefaultCodex(slug) : null;
        if (!(ownCodex && isCodexValue(c.key, ownCodex[c.key]))) setSavedCodexDefault(sm, c.key, value);
        serverDefaultChanged();
      } else {
        if (settingsGate.refuse(ws, msg.type, slug)) return true;
        if (refuseBadValue()) return true;
        if (typeof opts.onSetProjectDefaultCodex === "function") opts.onSetProjectDefaultCodex(slug, c.key, value);
        // A cleared project default returns to inheriting the server's.
        var serverCodex = !value && typeof opts.onGetServerDefaultCodex === "function" ? opts.onGetServerDefaultCodex() : null;
        var inherited = serverCodex && isCodexValue(c.key, serverCodex[c.key]) ? serverCodex[c.key] : null;
        setSavedCodexDefault(sm, c.key, value || inherited);
      }
      pushSavedDefaults();
      return true;
    }
    return false;
  }

  function handleTuningMessage(ws, msg) {
    // set_betas and set_thinking change the viewed session and nothing else; a
    // default is changed by the set_server_default_* / set_project_default_*
    // messages, which change no session.
    if (msg.type === "set_betas") {
      var betasSession = getSessionForWs(ws);
      if (betasSession) {
        betasSession.betas = cleanBetas(msg.betas);
        sm.saveSessionFile(betasSession);
        sendToSession(betasSession.localId, configStateFor(betasSession));
      } else {
        sendTo(ws, configStateFor(null));
      }
      return true;
    }

    if (msg.type === "set_server_default_betas") {
      if (refuseNonAdminServerWide(ws, "set_server_default_betas", "Only admins can change the server default beta flags.")) return true;
      var serverBetas = cleanBetas(msg.betas);
      if (typeof opts.onSetServerDefaultBetas === "function") {
        opts.onSetServerDefaultBetas(serverBetas);
      }
      saveServerDefault("_savedDefaultBetas", serverBetas, "onGetProjectDefaultBetas", "betas");
      serverDefaultChanged();
      pushSessionSettings();
      return true;
    }

    if (msg.type === "set_project_default_betas") {
      if (settingsGate.refuse(ws, msg.type, slug)) return true;
      var projectBetas = cleanBetas(msg.betas);
      if (typeof opts.onSetProjectDefaultBetas === "function") {
        opts.onSetProjectDefaultBetas(slug, projectBetas);
      }
      // An emptied project list means "no project default": the server's applies.
      var serverBetasNow = projectBetas.length === 0 && typeof opts.onGetServerDefaultBetas === "function" ? opts.onGetServerDefaultBetas() : null;
      sm._savedDefaultBetas = projectBetas.length > 0 ? projectBetas : ((serverBetasNow && serverBetasNow.betas) || []);
      pushSessionSettings();
      return true;
    }

    if (msg.type === "set_thinking") {
      var thinkingSession = getSessionForWs(ws);
      if (thinkingSession) {
        thinkingSession.thinking = msg.thinking || "adaptive";
        if (msg.budgetTokens) thinkingSession.thinkingBudget = msg.budgetTokens;
        sm.saveSessionFile(thinkingSession);
        sendToSession(thinkingSession.localId, configStateFor(thinkingSession));
      } else {
        sendTo(ws, configStateFor(null));
      }
      return true;
    }

    // The Thinking defaults: a mode and, for "budget", a token budget, saved
    // like the effort and betas defaults. A saved default changes what new
    // sessions start with and no running session.
    if (msg.type === "set_server_default_thinking") {
      if (refuseNonAdminServerWide(ws, "set_server_default_thinking", "Only admins can change the server default thinking mode.")) return true;
      // A clear (no mode) stays unset: the "adaptive" fallback applies only where
      // effective settings are read (session-settings.js), so a cleared default
      // is stored as none and the level below it shows through.
      var serverThinking = msg.thinking || null;
      var serverBudget = serverThinking && msg.budgetTokens ? msg.budgetTokens : null;
      if (typeof opts.onSetServerDefaultThinking === "function") {
        opts.onSetServerDefaultThinking(serverThinking, serverBudget);
      }
      var projectThinking = typeof opts.onGetProjectDefaultThinking === "function" ? opts.onGetProjectDefaultThinking(slug) : null;
      if (!(projectThinking && projectThinking.thinking)) {
        sm._savedDefaultThinking = serverThinking;
        sm._savedDefaultThinkingBudget = serverBudget;
      }
      serverDefaultChanged();
      pushSessionSettings();
      return true;
    }

    if (msg.type === "set_project_default_thinking") {
      if (settingsGate.refuse(ws, msg.type, slug)) return true;
      var projectMode = msg.thinking || null;
      var projectBudget = projectMode && msg.budgetTokens ? msg.budgetTokens : null;
      if (typeof opts.onSetProjectDefaultThinking === "function") {
        opts.onSetProjectDefaultThinking(slug, projectMode, projectBudget);
      }
      // A cleared project default returns to inheriting the server's.
      var serverNow = !projectMode && typeof opts.onGetServerDefaultThinking === "function" ? opts.onGetServerDefaultThinking() : null;
      var serverNamed = serverNow && serverNow.thinking ? serverNow : null;
      sm._savedDefaultThinking = projectMode || (serverNamed ? serverNamed.thinking : null);
      sm._savedDefaultThinkingBudget = projectMode ? projectBudget : (serverNamed && serverNamed.thinkingBudget ? serverNamed.thinkingBudget : null);
      pushSessionSettings();
      return true;
    }

    return handleCodexMessage(ws, msg);
  }

  return {
    handleTuningMessage: handleTuningMessage,
    codexConfigFor: codexConfigFor,
  };
}

module.exports = { attachSessionTuning: attachSessionTuning };
