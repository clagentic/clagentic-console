var fs = require("fs");
var path = require("path");
var { createSessionInput, settle, RESULT } = require("./session-input");

// How long (ms) to keep processed trigger files before pruning on startup.
var PROCESSED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (processed/ and expired/)
// Default grace period before an unprocessed trigger is moved to expired/.
var DEFAULT_UNPROCESSED_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
var CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000; // future createdAt beyond this is ignored
var POLL_INTERVAL_MS = 30 * 1000;      // 30 s backstop scan
var WATCHER_REARM_INTERVAL_MS = 5 * 60 * 1000; // 5 min inotify rebind
var MAX_FILE_NAME_BYTES = 255;
var MAX_LOG_VALUE_CHARS = 500;
var LINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

// Text for a log line from a value a trigger file controls: its fields, its
// name, and errors and reasons that quote them. It never throws and never
// serializes an object or array (deep nesting overflows the stack), and the
// value can neither end the line nor flood it.
function logValue(value) {
  if (Array.isArray(value)) return "[array]";
  if (value !== null && typeof value === "object") return "[object]";
  return String(value).slice(0, MAX_LOG_VALUE_CHARS).replace(LINE_UNSAFE, function (c) {
    return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4);
  }).slice(0, MAX_LOG_VALUE_CHARS);
}

/**
 * External trigger watcher — global singleton.
 *
 * Watches ~/.clagentic/external-triggers/ for JSON files dropped by external
 * processes (scripts, daemons, agents). When a valid trigger file appears,
 * either opens a new session (v1 / v2 without sessionId) or injects a message
 * into an existing session (v2 with sessionId). The file is moved to
 * processed/ on success.
 *
 * Schema v1 (all fields except * are required):
 *   { version: 1, id, projectSlug, initialPrompt, contextNote*, cwd*, createdAt*,
 *     vendor*, agentName*, sessionVisibility*, initiator*, from*,
 *     senderProject*, senderSessionId*, user* }
 *   senderProject and senderSessionId are the values of CLAGENTIC_CONSOLE_PROJECT
 *   and CLAGENTIC_CONSOLE_SESSION_ID in a writer running inside a console session
 *   (lib/sender-ref.js); a writer outside one omits them.
 *   -> always opens a new session (backward-compatible, v1 files remain valid)
 *
 * Schema v2 (all fields except * are required):
 *   { version: 2, id, projectSlug, initialPrompt, contextNote*, cwd*, createdAt*,
 *     sessionId*, vendor*, agentName*, sessionVisibility*, initiator*, user* }
 *   -> if sessionId present: send initialPrompt as that session's next turn,
 *      resuming the session first when its runtime has ended (vendor, agentName
 *      and sessionVisibility are ignored: the session keeps its own)
 *   -> if sessionId absent:  open a new session (same as v1)
 *
 * vendor, agentName and sessionVisibility choose the kind of session an open
 * creates; absent means the default vendor, no named agent, shared. initiator
 * names who started the turn: trigger (default), scheduled, scheduled-now or
 * loop. human and anything unknown are refused: a file is never a human turn.
 * user is the console user an opened session belongs to (required in os-users
 * mode unless the writer is an identified session with an owner). It cannot be
 * given with sessionId: a session keeps its own owner.
 *
 * Every file is acted on by lib/session-input.js, the same code the daemon IPC
 * verbs run. A file whose outcome is final (delivered, resumed-and-delivered,
 * opened, not-found, refused) moves to processed/ with the outcome written into
 * it under "result". A session id that exists nowhere is not-found, never
 * retried. Only a delivery failure ("error"), memory pressure or a
 * projectSlug the console does not have at that moment keeps the file in
 * place, until it expires. A query that fails to start is such a failure:
 * "error" is reported only then, never "delivered".
 *
 * Archiving is one rename into processed/ after the request is handled, then
 * the result is written into the processed record. Delivery is therefore
 * at-least-once across a daemon crash: a crash between delivery and the rename
 * leaves the trigger pending, and it is dispatched again on restart. A crash (or
 * a write failure) between the rename and the result write leaves a processed
 * record without a "result": the request was handled, its outcome was not kept,
 * and nothing retries it.
 *
 * contextNote on the send path: the prompt text delivered to the agent is
 * unchanged; a user_message entry carrying { source: "external-trigger",
 * triggerId, initiator, contextNote } is recorded in the session history and
 * session file so the agent-origin is distinguishable from operator-typed
 * input. The entry is recorded only after the delivery succeeds.
 *
 * Trigger lifecycle directories under triggersDir:
 *   (triggersDir)  — pending / retrying
 *   processed/     — delivered
 *   expired/       — never delivered within the grace period
 * A file still in the triggers dir once its age exceeds unprocessedTtlMs is
 * MOVED (never deleted) to expired/. This covers failed deliveries, malformed
 * JSON, schema-invalid files, and a projectSlug that never appears. Age is the
 * parsed trigger.createdAt when it is a valid date not more than 5 minutes in
 * the future, else the file mtime. The check runs on every scan (startup + 30 s
 * poll).
 * processed/ and expired/ files older than 30 days are pruned.
 *
 * ctx fields:
 *   triggersDir    — absolute path to ~/.clagentic/external-triggers/
 *   getProject     — function(slug) -> project context | null
 *   unprocessedTtlMs — optional grace period before expiry (default 7 days)
 *   sessionInput   — optional createSessionInput() instance shared with the IPC verbs
 *   osUsers        — optional; the console runs sessions as their owner's Linux
 *                    account, so the start names the pending files that would
 *                    open a session for nobody
 *
 * Security: triggers dir is under the user's home. Any process running as
 * the same OS user can write files. Acceptable for single-user self-hosted
 * installs. Multi-user deployments should use per-user subdirs (future work).
 *
 * Daemon-down recovery: unprocessed files that predate the current process
 * start are picked up via a startup scan (scanExisting). That scan runs before
 * any project is added, so a file for a project not yet there is delivered by
 * a later scan.
 *
 * Watcher hardening (three layers):
 *   Layer 1 — 30 s polling backstop: scanExisting() on an interval so files
 *             are never permanently missed if fs.watch silently dies.
 *   Layer 2 — 5 min periodic re-arm: close and re-open the fs.watch binding
 *             so the inotify registration is never more than 5 min stale.
 *   Layer 3 — health export: getHealth() returns watcher liveness, last-event
 *             timestamp, and poll-interval presence for external monitoring.
 */
function attachExternalTrigger(ctx) {
  var triggersDir = ctx.triggersDir;
  var getProject = ctx.getProject;
  var sessionInput = ctx.sessionInput || createSessionInput({ getProject: getProject });

  var triggersRoot = path.dirname(path.join(triggersDir, "x"));
  var processedDir = path.join(triggersDir, "processed");
  var expiredDir = path.join(triggersDir, "expired");
  var unprocessedTtlMs = (typeof ctx.unprocessedTtlMs === "number" && ctx.unprocessedTtlMs >= 0)
    ? ctx.unprocessedTtlMs : DEFAULT_UNPROCESSED_TTL_MS;
  var watcher = null;
  var debounce = null;
  // Track IDs already dispatched this session to guard against double-fire
  // from the initial scan + watcher race.
  // No prototype here or below: the keys are ids read from files, and an id such
  // as "constructor" must not look already present.
  var dispatched = Object.create(null);
  // IDs already warned about for naming a project that is not there, so a file
  // held back for one is logged once and not at every scan.
  var warnedUnknownProject = Object.create(null);

  // Hardening state
  var pollInterval = null;
  var rearmTimer = null;
  var watcherLastEventMs = 0;

  // --- Directory setup ---

  function ensureDirs() {
    try { fs.mkdirSync(triggersDir, { recursive: true, mode: 0o700 }); } catch (e) {}
    try { fs.mkdirSync(processedDir, { recursive: true, mode: 0o700 }); } catch (e) {}
    try { fs.mkdirSync(expiredDir, { recursive: true, mode: 0o700 }); } catch (e) {}
  }

  // --- Trigger file validation ---

  function validateTrigger(obj) {
    if (!obj || typeof obj !== "object") return "not an object";
    if (obj.version !== 1 && obj.version !== 2) {
      // Quoted, so the string "1" does not read as the number.
      var version = typeof obj.version === "string"
        ? JSON.stringify(obj.version.slice(0, MAX_LOG_VALUE_CHARS)) : obj.version;
      return "unsupported version: " + logValue(version);
    }
    if (!obj.id || typeof obj.id !== "string") return "missing id";
    // The id names the file in processed/, so it must not name a path.
    if (obj.id === "." || obj.id === ".." || obj.id.indexOf("/") !== -1 || obj.id.indexOf(path.sep) !== -1 || obj.id.indexOf("\0") !== -1) {
      return "id must be a plain file name";
    }
    // Longer than a file name may be, it would be delivered, never archived,
    // and delivered again after every restart.
    if (Buffer.byteLength(obj.id + ".json", "utf8") > MAX_FILE_NAME_BYTES) {
      return "id is too long to name its archive file";
    }
    if (!obj.projectSlug || typeof obj.projectSlug !== "string") return "missing projectSlug";
    if (!obj.initialPrompt || typeof obj.initialPrompt !== "string") return "missing initialPrompt";
    // sessionId is optional; if present it must be a non-empty string
    if (obj.sessionId !== undefined && (typeof obj.sessionId !== "string" || !obj.sessionId)) {
      return "sessionId must be a non-empty string when present";
    }
    // vendor, agentName, sessionVisibility and initiator are not checked here:
    // session-input.js refuses a bad one by name, and that refusal is recorded
    // in processed/ where the writer can read it.
    return null; // valid
  }

  // --- Dispatch ---

  // Hands a validated trigger to session-input.js: send to the named session
  // (v2 with sessionId) or open a new one. Returns a result or a Promise of one.
  function dispatchTrigger(trigger) {
    var request = {
      projectSlug: trigger.projectSlug,
      prompt: trigger.initialPrompt,
      contextNote: trigger.contextNote,
      from: trigger.from,
      fromSession: trigger.fromSession,
      senderProject: trigger.senderProject,
      senderSessionId: trigger.senderSessionId,
      triggerId: trigger.id,
      initiator: trigger.initiator,
      user: trigger.user,
    };
    if (trigger.sessionId) {
      request.sessionId = trigger.sessionId;
      return sessionInput.sendInput(request);
    }
    request.cwd = trigger.cwd;
    request.vendor = trigger.vendor;
    request.agentName = trigger.agentName;
    request.sessionVisibility = trigger.sessionVisibility;
    return sessionInput.openSession(request);
  }

  // --- Archive ---

  // Moves the trigger to processed/ in one rename once the request is handled,
  // then writes the outcome into the processed record so the writer can read
  // what happened to its request. Delivery is at-least-once across a daemon
  // crash: a crash after the input is delivered and before the rename leaves
  // the trigger pending, and it is dispatched again on restart.
  function archiveTrigger(triggerPath, id, obj, result) {
    var dest = path.join(processedDir, id + ".json");
    try {
      fs.renameSync(triggerPath, dest);
    } catch (e) {
      // Cross-device or race — try copy+delete
      try {
        fs.copyFileSync(triggerPath, dest);
        fs.unlinkSync(triggerPath);
      } catch (e2) {
        console.error("[external-trigger] Failed to archive trigger " + logValue(id) + ":", logValue(e2.message || e2));
        return;
      }
    }
    var record = Object.assign({}, obj, { result: result, processedAt: new Date().toISOString() });
    try {
      fs.writeFileSync(dest, JSON.stringify(record, null, 2) + "\n");
    } catch (e) {
      console.error("[external-trigger] Failed to record the result of trigger " + logValue(id) + ":", logValue(e.message || e));
    }
  }


  // --- Expiry ---

  function triggerAgeMs(filePath, obj) {
    if (obj && typeof obj.createdAt === "string") {
      var t = Date.parse(obj.createdAt);
      // A createdAt beyond the skew tolerance is untrustworthy (bad producer
      // clock) and would otherwise dodge the TTL forever; use mtime instead.
      if (!isNaN(t) && t <= Date.now() + CLOCK_SKEW_TOLERANCE_MS) return Date.now() - t;
    }
    try { return Date.now() - fs.statSync(filePath).mtimeMs; } catch (e) { return 0; }
  }

  // Moves filePath to expired/ when past the grace period. Returns true if moved.
  function expireIfStale(filePath, obj) {
    if (triggerAgeMs(filePath, obj) <= unprocessedTtlMs) return false;
    var base = path.basename(filePath);
    try { fs.mkdirSync(expiredDir, { recursive: true, mode: 0o700 }); } catch (e) {}
    var dest = path.join(expiredDir, base);
    try {
      fs.renameSync(filePath, dest);
    } catch (e) {
      try {
        fs.copyFileSync(filePath, dest);
        fs.unlinkSync(filePath);
      } catch (e2) {
        console.error("[external-trigger] Failed to expire trigger " + logValue(base) + ":", logValue(e2.message || e2));
        return false;
      }
    }
    // Any other type was never a key, and using it as one can throw.
    if (obj && typeof obj.id === "string") {
      delete dispatched[obj.id];
      delete warnedUnknownProject[obj.id];
    }
    console.warn("[external-trigger] Trigger " + logValue(base) + " undelivered past TTL — moved to expired/");
    return true;
  }

  // --- What will not run ---

  // Read before the first scan, which acts on the files. Only a file that
  // opens a session can name a user; nothing is started or moved here.
  function sayNameless() {
    var files;
    try { files = fs.readdirSync(triggersDir); } catch (e) { return; }
    var nameless = files.filter(function (name) {
      if (!name.endsWith(".json")) return false;
      var filePath = path.join(triggersDir, name);
      var obj;
      try { obj = JSON.parse(fs.readFileSync(filePath, "utf8")); } catch (e) { return false; }
      return !validateTrigger(obj) && !obj.sessionId && !obj.user && triggerAgeMs(filePath, obj) <= unprocessedTtlMs;
    });
    if (!nameless.length) return;
    console.warn("[external-trigger] Pending trigger files that name no user: " + nameless.map(logValue).join(", ") +
      ". In os-users mode each opens nothing unless an identified session with an owner wrote it: " +
      "add \"user\" with the user the session is for.");
  }

  // --- File handler ---

  function handleFile(filePath) {
    var base = path.basename(filePath);
    if (!base.endsWith(".json")) return;
    // Only direct children of the triggers dir are triggers; entries in
    // processed/ or expired/ are excluded by exact directory match, so a
    // top-level processed-<id>.json is still a normal trigger.
    if (path.dirname(filePath) !== triggersRoot) return;

    // One file must never end a scan: the scan at startup runs inside server
    // creation, so a throw there would keep the daemon from starting.
    var obj = null;
    // A throw leaves the file where it is, to expire like an invalid one. The
    // mark of an attempted delivery stays, against a rapid retry.
    function failed(e) {
      if (expireIfStale(filePath, obj)) return;
      console.warn("[external-trigger] Failed to handle " + logValue(base) + ":", logValue((e && e.message) || e));
    }
    try {
      var pending = handleTrigger(filePath, base, function (parsed) { obj = parsed; });
      if (pending && typeof pending.then === "function") pending.then(null, failed);
    } catch (e) {
      failed(e);
    }
  }

  function handleTrigger(filePath, base, onParsed) {
    var raw;
    try { raw = fs.readFileSync(filePath, "utf8"); } catch (e) { return; }

    var obj;
    try { obj = JSON.parse(raw); } catch (e) {
      if (expireIfStale(filePath, null)) return;
      console.warn("[external-trigger] Malformed JSON in " + logValue(base) + ":", logValue(e.message));
      return;
    }
    onParsed(obj);

    var err = validateTrigger(obj);
    if (err) {
      if (expireIfStale(filePath, obj)) return;
      console.warn("[external-trigger] Invalid trigger " + logValue(base) + ": " + err);
      return;
    }

    // Before the guards below: files held back (unknown project, push error)
    // must still expire.
    if (expireIfStale(filePath, obj)) return;

    var id = obj.id;
    if (dispatched[id]) return; // already handled this session

    // Projects are added after the startup scan, and worktrees at any time, so
    // "not there" is not final. Nothing was attempted: leave the id unmarked
    // for a later scan.
    var project = getProject(obj.projectSlug);
    if (!project) {
      if (!warnedUnknownProject[id]) {
        warnedUnknownProject[id] = true;
        console.warn("[external-trigger] Unknown projectSlug '" + logValue(obj.projectSlug) + "' in trigger " + logValue(id) + " — held until the project exists or the trigger expires");
      }
      return;
    }
    delete warnedUnknownProject[id];
    dispatched[id] = true;

    return settle(dispatchTrigger(obj), function (result) {
      if (result.result === RESULT.ERROR && result.retryable !== false) {
        // Delivery was attempted and failed in a way trying again can help, and
        // the failure is reported as one (never archived as done): leave the
        // file and keep dispatched[id] set to avoid a rapid retry loop. A
        // restart tries it again; it expires by TTL otherwise. An error marked
        // not retryable (a failed open, which removed its session) is archived
        // below with that result.
        console.error("[external-trigger] Trigger " + logValue(id) + " failed: " + logValue(result.reason));
        return;
      }
      if (result.retryable) {
        // The daemon is shedding work: keep the file and let the next scan retry.
        delete dispatched[id];
        console.warn("[external-trigger] Trigger " + logValue(id) + " deferred: " + logValue(result.reason));
        return;
      }
      console.log("[external-trigger] Trigger " + logValue(id) + " " + result.result + (result.reason ? ": " + logValue(result.reason) : ""));
      archiveTrigger(filePath, id, obj, result);
    });
  }

  // --- Watcher ---

  function onDirChange() {
    clearTimeout(debounce);
    debounce = setTimeout(function () {
      var files;
      try { files = fs.readdirSync(triggersDir); } catch (e) { return; }
      for (var i = 0; i < files.length; i++) {
        if (!files[i].endsWith(".json")) continue;
        handleFile(path.join(triggersDir, files[i]));
      }
    }, 200);
  }

  // --- Layer 2: periodic watcher re-arm ---

  function armWatcher() {
    if (watcher) {
      try { watcher.close(); } catch (e) {}
      watcher = null;
    }
    try {
      watcher = fs.watch(triggersDir, function (eventType, filename) {
        watcherLastEventMs = Date.now();
        if (filename && !filename.endsWith(".json")) return;
        onDirChange();
      });
      watcher.on("error", function (e) {
        console.error("[external-trigger] Watcher error:", e.message || e);
        stopWatcher();
      });
    } catch (e) {
      console.error("[external-trigger] Failed to arm watcher:", e.message || e);
    }
  }

  function startWatcher() {
    ensureDirs();
    pruneOldProcessed();
    if (ctx.osUsers) sayNameless();
    scanExisting(); // pick up files dropped while daemon was down

    armWatcher();
    console.log("[external-trigger] Watching:", triggersDir);

    // Layer 1: polling backstop — catches files if fs.watch silently dies
    pollInterval = setInterval(function () {
      scanExisting();
    }, POLL_INTERVAL_MS);
    pollInterval.unref();

    // Layer 2: periodic re-arm — keeps inotify registration fresh
    rearmTimer = setInterval(function () {
      armWatcher();
      console.log("[external-trigger] Watcher re-armed");
    }, WATCHER_REARM_INTERVAL_MS);
    rearmTimer.unref();
  }

  function stopWatcher() {
    clearTimeout(debounce);
    if (watcher) {
      try { watcher.close(); } catch (e) {}
      watcher = null;
    }
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (rearmTimer) {
      clearInterval(rearmTimer);
      rearmTimer = null;
    }
  }

  // --- Startup scan (daemon-down recovery) ---

  function scanExisting() {
    var files;
    try { files = fs.readdirSync(triggersDir); } catch (e) { return; }
    for (var i = 0; i < files.length; i++) {
      if (!files[i].endsWith(".json")) continue;
      handleFile(path.join(triggersDir, files[i]));
    }
  }

  // --- Processed file pruning ---

  function pruneOldProcessed() {
    pruneDir(processedDir);
    pruneDir(expiredDir);
  }

  function pruneDir(dir) {
    var now = Date.now();
    var files;
    try { files = fs.readdirSync(dir); } catch (e) { return; }
    for (var i = 0; i < files.length; i++) {
      var fp = path.join(dir, files[i]);
      try {
        var stat = fs.statSync(fp);
        if (now - stat.mtimeMs > PROCESSED_MAX_AGE_MS) {
          fs.unlinkSync(fp);
        }
      } catch (e) {}
    }
  }

  return {
    startWatcher: startWatcher,
    stopWatcher: stopWatcher,
    // Layer 3: health export for external monitoring
    getHealth: function () {
      return {
        watcherAlive: !!watcher,
        lastEventMs: watcherLastEventMs,
        pollActive: !!pollInterval,
      };
    },
  };
}

module.exports = { attachExternalTrigger: attachExternalTrigger };
