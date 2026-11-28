"use strict";

// vendor-cli-update.js - keeps the user's Claude Code current the way a native
// install does. Claude Code's background updater is a component of its
// interactive UI; the console runs the CLI headless through the SDK, so that
// updater never starts. This module reads the user's own auto-update setting
// with the vendor's precedence and, when it allows, runs the vendor's own
// non-interactive updater (`<claude> update`) out of band.
//
// The console never changes the user's setting or channel, never installs a
// missing CLI, and never touches a running query: an update that is due while
// a turn is running waits for the next idle point. Every run is recorded.
//
// Codex has no in-binary updater, so only its version is reported.

var fs = require("fs");
var path = require("path");
var os = require("os");
var childProcess = require("child_process");
var versions = require("./codex-version");

var VENDOR_CLAUDE = "claude";
var VERSION_TIMEOUT_MS = 5000;
var UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
var DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
var MIN_INTERVAL_MS = 60 * 1000;
var IDLE_RETRY_MS = 30 * 1000;
var FIRST_RUN_DELAY_MS = 5000;
var REASON_MAX = 400;

function readJsonFile(file) {
  var text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return { value: null, problem: null };
    return { value: null, problem: file + ": " + (e && e.message) };
  }
  try {
    return { value: JSON.parse(text), problem: null };
  } catch (e) {
    return { value: null, problem: file + " is not valid JSON" };
  }
}

function isSet(value) {
  return typeof value === "string" ? value !== "" : value !== undefined && value !== null && value !== false;
}

/**
 * The user's Claude Code auto-update decision, read in the vendor's order:
 *   1. DISABLE_UPDATES in the environment: off.
 *   2. DISABLE_AUTOUPDATER in the environment, or in the `env` block of
 *      ~/.claude/settings.json: off.
 *   3. autoUpdates === false in ~/.claude.json: off, unless the install is
 *      native (installMethod "native") and autoUpdatesProtectedForNative is
 *      true, in which case the vendor still updates.
 *   4. Otherwise on.
 * The channel (autoUpdatesChannel) is left to `claude update`.
 *
 * @param {{env: ?object, home: ?string}} [options]
 * @returns {{enabled: boolean, reason: ?{source: string, name: string, text: string}, problems: string[]}}
 */
function readAutoUpdateDecision(options) {
  var opts = options || {};
  var env = opts.env || process.env;
  var home = opts.home || env.HOME || os.homedir();
  var problems = [];

  function off(source, name, text) {
    return { enabled: false, reason: { source: source, name: name, text: text }, problems: problems };
  }

  if (isSet(env.DISABLE_UPDATES)) return off("env", "DISABLE_UPDATES", "DISABLE_UPDATES is set in the daemon environment");
  if (isSet(env.DISABLE_AUTOUPDATER)) return off("env", "DISABLE_AUTOUPDATER", "DISABLE_AUTOUPDATER is set in the daemon environment");

  var settings = readJsonFile(path.join(home, ".claude", "settings.json"));
  if (settings.problem) problems.push(settings.problem);
  var envBlock = settings.value && typeof settings.value.env === "object" && settings.value.env ? settings.value.env : null;
  if (envBlock && isSet(envBlock.DISABLE_AUTOUPDATER)) {
    return off("settings", "DISABLE_AUTOUPDATER", "DISABLE_AUTOUPDATER is set in the env block of ~/.claude/settings.json");
  }

  var config = readJsonFile(path.join(home, ".claude.json"));
  if (config.problem) problems.push(config.problem);
  var cfg = config.value && typeof config.value === "object" ? config.value : {};
  if (cfg.autoUpdates === false) {
    var protectedNative = cfg.installMethod === "native" && cfg.autoUpdatesProtectedForNative === true;
    if (!protectedNative) return off("config", "autoUpdates", "autoUpdates is false in ~/.claude.json");
  }
  return { enabled: true, reason: null, problems: problems };
}

function clip(text) {
  var s = String(text || "").trim();
  return s.length > REASON_MAX ? s.slice(0, REASON_MAX - 3) + "..." : s;
}

function appendRecord(file, record, log) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch (e) {
    log("Could not write the update record to " + file + ": " + (e && e.message));
  }
}

/**
 * Reads the last `limit` records of the JSON-lines file, newest last. A line
 * that does not parse is skipped.
 */
function readRecords(file, limit) {
  var text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return [];
    throw e;
  }
  var out = [];
  text.split("\n").forEach(function (line) {
    if (!line) return;
    try { out.push(JSON.parse(line)); } catch (e) { /* a torn line is not a record */ }
  });
  return limit > 0 ? out.slice(-limit) : out;
}

/**
 * @param {object} options
 * @param {function(): ?string} options.resolveBinary  the binary the console runs
 * @param {function(): boolean} options.isBusy  true while any turn is running or
 *   waiting on an operator prompt
 * @param {string} options.recordFile  JSON-lines record, under the console home
 * @param {object} [options.env]
 * @param {string} [options.home]
 * @param {number} [options.firstRunDelayMs]  wait before the run at daemon start
 * @param {function(string)} [options.log]
 * @param {function(): number} [options.now]
 * @param {number} [options.intervalMs]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.idleRetryMs]
 * @param {function} [options.execFile]  child_process.execFile signature
 */
function createVendorUpdater(options) {
  var o = options;
  var env = o.env || process.env;
  var log = o.log || function () {};
  var now = o.now || Date.now;
  var execFile = o.execFile || childProcess.execFile;
  var timeoutMs = o.timeoutMs || UPDATE_TIMEOUT_MS;
  var intervalMs = o.intervalMs >= MIN_INTERVAL_MS ? o.intervalMs : DEFAULT_INTERVAL_MS;
  var idleRetryMs = o.idleRetryMs || IDLE_RETRY_MS;

  var inFlight = null;
  var retryTimer = null;
  var intervalTimer = null;
  var firstTimer = null;
  var state = {
    version: null,
    decision: { enabled: true, reason: null, problems: [] },
    deferredSince: null,
    lastRecord: null,
  };

  function iso() { return new Date(now()).toISOString(); }

  function readVersion(binary) {
    return new Promise(function (resolve) {
      execFile(binary, ["--version"], { timeout: VERSION_TIMEOUT_MS, env: env, windowsHide: true }, function (err, stdout) {
        var parsed = err ? null : versions.parseVersion(String(stdout || ""));
        resolve(parsed ? parsed.text : null);
      });
    });
  }

  function record(entry) {
    var rec = {
      time: iso(),
      vendor: VENDOR_CLAUDE,
      oldVersion: entry.oldVersion || null,
      newVersion: entry.newVersion || null,
      outcome: entry.outcome,
      reason: entry.reason || null,
      trigger: entry.trigger,
    };
    state.lastRecord = rec;
    appendRecord(o.recordFile, rec, log);
    log("Claude Code update " + rec.outcome + ": old " + (rec.oldVersion || "unknown") + ", new " +
      (rec.newVersion || "unknown") + (rec.reason ? ", " + rec.reason : "") + " (" + rec.trigger + ", " + rec.time + ")");
    return rec;
  }

  function clearRetry() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  function scheduleIdleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      run("idle-retry").catch(function (e) { log("Claude Code update check failed: " + (e && e.message)); });
    }, idleRetryMs);
    if (retryTimer.unref) retryTimer.unref();
  }

  async function doRun(trigger) {
    var decision = readAutoUpdateDecision({ env: env, home: o.home });
    state.decision = decision;
    var binary = o.resolveBinary();
    if (!decision.enabled) {
      state.deferredSince = null;
      clearRetry();
      if (binary) state.version = (await readVersion(binary)) || state.version;
      return record({ outcome: "skipped", reason: "updates off: " + decision.reason.text, trigger: trigger, oldVersion: state.version, newVersion: state.version });
    }
    if (!binary) {
      return record({ outcome: "skipped", reason: "Claude Code binary not found", trigger: trigger });
    }
    if (o.isBusy()) {
      // Reported once per wait, not once per retry.
      var first = state.deferredSince === null;
      if (first) {
        state.deferredSince = iso();
        record({ outcome: "skipped", reason: "a turn is running; update waits for the next idle point", trigger: trigger, oldVersion: state.version, newVersion: state.version });
      }
      scheduleIdleRetry();
      return state.lastRecord;
    }
    state.deferredSince = null;
    clearRetry();

    var oldVersion = await readVersion(binary);
    var failure = await new Promise(function (resolve) {
      // No shell: the binary path and the one argument go to the OS as given.
      execFile(binary, ["update"], { timeout: timeoutMs, env: env, windowsHide: true, maxBuffer: 1024 * 1024 }, function (err, stdout, stderr) {
        if (!err) return resolve(null);
        var detail = err.killed ? "timed out after " + timeoutMs + " ms" : (clip(stderr) || err.message);
        resolve(detail);
      });
    });
    var newVersion = await readVersion(binary);
    state.version = newVersion || oldVersion || state.version;
    if (failure) return record({ outcome: "failed", reason: clip(failure), trigger: trigger, oldVersion: oldVersion, newVersion: newVersion });
    var changed = !!(oldVersion && newVersion && oldVersion !== newVersion);
    return record({ outcome: changed ? "updated" : "current", trigger: trigger, oldVersion: oldVersion, newVersion: newVersion });
  }

  /**
   * Checks the setting and, when it allows and no turn is running, runs the
   * vendor updater. Single-flight: a call while a run is in progress returns
   * that run's result.
   * @param {string} [trigger]  start | schedule | idle-retry | manual
   * @returns {Promise<object>} the record of the run
   */
  function run(trigger) {
    if (inFlight) return inFlight;
    inFlight = doRun(trigger || "manual").finally(function () { inFlight = null; });
    return inFlight;
  }

  function status() {
    var d = state.decision;
    return {
      vendor: VENDOR_CLAUDE,
      version: state.version,
      updates: { enabled: d.enabled, reason: d.reason ? d.reason.text : null, source: d.reason ? d.reason.source : null },
      pending: state.deferredSince ? { deferred: true, since: state.deferredSince, reason: "a turn is running" } : { deferred: false },
      lastRecord: state.lastRecord,
      recordFile: o.recordFile,
    };
  }

  function start() {
    // The version in use is known before the first run, so the status surface
    // never reads empty while the first update check waits its delay.
    var binary = o.resolveBinary();
    if (binary) {
      readVersion(binary).then(function (v) { if (v && !state.version) state.version = v; });
    }
    firstTimer = setTimeout(function () {
      run("start").catch(function (e) { log("Claude Code update check failed: " + (e && e.message)); });
    }, o.firstRunDelayMs !== undefined ? o.firstRunDelayMs : FIRST_RUN_DELAY_MS);
    intervalTimer = setInterval(function () {
      run("schedule").catch(function (e) { log("Claude Code update check failed: " + (e && e.message)); });
    }, intervalMs);
    [firstTimer, intervalTimer].forEach(function (t) { if (t.unref) t.unref(); });
  }

  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    clearRetry();
    firstTimer = intervalTimer = null;
  }

  return { run: run, status: status, start: start, stop: stop, readVersion: readVersion };
}

/**
 * Codex status: the version in use. No update is applied or reported pending:
 * the app-server has no updater and no release check is used.
 * @param {function(): {version: ?string, path: ?string}} resolve
 */
function codexStatus(resolve) {
  var r = resolve() || {};
  return { vendor: "codex", version: r.version || null, updates: null, pending: null };
}

// The daemon's updater, so surfaces that build messages can read its status
// without a reference threaded through every layer.
var current = null;
var currentCodexResolve = null;

function setCurrent(updater, codexResolve) {
  current = updater;
  currentCodexResolve = codexResolve || null;
}

/** Status for a vendor id, or null when no updater runs (or the vendor has none). */
function statusFor(vendorId) {
  if (!current) return null;
  if (vendorId === VENDOR_CLAUDE) return current.status();
  if (vendorId === "codex" && currentCodexResolve) return codexStatus(currentCodexResolve);
  return null;
}

module.exports = {
  readAutoUpdateDecision: readAutoUpdateDecision,
  createVendorUpdater: createVendorUpdater,
  readRecords: readRecords,
  codexStatus: codexStatus,
  setCurrent: setCurrent,
  statusFor: statusFor,
  DEFAULT_INTERVAL_MS: DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS: MIN_INTERVAL_MS,
};
