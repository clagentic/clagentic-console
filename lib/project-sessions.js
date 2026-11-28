var fs = require("fs");
var path = require("path");
var utils = require("./utils");
var { execFileSync, execFile } = require("child_process");
var { getCodexConfig } = require("./codex-defaults");
var liteDetect = require("./lite-detect");
var { readMemAvailableMB } = require("./sdk-bridge");
var { getNewWorkRefusal } = require("./new-work-gate");
var agentsModule = require("./agents");
var agentsFavorites = require("./agents-favorites");
var sessionActivity = require("./session-activity");
var { promptsFor } = require("./prompt-registry");
var promptSource = require("./prompt-source");
var { attachPromptResponses } = require("./project-prompt-responses");
var { attachSessionGrants } = require("./project-session-grants");
var { ownValue } = require("./prompt-kinds/codecs");
var { logField, logText } = require("./log-field");
var { isKnownVendor } = require("./yoke");
var { checkSettingsFileForOpen } = require("./session-settings-file");
var sessionCapabilities = require("./session-capabilities");
var { checkPermissionMode } = require("./permission-mode-policy");
var { attachPermissionSettings, isServerAdmin } = require("./project-permission-settings");
var { attachPromptExpirySettings } = require("./project-prompt-expiry-settings");
var { createProjectSettingsGate } = require("./project-settings-gate");
var { createProjectRemovalGate, REFUSAL_TEXT: REMOVAL_REFUSAL_TEXT } = require("./project-removal-gate");
var osUsersLib = require("./os-users");
var { createConnectionIdentity } = require("./connection-identity");
var { sessionConfigState } = require("./sessions");
var { effectiveSessionSettings, savedDefaultsMessage, refreshSavedDefaults } = require("./session-settings");
var { CODEX_VALUES, isCodexValue, codexSessionField, setSavedCodexDefault } = require("./codex-values");
var { composeRestartingNotice } = require("./build-update-offer");
var { notifyFor } = require("./notify");
var { canSetSessionVisibility } = require("./project-access");
// Kick off SDK agent discovery in the background at module load.
// Errors are swallowed inside refresh(); the cache starts empty and fills
// when the SDK subprocess completes initialization (~9s on this box).
//
// lr-795882: skipped under `node --test` (NODE_TEST_CONTEXT is set natively
// by the test runner itself — not a project-invented flag). This module is
// required, directly or transitively via lib/project.js, by ~18 test files;
// none of them exercise agent discovery, so this was spawning a real
// @anthropic-ai/claude-agent-sdk subprocess purely as an unrequested
// module-load side effect on every full suite run. refresh()'s SDK session
// is aborted in a finally block (lib/agents.js) but the underlying process
// exit is deferred by the SDK's own internal debounce, so the spawned
// subprocess could still be alive — holding the event loop open — well
// after the module that triggered it finished loading. This was the root
// cause package.json's --test-force-exit was added to paper over (see
// 5c17b6d) and was never actually fixed, only masked. Tests that need real
// agent discovery call agentsModule.refresh() themselves explicitly.
if (!process.env.NODE_TEST_CONTEXT) {
  agentsModule.refresh().catch(function (e) {
    console.error("[project-sessions] initial agent refresh failed:", e && e.message ? e.message : e);
  });
  // The vendor's own built-in helpers feed the vendor catalog (lib/vendor-catalog.js).
  agentsModule.refreshBuiltinHelpers(require("./vendor-catalog").defaultCatalog).catch(function (e) {
    console.error("[project-sessions] built-in helper discovery failed:", e && e.message ? e.message : e);
  });
}

/**
 * Attach session management, config, project management, and mid-section
 * message handlers to a project context.
 *
 * ctx fields:
 *   cwd, slug, isMate, osUsers, debug, currentVersion,
 *   sm, sdk, tm, clients,
 *   send, sendTo, sendToAdmins, sendToSession, sendToSessionOthers,
 *   opts, usersModule, userPresence, matesModule, pushModule,
 *   getSessionForWs, getLinuxUserForSession, ensureProjectAccessForSession, getOsUserInfoForWs,
 *   hydrateImageRefs, onProcessingChanged, broadcastPresence,
 *   adapter, getProjectList, getProjectCount, getScheduleCount,
 *   moveScheduleToProject, moveAllSchedulesToProject, getHubSchedules,
 *   fetchVersion, isNewer, onCreateWorktree, IGNORED_DIRS,
 *   getProjectOwnerId, setProjectOwnerId,
 *   getUpdateChannel, setUpdateChannel,
 *   getLatestVersion, setLatestVersion
 */

// lr-2016fe: the process_stats WS response is split into a base tier (sent
// to any authenticated caller) and an admin-only diagnostic tier (see the
// process_stats handler below). This is the allowlist of base-tier field
// keys — the ONLY keys the base-tier projection may emit. It is the
// structural guard: a field added to the handler's raw base object without
// also being added here is silently dropped from every response rather than
// silently shipped to a non-admin. Exported for test/ws-process-stats-role-
// gate-lr-2016fe.test.js, which asserts the exact base-tier key set of a
// real (non-admin) response equals this list — so adding a key here is a
// deliberate, reviewed decision, not something that happens by accident.
var PROCESS_STATS_BASE_FIELD_KEYS = [
  "pid",
  "uptime",
  "memory",
  "sessions",
  "processing",
  "clients",
  "terminals",
  "memAvailableMB",
];

function attachSessions(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;
  var currentVersion = ctx.currentVersion;
  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var tm = ctx.tm;
  var clients = ctx.clients;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var sendToAdmins = ctx.sendToAdmins;
  var sendToSession = ctx.sendToSession;
  var sendToSessionOthers = ctx.sendToSessionOthers;
  var opts = ctx.opts;
  var usersModule = ctx.usersModule;
  var projectAccess = ctx.projectAccess;
  var userPresence = ctx.userPresence;
  var pushModule = ctx.pushModule;
  var getNotificationsModule = ctx.getNotificationsModule || function () { return null; };
  var getSessionForWs = ctx.getSessionForWs;
  var getLinuxUserForSession = ctx.getLinuxUserForSession;
  var ensureProjectAccessForSession = ctx.ensureProjectAccessForSession;
  var getOsUserInfoForWs = ctx.getOsUserInfoForWs;
  var hydrateImageRefs = ctx.hydrateImageRefs;
  var onProcessingChanged = ctx.onProcessingChanged;
  var broadcastPresence = ctx.broadcastPresence;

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
  var adapter = ctx.adapter;
  var getProjectList = ctx.getProjectList;
  var getProjectCount = ctx.getProjectCount;
  var getScheduleCount = ctx.getScheduleCount;
  var moveScheduleToProject = ctx.moveScheduleToProject;
  var moveAllSchedulesToProject = ctx.moveAllSchedulesToProject;
  var getHubSchedules = ctx.getHubSchedules;
  var fetchVersion = ctx.fetchVersion;
  var isNewer = ctx.isNewer;
  var onCreateWorktree = ctx.onCreateWorktree;
  var IGNORED_DIRS = ctx.IGNORED_DIRS;
  var getProjectOwnerId = ctx.getProjectOwnerId;
  var setProjectOwnerId = ctx.setProjectOwnerId;
  var getUpdateChannel = ctx.getUpdateChannel;
  var setUpdateChannel = ctx.setUpdateChannel;
  var getLatestVersion = ctx.getLatestVersion;
  var setLatestVersion = ctx.setLatestVersion;
  var loadContextSources = ctx.loadContextSources;
  var saveContextSources = ctx.saveContextSources;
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
  var permissionSettings = attachPermissionSettings({
    slug: slug,
    sendTo: sendTo,
    send: send,
    opts: opts,
    projectAccess: projectAccess,
    checkRequestedMode: checkRequestedMode,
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
  // The shared rule for every project- or folder-scoped setting write.
  var settingsGate = createProjectSettingsGate({
    projectAccess: projectAccess, usersModule: usersModule, osUsers: osUsers, sendTo: sendTo,
  });
  // The rule for the slugs remove_project, remove_project_check and moveTasksTo name.
  var removalGate = createProjectRemovalGate({ projectAccess: projectAccess });

  // The slugs of every project in a folder, or none when the server cannot say
  // (the gate then refuses a non-administrator).
  function folderMembers(folderName) {
    if (typeof opts.getFolderProjectSlugs !== "function" || typeof folderName !== "string") return [];
    return opts.getFolderProjectSlugs(folderName);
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
  function maySetDefaultMode(ws, ownerAllowed) {
    if (!projectAccess || typeof projectAccess.isAdmin !== "function") return false;
    var user = ws._clagenticUser;
    if (isServerAdmin(projectAccess, ws)) return true;
    if (!ownerAllowed) return false;
    var ownerId = getProjectOwnerId ? getProjectOwnerId() : null;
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

  // A beta list from a client: strings only, an absent or malformed value is the
  // empty list ("no betas"), never a shared reference to the request.
  function cleanBetas(betas) {
    return Array.isArray(betas) ? betas.filter(function (b) { return typeof b === "string" && b; }) : [];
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

  function handleSessionsMessage(ws, msg) {

    if (promptResponses.handlePromptMessage(ws, msg)) return true;
    if (sessionGrants.handleGrantMessage(ws, msg)) return true;
    if (permissionSettings.handlePermissionSettingsMessage(ws, msg)) return true;
    if (promptExpirySettings.handlePromptExpiryMessage(ws, msg)) return true;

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
        items = session.history.slice(heapFrom, heapBefore).map(function (it) {
          return hydrateImageRefs(annotateHeap(it));
        });
      } else {
        var diskHistory = sm.readSessionHistoryFromDisk(session);
        var diskFrom = sm.findTurnBoundary(diskHistory, Math.max(0, targetFrom));
        diskFrom = sm.extendWindowForVisibility(diskHistory, diskFrom, before);
        from = diskFrom;
        to = before;
        var annotateDisk = promptsFor(sm).replayAnnotator(session, diskHistory, diskFrom);
        items = diskHistory.slice(diskFrom, before).map(function (it) {
          return hydrateImageRefs(annotateDisk(it));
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
      // An optional additive settings file, checked exactly as open-session
      // --settings checks it (one shared check); no check keys on the user.
      var wantsSettingsFile = msg.settingsFile !== undefined && msg.settingsFile !== null &&
        !(typeof msg.settingsFile === "string" && msg.settingsFile.trim() === "");
      if (wantsSettingsFile) {
        var settingsChecked = checkSettingsFileForOpen(msg.settingsFile, sessionOpts.vendor,
          sdk && typeof sdk.supportsSettingsFile === "function" ? function (probe) { return sdk.supportsSettingsFile(probe); } : null);
        if (settingsChecked.error) {
          sendTo(ws, { type: "toast", level: "warn", message: "No session started: " + settingsChecked.error, duration: 8000 });
          return true;
        }
        sessionOpts.settingsFile = settingsChecked.path;
      }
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
      var nsPresKey = ws._clagenticUser ? ws._clagenticUser.id : "_default";
      userPresence.setPresence(slug, nsPresKey, newSess.localId, null);
      broadcastPresence();
      return true;
    }

    // lr-7db0 — agent picker support.
    //
    // list_agents returns the discovered Claude agent catalog plus the user's
    // favorites and recents (Clay-side state in ~/.clay/agents/chattable.json).
    // Hidden client-side when active project is a Mate; we still answer here
    // because the daemon shouldn't make UX decisions that the client already
    // owns. UI gates the surface; daemon stays a data plane.
    //
    // Background refresh: respond immediately with the cached list, then kick
    // off a refresh(). If the catalog changes, re-send to this client only.
    // Cost is paid exactly when the user opens the agent picker — not on a timer.
    if (msg.type === "list_agents") {
      var favorites = [];
      var recents = [];
      try { favorites = agentsFavorites.listFavorites(); recents = agentsFavorites.listRecents(); }
      catch (e) { /* favorites are best-effort */ }
      var cachedAgents = agentsModule.getAll();
      sendTo(ws, {
        type: "agents_list",
        agents: cachedAgents,
        favorites: favorites,
        recents: recents,
      });
      // Refresh in background; re-send only if the catalog changed.
      var cachedJson = JSON.stringify(cachedAgents);
      agentsModule.refresh().then(function () {
        var freshAgents = agentsModule.getAll();
        if (JSON.stringify(freshAgents) === cachedJson) return;
        var favFresh = [];
        var recFresh = [];
        try { favFresh = agentsFavorites.listFavorites(); recFresh = agentsFavorites.listRecents(); }
        catch (e) { /* best-effort */ }
        sendTo(ws, { type: "agents_list", agents: freshAgents, favorites: favFresh, recents: recFresh });
      }).catch(function (e) {
        console.error("[project-sessions] background agent refresh failed:", e && e.message ? e.message : e);
      });
      return true;
    }

    // refresh_agents — explicit on-demand refresh triggered from the settings UI.
    // Re-runs SDK discovery, then broadcasts the updated catalog to ALL connected
    // clients. Responds immediately with ok:true (async broadcast follows).
    if (msg.type === "refresh_agents") {
      sendTo(ws, { type: "refresh_agents_result", ok: true });
      agentsModule.refresh().then(function () {
        var freshAgents = agentsModule.getAll();
        var favFresh = [];
        var recFresh = [];
        try { favFresh = agentsFavorites.listFavorites(); recFresh = agentsFavorites.listRecents(); }
        catch (e) { /* best-effort */ }
        send({ type: "agents_list", agents: freshAgents, favorites: favFresh, recents: recFresh });
        send({ type: "toast", level: "info", message: "Agent catalog refreshed — " + freshAgents.length + " agent" + (freshAgents.length === 1 ? "" : "s") + " found." });
      }).catch(function (e) {
        console.error("[project-sessions] refresh_agents failed:", e && e.message ? e.message : e);
        send({ type: "toast", level: "error", message: "Agent catalog refresh failed." });
      });
      return true;
    }

    // lr-c1a2 — get_agents returns agents installed in the project's
    // .claude/agents/ directory (not the SDK global catalog). Used by the
    // @ mention dropdown in the session input to offer project-local agents.
    if (msg.type === "get_agents") {
      var projectAgents = [];
      try { projectAgents = agentsModule.readProjectAgents(cwd); }
      catch (e) { console.error("[project-sessions] get_agents failed:", e && e.message ? e.message : e); }
      sendTo(ws, { type: "project_agents_list", agents: projectAgents });
      return true;
    }

    // toggle_agent_favorite flips an agent's membership in chattable.json.
    // Required field: name.
    if (msg.type === "toggle_agent_favorite") {
      if (!msg.name) return true;
      var entry = { name: msg.name };
      var nowFav;
      try { nowFav = agentsFavorites.toggleFavorite(entry); }
      catch (e) {
        console.error("[project-sessions] toggle_agent_favorite failed:", e.message);
        return true;
      }
      // Re-broadcast updated catalog to the requesting client. Other clients
      // pull on demand; favorites is per-machine state, not multi-user shared.
      sendTo(ws, {
        type: "agents_list",
        agents: agentsModule.getAll(),
        favorites: agentsFavorites.listFavorites(),
        recents: agentsFavorites.listRecents(),
      });
      sendTo(ws, { type: "agent_favorite_toggled", name: msg.name, favorite: nowFav });
      return true;
    }

    // set_session_agent attaches/detaches a named agent on an existing session.
    // Pass agentName="" (or null) to clear. Takes effect on the next turn —
    // the SDK reads queryOpts at createQuery time, so a session that's mid-turn
    // keeps its current identity for that turn.
    if (msg.type === "set_session_agent") {
      if (typeof msg.sessionId !== "number") return true;
      var agentTarget = sm.sessions.get(msg.sessionId);
      if (!agentTarget) return true;
      if (ws._clagenticUser) {
        if (!usersModule.canAccessSession(ws._clagenticUser.id, agentTarget, { visibility: "public" })) return true;
      }
      var nextAgent = (msg.agentName && typeof msg.agentName === "string") ? msg.agentName : null;
      var prevAgent = agentTarget.agentName || null;
      agentTarget.agentName = nextAgent;
      sm.saveSessionFile(agentTarget);
      if (nextAgent) {
        try { agentsFavorites.touchRecent({ name: nextAgent }); }
        catch (e) { /* best-effort */ }
      }
      sm.broadcastSessionList();
      return true;
    }

    if (msg.type === "set_session_visibility") {
      if (typeof msg.sessionId === "number" && (msg.visibility === "shared" || msg.visibility === "private")) {
        var visTarget = sm.sessions.get(msg.sessionId);
        if (!visTarget) return true;
        if (ws._clagenticUser) {
          // A session the caller cannot read is not acknowledged to exist.
          if (!usersModule.canAccessSession(ws._clagenticUser.id, visTarget, { visibility: "public" })) return true;
          if (!canSetSessionVisibility(ws._clagenticUser, visTarget)) {
            sendTo(ws, { type: "error", text: "Only the owner of a session can change its visibility." });
            return true;
          }
        }
        sm.setSessionVisibility(msg.sessionId, msg.visibility);
        // Viewers who lost access were unbound; presence follows.
        broadcastPresence();
      }
      return true;
    }

    if (msg.type === "set_session_bookmark") {
      if (typeof msg.sessionId === "number") {
        var bookmarkTarget = sm.sessions.get(msg.sessionId);
        if (!bookmarkTarget) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, bookmarkTarget, { visibility: "public" })) return true;
        }
        sm.setSessionBookmarked(msg.sessionId, !!msg.bookmarked);
      }
      return true;
    }

    if (msg.type === "set_session_keep_alive") {
      if (typeof msg.sessionId === "number") {
        var keepAliveTarget = sm.sessions.get(msg.sessionId);
        if (!keepAliveTarget) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, keepAliveTarget, { visibility: "public" })) return true;
        }
        sm.setSessionKeepAlive(msg.sessionId, msg.keepAlive === true);
      }
      return true;
    }

    if (msg.type === "set_session_prompt_reminders") {
      if (typeof msg.sessionId === "number") {
        var reminderTarget = sm.sessions.get(msg.sessionId);
        if (!reminderTarget) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, reminderTarget, { visibility: "public" })) return true;
        }
        sm.setSessionPromptReminders(msg.sessionId, msg.enabled !== false);
        // A live reminder of a session just switched off goes now, not at the next tick.
        var reminderNm = getNotificationsModule();
        if (reminderNm && typeof reminderNm.reconcileReminders === "function") reminderNm.reconcileReminders();
      }
      return true;
    }

    if (msg.type === "reorder_session_bookmarks") {
      if (typeof msg.sourceId === "number" && typeof msg.targetId === "number" && msg.sourceId !== msg.targetId) {
        var source = sm.sessions.get(msg.sourceId);
        var target = sm.sessions.get(msg.targetId);
        if (!source || !target) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, source, { visibility: "public" })) return true;
          if (!usersModule.canAccessSession(ws._clagenticUser.id, target, { visibility: "public" })) return true;
        }
        sm.reorderBookmarkedSessions(msg.sourceId, msg.targetId, msg.insertBefore !== false);
      }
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

    if (msg.type === "transfer_project_owner") {
      // Home directory projects: ownership is permanently locked
      if (osUsersLib.isOwnerLockedProject(osUsers, cwd)) {
        sendTo(ws, { type: "error", text: "Cannot transfer ownership of home directory projects." });
        return true;
      }
      var projectOwnerId = getProjectOwnerId();
      var isAdmin = ws._clagenticUser && ws._clagenticUser.role === "admin";
      var isProjectOwner = ws._clagenticUser && projectOwnerId && ws._clagenticUser.id === projectOwnerId;
      if (!ws._clagenticUser || (!isAdmin && !isProjectOwner)) {
        sendTo(ws, { type: "error", text: "Only project owners or admins can transfer ownership." });
        return true;
      }
      var targetUser = msg.userId ? usersModule.findUserById(msg.userId) : null;
      if (!targetUser) {
        sendTo(ws, { type: "error", text: "User not found." });
        return true;
      }
      setProjectOwnerId(targetUser.id);
      // Persist via daemon callback
      if (opts.onProjectOwnerChanged) {
        opts.onProjectOwnerChanged(slug, targetUser.id);
      }
      send({ type: "project_owner_changed", ownerId: targetUser.id, ownerName: targetUser.displayName || targetUser.username });
      return true;
    }

    if (msg.type === "resume_session") {
      if (!msg.cliSessionId) return true;
      // The resume that injected input uses too (session-resume.js): vendor,
      // agent and granted tools come from the stored meta record, so a resume
      // never silently falls back to the project's default vendor.
      require("./session-resume").resumeStoredSession({ sm: sm, adapter: adapter, cwd: cwd }, msg.cliSessionId, { ws: ws }).then(function (resumed) {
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
      } catch (e) {}

      adapter.listSessions({ dir: cwd }).then(function(sdkSessions) {
        var filtered = sdkSessions.filter(function(s) {
          return !relayIds[s.sessionId];
        }).map(function(s) {
          return {
            sessionId: s.sessionId,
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
        var cliSessions = require("./cli-sessions");
        cliSessions.listCliSessions(cwd).then(function(sessions) {
          var filtered = sessions.filter(function(s) {
            return !relayIds[s.sessionId];
          });
          sendTo(ws, { type: "cli_session_list", sessions: filtered });
        }).catch(function() {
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
        var swPresKey = ws._clagenticUser ? ws._clagenticUser.id : "_default";
        userPresence.setPresence(slug, swPresKey, msg.id, null);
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
        sm.deleteSession(msg.id, ws);
      }
      return true;
    }

    if (msg.type === "rename_session") {
      if (msg.id && sm.sessions.has(msg.id) && msg.title && projectAccess.canReadSession(ws._clagenticUser, sm.sessions.get(msg.id), projectAccess.authOf(ws))) {
        var s = sm.sessions.get(msg.id);
        s.title = String(msg.title).substring(0, 100);
        s.titleManuallySet = true;
        sm.saveSessionFile(s);
        sm.broadcastSessionList();
        // Sync title to SDK session
        if (s.cliSessionId) {
          adapter.renameSession(s.cliSessionId, s.title, { dir: cwd }).catch(function(e) {
            console.error("[project] SDK renameSession failed:", e.message);
          });
        }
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

    if (msg.type === "set_update_channel") {
      if (refuseNonAdminServerWide(ws, "set_update_channel", "Only admins can change the update channel.")) return true;
      var channel = msg.channel === "beta" ? "beta" : "stable";
      ctx.setUpdateChannel && ctx.setUpdateChannel(channel);
      return true;
    }

    if (msg.type === "check_update") {
      var updateChannel = ctx.getUpdateChannel ? ctx.getUpdateChannel() : "stable";
      fetchVersion(updateChannel).then(function (latest) {
        if (latest && isNewer(latest, currentVersion)) {
          setLatestVersion(latest);
          // The asking client's settings button reads the reply; the banner and
          // the push for every admin come from the core, which collapses the
          // repeat from each client's hourly check into one.
          sendTo(ws, { type: "update_available", version: latest, current: currentVersion });
          var updateText = { title: "Update available", body: "Clagentic: Console v" + latest + " is available" };
          notifyFor(pushModule, getNotificationsModule()).notify("update_available", { slug: null, sessionId: null }, {
            push: updateText,
            banner: Object.assign({ version: latest, current: currentVersion }, updateText),
          }, {});
        } else {
          sendTo(ws, { type: "up_to_date", version: currentVersion });
        }
      });
      return true;
    }

    if (msg.type === "update_now") {
      if (!ws._clagenticUser || ws._clagenticUser.role !== "admin") return true;
      send({ type: "update_started", version: getLatestVersion() || "" });
      var _ipc = require("./ipc");
      var _config = require("./config");
      _ipc.sendIPCCommand(_config.socketPath(), { cmd: "update" });
      return true;
    }

    if (msg.type === "process_stats") {
      var sessionCount = sm.sessions.size;
      var processingCount = 0;
      sm.sessions.forEach(function (s) {
        if (s.isProcessing) processingCount++;
      });
      var mem = process.memoryUsage();
      var memAvailMB = readMemAvailableMB();
      // lr-2016fe: the base/admin split here is STRUCTURAL, not a
      // developer-discipline convention, because that convention already
      // failed twice (PR #403 briefly added a session-identifying field
      // with no gate at all; this handler's first fix moved the gate down
      // but still let a future field land in the wrong tier by hand-typing
      // it onto statsResp). PROCESS_STATS_BASE_FIELD_KEYS is the allowlist
      // of what any authenticated caller — admin or not — may receive. The
      // projection loop below is the only place that may populate the
      // response's base-tier keys: it reads only keys named in the
      // allowlist off rawBase, so a field added to rawBase without also
      // adding its key to PROCESS_STATS_BASE_FIELD_KEYS is silently
      // dropped from every response rather than silently shipped
      // (test/ws-process-stats-role-gate-lr-2016fe.test.js asserts the
      // exact base-tier key set). The admin-only
      // diagnostic fields (sourced from sdk.getMemoryStats(), which is
      // daemon-wide — module-scope counters shared across every project's
      // bridge instance, not scoped to this project) are built as a wholly
      // separate named object and merged in only inside the admin branch,
      // so the base object's own shape is never touched by admin-tier work.
      var rawBase = {
        pid: process.pid,
        uptime: process.uptime(),
        memory: {
          rss: mem.rss,
          heapUsed: mem.heapUsed,
          heapTotal: mem.heapTotal,
          external: mem.external,
        },
        sessions: sessionCount,
        processing: processingCount,
        clients: clients.size,
        terminals: tm.list().length,
        memAvailableMB: memAvailMB,
      };
      var baseFields = {};
      for (var pbi = 0; pbi < PROCESS_STATS_BASE_FIELD_KEYS.length; pbi++) {
        var pbKey = PROCESS_STATS_BASE_FIELD_KEYS[pbi];
        baseFields[pbKey] = rawBase[pbKey];
      }
      var statsResp = Object.assign({ type: "process_stats" }, baseFields);
      // The fields below (activeLiveCount, maxConcurrentSessions,
      // activityDivergenceCount, activityDivergenceRecentSamples) are the
      // ones a future author is most likely to enrich with per-session
      // identifying data (that already happened once — see above), so
      // sdk.getMemoryStats() itself is only ever called for an admin.
      if (ws._clagenticUser && ws._clagenticUser.role === "admin") {
        var memStats = (sdk && typeof sdk.getMemoryStats === "function") ? sdk.getMemoryStats() : {};
        var diagnosticFields = {
          activeLiveCount: memStats.activeLiveCount !== undefined ? memStats.activeLiveCount : null,
          maxConcurrentSessions: memStats.maxConcurrentSessions !== undefined ? memStats.maxConcurrentSessions : null,
          activityDivergenceCount: memStats.activityDivergenceCount !== undefined ? memStats.activityDivergenceCount : null,
          activityDivergenceRecentSamples: memStats.activityDivergenceRecentSamples || [],
        };
        Object.assign(statsResp, diagnosticFields);
      }
      sendTo(ws, statsResp);
      return true;
    }

    if (msg.type === "stop") {
      var session = getSessionForWs(ws);
      if (session && session.isProcessing) {
        session.taskStopRequested = true;
        if (session.abortController) session.abortController.abort();
      }
      return true;
    }

    if (msg.type === "stop_task") {
      if (msg.taskId) {
        // Pass the requester's session so stopTask aborts the correct session
        // rather than the globally-active one (lr-e0de). Single-session installs
        // are unaffected: getSessionForWs returns the same session as
        // sm.getActiveSession() when only one session exists.
        var stopSession = getSessionForWs(ws);
        sdk.stopTask(msg.taskId, stopSession);
      }
      return true;
    }

    if (msg.type === "kill_process") {
      // Restrict to admins in multi-user mode — any user could otherwise SIGTERM
      // another user's running claude subprocess (lr-eb1a).
      if (!ws._clagenticUser || ws._clagenticUser.role !== "admin") {
        // lr-93e3c8 (fnd-66af4e, item 7): app-messages.js's client-side
        // `error` handler reads msg.text (addSystemMessage(msg.text, true)),
        // not msg.message -- both admin-gate rejections in this file used
        // to send `message:`, so the frame arrived client-side but rendered
        // as addSystemMessage(undefined, true), effectively swallowed.
        sendTo(ws, { type: "error", text: "Admin access required" });
        return true;
      }
      var pid = msg.pid;
      if (!pid || typeof pid !== "number") return true;
      // Verify target is actually a claude process before killing
      if (!sdk.isClaudeProcess(pid)) {
        console.error("[project] Refused to kill PID " + pid + ": not a claude process");
        sendTo(ws, { type: "error", text: "Process " + pid + " is not a Claude process." });
        return true;
      }
      try {
        process.kill(pid, "SIGTERM");
        console.log("[project] Sent SIGTERM to conflicting Claude process PID " + pid);
        sendTo(ws, { type: "process_killed", pid: pid });
      } catch (e) {
        console.error("[project] Failed to kill PID " + pid + ":", e.message);
        sendTo(ws, { type: "error", text: "Failed to kill process " + pid + ": " + (e.message || e) });
      }
      return true;
    }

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
        sendTo(ws, configStateFor(session));
        return true;
      }
      if (session) {
        sdk.setPermissionMode(session, msg.mode).then(function () {
          // Targeted reply — only update the requesting client's chip.
          // lr-041af8: shared helper (see effectiveSessionModel() in sessions.js).
          sendTo(ws, configStateFor(session));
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

    if (handleCodexMessage(ws, msg)) return true;

    if (msg.type === "rewind_preview") {
      var session = getSessionForWs(ws);
      if (!session || !session.cliSessionId || !msg.uuid) return true;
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
      // Guard against concurrent rewind executions
      if (session._rewindInProgress) {
        sendTo(ws, { type: "rewind_error", text: "Rewind already in progress." });
        return true;
      }
      session._rewindInProgress = true;
      var mode = msg.mode || "both";

      (async function () {
        try {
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

            // Count turns to roll back BEFORE trimming local history
            var turnsToRollBack = 0;
            if (targetIdx >= 0) {
              for (var ri = targetIdx; ri < session.messageUUIDs.length; ri++) {
                if (session.messageUUIDs[ri].type === "user") turnsToRollBack++;
              }
            }

            // Notify adapter of conversation rollback (e.g. Codex, which refuses)
            // BEFORE trimming: when the adapter cannot roll its thread back, the
            // rewind fails (the catch below reports it) and the local history is
            // left as it was, so the two never disagree.
            if (turnsToRollBack > 0) {
              try {
                await sdk.rollbackConversation(session, turnsToRollBack);
              } catch (rbErr) {
                sm.retrimHistory(session);
                throw rbErr;
              }
            }

            if (targetIdx >= 0) {
              var trimTo = session.messageUUIDs[targetIdx].historyIndex;
              for (var k = trimTo - 1; k >= 0; k--) {
                if (session.history[k].type === "user_message") {
                  trimTo = k;
                  break;
                }
              }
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

            var kept = session.messageUUIDs;
            session.lastRewindUuid = kept.length > 0 ? kept[kept.length - 1].uuid : null;
            // lr-2ea2a7: re-apply the bounded tail cap now that the trim/save
            // is complete — see loadFullSessionHistory() call above.
            sm.retrimHistory(session);
          }

          if (session.abortController) {
            try { session.abortController.abort(); } catch (e) {}
          }
          if (session.messageQueue) {
            try { session.messageQueue.end(); } catch (e) {}
          }
          session.queryInstance = null;
          session.messageQueue = null;
          session.abortController = null;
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

      sdk.forkSession(session, msg.uuid).then(function(result) {
        if (result.useLocalHistory) {
          // lr-2ea2a7: the fork target (messageUUIDs[].historyIndex, an
          // ABSOLUTE index) may be older than the current heap tail — load
          // the complete on-disk history first (cap-exempt) so the source
          // session's indices are safe to use as direct offsets, and the
          // forked prefix can include everything up to the target uuid even
          // if it was already trimmed out of the source session's heap.
          sm.loadFullSessionHistory(session);

          // Copy local history up to the target UUID
          var targetIdx = -1;
          for (var fi = 0; fi < session.messageUUIDs.length; fi++) {
            if (session.messageUUIDs[fi].uuid === msg.uuid) { targetIdx = fi; break; }
          }
          var forkHistory = [];
          if (targetIdx >= 0) {
            var trimTo = session.messageUUIDs[targetIdx].historyIndex;
            forkHistory = session.history.slice(0, trimTo);
          } else {
            forkHistory = session.history.slice();
          }
          // Source session's heap is restored to its bounded cap now that
          // the full prefix has been copied out for the fork.
          sm.retrimHistory(session);

          var forked = sm.createSession({ vendor: session.vendor, ownerId: session.ownerId || null }, ws);
          forked.cliSessionId = result.sessionId;
          forked.title = forkTitle;
          forked.history = forkHistory;
          forked._historyBaseIndex = 0; // forked history starts fresh at absolute 0
          forked.messageUUIDs = [];
          for (var hi = 0; hi < forkHistory.length; hi++) {
            if (forkHistory[hi].type === "message_uuid") {
              forked.messageUUIDs.push({ uuid: forkHistory[hi].uuid, type: forkHistory[hi].messageType, historyIndex: hi });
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
          sendTo(ws, { type: "fork_complete", sessionId: forked.localId });
          sm.broadcastSessionList();
        } else {
          // Read history from CLI session files
          var cliSess = require("./cli-sessions");
          return cliSess.readCliSessionHistory(cwd, result.sessionId).then(function(history) {
            var forked = sm.resumeSession(result.sessionId, { history: history, title: forkTitle }, ws);
            if (forked) {
              ws._clagenticActiveSession = forked.localId;
              sendTo(ws, { type: "fork_complete", sessionId: forked.localId });
            }
          });
        }
      }).catch(function(e) {
        sendTo(ws, { type: "error", text: "Fork failed: " + (e.message || e) });
      });
      return true;
    }

    if (msg.type === "input_sync") {
      sendToSessionOthers(ws, ws._clagenticActiveSession, msg);
      return true;
    }

    if (msg.type === "cursor_move" || msg.type === "cursor_leave" || msg.type === "text_select") {
      if (!ws._clagenticUser) return true;
      var u = ws._clagenticUser;
      var p = u.profile || {};
      var cursorMsg = {
        type: msg.type,
        userId: u.id,
        displayName: p.name || u.displayName || u.username,
        avatarStyle: p.avatarStyle || "thumbs",
        avatarSeed: p.avatarSeed || u.username,
        avatarCustom: p.avatarCustom || "",
      };
      if (msg.type === "cursor_move") {
        cursorMsg.turn = msg.turn;
        if (msg.rx != null) cursorMsg.rx = msg.rx;
        if (msg.ry != null) cursorMsg.ry = msg.ry;
      }
      if (msg.type === "text_select") {
        cursorMsg.ranges = msg.ranges || [];
      }
      sendToSessionOthers(ws, ws._clagenticActiveSession, cursorMsg);
      return true;
    }

    // --- Browse directories (for add-project autocomplete) ---
    if (msg.type === "browse_dir") {
      var rawPath = (msg.path || "").replace(/^~/, require("./config").REAL_HOME);
      var absTarget = path.resolve(rawPath);
      // Multi-user mode: non-admins can only browse their home directory
      if (osUsers && ws._clagenticUser && ws._clagenticUser.role !== "admin") {
        if (!ws._clagenticUser.linuxUser || !osUsersLib.isInsideOwnHome(absTarget, ws._clagenticUser.linuxUser)) {
          sendTo(ws, { type: "browse_dir_result", path: msg.path, entries: [], error: "Access restricted to your home directory" });
          return true;
        }
      }
      var parentDir, prefix;
      try {
        var stat = fs.statSync(absTarget);
        if (stat.isDirectory()) {
          // Input is an existing directory -- list its children
          parentDir = absTarget;
          prefix = "";
        } else {
          parentDir = path.dirname(absTarget);
          prefix = path.basename(absTarget).toLowerCase();
        }
      } catch (e) {
        // Path doesn't exist -- list parent and filter by typed prefix
        parentDir = path.dirname(absTarget);
        prefix = path.basename(absTarget).toLowerCase();
      }
      try {
        var dirItems = fs.readdirSync(parentDir, { withFileTypes: true });
        var dirEntries = [];
        for (var di = 0; di < dirItems.length; di++) {
          var d = dirItems[di];
          if (!d.isDirectory()) continue;
          if (d.name.charAt(0) === ".") continue;
          if (IGNORED_DIRS.has(d.name)) continue;
          if (prefix && !d.name.toLowerCase().startsWith(prefix)) continue;
          dirEntries.push({ name: d.name, path: path.join(parentDir, d.name) });
        }
        dirEntries.sort(function (a, b) { return a.name.localeCompare(b.name); });
        sendTo(ws, { type: "browse_dir_result", path: msg.path, entries: dirEntries });
      } catch (e) {
        sendTo(ws, { type: "browse_dir_result", path: msg.path, entries: [], error: e.message });
      }
      return true;
    }

    // --- Add, create or clone a project: the createProject permission ---
    if (msg.type === "add_project" || msg.type === "create_project" || msg.type === "clone_project") {
      if (ws._clagenticUser) {
        var cpPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!cpPerms.createProject) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "You do not have permission to create projects" });
          return true;
        }
      }
    }

    // --- Add project from web UI ---
    if (msg.type === "add_project") {
      var addPath = (msg.path || "").replace(/^~/, require("./config").REAL_HOME);
      var addAbs = path.resolve(addPath);
      // os-users mode: normal users restricted to their own home directory
      if (osUsers && ws._clagenticUser && ws._clagenticUser.role !== "admin") {
        if (!ws._clagenticUser.linuxUser) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "No Linux user assigned" });
          return true;
        }
        if (!osUsersLib.isInsideOwnHome(addAbs, ws._clagenticUser.linuxUser)) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "Path not allowed. You can only add directories under " + osUsersLib.getLinuxUserHome(ws._clagenticUser.linuxUser) });
          return true;
        }
      }
      try {
        var addStat = fs.statSync(addAbs);
        if (!addStat.isDirectory()) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "Not a directory" });
          return true;
        }
      } catch (e) {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Directory not found" });
        return true;
      }
      if (typeof opts.onAddProject === "function") {
        var result = opts.onAddProject(addAbs, ws._clagenticUser);
        sendTo(ws, { type: "add_project_result", ok: result.ok, slug: result.slug, error: result.error, existing: result.existing });
      } else {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Create new empty project ---
    if (msg.type === "create_project") {
      var createName = (msg.name || "").trim();
      if (!createName || !/^[a-zA-Z0-9_-]+$/.test(createName)) {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Invalid name. Use only letters, numbers, dashes, and underscores." });
        return true;
      }
      if (typeof opts.onCreateProject === "function") {
        var createResult = opts.onCreateProject(createName, ws._clagenticUser);
        sendTo(ws, { type: "add_project_result", ok: createResult.ok, slug: createResult.slug, error: createResult.error });
      } else {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Clone project from GitHub ---
    if (msg.type === "clone_project") {
      var cloneUrl = (msg.url || "").trim();
      if (!cloneUrl || (!/^https?:\/\//.test(cloneUrl) && !/^git@/.test(cloneUrl))) {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Invalid URL. Use https:// or git@ format." });
        return true;
      }
      sendTo(ws, { type: "clone_project_progress", status: "cloning" });
      if (typeof opts.onCloneProject === "function") {
        opts.onCloneProject(cloneUrl, ws._clagenticUser, function (cloneResult) {
          sendTo(ws, { type: "add_project_result", ok: cloneResult.ok, slug: cloneResult.slug, error: cloneResult.error });
        });
      } else {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Create worktree from web UI ---
    if (msg.type === "create_worktree") {
      var wtBranch = (msg.branch || "").trim();
      var wtDirName = (msg.dirName || "").trim() || wtBranch.replace(/\//g, "-");
      var wtBase = (msg.baseBranch || "").trim() || null;
      if (!wtBranch || !/^[a-zA-Z0-9_\/.@-]+$/.test(wtBranch)) {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: wtDirName, error: "Invalid branch name" });
        return true;
      }
      if (typeof onCreateWorktree === "function") {
        var wtResult = onCreateWorktree(slug, wtBranch, wtDirName, wtBase);
        sendTo(ws, { type: "create_worktree_result", ok: wtResult.ok, dirName: wtDirName, slug: wtResult.slug, error: wtResult.error });
      } else {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: wtDirName, error: "Not supported" });
      }
      return true;
    }

    // --- Pre-check: does the project have tasks/schedules? ---
    if (msg.type === "remove_project_check") {
      var checkSlug = msg.slug;
      if (!checkSlug) {
        sendTo(ws, { type: "remove_project_check_result", slug: checkSlug, name: msg.name || checkSlug, count: 0 });
        return true;
      }
      // The answer carries a schedule count and a name, so a caller who may not
      // remove the project is told only that the request is refused.
      if (removalGate.refuse(ws, msg.type, checkSlug)) {
        sendTo(ws, { type: "error", text: REMOVAL_REFUSAL_TEXT });
        return true;
      }
      var schedCount = getScheduleCount(checkSlug);
      sendTo(ws, { type: "remove_project_check_result", slug: checkSlug, name: msg.name || checkSlug, count: schedCount });
      return true;
    }

    // --- Remove project from web UI ---
    if (msg.type === "remove_project") {
      if (ws._clagenticUser) {
        var dpPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!dpPerms.deleteProject) {
          sendTo(ws, { type: "remove_project_result", ok: false, error: "You do not have permission to delete projects" });
          return true;
        }
      }
      var removeSlug = msg.slug;
      if (!removeSlug) {
        sendTo(ws, { type: "remove_project_result", ok: false, error: "Missing slug" });
        return true;
      }
      // Both slugs come from the message body: the project removed and the
      // project that receives its tasks are judged before anything changes.
      if (removalGate.refuse(ws, msg.type, removeSlug, msg.moveTasksTo)) {
        sendTo(ws, { type: "remove_project_result", ok: false, error: REMOVAL_REFUSAL_TEXT });
        return true;
      }
      // If client chose to move tasks to another project before removing
      if (msg.moveTasksTo) {
        moveAllSchedulesToProject(removeSlug, msg.moveTasksTo);
      }
      if (typeof opts.onRemoveProject === "function") {
        // onRemoveProject is synchronous (git worktree remove runs via
        // execFileSync) — call it first and forward its actual result.
        // Previously this sent {ok:true} unconditionally before calling
        // onRemoveProject, so a real failure (e.g. dirty/locked worktree
        // returned by removeWorktree) was silently discarded: the client
        // was told removal succeeded while the worktree stayed on disk
        // (lr-fc2818).
        var removeUserId = ws._clagenticUser ? ws._clagenticUser.id : null;
        var removeResult = opts.onRemoveProject(removeSlug, removeUserId) || {};
        sendTo(ws, { type: "remove_project_result", ok: removeResult.ok !== false, slug: removeSlug, error: removeResult.error });
      } else {
        sendTo(ws, { type: "remove_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Move a single schedule to another project ---
    if (msg.type === "schedule_move") {
      if (ws._clagenticUser) {
        var schMovePerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!schMovePerms.scheduledTasks) {
          sendTo(ws, { type: "error", text: "Scheduled tasks access is not permitted" });
          return true;
        }
      }
      var moveResult = moveScheduleToProject(msg.recordId, msg.fromSlug, msg.toSlug);
      if (moveResult.ok) {
        // Re-broadcast updated records to this project's clients
        if (typeof ctx.broadcastHubSchedules === "function") ctx.broadcastHubSchedules();
        else send({ type: "loop_registry_updated", records: getHubSchedules(null) });
      }
      sendTo(ws, { type: "schedule_move_result", ok: moveResult.ok, error: moveResult.error });
      return true;
    }

    // --- Reorder projects ---
    if (msg.type === "reorder_projects") {
      var slugs = msg.slugs;
      if (!Array.isArray(slugs) || slugs.length === 0) {
        sendTo(ws, { type: "reorder_projects_result", ok: false, error: "Missing slugs" });
        return true;
      }
      if (typeof opts.onReorderProjects === "function") {
        var reorderResult = opts.onReorderProjects(slugs);
        sendTo(ws, { type: "reorder_projects_result", ok: reorderResult.ok, error: reorderResult.error });
      } else {
        sendTo(ws, { type: "reorder_projects_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project title (rename) ---
    if (msg.type === "set_project_title") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_title_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectTitle === "function") {
        var titleResult = opts.onSetProjectTitle(msg.slug, msg.title || null);
        sendTo(ws, { type: "set_project_title_result", ok: titleResult.ok, slug: msg.slug, error: titleResult.error });
      } else {
        sendTo(ws, { type: "set_project_title_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project icon (emoji) ---
    if (msg.type === "set_project_icon") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_icon_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectIcon === "function") {
        var iconResult = opts.onSetProjectIcon(msg.slug, msg.icon || null);
        sendTo(ws, { type: "set_project_icon_result", ok: iconResult.ok, slug: msg.slug, error: iconResult.error });
      } else {
        sendTo(ws, { type: "set_project_icon_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project preferred agent ---
    if (msg.type === "set_project_preferred_agent") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_preferred_agent_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectPreferredAgent === "function") {
        // agent is null to clear, or { name, kind, pluginName } to set
        var agentVal = msg.agent || null;
        var paResult = opts.onSetProjectPreferredAgent(msg.slug, agentVal);
        sendTo(ws, { type: "set_project_preferred_agent_result", ok: paResult.ok, slug: msg.slug, error: paResult.error });
      } else {
        sendTo(ws, { type: "set_project_preferred_agent_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project folder ---
    if (msg.type === "set_project_folder") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_folder_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectFolder === "function") {
        var folderResult = opts.onSetProjectFolder(msg.slug, msg.folderName || null);
        sendTo(ws, { type: "set_project_folder_result", ok: folderResult.ok, slug: msg.slug, error: folderResult.error });
      } else {
        sendTo(ws, { type: "set_project_folder_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Rename project folder ---
    if (msg.type === "rename_project_folder") {
      if (!msg.oldName || !msg.newName) {
        sendTo(ws, { type: "rename_project_folder_result", ok: false, error: "Missing oldName or newName" });
        return true;
      }
      if (settingsGate.refuseFolder(ws, msg.type, msg.oldName, folderMembers(msg.oldName))) return true;
      if (typeof opts.onRenameProjectFolder === "function") {
        var renameResult = opts.onRenameProjectFolder(msg.oldName, msg.newName);
        sendTo(ws, { type: "rename_project_folder_result", ok: renameResult.ok, error: renameResult.error });
      } else {
        sendTo(ws, { type: "rename_project_folder_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set folder icon ---
    if (msg.type === "set_folder_icon") {
      if (!msg.folderName) {
        sendTo(ws, { type: "set_folder_icon_result", ok: false, error: "Missing folderName" });
        return true;
      }
      if (settingsGate.refuseFolder(ws, msg.type, msg.folderName, folderMembers(msg.folderName))) return true;
      if (typeof opts.onSetFolderIcon === "function") {
        var fIconResult = opts.onSetFolderIcon(msg.folderName, msg.icon || null);
        sendTo(ws, { type: "set_folder_icon_result", ok: fIconResult.ok, error: fIconResult.error });
      } else {
        sendTo(ws, { type: "set_folder_icon_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Rename a custom-icon upload (lr-d1d9) ---
    // Auth parity with the picker's POST/DELETE /api/custom-emoji HTTP routes:
    // no admin gate, no ownership model. Every WS connection reaching this
    // handler already passed the upgrade-time isRequestAuthed() check in
    // server.js, so no additional per-message auth check is needed here —
    // same posture as the neighboring set_project_icon / set_folder_icon ops.
    if (msg.type === "rename_custom_icon") {
      if (!msg.oldSlug || !msg.newSlug) {
        sendTo(ws, { type: "rename_custom_icon_result", ok: false, error: "Missing oldSlug or newSlug" });
        return true;
      }
      if (typeof opts.onRenameCustomIcon === "function") {
        var renameIconResult = opts.onRenameCustomIcon(msg.oldSlug, msg.newSlug);
        sendTo(ws, {
          type: "rename_custom_icon_result",
          ok: renameIconResult.ok,
          oldSlug: msg.oldSlug,
          newSlug: renameIconResult.slug || msg.newSlug,
          error: renameIconResult.error,
        });
      } else {
        sendTo(ws, { type: "rename_custom_icon_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Daemon config / server management (admin-only in multi-user mode) ---
    if (msg.type === "get_daemon_config" || msg.type === "set_pin" || msg.type === "set_keep_awake" ||
        msg.type === "set_auto_continue" || msg.type === "set_image_retention" || msg.type === "set_mem_available_threshold" ||
        msg.type === "set_tokens_per_mb_headroom" ||
        msg.type === "set_lite_auto_enroll" ||
        msg.type === "shutdown_server" || msg.type === "restart_server" || msg.type === "restart_for_build_update") {
      var _wsUser = ws._clagenticUser;
      if (!_wsUser || _wsUser.role !== "admin") {
        // lr-93e3c8 (fnd-66af4e, item 7): app-messages.js's client-side
        // `error` handler reads msg.text (addSystemMessage(msg.text, true)),
        // not msg.message -- both admin-gate rejections in this file used
        // to send `message:`, so the frame arrived client-side but rendered
        // as addSystemMessage(undefined, true), effectively swallowed.
        console.warn("[project-sessions] refused " + msg.type + " in " + slug + ": caller is not an admin");
        sendTo(ws, { type: "error", text: "Admin access required" });
        return true;
      }
    }

    if (msg.type === "get_daemon_config") {
      if (typeof opts.onGetDaemonConfig === "function") {
        // lr-20e71c: ws._clagenticEffectiveProtocol was resolved once at WS-upgrade
        // time (server.js), where X-Forwarded-Proto is still in scope — this
        // per-message dispatch only has ws/msg, not the original req.
        var daemonConfig = opts.onGetDaemonConfig(ws._clagenticEffectiveProtocol);
        sendTo(ws, { type: "daemon_config", config: daemonConfig });
      }
      return true;
    }

    if (msg.type === "set_pin") {
      if (typeof opts.onSetPin === "function") {
        var pinResult = opts.onSetPin(msg.pin || null);
        sendTo(ws, { type: "set_pin_result", ok: pinResult.ok, pinEnabled: pinResult.pinEnabled });
      }
      return true;
    }

    if (msg.type === "set_keep_awake") {
      if (typeof opts.onSetKeepAwake === "function") {
        var kaResult = opts.onSetKeepAwake(msg.value);
        sendTo(ws, { type: "set_keep_awake_result", ok: kaResult.ok, keepAwake: kaResult.keepAwake });
        send({ type: "keep_awake_changed", keepAwake: kaResult.keepAwake });
      }
      return true;
    }

    if (msg.type === "set_auto_continue") {
      if (typeof opts.onSetAutoContinue === "function") {
        var acResult = opts.onSetAutoContinue(msg.value);
        sendTo(ws, { type: "set_auto_continue_result", ok: acResult.ok, autoContinueOnRateLimit: acResult.autoContinueOnRateLimit });
        send({ type: "auto_continue_changed", autoContinueOnRateLimit: acResult.autoContinueOnRateLimit });
      }
      return true;
    }

    if (msg.type === "set_image_retention") {
      if (typeof opts.onSetImageRetention === "function") {
        var irResult = opts.onSetImageRetention(msg.days);
        sendTo(ws, { type: "set_image_retention_result", ok: irResult.ok, days: irResult.days });
      }
      return true;
    }

    if (msg.type === "set_lite_auto_enroll") {
      if (typeof opts.onSetLiteAutoEnroll === "function") {
        var laeResult = opts.onSetLiteAutoEnroll(msg.value);
        // set_lite_auto_enroll_result is intentionally not consumed by the client:
        // the daemon_config_changed broadcast below carries the updated liteAutoEnroll
        // flag and is the authoritative sync path for all connected clients.
        sendTo(ws, { type: "set_lite_auto_enroll_result", ok: laeResult.ok, liteAutoEnroll: laeResult.liteAutoEnroll });
        send({ type: "daemon_config_changed", liteAutoEnroll: laeResult.liteAutoEnroll });
      }
      return true;
    }

    if (msg.type === "set_mem_available_threshold") {
      if (typeof opts.onSetMemAvailableThreshold === "function") {
        var matResult = opts.onSetMemAvailableThreshold(msg.value);
        sendTo(ws, { type: "set_mem_available_threshold_result", ok: matResult.ok, memAvailableMinMB: matResult.memAvailableMinMB, error: matResult.error });
        // lr-93e3c8 (item 6): only broadcast "changed" on an actual change —
        // onSetMemAvailableThreshold now rejects (ok:false) instead of
        // silently substituting a value, so a rejected edit must not tell
        // every other connected client the value changed when it didn't.
        if (matResult.ok) {
          send({ type: "mem_available_threshold_changed", memAvailableMinMB: matResult.memAvailableMinMB });
        }
      }
      return true;
    }

    if (msg.type === "set_tokens_per_mb_headroom") {
      if (typeof opts.onSetTokensPerMbHeadroom === "function") {
        var tpmResult = opts.onSetTokensPerMbHeadroom(msg.value);
        sendTo(ws, { type: "set_tokens_per_mb_headroom_result", ok: tpmResult.ok, tokensPerMbHeadroom: tpmResult.tokensPerMbHeadroom, error: tpmResult.error });
        // See comment on set_mem_available_threshold above — same reasoning.
        if (tpmResult.ok) {
          send({ type: "tokens_per_mb_headroom_changed", tokensPerMbHeadroom: tpmResult.tokensPerMbHeadroom });
        }
      }
      return true;
    }

    if (msg.type === "shutdown_server") {
      if (typeof opts.onShutdown === "function") {
        sendTo(ws, { type: "shutdown_server_result", ok: true });
        send({ type: "toast", level: "warn", message: "Server is shutting down..." });
        // Small delay so the response has time to reach clients
        setTimeout(function () {
          opts.onShutdown();
        }, 500);
      } else {
        sendTo(ws, { type: "shutdown_server_result", ok: false, error: "Shutdown not supported" });
      }
      return true;
    }

    if (msg.type === "restart_server") {
      if (typeof opts.onRestart === "function") {
        sendTo(ws, { type: "restart_server_result", ok: true });
        send({ type: "toast", level: "info", message: "Server is restarting..." });
        // Small delay so the response has time to reach clients
        setTimeout(function () {
          opts.onRestart();
        }, 500);
      } else {
        sendTo(ws, { type: "restart_server_result", ok: false, error: "Restart not supported" });
      }
      return true;
    }

    // Operator-initiated adoption of an installed-but-not-yet-running build.
    // Same admin gate as restart_server above, but two steps, because this
    // restart ends sessions the operator may not be thinking about. A message
    // without confirmToken only asks for the offer: the reply names both
    // builds, the commits between them and the live sessions and background
    // agents a restart would end, and nothing restarts. The restart is
    // scheduled only by a message carrying the token of an offer the daemon
    // issued, and only if that offer is still true (lib/build-update-restart.js).
    if (msg.type === "restart_for_build_update") {
      if (typeof opts.onRestartForBuildUpdate !== "function") {
        sendTo(ws, { type: "restart_for_build_update_result", requestId: typeof msg.requestId === "string" ? msg.requestId : undefined, ok: false, error: "Restart not supported" });
        return true;
      }
      var buildToken = typeof msg.confirmToken === "string" ? msg.confirmToken : null;
      // Echoed in every result so the client releases only the button that asked.
      var buildRequestId = typeof msg.requestId === "string" && msg.requestId.length <= 64 ? msg.requestId : undefined;
      var buildResult = function (fields) {
        return Object.assign({ type: "restart_for_build_update_result", requestId: buildRequestId }, fields);
      };
      Promise.resolve(opts.onRestartForBuildUpdate(buildToken)).then(function (outcome) {
        if (outcome.status === "not_stale") {
          var nothingToApply = "No newer build is installed, so there is nothing to apply.";
          sendTo(ws, buildResult({ ok: false, error: nothingToApply }));
          sendTo(ws, { type: "error", text: nothingToApply });
        } else if (outcome.status === "confirm") {
          var offer = outcome.offer;
          sendTo(ws, buildResult({ ok: false, needsConfirmation: true }));
          sendTo(ws, {
            type: "diagnostic",
            severity: "warning",
            source: "build-update",
            message: (outcome.note ? outcome.note + "\n" : "") + offer.interruptionText,
            buildUpdate: offer,
            actionable: { label: "Restart now", action: "confirm_build_update_restart" },
          });
        } else {
          // The requester always gets the pending state, including on a repeat
          // request: the offer is withdrawn and one card that does not close on a
          // timer takes its place. A timed toast here vanished before it could be
          // read and left the offer card clickable.
          sendTo(ws, buildResult({ ok: true }));
          sendTo(ws, { type: "diagnostic_retract", source: "build-update" });
          sendTo(ws, composeRestartingNotice());
        }
      }).catch(function (e) {
        console.error("[project] restart_for_build_update failed:", e && e.message ? e.message : e);
        sendTo(ws, buildResult({ ok: false, error: "Could not prepare the restart offer" }));
        sendTo(ws, { type: "error", text: "Could not prepare the restart offer. Nothing was restarted." });
      });
      return true;
    }

    // --- Clagentic: Lite integration WS messages ---

    // get_lite_project_status — responds with lite_project_status { enrolled: bool }
    if (msg.type === "get_lite_project_status") {
      var liteEnrolled = liteDetect.isProjectEnrolled(cwd);
      sendTo(ws, { type: "lite_project_status", enrolled: liteEnrolled });
      return true;
    }

    // lite_enroll_project — shells out to `clagentic-lite enroll <projectDir>`
    if (msg.type === "lite_enroll_project") {
      execFile("clagentic-lite", ["enroll", cwd], { timeout: 30000 }, function (err, stdout, stderr) {
        if (err) {
          sendTo(ws, {
            type: "lite_enroll_result",
            ok: false,
            error: (stderr && stderr.trim()) || (err.message || "enroll failed"),
          });
        } else {
          sendTo(ws, { type: "lite_enroll_result", ok: true });
          // Refresh enrollment status after successful enroll
          sendTo(ws, { type: "lite_project_status", enrolled: liteDetect.isProjectEnrolled(cwd) });
        }
      });
      return true;
    }

    // lite_unenroll_project — shells out to `clagentic-lite unenroll <projectDir>`
    if (msg.type === "lite_unenroll_project") {
      execFile("clagentic-lite", ["unenroll", cwd], { timeout: 30000 }, function (err, stdout, stderr) {
        if (err) {
          sendTo(ws, {
            type: "lite_unenroll_result",
            ok: false,
            error: (stderr && stderr.trim()) || (err.message || "unenroll failed"),
          });
        } else {
          sendTo(ws, { type: "lite_unenroll_result", ok: true });
          // Refresh enrollment status after successful unenroll
          sendTo(ws, { type: "lite_project_status", enrolled: liteDetect.isProjectEnrolled(cwd) });
        }
      });
      return true;
    }

    return false;
  }

  return {
    handleSessionsMessage: handleSessionsMessage,
    refreshServerDefaults: refreshServerDefaults,
  };
}

module.exports = {
  attachSessions: attachSessions,
  PROCESS_STATS_BASE_FIELD_KEYS: PROCESS_STATS_BASE_FIELD_KEYS,
};

