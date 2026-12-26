"use strict";

// vendor-update-service.js - runs the vendor CLI updater (lib/yoke/vendor-cli-update.js)
// for every account a console session can run as. Without per-user OS
// isolation that is the daemon's own account. With it, each mapped account has
// its own install and settings, so each gets its own updater: its decision is
// read from that account's home, `claude --version` and `claude update` run as
// that account (os-users asUser), one run at a time per account, and only while
// that account's sessions are idle. Records and status carry the account.

var childProcess = require("child_process");
var yoke = require("./yoke");
var osUsersLib = require("./os-users");
var buildUserEnv = require("./build-user-env").buildUserEnv;
var offer = require("./build-update-offer");

var vendorUpdates = yoke.vendorUpdates;
var DAEMON_KEY = "";
var FIRST_RUN_DELAY_MS = 5000;
var RESOLVE_TIMEOUT_MS = 8000;

// Runs inside the mapped account's own process, so `which` sees that account's
// PATH and the candidate locations are under that account's home.
var RESOLVE_SCRIPT = "var r=require(process.argv[1]).resolveClaudeBinaryPath();if(r)process.stdout.write(r)";
var CLAUDE_BINARY_MODULE = require.resolve("./yoke/claude-binary");

/**
 * @param {object} options
 * @param {function(): boolean} options.osUsers  per-user OS isolation is on
 * @param {function(): string[]} options.linuxUsers  the mapped accounts
 * @param {function(string): ?string} options.ownerLinuxUser  a session owner id's account
 * @param {function(): Array} options.projects  [{slug, sm}] as collectInterruptions reads
 * @param {string} options.recordFile
 * @param {number} [options.intervalMs]
 * @param {number} [options.firstRunDelayMs]
 * @param {function(string)} [options.log]
 * @param {function(): ?object} options.resolveCodex  the Codex resolution ({version})
 * @param {object} [options.deps]  seams for tests: resolveOsUserInfo, asUser,
 *   buildUserEnv, execFile, execFileSync, resolveClaudeBinaryPath
 */
function createVendorUpdateService(options) {
  var o = options;
  var log = o.log || function () {};
  var deps = Object.assign({
    resolveOsUserInfo: osUsersLib.resolveOsUserInfo,
    asUser: osUsersLib.asUser,
    buildUserEnv: buildUserEnv,
    execFile: childProcess.execFile,
    execFileSync: childProcess.execFileSync,
    resolveClaudeBinaryPath: yoke.resolveClaudeBinaryPath,
  }, o.deps);
  var intervalMs = o.intervalMs >= vendorUpdates.MIN_INTERVAL_MS ? o.intervalMs : vendorUpdates.DEFAULT_INTERVAL_MS;

  var accounts = new Map(); // key -> { updater, info }
  var firstTimer = null;
  var intervalTimer = null;

  // The account a session runs as: its owner's mapped account in os-users
  // mode, otherwise the daemon's own (null).
  function accountOfSession(session) {
    if (!o.osUsers() || !session.ownerId) return null;
    return o.ownerLinuxUser(session.ownerId) || null;
  }

  function isBusyFor(account) {
    return offer.anyTurnActive(o.projects(), function (session) { return accountOfSession(session) === account; });
  }

  function execAsUser(info) {
    return function (file, args, opts, cb) {
      var spec;
      try {
        // Ordinary end: an update ended hard can leave a half-written installation.
        spec = deps.asUser(info, file, args, Object.assign({ killSignal: "SIGTERM" }, opts, { cwd: info.home }));
      } catch (e) {
        // A refused spawn (account gone, groups unavailable) is a failed run.
        cb(e, "", "");
        return null;
      }
      return deps.execFile(spec.command, spec.args, spec.options, cb);
    };
  }

  function resolveBinaryAsUser(info) {
    return function () {
      try {
        var spec = deps.asUser(info, process.execPath, ["-e", RESOLVE_SCRIPT, CLAUDE_BINARY_MODULE],
          { cwd: info.home, encoding: "utf8", timeout: RESOLVE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
        var out = String(deps.execFileSync(spec.command, spec.args, spec.options)).trim();
        return out || null;
      } catch (e) {
        log("Could not look up Claude Code for " + info.user + ": " + (e && e.message));
        return null;
      }
    };
  }

  function createDaemonAccount() {
    return {
      info: null,
      updater: vendorUpdates.createVendorUpdater({
        account: null,
        resolveBinary: deps.resolveClaudeBinaryPath,
        isBusy: function () { return isBusyFor(null); },
        recordFile: o.recordFile,
        log: log,
      }),
    };
  }

  function createMappedAccount(info) {
    return {
      info: info,
      updater: vendorUpdates.createVendorUpdater({
        account: info.user,
        resolveBinary: resolveBinaryAsUser(info),
        isBusy: function () { return isBusyFor(info.user); },
        recordFile: o.recordFile,
        env: deps.buildUserEnv(info),
        home: info.home,
        execFile: execAsUser(info),
        log: log,
      }),
    };
  }

  function sameIdentity(a, b) {
    return a.uid === b.uid && a.gid === b.gid && a.home === b.home;
  }

  // Brings the account set in line with the mapping: the daemon's account
  // always, mapped accounts only while os-users mode is on.
  function syncAccounts() {
    if (!accounts.has(DAEMON_KEY)) {
      var d = createDaemonAccount();
      accounts.set(DAEMON_KEY, d);
      d.updater.prime().catch(function (e) { log("Claude Code version lookup failed: " + (e && e.message)); });
    }
    var wanted = o.osUsers() ? o.linuxUsers().filter(Boolean) : [];
    accounts.forEach(function (acct, key) {
      if (key !== DAEMON_KEY && wanted.indexOf(key) === -1) {
        acct.updater.stop();
        accounts.delete(key);
      }
    });
    wanted.forEach(function (name) {
      var info;
      try {
        info = deps.resolveOsUserInfo(name);
      } catch (e) {
        log("Skipping Claude Code updates for " + name + ": " + (e && e.message));
        return;
      }
      var existing = accounts.get(name);
      if (existing && sameIdentity(existing.info, info)) return;
      if (existing) existing.updater.stop();
      var created = createMappedAccount(info);
      accounts.set(name, created);
      created.updater.prime().catch(function (e) { log("Claude Code version lookup failed for " + name + ": " + (e && e.message)); });
    });
  }

  /**
   * One check across every account, each single-flight in its own updater and
   * each gated on its own sessions.
   * @param {string} trigger
   * @returns {Promise<object[]>} the record of each account's run
   */
  function tick(trigger) {
    syncAccounts();
    var runs = [];
    accounts.forEach(function (acct) {
      runs.push(acct.updater.run(trigger).catch(function (e) {
        log("Claude Code update check failed: " + (e && e.message));
        return null;
      }));
    });
    return Promise.all(runs);
  }

  function start() {
    syncAccounts();
    firstTimer = setTimeout(function () { tick("start"); }, o.firstRunDelayMs !== undefined ? o.firstRunDelayMs : FIRST_RUN_DELAY_MS);
    intervalTimer = setInterval(function () { tick("schedule"); }, intervalMs);
    [firstTimer, intervalTimer].forEach(function (t) { if (t.unref) t.unref(); });
  }

  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    firstTimer = intervalTimer = null;
    accounts.forEach(function (acct) { acct.updater.stop(); });
  }

  /** Full status of one vendor for one account (null: the daemon's own). */
  function statusFor(vendorId, account) {
    if (vendorId === "claude") {
      var acct = accounts.get(account || DAEMON_KEY);
      return acct ? acct.updater.status() : null;
    }
    // Codex does not run under per-user OS isolation, so only the daemon's own
    // account has a Codex to report.
    if (vendorId === "codex" && !account) return vendorUpdates.codexStatus(o.resolveCodex);
    return null;
  }

  /** Everything, for the daemon-user-only IPC read: every account, the records. */
  function report() {
    var claude = [];
    accounts.forEach(function (acct) { claude.push(acct.updater.status()); });
    return {
      claude: claude,
      codex: vendorUpdates.codexStatus(o.resolveCodex),
      recent: vendorUpdates.readRecords(o.recordFile, 20),
    };
  }

  return { start: start, stop: stop, tick: tick, statusFor: statusFor, report: report };
}

module.exports = { createVendorUpdateService: createVendorUpdateService };
