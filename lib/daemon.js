#!/usr/bin/env node

// Polyfill Symbol.dispose/asyncDispose if missing (Node 20.x may not have it)
if (!Symbol.dispose) Symbol.dispose = Symbol("Symbol.dispose");
if (!Symbol.asyncDispose) Symbol.asyncDispose = Symbol("Symbol.asyncDispose");

// Increase listener limit for projects with many worktrees
process.setMaxListeners(50);

// Remove CLAUDECODE env var so the SDK can spawn Claude Code child processes
// (prevents "cannot be launched inside another Claude Code session" error)
delete process.env.CLAUDECODE;

var fs = require("fs");
var path = require("path");
// What this process loaded is recorded before anything else is required from
// lib/, so an install landing during startup is seen as a change afterwards.
// Set by the starting CLI when this process runs from a release-directory copy
// of the package (lib/release-dir.js): the installed package, which the loaded
// build is compared with. Read straight from the environment so that nothing
// from lib/ is loaded before the identity below is captured.
var installedRoot = process.env.CLAGENTIC_CONSOLE_INSTALLED_ROOT || null;
// A handoff to this process only. Left in process.env it reaches every agent
// session and test run this daemon spawns, where a daemon started from them
// would compare itself with this install instead of its own. The value lives on
// in installedRoot; the successor is started through the installed CLI, which
// sets it again for the process it launches.
delete process.env.CLAGENTIC_CONSOLE_INSTALLED_ROOT;
var buildIdentity = require("./build-identity").createBuildIdentity(__dirname, { installedRoot: installedRoot });
require("./node-version")(process.versions.node);
var { loadConfig, saveConfig, socketPath, ensureConfigDir, generateSlug, syncClayrc, removeFromClayrc, writeCrashInfo, readCrashInfo, clearCrashInfo, isPidAlive, clearStaleConfig, isStaleDaemonState, REAL_HOME, CONFIG_DIR, CLAGENTIC_HOME, consoleHomeNotice, searchEarlierCopy } = require("./config");
var { createIPCServer } = require("./ipc");
var childReap = require("./child-reap");
var { createEnvSettings, removeEnvrcOnOwnerChange } = require("./daemon-env-settings");
var { startIdleAdapterReaper } = require("./idle-adapter-reaper");
var { createServer } = require("./server");
var promptRegistry = require("./prompt-registry");
var { checkAclSupport, provisionAllUsers, provisionLinuxUser, deactivateLinuxUser, ensureProjectsDir, resolveUserAccount, isHomeDirectory } = require("./os-users");
var { namesWithAccess, grantProjectAccess, revokeProjectAccess } = require("./project-shares");
var { createFileAccessReport } = require("./file-access-report");
var projectBootstrap = require("./project-bootstrap");
var usersModule = require("./users");
var { createWorktree, removeWorktree, isWorktree } = require("./worktree");
var { isWorktreeSlug, scanAndRegisterWorktrees, rescanWorktrees, stopWorktreeRescans, registers, cleanupWorktreesForParent, getFilteredRemovedProjects, registerWorktreeSlug, unregisterWorktreeSlug, getWorktreeParent, getProjectAccessRecord } = require("./daemon-projects");
var { buildCloneArgs } = require("./clone-validate");
var storeName = require("./project-store-name");
var { getActiveLiveCount, buildActivityDiagnosticsResponse } = require("./sdk-bridge");
var { startMemoryHighWatcher, checkAppliedMemoryCeiling } = require("./memory-limits");
var { readPermissionSettings, DEFAULT_OPENED_SESSION_MODE, DEFAULT_TRIGGER_TURN_ORIGIN } = require("./permission-settings");
var codexDefaultStore = require("./codex-default-store");
var agentFeatures = require("./agent-features");
var userShellSettings = require("./user-shell-settings");
var promptExpirySettings = require("./prompt-expiry-settings");
var settingsRegistry = require("./settings-registry");
var chatWidthSetting = settingsRegistry.findSetting("chatWidth");
var sessionListAvatarsSetting = settingsRegistry.findSetting("sessionListAvatars");
var memAvailableSetting = settingsRegistry.findSetting("memAvailableMinMB");
var tokensPerMbSetting = settingsRegistry.findSetting("tokensPerMbHeadroom");
var liteAutoEnrollSetting = settingsRegistry.findSetting("liteAutoEnroll");
var promptRemindersSetting = settingsRegistry.findSetting("promptReminders");
var outboundRetentionSetting = settingsRegistry.findSetting("outboundRetentionDays");
var { createDrain } = require("./drain");
var { setNewWorkGate } = require("./new-work-gate");
var { shedMemory } = require("./memory-shed");
var { dropSkillsCache } = require("./server-skills");
var { createBuildMonitor } = require("./build-monitor");
var { createBuildUpdateRestart } = require("./build-update-restart");
var { composeNotice, noticeCooldownFrom, composeRestartingNotice, inFlightSessions } = require("./build-update-offer");
var { createStandingOffer } = require("./build-update-standing");
var buildUpdateNotify = require("./build-update-notify");
var { listBuildChanges, resolveHistoryRepo } = require("./build-changes");
var { RESTART_EXIT_CODE, isSupervised, unsupervisedEnv } = require("./supervisor");
var liteRun = require("./lite-run");
var { SLUG_RE: CUSTOM_ICON_SLUG_RE, CUSTOM_EMOJI_CT } = require("./server-settings");

var daemonVersion = require("../package.json").version;
var { readConsoleEnv } = require("./env-compat");
var { resolveProjectsDir, legacyNotice } = require("./projects-dir");
var configFile = readConsoleEnv("CLAGENTIC_CONSOLE_CONFIG") || require("./config").configPath();
var config;

// Ensure dirs exist before any file access — daemon must be self-sufficient when
// launched directly by systemd/supervisor with no prior CLI run.
// The search comes first: the external-triggers step needs what it records.
searchEarlierCopy();
ensureConfigDir();

try {
  config = require("./config").dropRemovedConfigKeys(JSON.parse(fs.readFileSync(configFile, "utf8")));
} catch (e) {
  if (e.code === "ENOENT") {
    // Guard: if CLAGENTIC_CONSOLE_HOME was erroneously set to the socket subdirectory
    // (e.g. ~/.clagentic/console instead of ~/.clagentic), a real daemon.json
    // will exist one level above CLAGENTIC_CONSOLE_HOME. Detect this and refuse to
    // bootstrap an empty config — that would silently discard all projects.
    var _misplaced = require("./home-guard").findMisplacedHome(require("./config").CLAGENTIC_HOME);
    if (_misplaced) {
      require("./home-guard").misplacedHomeLines(_misplaced, "daemon").forEach(function (l) { console.error(l); });
      process.exit(78); // EX_CONFIG — do not auto-restart
    }

    // No config file yet (fresh install, systemd-only start). Bootstrap minimal defaults.
    console.warn("[daemon] No config file found at " + configFile + " — bootstrapping defaults. Run clagentic-console to configure projects.");
    var _isDev = !!readConsoleEnv("CLAGENTIC_CONSOLE_DEV");
    config = { port: _isDev ? 2635 : 2633, projects: [], mode: "single", setupCompleted: false };
    // Persist so subsequent reads succeed.
    try {
      fs.writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
    } catch (writeErr) {
      console.error("[daemon] Failed to persist bootstrap config:", writeErr.message);
      process.exit(1);
    }
  } else {
    console.error("[daemon] Failed to read config:", e.message);
    process.exit(1);
  }
}
console.log("[daemon] v" + daemonVersion + " PID " + process.pid + " config " + configFile);
require("./config").closeDataFolderAtStart(config);

console.log("[daemon] Config: " + configFile);
console.log("[daemon] Users: " + usersModule.USERS_FILE);
var _projectsDirNotice = legacyNotice(resolveProjectsDir({ config: config, realHome: REAL_HOME }), configFile);
if (_projectsDirNotice) console.log(_projectsDirNotice);
if (process.env.SUDO_USER) console.log("[daemon] SUDO_USER: " + process.env.SUDO_USER);
console.log("[daemon] UID: " + (typeof process.getuid === "function" ? process.getuid() : "N/A"));

// Whether this process maps a file an install has since unlinked. Reported by
// get_build_status for diagnosis only: an identical reinstall also unlinks the
// native module this process keeps mapped, and the marker never clears, so it
// cannot say whether the installed build differs from the loaded one. That
// verdict comes from buildIdentity (sha plus content hash).
function checkStaleInodes() {
  if (process.platform !== 'linux') return false;
  try {
    var mapsContent = fs.readFileSync('/proc/self/maps', 'utf8');
    return mapsContent.split('\n').some(function(line) {
      return line.includes(' (deleted)');
    });
  } catch (_) {
    return false;
  }
}

// The SHA this process loaded lib/build-sha.json with at startup (captured by
// buildIdentity at the top of this file), never re-read, so a later install
// replacing the file on disk can never be confused with what THIS process is
// running. null for a checkout that has never run `npm pack` (prepack writes
// the file and it is gitignored): "no build-identity signal", not an error.
var loadedBuildSha = null;
loadedBuildSha = buildIdentity.loaded.sha;
// Browsers compare this id to know the client they run is the one this daemon
// serves; fixed here, from the SHA captured above, before any request is served.
require("./client-build-id").init(loadedBuildSha);
console.log("[daemon] Build: sha=" + (loadedBuildSha || "(none)") +
  " files=" + (buildIdentity.loaded.contentHash ? buildIdentity.loaded.contentHash.slice(0, 12) : "(unreadable)"));
if (installedRoot) {
  console.log("[daemon] Running from release directory " + path.resolve(__dirname, "..") + " (installed package: " + installedRoot + ")");
  // The starting CLI recorded itself as owner; a daemon it spawned is a different
  // process, so it records its own pid, which a later start's prune must respect.
  try {
    require("./release-dir").recordOwner(path.resolve(__dirname, ".."));
  } catch (ownerErr) {
    console.error("[daemon] Could not record this process as the owner of its release directory: " + ownerErr.message);
  }
}


// --- Single-user to multi-user migration (lr-ec2d) ---
function migrateSingleUserToMultiUser(cfg, data) {
  if (data.multiUser) return; // already migrated, no-op

  var fsMig = require("fs");
  var pathMig = require("path");
  var cryptoMig = require("crypto");
  var usersFilePath = usersModule.USERS_FILE;

  var hasPin = !!(cfg && cfg.pinHash);
  var hasAdmin = data.users && data.users.some(function (u) { return u.role === "admin"; });

  data.multiUser = true;

  // Generate setup code using the users module's exported function
  var setupCode = cryptoMig.randomBytes(4).toString("hex").toUpperCase();
  data.setupCode = setupCode;

  // Case A: PIN set, no users — create admin stub (PIN cannot be transferred, incompatible hash formats)
  if (hasPin && (!data.users || data.users.length === 0)) {
    var adminId = cryptoMig.randomUUID();
    data.users = [{
      id: adminId,
      username: "admin",
      email: null,
      displayName: "Admin",
      pinHash: null,          // PIN cannot be transferred — incompatible hash formats (lr-ec2d spec §7 risk 1)
      role: "admin",
      createdAt: Date.now(),
      mustChangePin: false,
      linuxUser: null,
      profile: {
        name: "Admin",
        lang: "en-US",
        avatarColor: require("./default-avatar-color").DEFAULT_AVATAR_COLOR,
        avatarStyle: "thumbs",
        avatarSeed: cryptoMig.randomBytes(4).toString("hex"),
      },
    }];
  }
  // Case B: users present but no admin — set setupCode, keep existing users (done above)
  // Case C: no PIN, no users — set setupCode, users stay empty (done above)

  // Atomic synchronous write
  var tmpFile = usersFilePath + ".tmp." + process.pid;
  fsMig.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  fsMig.renameSync(tmpFile, usersFilePath);

  // Prominent banner
  var port = (cfg && cfg.port) || 3000;
  var url = "http://localhost:" + port + "/auth/setup?setupCode=" + setupCode;
  console.log("");
  console.log("┌─────────────────────────────────────────────────────────────┐");
  console.log("│  Clagentic: Console — one-time upgrade step required        │");
  console.log("│                                                             │");
  console.log("│  Your install has been migrated to multi-user mode.        │");
  console.log("│  Open this URL to set your admin PIN:                      │");
  console.log("│                                                             │");
  console.log("│  " + url.padEnd(61) + "│");
  console.log("│                                                             │");
  console.log("│  Setup code also stored in ~/.clagentic/console/users.json │");
  console.log("│  Your previous PIN cannot be transferred (format change).  │");
  console.log("│  Set a new PIN via the setup URL above.                    │");
  console.log("└─────────────────────────────────────────────────────────────┘");
  console.log("");
}

// Who has access to `project` at the moment it is asked, and `also`.
function accessNames(project, also) {
  return function () { return namesWithAccess(project, usersModule).concat(also || []); };
}
var fileAccessReport = createFileAccessReport({
  users: usersModule,
  access: function (slug) { return getProjectAccessRecord(config, slug); },
});

var _usersDataForMigration = usersModule.loadUsers();
migrateSingleUserToMultiUser(config, _usersDataForMigration);

// --- OS users mode: check required system dependencies ---
if (config.osUsers) {
  var checkExec = require("child_process").execFileSync;
  var missing = [];
  try { checkExec("which", ["setfacl"], { stdio: "ignore" }); } catch (e) { missing.push("acl (setfacl)"); }
  try { checkExec("which", ["git"], { stdio: "ignore" }); } catch (e) { missing.push("git"); }
  try { checkExec("which", ["useradd"], { stdio: "ignore" }); } catch (e) { missing.push("useradd"); }
  if (missing.length > 0) {
    console.error("[daemon] OS users mode requires missing system packages: " + missing.join(", "));
    console.error("[daemon] Install with:  sudo apt install " + missing.map(function (m) { return m.split(" ")[0]; }).join(" "));
    process.exit(78); // EX_CONFIG
  }
}

// --- TLS ---
// One-time migration: certs dir moved from ~/.clagentic/certs/ → CONFIG_DIR/certs/ (lr-6204).
// Copy-not-rename: the old location stays so a rollback is safe.
// We run this before reading certs so a fresh start after upgrade picks them up immediately.
(function migrateCertsDir() {
  var oldCerts = path.join(CLAGENTIC_HOME, "certs");
  var newCerts = path.join(CONFIG_DIR, "certs");
  try {
    if (fs.existsSync(oldCerts) && !fs.existsSync(newCerts)) {
      fs.cpSync(oldCerts, newCerts, { recursive: true, preserveTimestamps: true });
      fs.chmodSync(newCerts, 0o700);
      console.log("[daemon] Migrated certs/ → " + newCerts + " — root copy can be removed when verified");
    }
  } catch (e) {
    console.error("[daemon] Certs migration failed (non-fatal):", e.message);
  }
}());
// After the certs step, so that the message does not count what that step brought over.
var homeNotice = consoleHomeNotice();
if (homeNotice) console.error(homeNotice);
var tlsOptions = null;
if (config.tls) {
  // User cert (CONFIG_DIR/certs/key.pem + cert.pem, generated by mkcert or supplied manually).
  // Old location was ~/.clagentic/certs/ — migrated above on first run.
  var certDir = path.join(CONFIG_DIR, "certs");
  var keyPath = path.join(certDir, "key.pem");
  var certPath = path.join(certDir, "cert.pem");

  try {
    tlsOptions = {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
  } catch (e) {
    console.error("[daemon] TLS cert not found, falling back to HTTP");
  }
}

// A reverse proxy in front presents a certificate of its own, so none is offered then.
var caOffer = tlsOptions && !config.trustedProxy
  ? require("./ca-certificate").load(tlsOptions.cert, config.caPath, console.log)
  : null;

// --- Resolve LAN IP for share URL ---
var os2 = require("os");
var lanIp = (function () {
  var ifaces = os2.networkInterfaces();
  for (var addrs of Object.values(ifaces)) {
    for (var i = 0; i < addrs.length; i++) {
      if (addrs[i].family === "IPv4" && !addrs[i].internal && addrs[i].address.startsWith("100.")) return addrs[i].address;
    }
  }
  for (var addrs of Object.values(ifaces)) {
    for (var i = 0; i < addrs.length; i++) {
      if (addrs[i].family === "IPv4" && !addrs[i].internal) return addrs[i].address;
    }
  }
  return null;
})();

// getFilteredRemovedProjects extracted to daemon-projects.js

// --- Environment variables saved in Settings (shared and per project) ---
// A saved change reaches the runtimes started after it; a runtime already
// running keeps the environment it started with.
var envSettings = createEnvSettings({
  getConfig: function () { return config; },
  saveConfig: saveConfig,
});

// --- Create multi-project server ---
var listenHost = config.host || "0.0.0.0";

// What a worktree call for a person is given: in os-users mode their resolved
// account, and no account without a person, so that nothing starts. Throws the
// named refusal for a person whose account cannot be used.
function gitOptionsFor(userId) {
  if (!config.osUsers) return { osUsers: false };
  var user = userId ? usersModule.findUserById(userId) : null;
  return { osUsers: true, account: user ? resolveUserAccount(user).info : undefined };
}

// What the daemon enrols in Clagentic: Lite by itself. Each project's access is
// asked when its turn comes, not now.
function autoEnrollInLite(entries) {
  liteRun.autoEnroll({ osUsers: !!config.osUsers, findUserById: usersModule.findUserById }, entries.map(function (entry) {
    return { dir: entry.path, access: function () { return getProjectAccessRecord(config, entry.slug); } };
  }));
}

// The folder settings are looked up by a folder's name, so any name is its own
// entry.
function folderMetaMap() {
  var folderMeta = Object.create(null);
  config.folderMeta = Object.assign(folderMeta, config.folderMeta);
}

var serverHooks = {
  tlsOptions: tlsOptions,
  caCert: caOffer && caOffer.pem,
  // lr-20e71c: operator-declared trust boundary for reading X-Forwarded-Proto
  // from a reverse proxy (e.g. Caddy). Never read the header unconditionally —
  // see lib/effective-protocol.js.
  trustedProxy: !!config.trustedProxy,
  // Origins besides the daemon's own host that may open a WebSocket
  // (daemon.json allowedOrigins, e.g. ["https://console.example.com"]).
  allowedOrigins: Array.isArray(config.allowedOrigins) ? config.allowedOrigins : [],
  port: config.port,
  debug: config.debug || false,
  osUsers: config.osUsers || false,
  lanHost: lanIp ? lanIp + ":" + config.port : null,
  // lr-2ea2a7: optional daemon.json override for the in-heap session-history
  // tail cap (default 1000 entries, see lib/sessions.js HISTORY_INMEM_MAX_DEFAULT).
  historyInMemMax: typeof config.historyInMemMax === "number" ? config.historyInMemMax : undefined,
  getRemovedProjects: function (userId) { return getFilteredRemovedProjects(config, userId); },
  getFolderMeta: function () { return config.folderMeta || {}; },
  // Who but the owner keeps the files of a project that is removed; no worktree, no home directory.
  onGetProjectKeptAccess: function (slug) {
    var project = config.projects.find(function (p) { return p.slug === slug; });
    if (!config.osUsers || !project || isHomeDirectory(project.path)) return;
    var owner = usersModule.findUserById(project.ownerId);
    var names = namesWithAccess(project, usersModule).filter(function (name) { return !owner || name !== owner.linuxUser; });
    if (names.length) return { people: names.slice(0, 5).map(fileAccessReport.label), count: names.length, public: project.visibility === "public" };
  },
  onAddProject: function (absPath, wsUser) {
    // Check if already registered
    for (var j = 0; j < config.projects.length; j++) {
      if (config.projects[j].path === absPath) {
        return { ok: true, slug: config.projects[j].slug, existing: true };
      }
    }
    var refused = storeName.refusal(absPath, config, relay, wsUser);
    if (refused) return { ok: false, error: refused };
    var slugs = config.projects.map(function (p) { return p.slug; });
    var slug = generateSlug(absPath, slugs);
    relay.addProject(absPath, slug, null, null, wsUser ? wsUser.id : null);
    var projectEntry = { path: absPath, slug: slug, addedAt: Date.now(), visibility: "private" };
    // The user who adds a project always becomes the owner
    if (wsUser && wsUser.id) {
      projectEntry.ownerId = wsUser.id;
    }
    config.projects.push(projectEntry);
    // Remove from removedProjects if present
    if (config.removedProjects) {
      config.removedProjects = config.removedProjects.filter(function (rp) { return rp.path !== absPath; });
    }
    saveConfig(config);
    try { syncClayrc(config.projects); } catch (e) {}
    console.log("[daemon] Added project (web):", slug, "→", absPath);
    // OS users mode: grant ACL to project owner
    var granted = null;
    if (config.osUsers) {
      var newProj = config.projects[config.projects.length - 1];
      if (newProj.ownerId) {
        var ownerUser = usersModule.findUserById(newProj.ownerId);
        if (ownerUser && ownerUser.linuxUser) {
          granted = grantProjectAccess(absPath, accessNames(newProj));
        }
      }
    }
    // Discover and register worktrees for the new project
    scanAndRegisterWorktrees(relay, absPath, slug, null, wsUser && wsUser.id && wsUser.role !== "admin" ? wsUser.id : null, config);
    if (config.liteAutoEnroll) autoEnrollInLite([{ path: absPath, slug: slug }]);
    // Broadcast updated project list to all clients
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return Object.assign(fileAccessReport.answer(slug, granted), { slug: slug });
  },
  onCreateProject: function (projectName, wsUser) {
    console.log("[daemon] onCreateProject wsUser:", JSON.stringify(wsUser ? { id: wsUser.id, role: wsUser.role, username: wsUser.username, linuxUser: wsUser.linuxUser } : null));
    var baseDir = resolveProjectsDir({ config: config, realHome: REAL_HOME }).dir;
    try { fs.mkdirSync(baseDir, { recursive: true }); } catch (e) {}
    // Generate slug and deduplicate
    var slugs = config.projects.map(function (p) { return p.slug; });
    var slug = generateSlug(path.join(baseDir, projectName), slugs);
    var targetDir = path.join(baseDir, slug);
    var refused = storeName.refusal(targetDir, config, relay, wsUser) ||
      projectBootstrap.makeProjectDir({ targetDir: targetDir, osUsers: config.osUsers, wsUser: wsUser });
    if (refused) return { ok: false, error: refused };
    try {
      // Run git init
      // The creator becomes the project owner, so in os-users mode git runs as
      // their account; one with no mapping, or whose account is gone, is refused
      // here and nothing is created as the daemon account in their place.
      projectBootstrap.initRepo({ osUsers: config.osUsers, wsUser: wsUser, targetDir: targetDir });
    } catch (e) {
      return { ok: false, error: projectBootstrap.abandonProject(targetDir, "Failed to create project: " + e.message) };
    }
    // Register project - creator always becomes owner, default private
    var projectEntry = { path: targetDir, slug: slug, addedAt: Date.now(), visibility: "private" };
    if (wsUser && wsUser.id) {
      projectEntry.ownerId = wsUser.id;
    }
    relay.addProject(targetDir, slug, null, null, wsUser ? wsUser.id : null);
    config.projects.push(projectEntry);
    saveConfig(config);
    try { syncClayrc(config.projects); } catch (e) {}
    console.log("[daemon] Created project:", slug, "→", targetDir, "entry:", JSON.stringify({ ownerId: projectEntry.ownerId, visibility: projectEntry.visibility }));
    // OS users mode: grant ACL
    var granted = null;
    if (config.osUsers && wsUser && wsUser.linuxUser) {
      console.log("[daemon] Granting ACL:", targetDir, "→", wsUser.linuxUser);
      granted = grantProjectAccess(targetDir, accessNames(projectEntry, [wsUser.linuxUser]));
    } else if (config.osUsers) {
      console.log("[daemon] Skipping ACL grant: osUsers=true but linuxUser=", wsUser && wsUser.linuxUser);
    }
    if (config.liteAutoEnroll) autoEnrollInLite([projectEntry]);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return Object.assign(fileAccessReport.answer(slug, granted), { slug: slug });
  },
  onCloneProject: function (cloneUrl, wsUser, callback) {
    var os = require("os");
    var spawn = require("child_process").spawn;
    var execFileSync = require("child_process").execFileSync;
    var baseDir = resolveProjectsDir({ config: config, realHome: REAL_HOME }).dir;
    try { fs.mkdirSync(baseDir, { recursive: true }); } catch (e) {}
    // Derive slug from repo URL
    var repoName = cloneUrl.replace(/\.git$/, "").split("/").pop() || "project";
    var slugs = config.projects.map(function (p) { return p.slug; });
    var slug = generateSlug(path.join(baseDir, repoName), slugs);
    var targetDir = path.join(baseDir, slug);
    // Clone as user to use their git credentials. A creator with no mapping, or
    // whose account is gone, is refused: the clone never runs as the daemon.
    var cloneAccount = null;
    try {
      cloneAccount = projectBootstrap.resolveCreator(config.osUsers, wsUser);
    } catch (e) {
      callback({ ok: false, error: e.message });
      return;
    }
    // Reserves targetDir: a name that is already there, or that a concurrent
    // clone_project of the same repo URL took first, is refused (lr-1bdb item C).
    // Only the invocation that made the folder gets past this point, so only it
    // removes the folder later on failure. The address is validated before the
    // folder is made (lr-28b5: option injection, non-allow-listed schemes).
    var refused = storeName.refusal(targetDir, config, relay, wsUser) ||
      projectBootstrap.makeProjectDir({ targetDir: targetDir, cloneUrl: cloneUrl, mode: cloneAccount ? 0o700 : undefined });
    if (refused) {
      callback({ ok: false, error: refused });
      return;
    }
    if (cloneAccount) {
      try {
        fs.chownSync(targetDir, cloneAccount.info.uid, cloneAccount.info.gid);
      } catch (e) {
        callback({ ok: false, error: projectBootstrap.abandonProject(targetDir, "Failed to prepare project directory: " + e.message) });
        return;
      }
    }
    // buildCloneArgs adds the "--" argv terminator and GIT_ALLOW_PROTOCOL env restriction
    // as defence-in-depth even if a validation regression lets a bad URL through.
    var cloneArgSpec = buildCloneArgs(cloneUrl, targetDir);
    var cloneSpec;
    try {
      cloneSpec = projectBootstrap.cloneSpawnSpec(cloneAccount, cloneArgSpec, baseDir);
    } catch (e) {
      callback({ ok: false, error: projectBootstrap.abandonProject(targetDir, e.message) });
      return;
    }
    var proc = spawn(cloneSpec.command, cloneSpec.args, cloneSpec.options);
    var stderrBuf = "";
    proc.stderr.on("data", function (chunk) { stderrBuf += chunk.toString(); });
    // 5 minute timeout
    var cloneTimeout = setTimeout(function () {
      proc.kill("SIGTERM");
    }, 5 * 60 * 1000);
    proc.on("close", function (code) {
      clearTimeout(cloneTimeout);
      // Added while the clone ran: not registered twice, and the folder stays.
      if (storeName.isProject(targetDir, config, relay)) return callback({ ok: false, error: storeName.TAKEN });
      if (code !== 0) {
        var errMsg = stderrBuf.trim().split("\n").pop() || "Clone failed (exit code " + code + ")";
        callback({ ok: false, error: projectBootstrap.abandonProject(targetDir, errMsg) });
        return;
      }
      // Another project may have come in while the clone ran.
      var taken;
      try { taken = storeName.refusal(targetDir, config, relay, wsUser); } catch (e) { taken = "Clone failed: " + e.message; }
      if (taken) {
        callback({ ok: false, error: projectBootstrap.abandonProject(targetDir, taken) });
        return;
      }
      // chown and restrict permissions if osUsers
      if (cloneAccount) {
        try {
          fs.chmodSync(targetDir, 0o700);
          execFileSync("chown", ["-R", cloneAccount.info.uid + ":" + cloneAccount.info.gid, targetDir]);
        } catch (e) {}
      }
      // Register project - creator always becomes owner
      // Creator always becomes owner, default private
      var projectEntry = { path: targetDir, slug: slug, addedAt: Date.now(), visibility: "private" };
      if (wsUser && wsUser.id) {
        projectEntry.ownerId = wsUser.id;
      }
      // The short name chosen before the clone may be taken by now.
      slug = projectEntry.slug = generateSlug(targetDir, config.projects.map(function (p) { return p.slug; }));
      if (!relay.addProject(targetDir, slug)) return callback({ ok: false, error: storeName.TAKEN });
      config.projects.push(projectEntry);
      saveConfig(config);
      try { syncClayrc(config.projects); } catch (e) {}
      console.log("[daemon] Cloned project:", slug, "→", targetDir);
      var granted = null;
      if (cloneAccount) {
        granted = grantProjectAccess(targetDir, accessNames(projectEntry, [cloneAccount.linuxUser]));
      }
      relay.broadcastAll({
        type: "projects_updated",
        projects: relay.getProjects(),
        projectCount: config.projects.length,
      });
      callback(Object.assign(fileAccessReport.answer(slug, granted), { slug: slug }));
    });
    proc.on("error", function (err) {
      clearTimeout(cloneTimeout);
      if (storeName.isProject(targetDir, config, relay)) return callback({ ok: false, error: storeName.TAKEN });
      callback({ ok: false, error: projectBootstrap.abandonProject(targetDir, "Failed to start git clone: " + err.message) });
    });
  },
  onRemoveProject: function (slug, userId) {
    // Check if this is a worktree project (ephemeral)
    if (isWorktreeSlug(slug)) {
      var wtParent = slug.split("--")[0];
      var wtDirName = slug.split("--").slice(1).join("--");
      // Find parent project path
      var parentProject = null;
      for (var pi = 0; pi < config.projects.length; pi++) {
        if (config.projects[pi].slug === wtParent) { parentProject = config.projects[pi]; break; }
      }
      if (!parentProject) {
        // Parent project is gone from config (removed/renamed) — we cannot
        // resolve the worktree's on-disk path, so `git worktree remove` never
        // runs and the checkout stays on disk. Surface this as a failure
        // instead of silently reporting success (lr-fc2818): previously this
        // branch fell through to relay.removeProject/unregisterWorktreeSlug
        // and returned {ok:true}, unregistering the slug while leaving the
        // worktree directory and branch behind with no way to retry from the UI.
        console.log("[daemon] Cannot remove worktree, parent project not found:", slug);
        return { ok: false, error: "Parent project not found; worktree left on disk. Remove it manually with 'git worktree remove'." };
      }
      var rmResult;
      try {
        rmResult = removeWorktree(parentProject.path, wtDirName, gitOptionsFor(userId));
      } catch (e) {
        rmResult = { ok: false, error: e.message };
      }
      if (!rmResult.ok) {
        console.log("[daemon] Failed to remove worktree:", slug, rmResult.error);
        return { ok: false, error: rmResult.error };
      }
      relay.removeProject(slug);
      unregisterWorktreeSlug(wtParent, slug);
      console.log("[daemon] Removed worktree (web):", slug);
      relay.broadcastAll({
        type: "projects_updated",
        projects: relay.getProjects(),
        projectCount: config.projects.length,
      });
      return { ok: true };
    }
    var found = null;
    for (var j = 0; j < config.projects.length; j++) {
      if (config.projects[j].slug === slug) { found = config.projects[j]; break; }
    }
    if (!found) return { ok: false, error: "Project not found" };
    // Cascade remove worktrees belonging to this parent
    cleanupWorktreesForParent(relay, slug);
    // Save to removedProjects for re-add functionality
    if (!config.removedProjects) config.removedProjects = [];
    config.removedProjects.push({
      path: found.path,
      title: found.title || null,
      icon: found.icon || null,
      userId: userId || null,
      removedAt: Date.now(),
    });
    // Cap at 20 entries (oldest first)
    if (config.removedProjects.length > 20) {
      config.removedProjects = config.removedProjects.slice(config.removedProjects.length - 20);
    }
    relay.removeProject(slug);
    config.projects = config.projects.filter(function (p) { return p.slug !== slug; });
    saveConfig(config);
    // Remove from .clayrc so it doesn't appear in restore prompt
    if (found.path) { try { removeFromClayrc(found.path); } catch (e) {} }
    try { syncClayrc(config.projects); } catch (e) {}
    console.log("[daemon] Removed project (web):", slug);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onReorderProjects: function (slugs) {
    // Build a slug->project map from current projects
    var projectMap = Object.create(null);
    for (var j = 0; j < config.projects.length; j++) {
      projectMap[config.projects[j].slug] = config.projects[j];
    }
    // Reorder based on the slugs array
    var reordered = [];
    for (var k = 0; k < slugs.length; k++) {
      if (projectMap[slugs[k]]) {
        reordered.push(projectMap[slugs[k]]);
        delete projectMap[slugs[k]];
      }
    }
    // Append any remaining projects not in slugs (safety)
    var remaining = Object.keys(projectMap);
    for (var m = 0; m < remaining.length; m++) {
      reordered.push(projectMap[remaining[m]]);
    }
    config.projects = reordered;
    saveConfig(config);
    try { syncClayrc(config.projects); } catch (e) {}
    // Also reorder the in-memory Map so getProjects() returns the new order
    relay.reorderProjects(slugs);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onSetProjectTitle: function (slug, newTitle) {
    relay.setProjectTitle(slug, newTitle);
    for (var ti = 0; ti < config.projects.length; ti++) {
      if (config.projects[ti].slug === slug) {
        if (newTitle) {
          config.projects[ti].title = newTitle;
        } else {
          delete config.projects[ti].title;
        }
        break;
      }
    }
    saveConfig(config);
    try { syncClayrc(config.projects); } catch (e) {}
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onSetProjectIcon: function (slug, newIcon) {
    relay.setProjectIcon(slug, newIcon);
    for (var ii = 0; ii < config.projects.length; ii++) {
      if (config.projects[ii].slug === slug) {
        if (newIcon) {
          config.projects[ii].icon = newIcon;
        } else {
          delete config.projects[ii].icon;
        }
        break;
      }
    }
    saveConfig(config);
    try { syncClayrc(config.projects); } catch (e) {}
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onSetProjectPreferredAgent: function (slug, agent) {
    relay.setProjectPreferredAgent(slug, agent);
    for (var pai = 0; pai < config.projects.length; pai++) {
      if (config.projects[pai].slug === slug) {
        if (agent) {
          config.projects[pai].preferredAgent = agent;
        } else {
          delete config.projects[pai].preferredAgent;
        }
        break;
      }
    }
    saveConfig(config);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onSetProjectFolder: function (slug, folderName) {
    relay.setProjectFolder(slug, folderName);
    for (var fpi = 0; fpi < config.projects.length; fpi++) {
      if (config.projects[fpi].slug === slug) {
        if (folderName) {
          config.projects[fpi].folderName = folderName;
        } else {
          delete config.projects[fpi].folderName;
        }
        break;
      }
    }
    saveConfig(config);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onRenameProjectFolder: function (oldName, newName) {
    relay.setProjectFolderName(oldName, newName);
    folderMetaMap();
    // Move icon from oldName to newName
    if (config.folderMeta[oldName]) {
      config.folderMeta[newName] = config.folderMeta[oldName];
      delete config.folderMeta[oldName];
    }
    for (var rfi = 0; rfi < config.projects.length; rfi++) {
      if (config.projects[rfi].folderName === oldName) {
        config.projects[rfi].folderName = newName;
      }
    }
    saveConfig(config);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  onSetFolderIcon: function (folderName, icon) {
    folderMetaMap();
    if (!config.folderMeta[folderName]) config.folderMeta[folderName] = {};
    if (icon) {
      config.folderMeta[folderName].icon = icon;
    } else {
      delete config.folderMeta[folderName].icon;
    }
    saveConfig(config);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true };
  },
  // Rename a custom-icon upload: oldSlug -> newSlug. Rewrites every
  // config.projects[].icon and config.folderMeta[].icon reference that
  // pointed at the old ":oldSlug:" sentinel, renames the file on disk, and
  // broadcasts the updated project/folder list — all as one atomic op
  // (lr-d1d9, LOCKED DECISION: rewrite references, not block-on-in-use).
  // Doing this as a WS op (rather than a bare HTTP route) is what makes the
  // file-rename + reference-rewrite + broadcast atomic: the daemon holds both
  // the on-disk custom-emoji file and the in-memory config.projects/folderMeta
  // that reference it, so there's no window where they can observably diverge.
  onRenameCustomIcon: function (oldSlug, newSlug) {
    if (typeof oldSlug !== "string" || typeof newSlug !== "string") {
      return { ok: false, error: "Missing oldSlug or newSlug" };
    }
    if (!CUSTOM_ICON_SLUG_RE.test(oldSlug) || !CUSTOM_ICON_SLUG_RE.test(newSlug)) {
      return { ok: false, error: "Invalid slug" };
    }
    if (oldSlug === newSlug) {
      return { ok: false, error: "New slug must differ from the current slug" };
    }

    var customEmojiDir = path.join(CONFIG_DIR, "custom-emoji");
    var oldFile = null;
    var oldExt = null;
    var newSlugExists = false;
    try {
      // Scan the FULL directory (no early break) — the newSlug collision
      // check must run even when oldSlug's file happens to sort before
      // newSlug's file in readdirSync order (e.g. alphabetically).
      var existingFiles = fs.readdirSync(customEmojiDir);
      for (var efi = 0; efi < existingFiles.length; efi++) {
        var ef = existingFiles[efi];
        var efExt = path.extname(ef).slice(1);
        if (!CUSTOM_EMOJI_CT[efExt]) continue;
        var efBasename = path.basename(ef, "." + efExt);
        if (efBasename === oldSlug) { oldFile = ef; oldExt = efExt; }
        // A 409 on newSlug must catch a collision regardless of extension.
        if (efBasename === newSlug) { newSlugExists = true; }
      }
    } catch (e) {
      return { ok: false, error: "Custom icon storage unavailable" };
    }
    if (newSlugExists) {
      return { ok: false, error: "A custom icon named \"" + newSlug + "\" already exists" };
    }
    if (!oldFile) {
      return { ok: false, error: "Custom icon \"" + oldSlug + "\" not found" };
    }

    // Defense-in-depth: resolve both paths and confirm they stay within
    // customEmojiDir, mirroring the safePath/resolve-prefix guard used by the
    // existing POST/GET/DELETE routes in server-settings.js.
    var oldPath = path.join(customEmojiDir, oldFile);
    var newFile = newSlug + "." + oldExt;
    var newPath = path.join(customEmojiDir, newFile);
    var resolvedOld = path.resolve(customEmojiDir, oldFile);
    var resolvedNew = path.resolve(customEmojiDir, newFile);
    if (!resolvedOld.startsWith(customEmojiDir + path.sep) || !resolvedNew.startsWith(customEmojiDir + path.sep)) {
      return { ok: false, error: "Invalid path" };
    }

    try {
      fs.renameSync(oldPath, newPath);
    } catch (e) {
      return { ok: false, error: "Rename failed: " + e.message };
    }

    // Rewrite every reference to the old sentinel across projects + folders.
    var oldSentinel = ":" + oldSlug + ":";
    var newSentinel = ":" + newSlug + ":";
    for (var pi = 0; pi < config.projects.length; pi++) {
      if (config.projects[pi].icon === oldSentinel) {
        config.projects[pi].icon = newSentinel;
      }
    }
    if (config.folderMeta) {
      var folderNames = Object.keys(config.folderMeta);
      for (var fni = 0; fni < folderNames.length; fni++) {
        var fMeta = config.folderMeta[folderNames[fni]];
        if (fMeta && fMeta.icon === oldSentinel) {
          fMeta.icon = newSentinel;
        }
      }
    }
    saveConfig(config);
    try { syncClayrc(config.projects); } catch (e) {}
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true, slug: newSlug, url: "/api/custom-emoji/" + newSlug };
  },
  onProjectOwnerChanged: function (slug, ownerId) {
    console.log("[daemon] onProjectOwnerChanged:", slug, "→", ownerId);
    var oldOwnerId = null;
    var projectIdx = -1;
    for (var oi = 0; oi < config.projects.length; oi++) {
      if (config.projects[oi].slug === slug) {
        oldOwnerId = config.projects[oi].ownerId || null;
        projectIdx = oi;
        if (ownerId) {
          config.projects[oi].ownerId = ownerId;
        } else {
          delete config.projects[oi].ownerId;
        }
        removeEnvrcOnOwnerChange(config.projects[oi], oldOwnerId, ownerId);
        break;
      }
    }
    saveConfig(config);
    var granted = null;
    var removals = [];
    // OS users mode: revoke old owner ACL, grant new owner ACL
    if (config.osUsers && projectIdx >= 0) {
      var projectPath = config.projects[projectIdx].path;
      var allowed = config.projects[projectIdx].allowedUsers || [];
      var visibility = getProjectAccessRecord(config, slug).visibility;
      // Revoke old owner (if not in allowedUsers and project is not public)
      if (oldOwnerId && oldOwnerId !== ownerId) {
        var oldOwner = usersModule.findUserById(oldOwnerId);
        if (oldOwner && oldOwner.linuxUser && allowed.indexOf(oldOwnerId) === -1 && visibility !== "public") {
          removals.push({ user: oldOwner, result: revokeProjectAccess(projectPath, oldOwner.linuxUser) });
        }
      }
      // Grant new owner
      if (ownerId) {
        var newOwner = usersModule.findUserById(ownerId);
        console.log("[daemon] Owner grant ACL:", ownerId, "linuxUser:", newOwner && newOwner.linuxUser, "path:", projectPath);
        if (newOwner && newOwner.linuxUser) {
          granted = grantProjectAccess(projectPath, accessNames(config.projects[projectIdx], [newOwner.linuxUser]));
        }
      }
    }
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return fileAccessReport.answer(slug, granted, removals);
  },
  onGetProjectEnv: envSettings.onGetProjectEnv,
  onSetProjectEnv: envSettings.onSetProjectEnv,
  onGetSharedEnv: envSettings.onGetSharedEnv,
  onSetSharedEnv: envSettings.onSetSharedEnv,
  onGetServerDefaultEffort: function () {
    return { effort: config.defaultEffort || null };
  },
  onSetServerDefaultEffort: function (effort) {
    if (effort) {
      config.defaultEffort = effort;
    } else {
      delete config.defaultEffort;
    }
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectDefaultEffort: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        return { effort: config.projects[i].defaultEffort || null };
      }
    }
    return { effort: null };
  },
  onSetProjectDefaultEffort: function (slug, effort) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (effort) {
          config.projects[i].defaultEffort = effort;
        } else {
          delete config.projects[i].defaultEffort;
        }
        saveConfig(config);
        return { ok: true };
      }
    }
    return { ok: false, error: "Project not found" };
  },
  onGetServerDefaultModel: function () {
    return { model: config.defaultModel || null };
  },
  onSetServerDefaultModel: function (model) {
    if (model) {
      config.defaultModel = model;
    } else {
      delete config.defaultModel;
    }
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectDefaultModel: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        return { model: config.projects[i].defaultModel || null };
      }
    }
    return { model: null };
  },
  onSetProjectDefaultModel: function (slug, model) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (model) {
          config.projects[i].defaultModel = model;
        } else {
          delete config.projects[i].defaultModel;
        }
        saveConfig(config);
        return { ok: true };
      }
    }
    return { ok: false, error: "Project not found" };
  },
  onGetProjectMcpServers: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        return config.projects[i].enabledMcpServers || [];
      }
    }
    return [];
  },
  onSetProjectMcpServers: function (slug, servers) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (servers && servers.length > 0) {
          config.projects[i].enabledMcpServers = servers;
        } else {
          delete config.projects[i].enabledMcpServers;
        }
        saveConfig(config);
        return;
      }
    }
  },
  onGetServerDefaultMode: function () {
    return { mode: config.defaultMode || null };
  },
  onSetServerDefaultMode: function (mode) {
    if (mode) {
      config.defaultMode = mode;
    } else {
      delete config.defaultMode;
    }
    saveConfig(config);
    return { ok: true };
  },
  // The choices for agents' optional features (lib/agent-features.js), one map
  // for the server and one on each project.
  onGetServerAgentFeatures: function () {
    return config.agentFeatures || {};
  },
  onSetServerAgentFeature: function (agent, feature, value) {
    if (!agentFeatures.writeChoice(config, agent, feature, value)) return { ok: false, error: "Unknown agent feature" };
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectAgentFeatures: function (slug) {
    var project = agentFeatureProject(slug);
    return (project && project.agentFeatures) || {};
  },
  onSetProjectAgentFeature: function (slug, agent, feature, value) {
    var project = agentFeatureProject(slug);
    if (!project) return { ok: false, error: "Project not found" };
    if (!agentFeatures.writeChoice(project, agent, feature, value)) return { ok: false, error: "Unknown agent feature" };
    saveConfig(config);
    return { ok: true };
  },
  onGetPermissionSettings: function () {
    return readPermissionSettings(config);
  },
  onSetPermissionSettings: function (values) {
    // Stored as given; a value equal to its default is removed so daemon.json
    // keeps showing only what an administrator changed.
    if (values.autoApproveReadOnly !== undefined) {
      if (values.autoApproveReadOnly === false) config.autoApproveReadOnly = false;
      else delete config.autoApproveReadOnly;
    }
    if (values.openedSessionMode !== undefined) {
      if (values.openedSessionMode === DEFAULT_OPENED_SESSION_MODE) delete config.openedSessionMode;
      else config.openedSessionMode = values.openedSessionMode;
    }
    if (values.triggerTurnOrigin !== undefined) {
      if (values.triggerTurnOrigin === DEFAULT_TRIGGER_TURN_ORIGIN) delete config.triggerTurnOrigin;
      else config.triggerTurnOrigin = values.triggerTurnOrigin;
    }
    saveConfig(config);
    return { ok: true, settings: readPermissionSettings(config) };
  },
  onGetUserShellSettings: function () {
    return userShellSettings.readUserShellSettings(config);
  },
  onSetUserShellSettings: function (values) {
    userShellSettings.applySettingChanges(config, values);
    saveConfig(config);
    return { ok: true, settings: userShellSettings.readUserShellSettings(config) };
  },
  onGetPromptExpirySettings: function () {
    return promptExpirySettings.settingsMessage(config);
  },
  onSetPromptExpirySettings: function (minutes) {
    promptExpirySettings.applySettingChange(config, minutes);
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectDefaultMode: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        return { mode: config.projects[i].defaultMode || null };
      }
    }
    return { mode: null };
  },
  onSetProjectDefaultMode: function (slug, mode) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (mode) {
          config.projects[i].defaultMode = mode;
        } else {
          delete config.projects[i].defaultMode;
        }
        saveConfig(config);
        return { ok: true };
      }
    }
    return { ok: false, error: "Project not found" };
  },
  onGetServerDefaultBetas: function () {
    return { betas: config.defaultBetas || [] };
  },
  onSetServerDefaultBetas: function (betas) {
    if (betas && betas.length > 0) {
      config.defaultBetas = betas;
    } else {
      delete config.defaultBetas;
    }
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectDefaultBetas: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        return { betas: config.projects[i].defaultBetas || [] };
      }
    }
    return { betas: [] };
  },
  onSetProjectDefaultBetas: function (slug, betas) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (betas && betas.length > 0) {
          config.projects[i].defaultBetas = betas;
        } else {
          delete config.projects[i].defaultBetas;
        }
        saveConfig(config);
        return { ok: true };
      }
    }
    return { ok: false, error: "Project not found" };
  },
  // The Thinking default is a mode and, for "budget", a token budget. Stored as
  // defaultThinking / defaultThinkingBudget beside defaultEffort and
  // defaultBetas, at the server level and per project.
  onGetServerDefaultThinking: function () {
    return { thinking: config.defaultThinking || null, thinkingBudget: config.defaultThinkingBudget || null };
  },
  onSetServerDefaultThinking: function (thinking, thinkingBudget) {
    if (thinking) {
      config.defaultThinking = thinking;
    } else {
      delete config.defaultThinking;
    }
    if (thinking && thinkingBudget) {
      config.defaultThinkingBudget = thinkingBudget;
    } else {
      delete config.defaultThinkingBudget;
    }
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectDefaultThinking: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        return { thinking: config.projects[i].defaultThinking || null, thinkingBudget: config.projects[i].defaultThinkingBudget || null };
      }
    }
    return { thinking: null, thinkingBudget: null };
  },
  onSetProjectDefaultThinking: function (slug, thinking, thinkingBudget) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (thinking) {
          config.projects[i].defaultThinking = thinking;
        } else {
          delete config.projects[i].defaultThinking;
        }
        if (thinking && thinkingBudget) {
          config.projects[i].defaultThinkingBudget = thinkingBudget;
        } else {
          delete config.projects[i].defaultThinkingBudget;
        }
        saveConfig(config);
        return { ok: true };
      }
    }
    return { ok: false, error: "Project not found" };
  },
  // The Codex defaults: approval policy, sandbox and web search, stored as
  // defaultCodexApproval / defaultCodexSandbox / defaultCodexWebSearch at the
  // server level and per project. `field` is "approval", "sandbox" or
  // "webSearch"; an empty value removes the default.
  onGetServerDefaultCodex: function () {
    return codexDefaultStore.read(config);
  },
  onSetServerDefaultCodex: function (field, value) {
    if (!codexDefaultStore.write(config, field, value)) return { ok: false, error: "Unknown Codex setting" };
    saveConfig(config);
    return { ok: true };
  },
  onGetProjectDefaultCodex: function (slug) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) return codexDefaultStore.read(config.projects[i]);
    }
    return codexDefaultStore.read(null);
  },
  onSetProjectDefaultCodex: function (slug, field, value) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        if (!codexDefaultStore.write(config.projects[i], field, value)) return { ok: false, error: "Unknown Codex setting" };
        saveConfig(config);
        return { ok: true };
      }
    }
    return { ok: false, error: "Project not found" };
  },
  // lr-20e71c: `tls` stays the accurate name for daemon-internal TLS
  // termination (tlsOptions !== null) — it must NOT be repurposed to mean
  // "reachable over HTTPS". effectiveProtocol is the separate, request-scoped
  // source of truth for that: server.js resolves it per-WS-connection via
  // lib/effective-protocol.js (trustedProxy-gated X-Forwarded-Proto) and
  // passes it in here so the settings badge and any other consumer render
  // the real external protocol, not the internal-termination flag.
  onGetDaemonConfig: function (effectiveProtocol) {
    return {
      port: config.port,
      tls: !!tlsOptions,
      tlsEffective: effectiveProtocol ? effectiveProtocol.protocol === "https" : !!tlsOptions,
      tlsState: effectiveProtocol ? effectiveProtocol.state : (tlsOptions ? "direct" : "disabled"),
      debug: !!config.debug,
      headless: !!config.headless,
      keepAwake: !!config.keepAwake,
      caFingerprint: caOffer ? caOffer.fingerprint : undefined,
      chatWidth: chatWidthSetting.read(config),
      sessionListAvatars: sessionListAvatarsSetting.read(config),
      platform: process.platform,
      hostname: os2.hostname(),
      lanIp: lanIp || null,
      updateChannel: config.updateChannel || "stable",
      imageRetentionDays: config.imageRetentionDays !== undefined ? config.imageRetentionDays : 7,
      memAvailableMinMB: memAvailableSetting.read(config),
      // An unset value is a fallback default, not something the operator ever
      // saved: it renders identically to a saved value equal to the default
      // without this flag, which is part of why a silently-discarded edit went
      // unnoticed.
      memAvailableMinMBIsDefault: config.memAvailableMinMB === undefined,
      tokensPerMbHeadroom: tokensPerMbSetting.read(config),
      tokensPerMbHeadroomIsDefault: config.tokensPerMbHeadroom === undefined,
      liteAutoEnroll: liteAutoEnrollSetting.read(config),
      promptReminders: promptRemindersSetting.read(config),
      outboundRetentionDays: outboundRetentionSetting.read(config),
    };
  },
  // The generic pair for the registry entries that announce (lib/settings-registry.js):
  // the message that tells pages the current state, and a validated, saved set.
  // A refusal carries the validator's reason and the unchanged value, and saves
  // nothing. `source` only labels the log line.
  onGetSetting: function (key) {
    var entry = settingsRegistry.findSetting(key);
    return entry && typeof entry.announce === "function" ? entry.announce(config) : null;
  },
  onSetSetting: function (key, value, source) {
    var label = "(" + (source || "web") + ")";
    var change = settingsRegistry.changeKeyedSetting(config, key, value);
    if (!change.ok) {
      console.warn("[daemon] Setting " + key + " rejected: " + value + " (" + change.error + ") " + label);
      return change;
    }
    saveConfig(config);
    console.log("[daemon] Setting " + key + ":", change.value, label);
    return change;
  },
  onSetImageRetention: function (days) {
    var d = parseInt(days, 10);
    if (isNaN(d) || d < 0) d = 7;
    config.imageRetentionDays = d;
    saveConfig(config);
    console.log("[daemon] Image retention:", d === 0 ? "forever" : d + " days");
    return { ok: true, days: d };
  },
  onSetUpdateChannel: function (channel) {
    config.updateChannel = channel === "beta" ? "beta" : "stable";
    saveConfig(config);
    console.log("[daemon] Update channel:", config.updateChannel, "(web)");
    return { ok: true, updateChannel: config.updateChannel };
  },
  // The width a user with no saved choice gets (`settings set chatWidth`).
  onSetChatWidthDefault: function (width) {
    chatWidthSetting.apply(config, width);
    saveConfig(config);
    console.log("[daemon] Default chat width:", chatWidthSetting.read(config));
    return { ok: true };
  },
  onGetChatWidthDefault: function () {
    return { type: "daemon_config_changed", chatWidth: chatWidthSetting.read(config) };
  },
  // Whether a person with no saved choice sees agent avatars in the session lists
  // (`settings set sessionListAvatars`).
  onSetSessionListAvatarsDefault: function (value) {
    sessionListAvatarsSetting.apply(config, value);
    saveConfig(config);
    console.log("[daemon] Default avatars in session list:", sessionListAvatarsSetting.read(config));
    return { ok: true };
  },
  onGetSessionListAvatarsDefault: function () {
    return { type: "daemon_config_changed", sessionListAvatars: sessionListAvatarsSetting.read(config) };
  },
  onSetKeepAwake: function (value) {
    var want = !!value;
    config.keepAwake = want;
    saveConfig(config);
    if (want && !caffeinateProc && process.platform === "darwin") {
      try {
        var { spawn: spawnCaff } = require("child_process");
        caffeinateProc = spawnCaff("caffeinate", ["-di"], { stdio: "ignore", detached: false });
        caffeinateProc.on("error", function () { caffeinateProc = null; });
      } catch (e) {}
    } else if (!want && caffeinateProc) {
      try { caffeinateProc.kill(); } catch (e) {}
      caffeinateProc = null;
    }
    console.log("[daemon] Keep awake:", want, "(web)");
    return { ok: true, keepAwake: want };
  },
  onShutdown: function () {
    console.log("[daemon] Shutdown requested via web UI");
    gracefulShutdown();
  },
  onRestart: function () {
    console.log("[daemon] Restart requested via web UI");
    spawnAndRestart();
  },
  // The operator's click on "Restart to apply update". Without a token it
  // answers with the offer (both builds, the commits between them, what a
  // restart would end) and restarts nothing; with the token of an offer the
  // operator was shown it restarts at once, without waiting for running
  // turns. See lib/build-update-restart.js. Resolves { status, offer?, note? }.
  onRestartForBuildUpdate: function (token) {
    return buildUpdateRestart.request(token);
  },
  // The admin pressed Decline on the build-update offer, in some page: the offer
  // is withdrawn everywhere and stays quiet for the cooldown
  // (lib/build-update-standing.js).
  onDeclineBuildUpdate: function (identity) {
    buildUpdateNotify.declineBuildOffer(buildStandingOffer, relay.notifyEnv(), identity);
  },
  onSetProjectVisibility: function (slug, visibility) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        var stored = config.projects[i].visibility;
        var prevVisibility = getProjectAccessRecord(config, slug).visibility;
        config.projects[i].visibility = visibility;
        saveConfig(config);
        console.log("[daemon] Set project visibility:", slug, "→", visibility);
        var granted = null;
        var removals = [];
        if (config.osUsers) {
          var projectPath = config.projects[i].path;
          var ownerId = config.projects[i].ownerId || null;
          // When switching to public: grant ACL to ALL users
          if (visibility === "public" && prevVisibility !== "public") {
            granted = grantProjectAccess(projectPath, accessNames(config.projects[i]));
          }
          // When switching to private: revoke ACLs for users not in allowedUsers and not the owner
          // Also when it counted as private already without saying so.
          if (visibility === "private" && stored !== "private") {
            var allowed = config.projects[i].allowedUsers || [];
            var allUsers = usersModule.getAllUsers();
            for (var u = 0; u < allUsers.length; u++) {
              var usr = allUsers[u];
              if (usr.role === "admin") continue;
              if (usr.id === ownerId) continue;
              if (usr.linuxUser && allowed.indexOf(usr.id) === -1) {
                removals.push({ user: usr, result: revokeProjectAccess(projectPath, usr.linuxUser) });
              }
            }
          }
        }
        return fileAccessReport.answer(slug, granted, removals);
      }
    }
    return { error: "Project not found" };
  },
  onSetProjectAllowedUsers: function (slug, allowedUsers) {
    for (var i = 0; i < config.projects.length; i++) {
      if (config.projects[i].slug === slug) {
        // Each known person once, also from a list saved before.
        var prev = Array.from(new Set(config.projects[i].allowedUsers || []));
        allowedUsers = Array.from(new Set(allowedUsers)).filter(function (id) { return usersModule.findUserById(id); });
        config.projects[i].allowedUsers = allowedUsers;
        saveConfig(config);
        console.log("[daemon] Set project allowed users:", slug, "→", allowedUsers.length, "users");
        var granted = null;
        var removals = [];
        // OS users mode: sync ACLs for added/removed users
        if (config.osUsers) {
          var projectPath = config.projects[i].path;
          // Grant access to newly added users
          var added = allowedUsers.filter(function (id) { return prev.indexOf(id) === -1; })
            .map(function (id) { return usersModule.findUserById(id); })
            .filter(function (user) { return user && user.linuxUser; });
          if (added.length) granted = grantProjectAccess(projectPath, accessNames(config.projects[i]));
          // Revoke access from removed users
          for (var r = 0; r < prev.length; r++) {
            // The owner keeps the project without being named.
            if (allowedUsers.indexOf(prev[r]) === -1 && prev[r] !== config.projects[i].ownerId) {
              var removedUser = usersModule.findUserById(prev[r]);
              if (removedUser && removedUser.linuxUser) {
                removals.push({ user: removedUser, result: revokeProjectAccess(projectPath, removedUser.linuxUser) });
              }
            }
          }
        }
        return fileAccessReport.answer(slug, granted, removals);
      }
    }
    return { error: "Project not found" };
  },
  onGetProjectAccess: function (slug) {
    return getProjectAccessRecord(config, slug);
  },
  onUserProvisioned: function (userId, linuxUser) {
    // Grant ACL on all public projects to the newly provisioned user
    if (!config.osUsers || !linuxUser) return;
    for (var i = 0; i < config.projects.length; i++) {
      var proj = config.projects[i];
      var visibility = getProjectAccessRecord(config, proj.slug).visibility;
      if (visibility === "public") {
        grantProjectAccess(proj.path, accessNames(proj, [linuxUser]));
      }
    }
  },
  onUserDeleted: function (userId, linuxUser) {
    // Deactivate the Linux account when a user is deleted
    if (!config.osUsers || !linuxUser) return;
    deactivateLinuxUser(linuxUser);
  },
  onCreateWorktree: function (parentSlug, branchName, dirName, baseBranch, userId) {
    // Find the parent project
    var parent = null;
    for (var j = 0; j < config.projects.length; j++) {
      if (config.projects[j].slug === parentSlug) { parent = config.projects[j]; break; }
    }
    if (!parent) return { ok: false, error: "Parent project not found" };
    var gitOpts;
    try {
      gitOpts = gitOptionsFor(userId);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    if (isWorktree(parent.path, gitOpts)) return { ok: false, error: "Cannot create worktrees from a worktree project" };
    // Asked before git makes the folder, which the search would otherwise find.
    var refused = storeName.refusal(path.join(path.resolve(parent.path), dirName || branchName), config, relay,
      userId ? usersModule.findUserById(userId) || {} : null);
    if (refused) return { ok: false, error: refused };
    var result = createWorktree(parent.path, branchName, dirName, baseBranch, gitOpts);
    if (!result.ok) return result;
    // Register the new worktree as ephemeral project
    var wtSlug = parentSlug + "--" + dirName;
    var wtMeta = { parentSlug: parentSlug, branch: branchName, accessible: true };
    relay.addProject(result.path, wtSlug, branchName, parent.icon, parent.ownerId, wtMeta);
    registerWorktreeSlug(parentSlug, wtSlug);
    console.log("[daemon] Created worktree:", wtSlug, "->", result.path);
    relay.broadcastAll({
      type: "projects_updated",
      projects: relay.getProjects(),
      projectCount: config.projects.length,
      folderMeta: config.folderMeta || {},
    });
    return { ok: true, slug: wtSlug, path: result.path };
  },
};
var relay = createServer(serverHooks);

// A worktree has no agent features of its own: it takes its project's, as it
// takes its access.
function agentFeatureProject(slug) {
  var own = getWorktreeParent(slug) || slug;
  return config.projects.find(function (p) { return p.slug === own; });
}

// Setters and page announcements for the keys of lib/settings-registry.js.
var settingsHooks = {
  promptExpiryMinutes: {
    set: serverHooks.onSetPromptExpirySettings,
    announce: serverHooks.onGetPromptExpirySettings,
  },
  chatWidth: {
    set: serverHooks.onSetChatWidthDefault,
    announce: serverHooks.onGetChatWidthDefault,
  },
  sessionListAvatars: {
    set: serverHooks.onSetSessionListAvatarsDefault,
    announce: serverHooks.onGetSessionListAvatarsDefault,
  },
};
// Every entry that announces is served by the generic pair, so a new one of that
// kind needs no line here.
settingsRegistry.settingKeys().forEach(function (key) {
  if (typeof settingsRegistry.findSetting(key).announce !== "function") return;
  settingsHooks[key] = {
    set: function (value) { return serverHooks.onSetSetting(key, value, "cli"); },
    announce: function () { return serverHooks.onGetSetting(key); },
  };
});

// --- Build adoption: is the installed build the one this process loaded? ---
// The verdict is buildIdentity.assess() (sha plus content hash), not the
// kernel's deleted-mapping marker. Only a stale verdict seen on consecutive
// checks is announced: in the journal, and as an offer in the UI. Announcing
// restarts nothing; the one path to a restart is the operator's confirmed
// click handled by buildUpdateRestart (lib/build-update-restart.js).
// Resolved per call: the source recorded by install:local-test sits in the
// installed build, which is the one that changes under a running daemon.
function listChangesBetweenBuilds(range) {
  var repo = resolveHistoryRepo(config.buildSourceRepo, installedRoot || path.join(__dirname, ".."));
  return listBuildChanges({ repo: repo, fromSha: range.fromSha, toSha: range.toSha });
}

function liveProjectsForOffer() {
  var out = [];
  relay.forEachProject(function (ctx, slug) {
    if (ctx && ctx.sm) out.push({ slug: slug, sm: ctx.sm });
  });
  return out;
}

var BUILD_CHECK_MS = Number(readConsoleEnv("CLAGENTIC_CONSOLE_BUILD_CHECK_MS")) || 60 * 1000;
// A failed change-list read is retried no more often than the journal reminder.
var BUILD_REMINDER_EVERY = 30;
// How long a declined build-update offer stays quiet before the same
// offer may show again (lib/build-update-standing.js).
var BUILD_NOTICE_COOLDOWN_MS = noticeCooldownFrom(readConsoleEnv("CLAGENTIC_CONSOLE_BUILD_NOTICE_COOLDOWN_MS"));

// The offer clients hold is reconciled against the monitor's confirmed stale
// assessment after every poll (lib/build-update-standing.js): it is shown,
// refreshed or retracted to match, and only when that differs from what was
// last shown.
var buildStandingOffer = createStandingOffer({
  listChanges: listChangesBetweenBuilds,
  desired: function () { return buildMonitor.confirmedStale(); },
  retryAfterMs: BUILD_CHECK_MS * BUILD_REMINDER_EVERY,
  quietMs: BUILD_NOTICE_COOLDOWN_MS,
  show: function (message) { buildUpdateNotify.showBuildOffer(relay.notifyEnv(), message); },
  retract: function () { buildUpdateNotify.resolveBuildOffer(relay.notifyEnv()); },
  compose: composeNotice,
  log: function (line) { console.log("[daemon] " + line); },
});

var buildUpdateRestart = createBuildUpdateRestart({
  assess: function () { return buildIdentity.assess(); },
  getProjects: liveProjectsForOffer,
  listChanges: listChangesBetweenBuilds,
  restart: function () {
    console.log("[daemon] Restarting to adopt the installed build, as the operator confirmed");
    spawnAndRestart();
  },
  onScheduled: function () {
    // The offer is closed on every surface; the confirmation card a page holds
    // is the answer to that operator's own click, so it is withdrawn directly.
    buildUpdateNotify.resolveBuildOffer(relay.notifyEnv());
    relay.broadcastAll({ type: "diagnostic_retract", source: "build-update" });
    relay.broadcastAll(composeRestartingNotice());
  },
  log: function (line) { console.log("[daemon] " + line); },
});

var buildMonitor = createBuildMonitor({
  assess: function () { return buildIdentity.assess(); },
  log: function (line) { console.log("[daemon] " + line); },
  reminderEvery: BUILD_REMINDER_EVERY,
});

function runBuildCheck() {
  try {
    buildMonitor.check();
  } catch (e) {
    // A failed check is only a missed nudge; it must never take the daemon down.
    console.error("[daemon] Build check failed (non-fatal):", e && e.message ? e.message : e);
  }
  // Reconciled after every poll, including one whose check failed: the desired
  // state is whatever the monitor last confirmed. It does not throw.
  buildStandingOffer.reconcile(buildMonitor.confirmedStale());
}
var buildCheckHandle = setInterval(runBuildCheck, BUILD_CHECK_MS);
var buildFirstCheckHandle = setTimeout(runBuildCheck, Math.min(10000, BUILD_CHECK_MS));
[buildCheckHandle, buildFirstCheckHandle].forEach(function (h) {
  if (h && typeof h.unref === "function") h.unref();
});

var IDLE_MS = Number(readConsoleEnv("CLAGENTIC_CONSOLE_IDLE_RUNTIME_MS")) || 5 * 60 * 1000;
var REAP_MS = Number(readConsoleEnv("CLAGENTIC_CONSOLE_IDLE_REAPER_MS")) || 60 * 1000;
var stopIdleReaper = startIdleAdapterReaper(function () { return relay; }, { idleMs: IDLE_MS, intervalMs: REAP_MS });

// --- Vendor CLI updates: Claude Code updates the way a native install does ---
// The console runs Claude Code headless, where the CLI's own background updater
// never starts. lib/yoke/vendor-cli-update.js honours the user's own
// auto-update setting and runs `claude update` out of band, only while no turn
// is running or waiting on an operator prompt. Under per-user OS isolation each
// mapped account is updated as that account (lib/vendor-update-service.js).
var yokeMod = require("./yoke");
var vendorUpdateService = require("./vendor-update-service").createVendorUpdateService({
  osUsers: function () { return !!config.osUsers; },
  linuxUsers: function () {
    return usersModule.getAllUsers().map(function (u) { return u.linuxUser; });
  },
  ownerLinuxUser: function (ownerId) {
    var owner = usersModule.findUserById(ownerId);
    return owner ? owner.linuxUser : null;
  },
  projects: liveProjectsForOffer,
  resolveCodex: yokeMod.resolveCodexBinary,
  recordFile: path.join(CONFIG_DIR, "vendor-updates.jsonl"),
  intervalMs: Number(readConsoleEnv("CLAGENTIC_CONSOLE_VENDOR_UPDATE_INTERVAL_MS")) || undefined,
  log: function (line) { console.log("[vendor-update] " + line); },
});
yokeMod.vendorUpdates.setCurrent(vendorUpdateService);
vendorUpdateService.start();

function stopCodexReaper() {
  vendorUpdateService.stop();
  if (stopIdleReaper) {
    stopIdleReaper();
    stopIdleReaper = null;
  }
  if (buildCheckHandle) {
    clearInterval(buildCheckHandle);
    clearTimeout(buildFirstCheckHandle);
    buildCheckHandle = null;
  }
  if (_memoryWatcher) {
    _memoryWatcher.stop();
    _memoryWatcher = null;
  }
}

function shutdownProjects() {
  // First, before any project is destroyed: a rescan firing mid-shutdown would
  // re-add worktrees to projects that are being torn down.
  var destroyed;
  try {
    stopWorktreeRescans();
    stopCodexReaper();
    var result = relay.destroyAll();
    destroyed = result && typeof result.then === "function" ? result : Promise.resolve(true);
  } catch (e) {
    // A synchronous throw is a failed shutdown like a rejected one: the sweep
    // below still runs, because the daemon exits right after and nothing can
    // signal a leftover claude process then.
    destroyed = Promise.reject(e);
  }
  // Each project's destroy waited for its own claude processes; this catches
  // what no project owned (a session whose directory is not its project's, a
  // worker group) before the process exits and can no longer signal them.
  return destroyed.then(
    function (value) { return sweepClaudeChildren().then(function () { return value; }); },
    function (err) { return sweepClaudeChildren().then(function () { throw err; }); }
  );
}

function sweepClaudeChildren() {
  return childReap.sweep().catch(function (e) {
    console.error("[daemon] Clagentic: Console could not confirm its claude processes ended:", e && e.message ? e.message : e);
  });
}

// Worktree tracking extracted to daemon-projects.js

// --- Register projects ---
var projects = config.projects || [];
storeName.logSharedNames(projects);
for (var i = 0; i < projects.length; i++) {
  var p = projects[i];
  if (fs.existsSync(p.path)) {
    console.log("[daemon] Adding project:", p.slug, "→", p.path);
    if (!registers(p.path, function () {
      relay.addProject(p.path, p.slug, p.title, p.icon, p.ownerId, null, { preferredAgent: p.preferredAgent || null, folderName: p.folderName || null });
    })) continue;
    // Discover and register worktrees for this project
    scanAndRegisterWorktrees(relay, p.path, p.slug, p.icon, p.ownerId, config);
  } else {
    console.log("[daemon] Skipping missing project:", p.path);
  }
}

// Sync ~/.clayrc on startup
try { syncClayrc(config.projects); } catch (e) {}

// Auto-enroll in Clagentic: Lite at startup if liteAutoEnroll is enabled
if (config.liteAutoEnroll) autoEnrollInLite(config.projects || []);

// --- IPC server ---
// Clean up stale socket/config left by a previously killed daemon. A pid this
// process cannot see is not proof of death (pid namespaces), so the decision
// waits for createIPCServer's connect-probe: it refuses startup if a live
// daemon answers on the socket (lr-1bdb item A), and reports a refused or
// absent socket to the onStale callback passed below.
var existingConfig = loadConfig();
// The probe is async and startListening does not wait for it, so this daemon
// may already have recorded its own pid; clearing then would erase it.
var ownPidRecorded = false;
function clearStaleStartupConfig(socketState) {
  if (ownPidRecorded) return;
  if (!existingConfig || !existingConfig.pid || existingConfig.pid === process.pid) return;
  if (!isStaleDaemonState(isPidAlive(existingConfig.pid), socketState)) return;
  console.log("[daemon] Clearing stale config from dead PID " + existingConfig.pid);
  clearStaleConfig();
}
// Load persisted account usage before IPC can serve get_usage. A bad file
// starts empty (see lib/usage-store.js) and must never block daemon start.
try {
  var _usageStoreMod = require("./usage-store");
  _usageStoreMod.enablePersistence(path.join(CONFIG_DIR, _usageStoreMod.STORE_FILE_NAME));
} catch (e) {
  console.error("[daemon] Clagentic: Console usage persistence disabled:", e && e.message ? e.message : e);
}

var ipc = createIPCServer(socketPath(), function (msg) {
  console.log("[daemon] IPC:", msg.cmd);
  switch (msg.cmd) {
    case "add_project": {
      if (!msg.path) return { ok: false, error: "missing path" };
      var absPath = path.resolve(msg.path);
      // Check if already registered
      for (var j = 0; j < config.projects.length; j++) {
        if (config.projects[j].path === absPath) {
          return { ok: true, slug: config.projects[j].slug, existing: true };
        }
      }
      var refused = storeName.refusal(absPath, config, relay, null);
      if (refused) return { ok: false, error: refused };
      var slugs = config.projects.map(function (p) { return p.slug; });
      var slug = generateSlug(absPath, slugs);
      relay.addProject(absPath, slug);
      config.projects.push({ path: absPath, slug: slug, addedAt: Date.now(), visibility: "private" });
      saveConfig(config);
      try { syncClayrc(config.projects); } catch (e) {}
      console.log("[daemon] Added project:", slug, "→", absPath);
      // Discover and register worktrees for the new project
      scanAndRegisterWorktrees(relay, absPath, slug, null, null, config);
      relay.broadcastAll({
        type: "projects_updated",
        projects: relay.getProjects(),
        projectCount: config.projects.length,
      });
      return { ok: true, slug: slug };
    }

    case "remove_project": {
      if (!msg.path && !msg.slug) return { ok: false, error: "missing path or slug" };
      var target = msg.slug;
      if (!target) {
        var abs = path.resolve(msg.path);
        for (var k = 0; k < config.projects.length; k++) {
          if (config.projects[k].path === abs) {
            target = config.projects[k].slug;
            break;
          }
        }
      }
      if (!target) return { ok: false, error: "project not found" };
      cleanupWorktreesForParent(relay, target);
      relay.removeProject(target);
      config.projects = config.projects.filter(function (p) { return p.slug !== target; });
      saveConfig(config);
      try { syncClayrc(config.projects); } catch (e) {}
      console.log("[daemon] Removed project:", target);
      relay.broadcastAll({
        type: "projects_updated",
        projects: relay.getProjects(),
        projectCount: config.projects.length,
      });
      return { ok: true };
    }

    case "get_status":
      return {
        ok: true,
        pid: process.pid,
        port: config.port,
        tls: !!tlsOptions,
        caFingerprint: caOffer ? caOffer.fingerprint : undefined,
        keepAwake: !!config.keepAwake,
        osUsers: !!config.osUsers,
        projects: relay.getProjects(),
        uptime: process.uptime(),
      };

    // lr-8b476f: agent-readable counterpart to the WS-only process_stats
    // handler (lib/project-sessions.js:668-709). Reads the same shared
    // module-level counter (lib/sdk-bridge.js) that process_stats already
    // folds into its response via getMemoryStats() — buildActivityDiagnosticsResponse
    // is unit-tested directly (test/activity-diagnostics-retrieval-lr-8b476f.test.js),
    // since daemon.js has no module.exports and cannot be required
    // in-process without binding real sockets/HTTP servers.
    //
    // Read-only, mutates nothing. Gated the same way every other IPC
    // command on this socket is gated: daemon.sock is closed to group and
    // others by its own mode (lib/ipc.js), so only the daemon's
    // own OS user can connect at all — no new auth surface is introduced,
    // and none is copied from process_stats's WS gap (lr-2016fe) either,
    // since this is a different transport with its own (stricter, OS-level)
    // gate rather than an unaudited role check.
    //
    // Samples carry no session-identifying field, matching process_stats's
    // BOBBIE-remediated shape exactly (lib/sdk-bridge.js
    // _recordActivityDivergenceIfAny) — this command reads the SAME
    // samples, so nothing new is exposed by adding this second retrieval
    // path.
    case "get_activity_diagnostics":
      return buildActivityDiagnosticsResponse();

    // Read-only: Claude Code version in use, whether updates are on and why
    // not, and pending state for each account, the Codex version, and the
    // latest records from the JSON-lines file, so an operator or agent reads
    // them without the UI. Same OS-level socket gate as every command here.
    case "get_vendor_updates":
      return Object.assign({ ok: true }, vendorUpdateService.report());

    case "get_usage":
      return Object.assign({ ok: true }, require("./usage-store").snapshot({
        vendorIds: require("./yoke").registry.ids(),
      }));

    // lr-dc9a3b: makes the running-vs-installed mismatch a first-class,
    // queryable signal instead of a journalctl-only warning nothing
    // consumes. verify-installed-build.js (the post-merge gate) already
    // compares the ON-DISK build-sha.json against merged HEAD -- that
    // proves the ARTIFACT is right, not that the RUNNING PROCESS loaded
    // it. This reports the SHA this process actually loaded at startup
    // (loadedBuildSha, captured once above -- never re-read, so an install
    // replacing the file on disk after startup cannot change what this
    // reports) plus the existing checkStaleInodes() detector's live
    // result, so a caller can tell "process never picked up the new
    // build" apart from "process picked it up but its deleted-inode
    // handles say the file has since moved again".
    //
    // Read-only, mutates nothing, same OS-level socket gate as every other
    // command on this connection (the socket's own mode, lib/ipc.js).
    case "get_build_status": {
      // state is exactly one of adopted / stale / inconclusive (with the
      // reason), from the sha and a content hash of the installed files. An
      // identical reinstall over this process is adopted; staleInodes is
      // reported for diagnosis and is not what decides it. Run from a release
      // directory (installedRoot set), the mapped files are the copy's, which no
      // install touches, so staleInodes stays false across installs; installedBuildSha
      // is read from installedRoot, the package an install replaces.
      var buildAssessment = buildIdentity.assess();
      return {
        ok: true,
        loadedBuildSha: loadedBuildSha,
        installedBuildSha: buildAssessment.installedBuildSha,
        state: buildAssessment.state,
        reason: buildAssessment.reason,
        detail: buildAssessment.detail,
        loadedContentHash: buildAssessment.loadedContentHash,
        installedContentHash: buildAssessment.installedContentHash,
        staleInodes: checkStaleInodes(),
        pid: process.pid,
      };
    }

    // Open a session, or send input to one, from a caller that is not the
    // browser. The same lib/session-input.js code the external-trigger file
    // drop runs, so a request gets the same result either way. Same OS-level
    // socket gate as every command here (the socket's own mode); input never
    // counts as a human turn (session-input.js refuses that initiator).
    case "open_session":
    case "send_session_input":
    case "end_session":
    case "answer_prompt":
    case "list_sessions":
      return require("./session-input-ipc").handleSessionCommand(relay.sessionInput, msg);

    // What one session sent out (the sender-side outbound ledger). Read-only;
    // the prompt text of an entry is shown only when the caller may read the
    // target session (lib/outbound-access.js). Same OS-level socket gate.
    case "list_outbound":
      return require("./session-input-ipc").handleOutboundCommand(relay.outboundQuery, msg);

    // Scheduled input: text sent into a session later, once or on a repeat with
    // an end. The same service the clock button in the browser uses, so a record
    // made here shows there and the reverse. Same OS-level socket gate as the
    // commands above.
    case "schedule_input_create":
    case "schedule_input_list":
    case "schedule_input_delete":
      return require("./scheduled-input/ipc").handleScheduledInputCommand({
        service: relay.scheduledInput,
        getProject: relay.getProject,
        ledger: relay.outboundLedger,
      }, msg);

    // Server-wide settings by key (`clagentic-console settings`). A set goes
    // through the same hooks the Settings page uses and is announced to open
    // pages. Same OS-level socket gate as every command here (the socket's own
    // mode): any process running as the daemon's OS user may set them.
    case "settings_get":
    case "settings_set":
    case "settings_list":
      return require("./settings-ipc").handleSettingsCommand({
        registry: require("./settings-registry"),
        getConfig: function () { return config; },
        set: function (key, value) {
          var hooks = settingsHooks[key];
          if (!hooks) return false;
          hooks.set(value);
          return true;
        },
        announce: function (key) { relay.broadcastAll(settingsHooks[key].announce()); },
      }, msg);

    case "set_project_title": {
      if (!msg.slug) return { ok: false, error: "missing slug" };
      var newTitle = msg.title || null;
      relay.setProjectTitle(msg.slug, newTitle);
      for (var ti = 0; ti < config.projects.length; ti++) {
        if (config.projects[ti].slug === msg.slug) {
          if (newTitle) {
            config.projects[ti].title = newTitle;
          } else {
            delete config.projects[ti].title;
          }
          break;
        }
      }
      saveConfig(config);
      try { syncClayrc(config.projects); } catch (e) {}
      console.log("[daemon] Project title:", msg.slug, "→", newTitle || "(default)");
      relay.broadcastAll({
        type: "projects_updated",
        projects: relay.getProjects(),
        projectCount: config.projects.length,
      });
      return { ok: true };
    }

    case "set_os_users": {
      var enableOsUsers = !!msg.value;
      if (enableOsUsers) {
        // Pre-flight: check if setfacl is available
        var aclCheck = checkAclSupport();
        if (!aclCheck.available) {
          return { error: "acl_not_installed", installCmd: aclCheck.installCmd };
        }
      }
      config.osUsers = enableOsUsers;
      saveConfig(config);
      console.log("[daemon] OS users:", enableOsUsers);
      // Provisioning is handled by CLI (which has terminal access for progress).
      // Daemon only saves the flag. On next restart, daemon will pick it up.
      return { ok: true };
    }

    case "set_keep_awake": {
      var want = !!msg.value;
      config.keepAwake = want;
      saveConfig(config);
      if (want && !caffeinateProc && process.platform === "darwin") {
        try {
          var { spawn: spawnCaff } = require("child_process");
          caffeinateProc = spawnCaff("caffeinate", ["-di"], { stdio: "ignore", detached: false });
          caffeinateProc.on("error", function () { caffeinateProc = null; });
        } catch (e) {}
      } else if (!want && caffeinateProc) {
        try { caffeinateProc.kill(); } catch (e) {}
        caffeinateProc = null;
      }
      console.log("[daemon] Keep awake:", want);
      return { ok: true };
    }

    // The documented operator escape hatch used when the UI can't save (see
    // architecture.md "CLI <-> Daemon"). It goes through the same registry
    // entry as the Settings page, so an out-of-range value is refused with the
    // validator's message and never clamped and reported as success.
    case "set_mem_available_threshold":
    case "set_tokens_per_mb_headroom": {
      var rawKey = msg.cmd === "set_mem_available_threshold" ? "memAvailableMinMB" : "tokensPerMbHeadroom";
      var rawResult = serverHooks.onSetSetting(rawKey, msg.value, "cli");
      var rawReply = { ok: rawResult.ok };
      if (!rawResult.ok) rawReply.error = rawResult.error;
      rawReply[rawKey] = rawResult.value;
      return rawReply;
    }

    case "enable_recovery": {
      if (!msg.urlPath || !msg.password) return { ok: false, error: "missing urlPath or password" };
      relay.setRecovery(msg.urlPath, msg.password);
      console.log("[daemon] Admin recovery mode enabled");
      return { ok: true };
    }

    case "disable_recovery": {
      relay.clearRecovery();
      console.log("[daemon] Admin recovery mode disabled");
      return { ok: true };
    }

    case "shutdown":
      console.log("[daemon] Shutdown requested via IPC");
      gracefulShutdown();
      return { ok: true };

    // Read-only: the sessions a restart now would end, for the restart verb to
    // report before it asks for one. It informs; nothing is refused on it.
    case "get_interruptions":
      return { ok: true, sessions: inFlightSessions(liveProjectsForOffer()) };

    case "restart":
      console.log("[daemon] Restart requested via IPC");
      spawnAndRestart();
      return { ok: true };

    case "update": {
      if (config.headless) {
        console.log("[daemon] Update & restart requested via IPC — blocked (headless mode)");
        return { ok: false, error: "Auto-update is disabled in headless mode" };
      }
      console.log("[daemon] Update & restart requested via IPC");

      // Dev mode (config.debug): just exit with code 120, cli.js dev watcher respawns daemon
      if (config.debug) {
        console.log("[daemon] Dev mode — restarting via dev watcher");
        updateHandoff = true;
        setTimeout(function () { gracefulShutdown(); }, 100);
        return { ok: true };
      }

      // Production: install to global npm, then shut down so the process manager
      // (systemd, whose ExecStart is the global `clagentic-console daemon`) restarts
      // from the updated global install. This is the only reliable path — npx
      // installs to a cache location the unit does not consult, so npx-spawned
      // daemons get replaced by the old global version on the next supervised restart.
      // Resolve + install asynchronously. ipc.js awaits a returned Promise, so
      // returning an async IIFE here is safe without changing the outer handler.
      return (async function () {
        var { installGlobalAtomically } = require("./atomic-install");
        var updater = require("./updater");

        // Resolve the target version the same way the startup updater does, then
        // install that EXACT version — never a bare dist-tag. Installing @latest/
        // @beta is unsafe: the tag can point at an older version than what is
        // running (e.g. a beta machine whose @latest resolves to an older stable),
        // which silently downgrades the daemon. We mirror checkAndUpdate: on the
        // beta channel (or a pre-release current version) consider both beta and
        // latest and take the newest; on stable consider latest only. Then guard
        // with isNewer so a downgrade is impossible.
        var isBetaCh = config.updateChannel === "beta" || (daemonVersion && daemonVersion.includes("-"));
        var updTags = isBetaCh ? ["beta", "latest"] : ["latest"];
        var updTarget = null;
        for (var _ut = 0; _ut < updTags.length; _ut++) {
          var _cand = await updater.fetchVersion(updTags[_ut] === "beta" ? "beta" : "stable");
          if (_cand && (!updTarget || updater.isNewer(_cand, updTarget))) {
            updTarget = _cand;
          }
        }

        if (!updTarget || !updater.isNewer(updTarget, daemonVersion)) {
          console.log("[daemon] No newer version available (current " + daemonVersion + ", best candidate " + (updTarget || "none") + "). Skipping update.");
          relay.broadcastAll({ type: "update_failed", error: "Already on the latest available version (" + daemonVersion + ")" });
          return { ok: false, error: "Already up to date (" + daemonVersion + ")" };
        }

        var updOk = false;
        try {
          console.log("[daemon] Installing @clagentic/console@" + updTarget + " globally (current " + daemonVersion + ")...");
          // Staged install plus atomic swap: the clagentic-console command stays
          // on PATH for CLI callers while the new build is installed.
          await installGlobalAtomically({
            spec: "@clagentic/console@" + updTarget,
            timeoutMs: 120000,
            // CLAGENTIC_CONSOLE_SELF_UPDATE=1 tells postinstall.js not to restart the
            // service — gracefulShutdown() below hands off to systemd Restart=always.
            env: Object.assign({}, process.env, { CLAGENTIC_CONSOLE_SELF_UPDATE: "1" }),
          });
          console.log("[daemon] Global install complete. Shutting down for supervised restart.");
          updOk = true;
        } catch (updErr) {
          console.log("[daemon] Global install failed:", updErr.message);
          relay.broadcastAll({ type: "update_failed", error: updErr.message });
          return { ok: false, error: updErr.message };
        }
        if (updOk) {
          updateHandoff = true;
          setTimeout(function () { gracefulShutdown(); }, 100);
        }
        return { ok: true };
      })();
    }

    default:
      return { ok: false, error: "unknown command: " + msg.cmd };
  }
}, function onLiveDaemon() {
  // A live daemon already answers on this socket -- refuse to start rather
  // than stealing/orphaning its socket (lr-1bdb item A). Exit without
  // touching config so the running daemon is unaffected; --shutdown/
  // --restart/--add against it keep working.
  console.error("[daemon] Another clagentic-console daemon is already running. Exiting without starting a second instance.");
  process.exit(1);
}, clearStaleStartupConfig);

// --- Start listening (with retry for port-in-use during update handoff) ---
var listenRetries = 0;
var MAX_LISTEN_RETRIES = 15;

function startListening() {
  relay.server.listen(config.port, listenHost, function () {
    // Startup has no live request, so there is no X-Forwarded-Proto to read —
    // resolveEffectiveProtocol's "proxy" state requires one. Reflect the
    // operator's trustedProxy declaration directly instead of silently
    // printing http:// for a deployment they've told us sits behind a
    // TLS-terminating proxy (lr-20e71c).
    var protocol = tlsOptions ? "https" : (config.trustedProxy ? "https" : "http");
    var protocolNote = (!tlsOptions && config.trustedProxy) ? " (proxy-terminated)" : "";
    console.log("[daemon] Listening on " + protocol + "://" + listenHost + ":" + config.port + protocolNote);
    console.log("[daemon] PID:", process.pid);
    console.log("[daemon] Projects:", config.projects.length);

    // Update PID in config
    config.pid = process.pid;
    ownPidRecorded = true;
    saveConfig(config);

    // Drain controller (lr-6b30): manages graceful drain state.
    // Must be created after gracefulShutdown is defined (which is true here —
    // gracefulShutdown is a hoisted function declared before startListening).
    var drainTimeoutMs = (config.drainTimeoutMs != null && config.drainTimeoutMs > 0)
      ? config.drainTimeoutMs
      : undefined;
    _drain = createDrain({
      gracefulShutdown: gracefulShutdown,
      getActiveCount: getActiveLiveCount,
      drainTimeoutMs: drainTimeoutMs,
      sigtermDrainTimeoutMs: config.sigtermDrainTimeoutMs,
      onPressureChange: function (underPressure, detail) {
        relay.broadcastAll({
          type: "diagnostic",
          severity: underPressure ? "warning" : "info",
          source: "memory-pressure",
          message: underPressure
            ? "Clagentic: Console is over its memory soft limit. New sessions and agent work are paused; existing sessions keep running."
            : "Clagentic: Console memory is back under the soft limit. New sessions and agent work are accepted again.",
          detail: detail && detail.currentBytes ? "memory.current " + detail.currentBytes + " bytes" : undefined,
        });
      },
    });
    _drain.registerSignals();
    setNewWorkGate(_drain.isRefusingNewWork);
    // Expose the drain controller on the relay so server.js can gate new connections.
    relay.setDrain(_drain);

    // Start MemoryHigh watermark watcher (lr-de07).
    // Detects soft memory ceiling crossings and emits structured log events;
    // onCrossing runs an in-process shedding pass (lr-5e70) FIRST — an
    // immediate attempt to reduce RSS via retrim/evict/cache-drop — then
    // notifies the drain controller (lr-6b30), which starts refusing new
    // sessions and agent work until onRecovery reports usage back under the
    // limit. Pressure never exits the daemon: the memory belongs to session
    // child processes a restart would only kill. Shedding and pressure are
    // deliberately independent responses to the same signal: a shedding pass
    // that fails or is rate-limited must never block pressure from entering,
    // and pressure entering must never skip a shedding attempt.
    if (process.platform === "linux") {
      _memoryWatcher = startMemoryHighWatcher(config, {
        onCrossing: function (detail) {
          try {
            var shedProjects = [];
            if (relay && typeof relay.forEachProject === "function") {
              relay.forEachProject(function (ctx) {
                if (ctx && ctx.sm) shedProjects.push({ slug: ctx.slug, sm: ctx.sm, send: ctx.send });
              });
            }
            shedMemory({
              projects: shedProjects,
              caches: { skills: { drop: dropSkillsCache } },
            });
          } catch (e) {
            console.error("[daemon] Memory shedding pass failed:", e && e.message ? e.message : e);
          }
          _drain.onMemoryHighCrossing(detail);
        },
        onRecovery: function (detail) {
          _drain.onMemoryHighRecovery(detail);
        },
      });

      // Startup sanity check (lr-c10f6d): verify the applied cgroup memory.max
      // ceiling is actually below the container's true RAM. A `%` unit-file
      // directive is resolved by systemd against the wrong MemTotal inside an
      // LXC container (only lxcfs-backed /proc/meminfo sees the true value),
      // so a stale drop-in or an un-applied postinstall can leave the ceiling
      // silently inoperative — this turns that into a visible fault.
      var ceilingCheck = checkAppliedMemoryCeiling();
      if (ceilingCheck.ok && ceilingCheck.inoperative) {
        var ceilingEvent = {
          event: "memory_ceiling_inoperative",
          timestamp: new Date().toISOString(),
          appliedMaxRaw: ceilingCheck.appliedMaxRaw,
          appliedMaxBytes: ceilingCheck.appliedMaxBytes,
          memTotalBytes: ceilingCheck.memTotalBytes,
          reason: ceilingCheck.reason,
        };
        process.stderr.write("[daemon] WARN memory_ceiling_inoperative " + JSON.stringify(ceilingEvent) + "\n");
        setTimeout(function () {
          relay.broadcastAll({
            type: "toast",
            level: "warn",
            message: "Memory ceiling exceeds container RAM — OOM protection inoperative.",
            detail: ceilingCheck.reason,
          });
        }, 3000);
      }
    }

    // Auto-provision Linux accounts on startup if OS users mode is enabled.
    // ACLs are NOT re-applied on every startup (too slow with recursive setfacl).
    // ACLs are set when: projects are added, users are added, or visibility changes.
    if (config.osUsers) {
      setTimeout(function () {
        try { ensureProjectsDir(resolveProjectsDir({ config: config, realHome: REAL_HOME }).dir); } catch (e) {}
        try {
          var provResult = provisionAllUsers(usersModule);
          if (provResult.provisioned.length > 0) {
            console.log("[daemon] Auto-provisioned " + provResult.provisioned.length + " Linux account(s) on startup");
            // Only set ACLs for newly provisioned users (not all users on all projects)
            var newNames = provResult.provisioned.map(function (p) { return p.linuxUser; });
            for (var pi = 0; pi < config.projects.length; pi++) {
              var proj = config.projects[pi];
              if (getProjectAccessRecord(config, proj.slug).visibility === "public") {
                try {
                  grantProjectAccess(proj.path, accessNames(proj, newNames));
                } catch (e) {
                  console.error("[daemon] Access to " + proj.path + " not granted: " + e.message);
                }
              }
            }
          }
          if (provResult.errors.length > 0) {
            console.error("[daemon] Failed to provision " + provResult.errors.length + " account(s)");
          }
        } catch (provErr) {
          console.error("[daemon] Startup provisioning error:", provErr.message);
        }
        console.log("[daemon] Startup OS users check complete.");
      }, 100);
    }

    // Check for crash info from a previous crash and notify clients
    var crashInfo = readCrashInfo();
    if (crashInfo) {
      console.log("[daemon] Recovered from crash at", new Date(crashInfo.time).toISOString());
      console.log("[daemon] Crash reason:", crashInfo.reason);
      // Delay notification so clients have time to reconnect
      setTimeout(function () {
        relay.broadcastAll({
          type: "toast",
          level: "warn",
          message: "Server recovered from a crash and was automatically restarted.",
          detail: crashInfo.reason || null,
        });
      }, 3000);
      clearCrashInfo();
    }
  });
}

relay.server.on("error", function (err) {
  if (err.code === "EADDRINUSE" && listenRetries < MAX_LISTEN_RETRIES) {
    listenRetries++;
    console.log("[daemon] Port " + config.port + " in use, retrying (" + listenRetries + "/" + MAX_LISTEN_RETRIES + ")...");
    setTimeout(startListening, 1000);
    return;
  }
  console.error("[daemon] Server error:", err.message);
  writeCrashInfo({
    reason: "Server error: " + err.message,
    pid: process.pid,
    time: Date.now(),
  });
  process.exit(1);
});

// Every prompt is parsed and keyed by modules the registry imports, so no
// client is served until they are in; a daemon that cannot load them stops.
promptRegistry.ready().then(startListening, function (err) {
  console.error("[daemon] " + (err && err.message ? err.message : err));
  process.exit(1);
});

// --- HTTP onboarding server (only when TLS is active) ---
if (relay.onboardingServer) {
  var onboardingPort = config.port + 1;
  relay.onboardingServer.on("error", function (err) {
    console.error("[daemon] Onboarding HTTP server error:", err.message);
  });
  relay.onboardingServer.listen(onboardingPort, listenHost, function () {
    console.log("[daemon] Onboarding HTTP on http://" + listenHost + ":" + onboardingPort);
  });
}

// MemoryHigh watcher handle (lr-de07) — started after the server is listening.
var _memoryWatcher = null;

// Drain controller (lr-6b30) — initialized in startListening after gracefulShutdown is defined.
var _drain = null;

// --- Caffeinate (macOS) ---
var caffeinateProc = null;
if (config.keepAwake && process.platform === "darwin") {
  try {
    var { spawn } = require("child_process");
    caffeinateProc = spawn("caffeinate", ["-di"], { stdio: "ignore", detached: false });
    caffeinateProc.on("error", function () { caffeinateProc = null; });
  } catch (e) {}
}

// --- Spawn new daemon and graceful restart ---
function spawnAndRestart() {
  // Under a supervisor the restart is an exit and nothing more. A replacement
  // spawned here is not the unit's main process, so the unit kills it with the
  // rest of its cgroup and then starts its own: one extra process killed, the
  // restart working only by accident. Self-respawn is for unsupervised starts.
  if (isSupervised()) {
    console.log("[daemon] Running under a supervisor: exiting with code " + RESTART_EXIT_CODE +
      " for it to start the replacement; not spawning one");
    updateHandoff = true;
    gracefulShutdown();
    return;
  }
  try {
    updateHandoff = true;
    ipc.close();
    // Once, at the close or after 10 s. This process's end closes what is left.
    var closed = shutdownProjects().catch(function (e) {
      console.error("[daemon] Restart shutdown failed:", e && e.message ? e.message : e);
    }).then(function () {
      if (relay.onboardingServer) relay.onboardingServer.close();

      // Close the server first so the port is released before spawning the new daemon
      return new Promise(function (resolve) { relay.server.close(resolve); });
    });
    var overdue = new Promise(function (resolve) {
      setTimeout(function () {
        console.error("[daemon] Not closed after 10 s: starting the new daemon");
        resolve();
      }, 10000);
    });
    Promise.race([closed, overdue])
      .then(function () {
        try {
          var { spawn: spawnRestart } = require("child_process");
          var { logPath: restartLogPath, configPath: restartConfigPath, CLAGENTIC_HOME: restartClagenticHome } = require("./config");
          // From a release copy the successor starts through the installed CLI, so
          // it takes the build installed now, not this process's copy.
          var daemonArgv = installedRoot
            ? [path.join(installedRoot, "bin", "cli.js"), "daemon"]
            : [path.join(__dirname, "daemon.js")];
          var logFd = fs.openSync(restartLogPath(), "a", 0o600);
          var child = spawnRestart(process.execPath, daemonArgv, {
            detached: true,
            windowsHide: true,
            stdio: ["ignore", logFd, logFd],
            env: Object.assign(unsupervisedEnv(), {
              CLAGENTIC_CONSOLE_CONFIG: restartConfigPath(),
              CLAGENTIC_CONSOLE_HOME: restartClagenticHome,
            }),
          });
          child.unref();
          fs.closeSync(logFd);
          if (!child.pid) throw new Error("the new daemon could not be started");
          successorSpawned = true;
          config.pid = child.pid;
          // Write PID synchronously before exit so the config file is not
          // left with a stale PID during the restart window. saveConfig() is
          // async (fire-and-forget) and is frequently not flushed before
          // process.exit(120) fires.
          try {
            fs.writeFileSync(restartConfigPath(), JSON.stringify(config, null, 2), { mode: 0o600 });
          } catch (syncErr) {
            console.error("[daemon] Sync PID write failed (non-fatal):", syncErr.message);
            saveConfig(config);
          }
          console.log("[daemon] Spawned new daemon (PID " + child.pid + "), exiting.");
          process.exit(RESTART_EXIT_CODE);
        } catch (e) {
          console.error("[daemon] Restart failed:", e.message);
          process.exit(1);
        }
      });
  } catch (e) {
    console.error("[daemon] Restart failed:", e.message);
    relay.broadcastAll({ type: "toast", level: "error", message: "Restart failed: " + e.message });
    relay.broadcastAll({ type: "restart_server_result", ok: false, error: e.message });
  }
}

// --- Graceful shutdown ---
var updateHandoff = false; // true when shutting down to be replaced (exit code RESTART_EXIT_CODE)
var successorSpawned = false; // true once a self-spawned replacement has its pid saved in the config
var shutdownStarted = false;

function gracefulShutdown() {
  try { console.log("[daemon] Shutting down..."); } catch (e) {}
  if (shutdownStarted) return;
  shutdownStarted = true;
  var exitCode = updateHandoff ? RESTART_EXIT_CODE : 0;

  if (caffeinateProc) {
    try { caffeinateProc.kill(); } catch (e) {}
  }

  ipc.close();

  try {
    require("./usage-store").flush();
  } catch (e) {
    console.error("[daemon] Clagentic: Console usage flush at shutdown failed:", e && e.message ? e.message : e);
  }

  // Remove PID from config (skip when a self-spawned replacement's PID is already saved)
  if (!successorSpawned) {
    try {
      var c = loadConfig();
      if (c && c.pid === process.pid) {
        delete c.pid;
        saveConfig(c);
      }
    } catch (e) {}
  }

  shutdownProjects().then(function () {
    if (relay.onboardingServer) {
      relay.onboardingServer.close();
    }

    relay.server.close(function () {
      try { console.log("[daemon] Server closed"); } catch (e) {}
      process.exit(exitCode);
    });
  }).catch(function (e) {
    console.error("[daemon] Shutdown cleanup failed:", e && e.message ? e.message : e);
    if (relay.onboardingServer) {
      relay.onboardingServer.close();
    }
    relay.server.close(function () {
      process.exit(exitCode);
    });
  });

  // Force exit after 10 seconds
  setTimeout(function () {
    try { console.error("[daemon] Forced exit after timeout"); } catch (e) {}
    process.exit(1);
  }, 10000);
}

// SIGTERM (systemctl stop/restart) and SIGINT wait a short, bounded time for
// running queries through the drain before shutting down, so a raw service stop
// does not cut agent work off at once. Before the drain controller exists there
// is nothing to wait for, so the signal shuts down directly.
function terminationSignalHandler(reason) {
  return function () {
    if (_drain) _drain.enterTermDrain(reason);
    else gracefulShutdown();
  };
}
process.on("SIGTERM", terminationSignalHandler("signal_term"));
process.on("SIGINT", terminationSignalHandler("signal_int"));

// Last-resort cleanup: kill caffeinate if process exits without graceful shutdown
process.on("exit", function () {
  if (caffeinateProc) {
    try { caffeinateProc.kill(); } catch (e) {}
  }
});

// Windows emits SIGHUP when console window closes
if (process.platform === "win32") {
  process.on("SIGHUP", gracefulShutdown);
}

process.on("uncaughtException", function (err) {
  var errMsg = err ? (err.message || String(err)) : "";
  var isAbort = errMsg.indexOf("Operation aborted") !== -1
    || errMsg.indexOf("AbortError") !== -1
    || (err && err.name === "AbortError");

  if (isAbort) {
    // A single session's SDK write was aborted (e.g. stream closed before
    // write completed). This is recoverable, so do NOT tear down the whole
    // daemon and kill every other session.
    try { console.error("[daemon] Suppressed AbortError (single-session failure):", errMsg); } catch (e) {}
    return;
  }

  // EIO/EPIPE on stdout/stderr when parent process (dev mode CLI) dies.
  // Not fatal for the daemon itself.
  var isIOError = errMsg.indexOf("EIO") !== -1 || errMsg.indexOf("EPIPE") !== -1;
  if (isIOError) {
    return;
  }

  console.error("[daemon] Uncaught exception:", err);
  writeCrashInfo({
    reason: err ? (err.stack || err.message || String(err)) : "unknown",
    pid: process.pid,
    time: Date.now(),
  });
  gracefulShutdown();
});

process.on("unhandledRejection", function (reason) {
  var errMsg = reason ? (reason.message || String(reason)) : "";
  var isAbort = errMsg.indexOf("Operation aborted") !== -1
    || errMsg.indexOf("AbortError") !== -1
    || (reason && reason.name === "AbortError");

  if (isAbort) {
    console.error("[daemon] Suppressed unhandled rejection (AbortError):", errMsg);
    return;
  }

  console.error("[daemon] Unhandled rejection:", reason);
});
