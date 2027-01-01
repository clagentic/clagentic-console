var { getNewWorkRefusal } = require("./new-work-gate");
var agentsFavorites = require("./agents-favorites");
var sessionActivity = require("./session-activity");
var { promptsFor } = require("./prompt-registry");
var promptSource = require("./prompt-source");
var { attachPromptResponses } = require("./project-prompt-responses");
var { attachSessionGrants } = require("./project-session-grants");
var { attachSessionTasks } = require("./project-session-tasks");
var { attachSessionRuntime } = require("./project-session-runtime");
var { ownValue } = require("./prompt-kinds/codecs");
var { logField, logText } = require("./log-field");
var { isSafeSessionId } = require("./session-id");
var { composeSettings } = require("./session-settings-file");
var { carriedSessionSettings } = require("./session-settings");
var { titleGiven } = require("./session-title");
var { logSwallowed } = require("./log-swallowed");
var { isKnownVendor, registry: yokeRegistry } = require("./yoke");
var { attachPermissionSettings, isServerAdmin } = require("./project-permission-settings");
var { attachPromptExpirySettings } = require("./project-prompt-expiry-settings");
var { createProjectSettingsGate } = require("./project-settings-gate");
var { attachSessionFlags } = require("./project-sessions-flags");
var { attachSessionConfig } = require("./project-sessions-config");
var { attachSessionTuning } = require("./project-sessions-tuning");
var { attachSessionFeatures } = require("./project-sessions-features");
var { attachAgents } = require("./project-sessions-agents");
var { attachPresenceRelay } = require("./project-sessions-presence");
var { attachDaemonSettings, PROCESS_STATS_BASE_FIELD_KEYS } = require("./project-sessions-daemon");
var { attachProjectManagement } = require("./project-sessions-projects");
var { attachLiteIntegration } = require("./project-sessions-lite");
var threadCut = require("./thread-cut");
var { messageUUIDEntry } = require("./sessions");
var { lessApproving } = require("./permission-mode-policy");

var REWIND_REFUSED = "Only the owner of this session, or somebody who may delete sessions, can rewind it.";

/**
 * Attach session management (lifecycle, history, rewind, fork) to a project
 * context, and chain the one-concern handler modules that hold the rest of the
 * session message surface: prompts, grants, permission and expiry settings,
 * model/vendor/mode/effort config, betas/thinking/codex tuning, agents,
 * presence relays, daemon settings, project management and Lite.
 *
 * ctx fields:
 *   cwd, slug, isMate, osUsers, debug, currentVersion,
 *   sm, sdk, tm, clients,
 *   send, sendTo, sendToAdmins, sendToSession, sendToSessionOthers,
 *   opts, usersModule, matesModule, pushModule,
 *   getSessionForWs, getLinuxUserForSession, ensureProjectAccessForSession,
 *   hydrateImageRefs, onProcessingChanged, broadcastPresence,
 *   adapter, getProjectList, getProjectCount, getScheduleCount,
 *   moveScheduleToProject, moveAllSchedulesToProject, getHubSchedules,
 *   fetchVersion, isNewer, onCreateWorktree, IGNORED_DIRS,
 *   getProjectOwnerId, setProjectOwnerId,
 *   getUpdateChannel, setUpdateChannel,
 *   getLatestVersion, setLatestVersion
 */
function attachSessions(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;
  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var clients = ctx.clients;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var sendToSession = ctx.sendToSession;
  var sendToSessionOthers = ctx.sendToSessionOthers;
  var opts = ctx.opts;
  var usersModule = ctx.usersModule;
  var projectAccess = ctx.projectAccess;
  var pushModule = ctx.pushModule;
  var getSessionForWs = ctx.getSessionForWs;
  var ensureProjectAccessForSession = ctx.ensureProjectAccessForSession;
  var hydrateImageRefs = ctx.hydrateImageRefs;
  var onProcessingChanged = ctx.onProcessingChanged;
  var broadcastPresence = ctx.broadcastPresence;
  var adapter = ctx.adapter;
  var loadContextSources = ctx.loadContextSources;
  var saveContextSources = ctx.saveContextSources;

  // The shared rule for every project- or folder-scoped setting write.
  var settingsGate = createProjectSettingsGate({
    projectAccess: projectAccess, usersModule: usersModule, osUsers: osUsers, sendTo: sendTo,
  });

  var promptResponses = attachPromptResponses({
    sm: sm,
    sdk: sdk,
    send: send,
    sendTo: sendTo,
    sendToSession: sendToSession,
    getSessionForWs: getSessionForWs,
    onProcessingChanged: onProcessingChanged,
    ensureProjectAccessForSession: ensureProjectAccessForSession,
  });
  var sessionGrants = attachSessionGrants({
    sm: sm,
    sendTo: sendTo,
    sendToSessionOthers: sendToSessionOthers,
    getSessionForWs: getSessionForWs,
  });
  var sessionTasks = attachSessionTasks({
    sm: sm,
    sdk: sdk,
    sendTo: sendTo,
    getSessionForWs: getSessionForWs,
    projectAccess: projectAccess,
  });
  var sessionRuntime = attachSessionRuntime({
    sm: sm,
    sendTo: sendTo,
    sendToSessionOthers: sendToSessionOthers,
    getSessionForWs: getSessionForWs,
    projectAccess: projectAccess,
    adapter: adapter,
    cwd: cwd,
  });
  var sessionConfig = attachSessionConfig({
    slug: slug,
    osUsers: osUsers,
    sm: sm,
    sdk: sdk,
    clients: clients,
    send: send,
    sendTo: sendTo,
    opts: opts,
    projectAccess: projectAccess,
    adapter: adapter,
    settingsGate: settingsGate,
    getSessionForWs: getSessionForWs,
    getProjectOwnerId: ctx.getProjectOwnerId,
    getLinuxUserForWs: ctx.getLinuxUserForWs,
    vendorRegistryFor: ctx.vendorRegistryFor,
  });
  var sessionTuning = attachSessionTuning({
    slug: slug,
    sm: sm,
    opts: opts,
    sendTo: sendTo,
    sendToSession: sendToSession,
    settingsGate: settingsGate,
    getSessionForWs: getSessionForWs,
    configStateFor: sessionConfig.configStateFor,
    pushSavedDefaults: sessionConfig.pushSavedDefaults,
    pushSessionSettings: sessionConfig.pushSessionSettings,
    saveServerDefault: sessionConfig.saveServerDefault,
    serverDefaultChanged: sessionConfig.serverDefaultChanged,
    refuseNonAdminServerWide: sessionConfig.refuseNonAdminServerWide,
    sdk: sdk,
  });
  var sessionFeatures = attachSessionFeatures({
    slug: slug,
    opts: opts,
    sendTo: sendTo,
    settingsGate: settingsGate,
    getProjectOwnerId: ctx.getProjectOwnerId,
    getAccessOwnerId: ctx.getAccessOwnerId,
    maySetDefault: sessionConfig.maySetDefault,
    pushSavedDefaults: sessionConfig.pushSavedDefaults,
    serverDefaultChanged: sessionConfig.serverDefaultChanged,
  });
  var permissionSettings = attachPermissionSettings({
    slug: slug,
    sendTo: sendTo,
    send: send,
    opts: opts,
    projectAccess: projectAccess,
    checkRequestedMode: sessionConfig.checkRequestedMode,
  });
  var promptExpirySettings = attachPromptExpirySettings({
    slug: slug,
    sendTo: sendTo,
    send: send,
    opts: opts,
    projectAccess: projectAccess,
    sm: sm,
    getSessionForWs: getSessionForWs,
  });
  var agents = attachAgents({
    cwd: cwd,
    sm: sm,
    send: send,
    sendTo: sendTo,
    usersModule: usersModule,
    osUsers: osUsers,
  });
  var presenceRelay = attachPresenceRelay({ sendToSessionOthers: sendToSessionOthers });
  var daemonSettings = attachDaemonSettings({
    slug: slug,
    sm: sm,
    sdk: sdk,
    tm: ctx.tm,
    clients: clients,
    send: send,
    sendTo: sendTo,
    opts: opts,
    pushModule: pushModule,
    currentVersion: ctx.currentVersion,
    fetchVersion: ctx.fetchVersion,
    isNewer: ctx.isNewer,
    getLatestVersion: ctx.getLatestVersion,
    setLatestVersion: ctx.setLatestVersion,
    getUpdateChannel: ctx.getUpdateChannel,
    setUpdateChannel: ctx.setUpdateChannel,
    refuseNonAdminServerWide: sessionConfig.refuseNonAdminServerWide,
  });
  var projectManagement = attachProjectManagement({
    cwd: cwd,
    slug: slug,
    osUsers: osUsers,
    send: send,
    sendTo: sendTo,
    opts: opts,
    usersModule: usersModule,
    projectAccess: projectAccess,
    settingsGate: settingsGate,
    getScheduleCount: ctx.getScheduleCount,
    moveScheduleToProject: ctx.moveScheduleToProject,
    moveAllSchedulesToProject: ctx.moveAllSchedulesToProject,
    getHubSchedules: ctx.getHubSchedules,
    broadcastHubSchedules: ctx.broadcastHubSchedules,
    onCreateWorktree: ctx.onCreateWorktree,
    IGNORED_DIRS: ctx.IGNORED_DIRS,
    getProjectOwnerId: ctx.getProjectOwnerId,
    setProjectOwnerId: ctx.setProjectOwnerId,
  });
  var liteIntegration = attachLiteIntegration({
    cwd: cwd,
    slug: slug,
    osUsers: osUsers,
    sendTo: sendTo,
    settingsGate: settingsGate,
    getProjectOwnerId: ctx.getProjectOwnerId,
    projectAccess: projectAccess,
    usersModule: usersModule,
  });
  var sessionFlags = attachSessionFlags({
    sm: sm,
    sendTo: sendTo,
    usersModule: usersModule,
    broadcastPresence: broadcastPresence,
  });

  var configStateFor = sessionConfig.configStateFor;
  var codexConfigFor = sessionTuning.codexConfigFor;

  // Archive and unarchive requests in flight, by session, so they run in order.
  var archiveQueue = new Map();

  // The line that says why a session's agent cannot do what a capability gates:
  // the agent's own, else the ledger's.
  function vendorCapabilityReason(session, key) {
    var vendorId = session.vendor || sm.defaultVendor;
    var own = yokeRegistry.isKnown(vendorId) ? yokeRegistry.get(vendorId).capabilityReasons[key] : "";
    return own || yokeRegistry.capabilityReasons()[key];
  }

  // A turn of this session's own is open, whoever started it (a turn the agent
  // starts itself sets no isProcessing; see streamTurnOpen).
  function turnIsRunning(session) {
    return !!(session.isProcessing || session.streamTurnOpen);
  }

  // How many history entries the session has recorded, trimming of the heap
  // tail included: it only grows while the session records.
  function recordedCount(session) {
    return (session._historyBaseIndex || 0) + session.history.length;
  }

  // What the session recorded after its first `count` entries, or null when that
  // can no longer be looked at: the head of its history was trimmed past there,
  // or the history is no longer held.
  function recordedSince(session, count) {
    var from = count - (session._historyBaseIndex || 0);
    if (from < 0 || from > session.history.length) return null;
    return session.history.slice(from);
  }

  // The thread a rewind to messageUUIDs[targetIdx] moves the session to, for an
  // agent that keeps its own threads: a fork of the session's thread through the
  // last turn before the target, or null when the target is the first message
  // (no fork: the next query starts a new thread). The source thread is only read
  // by the fork, never changed. Throws, having changed nothing, when the target
  // is unknown, its cut cannot be named, or a turn started meanwhile.
  async function forkBeforeTarget(session, targetIdx) {
    if (targetIdx < 0) throw new Error("That message is not in this session's history.");
    var cut = threadCut.lastTurnBefore(session.messageUUIDs, targetIdx);
    if (!cut.ok) throw new Error(cut.reason);
    if (!cut.turnId) return { threadId: null, turnIds: null };
    var recordedBefore = recordedCount(session);
    var forked = await sdk.forkSession(session, null, { lastTurnId: cut.turnId }, { sameSession: true });
    // A message sent while the fork ran starts on the thread being left, and may
    // have finished by now; moving on would trim it from the session although it
    // was acknowledged. An open turn, or anything a turn records since the fork
    // began (only this session can run a turn on it, so another writer never
    // trips this), ends the rewind: the fork stands unused, the source and the
    // session keep everything, and the rewind can be asked again. A diagnostic is
    // a notice of the agent, which can arrive at any time and holds nothing of
    // the conversation. Every other type counts.
    var since = recordedSince(session, recordedBefore);
    if (turnIsRunning(session) || !since || since.some(function (entry) { return entry.type !== "diagnostic"; })) {
      throw new Error("A turn ran in this session while the thread was being rewound, so nothing was changed. Rewind again.");
    }
    // An archived session moves to a thread that is archived too, before anything
    // changes; when the agent refuses, the rewind ends with the fork unused.
    if (session.archived) await sdk.setVendorSessionArchived(session, true, forked.sessionId);
    return { threadId: forked.sessionId, turnIds: forked.turnIds };
  }

  function indexOfMessage(session, uuid) {
    for (var i = 0; i < session.messageUUIDs.length; i++) {
      if (session.messageUUIDs[i].uuid === uuid) return i;
    }
    return -1;
  }

  // Says why and answers true when this connection may not rewind the session.
  function refuseRewind(ws, session) {
    if (projectAccess.canRewindSession(ws._clagenticUser, session, projectAccess.authOf(ws))) return false;
    sendTo(ws, { type: "rewind_error", text: REWIND_REFUSED });
    return true;
  }

  function handleSessionsMessage(ws, msg) {

    if (promptResponses.handlePromptMessage(ws, msg)) return true;
    if (sessionGrants.handleGrantMessage(ws, msg)) return true;
    if (sessionTasks.handleTaskMessage(ws, msg)) return true;
    if (sessionRuntime.handleRuntimeMessage(ws, msg)) return true;
    if (permissionSettings.handlePermissionSettingsMessage(ws, msg)) return true;
    if (promptExpirySettings.handlePromptExpiryMessage(ws, msg)) return true;
    if (sessionConfig.handleConfigMessage(ws, msg)) return true;
    if (sessionTuning.handleTuningMessage(ws, msg)) return true;
    if (sessionFeatures.handleFeatureMessage(ws, msg)) return true;
    if (agents.handleAgentsMessage(ws, msg)) return true;
    if (presenceRelay.handlePresenceMessage(ws, msg)) return true;
    if (daemonSettings.handleDaemonMessage(ws, msg)) return true;
    if (projectManagement.handleProjectMessage(ws, msg)) return true;
    if (liteIntegration.handleLiteMessage(ws, msg)) return true;
    if (sessionFlags.handleSessionFlagMessage(ws, msg)) return true;

    if (msg.type === "push_subscribe") {
      var _pushUserId = ws._clagenticUser ? ws._clagenticUser.id : null;
      if (pushModule && msg.subscription) pushModule.addSubscription(msg.subscription, msg.replaceEndpoint, _pushUserId);
      return true;
    }

    if (msg.type === "load_more_history") {
      var session = getSessionForWs(ws);
      if (!session || typeof msg.before !== "number") return true;
      var before = msg.before;
      var targetFrom = typeof msg.target === "number" ? msg.target : before - sm.HISTORY_PAGE_SIZE;
      var baseIndex = session._historyBaseIndex || 0;
      // lr-2ea2a7: `before`/`targetFrom` are ABSOLUTE indices per the wire
      // contract (client only ever sees absolute indices from history_meta /
      // a prior history_prepend). Once the heap array can be trimmed, this
      // window can land at or above baseIndex (served from heap, translating
      // absolute<->heap-relative around the existing turn-boundary helpers)
      // or below it (no longer in heap — bounded disk read of the full
      // on-disk history, using the SAME turn-boundary/visibility helpers
      // against that array with absolute indices directly, since index 0 of
      // a fresh disk read IS absolute index 0). Either path is a rare
      // user-initiated scroll-up action — an O(file) disk read is acceptable
      // here and does not retain anything in session.history/heap state.
      var from, to, items;
      if (Math.max(0, targetFrom) >= baseIndex) {
        var heapTargetFrom = Math.max(0, targetFrom) - baseIndex;
        var heapBefore = before - baseIndex;
        var heapFrom = sm.findTurnBoundary(session.history, heapTargetFrom);
        // Extend backward turn-boundary by turn-boundary (bounded — see
        // extendWindowForVisibility) until the page contains at least one
        // visibly-rendering event. Otherwise a page landing entirely on
        // invisible-yield events (todo/task bookkeeping, hidden plan tools,
        // state events, thinking deltas) advances historyFrom but renders
        // nothing — "Load earlier" appears to do nothing (lr-c24b).
        heapFrom = sm.extendWindowForVisibility(session.history, heapFrom, heapBefore);
        from = baseIndex + heapFrom;
        to = before;
        var annotateHeap = promptsFor(sm).replayAnnotator(session, session.history, heapFrom);
        items = session.history.slice(heapFrom, heapBefore).map(function (it, k) {
          return sm.stampHistoryIndex(hydrateImageRefs(annotateHeap(it)), from + k);
        });
      } else {
        var diskHistory = sm.readSessionHistoryFromDisk(session);
        var diskFrom = sm.findTurnBoundary(diskHistory, Math.max(0, targetFrom));
        diskFrom = sm.extendWindowForVisibility(diskHistory, diskFrom, before);
        from = diskFrom;
        to = before;
        var annotateDisk = promptsFor(sm).replayAnnotator(session, diskHistory, diskFrom);
        items = diskHistory.slice(diskFrom, before).map(function (it, k) {
          return sm.stampHistoryIndex(hydrateImageRefs(annotateDisk(it)), diskFrom + k);
        });
      }
      sendTo(ws, {
        type: "history_prepend",
        items: items,
        meta: { from: from, to: to, hasMore: from > 0 },
      });
      return true;
    }

    if (msg.type === "new_session") {
      var newSessionRefusal = getNewWorkRefusal();
      if (newSessionRefusal) {
        sendTo(ws, { type: "toast", level: "warn", message: newSessionRefusal, duration: 8000 });
        return true;
      }
      var sessionOpts = {};
      if (ws._clagenticUser) sessionOpts.ownerId = ws._clagenticUser.id;
      if (msg.sessionVisibility) sessionOpts.sessionVisibility = msg.sessionVisibility;
      if (isKnownVendor(msg.vendor)) sessionOpts.vendor = msg.vendor;
      if (msg.agentName && typeof msg.agentName === "string") {
        sessionOpts.agentName = msg.agentName;
        try { agentsFavorites.touchRecent({ name: msg.agentName }); }
        catch (e) { /* recents are best-effort */ }
      }
      var newSess = sm.createSession(sessionOpts, ws);
      // Seed the per-session model from the project/global DEFAULT
      // (sm._savedDefaultModel, populated at project startup from
      // onGetProjectDefaultModel/onGetServerDefaultModel — see lib/project.js)
      // so the first query uses the right value even before the user changes
      // anything. Seeding from sm.currentModel directly is wrong: that field
      // also mirrors whatever model the CURRENTLY ACTIVE session happens to be
      // using, so a brand-new session would inherit another session's
      // in-progress choice instead of the actual saved default.
      // The mode is given by sm.createSession from sm._savedDefaultMode and is
      // saved with the session, so it is not copied here.
      newSess.model = sm._savedDefaultModel || null;
      ws._clagenticActiveSession = newSess.localId;
      sendTo(ws, codexConfigFor(newSess));
      // Apply project-level email defaults to new session
      if (typeof ctx._email === "object" && ctx._email.getEmailDefaults) {
        var emailDefaults = ctx._email.getEmailDefaults();
        if (emailDefaults.length > 0) {
          var defaultSources = emailDefaults.map(function (id) { return "email:" + id; });
          saveContextSources(slug, newSess.localId, defaultSources);
          sendTo(ws, { type: "context_sources_state", active: defaultSources });
        }
      }
      broadcastPresence();
      return true;
    }

    // lr-13c047 (Badge A non-switch clear path): let a client dismiss the
    // Projects-tab cross-project unread badge for a specific project without
    // requiring a full switch/connect to that project — previously the only
    // clear path was connect-time (lib/server.js onConnection) or the
    // same-project switchSession zeroing. slug is validated against the
    // live project registry indirectly: markCrossProjectRead only mutates
    // this ws's own crossProjectUnread map, so an invalid/unknown slug is
    // harmless (its prefix simply matches nothing).
    if (msg.type === "mark_cross_project_read") {
      if (opts && typeof opts.markCrossProjectRead === "function" && typeof msg.slug === "string" && msg.slug) {
        opts.markCrossProjectRead(ws, msg.slug);
      }
      return true;
    }

    if (msg.type === "bulk_delete_sessions") {
      if (!Array.isArray(msg.sessionIds) || msg.sessionIds.length === 0) return true;
      // Same permission as delete_session; the per-session access check below is not a substitute.
      if (ws._clagenticUser) {
        var bulkPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!bulkPerms.sessionDelete) {
          sendTo(ws, { type: "error", text: "You do not have permission to delete sessions" });
          return true;
        }
      }
      var deletableIds = [];
      for (var di = 0; di < msg.sessionIds.length; di++) {
        var bulkId = msg.sessionIds[di];
        if (typeof bulkId !== "number") continue;
        var bulkTarget = sm.sessions.get(bulkId);
        if (!bulkTarget) continue;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, bulkTarget, { visibility: "public" })) continue;
        }
        deletableIds.push(bulkId);
      }
      if (deletableIds.length > 0) {
        sm.deleteSessionsBulk(deletableIds, ws);
      }
      return true;
    }

    if (msg.type === "resume_session") {
      if (!msg.cliSessionId) return true;
      // The resume that injected input uses too (session-resume.js): vendor,
      // agent and granted tools come from the stored meta record, so a resume
      // never silently falls back to the project's default vendor.
      // With a Linux account per person an import is the asker's own
      // conversation, read from their home, and the session is theirs.
      var resumeLinuxUser = osUsers && ws._clagenticUser && ws._clagenticUser.linuxUser ? ws._clagenticUser.linuxUser : null;
      require("./session-resume").resumeStoredSession({
        sm: sm,
        cwd: cwd,
        importRefusal: projectAccess.importRefusal(ws._clagenticUser, projectAccess.authOf(ws)),
        getSessionInfo: function (id) {
          return sdk.findVendorSessionInfo(id, { linuxUser: resumeLinuxUser });
        },
        readHistory: osUsers ? function (dir, id) { return sdk.readConversation(id, { linuxUser: resumeLinuxUser }); } : null,
        importer: osUsers ? { ownerId: (ws._clagenticUser && ws._clagenticUser.id) || null } : null,
      }, msg.cliSessionId, { ws: ws }).then(function (resumed) {
        if (resumed) {
          ws._clagenticActiveSession = resumed.localId;
          sendTo(ws, codexConfigFor(resumed));
        }
      }, function (err) {
        console.error("[project-sessions] resume_session failed: project=" + logField(slug)
          + " session=" + logField(msg.cliSessionId) + " reason="
          + logText(err && err.message ? err.message : err));
        sendTo(ws, { type: "error", text: "Could not resume this session: " + (err && err.message ? err.message : err) });
      });
      return true;
    }

    if (msg.type === "list_cli_sessions") {
      // Asked before any record, agent or transcript is looked at.
      var listRefusal = projectAccess.importRefusal(ws._clagenticUser, projectAccess.authOf(ws));
      if (listRefusal) {
        sendTo(ws, { type: "error", text: listRefusal });
        return true;
      }
      var _fs = require("fs");
      // Collect session IDs already in relay (in-memory + persisted on disk)
      var relayIds = {};
      sm.sessions.forEach(function (s) {
        if (s.cliSessionId) relayIds[s.cliSessionId] = true;
      });
      try {
        var sessDir = sm.sessionsDir;
        var diskFiles = _fs.readdirSync(sessDir);
        for (var fi = 0; fi < diskFiles.length; fi++) {
          if (diskFiles[fi].endsWith(".jsonl")) {
            relayIds[diskFiles[fi].replace(".jsonl", "")] = true;
          }
        }
      } catch (e) { logSwallowed("project-sessions", "session dir listing", e); }

      // Every agent that can list its sessions is asked, and each row says whose
      // it is (`vendor`); the page decides from the agent's own capabilities
      // whether a row can be imported.
      var listLinuxUser = osUsers && ws._clagenticUser && ws._clagenticUser.linuxUser ? ws._clagenticUser.linuxUser : null;
      sdk.listAllVendorSessions({ linuxUser: listLinuxUser }).then(function(listed) {
        // Every agent asked failed: the manual parse of the transcripts is the
        // fallback it always was.
        if (listed.asked > 0 && listed.failed === listed.asked) throw new Error("no agent could list its sessions");
        var filtered = listed.rows.filter(function(s) {
          return !relayIds[s.sessionId];
        }).map(function(s) {
          return {
            sessionId: s.sessionId,
            vendor: s.vendor,
            firstPrompt: s.summary || s.firstPrompt || "",
            model: null,
            gitBranch: s.gitBranch || null,
            startTime: s.createdAt ? new Date(s.createdAt).toISOString() : null,
            lastActivity: s.lastModified ? new Date(s.lastModified).toISOString() : null,
          };
        });
        sendTo(ws, { type: "cli_session_list", sessions: filtered });
      }).catch(function() {
        // Fallback to manual parsing if SDK fails
        sdk.listStoredSessions(listLinuxUser).then(function(sessions) {
          var filtered = sessions.filter(function(s) {
            return !relayIds[s.sessionId];
          });
          sendTo(ws, { type: "cli_session_list", sessions: filtered });
        }).catch(function(e) {
          console.warn("[project-sessions] no conversations listed: project=" + logField(slug) + " reason=" + logText(e && e.message ? e.message : e));
          sendTo(ws, { type: "cli_session_list", sessions: [] });
        });
      });
      return true;
    }

    if (msg.type === "switch_session") {
      if (msg.id && sm.sessions.has(msg.id)) {
        // If the target session's vendor doesn't own the currently cached
        // model, clear sm.currentModel so the UI and next query don't leak
        // the previous session's vendor-specific model into this one.
        var switchTargetSess = sm.sessions.get(msg.id);
        if (switchTargetSess && sm.currentModel) {
          var targetVendor = switchTargetSess.vendor || sm.defaultVendor || null;
          var tvModels = (targetVendor && sm.modelsByVendor && ownValue(sm.modelsByVendor, targetVendor)) || [];
          var found = false;
          var _curLc = sm.currentModel.toLowerCase();
          for (var tvi = 0; tvi < tvModels.length; tvi++) {
            var tvEntry = tvModels[tvi];
            var tvVal = typeof tvEntry === "string" ? tvEntry : (tvEntry && (tvEntry.value || tvEntry.id)) || "";
            if (tvVal === sm.currentModel || (tvVal && (tvVal.toLowerCase().indexOf(_curLc) !== -1 || _curLc.indexOf(tvVal.toLowerCase()) !== -1))) { found = true; break; }
          }
          if (tvModels.length > 0 && !found) {
            sm.currentModel = "";
          }
        }
        // Check session access
        if (ws._clagenticUser) {
          var switchTarget = sm.sessions.get(msg.id);
          if (!usersModule.canAccessSession(ws._clagenticUser.id, switchTarget, { visibility: "public" })) return true;
        }
        ws._clagenticActiveSession = msg.id;
        sm.switchSession(msg.id, ws, hydrateImageRefs);
        broadcastPresence();
        // Send per-session context sources
        if (typeof loadContextSources === "function") {
          var switchedSources = loadContextSources(slug, msg.id);
          sendTo(ws, { type: "context_sources_state", active: switchedSources });
        }
        // Re-sync the pickers to the incoming session's own model, mode, effort,
        // betas and thinking, through the one shared builder (sessions.js
        // sessionConfigState), so no sender can read a shared project field.
        sendTo(ws, configStateFor(sm.sessions.get(msg.id)));
        sendTo(ws, codexConfigFor(sm.sessions.get(msg.id)));
      }
      return true;
    }

    if (msg.type === "delete_session") {
      if (ws._clagenticUser) {
        var sdPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!sdPerms.sessionDelete) {
          sendTo(ws, { type: "error", text: "You do not have permission to delete sessions" });
          return true;
        }
      }
      // The permission to delete is not access to this particular session.
      if (msg.id && sm.sessions.has(msg.id) && projectAccess.canReadSession(ws._clagenticUser, sm.sessions.get(msg.id), projectAccess.authOf(ws))) {
        var delTarget = sm.sessions.get(msg.id);
        // The operator's opt-in to delete the agent's own session as well: it
        // goes first, and when it fails nothing is deleted and the operator is told.
        if (msg.deleteVendorSession === true && delTarget.cliSessionId) {
          sdk.deleteVendorSession(delTarget).then(function (done) {
            if (!done.ran) throw new Error(vendorCapabilityReason(delTarget, "sessionDelete"));
            if (sm.sessions.has(delTarget.localId)) sm.deleteSession(delTarget.localId, ws);
          }).catch(function (e) {
            sendTo(ws, { type: "error", text: "Could not delete this session in its agent, so nothing was deleted: " + (e && e.message ? e.message : e) });
          });
        } else {
          sm.deleteSession(msg.id, ws);
        }
      }
      return true;
    }

    if (msg.type === "archive_session" || msg.type === "unarchive_session") {
      var archiving = msg.type === "archive_session";
      var arcTarget = typeof msg.id === "number" ? sm.sessions.get(msg.id) : null;
      if (!arcTarget || !projectAccess.canReadSession(ws._clagenticUser, arcTarget, projectAccess.authOf(ws))) return true;
      // Requests for one session run one after another, each judged against the
      // state the one before left: a second archive while the first is in flight
      // finds the session archived and does nothing, instead of asking the agent
      // again and reporting its refusal as an error.
      var arcId = arcTarget.localId;
      var arcRun = (archiveQueue.get(arcId) || Promise.resolve()).then(function () {
        if (!sm.sessions.has(arcId) || !!arcTarget.archived === archiving) return null;
        // The agent's own archive runs first and must succeed: the console's state
        // changes only after it. A session with no agent session yet has nothing there
        // to archive; one whose agent cannot archive is refused on archive (the
        // control is disabled for it), and unarchived on the console alone.
        return sdk.setVendorSessionArchived(arcTarget, archiving).then(function (done) {
          if (!done.ran && archiving && arcTarget.cliSessionId) throw new Error(vendorCapabilityReason(arcTarget, "sessionArchive"));
          if (sm.sessions.has(arcId)) sm.setSessionArchived(arcId, archiving);
        });
      }).catch(function (e) {
        sendTo(ws, { type: "error", text: "Could not " + (archiving ? "archive" : "unarchive") + " this session: " + (e && e.message ? e.message : e) });
      });
      archiveQueue.set(arcId, arcRun);
      arcRun.then(function () { if (archiveQueue.get(arcId) === arcRun) archiveQueue.delete(arcId); });
      return true;
    }

    if (msg.type === "rename_session") {
      if (msg.id && sm.sessions.has(msg.id) && msg.title && projectAccess.canReadSession(ws._clagenticUser, sm.sessions.get(msg.id), projectAccess.authOf(ws))) {
        var s = sm.sessions.get(msg.id);
        // The console rename stands for every agent; the session's own agent is
        // told too when it can take a rename.
        sdk.renameSessionTitle(s, String(msg.title).substring(0, 100)).catch(function(e) {
          console.error("[project] SDK renameSession failed:", e.message);
          // The console title stands; the operator is told the agent kept its own.
          sendTo(ws, { type: "error", text: "Renamed here, but the session's agent could not take the new name: " + (e && e.message ? e.message : e) });
        });
      }
      return true;
    }

    if (msg.type === "search_sessions") {
      // Sessions the caller cannot read are skipped before anything is read from
      // them, so neither their titles nor whether their content matches is revealed.
      var searchQuery = typeof msg.query === "string" ? msg.query : "";
      var results = sm.searchSessions(searchQuery, function (candidate) {
        return projectAccess.canReadSession(ws._clagenticUser, candidate, projectAccess.authOf(ws));
      });
      sendTo(ws, { type: "search_results", query: searchQuery, results: results });
      return true;
    }

    if (msg.type === "search_session_content") {
      var targetSession = msg.id ? sm.sessions.get(msg.id) : getSessionForWs(ws);
      if (!targetSession) return true;
      if (!projectAccess.canReadSession(ws._clagenticUser, targetSession, projectAccess.authOf(ws))) return true;
      // Same coercion as search_sessions: only a string query is searched or echoed.
      var contentQuery = typeof msg.query === "string" ? msg.query : "";
      var contentResults = sm.searchSessionContent(targetSession.localId, contentQuery);
      var searchResp = { type: "search_content_results", query: contentQuery, sessionId: targetSession.localId, hits: contentResults.hits, total: contentResults.total };
      if (typeof msg.source === "string" && msg.source) searchResp.source = msg.source;
      sendTo(ws, searchResp);
      return true;
    }

    if (msg.type === "stop") {
      var session = getSessionForWs(ws);
      if (session && session.isProcessing) sdk.stopTurn(session, true);
      return true;
    }

    if (msg.type === "rewind_preview") {
      var session = getSessionForWs(ws);
      if (!session || !session.cliSessionId || !msg.uuid) return true;
      if (refuseRewind(ws, session)) return true;
      if (session._rewindInProgress) return true;

      (async function () {
        try {
          var r = await sdk.rewindPreview(session, msg.uuid);
          sendTo(ws, { type: "rewind_preview_result", preview: r.preview, diffs: r.diffs, uuid: msg.uuid, chatOnly: r.chatOnly || false });
        } catch (err) {
          sendTo(ws, { type: "rewind_error", text: "Failed to preview rewind: " + err.message });
        }
      })();
      return true;
    }

    if (msg.type === "rewind_execute") {
      var session = getSessionForWs(ws);
      if (!session || !session.cliSessionId || !msg.uuid) return true;
      if (refuseRewind(ws, session)) return true;
      // Guard against concurrent rewind executions
      if (session._rewindInProgress) {
        sendTo(ws, { type: "rewind_error", text: "Rewind already in progress." });
        return true;
      }
      session._rewindInProgress = true;
      var mode = msg.mode || "both";

      (async function () {
        try {
          // An agent that keeps its own threads (Codex) rewinds by forking its
          // thread before the target and moving the session to the fork; the
          // source thread is never changed, so no turn another writer appends
          // can be lost. A turn running here would end up on the old thread.
          var ownThreads = sdk.keepsOwnThreads(session);
          if (ownThreads && turnIsRunning(session)) {
            throw new Error("A turn is running. Stop it before rewinding.");
          }

          // File restoration (delegated to adapter via sdk-bridge)
          if (mode !== "chat") {
            await sdk.rewindExecuteFiles(session, msg.uuid);
          }

          // Conversation rollback (skip for files-only mode)
          if (mode !== "files") {
            // lr-2ea2a7: messageUUIDs[].historyIndex is an ABSOLUTE index and
            // the rewind target may be older than the current heap tail
            // (session._historyBaseIndex > 0) — loadFullSessionHistory()
            // materializes the complete on-disk history into session.history
            // first (cap-exempt), so every index below is safe to use as a
            // direct session.history offset without base-index translation.
            // retrimHistory() re-applies the bounded cap once the trim/save
            // below is done so this session doesn't permanently hold
            // unbounded history in heap after a rewind.
            sm.loadFullSessionHistory(session);

            var targetIdx = -1;
            for (var i = 0; i < session.messageUUIDs.length; i++) {
              if (session.messageUUIDs[i].uuid === msg.uuid) {
                targetIdx = i;
                break;
              }
            }

            // The thread the session moves to, named before anything is trimmed:
            // a failed fork leaves the local history as it was, so the two never
            // disagree. The fork is cut at the turn before the target, named by
            // id; none (the target is the first message) means the next query
            // starts a new thread.
            var rewoundThreadId = session.cliSessionId;
            var rewoundTurnIds = null;
            if (ownThreads) {
              try {
                var rewound = await forkBeforeTarget(session, targetIdx);
                rewoundThreadId = rewound.threadId;
                rewoundTurnIds = rewound.turnIds;
                // A notice recorded meanwhile can have trimmed the head off the
                // history in the heap, and the cut below indexes the whole of it.
                sm.loadFullSessionHistory(session);
              } catch (forkErr) {
                sm.retrimHistory(session);
                throw forkErr;
              }
            }

            if (targetIdx >= 0) {
              var trimTo = threadCut.startOfMessage(session.history, session.messageUUIDs[targetIdx].historyIndex);
              session.history = session.history.slice(0, trimTo);
              session._historyBaseIndex = 0; // full history now starts at absolute 0 again
              session.messageUUIDs = session.messageUUIDs.slice(0, targetIdx);
              // Reset digest checkpoint if it points past the trimmed history
              if (typeof session._dmLastDigestedIndex === "number" && session._dmLastDigestedIndex > trimTo) {
                session._dmLastDigestedIndex = trimTo;
              }
              // Note (lr-f940): this truncation changes session.history.length,
              // which sm.saveSessionFile()'s historyMatchesDisk() check detects
              // automatically — the save below still does a full rewrite, no
              // extra bookkeeping needed here.
            }

            if (ownThreads) {
              // The kept messages name the source thread's turns; the next cut is
              // made on the new thread, so they take its ids (see remapTurnIds).
              var remapped = threadCut.remapTurnIds(session.messageUUIDs, session.history, rewoundTurnIds);
              if (remapped) {
                session.messageUUIDs = remapped.entries;
                session.history = remapped.history;
              } else if (rewoundThreadId) {
                console.warn("[sessions] the forked thread named no turns that match the kept messages; the next rewind there may be refused");
              }
              // The session file moves to the fork's id before the heap is
              // re-trimmed (it writes the whole trimmed history), so a restart
              // loads one session on the new thread. A failed write leaves the
              // old file and thread; the history is read back from it.
              try {
                sm.rekeySession(session, rewoundThreadId);
              } catch (rekeyErr) {
                sm.loadFullSessionHistory(session);
                sm.retrimHistory(session);
                throw rekeyErr;
              }
              // resumeSessionAt is a Claude option; a thread needs none.
              session.lastRewindUuid = null;
            } else {
              var kept = session.messageUUIDs;
              session.lastRewindUuid = kept.length > 0 ? kept[kept.length - 1].uuid : null;
              // As rekeySession does above for a thread: the file takes the whole
              // trimmed history before the heap is re-trimmed. A save after the
              // re-trim sees a heap that no longer matches the disk and writes
              // that tail over the file, losing the head of a long conversation.
              sm.saveSessionFile(session);
            }
            // lr-2ea2a7: re-apply the bounded tail cap now that the file holds
            // the full history — see loadFullSessionHistory() call above.
            sm.retrimHistory(session);
          }

          sdk.detachQuery(session, "rewind");
          session.blocks = {};
          session.sentToolResults = {};
          promptsFor(sm).cancelSession(session, "rewind", { source: promptSource.CANCEL.USER });
          // lr-9bcd7b: a rewind destroys the in-flight query outright (the
          // queryInstance null-out above), so nothing can genuinely still be
          // running for this session afterward. Unlike the reconciliation
          // sites in sdk-message-processor.js/sdk-bridge.js, isProcessing:false
          // here is correct even without consulting the registry -- but the
          // registry itself must still be reset wholesale (leak-resistance
          // layer 4: never merge stale pre-rewind tokens into the post-rewind
          // session), or a Task token acquired before the rewind would
          // linger and make a LATER query look active for the wrong reason.
          sessionActivity.replaceRegistry(session);
          session.isProcessing = false;
          onProcessingChanged();

          sm.saveSessionFile(session);
          sm.switchSession(session.localId, ws, hydrateImageRefs);
          // A shortened conversation is sent anew to every other page on the
          // session, before the line about the rewind, which all of them get.
          if (mode !== "files") {
            for (var page of clients) {
              if (page !== ws && page.readyState === 1 && page._clagenticActiveSession === session.localId &&
                  projectAccess.canReadSession(page._clagenticUser, session, projectAccess.authOf(page))) {
                sm.switchSession(session.localId, page, hydrateImageRefs, true);
              }
            }
          }
          sm.sendAndRecord(session, { type: "rewind_complete", mode: mode });
          sm.broadcastSessionList();
        } catch (err) {
          sendTo(ws, { type: "rewind_error", text: "Rewind failed: " + err.message });
        } finally {
          session._rewindInProgress = false;
        }
      })();
      return true;
    }

    if (msg.type === "fork_session" && msg.uuid) {
      var session = getSessionForWs(ws);
      if (!session || !session.cliSessionId) {
        sendTo(ws, { type: "error", text: "Cannot fork: no CLI session" });
        return true;
      }
      var forkTitle = (session.title || "New Session") + " (fork)";
      // The copy is the person's who forks, and a private session's copy is
      // private. It takes the session's own settings, not what was allowed for
      // it, and its mode, or the project's default where that approves less.
      var copyOpts = Object.assign(carriedSessionSettings(session), {
        ownerId: (ws._clagenticUser && ws._clagenticUser.id) || null,
        sessionVisibility: sm.copyVisibility(session),
        permissionMode: lessApproving(session.permissionMode, sm._savedDefaultMode),
      });
      // A fork follows its source: "<name> (fork)" is a name when the source's
      // title was given by somebody.
      var nameCopy = { titleFromAgent: !!session.titleFromAgent, titleManuallySet: titleGiven(session) && !session.titleFromAgent };
      Object.assign(copyOpts, nameCopy);
      // Only an administrator sets a session's own prompt expiry.
      if (!isServerAdmin(projectAccess, ws)) delete copyOpts.promptExpiryMinutes;

      var forkFor = {};
      Promise.resolve().then(function() {
        if (!projectAccess.canReadSession(ws._clagenticUser, session, projectAccess.authOf(ws))) {
          throw new Error("That session is not available to you");
        }
        var refusal = sm.forkRefusal(session, ws._clagenticUser);
        if (refusal) throw new Error(refusal);
        // The copy takes the settings file over, so it must still be usable.
        var fileCheck = session.settingsFile ? composeSettings(session.settingsFile, null) : null;
        if (fileCheck && fileCheck.error) throw new Error(fileCheck.error);
        // An agent that keeps its own threads forks its thread through the turn
        // of the target, so the fork holds what the copied history shows.
        if (!sdk.keepsOwnThreads(session)) return null;
        // lr-2ea2a7: the target may be older than the heap tail; the full index
        // names it by turn id.
        sm.loadFullSessionHistory(session);
        var cutIdx = indexOfMessage(session, msg.uuid);
        var named = cutIdx >= 0 ? threadCut.turnOf(session.messageUUIDs, cutIdx) : null;
        // The copied history ends where the turn does; refused here, before the
        // fork, when an entry after the target names no turn to say where.
        var ends = cutIdx >= 0 ? threadCut.endOfTurn(session.messageUUIDs, session.history, cutIdx) : null;
        sm.retrimHistory(session);
        if (named && !named.ok) throw new Error(named.reason);
        if (ends && !ends.ok) throw new Error(ends.reason);
        return named ? { lastTurnId: named.turnId } : null;
      }).then(function(cut) {
        return sdk.forkSession(session, msg.uuid, cut, forkFor);
      }).then(function(result) {
        // Before a session is made for the fork: its id names files.
        if (!isSafeSessionId(result.sessionId)) {
          throw new Error("unsafe session id " + JSON.stringify(String(result.sessionId).slice(0, 64)));
        }
        if (result.useLocalHistory) {
          // lr-2ea2a7: the fork target (messageUUIDs[].historyIndex, an
          // ABSOLUTE index) may be older than the current heap tail — load
          // the complete on-disk history first (cap-exempt) so the source
          // session's indices are safe to use as direct offsets, and the
          // forked prefix can include everything up to the target uuid even
          // if it was already trimmed out of the source session's heap.
          sm.loadFullSessionHistory(session);

          // Copy local history through the end of the target's turn: the
          // thread was forked through that turn, so the copy shows exactly it.
          var targetIdx = indexOfMessage(session, msg.uuid);
          var forkHistory = [];
          if (targetIdx >= 0) {
            var copyEnd = threadCut.endOfTurn(session.messageUUIDs, session.history, targetIdx);
            if (!copyEnd.ok) {
              sm.retrimHistory(session);
              throw new Error(copyEnd.reason);
            }
            forkHistory = session.history.slice(0, copyEnd.end);
          } else {
            forkHistory = session.history.slice();
          }
          // Source session's heap is restored to its bounded cap now that
          // the full prefix has been copied out for the fork.
          sm.retrimHistory(session);

          // The copy names the source thread's turns; the fork has its own ids.
          var forkEntries = [];
          forkHistory.forEach(function (r, i) { if (r.type === "message_uuid") forkEntries.push(messageUUIDEntry(r, i)); });
          var forkRemap = threadCut.remapTurnIds(forkEntries, forkHistory, result.turnIds);
          if (forkRemap) forkHistory = forkRemap.history;

          var forked = sm.createSession(Object.assign({ cliSessionId: result.sessionId }, copyOpts), ws);
          if (forkFor.bind) forkFor.bind(forked);
          forked.title = forkTitle;
          Object.assign(forked, nameCopy);
          forked.history = forkHistory;
          forked._historyBaseIndex = 0; // forked history starts fresh at absolute 0
          forked.messageUUIDs = [];
          for (var hi = 0; hi < forkHistory.length; hi++) {
            if (forkHistory[hi].type === "message_uuid") {
              forked.messageUUIDs.push(messageUUIDEntry(forkHistory[hi], hi));
            }
          }
          // Note (lr-f940): forked.history was just assigned directly, which
          // sm.saveSessionFile()'s historyMatchesDisk() check detects via the
          // length mismatch against the freshly-created session's persisted
          // count — the save below still does a full rewrite automatically.
          // The FULL forkHistory (pre-trim) is what gets written to disk here
          // — saveSessionFile() serializes session.history as of this call,
          // which is still the untrimmed forkHistory; retrimHistory() below
          // only bounds the in-heap copy after the durable write completes.
          sm.saveSessionFile(forked);
          // lr-2ea2a7: bound the forked session's heap too — a fork target
          // deep into a long conversation can itself exceed HISTORY_INMEM_MAX.
          sm.retrimHistory(forked);
          sm.switchSession(forked.localId, ws, hydrateImageRefs);
          sendTo(ws, configStateFor(forked));
          sendTo(ws, codexConfigFor(forked));
          sendTo(ws, { type: "fork_complete", sessionId: forked.localId });
          sm.broadcastSessionList();
        } else {
          // Read history from CLI session files
          return sdk.readConversation(result.sessionId, { session: session }).then(function(history) {
            var forked = sm.resumeSession(result.sessionId, Object.assign({ history: history || [], title: forkTitle, fork: true }, copyOpts), ws);
            if (forked) {
              // The "(fork)" record the agent wrote into the copy is not a new name.
              sdk.settleForkTitle(forked);
              ws._clagenticActiveSession = forked.localId;
              sendTo(ws, configStateFor(forked));
              sendTo(ws, { type: "fork_complete", sessionId: forked.localId });
            }
          });
        }
      }).catch(function(e) {
        sendTo(ws, { type: "error", text: "Fork failed: " + (e.message || e) });
      });
      return true;
    }

    return false;
  }

  return {
    handleSessionsMessage: handleSessionsMessage,
    refreshServerDefaults: sessionConfig.refreshServerDefaults,
  };
}

module.exports = {
  attachSessions: attachSessions,
  PROCESS_STATS_BASE_FIELD_KEYS: PROCESS_STATS_BASE_FIELD_KEYS,
};
