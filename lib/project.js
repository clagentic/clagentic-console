var fs = require("fs");
var path = require("path");
var { logSwallowed } = require("./log-swallowed");
var { createSessionManager, stampActivityLocalId } = require("./sessions");
var { refreshSavedDefaults } = require("./session-settings");
var sessionLiveness = require("./session-liveness");
var { promptsFor } = require("./prompt-registry");
var queuedChat = require("./queued-chat");
var { createSDKBridge, createMessageQueue, UNOWNED_REFUSAL } = require("./sdk-bridge");
var { createTerminalManager } = require("./terminal-manager");
var { createNotesManager } = require("./notes");
var { fetchLatestVersion, fetchVersion, isNewer } = require("./updater");
var { execFileSync, spawn } = require("child_process");
var usersModule = require("./users");
var { resolveUserAccount, fsAsUser, OsUserError } = require("./os-users");
var projectShares = require("./project-shares");
var crisisSafety = require("./crisis-safety");
var { attachUserMention } = require("./project-user-mention");
var { attachLoop } = require("./project-loop");
var { attachFileWatch } = require("./project-file-watch");
var { attachHTTP } = require("./project-http");
var { createUploadFolders } = require("./upload-folders");
var { attachImage, imageAccount } = require("./project-image");
var injectedSender = require("./injected-sender");
var { readableEntry } = require("./entry-text");
var { attachFilesystem } = require("./project-filesystem");
var { attachInstructions } = require("./project-instructions");
var { safePath, safeClaudePath, createFileAccess } = require("./project-file-scope");
var { createMessageGate } = require("./project-message-gate");
var { createProjectRights } = require("./project-rights");
var { createProjectAccess } = require("./project-access");
var { createProjectSettingsGate } = require("./project-settings-gate");
var { createExtensionCommands } = require("./extension-commands");
var { createProjectBrowser } = require("./project-browser");
var { ownValue, putOwn } = require("./prompt-kinds/codecs");
var { isKnownVendor } = require("./yoke");
var { attachSessions } = require("./project-sessions");
var { attachUserMessage } = require("./project-user-message");
var { attachUserShell } = require("./project-user-shell");
var { attachConnection } = require("./project-connection");
var { detectLite } = require("./lite-detect");
var { attachMcp } = require("./project-mcp");
var { createLocalMcp } = require("./mcp-local");
var { noteUnswitched } = require("./mcp-codex-notice");
var { attachTeam } = require("./project-team");
var runtimeEnv = require("./runtime-env");
var { createRateLimitResume } = require("./scheduled-input/rate-limit-resume");
var mcpToolSchema = require("./mcp-tool-schema");
var mcpBridgeCredential = require("./mcp-bridge-credential");
var { reclaimIdleAdapters } = require("./idle-adapter-reaper");
var sessionCapabilities = require("./session-capabilities");
var sessionReclaim = require("./session-reclaim");
var activityFeed = require("./activity-feed");
var childReap = require("./child-reap");

// How long destroy waits for an aborted warmup to settle before it reaps the
// child anyway; the reap itself has its own bounds.
var WARMUP_SETTLE_MS = 1500;
var clientBuildId = require("./client-build-id");
var { createConnectionIdentity } = require("./connection-identity");
// notification-prefs-ws is attached globally in server.js, passed via opts.notificationsModule

// --- Context Sources persistence ---
var _ctxSrcConfig = require("./config");
var _ctxSrcDir = path.join(_ctxSrcConfig.CONFIG_DIR, "context-sources");

function contextSourcesFile(slug, sessionId) {
  return path.join(_ctxSrcDir, (sessionId ? slug + "--" + sessionId : slug) + ".json");
}

function readContextSources(slug, sessionId) {
  try {
    return JSON.parse(fs.readFileSync(contextSourcesFile(slug, sessionId), "utf8")) || {};
  } catch (e) {
    return {};
  }
}

function loadContextSources(slug, sessionId) {
  return readContextSources(slug, sessionId).active || [];
}

// Who added each tab of the list: { "tab:<id>": person }.
function loadContextAdders(slug, sessionId) {
  return readContextSources(slug, sessionId).addedBy || {};
}

// A tab already in the list stays whoever added it; a new one, or the one named
// by `claimed`, is `addedBy`'s.
function saveContextSources(slug, sessionId, activeIds, addedBy, claimed) {
  try {
    if (!fs.existsSync(_ctxSrcDir)) {
      fs.mkdirSync(_ctxSrcDir, { recursive: true, mode: 0o700 });
    }
    var before = readContextSources(slug, sessionId);
    var adders = Object.create(null);
    activeIds.forEach(function (id) {
      if (typeof id !== "string" || !id.startsWith("tab:")) return;
      var kept = id !== claimed && (before.active || []).indexOf(id) !== -1;
      var person = kept ? ownValue(before.addedBy || {}, id) : addedBy;
      if (person) putOwn(adders, id, person);
    });
    fs.writeFileSync(contextSourcesFile(slug, sessionId), JSON.stringify({ active: activeIds, addedBy: adders }), "utf8");
  } catch (e) {
    console.error("[context-sources] Failed to save:", e.message);
  }
}

// Validate an environment variable text (KEY=VALUE per line) before it is saved.
// Returns null if valid, or the message to show the user. Also refuses the
// variables Settings may not set (lib/runtime-env-keys.js).
var validateEnvString = runtimeEnv.validateEnvText;

// YOKE adapter (replaces direct SDK access)
var yoke = require("./yoke");

// --- Shared constants ---
var IGNORED_DIRS = new Set(["node_modules", ".git", ".next", "__pycache__", ".cache", "dist", "build", ".clagentic", ".clay", ".claude-relay"]);
var BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx",
  ".exe", ".dll", ".so", ".dylib",
  ".mp3", ".mp4", ".wav", ".avi", ".mov",
  ".pyc", ".o", ".a", ".class",
]);
var IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);
var FS_MAX_SIZE = 512 * 1024;

/**
 * Create a project context — per-project state and handlers.
 * opts: { cwd, slug, title, pushModule, debug, currentVersion, outboundLedger }
 */
function createProjectContext(opts) {
  var cwd = opts.cwd;
  var slug = opts.slug;
  var project = path.basename(cwd);
  var title = opts.title || null;
  var icon = opts.icon || null;
  var folderName = opts.folderName || null;
  var preferredAgent = opts.preferredAgent || null;
  var pushModule = opts.pushModule || null;
  var debug = opts.debug || false;
  var currentVersion = opts.currentVersion;
  var lanHost = opts.lanHost || null;
  var getProjectCount = opts.getProjectCount || function () { return 1; };
  var getProjectList = opts.getProjectList || function () { return []; };
  var getAllProjectSessions = opts.getAllProjectSessions || function () { return []; };
  var getHubSchedules = opts.getHubSchedules || function () { return []; };
  // lr-0aa7b6: per-session unread lookup consumed by the Home Hub Recent
  // Sessions data path (project-loop.js hub_recent_sessions_list) to
  // attribute alert state to the individual notifying session rather than
  // the whole project.
  var getSessionUnread = opts.getSessionUnread || function () { return 0; };
  var moveScheduleToProject = opts.moveScheduleToProject || function () { return { ok: false, error: "Not supported" }; };
  var moveAllSchedulesToProject = opts.moveAllSchedulesToProject || function () { return { ok: false, error: "Not supported" }; };
  var getScheduleCount = opts.getScheduleCount || function () { return 0; };
  var onProcessingChanged = opts.onProcessingChanged || function () {};
  // { record(entry) } the daemon's outbound ledger, handed to the loop so each
  // turn it composes is recorded. Absent in a context built without one.
  var outboundLedger = opts.outboundLedger || null;
  var onSessionDone = opts.onSessionDone || function () {};
  // lr-13c047: fired when a session is deleted so server.js can prune the
  // corresponding crossProjectUnread entry (Badge A prune-on-delete fix).
  var onSessionDeleted = opts.onSessionDeleted || function () {};
  var onPresenceChange = opts.onPresenceChange || function () {};
  var updateChannel = opts.updateChannel || "stable";
  var onSetUpdateChannel = opts.onSetUpdateChannel || null;
  var osUsers = opts.osUsers || false;
  // server.js wires the daemon's resolver for every real project. A context
  // built without one (unit harnesses) has no user system behind it, so it is
  // single-user: a connection with no user record is its implicit owner.
  var projectAccess = opts.projectAccess || createProjectAccess({
    users: usersModule,
    onGetProjectAccess: null,
    isMultiUser: function () { return false; },
  });
  var projectOwnerId = opts.projectOwnerId || null;
  // lib/rights.js, wired by server.js; a context built without it (unit
  // harnesses) has no user system whose changes could reach it.
  var rights = opts.rights || null;
  var worktreeMeta = opts.worktreeMeta || null; // { parentSlug, branch, accessible }
  // A worktree has no environment settings of its own: it runs with its
  // parent project's, under the same ownership rule, and the daemon's access
  // lookup answers for it with the parent's record (and so the parent's owner).
  var envSlug = worktreeMeta && worktreeMeta.parentSlug ? worktreeMeta.parentSlug : slug;
  function getEnvOwnerId() {
    var access = projectAccess.resolve(slug);
    return (access && access.ownerId) || null;
  }
  var onCreateWorktree = opts.onCreateWorktree || null;
  var serverPort = opts.port || 2633;
  var serverTls = opts.tls || false;
  // lr-2ea2a7: daemon.json knob overriding the in-heap session-history tail
  // cap (default HISTORY_INMEM_MAX_DEFAULT=1000 in lib/sessions.js).
  var historyInMemMax = opts.historyInMemMax;
  var latestVersion = null;

  // --- Lite detection (cached once per project context, not per WS connect) ---
  var _liteStatus = detectLite();

  // The names of the tool servers switched on for this project. A worktree has
  // no list of its own: it reads and switches its parent's, under envSlug.
  function getEnabledMcpServers() {
    return typeof opts.onGetProjectMcpServers === "function"
      ? opts.onGetProjectMcpServers(envSlug) : [];
  }

  // --- YOKE adapters (multi-vendor, lazy init) ---
  var _yokeState = yoke.createAdapters({ cwd: cwd, slug: slug, osUsers: osUsers, clayPort: serverPort, clayTls: serverTls, getEnabledMcpServers: getEnabledMcpServers });
  var adapters = _yokeState.adapters;
  // The project starts on the most preferred registered agent that is available.
  var defaultVendor = yoke.registry.defaultVendorId(Object.keys(adapters));
  var adapter = adapters[defaultVendor] || null;

  // Browser MCP server runs in-process via createSdkMcpServer (no child process spawn).
  // Do NOT write to .claude-local/settings.json -- the SDK reads that too, causing duplicate spawns.

  // --- Image engine (delegated to project-image.js) ---
  var _image = attachImage({ cwd: cwd, slug: slug });
  var imagesDir = _image.imagesDir;
  // The one transform every history replay and live fan-out passes entries
  // through, so injected messages are attributed on every path.
  function hydrateImageRefs(entry) {
    return _image.hydrateImageRefs(injectedSender.forClient(readableEntry(entry)));
  }
  var saveImageFile = _image.saveImageFile;

  // --- OS-level user isolation helper ---
  // Returns the Linux username for the session owner.
  // Each session uses its own owner's Claude account and credits.
  function getLinuxUserForSession(session) {
    if (!osUsers) return null;
    if (!session.ownerId) return null;
    var user = usersModule.findUserById(session.ownerId);
    if (!user || !user.linuxUser) return null;
    return user.linuxUser;
  }

  // Why this session's owner takes no turn in this project, or null. A context
  // without a user system has nobody to ask about.
  function getRightsRefusal(session) {
    return rights ? rights.turnRefusal(slug, session && session.ownerId) : null;
  }

  function imageAccountFor(session) {
    return imageAccount(session, getLinuxUserForSession, getRightsRefusal);
  }

  // Passed to the modules that only save images with it.
  function getImageOwnerForSession(session) {
    return imageAccountFor(session).account;
  }

  function namesWithProjectAccess() {
    var access = projectAccess.resolve(slug);
    return access ? projectShares.namesWithAccess(access, usersModule) : [];
  }

  // The owner's account is given the project only when the owner's access to it
  // is a known yes. It is named either way, so that the start of the turn
  // refuses for the reason it has.
  function ensureProjectAccessForSession(session) {
    var linuxUser = getLinuxUserForSession(session);
    if (linuxUser && !getRightsRefusal(session)) {
      projectShares.grantSessionAccess(cwd, linuxUser, namesWithProjectAccess);
    }
    return linuxUser;
  }

  // The Linux account a connection acts as: null only for no user record or
  // os-users off; otherwise the account name, or the same named OsUserError as
  // osUserInfoFor (defined below) for an unmapped, gone or unverifiable account.
  // The registry a connection is shown is its own account's install state, or,
  // for an account that cannot be run as, every agent as unusable.
  var connectionIdentity = createConnectionIdentity({
    osUsers: osUsers,
    getSm: function () { return sm; },
    verify: function (user) { osUserInfoFor(user); },
  });
  var getLinuxUserForWs = connectionIdentity.getLinuxUserForWs;
  var vendorRegistryFor = connectionIdentity.vendorRegistryFor;

  // The OS identity a connected user acts as. In os-users mode a user who is
  // present but has no Linux mapping, or whose account is gone, is refused with
  // a named OsUserError (OS_USER_UNMAPPED, OS_USER_ACCOUNT_GONE); a lookup that
  // failed for another reason is surfaced as OS_USER_LOOKUP_FAILED. Never null
  // for those: a null identity would be served as the daemon account. A caller
  // with no user record at all (single-user, local bridge) keeps its null.
  // A successful lookup is reused for a couple of seconds, because one request
  // asks several times; a failed lookup is never kept, and an account deleted
  // meanwhile is refused as soon as the entry expires. Callers handle the
  // OsUserError: the file, terminal, settings and HTTP routes answer with it.
  var OS_INFO_TTL_MS = 2000;
  var osUserInfoCache = {};
  function osUserInfoFor(user) {
    if (!osUsers || !user) return null;
    var cached = user.linuxUser && osUserInfoCache[user.linuxUser];
    if (cached && Date.now() - cached.at < OS_INFO_TTL_MS) return cached.info;
    try {
      var info = resolveUserAccount(user).info;
      osUserInfoCache[user.linuxUser] = { info: info, at: Date.now() };
      return info;
    } catch (e) {
      if (user.linuxUser) delete osUserInfoCache[user.linuxUser];
      throw e;
    }
  }

  function getOsUserInfoForWs(ws) {
    return osUserInfoFor(ws._clagenticUser);
  }

  function getOsUserInfoForReq(req) {
    return osUserInfoFor(req._clagenticUser);
  }

  // --- Per-project clients ---
  var clients = new Set();

  // --- Each person's browser (project-browser.js) ---
  var browser = createProjectBrowser({
    isMultiUser: function () {
      return typeof projectAccess.isMultiUser === "function" ? projectAccess.isMultiUser() : true;
    },
    getAllUsers: function () { return usersModule.getAllUsers(); },
    onChange: function () { if (_mcp) _mcp.broadcastState(); },
  });

  // The extension answers with extension_result (project-user-message.js);
  // an unanswered command resolves to null after its timeout. Only the socket a
  // command was sent to may answer it (lib/extension-commands.js).
  var extensionCommands = createExtensionCommands({
    getSessionManager: function () { return sm; },
    sendTo: sendTo,
  });
  var sendExtensionCommand = extensionCommands.send;

  // An extension command to the browser of a session, looked up at each call.
  function sessionBrowserCommand(session) {
    return function (command, args, timeout) {
      var report = browser.forSession(session);
      if (!browser.hasTabs(report)) {
        return Promise.reject(new Error("Browser extension not connected"));
      }
      return sendExtensionCommand(report.ws, command, args, timeout);
    };
  }

  // What a tab of a message sender's browser holds, or null.
  function requestTabContext(report, tabId) {
    if (!browser.hasTabs(report) || report.ws.readyState !== 1) {
      return Promise.resolve(null);
    }
    var extWs = report.ws;
    // Try inject first (best-effort), then request all data in parallel.
    // Even if inject fails (CSP etc.), page text and screenshot still work.
    return sendExtensionCommand(extWs, "tab_inject", { tabId: tabId }).then(function() {}, function() {}).then(function() {
      return Promise.all([
        sendExtensionCommand(extWs, "tab_console", { tabId: tabId }),
        sendExtensionCommand(extWs, "tab_network", { tabId: tabId }),
        sendExtensionCommand(extWs, "tab_page_text", { tabId: tabId }),
        sendExtensionCommand(extWs, "tab_screenshot", { tabId: tabId })
      ]);
    }).then(function(results) {
      return {
        console: results[0],
        network: results[1],
        pageText: results[2],
        screenshot: results[3]
      };
    }).catch(function() {
      return null;
    });
  }

  function send(obj) {
    var data = JSON.stringify(obj);
    for (var ws of clients) {
      if (ws.readyState === 1) ws.send(data);
    }
  }

  function sendTo(ws, obj) {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  // The agent registry to every client, each with the install state of its own
  // OS identity: what one user has installed says nothing about another's.
  function sendVendorRegistry() {
    for (var ws of clients) {
      sendTo(ws, vendorRegistryFor(ws));
    }
  }

  function sendToAdmins(obj) {
    var data = JSON.stringify(obj);
    for (var ws of clients) {
      if (ws.readyState === 1 && ws._clagenticUser && ws._clagenticUser.role === "admin") ws.send(data);
    }
  }

  function broadcastClientCount() {
    var msg = { type: "client_count", count: clients.size };
    var seen = {};
    var userList = [];
    for (var c of clients) {
      if (!c._clagenticUser) continue;
      var u = c._clagenticUser;
      if (seen[u.id]) continue;
      seen[u.id] = true;
      var p = u.profile || {};
      userList.push({
        id: u.id,
        displayName: p.name || u.displayName || u.username,
        username: u.username,
        avatarStyle: p.avatarStyle || "thumbs",
        avatarSeed: p.avatarSeed || u.username,
        avatarCustom: p.avatarCustom || "",
      });
    }
    msg.users = userList;
    send(msg);
    onPresenceChange();
  }

  function sendToOthers(sender, obj) {
    var data = JSON.stringify(obj);
    for (var ws of clients) {
      if (ws !== sender && ws.readyState === 1) ws.send(data);
    }
  }

  function sendToSession(sessionId, obj) {
    // Stamp localId on status/done/auth_required so the client can
    // session-scope the edge write instead of applying it blind to
    // whichever session is currently focused — see sessions.js's
    // stampActivityLocalId doc comment for the full rationale/type list.
    stampActivityLocalId(sessionId, obj);
    var data = JSON.stringify(obj);
    var session = sm.sessions.get(sessionId);
    for (var ws of clients) {
      if (ws.readyState === 1 && ws._clagenticActiveSession === sessionId && canViewSession(ws, session)) {
        ws.send(data);
      }
    }
  }

  // `only`, when given, narrows the others to the pages it answers true for.
  function sendToSessionOthers(sender, sessionId, obj, only) {
    // A sender bound to nothing is not "the others" of every unbound client.
    if (sessionId == null) return;
    stampActivityLocalId(sessionId, obj);
    var session = sm.sessions.get(sessionId);
    // What a connection that can no longer read the session sends to it goes nowhere.
    if (sender && !canViewSession(sender, session)) return;
    var data = JSON.stringify(obj);
    for (var ws of clients) {
      if (ws !== sender && (!only || only(ws)) && ws.readyState === 1 && ws._clagenticActiveSession === sessionId && canViewSession(ws, session)) {
        ws.send(data);
      }
    }
  }

  // Whether the connection's user may still read the session it is bound to.
  // A connection with no user record is the implicit single-user owner, whose
  // access the per-message gate has settled; a session that is gone is not a
  // visibility question. Visibility and ownership change after a connection
  // has switched to a session, so this is asked at every use, not once.
  function canViewSession(ws, session) {
    if (!session || !ws._clagenticUser) return true;
    return projectAccess.canReadSession(ws._clagenticUser, session, projectAccess.authOf(ws));
  }

  // getHubSchedules(userId) returns only the schedules of projects that user
  // may see, so a schedule list is never sent to a client unfiltered.
  function broadcastHubSchedules() {
    for (var hws of clients) {
      if (hws.readyState !== 1) continue;
      sendTo(hws, { type: "loop_registry_updated", records: getHubSchedules(hws._clagenticUser ? hws._clagenticUser.id : null, projectAccess.authOf(hws)) });
    }
  }

  // --- File/directory watcher engine (delegated to project-file-watch.js) ---
  // One file policy for the WS file messages and the watchers.
  var fileAccess = createFileAccess({
    osUsers: osUsers,
    usersModule: usersModule,
    projectAccess: projectAccess,
    fsAsUser: fsAsUser,
    getOsUserInfoForWs: getOsUserInfoForWs,
    binaryExts: BINARY_EXTS,
    maxSize: FS_MAX_SIZE,
  });
  var _fileWatch = attachFileWatch({
    cwd: cwd,
    sendTo: sendTo,
    safePath: safePath,
    authorize: fileAccess.authorize,
    readFile: fileAccess.readFile,
    listDir: fileAccess.listDir,
    IGNORED_DIRS: IGNORED_DIRS,
  });
  var startFileWatch = _fileWatch.startFileWatch;
  var stopFileWatch = _fileWatch.stopFileWatch;
  var startDirWatch = _fileWatch.startDirWatch;
  var stopAllDirWatches = _fileWatch.stopAllDirWatches;
  var stopAllWatches = _fileWatch.stopAll;

  // Whether the session's agent keeps its conversations in the console's own
  // home: without a Linux account per person, for a session nobody owns, and for
  // an owner whose account has that home.
  function agentUsesConsoleHome(session) {
    if (!osUsers || !session.ownerId) return true;
    try {
      var info = osUserInfoFor(usersModule.findUserById(session.ownerId));
      return !!info && info.home === (require("./config").REAL_HOME || require("os").homedir());
    } catch (e) {
      // An account that cannot be looked up is not known to have that home.
      if (!(e instanceof OsUserError)) throw e;
      return false;
    }
  }

  // With a Linux account per person a fork reads and writes its owner's home,
  // so it is the owner's alone. A session of nobody says what any start of it says.
  function forkRefusal(session, user) {
    if (!osUsers || (user && session.ownerId === user.id)) return "";
    if (!session.ownerId) return UNOWNED_REFUSAL;
    return "In OS-level mode a session can be forked only by the person it belongs to";
  }

  // --- Session manager ---
  var sm = createSessionManager({
    cwd: cwd,
    send: send,
    sendTo: sendTo,
    sendEach: function (fn) {
      for (var ws of clients) {
        var filterFn = null;
        if (ws._clagenticUser) {
          filterFn = (function (viewer) {
            return function (s) { return canViewSession(viewer, s); };
          })(ws);
        }
        fn(ws, filterFn);
      }
    },
    onSessionDone: onSessionDone,
    onSessionDeleted: onSessionDeleted,
    // The scheduled inputs bound to a deleted session end with it.
    onSessionRemoved: function (session) {
      mcpBridgeCredential.forget(session);
      if (scheduledInput) scheduledInput.sessionEnded(slug, session);
    },
    historyInMemMax: historyInMemMax,
    agentUsesConsoleHome: agentUsesConsoleHome,
    forkRefusal: forkRefusal,
    onProcessingChanged: onProcessingChanged,
    severalPeople: browser.severalPeople,
    getProjectName: function () { return title || project; },
    getProjectSlug: function () { return slug; },
    getPushModule: function () { return pushModule; },
  });
  sm.availableVendors = Object.keys(adapters);
  sm.defaultVendor = defaultVendor;
  // Sessions the previous shutdown ended with a query or background agents running.
  sessionReclaim.surfaceRestartReclaims({ sm: sm, slug: slug });

  // The saved defaults: the project's own, else the server's
  // (lib/session-settings.js). The mode, and the model, are applied at once so
  // config_state on connect reflects them before the SDK has warmed up and fired
  // system/init. No shared "current" field holds effort, betas or thinking.
  refreshSavedDefaults(sm, opts, slug);

  // A session made before the default was known takes it now and keeps it.
  sm.adoptDefaultMode(sm._savedDefaultMode);

  // Sessions saved before they kept their own effort, betas and thinking take
  // these defaults now and keep them from here on.
  sm.adoptDefaultSettings();

  // --- Local MCP (direct process management for localhost clients) ---
  var _localMcp = createLocalMcp({ osUsers: osUsers });

  // The host servers Codex had here without a switch, noted once.
  var _codexUnswitched = osUsers ? [] : noteUnswitched(slug, Array.from(sm.sessions.values()).some(function (session) {
    return (session.vendor || defaultVendor) === "codex";
  }), getEnabledMcpServers());

  // --- MCP bridge (remote MCP servers via Chrome Extension) ---
  var _mcp = attachMcp({
    send: send,
    sendTo: sendTo,
    slug: slug,
    browser: browser,
    clients: clients,
    getEnabledMcpServers: getEnabledMcpServers,
    setEnabledMcpServers: function (servers) {
      if (typeof opts.onSetProjectMcpServers === "function") {
        opts.onSetProjectMcpServers(envSlug, servers);
      }
    },
    localMcp: _localMcp,
    osUsers: osUsers,
    codexUnswitched: _codexUnswitched,
    say: function (session, text) { sm.sendAndRecord(session, { type: "info", text: text }); },
  });
  // Which tool servers a project uses is a project setting.
  var _mcpSettingsGate = createProjectSettingsGate({
    projectAccess: projectAccess,
    usersModule: usersModule,
    osUsers: osUsers,
    sendTo: sendTo,
  });

  // --- MCP tool servers (created via YOKE adapter) ---
  // The browser tools of one session, working in its person's browser. Watch
  // and unwatch change that session's context sources.
  function browserToolDefs(session) {
    var command = sessionBrowserCommand(session);
    function changeSources(key, watch) {
      var active = loadContextSources(slug, session.localId).filter(function (id) { return id !== key; });
      if (watch) active.push(key);
      saveContextSources(slug, session.localId, active, browser.personOfSession(session), watch ? key : null);
      sendToSession(session.localId, { type: "context_sources_state", active: active });
      return active;
    }
    var defs = require("./browser-mcp-server").getToolDefs(command, function () {
      var report = browser.forSession(session);
      return report ? Object.values(report.tabs) : [];
    }, {
      watchTab: function (tabId) { return changeSources("tab:" + tabId, true); },
      unwatchTab: function (tabId) { return changeSources("tab:" + tabId, false); },
    });
    // With no browser left, every tool says so, the ones that only read the
    // tab list included.
    return defs.map(function (def) {
      return Object.assign({}, def, {
        handler: function (args) {
          if (!browser.hasTabs(browser.forSession(session))) {
            return Promise.reject(new Error("Browser extension not connected"));
          }
          return def.handler(args);
        },
      });
    });
  }

  // The in-app MCP servers a session is offered, made when asked for. They are
  // listed only when the underlying capability is there: a tool nobody can use
  // wastes context and can make the model pick the wrong server (issue #325).
  //
  //   clay-browser -> only when the session's person has a browser connected
  function getLocalMcpServers(session) {
    if (!adapter || !browser.hasTabs(browser.forSession(session))) return undefined;
    try {
      var config = adapter.createToolServer({ name: "clay-browser", version: "1.0.0", tools: browserToolDefs(session) });
      if (!config) return undefined;
      var servers = {};
      servers[config.name || "clay-browser"] = config;
      return servers;
    } catch (e) {
      console.error("[project] Failed to create browser MCP server:", e.message);
      return undefined;
    }
  }

  // --- Team activity watcher (delegated to project-team.js) ---
  var _team = attachTeam({ clients: clients, canViewSession: canViewSession, sendTo: sendTo, config: require("./config"), sm: sm, osUsers: osUsers });

  // --- SDK bridge ---
  var sdk = createSDKBridge({
    cwd: cwd,
    slug: slug,
    osUsers: osUsers,
    sessionManager: sm,
    send: send,
    sendVendorRegistry: sendVendorRegistry,
    ensureProjectAccess: ensureProjectAccessForSession,
    getRightsRefusal: getRightsRefusal,
    pushModule: pushModule,
    adapter: adapter,
    adapters: adapters,
    getPermissionSettings: function () {
      return typeof opts.onGetPermissionSettings === "function" ? opts.onGetPermissionSettings() : null;
    },
    mcpServers: getLocalMcpServers,
    getEnabledMcpServers: getEnabledMcpServers,
    getRemoteMcpServers: function (session, how) { return _mcp.getMcpServers(session, how); },
    clayPort: serverPort,
    clayTls: serverTls,
    onProcessingChanged: onProcessingChanged,
    onTurnDone: null,
    onTeamCreate: function (session, teamId, cliSessionId, cwd) { _team.onTeamCreate(session, teamId, cliSessionId, cwd); },
    onTeamDelete: function (session) { _team.onTeamDelete(session); },
    onAgentSeen: opts.onAgentSeen || null,
    hydrateImageRefs: hydrateImageRefs,
    imagesDir: imagesDir,
    scheduleRateLimitResume: function (session, resetsAt) { return rateLimitResume.schedule(session, resetsAt); },
    hasRateLimitResume: function (session) { return rateLimitResume.has(session); },
    cancelRateLimitResume: function (session, reason) { return rateLimitResume.cancel(session, reason); },
    getAutoContinueSetting: function (session) {
      if (session && session.ownerId) {
        return usersModule.getAutoContinue(session.ownerId);
      }
      return false;
    },
    // lr-2d91: Live config callback so sdk-bridge reads the current threshold on
    // every query — not a stale value cached at bridge creation time.
    getConfig: function () {
      if (typeof opts.onGetDaemonConfig === "function") {
        return opts.onGetDaemonConfig();
      }
      return {};
    },
    // The agent features chosen in Settings, read on every session start so a
    // change reaches the next one.
    getAgentFeatureChoices: function () {
      return {
        server: typeof opts.onGetServerAgentFeatures === "function" ? opts.onGetServerAgentFeatures() : null,
        project: typeof opts.onGetProjectAgentFeatures === "function" ? opts.onGetProjectAgentFeatures(slug) : null,
      };
    },
    // The environment texts saved in Settings, read on every runtime start so
    // a change reaches the next one. The shared text goes to every runtime. The
    // project's text goes to a runtime only if projectEnvApplies says so for
    // the session it starts for (none: a warmup that serves every user, which
    // takes the project's text in single-user mode only).
    getRuntimeEnvSettings: function (session) {
      var shared = typeof opts.onGetSharedEnv === "function" ? opts.onGetSharedEnv() : null;
      var projectText;
      if (typeof opts.onGetProjectEnv === "function" && runtimeEnv.projectEnvApplies({
        multiUser: typeof projectAccess.isMultiUser === "function" ? projectAccess.isMultiUser() : true,
        projectOwnerId: getEnvOwnerId(),
        sessionOwnerId: (session && session.ownerId) || null,
      })) {
        var project = opts.onGetProjectEnv(envSlug);
        projectText = project && project.envrc;
      }
      return { shared: shared && shared.envrc, project: projectText };
    },
  });

  // --- Loop engine (delegated to project-loop.js) ---
  // --- Notification preferences (global singleton from server.js) ---
  var _notifications = opts.notificationsModule || null;

  var _loop = attachLoop({
    cwd: cwd,
    slug: slug,
    sm: sm,
    sdk: sdk,
    send: send,
    sendTo: sendTo,
    sendToSession: sendToSession,
    pushModule: pushModule,
    getHubSchedules: getHubSchedules,
    broadcastHubSchedules: broadcastHubSchedules,
    getAllProjectSessions: getAllProjectSessions,
    getSessionUnread: getSessionUnread,
    getStatus: getStatus,
    getLinuxUserForSession: getLinuxUserForSession,
    onProcessingChanged: onProcessingChanged,
    hydrateImageRefs: hydrateImageRefs,
    outboundLedger: outboundLedger,
    osUsers: osUsers,
    rights: rights,
  });
  var loopState = _loop.loopState;
  var loopRegistry = _loop.loopRegistry;
  var loopDir = _loop.loopDir;
  var startLoop = _loop.startLoop;
  var stopLoop = _loop.stopLoop;
  var resumeLoop = _loop.resumeLoop;

  // --- Terminal manager ---
  // broadcastTermList sends each connected client only the terminals they own.
  var tm;
  function broadcastTermListToAll() {
    for (var bws of clients) {
      if (bws.readyState === 1) {
        sendTo(bws, { type: "term_list", terminals: tm.list(bws) });
      }
    }
  }
  tm = createTerminalManager({
    cwd: cwd,
    send: send,
    sendTo: sendTo,
    isMultiUser: true,
    broadcastTermList: broadcastTermListToAll,
  });
  var nm = createNotesManager({ cwd: cwd, send: send, sendTo: sendTo });

  // Update checks disabled — this is a fork; updates are managed via clagentic-console releases.
  function runVersionCheck() { /* no-op */ }
  function scheduleNextHourlyBroadcast() { /* no-op */ }

  // --- WS connection handler (delegated to project-connection.js) ---
  function handleConnection(ws, wsUser) {
    _connection.handleConnection(ws, wsUser, handleMessage, handleDisconnection);

    // Initialize local MCP when a localhost client connects
    if (ws._clagenticLocal && _localMcp && !_localMcp.isReady()) {
      _localMcp.initialize(function () {
        // Rebuild proxy servers and broadcast state when local servers are ready
        _mcp.rebuildAndBroadcast();
      });
    }
  }

  // --- WS message handler ---
  // The session a connection is viewing, for every handler that acts on it.
  // One that the connection's user can no longer read (it turned private, or
  // changed owner, after the switch) is no session: the connection is unbound
  // from it and told, so no handler needs its own check.
  function getSessionForWs(ws) {
    var session = sm.sessions.get(ws._clagenticActiveSession) || null;
    if (!session) return null;
    if (canViewSession(ws, session)) return session;
    unbindViewer(ws);
    return null;
  }

  function unbindViewer(ws) {
    ws._clagenticActiveSession = null;
    sendTo(ws, { type: "error", text: "This session is not available." });
    broadcastPresence();
  }

  // --- Scheduled input (lib/scheduled-input/) ---
  // The daemon-wide service owns every scheduled input, a person's and an
  // agent's alike; this project only hands it the rate-limit resume. A context
  // built without one (unit harnesses) schedules nothing.
  var scheduledInput = opts.scheduledInput || null;
  // The Team view's agent-messages query (lib/team-traffic.js); null in a bare harness.
  var teamTraffic = opts.teamTraffic || null;

  // The automatic "continue" after a rate limit: one once record on the session,
  // timed after the limit resets. This is the only caller that adds the
  // post-reset buffer (lib/scheduled-input/rate-limit-resume.js).
  var rateLimitResume = createRateLimitResume({ service: scheduledInput, slug: slug });

  // opts.canAccessProject(userId, slug, proof) is wired by server.js for every real
  // project; a context built without it (unit harnesses) has no access policy
  // to apply to its own slug but still refuses to forward to another project.
  var _messageGate = createMessageGate({
    slug: slug,
    canAccess: typeof opts.canAccessProject === "function" ? opts.canAccessProject : null,
    getProject: opts.getProject,
  });

  function handleMessage(ws, msg) {
    // --- Access gate: every message is authorized before any handler runs ---
    var gate = _messageGate.authorize(ws, msg);
    if (!gate.allowed) {
      if (gate.error) {
        var named = typeof msg.targetSlug === "string" && msg.targetSlug;
        var rid = typeof msg.rid === "string" ? msg.rid : undefined;
        sendTo(ws, { type: "error", text: gate.error, refused: { type: msg.type, slug: named || slug, rid: rid } });
      }
      return;
    }
    // --- Cross-project routing (e.g. permission_response from notification banner) ---
    if (gate.target) {
      gate.target.handleMessage(ws, gate.message);
      return;
    }
    msg = gate.message;

    // --- Team activity messages (delegated to project-team.js) ---
    if (_team.handleClientMsg(ws, msg)) return;

    // --- DM messages (delegated to server-level handler) ---
    if (msg.type === "dm_open" || msg.type === "dm_send" || msg.type === "dm_list" || msg.type === "dm_typing" || msg.type === "dm_add_favorite" || msg.type === "dm_remove_favorite") {
      if (typeof opts.onDmMessage === "function") {
        opts.onDmMessage(ws, msg);
      }
      return;
    }

    // --- @Mention: user-to-user side conversation in this session ---
    if (msg.type === "user_mention") {
      handleUserMention(ws, msg);
      return;
    }

    // --- Vendor model switching ---
    if (msg.type === "get_vendor_models") {
      // The vendor is a client-supplied name: only a known vendor is ever
      // used as a key, and every lookup reads own properties only.
      var requestedVendor = isKnownVendor(msg.vendor) ? msg.vendor : null;
      // A user who cannot be run as is refused by name before any adapter is
      // created or initialised: the daemon account never stands in for them.
      var vmLinuxUser = null;
      try {
        vmLinuxUser = getLinuxUserForWs(ws);
      } catch (refusal) {
        if (!(refusal instanceof OsUserError)) throw refusal;
        sendTo(ws, { type: "error", text: refusal.message, code: refusal.code });
        sendTo(ws, { type: "model_info", model: "", models: [], vendor: typeof msg.vendor === "string" ? msg.vendor : "", availableVendors: [] });
        return;
      }
      (async function() {
        if (requestedVendor) {
          try {
            // What the adapter's live session advertises narrows its
            // declaration; it is recorded for this vendor and the clients told.
            var recordInit = function (initResult) {
              sessionCapabilities.recordCapabilities(sm, requestedVendor, initResult && initResult.capabilities);
              sendVendorRegistry();
            };
            // In os-users mode an agent that keeps one server per account is
            // started for the asking user's own account, never the daemon's.
            var vmAccount = vmLinuxUser ? { linuxUser: vmLinuxUser } : {};
            var vendorAdapter = ownValue(adapters, requestedVendor) || null;
            if (!vendorAdapter) {
              vendorAdapter = await yoke.lazyCreateAdapter(adapters, requestedVendor, Object.assign({
                cwd: cwd,
                osUsers: osUsers,
                clayPort: serverPort,
                clayTls: serverTls,
                slug: slug,
                runtimeEnv: sdk.getRuntimeEnvOverlay(),
                getEnabledMcpServers: getEnabledMcpServers,
              }, vmAccount), recordInit);
            } else if ((!sm.modelsByVendor || !ownValue(sm.modelsByVendor, requestedVendor)) && typeof vendorAdapter.init === "function") {
              recordInit(await vendorAdapter.init(Object.assign({
                cwd: cwd,
                clayPort: serverPort,
                clayTls: serverTls,
                slug: slug,
                runtimeEnv: sdk.getRuntimeEnvOverlay(),
              }, vmAccount)));
            }
            if (vendorAdapter) {
              sm.availableVendors = Object.keys(adapters);
              sm.modelsByVendor = sm.modelsByVendor || Object.create(null);
              if (!ownValue(sm.modelsByVendor, requestedVendor) && typeof vendorAdapter.supportedModels === "function") {
                putOwn(sm.modelsByVendor, requestedVendor, await vendorAdapter.supportedModels(Object.assign({ runtimeEnv: sdk.getRuntimeEnvOverlay() }, vmAccount)));
              }
            }
          } catch (e) {
            console.error("[project] get_vendor_models lazy init failed for " + requestedVendor + ":", e.message || e);
          }
        }
        var vendorModels = (sm.modelsByVendor && ownValue(sm.modelsByVendor, requestedVendor)) || [];
        var firstModel = vendorModels[0] || "";
        // model value can be string or {value, displayName} object
        var defaultModel = typeof firstModel === "string" ? firstModel : (firstModel.value || "");
        // Preserve the user's current model selection if it belongs to this
        // vendor, rather than always snapping back to the vendor's default.
        var modelToSend = defaultModel;
        if (sm.currentModel) {
          for (var mi = 0; mi < vendorModels.length; mi++) {
            var mv = typeof vendorModels[mi] === "string" ? vendorModels[mi] : (vendorModels[mi].value || "");
            if (mv === sm.currentModel) {
              modelToSend = sm.currentModel;
              break;
            }
          }
        }
        // The model of the session the page is on, where this agent lists it.
        var own = getSessionForWs(ws);
        if (own && (own.vendor || sm.defaultVendor) === requestedVendor &&
            vendorModels.some(function (m) { return (m.value || m) === own.model; })) modelToSend = own.model;
        sendTo(ws, { type: "model_info", model: modelToSend, models: vendorModels, vendor: typeof msg.vendor === "string" ? msg.vendor : "", availableVendors: sm.availableVendors || [] });
      })();
      return;
    }

    // --- Debate ---
    // --- MCP bridge (remote MCP servers via extension) ---
    if (msg.type === "mcp_toggle_server" && _mcpSettingsGate.refuse(ws, msg.type, envSlug)) {
      // The switch the page already flipped goes back to where it stands.
      _mcp.sendConnectionState(ws);
      return;
    }
    if (_mcp.handleMcpMessage(ws, msg)) return;

    // --- Notification preferences (delegated to notification-prefs-ws.js) ---
    if (_notifications.handleNotificationMessage(ws, msg)) return;

    // --- The activity feed's acks (lib/activity-feed/ws.js) ---
    if (activityFeed.current().handleMessage(ws, msg)) return;

    // --- The ! command line (delegated to project-user-shell.js) ---
    if (_userShell.handleUserShellMessage(ws, msg)) return;

    // --- Sessions, config, project mgmt (delegated to project-sessions.js) ---
    if (_sessions.handleSessionsMessage(ws, msg)) return;

    // --- Filesystem, settings, env (delegated to project-filesystem.js) ---
    if (_instructions.handleInstructionsMessage(ws, msg)) return;
    if (_filesystem.handleFilesystemMessage(ws, msg)) return;

    // --- Notes, terminals, context, user message (delegated to project-user-message.js) ---
    if (_userMessage.handleUserMessage(ws, msg)) return;
  }

  // --- Shared helpers ---

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // --- User-to-user mention engine (delegated to project-user-mention.js) ---
  var _userMention = attachUserMention({
    slug: slug,
    sm: sm,
    send: send,
    sendTo: sendTo,
    sendToSession: sendToSession,
    sendToSessionOthers: sendToSessionOthers,
    getSessionForWs: getSessionForWs,
    getLinuxUserForSession: getImageOwnerForSession,
    imageKeptReason: function (session) { return imageAccountFor(session).kept; },
    saveImageFile: saveImageFile,
    hydrateImageRefs: hydrateImageRefs,
    usersModule: usersModule,
    pushModule: pushModule,
    isUserOnline: opts.isUserOnline || function () { return false; },
    getProjectTitle: function () { return title || slug; },
  });
  var handleUserMention = _userMention.handleUserMention;

  // --- Session presence (who is viewing which session) ---
  function broadcastPresence() {
    var presence = {};
    for (var c of clients) {
      if (!c._clagenticUser || !c._clagenticActiveSession) continue;
      var sid = c._clagenticActiveSession;
      if (!canViewSession(c, sm.sessions.get(sid))) continue;
      if (!presence[sid]) presence[sid] = [];
      var u = c._clagenticUser;
      var p = u.profile || {};
      // Deduplicate: skip if this user is already listed for this session
      var dominated = false;
      for (var di = 0; di < presence[sid].length; di++) {
        if (presence[sid][di].id === u.id) { dominated = true; break; }
      }
      if (dominated) continue;
      presence[sid].push({
        id: u.id,
        displayName: p.name || u.displayName || u.username,
        username: u.username,
        avatarStyle: p.avatarStyle || "thumbs",
        avatarSeed: p.avatarSeed || u.username,
        avatarCustom: p.avatarCustom || "",
      });
    }
    // Each client is sent only the sessions it can read: a private session's
    // id, and who has it open, are not for anyone else.
    var sessionIds = Object.keys(presence);
    for (var r of clients) {
      var visible = {};
      for (var si = 0; si < sessionIds.length; si++) {
        var key = sessionIds[si];
        if (canViewSession(r, sm.sessions.get(Number(key)))) visible[key] = presence[key];
      }
      sendTo(r, { type: "session_presence", presence: visible });
    }
  }

  // --- WS disconnection handler (delegated to project-connection.js) ---
  function handleDisconnection(ws) {
    // What this connection reported goes with it, and so do the calls waiting on it.
    browser.drop(ws);
    extensionCommands.drop(ws);
    if (_mcp) _mcp.handleDisconnect(ws);
    _connection.handleDisconnection(ws);
  }

  // --- Sessions/config/project handler (delegated to project-sessions.js) ---
  var _sessions = attachSessions({
    getLinuxUserForWs: getLinuxUserForWs,
    vendorRegistryFor: vendorRegistryFor,
    cwd: cwd,
    slug: slug,
    osUsers: osUsers,
    debug: debug,
    currentVersion: currentVersion,
    sm: sm,
    sdk: sdk,
    tm: tm,
    clients: clients,
    send: send,
    sendTo: sendTo,
    sendToAdmins: sendToAdmins,
    sendToSession: sendToSession,
    sendToSessionOthers: sendToSessionOthers,
    opts: opts,
    usersModule: usersModule,
    projectAccess: projectAccess,
    pushModule: pushModule,
    getSessionForWs: getSessionForWs,
    getLinuxUserForSession: getLinuxUserForSession,
    ensureProjectAccessForSession: ensureProjectAccessForSession,
    hydrateImageRefs: hydrateImageRefs,
    onProcessingChanged: onProcessingChanged,
    broadcastPresence: broadcastPresence,
    adapter: adapter,
    getProjectList: getProjectList,
    getProjectCount: getProjectCount,
    getScheduleCount: getScheduleCount,
    moveScheduleToProject: moveScheduleToProject,
    moveAllSchedulesToProject: moveAllSchedulesToProject,
    getHubSchedules: getHubSchedules,
    broadcastHubSchedules: broadcastHubSchedules,
    fetchVersion: fetchVersion,
    isNewer: isNewer,
    getProjectOwnerId: function () { return projectOwnerId; },
    getAccessOwnerId: worktreeMeta ? getEnvOwnerId : null,
    setProjectOwnerId: function (id) { projectOwnerId = id; },
    getUpdateChannel: function () { return updateChannel; },
    setUpdateChannel: function (ch) {
      updateChannel = ch;
      if (onSetUpdateChannel) onSetUpdateChannel(ch);
    },
    getLatestVersion: function () { return latestVersion; },
    setLatestVersion: function (v) { latestVersion = v; },
    onCreateWorktree: onCreateWorktree,
    IGNORED_DIRS: IGNORED_DIRS,
    loadContextSources: loadContextSources,
    saveContextSources: saveContextSources,
  });

  // --- User message handler (delegated to project-user-message.js) ---
  var _userMessage = attachUserMessage({
    cwd: cwd,
    slug: slug,
    osUsers: osUsers,
    sm: sm,
    sdk: sdk,
    nm: nm,
    tm: tm,
    clients: clients,
    send: send,
    sendTo: sendTo,
    sendToSession: sendToSession,
    sendToSessionOthers: sendToSessionOthers,
    opts: opts,
    usersModule: usersModule,
    getSessionForWs: getSessionForWs,
    canViewSession: canViewSession,
    getLinuxUserForSession: getImageOwnerForSession,
    ensureProjectAccessForSession: ensureProjectAccessForSession,
    getOsUserInfoForWs: getOsUserInfoForWs,
    hydrateImageRefs: hydrateImageRefs,
    saveImageFile: saveImageFile,
    imagesDir: imagesDir,
    onProcessingChanged: onProcessingChanged,
    _loop: _loop,
    browser: browser,
    mayAnswerExtensionCommand: extensionCommands.mayAnswer,
    requestTabContext: requestTabContext,
    scheduledInput: scheduledInput,
    teamTraffic: teamTraffic,
    agentRoster: opts.agentRoster || null,
    loadContextSources: loadContextSources,
    loadContextAdders: loadContextAdders,
    saveContextSources: saveContextSources,
    escapeRegex: escapeRegex,
    adapter: adapter,
    getHubSchedules: getHubSchedules,
    getProjectOwnerId: function () { return projectOwnerId; },
    mayOpenTerminal: function (userId) {
      return !rights || rights.ask(userId, slug, "terminal").may === "yes";
    },
    // For a terminal that was allowed and is still opening: as for everything
    // else that is under way, only a known loss ends it.
    hasLostTerminal: function (userId) {
      return !!rights && rights.ask(userId, slug, "terminal").may === "no";
    },
  });

  // --- The ! command line (delegated to project-user-shell.js) ---
  var _userShell = attachUserShell({
    slug: slug,
    cwd: cwd,
    osUsers: osUsers,
    sm: sm,
    sdk: sdk,
    send: send,
    sendTo: sendTo,
    usersModule: usersModule,
    projectAccess: projectAccess,
    opts: opts,
    getSessionForWs: getSessionForWs,
  });

  // --- Filesystem handler (delegated to project-filesystem.js) ---
  var _filesystem = attachFilesystem({
    cwd: cwd,
    slug: slug,
    osUsers: osUsers,
    sm: sm,
    send: send,
    sendTo: sendTo,
    fileAccess: fileAccess,
    getOsUserInfoForWs: getOsUserInfoForWs,
    startFileWatch: startFileWatch,
    stopFileWatch: stopFileWatch,
    startDirWatch: startDirWatch,
    usersModule: usersModule,
    projectAccess: projectAccess,
    fsAsUser: fsAsUser,
    validateEnvString: validateEnvString,
    envSlug: envSlug,
    getEnvOwnerId: getEnvOwnerId,
    opts: opts,
    IGNORED_DIRS: IGNORED_DIRS,
    IMAGE_EXTS: IMAGE_EXTS,
  });

  // --- Instructions panel (delegated to project-instructions.js) ---
  var _instructions = attachInstructions({
    cwd: cwd,
    osUsers: osUsers,
    sendTo: sendTo,
    fileAccess: fileAccess,
    projectAccess: projectAccess,
    getOsUserInfoForWs: getOsUserInfoForWs,
    fsAsUser: fsAsUser,
  });

  // --- MCP bridge handler for Codex (Track 2) ---
  // Provides list_tools and call_tool operations over HTTP for
  // mcp-bridge-server.js, for the one session whose credential asked.
  function getMcpBridgeHandler(session) {
    // The servers the session has now: the in-app ones, then the remote ones.
    // The list and every call are served from this and nothing else.
    function sessionServers() {
      var servers = Object.assign(Object.create(null), getLocalMcpServers(session));
      // Codex runs the switched-on host servers itself.
      var remote = _mcp.getMcpServers(session, { runsHost: true });
      Object.keys(remote).forEach(function (name) {
        if (!servers[name]) servers[name] = remote[name];
      });
      return servers;
    }

    // A diagnostic names the person's own servers, so it goes to them.
    function reportToPerson(diagnostic) {
      var person = browser.personOfSession(session);
      for (var ws of clients) {
        if (browser.personOfConnection(ws) === person) sendTo(ws, diagnostic);
      }
    }

    return {
      listTools: function () {
        var tools = [];
        var toJSONSchema = mcpToolSchema.loadToJSONSchema();
        var servers = sessionServers();
        // A tool whose schema cannot be converted is left out and reported,
        // never listed with no parameters.
        Object.keys(servers).forEach(function (serverName) {
          mcpToolSchema.listServerTools(serverName, servers[serverName], toJSONSchema, reportToPerson).forEach(function (tool) {
            tools.push({
              server: serverName,
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            });
          });
        });
        return Promise.resolve(tools);
      },
      callTool: function (serverName, toolName, args) {
        var server = ownValue(sessionServers(), serverName);
        var tool = server ? mcpToolSchema.findRegisteredTool(server, toolName) : null;
        if (tool && typeof tool.handler === "function") {
          // The console's own tools carry zod schemas, and Codex sends the arguments unchecked. A null is a field not given.
          var asked = args && typeof args === "object" && !Array.isArray(args) ? Object.fromEntries(Object.entries(args).filter(function (e) { return e[1] !== null; })) : args || {};
          var given = tool.inputSchema && typeof tool.inputSchema.safeParse === "function" ? tool.inputSchema.safeParse(asked) : null;
          if (given && !given.success) return Promise.resolve({ isError: true, content: [{ type: "text", text: "Invalid arguments: " + given.error.message }] });
          return Promise.resolve(tool.handler(args));
        }
        var missing = "Tool not found: " + serverName + "/" + toolName;
        if (!browser.forSession(session)) missing += ". No browser is connected.";
        return Promise.reject(new Error(missing));
      },
    };
  }

  // --- HTTP handler (delegated to project-http.js) ---
  var uploadFolders = createUploadFolders(cwd);
  var _http = attachHTTP({
    cwd: cwd,
    slug: slug,
    project: title || project,
    getProjectName: function () { return title || project; },
    sm: sm,
    send: send,
    imagesDir: imagesDir,
    osUsers: osUsers,
    pushModule: pushModule,
    projectAccess: projectAccess,
    getOsUserInfoForReq: getOsUserInfoForReq,
    canViewSession: canViewSession,
    uploadFolders: uploadFolders,
    getMcpBridgeHandler: getMcpBridgeHandler,
    mayStillUse: function (userId) {
      return !rights || rights.ask(userId, slug).may === "yes";
    },
  });
  var handleHTTP = _http.handleHTTP;

  // For my_permissions, so that the page works out nothing of its own.
  function importRefusalFor(ws) {
    return projectAccess.importRefusal(ws._clagenticUser, projectAccess.authOf(ws));
  }

  // --- Connection handler (delegated to project-connection.js) ---
  var _connection = attachConnection({
    importRefusal: importRefusalFor,
    vendorRegistryFor: vendorRegistryFor,
    cwd: cwd,
    slug: slug,
    liteStatus: _liteStatus,
    osUsers: osUsers,
    debug: debug,
    currentVersion: currentVersion,
    lanHost: lanHost,
    hasCaCert: opts.hasCaCert,
    sm: sm,
    tm: tm,
    nm: nm,
    clients: clients,
    send: send,
    sendTo: sendTo,
    opts: opts,
    _loop: _loop,
    _mcp: _mcp,
    _notifications: _notifications,
    hydrateImageRefs: hydrateImageRefs,
    broadcastClientCount: broadcastClientCount,
    broadcastPresence: broadcastPresence,
    getProjectList: getProjectList,
    getHubSchedules: getHubSchedules,
    loadContextSources: loadContextSources,
    saveContextSources: saveContextSources,
    stopFileWatch: stopFileWatch,
    stopAllDirWatches: stopAllDirWatches,
    getProjectOwnerId: function () { return projectOwnerId; },
    setProjectOwnerId: function (id) { projectOwnerId = id; },
    getLatestVersion: function () { return latestVersion; },
    getTitle: function () { return title; },
    getProject: function () { return project; },
    severalPeople: browser.severalPeople,
    // Exposed so the first websocket connection can lazily warm up the
    // adapters for this project (see project-connection handleConnection).
    warmup: function () {
      sdk.warmup();
    },
  });

  // --- What a change of a person's rights ends here (project-rights.js) ---
  var _rights = createProjectRights({
    slug: slug,
    sm: sm,
    tm: tm,
    clients: clients,
    osUsers: osUsers,
    users: usersModule,
    importRefusal: importRefusalFor,
    loop: _loop,
    userShell: _userShell,
    scheduledInput: scheduledInput,
    sendTo: sendTo,
    disconnected: handleDisconnection,
    stopWatches: function (ws) {
      stopFileWatch(ws);
      stopAllDirWatches(ws);
    },
    sendTermLists: broadcastTermListToAll,
    // The list says which schedules run, and each client gets its own.
    sendSchedules: function () { if (clients.size) broadcastHubSchedules(); },
  });

  // The idle reaper runs from attach, not from the first WebSocket: a project
  // reached only over IPC (open-session, send-input, scheduled input, external
  // trigger, loop) would otherwise never reap its idle sessions. A repeated
  // start is a no-op in the bridge, and destroy() stops the timer.
  sdk.startIdleReaper();

  // --- Destroy ---
  // opts.reason says why the project is going away. Only a daemon shutdown
  // (sessionReclaim.RESTART_REASON) records its live background agents as
  // resumable: removing a project is a deliberate operator act, and its
  // sessions are not expected to come back. opts.tally, when given, collects
  // the announcement results so the caller logs one summary per shutdown.
  function destroy(opts) {
    var daemonShutdown = !!opts && opts.reason === sessionReclaim.RESTART_REASON;
    var tally = opts && opts.tally;
    // Ended before the aborts below, which would otherwise record the
    // daemon going away as each session's own abort.
    if (daemonShutdown) promptsFor(sm).shutdown();
    // Before the aborts below: only a daemon shutdown leaves a loop resumable.
    _loop.destroy({ daemonShutdown: daemonShutdown });
    stopAllWatches();
    _team.destroy();
    // The model warmup's claude child belongs to no session, so the session
    // aborts below never reach it.
    var warmupSettled = sdk.abortWarmup();
    var workerReaps = [];
    // Abort all active sessions and clean up mention sessions
    sm.sessions.forEach(function (session) {
      // Before the abort below drops the agents' registration: the shutdown
      // kills them, so the session is recorded as resumable.
      if (daemonShutdown) {
        sessionReclaim.countShutdownReclaim(tally, sessionReclaim.announceShutdownReclaim(session, sm));
      }
      session.destroying = true;
      // Now: the end of the query's stream may never be reached before the exit.
      queuedChat.dropAll(session);
      mcpBridgeCredential.forget(session);
      if (session.autoContinueTimer) {
        clearTimeout(session.autoContinueTimer);
        session.autoContinueTimer = null;
      }
      if (session.abortController) {
        try { session.abortController.abort(); } catch (e) { logSwallowed("project", "session abort on destroy", e); }
      }
      // Close SDK query to terminate the underlying claude child process
      if (session.queryInstance && typeof session.queryInstance.close === "function") {
        try { session.queryInstance.close(); } catch (e) { logSwallowed("project", "query close on destroy", e); }
      }
      session.queryInstance = null;
      if (session.messageQueue) {
        try { session.messageQueue.end(); } catch (e) { logSwallowed("project", "message queue end on destroy", e); }
      }
      if (session.worker) {
        try {
          // reap() also kills; it adds the wait for the group to empty.
          if (typeof session.worker.reap === "function") workerReaps.push(session.worker.reap());
          else session.worker.kill();
        } catch (e) { logSwallowed("project", "worker stop on destroy", e); }
        session.worker = null;
      }
    });
    // Deregister the process-level exit listener added by createSessionManager
    // so it does not accumulate across project open/close cycles (lr-daca).
    sm.destroy();
    // Kill all terminals
    tm.destroyAll();
    // Shut down local MCP stdio child processes to prevent zombie processes
    // and port conflicts when the project is re-created (lr-4078).
    if (_localMcp && typeof _localMcp.shutdown === "function") {
      try { _localMcp.shutdown(); } catch (e) { logSwallowed("project", "local MCP shutdown", e); }
    }
    for (var ws of clients) {
      _connection.recordDisconnect(ws);
      try { ws.close(); } catch (e) { logSwallowed("project", "client socket close on destroy", e); }
    }
    clients.clear();
    uploadFolders.removeAll();

    // An adapter whose runtime belongs to this project (perProjectRuntime trait) is
    // shut down with it; one shared across projects is left running.
    var shutdowns = [];
    Object.keys(adapters || {}).forEach(function (vendor) {
      var owned = adapters[vendor];
      if (!owned || typeof owned.shutdown !== "function") return;
      if (!yoke.registry.traitOf(vendor, "perProjectRuntime")) return;
      shutdowns.push(Promise.resolve(owned.shutdown()).catch(function(err) {
        console.error("[project] " + vendor + " shutdown failed for " + slug + ":", err && err.message ? err.message : err);
        return false;
      }));
    });
    // The aborts and closes above only ask the claude processes to leave. This
    // project's promise settles once they have, by SIGTERM then SIGKILL when
    // they do not: a process still running when the daemon exits is never
    // signalled again.
    workerReaps.forEach(function (reaped) {
      shutdowns.push(reaped.then(function (r) { return r.gone; }));
    });
    shutdowns.push(childReap.withDeadline(warmupSettled, WARMUP_SETTLE_MS).then(function () {
      return childReap.reapClaudeChildren({ cwd: cwd });
    }).then(function (r) { return r.left === 0; }));
    return Promise.all(shutdowns).then(function (results) {
      return results.every(function (ok) { return ok !== false; });
    });
  }

  // --- Status info ---
  function getStatus() {
    var sessionCount = sm.sessions.size;
    var hasProcessing = false;
    var hasWaiting = false;
    // Every prompt awaiting the operator, of any kind, flags the project.
    var pendingPermCount = 0;
    var prompts = promptsFor(sm);
    sm.sessions.forEach(function (s) {
      if (s.isProcessing) hasProcessing = true;
      if (sessionLiveness.activityOf(s) === sessionLiveness.ACTIVITY.WAITING) hasWaiting = true;
      pendingPermCount += prompts.pendingCount(s);
    });
    var status = {
      slug: slug,
      path: cwd,
      project: project,
      title: title,
      icon: icon,
      folderName: folderName || null,
      preferredAgent: preferredAgent,
      clients: clients.size,
      sessions: sessionCount,
      isProcessing: hasProcessing,
      waiting: hasWaiting,
      pendingPermissions: pendingPermCount,
      projectOwnerId: projectOwnerId,
    };
    if (worktreeMeta) {
      status.isWorktree = true;
      status.parentSlug = worktreeMeta.parentSlug;
      status.branch = worktreeMeta.branch;
      status.worktreeAccessible = worktreeMeta.accessible;
    }
    var seen = {};
    var onlineUsers = [];
    for (var c of clients) {
      if (!c._clagenticUser) continue;
      var u = c._clagenticUser;
      if (seen[u.id]) continue;
      seen[u.id] = true;
      var p = u.profile || {};
      onlineUsers.push({
        id: u.id,
        displayName: p.name || u.displayName || u.username,
        username: u.username,
        avatarStyle: p.avatarStyle || "thumbs",
        avatarSeed: p.avatarSeed || u.username,
        avatarCustom: p.avatarCustom || "",
      });
    }
    status.onlineUsers = onlineUsers;
    return status;
  }

  function setTitle(newTitle) {
    title = newTitle || null;
    // Each client is sent the project list it is allowed to see.
    for (var ws of clients) {
      var visibleProjects = getProjectList(ws._clagenticUser ? ws._clagenticUser.id : null, projectAccess.authOf(ws));
      sendTo(ws, { type: "info", cwd: cwd, slug: slug, project: title || project, version: currentVersion, buildId: clientBuildId.get(), debug: !!debug, osUsers: osUsers, lanHost: lanHost, projectCount: visibleProjects.length, projects: visibleProjects, projectOwnerId: projectOwnerId });
    }
  }

  function setIcon(newIcon) {
    icon = newIcon || null;
  }

  function setFolderName(name) {
    folderName = name || null;
  }

  function setPreferredAgent(agent) {
    preferredAgent = agent || null;
  }

  return {
    cwd: cwd,
    slug: slug,
    project: project,
    clients: clients,
    sm: sm,
    sdk: sdk,
    send: send,
    sendTo: sendTo,
    forEachClient: function (fn) {
      for (var ws of clients) {
        if (ws.readyState === 1) fn(ws);
      }
    },
    handleConnection: handleConnection,
    handleMessage: handleMessage,
    handleDisconnection: handleDisconnection,
    handleHTTP: handleHTTP,
    cutRights: _rights.cutRights,
    cutUser: _rights.cutUser,
    getMcpBridgeHandler: getMcpBridgeHandler,
    getStatus: getStatus,
    getSessionManager: function () { return sm; },
    // A server default was changed in another project: reload this project's
    // saved defaults and tell its clients.
    refreshServerDefaults: _sessions.refreshServerDefaults,
    getSchedules: _loop.getSchedules,
    countSchedules: _loop.countSchedules,
    importSchedule: _loop.importSchedule,
    removeSchedule: _loop.removeSchedule,
    setTitle: setTitle,
    setIcon: setIcon,
    setFolderName: setFolderName,
    setPreferredAgent: setPreferredAgent,
    setProjectOwner: function (ownerId) { projectOwnerId = ownerId; },
    getProjectOwner: function () { return projectOwnerId; },
    refreshUserProfile: function (userId) {
      var user = usersModule.findUserById(userId);
      if (!user) return;
      for (var ws of clients) {
        if (ws._clagenticUser && ws._clagenticUser.id === userId) {
          ws._clagenticUser = user;
        }
      }
      broadcastClientCount();
      broadcastPresence();
    },
    onProcessingChanged: onProcessingChanged,
    getLinuxUserForSession: getLinuxUserForSession,
    ensureProjectAccessForSession: ensureProjectAccessForSession,
    // The shared mode check for a session on its vendor, for a caller outside
    // the WebSocket handlers (session-input.js, which opens sessions).
    checkPermissionModeFor: function (session, mode) { return sdk.checkModeFor(session, mode, true); },
    // Whether the session's vendor takes an additive settings file.
    supportsSettingsFileFor: function (session) { return sdk.supportsSettingsFile(session); },
    // Ends the adapters' runtimes that nothing is using (see idle-adapter-reaper.js).
    reclaimIdleAdapters: function (idleMs) {
      return reclaimIdleAdapters(adapters, idleMs);
    },
    destroy: function (opts) {
      sdk.stopIdleReaper();
      return destroy(opts);
    },
  };
}

module.exports = { createProjectContext: createProjectContext, safePath: safePath, safeClaudePath: safeClaudePath, validateEnvString: validateEnvString };

