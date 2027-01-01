var { logField } = require("./log-field");
var { isKnownVendor } = require("./yoke");
var sessionCapabilities = require("./session-capabilities");
var { checkPermissionMode } = require("./permission-mode-policy");
var { isServerAdmin } = require("./project-permission-settings");
var osUsersLib = require("./os-users");
var { createConnectionIdentity } = require("./connection-identity");
var { sessionConfigState } = require("./sessions");
var { effectiveSessionSettings, savedDefaultsMessage, refreshSavedDefaults } = require("./session-settings");
var { ownValue } = require("./prompt-kinds/codecs");

/**
 * Attach the model, vendor, permission-mode and effort handlers, with the
 * helpers that the other session-config modules share (saved defaults, the
 * server-default precedence rule, the per-session config_state builder).
 *
 * ctx fields:
 *   slug, osUsers, sm, sdk, clients, send, sendTo, opts, projectAccess,
 *   adapter, settingsGate, getSessionForWs, getProjectOwnerId,
 *   getLinuxUserForWs, vendorRegistryFor
 */
function attachSessionConfig(ctx) {
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;
  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var clients = ctx.clients;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var opts = ctx.opts;
  var projectAccess = ctx.projectAccess;
  var adapter = ctx.adapter;
  var settingsGate = ctx.settingsGate;
  var getSessionForWs = ctx.getSessionForWs;
  var getProjectOwnerId = ctx.getProjectOwnerId;

  // project.js supplies both resolvers; a context built without them gets the
  // same fail-closed resolver, which refuses an unmapped account.
  var fallbackIdentity = createConnectionIdentity({ osUsers: osUsers, getSm: function () { return sm; } });
  var getLinuxUserForWs = ctx.getLinuxUserForWs || fallbackIdentity.getLinuxUserForWs;
  var vendorRegistryFor = ctx.vendorRegistryFor || fallbackIdentity.vendorRegistryFor;

  // Stands for a connection that cannot be run as: it equals no identity, the
  // daemon's null included, so it is never sent another account's state.
  var UNRESOLVED_IDENTITY = {};

  // The Linux user a connection runs as, null for no user record or os-users
  // off, or UNRESOLVED_IDENTITY for an unmapped, gone or unverifiable account.
  function osIdentityOf(socket) {
    try {
      return getLinuxUserForWs(socket);
    } catch (e) {
      if (!(e instanceof osUsersLib.OsUserError)) throw e;
      return UNRESOLVED_IDENTITY;
    }
  }

  // The shared mode check (lib/permission-mode-policy.js) for a mode that a
  // client asks for. `session` is the session it would run in, or null for a
  // default that applies to whatever vendor a session later uses (the project's
  // default vendor stands in for it). A refusal is logged and returned as
  // { ok: false, error }.
  function checkRequestedMode(session, mode, what) {
    var vendor = sessionCapabilities.effectiveVendorId(sm, session, adapter && adapter.vendor);
    var verdict = checkPermissionMode(mode, {
      supportedModes: sessionCapabilities.capabilitiesFor(sm, vendor).permissionModes,
    });
    if (!verdict.ok) {
      console.warn("[project-sessions] refused " + what + " " + logField(mode) + " in " + slug + ": " + verdict.error);
    }
    return verdict;
  }

  // Changing a default that every session of the project (or of the server)
  // starts from takes the same standing as changing project settings: an
  // administrator, or the project owner in multi-user mode; in single-user
  // mode the connection is the implicit owner (projectAccess.isAdmin).
  // The server-wide default reaches every project, so it is the administrator's
  // alone (ownerAllowed false); the project default also accepts the owner.
  function maySetDefaultMode(ws, ownerAllowed, asOwnerId) {
    if (!projectAccess || typeof projectAccess.isAdmin !== "function") return false;
    var user = ws._clagenticUser;
    if (isServerAdmin(projectAccess, ws)) return true;
    if (!ownerAllowed) return false;
    var ownerId = asOwnerId !== undefined ? asOwnerId : (getProjectOwnerId ? getProjectOwnerId() : null);
    return !!(user && ownerId && user.id === ownerId);
  }

  // Both default setters share this gate. Returns true when the request was
  // refused (and answered), false when the caller may go on.
  function refuseDefaultMode(ws, msg) {
    var what = msg.type;
    var serverWide = what === "set_server_default_mode";
    if (!maySetDefaultMode(ws, !serverWide)) {
      console.warn("[project-sessions] refused " + what + " in " + slug + ": caller is not " + (serverWide ? "an admin" : "an admin or the project owner"));
      sendTo(ws, { type: "error", text: serverWide
        ? "Only admins can change the server default permission mode."
        : "Only project owners or admins can change the default permission mode." });
      return true;
    }
    var verdict = checkRequestedMode(null, msg.mode, what);
    if (!verdict.ok) {
      sendTo(ws, { type: "error", text: verdict.error });
      return true;
    }
    return false;
  }

  // Gate for the server-wide setters that persist or apply to every project.
  // Same administrator check as set_server_default_mode (isServerAdmin: in
  // single-user mode the authenticated connection is the implicit admin).
  // Returns true when the request was refused (logged and answered), false
  // when the caller may go on.
  function refuseNonAdminServerWide(ws, what, text) {
    if (isServerAdmin(projectAccess, ws)) return false;
    console.warn("[project-sessions] refused " + what + " in " + slug + ": caller is not an admin");
    sendTo(ws, { type: "error", text: text });
    return true;
  }

  // A server default was saved: it becomes this project's saved default unless
  // the project has its own, which outranks it (precedence: project default,
  // then server default). `projectGetter` names the opts callback that reads
  // the project's own value, `key` the field it answers with.
  function saveServerDefault(field, value, projectGetter, key) {
    var own = typeof opts[projectGetter] === "function" ? opts[projectGetter](slug) : null;
    var ownSetting = own && own[key];
    var projectHasOwn = Array.isArray(ownSetting) ? ownSetting.length > 0 : !!ownSetting;
    if (projectHasOwn) return false;
    sm[field] = value;
    return true;
  }

  // Re-modes every session this project holds to `mode`, each through the
  // shared check for its own vendor. A refusal skips that session and is
  // reported; it never stops the others. Resolves { applied, skipped }.
  function applyModeToSessions(mode) {
    var applied = 0;
    var skipped = [];
    var pending = [];
    sm.sessions.forEach(function (s) {
      var verdict = sdk.checkModeFor(s, mode, true);
      if (!verdict.ok) {
        console.warn("[project-sessions] apply of " + logField(mode) + " skipped session " + s.localId + " in " + slug + ": " + verdict.error);
        skipped.push({ sessionId: s.localId, reason: verdict.error });
        return;
      }
      pending.push(sdk.setPermissionMode(s, mode).then(function (ok) {
        if (ok) applied++;
        else skipped.push({ sessionId: s.localId, reason: "The session did not accept the mode" });
      }));
    });
    return Promise.all(pending).then(function () { return { applied: applied, skipped: skipped }; });
  }

  // The config_state a client is sent for a session: that session's own model,
  // mode, effort, betas and thinking (sessions.js sessionConfigState), never a
  // shared project field. With no session (none viewed yet) the saved defaults.
  function configStateFor(session) {
    return sessionConfigState(session, sm);
  }

  // Each client is told the config of the session it is viewing, never the
  // project default or another session's (see sessionConfigState in sessions.js).
  // Used when a mode is applied to the running sessions.
  function pushSessionConfigs() {
    clients.forEach(function (client) {
      sendTo(client, configStateFor(getSessionForWs(client)));
    });
  }

  // A default was saved. It is not any session's change, so each client gets its
  // viewed session's effective effort, betas and thinking and nothing else (no
  // model and no mode, which a push without them leaves alone): a session with
  // its own values is told its own, never the default just saved.
  function pushSessionSettings() {
    clients.forEach(function (client) {
      sendTo(client, Object.assign({ type: "config_state" }, effectiveSessionSettings(getSessionForWs(client), sm)));
    });
    pushSavedDefaults();
  }

  // The saved server and project defaults, for the Settings pickers (which show
  // these and not the viewed session's values).
  function pushSavedDefaults() {
    send(savedDefaultsMessage(opts, slug));
  }

  // A server default is shared by every project: one that was changed in
  // another project is loaded here, and this project's clients are told. No
  // session is touched and no config_state is sent.
  function refreshServerDefaults() {
    refreshSavedDefaults(sm, opts, slug);
    pushSavedDefaults();
  }

  // This project changed a server default: the other projects reload theirs.
  function serverDefaultChanged() {
    if (typeof opts.onServerDefaultsChanged === "function") opts.onServerDefaultsChanged(slug);
  }

  // The default a new session starts in (and the fallback for one that has no
  // mode of its own). A running session keeps its mode unless the person chose
  // to apply the new one to the running sessions.
  function changeDefaultMode(ws, msg) {
    var serverWide = msg.type === "set_server_default_mode";
    // A server default does not displace this project's own default, which
    // outranks it (same precedence as the model, effort and betas setters).
    if (!serverWide) {
      sm.currentPermissionMode = msg.mode;
      sm._savedDefaultMode = msg.mode;
    } else if (saveServerDefault("_savedDefaultMode", msg.mode, "onGetProjectDefaultMode", "mode")) {
      sm.currentPermissionMode = msg.mode;
    }
    if (serverWide) serverDefaultChanged();
    // The Settings mode pickers show the saved defaults, not a session's mode.
    pushSavedDefaults();
    if (msg.applyToRunning !== true) return;
    applyModeToSessions(msg.mode).then(function (outcome) {
      pushSessionConfigs();
      sendTo(ws, { type: "permission_mode_applied", mode: msg.mode, applied: outcome.applied, skipped: outcome.skipped });
    });
  }

  function handleConfigMessage(ws, msg) {
    if (msg.type === "set_model" && msg.model) {
      var session = getSessionForWs(ws);
      if (session) {
        sdk.setModel(session, msg.model).then(function (result) {
          // lr-f22787: sdk.setModel now reports { ok, error } instead of
          // always resolving as if the switch succeeded (it used to swallow
          // an invalid/unentitled model ID with no signal back to the
          // requesting client — see sdk-bridge.js's setModel). A missing
          // `result` (older/no-op session-not-active branch) is still ok.
          if (result && result.ok === false) {
            sendTo(ws, { type: "error", text: "Failed to switch model: " + result.error });
            return;
          }
          // lr-db0437: persist session.model to disk (meta line) so a
          // daemon restart resumes with the same model instead of falling
          // back to the project/global default (acceptance criterion:
          // "session picked model X, daemon restarts, session still uses X").
          sm.saveSessionFile(session);
          // Targeted reply — only this client's chip updates, not all sessions.
          // lr-041af8: shared helper (see switch_session above and
          // effectiveSessionModel() in sessions.js).
          sendTo(ws, configStateFor(session));
        }).catch(function (e) {
          // Defensive: setModel is not expected to reject (its own try/catch
          // returns { ok: false } instead), but a rejection must still reach
          // the client rather than vanish silently.
          sendTo(ws, { type: "error", text: "Failed to switch model: " + (e.message || e) });
        });
      }
      return true;
    }

    // The user installed or signed in to an agent while the daemon was running.
    // Install state belongs to an OS identity: the lookup runs as the requester,
    // and the refreshed registry goes to every client of that same identity
    // (every client of the project when OS users are off), never to another.
    if (msg.type === "recheck_vendors") {
      var recheckIdentity;
      try {
        recheckIdentity = getLinuxUserForWs(ws);
      } catch (refusal) {
        if (!(refusal instanceof osUsersLib.OsUserError)) throw refusal;
        sendTo(ws, { type: "error", text: refusal.message, code: refusal.code });
        sendTo(ws, vendorRegistryFor(ws));
        return true;
      }
      var refreshed = sdk.recheckVendors(recheckIdentity);
      clients.forEach(function (client) {
        if (osIdentityOf(client) === recheckIdentity) sendTo(client, refreshed);
      });
      return true;
    }

    if (msg.type === "set_vendor" && msg.vendor) {
      // A vendor the daemon cannot build is no vendor: nothing is bound,
      // looked up or echoed for it.
      if (!isKnownVendor(msg.vendor)) {
        sendTo(ws, { type: "error", text: "Unknown vendor" });
        return true;
      }
      var vendorSession = getSessionForWs(ws);
      if (vendorSession) {
        // Refuse to rebind vendor on a session that is already bound to a
        // different CLI (cliSessionId is vendor-specific). This prevents a
        // stale client-side vendor state from clobbering the persisted vendor
        // on page reload / server restart.
        var alreadyBound = vendorSession.cliSessionId && vendorSession.vendor && vendorSession.vendor !== msg.vendor;
        if (alreadyBound) {
          console.warn("[project] set_vendor ignored: session " + vendorSession.localId +
            " is bound to '" + vendorSession.vendor + "', refused rebind to '" + msg.vendor + "'");
        } else {
          vendorSession.vendor = msg.vendor;
          // lr-041af8: clear THIS session's own model too, not just the
          // shared sm.currentModel below — the old model belongs to the old
          // vendor and must not survive the rebind on the session itself
          // (previously only sm.currentModel was cleared, so a session with
          // its own persisted .model kept showing a foreign-vendor model ID
          // after switching vendor).
          vendorSession.model = null;
          // Clear the shared model so the next query uses the vendor's default
          // instead of leaking the previous vendor's model into a fresh session.
          if (sm.currentModel) {
            sm.currentModel = "";
          }
          // A named agent identity needs the agentInjection capability. If the
          // user somehow switches to a vendor without it on a session that
          // carries agentName (e.g. via a direct WS message), clear the agent
          // identity so the badge doesn't misrepresent an identity that vendor
          // cannot apply.
          // Decided on the resolved capabilities, the same set the agent
          // injection guard in sdk-bridge reads, so the two cannot disagree.
          if (vendorSession.agentName && !sessionCapabilities.capabilitiesFor(sm, msg.vendor).agentInjection) {
            console.warn("[project] set_vendor to " + msg.vendor + " on agent session " + vendorSession.localId +
              " — clearing agentName '" + vendorSession.agentName + "'");
            vendorSession.agentName = null;
          }
          sm.saveSessionFile(vendorSession);
          sm.broadcastSessionList();
        }
      }
      if (msg.vendor) {
        var vendorModels = (sm.modelsByVendor && ownValue(sm.modelsByVendor, msg.vendor)) || [];
        sendTo(ws, {
          type: "model_info",
          model: "",
          models: vendorModels,
          vendor: msg.vendor,
          availableVendors: sm.availableVendors || [],
        });
        // lr-041af8: targeted, not broadcast — set_vendor acts on the
        // requesting client's own session (vendorSession above); broadcasting
        // this reply to every connected client via send() previously stomped
        // on every OTHER session's displayed model with this session's
        // (now-cleared) model, the same cross-session bleed class this task
        // fixes elsewhere. vendorSession may be null (no active session for
        // this ws yet) — effectiveSessionModel handles that by falling back
        // to the shared default, same as every other targeted sender.
        sendTo(ws, configStateFor(vendorSession));
      }
      return true;
    }

    if (msg.type === "set_server_default_model" && msg.model) {
      if (refuseNonAdminServerWide(ws, "set_server_default_model", "Only admins can change the server default model.")) return true;
      if (typeof opts.onSetServerDefaultModel === "function") {
        opts.onSetServerDefaultModel(msg.model);
      }
      // lr-db0437: update the DEFAULT only — never the live session's model.
      // A running session's model is set-in-stone until the user explicitly
      // changes it via set_model; changing the server default must not
      // silently retarget whatever session happens to be focused (that was
      // the "reverse bleed" root cause this task fixes). sm.currentModel is
      // consulted by startQuery's fallback (sdk-bridge.js) as the project/global
      // default, so it follows _savedDefaultModel and moves only with it: a
      // project's own model default outranks the server's.
      if (saveServerDefault("_savedDefaultModel", msg.model, "onGetProjectDefaultModel", "model")) {
        sm.currentModel = msg.model;
      }
      // A default is not any session's value, so no config_state goes out (it
      // would move the model chip of every open session): the Settings pickers
      // are told through saved_defaults.
      serverDefaultChanged();
      pushSavedDefaults();
      return true;
    }

    if (msg.type === "set_project_default_model" && msg.model) {
      if (settingsGate.refuse(ws, msg.type, slug)) return true;
      if (typeof opts.onSetProjectDefaultModel === "function") {
        opts.onSetProjectDefaultModel(slug, msg.model);
      }
      // lr-db0437: same as set_server_default_model above — default-only write.
      sm.currentModel = msg.model;
      sm._savedDefaultModel = msg.model;
      pushSavedDefaults();
      return true;
    }

    if (msg.type === "set_permission_mode" && msg.mode) {
      var session = getSessionForWs(ws);
      var modeVerdict = checkRequestedMode(session, msg.mode, "set_permission_mode");
      if (!modeVerdict.ok) {
        sendTo(ws, { type: "error", text: modeVerdict.error });
        if (!session) return true;
        sm.sendToSession(session, configStateFor(session));
        return true;
      }
      if (session) {
        sdk.setPermissionMode(session, msg.mode).then(function () {
          // Every page on this session, and no other, is told what it now holds.
          sm.sendToSession(session, configStateFor(session));
        });
      }
      return true;
    }

    // Changing a default changes what NEW sessions start in and nothing else.
    // The request may also carry applyToRunning: true, the person's explicit
    // "Apply to running sessions" choice for this one change (it is not a
    // stored setting), which re-modes this project's sessions as well.
    if (msg.type === "set_server_default_mode" && msg.mode) {
      if (refuseDefaultMode(ws, msg)) return true;
      if (typeof opts.onSetServerDefaultMode === "function") {
        opts.onSetServerDefaultMode(msg.mode);
      }
      changeDefaultMode(ws, msg);
      return true;
    }

    if (msg.type === "set_project_default_mode" && msg.mode) {
      if (settingsGate.refuse(ws, msg.type, slug, getProjectOwnerId ? getProjectOwnerId() : null)) return true;
      if (refuseDefaultMode(ws, msg)) return true;
      if (typeof opts.onSetProjectDefaultMode === "function") {
        opts.onSetProjectDefaultMode(slug, msg.mode);
      }
      changeDefaultMode(ws, msg);
      return true;
    }

    if (msg.type === "set_effort" && msg.effort) {
      var session = getSessionForWs(ws);
      // An effort is a session's own setting; with no session there is nothing
      // to set, and the picker goes back to what it shows without one.
      if (!session) {
        sendTo(ws, configStateFor(null));
        return true;
      }
      // The effort is recorded on the session only once the running query has
      // taken it (sdk.setEffort announces it, to that session's clients, then).
      // A refused change is reported by the bridge as an error; the requester's
      // picker is put back on the effort the session still runs at.
      sdk.setEffort(session, msg.effort).then(function (result) {
        if (result && result.ok === false) sendTo(ws, configStateFor(session));
      }).catch(function (err) {
        console.error("[project-sessions] set_effort failed:", (err && err.message) || err);
      });
      return true;
    }

    if (msg.type === "set_server_default_effort" && msg.effort) {
      if (refuseNonAdminServerWide(ws, "set_server_default_effort", "Only admins can change the server default effort level.")) return true;
      if (typeof opts.onSetServerDefaultEffort === "function") {
        opts.onSetServerDefaultEffort(msg.effort);
      }
      saveServerDefault("_savedDefaultEffort", msg.effort, "onGetProjectDefaultEffort", "effort");
      serverDefaultChanged();
      pushSessionSettings();
      return true;
    }

    if (msg.type === "set_project_default_effort" && msg.effort) {
      if (settingsGate.refuse(ws, msg.type, slug)) return true;
      if (typeof opts.onSetProjectDefaultEffort === "function") {
        opts.onSetProjectDefaultEffort(slug, msg.effort);
      }
      sm._savedDefaultEffort = msg.effort;
      pushSessionSettings();
      return true;
    }

    return false;
  }

  return {
    handleConfigMessage: handleConfigMessage,
    checkRequestedMode: checkRequestedMode,
    configStateFor: configStateFor,
    refreshServerDefaults: refreshServerDefaults,
    pushSavedDefaults: pushSavedDefaults,
    pushSessionSettings: pushSessionSettings,
    saveServerDefault: saveServerDefault,
    serverDefaultChanged: serverDefaultChanged,
    refuseNonAdminServerWide: refuseNonAdminServerWide,
    maySetDefault: maySetDefaultMode,
  };
}

module.exports = { attachSessionConfig: attachSessionConfig };
