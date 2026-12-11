var fs = require("fs");
var path = require("path");
var os = require("os");
var net = require("net");
var execFileSync = require("child_process").execFileSync;
var { readConsoleEnv } = require("./env-compat");
var { migrateRc, RC_FILENAME } = require("./rc-migrate");
var { probeSocketDetail } = require("./ipc");
// store.js destructures CONFIG_DIR from this module at its own load time, so
// config.js must not require store.js eagerly: the require happens on first
// write (saveConfig and the save path below), after config.js has finished
// exporting.
var _store = null;

function isSafeSystemUserName(name) {
  return typeof name === "string" && /^[a-z_][a-z0-9_-]*[$]?$/.test(name);
}

// When running under sudo, resolve the real user's home directory
// so that ~/.clagentic/ points to the original user's data, not /root/.clagentic/
function getRealHome() {
  var sudoUser = process.env.SUDO_USER;
  if (sudoUser && sudoUser !== "root" && isSafeSystemUserName(sudoUser)) {
    // 1. Try getent passwd (works on most Linux, may fail with some NSS configs)
    try {
      var entry = execFileSync("getent", ["passwd", sudoUser], { encoding: "utf8", timeout: 3000 }).trim();
      var home = entry.split(":")[5];
      if (home && fs.existsSync(home)) return home;
    } catch (e) {}
    // 2. Direct path fallback (GCE, cloud VMs)
    var directHome = "/home/" + sudoUser;
    if (fs.existsSync(directHome)) return directHome;
    // 3. SUDO_USER's original HOME (some sudo configs preserve it)
    if (process.env.SUDO_HOME && fs.existsSync(process.env.SUDO_HOME)) return process.env.SUDO_HOME;
  }
  return os.homedir();
}

var REAL_HOME = getRealHome();

// Data dir: ~/.clagentic/console/  (prev: ~/.clagentic/ root → moved to console/ subdir by lr-12d0; prev: ~/.clay/ — migrated on first run)
// If CLAGENTIC_CONSOLE_CONFIG is set (daemon mode), derive the home from it.
// The un-scoped names are accepted for one release (see env-compat.js).
var _envHome = readConsoleEnv("CLAGENTIC_CONSOLE_HOME");
var _envConfig = _envHome ? undefined : readConsoleEnv("CLAGENTIC_CONSOLE_CONFIG");
var CLAGENTIC_HOME = _envHome
  || (_envConfig ? path.dirname(_envConfig) : null)
  || path.join(REAL_HOME, ".clagentic");

// One-time migration: copy ~/.clay/ → ~/.clagentic/ if clagentic dir absent
var OLD_CLAY_HOME = path.join(REAL_HOME, ".clay");
if (!fs.existsSync(CLAGENTIC_HOME) && fs.existsSync(OLD_CLAY_HOME)) {
  try {
    fs.cpSync(OLD_CLAY_HOME, CLAGENTIC_HOME, { recursive: true, preserveTimestamps: true });
    console.log("[config] Migrated " + OLD_CLAY_HOME + " → " + CLAGENTIC_HOME + " — ~/.clay/ can be deleted when verified");
  } catch (e) {
    console.error("[config] Migration failed:", e.message);
  }
}

// One-time migration: copy all Console data from ~/.clagentic/ root into
// ~/.clagentic/console/ if not yet done.
//
// Sentinel: console/.migrated marker file. Using sessions/ directory existence
// as the sentinel is wrong — partial earlier migrations (lr-5dca, lr-eb5a)
// created console/sessions/ before this full sweep ran, causing the sentinel
// to fire too early and leaving any sessions written after that point orphaned.
// A marker file written only at sweep completion is the correct pattern
// (same as how ~/.clay/ → ~/.clagentic/ worked: gated on destination absence).
//
// Skip-if-dest-exists for each entry so files already in console/ from
// earlier partial migrations are preserved.
var _consoleMigrated = path.join(CLAGENTIC_HOME, "console", ".migrated");
if (!fs.existsSync(_consoleMigrated) && fs.existsSync(CLAGENTIC_HOME)) {
  try {
    fs.mkdirSync(path.join(CLAGENTIC_HOME, "console"), { recursive: true });
    // cpSync cannot copy a dir into one of its own subdirs — iterate entries
    // individually and skip the console/ subdir itself to avoid recursion.
    var _rootEntries = fs.readdirSync(CLAGENTIC_HOME);
    for (var _ri = 0; _ri < _rootEntries.length; _ri++) {
      if (_rootEntries[_ri] === "console") continue;
      var _src = path.join(CLAGENTIC_HOME, _rootEntries[_ri]);
      var _dst = path.join(CLAGENTIC_HOME, "console", _rootEntries[_ri]);
      if (!fs.existsSync(_dst)) {
        try { fs.cpSync(_src, _dst, { recursive: true, preserveTimestamps: true }); } catch (_ce) {}
      }
    }
    // Write sentinel only after the sweep completes so a crash mid-sweep
    // causes a retry on next start rather than silently leaving data behind.
    fs.writeFileSync(_consoleMigrated, "");
    console.log("[config] Migrated ~/.clagentic/ → ~/.clagentic/console/ — root files can be cleaned up when verified");
  } catch (e) {
    console.error("[config] Migration to console/ subdir failed:", e.message);
  }
}

var CONSOLE_DIR = path.join(CLAGENTIC_HOME, "console");
var CONFIG_DIR = CONSOLE_DIR;
var EXTERNAL_TRIGGERS_DIR = path.join(CONFIG_DIR, "external-triggers");
var OLD_EXTERNAL_TRIGGERS_DIR = path.join(CLAGENTIC_HOME, "external-triggers");
var OLD_CLAYRC = path.join(REAL_HOME, ".clayrc");
// Recent-projects file. Kept beside daemon.json under the console data dir
// (not ~/.config/clagentic/console/) so it follows CLAGENTIC_CONSOLE_HOME and
// lives with the rest of this product's state, which already sits in CONFIG_DIR.
var RC_PATH = path.join(CONFIG_DIR, RC_FILENAME);
// One-time COPY from the old home-directory dotfiles; the originals are never touched.
migrateRc({
  rcPath: RC_PATH,
  legacyPaths: [path.join(REAL_HOME, ".clagentic-rc"), OLD_CLAYRC],
});
var CRASH_INFO_PATH = path.join(CONFIG_DIR, "crash.json");
var OLD_CRASH_INFO_PATH = path.join(CLAGENTIC_HOME, "crash.json");

// Dev mode uses separate daemon files so dev and prod can run simultaneously
var _devMode = !!readConsoleEnv("CLAGENTIC_CONSOLE_DEV");

function configPath() {
  return path.join(CONFIG_DIR, _devMode ? "daemon-dev.json" : "daemon.json");
}

// Path used before lr-12d0 moved CONFIG_DIR to console/ (was CLAGENTIC_HOME root).
function oldConfigPath() {
  return path.join(CLAGENTIC_HOME, _devMode ? "daemon-dev.json" : "daemon.json");
}

function windowsPipePath(devMode) {
  return "\\\\.\\pipe\\" + (devMode ? "clagentic-console-daemon-dev" : "clagentic-console-daemon");
}

function socketPath() {
  if (process.platform === "win32") {
    return windowsPipePath(_devMode);
  }
  return path.join(CONFIG_DIR, _devMode ? "daemon-dev.sock" : "daemon.sock");
}

// Path used by pre-lr-12d0 daemons (before CONFIG_DIR moved to console/).
// Only meaningful on Unix — Windows named pipes were unchanged.
function oldSocketPath() {
  if (process.platform === "win32") return null;
  return path.join(CLAGENTIC_HOME, _devMode ? "daemon-dev.sock" : "daemon.sock");
}

function logPath() {
  return path.join(CONFIG_DIR, _devMode ? "daemon-dev.log" : "daemon.log");
}

// Path used by pre-lr-12d0 daemons (before CONFIG_DIR moved to console/).
function oldLogPath() {
  return path.join(CLAGENTIC_HOME, _devMode ? "daemon-dev.log" : "daemon.log");
}

function chmodSafe(filePath, mode) {
  if (process.platform === "win32") return;
  try { fs.chmodSync(filePath, mode); } catch (e) {}
}

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  chmodSafe(CONFIG_DIR, 0o700);
  // One-time migrations: copy Console-owned runtime files to console/ subdir.
  // Rules: copy-not-rename (rollback safety), never overwrite newer dest,
  // non-fatal on permission errors, skip when CLAGENTIC_HOME is custom.
  if (!readConsoleEnv("CLAGENTIC_CONSOLE_HOME")) {
    // daemon.log / daemon-dev.log
    var oldLog = oldLogPath();
    var newLog = logPath();
    if (fs.existsSync(oldLog) && !fs.existsSync(newLog)) {
      try {
        fs.copyFileSync(oldLog, newLog);
        console.warn("[config] Migrated " + oldLog + " → " + newLog);
      } catch (e) {
        console.error("[config] Migration of daemon log failed (non-fatal):", e.message);
      }
    }
    // crash.json
    if (fs.existsSync(OLD_CRASH_INFO_PATH) && !fs.existsSync(CRASH_INFO_PATH)) {
      try {
        fs.copyFileSync(OLD_CRASH_INFO_PATH, CRASH_INFO_PATH);
        try { fs.chmodSync(CRASH_INFO_PATH, 0o600); } catch (_) {}
        console.warn("[config] Migrated crash.json → " + CRASH_INFO_PATH);
      } catch (e) {
        console.error("[config] Migration of crash.json failed (non-fatal):", e.message);
      }
    }
    // external-triggers/
    // Use lstatSync (not existsSync) so a pre-existing symlink at the old path is
    // detected and skipped — we only act on a real directory.
    var _oldTriggersIsRealDir = false;
    try {
      var _oldStat = fs.lstatSync(OLD_EXTERNAL_TRIGGERS_DIR);
      _oldTriggersIsRealDir = _oldStat.isDirectory() && !_oldStat.isSymbolicLink();
    } catch (_) {}
    if (_oldTriggersIsRealDir) {
      if (!fs.existsSync(EXTERNAL_TRIGGERS_DIR)) {
        // Case 1: new dir absent — simple copy (existing behavior).
        try {
          fs.cpSync(OLD_EXTERNAL_TRIGGERS_DIR, EXTERNAL_TRIGGERS_DIR, { recursive: true });
          console.warn("[config] Migrated external-triggers/ → " + EXTERNAL_TRIGGERS_DIR);
        } catch (e) {
          console.error("[config] Migration of external-triggers/ failed (non-fatal):", e.message);
        }
      } else {
        // Case 2: both old and new exist — merge .json files from old that are not
        // already present in new (by filename), then replace the old dir with a
        // symlink → EXTERNAL_TRIGGERS_DIR so stale writers (e.g. an un-updated relay
        // binary still writing to the old root path) are silently redirected.
        try {
          // Merge top-level .json files.
          var _oldFiles = fs.readdirSync(OLD_EXTERNAL_TRIGGERS_DIR);
          for (var _oi = 0; _oi < _oldFiles.length; _oi++) {
            var _oldFile = _oldFiles[_oi];
            if (_oldFile === "processed") continue; // handled separately below
            if (path.extname(_oldFile) !== ".json") continue;
            var _oldFilePath = path.join(OLD_EXTERNAL_TRIGGERS_DIR, _oldFile);
            var _newFilePath = path.join(EXTERNAL_TRIGGERS_DIR, _oldFile);
            if (!fs.existsSync(_newFilePath)) {
              try {
                fs.copyFileSync(_oldFilePath, _newFilePath);
                console.warn("[config] Merged external-triggers/" + _oldFile + " → " + _newFilePath);
              } catch (_ce) {
                console.error("[config] Merge of " + _oldFile + " failed (non-fatal):", _ce.message);
              }
            }
          }
          // Merge processed/ subdir files.
          var _oldProcessedDir = path.join(OLD_EXTERNAL_TRIGGERS_DIR, "processed");
          var _newProcessedDir = path.join(EXTERNAL_TRIGGERS_DIR, "processed");
          if (fs.existsSync(_oldProcessedDir)) {
            try { fs.mkdirSync(_newProcessedDir, { recursive: true }); } catch (_) {}
            var _oldProcessed = fs.readdirSync(_oldProcessedDir);
            for (var _pi = 0; _pi < _oldProcessed.length; _pi++) {
              var _pf = _oldProcessed[_pi];
              if (path.extname(_pf) !== ".json") continue;
              var _oldPfPath = path.join(_oldProcessedDir, _pf);
              var _newPfPath = path.join(_newProcessedDir, _pf);
              if (!fs.existsSync(_newPfPath)) {
                try {
                  fs.copyFileSync(_oldPfPath, _newPfPath);
                  console.warn("[config] Merged external-triggers/processed/" + _pf + " → " + _newPfPath);
                } catch (_ce2) {
                  console.error("[config] Merge of processed/" + _pf + " failed (non-fatal):", _ce2.message);
                }
              }
            }
          }
          // Replace old dir with a symlink → EXTERNAL_TRIGGERS_DIR. Rename to a temp
          // name first, create the symlink, then remove the temp. Non-fatal: on any
          // failure we best-effort restore the original name and leave for manual cleanup.
          var _oldTriggersTmp = OLD_EXTERNAL_TRIGGERS_DIR + ".migration-tmp";
          try {
            fs.renameSync(OLD_EXTERNAL_TRIGGERS_DIR, _oldTriggersTmp);
            fs.symlinkSync(EXTERNAL_TRIGGERS_DIR, OLD_EXTERNAL_TRIGGERS_DIR);
            fs.rmSync(_oldTriggersTmp, { recursive: true, force: true });
            console.warn("[config] Replaced " + OLD_EXTERNAL_TRIGGERS_DIR + " with symlink → " + EXTERNAL_TRIGGERS_DIR);
          } catch (_se) {
            console.error("[config] Symlink replacement of external-triggers/ failed (non-fatal):", _se.message);
            try {
              if (!fs.existsSync(OLD_EXTERNAL_TRIGGERS_DIR)) {
                fs.renameSync(_oldTriggersTmp, OLD_EXTERNAL_TRIGGERS_DIR);
              }
            } catch (_re) {}
          }
        } catch (e) {
          console.error("[config] Migration merge of external-triggers/ failed (non-fatal):", e.message);
        }
      }
    }
    // daemon.json / daemon-dev.json (lr-eb5a: moved into console/)
    var oldCfg = oldConfigPath();
    var newCfg = configPath();
    if (fs.existsSync(oldCfg) && !fs.existsSync(newCfg)) {
      try {
        fs.copyFileSync(oldCfg, newCfg);
        try { fs.chmodSync(newCfg, 0o600); } catch (_) {}
        console.warn("[config] Migrated " + oldCfg + " → " + newCfg);
      } catch (e) {
        console.error("[config] Migration of daemon.json failed (non-fatal):", e.message);
      }
    }
  }

  // Guard stale old socket cleanup: only unlink when the old-path daemon is
  // dead. If a live pre-1.5 daemon is still on that path we must not yank its
  // socket out from under it — warn instead so the operator can shut it down
  // cleanly. (lr-6ed3)
  //
  // checkOldDaemon() is async; we use a fire-and-forget approach here because
  // ensureConfigDir() is sync in several call sites. The probe resolves quickly
  // (connect or 1 s timeout) and the unlink/warn runs as a microtask.
  if (process.platform !== "win32") {
    var oldSock = oldSocketPath();
    if (oldSock && fs.existsSync(oldSock)) {
      checkOldDaemon().then(function (result) {
        if (!result) return; // Windows guard inside checkOldDaemon()
        if (result.denied) {
          console.warn("[config] " + result.denied + " Old socket not removed.");
        } else if (result.unresponsive) {
          console.warn("[config] " + result.unresponsive);
        } else if (result.alive) {
          // A live pre-1.5 daemon is still using this socket — leave it alone.
          console.warn("[config] Pre-1.5 daemon is still running at " + oldSock + " — socket not removed. Run clagentic-console --shutdown to stop it.");
        } else {
          try {
            fs.unlinkSync(oldSock);
            console.warn("[config] Removed stale pre-1.5 socket at " + oldSock + " (moved to " + socketPath() + ")");
          } catch (e) {
            console.warn("[config] Could not remove stale socket at " + oldSock + ": " + e.message);
          }
        }
      });
    }
  }
}

/**
 * Check whether a pre-1.5 daemon is still live on the old socket path.
 *
 * Returns a Promise resolving to:
 *   { alive: true,  sockPath: <oldSocketPath> }  — live old daemon listening
 *   { alive: false, sockPath: <oldSocketPath> }  — old socket file absent or dead
 *   { alive: false, denied: <reason>, ... }       — the connect was denied
 *                                                   (EPERM/EACCES): unknown, so
 *                                                   a caller must not unlink,
 *                                                   clear or start anything
 *   { alive: false, unresponsive: <reason>, ... } — the connect timed out or
 *                                                   errored: unknown, so a
 *                                                   caller unlinks nothing and
 *                                                   claims nothing (neither
 *                                                   "gone" nor "alive"). A
 *                                                   starting caller carries on
 *                                                   to its own port check,
 *                                                   which stops a start over a
 *                                                   held port. Unlike denied,
 *                                                   it does not stop the start
 *   null                                          — Windows (old path unchanged, skip)
 * state is the probe state (absent, refused, alive, timeout, error, denied);
 * denied and unresponsive are null on every other result.
 *
 * Only absent or refused proves the old daemon gone. Caller is responsible for
 * acting on the result (shutdown + wait, or unlink).
 */
function checkOldDaemon() {
  if (process.platform === "win32") return Promise.resolve(null);
  var oldSock = oldSocketPath();
  if (!oldSock) return Promise.resolve(null);
  if (!fs.existsSync(oldSock)) {
    return Promise.resolve({ alive: false, denied: null, unresponsive: null, state: "absent", sockPath: oldSock });
  }

  return probeSocketDetail(oldSock, 1000).then(function (probe) {
    var unresponsive = classifyDaemonState(false, probe.state) === "unresponsive";
    return {
      alive: probe.state === "alive",
      denied: probe.state === "denied" ? daemonDeniedReason(probe.code, oldSock) : null,
      unresponsive: unresponsive ? oldDaemonUnresponsiveReason(probe, oldSock) : null,
      state: probe.state,
      sockPath: oldSock,
    };
  });
}

// The one text every caller prints for a legacy socket that did not answer, so
// a session is never told "no running daemon" about a state it does not know.
function oldDaemonUnresponsiveReason(probe, sockPath) {
  var how = probe.state === "timeout" ? "timed out" : "failed (" + (probe.code || "unknown error") + ")";
  return "pre-1.5 daemon socket " + sockPath + " did not answer: the connect " + how +
    ". Its state is unknown, so the socket is left in place.";
}

// Server-wide copies of settings that are now per-user (or gone). An older
// daemon.json may still hold them; they are dropped on read so nothing reads
// them and the next save does not write them back.
var REMOVED_CONFIG_KEYS = ["chatLayout", "themeMode", "themeBrand", "toolPalettes", "autoContinueOnRateLimit"];

function dropRemovedConfigKeys(config) {
  if (config && typeof config === "object") {
    REMOVED_CONFIG_KEYS.forEach(function (key) { delete config[key]; });
  }
  return config;
}

function loadConfig() {
  try {
    var data = fs.readFileSync(configPath(), "utf8");
    return dropRemovedConfigKeys(JSON.parse(data));
  } catch (e) {
    return null;
  }
}

function saveConfig(config) {
  // Async atomic write through store.js (queued per path, 0o600). Fire-and-forget.
  // The daemon.json path varies by dev mode, so we use writeJsonAt with the full path.
  ensureConfigDir();
  if (!_store) _store = require("./store");
  _store.writeJsonAt(configPath(), config).catch(function (err) {
    process.stderr.write("[config] saveConfig failed: " + (err && err.message ? err.message : err) + "\n");
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

// Stale config is only proven when the pid is not visible AND the socket
// refuses or is absent. A pid kill(pid, 0) cannot see is not proof of death
// (a sandboxed shell has its own pid namespace), and a timeout or other
// connect error says nothing about whether a daemon is there.
function isStaleDaemonState(pidVisible, socketState) {
  return !pidVisible && (socketState === "refused" || socketState === "absent");
}

// Side-effect-free daemon state, so a caller can decide on its own whether to
// clear. Resolves one of:
//   "none"         - no config or no pid recorded
//   "alive"        - the socket answers
//   "stale"        - proven stale (see isStaleDaemonState)
//   "unresponsive" - the socket timed out or errored: unknown, touch nothing
//   "denied"       - the connect was denied (EPERM/EACCES): this caller may not
//                    reach the socket, so nothing is known about the daemon;
//                    touch nothing
//   "down"         - not answering but not proven stale (pid still visible)
function classifyDaemonState(pidVisible, socketState) {
  if (socketState === "alive") return "alive";
  if (socketState === "denied") return "denied";
  if (isStaleDaemonState(pidVisible, socketState)) return "stale";
  if (socketState === "timeout" || socketState === "error") return "unresponsive";
  return "down";
}

// The CLI entry points clear the config for "stale" and for "down": in both the
// socket refused or was absent, so a visible pid alone never decides.
// "unresponsive" is excluded: a timeout proves nothing.
function shouldClearConfigForState(state) {
  return state === "stale" || state === "down";
}

// The one text every caller prints for a denied socket connect, so a session
// that cannot reach the daemon is never told "no running daemon".
function daemonDeniedReason(code, sockPath) {
  return "daemon socket connect denied (" + (code || "EPERM/EACCES") + "): this session is not permitted to connect to " +
    (sockPath || socketPath()) + "; the daemon may be running. Config and socket left unchanged.";
}

// The state plus the connect errno behind it: { state, code }.
function daemonProbeAsync(config) {
  if (!config || !config.pid) return Promise.resolve({ state: "none", code: null });
  var pidVisible = isPidAlive(config.pid);
  return probeSocketDetail(socketPath(), 1000).then(function (probe) {
    return { state: classifyDaemonState(pidVisible, probe.state), code: probe.code };
  });
}

function daemonStateAsync(config) {
  return daemonProbeAsync(config).then(function (probe) { return probe.state; });
}

// Liveness is the socket answering. Resolves { alive, denied }: denied is the
// reason text when the connect was denied, else null. A denial is neither alive
// nor stale, so nothing is cleared.
function daemonAccessAsync(config) {
  return daemonProbeAsync(config).then(function (probe) {
    if (probe.state === "stale") clearStaleConfig();
    return {
      alive: probe.state === "alive",
      denied: probe.state === "denied" ? daemonDeniedReason(probe.code) : null,
    };
  });
}

function isDaemonAliveAsync(config) {
  return daemonAccessAsync(config).then(function (access) { return access.alive; });
}

function generateSlug(projectPath, existingSlugs) {
  var base = path.basename(projectPath).toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (!base) base = "project";
  if (!existingSlugs || existingSlugs.indexOf(base) === -1) return base;
  for (var i = 2; i < 100; i++) {
    var candidate = base + "-" + i;
    if (existingSlugs.indexOf(candidate) === -1) return candidate;
  }
  return base + "-" + Date.now();
}

function clearStaleConfig() {
  // Clear pid from config instead of deleting the file (preserves project settings).
  // Write via store.js (async, queued, 0o600). Fire-and-forget.
  try {
    var data = fs.readFileSync(configPath(), "utf8");
    var cfg = JSON.parse(data);
    cfg.pid = null;
    if (!_store) _store = require("./store");
    _store.writeJsonAt(configPath(), cfg).catch(function () {});
  } catch (e) {}
  if (process.platform !== "win32") {
    try { fs.unlinkSync(socketPath()); } catch (e) {}
  }
}

// --- Crash info ---

function crashInfoPath() {
  return CRASH_INFO_PATH;
}

function writeCrashInfo(info) {
  try {
    ensureConfigDir();
    fs.writeFileSync(CRASH_INFO_PATH, JSON.stringify(info));
  } catch (e) {}
}

function readCrashInfo() {
  try {
    var data = fs.readFileSync(CRASH_INFO_PATH, "utf8");
    return JSON.parse(data);
  } catch (e) {
    return null;
  }
}

function clearCrashInfo() {
  try { fs.unlinkSync(CRASH_INFO_PATH); } catch (e) {}
}

// --- recent projects persistence (RC_PATH) ---

function loadClayrc() {
  try {
    var data = fs.readFileSync(RC_PATH, "utf8");
    return JSON.parse(data);
  } catch (e) {
    return { recentProjects: [] };
  }
}

function saveClayrc(rc) {
  var tmpPath = RC_PATH + ".tmp";
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tmpPath, JSON.stringify(rc, null, 2) + "\n");
  fs.renameSync(tmpPath, RC_PATH);
}

/**
 * Update the recent-projects file with the current project list from daemon config.
 * Merges with existing entries (preserves addedAt, updates lastUsed).
 */
function syncClayrc(projects) {
  var rc = loadClayrc();
  var existing = rc.recentProjects || [];

  // Build a map by path for quick lookup
  var byPath = {};
  for (var i = 0; i < existing.length; i++) {
    byPath[existing[i].path] = existing[i];
  }

  // Update/add current projects
  for (var j = 0; j < projects.length; j++) {
    var p = projects[j];
    if (byPath[p.path]) {
      // Update existing entry
      byPath[p.path].slug = p.slug;
      byPath[p.path].lastUsed = Date.now();
      if (p.title) byPath[p.path].title = p.title;
      else if ("title" in p) delete byPath[p.path].title;
      if (p.icon) byPath[p.path].icon = p.icon;
      else if ("icon" in p) delete byPath[p.path].icon;
    } else {
      // New entry
      byPath[p.path] = {
        path: p.path,
        slug: p.slug,
        title: p.title || undefined,
        icon: p.icon || undefined,
        addedAt: p.addedAt || Date.now(),
        lastUsed: Date.now(),
      };
    }
  }

  // Active projects first, preserving config order (user's drag-and-drop order),
  // then inactive recent projects sorted by lastUsed descending
  var activePaths = {};
  var ordered = [];
  for (var k = 0; k < projects.length; k++) {
    activePaths[projects[k].path] = true;
    if (byPath[projects[k].path]) ordered.push(byPath[projects[k].path]);
  }
  var inactive = [];
  var paths = Object.keys(byPath);
  for (var m = 0; m < paths.length; m++) {
    if (!activePaths[paths[m]]) inactive.push(byPath[paths[m]]);
  }
  inactive.sort(function (a, b) { return (b.lastUsed || 0) - (a.lastUsed || 0); });
  var all = ordered.concat(inactive);

  // Keep at most 20 recent projects
  rc.recentProjects = all.slice(0, 20);
  saveClayrc(rc);
}

function removeFromClayrc(projectPath) {
  var rc = loadClayrc();
  var before = (rc.recentProjects || []).length;
  rc.recentProjects = (rc.recentProjects || []).filter(function (p) {
    return p.path !== projectPath;
  });
  if (rc.recentProjects.length !== before) saveClayrc(rc);
}

module.exports = {
  CONFIG_DIR: CONFIG_DIR,
  CLAGENTIC_HOME: CLAGENTIC_HOME,
  EXTERNAL_TRIGGERS_DIR: EXTERNAL_TRIGGERS_DIR,
  configPath: configPath,
  socketPath: socketPath,
  windowsPipePath: windowsPipePath,
  RC_PATH: RC_PATH,
  oldSocketPath: oldSocketPath,
  logPath: logPath,
  ensureConfigDir: ensureConfigDir,
  loadConfig: loadConfig,
  dropRemovedConfigKeys: dropRemovedConfigKeys,
  REMOVED_CONFIG_KEYS: REMOVED_CONFIG_KEYS,
  saveConfig: saveConfig,
  isPidAlive: isPidAlive,
  isDaemonAliveAsync: isDaemonAliveAsync,
  isStaleDaemonState: isStaleDaemonState,
  daemonStateAsync: daemonStateAsync,
  daemonProbeAsync: daemonProbeAsync,
  daemonAccessAsync: daemonAccessAsync,
  daemonDeniedReason: daemonDeniedReason,
  classifyDaemonState: classifyDaemonState,
  shouldClearConfigForState: shouldClearConfigForState,
  checkOldDaemon: checkOldDaemon,
  generateSlug: generateSlug,
  clearStaleConfig: clearStaleConfig,
  crashInfoPath: crashInfoPath,
  writeCrashInfo: writeCrashInfo,
  readCrashInfo: readCrashInfo,
  clearCrashInfo: clearCrashInfo,
  loadClayrc: loadClayrc,
  saveClayrc: saveClayrc,
  syncClayrc: syncClayrc,
  removeFromClayrc: removeFromClayrc,
  chmodSafe: chmodSafe,
  isDevMode: _devMode,
  REAL_HOME: REAL_HOME,
};

