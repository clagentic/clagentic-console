var fs = require("fs");
var path = require("path");
var usersModule = require("./users");
var userPresence = require("./user-presence");
var { authOf } = require("./project-access");
var osUsersLib = require("./os-users");
var { getCodexConfig } = require("./codex-defaults");
var { promptsFor } = require("./prompt-registry");
var { settingsMessage } = require("./permission-settings");
var userShellSettings = require("./user-shell-settings");
var { rosterMessage, callerOf } = require("./agent-roster-ws");
var { sessionConfigState } = require("./sessions");
var { savedDefaultsMessage } = require("./session-settings");
var activityFeed = require("./activity-feed");
var clientBuildId = require("./client-build-id");
var { createConnectionIdentity } = require("./connection-identity");
var { logField, logText } = require("./log-field");
var { clientIdOf } = require("./prompt-source");
var openSockets = require("./open-sockets");
var { isNobodysBlank } = require("./session-takeover");
// detectLite is cached per-project in project.js and passed via ctx.liteStatus.
// This import is retained only for backward compat if ctx.liteStatus is absent.
var { detectLite } = require("./lite-detect");

var MESSAGE_FAILED = "This message could not be handled. The reason is in the log of the console.";

/**
 * Attach connection/disconnection handlers to a project context.
 *
 * ctx fields:
 *   cwd, slug, isMate, osUsers, debug,
 *   currentVersion, lanHost, sm, tm, nm, clients, send, sendTo,
 *   opts, loopState, loopRegistry, _loop, pushModule,
 *   hydrateImageRefs, broadcastClientCount, broadcastPresence,
 *   getProjectList, getHubSchedules, loadContextSources,
 *   handleMessage, handleDisconnection,
 *   stopFileWatch(ws), stopAllDirWatches(ws),
 *   getProjectOwnerId, setProjectOwnerId, getLatestVersion,
 *   getTitle, getProject,
 *   severalPeople: fn() (project-browser.js; a context without it is one person's)
 */
function attachConnection(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;
  var debug = ctx.debug;
  var currentVersion = ctx.currentVersion;
  var lanHost = ctx.lanHost;
  var sm = ctx.sm;
  var tm = ctx.tm;
  var nm = ctx.nm;
  var clients = ctx.clients;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var opts = ctx.opts;
  var _loop = ctx._loop;
  var _mcp = ctx._mcp;
  var _notifications = ctx._notifications;
  var hydrateImageRefs = ctx.hydrateImageRefs;
  var broadcastClientCount = ctx.broadcastClientCount;
  var broadcastPresence = ctx.broadcastPresence;
  var getProjectList = ctx.getProjectList;
  var getHubSchedules = ctx.getHubSchedules;
  var loadContextSources = ctx.loadContextSources;
  var stopFileWatch = ctx.stopFileWatch;
  var stopAllDirWatches = ctx.stopAllDirWatches;
  var getProjectOwnerId = ctx.getProjectOwnerId;
  var setProjectOwnerId = ctx.setProjectOwnerId;
  var getLatestVersion = ctx.getLatestVersion;
  var getTitle = ctx.getTitle;
  var getProject = ctx.getProject;
  var warmup = ctx.warmup;
  var severalPeople = ctx.severalPeople || function () { return false; };
  var importRefusal = ctx.importRefusal || function () { return ""; };
  // project.js supplies the resolver that refuses an unmapped account; a
  // context built without it (a narrow caller) gets the same fail-closed one.
  var vendorRegistryFor = ctx.vendorRegistryFor ||
    createConnectionIdentity({ osUsers: osUsers, getSm: function () { return sm; } }).vendorRegistryFor;

  // Adapters are initialized lazily: the first websocket connection into
  // this project triggers warmup. Without this guard we would either keep
  // the old eager behavior (30+ Codex processes at daemon start) or run
  // warmup once per reconnect.
  var _warmedUp = false;

  function findRestoredActiveSession(ws, wsUser, allSessions) {
    var active = null;
    var presenceKey = wsUser ? wsUser.id : "_default";
    var storedPresence = userPresence.getPresence(slug, presenceKey);
    if (storedPresence && storedPresence.sessionId) {
      if (sm.sessions.has(storedPresence.sessionId)) {
        active = sm.sessions.get(storedPresence.sessionId);
      } else {
        sm.sessions.forEach(function (s) {
          if (s.cliSessionId && s.cliSessionId === storedPresence.sessionId) active = s;
        });
      }
      if (active && wsUser) {
        if (!usersModule.canAccessSession(wsUser.id, active, { visibility: "public" })) active = null;
      }
      if (active && isNobodysBlank(active, severalPeople)) active = null;
    }
    var candidates = allSessions.filter(function (s) { return !isNobodysBlank(s, severalPeople); });
    if (!active && candidates.length > 0) {
      active = candidates[0];
      for (var fi = 1; fi < candidates.length; fi++) {
        // >= not >: lastActivity has millisecond resolution, and a session
        // manager always creates a blank initial session at construction, so a
        // session created right after it routinely shares its millisecond.
        // candidates are in creation order, so on a tie the later (newer)
        // session must win; strict > made the blank one win, which restored
        // clients into the wrong session on fast hosts.
        if ((candidates[fi].lastActivity || 0) >= (active.lastActivity || 0)) {
          active = candidates[fi];
        }
      }
    }
    return { active: active, storedPresence: storedPresence };
  }

  function handleConnection(ws, wsUser, handleMessage, handleDisconnection) {
    ws._clagenticUser = wsUser || null;
    clients.add(ws);
    broadcastClientCount();

    if (!_warmedUp) {
      _warmedUp = true;
      if (typeof warmup === "function") {
        try { warmup(); }
        catch (e) { console.error("[project-connection] warmup failed for " + slug + ":", e && e.message ? e.message : e); }
      }
    }

    var loopState = _loop.loopState;
    var loopRegistry = _loop.loopRegistry;

    // Resume loop if server restarted mid-execution (deferred so client gets initial state first)
    if (loopState._needsResume) {
      delete loopState._needsResume;
      setTimeout(function() { _loop.resumeLoop(); }, 500);
    }

    var projectOwnerId = getProjectOwnerId();

    // Send cached state
    var _userId = ws._clagenticUser ? ws._clagenticUser.id : null;
    var _filteredProjects = getProjectList(_userId, authOf(ws));
    var title = getTitle();
    var project = getProject();
    var ownerLocked = osUsersLib.isOwnerLockedProject(osUsers, cwd);
    var allSessions = [].concat(Array.from(sm.sessions.values())).filter(function (s) { return !s.hidden; });
    if (wsUser) {
      allSessions = allSessions.filter(function (s) {
        return usersModule.canAccessSession(wsUser.id, s, { visibility: "public" });
      });
    }
    var restoredState = findRestoredActiveSession(ws, wsUser, allSessions);
    var restoredActive = restoredState.active;
    var initialVendor = (restoredActive && restoredActive.vendor) || sm.defaultVendor || "claude";
    var initialModels = (sm.modelsByVendor && sm.modelsByVendor[initialVendor]) || sm.availableModels || [];
    // Use the liteStatus cached at project-context creation time (project.js) to
    // avoid a synchronous execFileSync("which",...) on every WS connect.
    var _liteStatus = ctx.liteStatus || detectLite();
    var infoMsg = { type: "info", cwd: cwd, slug: slug, project: title || project, version: currentVersion, buildId: clientBuildId.get(), debug: !!debug, osUsers: osUsers, lanHost: lanHost, projectCount: _filteredProjects.length, projects: _filteredProjects, projectOwnerId: projectOwnerId, ownerLocked: ownerLocked, liteInstalled: _liteStatus.installed, liteHome: _liteStatus.liteHome };
    sendTo(ws, infoMsg);
    // What this person may do, for a page that connects again after a change.
    if (wsUser) sendTo(ws, { type: "my_permissions", permissions: usersModule.getEffectivePermissions(wsUser, osUsers), importRefusal: importRefusal(ws) });
    // Update notifications are pushed on a scheduled interval (see
    // scheduleUpdateBroadcast). We no longer push on connect to avoid
    // re-triggering the banner on every page refresh.
    // The list of the session this client is restored into, not whichever
    // session reported last.
    var _slashCmds = sm.slashCommandsFor(restoredActive, initialVendor);
    if (_slashCmds) {
      sendTo(ws, { type: "slash_commands", commands: _slashCmds, vendor: initialVendor });
    }
    // lr-041af8: hydrate from the session this client is about to restore
    // into (restoredActive, resolved above), not the shared project/global
    // default. Every reconnect/page-load previously hydrated the chip from
    // sm.currentModel regardless of which model the restored session had
    // actually persisted (sessions.js's buildMetaLine/loadSessions round-trip
    // it correctly to disk — only this display path never consulted it) —
    // the root cause of "picked opus 4.7, session ran on it, chip still says
    // sonnet after a reconnect." See effectiveSessionModel() in sessions.js.
    // Install state is per OS identity; a connection is told its own.
    var _initialModel = sm.effectiveSessionModel(restoredActive);
    if (_initialModel) {
      sendTo(ws, { type: "model_info", model: _initialModel, models: initialModels, vendor: initialVendor, availableVendors: sm.availableVendors || [] });
    }
    sendTo(ws, vendorRegistryFor(ws));
    sendTo(ws, sessionConfigState(restoredActive, sm));
    // What the Settings default pickers show: the saved defaults, read from the
    // stores (so after a restart they are the ones set before).
    sendTo(ws, savedDefaultsMessage(opts, slug));
    if (typeof opts.onGetPermissionSettings === "function") {
      sendTo(ws, settingsMessage(opts.onGetPermissionSettings()));
    }
    if (typeof opts.onGetUserShellSettings === "function") {
      sendTo(ws, userShellSettings.settingsMessage(opts.onGetUserShellSettings()));
    }
    if (typeof opts.onGetPromptExpirySettings === "function") {
      sendTo(ws, opts.onGetPromptExpirySettings());
    }
    // Every client holds the roster's avatar choices from the start: a transcript
    // draws agents before the Team view is ever opened.
    // The roster is filtered to what this connection may read, as on request.
    if (opts.agentRoster) sendTo(ws, rosterMessage(opts.agentRoster, callerOf(ws)));
    sendTo(ws, { type: "term_list", terminals: tm.list(ws) });
    // Context sources sent after session is resolved (per-session storage)
    sendTo(ws, { type: "notes_list", notes: nm.list() });
    sendTo(ws, { type: "loop_registry_updated", records: getHubSchedules(_userId, authOf(ws)) });
    _loop.sendConnectionState(ws);
    if (_mcp) _mcp.sendConnectionState(ws);
    if (_notifications) _notifications.sendConnectionState(ws, sendTo);
    // What the console is doing, waiting on and has done, in place of the
    // notification list a connect used to carry.
    activityFeed.current().connect(ws, sendTo);
    // Session list (filtered for access control)
    // Use the canonical mapper from sessions.js
    var activeId = restoredActive ? restoredActive.localId : sm.activeSessionId;
    sendTo(ws, {
      type: "session_list",
      sessions: allSessions.map(function (s) { return sm.mapSessionForClient(s, activeId); }),
    });

    // Restore active session for this client from server-side presence
    var active = restoredState.active;
    var presenceKey = wsUser ? wsUser.id : "_default";
    var storedPresence = restoredState.storedPresence;
    var autoCreated = false;
    if (!active) {
      var autoOpts = {};
      if (wsUser) autoOpts.ownerId = wsUser.id;
      // TODO(lr-f311): defer createSession until first user message — every
      // network blip or browser reload creates an empty session file here.
      // The reconnect/presence path is subtle; fix deferred to a follow-up PR.
      active = sm.createSession(autoOpts, ws);
      autoCreated = true;
    }
    if (active && !autoCreated) {
      ws._clagenticActiveSession = active.localId;
      // Load history from disk before checking hasHistory — the session may have
      // been evicted from the LRU cache (lr-f311 lazy load), in which case
      // active.history is [] in memory even though the session file has content.
      //
      // This must run before the ownership-claim save below (lr-768c9e): if an
      // unowned session was evicted, active.history is [] in memory. Claiming
      // ownership and calling saveSessionFile() first would serialize that
      // empty array and truncate the on-disk history. Loading history first
      // guarantees saveSessionFile() has the full in-memory history to persist.
      sm.loadSessionHistory(active);
      // With several people, looking at a session makes nobody its owner
      // (session-takeover.js).
      if (!active.ownerId && wsUser && !severalPeople()) {
        active.ownerId = wsUser.id;
        sm.saveSessionFile(active);
      }
      // lr-f36626: console-driven AUTO-RESUME for a session that was force-
      // evicted under memory pressure while it had a live background child
      // (see lib/memory-shed.js's liveChildReclaims handling). The eviction
      // itself never killed queryInstance — the child kept running — so
      // "resume" here means: this is the first console reconnect since the
      // reclaim, the durable checkpoint (the on-disk session file, already
      // reloaded by loadSessionHistory above) is what the operator sees, and
      // the flag is cleared so this fires exactly once, not on every
      // subsequent reconnect to the same session.
      if (active.pendingAutoResume) {
        active.pendingAutoResume = false;
        sm.saveSessionFile(active);
      }
      // lr-2ea2a7: hasHistory uses the ABSOLUTE count (_historyBaseIndex +
      // heap length), not the raw heap length — with a bounded tail-loaded
      // session the heap length alone is still correct here (a session with
      // ANY persisted history always has a non-empty tail once loaded), but
      // the absolute form is the more defensible invariant to depend on and
      // matches how every other index/count in the wire contract is derived
      // post-lr-2ea2a7.
      var _hasHistory = ((active._historyBaseIndex || 0) + active.history.length) > 0;
      // lr-041af8: carry the restored session's own effective model — see
      // effectiveSessionModel() in sessions.js and the model_info/config_state
      // fix above in this same connect handler.
      // This hydration send previously omitted isProcessing — sessions.js's
      // switchSession() send DOES carry it, but a client that hydrates via
      // THIS path (fresh connect / reconnect) never got the authoritative
      // reconciled value here, only via the separate status:"processing"
      // send below (guarded by active.isProcessing) — and that separate
      // message carried no session-scoping (see localId note below), so a
      // client's derived 'sessionIsProcessing' could lag or desync from
      // server truth across a reconnect. Carrying it directly on
      // session_switched matches switchSession() and gives the client a
      // single authoritative snapshot value to reconcile the footer against.
      sendTo(ws, sm.buildSessionSwitchedMessage(active, _hasHistory, ws._clagenticUser));
      // Send per-session context sources
      var sessionSources = loadContextSources(slug, active.localId);
      sendTo(ws, { type: "context_sources_state", active: sessionSources });

      // Use sm.replayHistory so history is guaranteed loaded from disk (handles
      // LRU eviction) and the replay logic stays in one place.
      sm.replayHistory(active, undefined, ws, hydrateImageRefs);

      if (active.isProcessing) {
        // Carry localId so the client can session-scope this edge (matching
        // the scheduled_message_* pattern) instead of writing the global
        // 'processing' latch blind to which session it belongs to.
        sendTo(ws, { type: "status", status: "processing", localId: active.localId });
      }
      var tasksMsg = sm.buildBackgroundTasksMessage(active);
      if (tasksMsg) sendTo(ws, tasksMsg);
      promptsFor(sm).pendingMessages(active).forEach(function (pendingMsg) {
        sendTo(ws, pendingMsg);
      });
      // Every reader is shown what waits. With several accounts, kept text comes
      // on a connect only to the owner of a private session.
      var ownPrivate = active.sessionVisibility === "private" && !!wsUser && active.ownerId === wsUser.id;
      sm.sendWaitingChat(active, ws, !ownPrivate && !!(ctx.severalPeople && ctx.severalPeople()));
    }

    if (active) {
      userPresence.setPresence(slug, presenceKey, active.localId, storedPresence ? storedPresence.mateDm : null);
      // For auto-created sessions, apply project email defaults
      if (autoCreated) {
        var _emailMod = ctx._email;
        var _saveCtx = ctx.saveContextSources;
        if (_emailMod && _emailMod.getEmailDefaults && _saveCtx) {
          var emailDefs = _emailMod.getEmailDefaults();
          if (emailDefs.length > 0) {
            var defSources = emailDefs.map(function (id) { return "email:" + id; });
            _saveCtx(slug, active.localId, defSources);
            sendTo(ws, { type: "context_sources_state", active: defSources });
          } else {
            sendTo(ws, { type: "context_sources_state", active: [] });
          }
        } else {
          sendTo(ws, { type: "context_sources_state", active: [] });
        }
      }
    }
    // After session_switched, whose handler on the page clears these values.
    sendTo(ws, Object.assign({ type: "codex_config" }, getCodexConfig(active, sm)));
    broadcastPresence();

    // One journal line per socket, so a tab holding more than one is visible
    // from the daemon. Identifiers only: never the ticket, cookies, headers or
    // remote address. The client id is the same label prompt sources carry.
    ws._clagenticConnectedAt = Date.now();
    openSockets.opened(slug);
    console.log("[connection] connect: project=" + logField(slug)
      + " client=" + logField(clientIdOf(ws))
      + " user=" + logField(_userId)
      + " session=" + logField(ws._clagenticActiveSession));

    ws.on("message", function (raw) {
      var msg;
      try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
      // Covers what is thrown while this message is handled.
      try {
        handleMessage(ws, msg);
      } catch (err) {
        reportFailedMessage(ws, msg, err);
      }
    });

    ws.on("close", function () {
      // One ended for lost rights has been disconnected already.
      if (!ws._clagenticEnded) handleDisconnection(ws);
    });

    // Per-client socket faults (e.g. ECONNRESET when a phone/browser drops
    // WiFi mid-connection) emit 'error' on the ws instance. Without a
    // listener, EventEmitter re-throws, which reaches the daemon's
    // uncaughtException handler and tears down every project/session
    // (gracefulShutdown) for a single client's network blip. Log and drop
    // only this socket; 'close' still fires afterward and runs the normal
    // handleDisconnection cleanup.
    ws.on("error", function (err) {
      console.error("[project-connection] client socket error for " + slug + ":", err && err.message ? err.message : err);
      try { ws.terminate(); } catch (e) {}
    });
  }

  // One log line and an error for the sender. The message itself is not logged:
  // only its type, and only when that is a string.
  function reportFailedMessage(ws, msg, err) {
    var type = msg && typeof msg.type === "string" ? msg.type : null;
    console.error("[project-connection] message failed: project=" + logField(slug)
      + " client=" + logField(clientIdOf(ws))
      + " type=" + logField(type)
      + " error=" + logText((err && err.stack) || err, 2000));
    sendTo(ws, { type: "error", text: MESSAGE_FAILED });
  }

  // Logs the disconnect and leaves the open-socket count, once per socket, so
  // a repeated close cannot drive the count below the truth. Project destroy
  // calls it too: its ws.close() only starts the handshake, and the close
  // event can arrive long after the project is gone.
  function recordDisconnect(ws) {
    if (!ws._clagenticConnectedAt) return;
    var _seconds = Math.round((Date.now() - ws._clagenticConnectedAt) / 1000);
    ws._clagenticConnectedAt = 0;
    openSockets.closed(slug);
    console.log("[connection] disconnect: project=" + logField(slug)
      + " client=" + logField(clientIdOf(ws))
      + " user=" + logField(ws._clagenticUser ? ws._clagenticUser.id : null)
      + " session=" + logField(ws._clagenticActiveSession)
      + " duration_s=" + _seconds);
  }

  function handleDisconnection(ws) {
    recordDisconnect(ws);
    if (ws._clagenticActiveSession) {
      var dcPresKey = ws._clagenticUser ? ws._clagenticUser.id : "_default";
      var dcExisting = userPresence.getPresence(slug, dcPresKey);
      userPresence.setPresence(slug, dcPresKey, ws._clagenticActiveSession, dcExisting ? dcExisting.mateDm : null);
    }
    tm.detachAll(ws);
    clients.delete(ws);
    // Watches belong to the connection that opened them.
    stopFileWatch(ws);
    stopAllDirWatches(ws);
    broadcastClientCount();
    broadcastPresence();
  }

  return {
    handleConnection: handleConnection,
    handleDisconnection: handleDisconnection,
    recordDisconnect: recordDisconnect,
  };
}

module.exports = { attachConnection: attachConnection };
