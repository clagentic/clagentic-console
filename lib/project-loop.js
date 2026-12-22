var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var { logSwallowed } = require("./log-swallowed");

// For the reads and probes of the loop's PROMPT.md, JUDGE.md and LOOP.json
// files, where a missing file is the normal answer and is not logged. Every
// other swallowed step in this module calls logSwallowed, which logs it.
function logSwallowedMissingOk(scope, what, err) {
  logSwallowed(scope, what, err, { missingOk: true });
}
var { execFileSync } = require("child_process");
var projectGit = require("./project-git");
var { resolveUserAccount } = require("./os-users");
var { createLoopRegistry } = require("./scheduler");
var sessionLiveness = require("./session-liveness");
var store = require("./store");
var usersModule = require("./users");
var { notifyFor } = require("./notify");
var { writeHandoff, buildHandoffPreamble, clearHandoffs } = require("./loop-handoff");
var loopFiles = require("./loop-files");
var { authOf } = require("./project-access");
var { INITIATORS } = require("./turn-initiator");
var { consoleTurnEntry, stampRecord } = require("./injected-sender");
var automationLedger = require("./automation-ledger");

var LOOP_ID_RE = /^loop_[A-Za-z0-9_-]+$/;

// lr-7025: pendingUserMessages is unbounded — handleLoopMessage() pushed to
// it with no cap on queue length or per-message size, and saveLoopState()
// persists the growing array to disk on every push. These caps bound both
// in-memory growth and the on-disk state file. Chosen policy: reject (not
// drop-oldest) once the queue is full, so a caller retrying doesn't silently
// lose an earlier message the loop hasn't seen yet.
var LOOP_MESSAGE_MAX_QUEUE_LENGTH = 20;
var LOOP_MESSAGE_MAX_TEXT_LENGTH = 4000;

// In os-users mode a loop belongs to a person and runs as their account. These
// say why one does not, and what was done when somebody becomes that person.
var LOOP_REFUSED = "This loop does not run: ";
var LOOP_REFUSED_REMEDY = " Start it, or save its schedule, and it runs as you.";
var LOOP_NOW_YOURS = "This loop runs as your account from now on, with the text it has now.";
// In os-users mode a loop also runs the text its person took on. These say why
// it does not, and why somebody is asked before the loop becomes theirs.
var LOOP_TEXT_CHANGED = LOOP_REFUSED + "its files have changed since its person took them on. Starting it, or saving it or its schedule, takes them on.";
var LOOP_TEXT_NOT_TAKEN = LOOP_REFUSED + "its text has to be taken on once. Starting it, or saving it or its schedule, takes it on.";
var LOOP_TEXT_NOT_KEPT = LOOP_REFUSED + "the text of this run was not saved with it, so it is not resumed. Start it again.";
var LOOP_TEXT_ASK = "These files are not the ones you last took on. This is what they say now. If you go on, you take them on and the loop runs them as your account.";
var LOOP_NOT_YOURS_MESSAGE = "This loop runs as somebody else, so only that person can send it a message.";

// The detail a loop turn's chat label carries after "loop": the loop's name, when
// it has one, then what this turn is.
function loopNote(name, what) {
  return name ? name + " · " + what : what;
}

// A session that never started is the unpersisted "New Session" placeholder
// createSession recreates at every daemon start with lastActivity = now. History
// is lazy-loaded (empty for cross-project sessions), so it only counts when
// there is no cliSessionId.
function hasStarted(session) {
  return !!session.cliSessionId || !!(session.history && session.history.length > 0);
}

/**
 * Validate a loop ID before using it as a path component.
 *
 * Returns true if the id passes the allowlist regex.
 * Returns false for any value that could enable path traversal or injection.
 * All handlers that build a loop directory path from a user-supplied value
 * must route through this function before any path.join / path.resolve call.
 */
function validateLoopId(id) {
  return LOOP_ID_RE.test(id || "");
}

/**
 * Attach loop engine to a project context.
 *
 * ctx fields:
 *   cwd, slug, sm, sdk, send, sendTo, sendToSession, pushModule,
 *   getHubSchedules(userId), broadcastHubSchedules, getAllProjectSessions, getSessionUnread, getStatus,
 *   getLinuxUserForSession, onProcessingChanged,
 *   hydrateImageRefs, outboundLedger ({ record(entry) }, optional)
 */
function attachLoop(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var sendToSession = ctx.sendToSession;
  var pushModule = ctx.pushModule;
  var getHubSchedules = ctx.getHubSchedules;
  // getHubSchedules(userId, proof) is limited to what that user may see; a
  // context without a per-client broadcaster sends the list for no user and no
  // proof of login (empty).
  var broadcastHubSchedules = ctx.broadcastHubSchedules || function () {
    send({ type: "loop_registry_updated", records: getHubSchedules(null) });
  };
  var getAllProjectSessions = ctx.getAllProjectSessions;
  // lr-0aa7b6: per-session unread lookup — (ws, sessionProjectSlug, localId) => count.
  var getSessionUnread = ctx.getSessionUnread || function () { return 0; };
  var getStatus = ctx.getStatus;
  var getLinuxUserForSession = ctx.getLinuxUserForSession;
  var onProcessingChanged = ctx.onProcessingChanged;
  var hydrateImageRefs = ctx.hydrateImageRefs;
  // { record(entry) } the sender-side ledger, or none: a loop turn is then not
  // kept anywhere but the session's own history.
  var outboundLedger = ctx.outboundLedger || null;
  var osUsers = !!ctx.osUsers;

  // The resolved account of a loop's person. Throws, with what to show, when no
  // person is recorded or the person or their account cannot be used.
  function loopAccount(personId) {
    function refused(why) { return new Error(LOOP_REFUSED + why + LOOP_REFUSED_REMEDY); }
    if (!personId) throw refused("no person is recorded for it, so there is no account to run it as.");
    var user = usersModule.findUserById(personId);
    if (!user) throw refused("its person no longer has a user record.");
    try {
      return resolveUserAccount(user).info;
    } catch (e) {
      throw refused("the account of its person cannot be used (" + e.message + ").");
    }
  }

  // Why a loop of this person would not run; null when it would. Off: null.
  function loopRefusal(personId) {
    if (!osUsers) return null;
    try {
      loopAccount(personId);
      return null;
    } catch (e) {
      return e.message;
    }
  }

  // The loop's git calls. In os-users mode they run as the loop's person and
  // throw without a usable one (each caller reports its own failure). Off: the
  // daemon's own execFileSync call.
  function loopGit(args, execOpts, personId) {
    if (osUsers) return projectGit.runGit(args, { cwd: cwd, osUsers: true, account: loopAccount(personId), timeoutMs: execOpts.timeout });
    return execFileSync("git", args, Object.assign({ cwd: cwd, encoding: "utf8" }, execOpts));
  }

  // Says that a loop does not run, and why: in the loop's own error and, when
  // `recordId` names a record, as the result of that run.
  function refuseRun(recordId, why) {
    console.error("[ralph-loop] " + why);
    send({ type: "loop_error", text: why });
    if (!recordId) return;
    loopRegistry.recordRun(recordId, { reason: why, startedAt: Date.now(), iterations: 0, refused: true });
    send({ type: "schedule_run_finished", recordId: recordId, reason: why, iterations: 0 });
  }

  // The folder a record's files are in: a schedule runs those of its task.
  function filesIdOf(record) {
    return record.source === "schedule" ? record.linkedTaskId : record.id;
  }

  function filesDir(id) {
    return validateLoopId(id) ? path.join(cwd, ".claude", "loops", id) : null;
  }

  function recordsRunning(filesId) {
    return loopRegistry.getAll().filter(function (r) { return filesIdOf(r) === filesId; });
  }

  // Whether this connection's person may make the loop that runs `files` theirs:
  // they are what this person last took on, or what the page has just shown
  // (msg.seenText). Otherwise only this connection is asked, with the files, and
  // the caller writes, changes and starts nothing. Off: always.
  function takesOn(ws, msg, filesId, files) {
    if (!osUsers) return true;
    var person = ws && ws._clagenticUser ? ws._clagenticUser.id : null;
    if (!person || files.empty) return true;
    if (msg.seenText === files.fingerprint) return true;
    var taken = recordsRunning(filesId).some(function (r) {
      return r.personId === person && r.textPrint === files.fingerprint;
    });
    if (taken) return true;
    var request = Object.assign({}, msg);
    delete request.seenText;
    sendTo(ws, {
      type: "loop_text_confirm",
      request: request,
      reason: LOOP_TEXT_ASK,
      fingerprint: files.fingerprint,
      prompt: files.prompt,
      judge: files.judge,
      loopJson: files.loopJson,
    });
    return false;
  }

  // Records the person of this connection, who just started, ran again, saved or
  // changed a loop, on `records`, so that it runs as them from then on; in
  // os-users mode together with the fingerprint of `files`, the text they took
  // on. Says so when a record had another person or none (or `changed`).
  function claimLoop(ws, records, files, changed) {
    var person = ws && ws._clagenticUser ? ws._clagenticUser.id : null;
    if (!person) return person;
    records.forEach(function (r) {
      var set = {};
      if (r.personId !== person) {
        changed = true;
        set.personId = person;
      }
      if (osUsers) {
        var print = files && !files.empty ? files.fingerprint : null;
        if (set.personId || (r.textPrint || null) !== print) Object.assign(set, { personId: person, textPrint: print });
      }
      if (Object.keys(set).length) loopRegistry.updateRecord(r.id, set);
    });
    if (changed) sayNowYours(ws);
    return person;
  }

  function sayNowYours(ws) {
    if (osUsers) sendTo(ws, { type: "toast", level: "info", message: LOOP_NOW_YOURS });
  }

  // Whether an edit of `record` changes only its name or colour, which leaves
  // the loop with its person. Saving without a change is a save.
  function onlyNameOrColor(record, data) {
    var keys = Object.keys(data);
    function cosmetic(k) { return k === "name" || k === "color"; }
    if (keys.length && keys.every(cosmetic)) return true;
    var changed = keys.filter(function (k) { return JSON.stringify(data[k]) !== JSON.stringify(record[k]); });
    return changed.length > 0 && changed.every(cosmetic);
  }

  // Whether an edit of a recurring schedule only switches it off (and perhaps
  // renames or recolours it).
  function onlyPauses(record, data) {
    if (!record.cron || data.enabled !== false || !record.enabled) return false;
    return Object.keys(data).every(function (k) {
      return k === "enabled" || k === "name" || k === "color" || JSON.stringify(data[k]) === JSON.stringify(record[k]);
    });
  }

  // Why `record` would not run the text in its folder; null when it would.
  function textRefusal(record, files) {
    if (!osUsers || (files.empty && !record.textPrint)) return null;
    if (!record.textPrint) return LOOP_TEXT_NOT_TAKEN;
    return record.textPrint === files.fingerprint ? null : LOOP_TEXT_CHANGED;
  }

  // A record as the lists show it, without its fingerprint: in os-users mode a
  // schedule that no longer runs carries the reason.
  function listedRecord(record) {
    var shown = record;
    if (record.textPrint !== undefined) {
      shown = Object.assign({}, record);
      delete shown.textPrint;
    }
    if (!osUsers || !(record.cron || record.source === "schedule")) return shown;
    var due = (record.cron && record.enabled) || record.nextRunAt ||
      String(record.lastRunResult || "").indexOf(LOOP_REFUSED) === 0;
    if (!due) return shown;
    var why = loopRefusal(record.personId);
    var dir = why ? null : filesDir(filesIdOf(record));
    if (dir) why = textRefusal(record, loopFiles.listed(dir));
    return why ? Object.assign({}, shown, { notRunning: why }) : shown;
  }

  // One ledger entry for a turn the loop composed (an iteration, a judge, a
  // judge-writing or a loop-file crafting turn), under the same message id as its
  // history entry. A human message queued into the loop is the operator's own
  // turn, not the console's, and is not written here.
  function ledgerLoopTurn(session, userMsg) {
    automationLedger.recordTurn(outboundLedger, Date.now, {
      slug: slug,
      project: { sm: sm, getLinuxUserForSession: getLinuxUserForSession },
      session: session,
      initiator: INITIATORS.LOOP,
      prompt: userMsg.text,
      note: userMsg.contextNote,
      messageId: userMsg.messageId,
    });
  }

  // --- Ralph Loop state ---
  var loopState = {
    active: false,
    phase: "idle", // idle | crafting | approval | executing | done
    promptText: "",
    judgeText: "",
    iteration: 0,
    maxIterations: 20,
    baseCommit: null,
    currentSessionId: null,
    judgeSessionId: null,
    results: [],
    stopping: false,
    name: null,
    settings: null,
    wizardData: null,
    craftingSessionId: null,
    startedAt: null,
    // Who the running loop belongs to; in os-users mode it runs as them.
    personId: null,
    loopId: null,
    loopFilesId: null,
    // The registry record whose schedule started this run, if one did.
    activeRegistryId: null,
    // In os-users mode, this run's own tool approval choice.
    approveTools: null,
    // Monotonic counter incremented each time startLoop() runs.
    // Lets stopLoop() snapshot the identity at stop-time and guard its
    // fallback timer against a concurrently restarted loop. (lr-e823)
    _loopSeq: 0,
    // Human messages sent while an iteration is in flight, queued for
    // delivery at the next iteration boundary (lr-e31b). Each entry:
    // { text, from, fromName, ts }. Cleared once consumed by
    // runNextIteration(), and on stop/finish so nothing leaks into a
    // future run.
    pendingUserMessages: [],
    // The browser tab that sent loop_start. In memory only, never persisted:
    // a cron, schedule, rerun or resume has no starter. Runner sessions switch
    // only this tab, and only while it is still connected.
    starterWs: null,
  };

  // A session of a loop in os-users mode: owned by the loop's person, so the
  // agent runs as them as the loop's git does, and private to them, so that
  // nobody else writes into it.
  function personSession(personId) {
    return { ownerId: personId, sessionVisibility: "private" };
  }

  // createSession arguments for a session the runner creates (iteration or
  // judge). A connected starter tab is the one tab that follows the loop;
  // with no starter, or one that has gone, nothing switches.
  function runnerSessionArgs() {
    var starter = loopState.starterWs;
    var live = !!starter && starter.readyState === 1;
    if (!osUsers) return live ? [undefined, starter] : [{ activate: false }];
    if (live) return [personSession(loopState.personId), starter];
    return [Object.assign({ activate: false }, personSession(loopState.personId))];
  }

  // Binds a new loop whose files were all typed into the form to what the
  // console wrote there.
  function takeTyped(ws, loopId, texts) {
    if (!osUsers) return;
    claimLoop(ws, [loopRegistry.getById(loopId)], loopFiles.withChange(loopFiles.read(null), texts));
  }

  // A session the wizard of this connection opens to write the loop's files.
  function createCraftingSession(ws) {
    var person = osUsers && ws && ws._clagenticUser ? ws._clagenticUser.id : null;
    return sm.createSession(person ? personSession(person) : undefined, ws);
  }

  function loopDir() {
    var id = loopState.loopFilesId || loopState.loopId;
    if (!id) return null;
    return path.join(cwd, ".claude", "loops", id);
  }

  function generateLoopId() {
    return "loop_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
  }

  // Loop state persistence
  var _loopConfig = require("./config");
  var _loopUtils = require("./utils");
  var _loopDir = path.join(_loopConfig.CONFIG_DIR, "loops");
  var _loopEncodedCwd = _loopUtils.resolveEncodedFile(_loopDir, cwd, ".json");
  var _loopStatePath = path.join(_loopDir, _loopEncodedCwd + ".json");

  function saveLoopState() {
    // Async atomic write through store.js (queued per path, 0o600). Fire-and-forget.
    var data = {
      phase: loopState.phase,
      active: loopState.active,
      iteration: loopState.iteration,
      maxIterations: loopState.maxIterations,
      baseCommit: loopState.baseCommit,
      results: loopState.results,
      stopping: loopState.stopping,
      name: loopState.name,
      settings: loopState.settings,
      wizardData: loopState.wizardData,
      startedAt: loopState.startedAt,
      personId: loopState.personId,
      loopId: loopState.loopId,
      loopFilesId: loopState.loopFilesId || null,
      activeRegistryId: loopState.activeRegistryId,
      pendingUserMessages: loopState.pendingUserMessages || [],
    };
    // A run in progress is complete in itself: what it runs is kept with it, and
    // goes when it ends. The state file is for the console's account only.
    if (osUsers && loopState.active) {
      data.promptText = loopState.promptText;
      data.judgeText = loopState.judgeText;
      data.approveTools = loopState.approveTools;
    }
    store.writeJsonAt(_loopStatePath, data).catch(function (err) {
      console.error("[ralph-loop] Failed to save state:", err && err.message ? err.message : err);
    });
  }

  function loadLoopState() {
    try {
      var raw = fs.readFileSync(_loopStatePath, "utf8");
      var data = JSON.parse(raw);
      loopState.phase = data.phase || "idle";
      loopState.active = data.active || false;
      loopState.iteration = data.iteration || 0;
      loopState.maxIterations = data.maxIterations || 20;
      loopState.baseCommit = data.baseCommit || null;
      loopState.results = data.results || [];
      loopState.name = data.name || null;
      loopState.settings = data.settings || null;
      loopState.wizardData = data.wizardData || null;
      loopState.startedAt = data.startedAt || null;
      loopState.personId = data.personId || null;
      loopState.loopId = data.loopId || null;
      loopState.loopFilesId = data.loopFilesId || null;
      loopState.activeRegistryId = data.activeRegistryId || null;
      if (osUsers) {
        loopState.promptText = typeof data.promptText === "string" ? data.promptText : null;
        loopState.judgeText = typeof data.judgeText === "string" ? data.judgeText : null;
        loopState.approveTools = typeof data.approveTools === "boolean" ? data.approveTools : null;
      }
      loopState.pendingUserMessages = Array.isArray(data.pendingUserMessages) ? data.pendingUserMessages : [];
      // SDK sessions cannot survive daemon restart
      loopState.currentSessionId = null;
      loopState.judgeSessionId = null;
      loopState.craftingSessionId = null;
      // A stop the user asked for is kept: resumeLoop() carries it out.
      loopState.stopping = !!data.stopping;
      // If was executing, schedule resume after SDK is ready
      if (loopState.phase === "executing" && loopState.active) {
        loopState._needsResume = true;
      }
      // If was crafting, check if files exist and move to approval
      if (loopState.phase === "crafting") {
        var hasFiles = checkLoopFilesExist();
        if (hasFiles) {
          loopState.phase = "approval";
          saveLoopState();
        } else {
          loopState.phase = "idle";
          saveLoopState();
        }
      }
    } catch (e) {
      // No saved state, use defaults
    }
    // Recover orphaned loops: if idle but completed loop files exist in .claude/loops/
    if (loopState.phase === "idle") {
      var _loopsBase = path.join(cwd, ".claude", "loops");
      try {
        var _loopDirs = fs.readdirSync(_loopsBase).filter(function (d) {
          return d.indexOf("loop_") === 0;
        });
        for (var _li = 0; _li < _loopDirs.length; _li++) {
          var _ld = path.join(_loopsBase, _loopDirs[_li]);
          try {
            fs.accessSync(path.join(_ld, "PROMPT.md"));
            fs.accessSync(path.join(_ld, "LOOP.json"));
            var _loopCfg = JSON.parse(fs.readFileSync(path.join(_ld, "LOOP.json"), "utf8"));
            var _isSimple = _loopCfg.loopMode === "simple";
            if (!_isSimple) fs.accessSync(path.join(_ld, "JUDGE.md"));
            // Found a completed loop — recover to approval phase
            loopState.loopId = _loopDirs[_li];
            loopState.loopFilesId = null;
            loopState.phase = "approval";
            loopState.maxIterations = _loopCfg.maxIterations || 20;
            if (!loopState.wizardData) loopState.wizardData = {};
            loopState.wizardData.loopMode = _loopCfg.loopMode || "judge";
            saveLoopState();
            console.log("[ralph-loop] Recovered orphaned loop: " + _loopDirs[_li]);
            break;
          } catch (e) { logSwallowedMissingOk("ralph-loop", "orphaned loop dir check", e); }
        }
      } catch (e) { logSwallowedMissingOk("ralph-loop", "orphaned loop scan", e); }
    }
  }

  function clearLoopState() {
    loopState.active = false;
    loopState.phase = "idle";
    loopState.promptText = "";
    loopState.judgeText = "";
    loopState.iteration = 0;
    loopState.maxIterations = 20;
    loopState.baseCommit = null;
    loopState.currentSessionId = null;
    loopState.judgeSessionId = null;
    loopState.results = [];
    loopState.stopping = false;
    loopState.name = null;
    loopState.settings = null;
    loopState.wizardData = null;
    loopState.craftingSessionId = null;
    loopState.startedAt = null;
    loopState.personId = null;
    loopState.loopId = null;
    loopState.loopFilesId = null;
    loopState.activeRegistryId = null;
    loopState.approveTools = null;
    loopState.pendingUserMessages = [];
    saveLoopState();
  }

  function checkLoopFilesExist() {
    var dir = loopDir();
    if (!dir) return false;
    var hasPrompt = false;
    var hasJudge = false;
    try { fs.accessSync(path.join(dir, "PROMPT.md")); hasPrompt = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "PROMPT.md probe", e); }
    try { fs.accessSync(path.join(dir, "JUDGE.md")); hasJudge = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "JUDGE.md probe", e); }
    var isSimple = loopState.wizardData && loopState.wizardData.loopMode === "simple";
    return isSimple ? hasPrompt : (hasPrompt && hasJudge);
  }

  // .claude/ directory watcher for PROMPT.md / JUDGE.md
  var claudeDirWatcher = null;
  var claudeDirDebounce = null;

  function startClaudeDirWatch() {
    if (claudeDirWatcher) return;
    var watchDir = loopDir();
    if (!watchDir) return;
    try { fs.mkdirSync(watchDir, { recursive: true }); } catch (e) { logSwallowed("ralph-loop", "watch dir create", e); }
    try {
      claudeDirWatcher = fs.watch(watchDir, function () {
        if (claudeDirDebounce) clearTimeout(claudeDirDebounce);
        claudeDirDebounce = setTimeout(function () {
          broadcastLoopFilesStatus();
        }, 300);
      });
      claudeDirWatcher.on("error", function () {});
    } catch (e) {
      console.error("[ralph-loop] Failed to watch .claude/:", e.message);
    }
  }

  function stopClaudeDirWatch() {
    if (claudeDirWatcher) {
      claudeDirWatcher.close();
      claudeDirWatcher = null;
    }
    if (claudeDirDebounce) {
      clearTimeout(claudeDirDebounce);
      claudeDirDebounce = null;
    }
  }

  function broadcastLoopFilesStatus() {
    var dir = loopDir();
    var hasPrompt = false;
    var hasJudge = false;
    var hasLoopJson = false;
    if (dir) {
      try { fs.accessSync(path.join(dir, "PROMPT.md")); hasPrompt = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "PROMPT.md probe", e); }
      try { fs.accessSync(path.join(dir, "JUDGE.md")); hasJudge = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "JUDGE.md probe", e); }
      try { fs.accessSync(path.join(dir, "LOOP.json")); hasLoopJson = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "LOOP.json probe", e); }
    }
    var isSimple = loopState.wizardData && loopState.wizardData.loopMode === "simple";
    var bothReady = isSimple ? hasPrompt : (hasPrompt && hasJudge);
    send({
      type: "ralph_files_status",
      promptReady: hasPrompt,
      judgeReady: hasJudge,
      loopJsonReady: hasLoopJson,
      bothReady: bothReady,
      taskId: loopState.loopId,
    });
    // Auto-transition to approval phase when files are ready
    if (bothReady && loopState.phase === "crafting") {
      loopState.phase = "approval";
      saveLoopState();

      // Parse recommended title from crafting session conversation
      // lr-2ea2a7: backward scan over the heap tail — crafting sessions are
      // short single-turn conversations that never approach HISTORY_INMEM_MAX,
      // so this always sees the full conversation; tolerant of a trimmed head
      // regardless (a title marker in trimmed content would just not be found).
      if (loopState.craftingSessionId && loopState.loopId) {
        var craftSess = sm.sessions.get(loopState.craftingSessionId);
        if (craftSess && craftSess.history) {
          for (var hi = craftSess.history.length - 1; hi >= 0; hi--) {
            var entry = craftSess.history[hi];
            var entryText = entry.text || "";
            var titleMatch = entryText.match(/\[\[LOOP_TITLE:\s*(.+?)\]\]/);
            if (titleMatch) {
              var suggestedTitle = titleMatch[1].trim();
              if (suggestedTitle) {
                loopRegistry.updateRecord(loopState.loopId, { name: suggestedTitle });
              }
              break;
            }
          }
        }
      }
    }
  }

  // Load persisted state on startup
  loadLoopState();

  // --- Loop Registry (unified one-off + scheduled) ---
  var pendingTriggers = []; // queue for deferred triggers when skipIfRunning=false
  // Set once the project context is being destroyed, for either reason. From
  // then on no run and no turn starts, so nothing is saved over what a restart
  // resumes from, or over a removed project's ended loop.
  var contextClosing = false;

  function triggerFromQueue(queued) {
    if (contextClosing) return;
    // A queued run goes by its record as it is now; removed meanwhile, it does
    // not run.
    var record = loopRegistry.getById(queued.id);
    if (!record) {
      console.log("[loop-registry] Not running a removed schedule: " + queued.name);
      return;
    }
    // For schedule records, resolve the linked task to get loop files
    var loopFilesId = record.id;
    if (record.source === "schedule") {
      if (!record.linkedTaskId) {
        console.error("[loop-registry] Schedule has no linked task: " + record.name);
        return;
      }
      loopFilesId = record.linkedTaskId;
      console.log("[loop-registry] Schedule triggered: " + record.name + " -> linked task " + loopFilesId);
    }

    // Validate the loop ID before using it as a path component (path traversal guard).
    // linkedTaskId flows from client-supplied sData.taskId via schedule_create.
    if (!validateLoopId(loopFilesId)) {
      console.error("[loop-registry] Invalid loop ID rejected: " + loopFilesId);
      return;
    }

    // Read once, and compared before the loop's state is touched: a run that
    // does not start leaves a prepared loop as it is.
    var files = loopFiles.read(filesDir(loopFilesId));
    var refusal = loopRefusal(record.personId) || textRefusal(record, files);
    if (refusal) {
      refuseRun(record.id, refusal);
      return;
    }
    if (files.prompt === null) {
      console.error("[loop-registry] PROMPT.md missing for " + loopFilesId);
      return;
    }
    console.log("[loop-registry] Auto-starting loop: " + record.name + " (" + record.id + ")");
    send({ type: "schedule_run_started", recordId: record.id });
    startLoop({
      // The schedule's own id (not the linked task's), so the sidebar groups correctly.
      loopId: record.id,
      loopFilesId: loopFilesId,
      files: files,
      wizardData: { loopMode: files.config.loopMode || "judge" },
      maxIterations: record.maxIterations,
      name: record.name,
      scheduleRecordId: record.id,
      personId: record.personId,
    });
  }

  var loopRegistry = createLoopRegistry({
    cwd: cwd,
    onTrigger: function (record) {
      // Skip or queue trigger if a loop is already active
      if (loopState.active || loopState.phase === "executing") {
        if (record.skipIfRunning !== false) {
          console.log("[loop-registry] Skipping trigger for " + record.name + " — loop already active (skipIfRunning)");
          return;
        }
        console.log("[loop-registry] Loop active, queuing trigger for " + record.name);
        pendingTriggers.push(record);
        return;
      }

      triggerFromQueue(record);
    },
    onChange: function () {
      broadcastHubSchedules();
    },
  });
  loopRegistry.load();
  loopRegistry.startTimer();

  // Wire loop info resolution for session list broadcasts
  sm.setResolveLoopInfo(function (loopId) {
    var rec = loopRegistry.getById(loopId);
    if (!rec) return null;
    return { name: rec.name || null, source: rec.source || null };
  });

  // `opts` may name another loop than the one in the state (loopId, loopFilesId,
  // wizardData) and hand over the files it has already read. The state takes
  // them only once the start can no longer fail.
  function startLoop(opts) {
    if (contextClosing) return;
    var loopOpts = opts || {};
    var loopId = loopOpts.loopId !== undefined ? loopOpts.loopId : loopState.loopId;
    var loopFilesId = loopOpts.loopFilesId !== undefined ? loopOpts.loopFilesId : loopState.loopFilesId;
    var wizardData = loopOpts.wizardData || loopState.wizardData;
    var filesId = loopFilesId || loopId;
    if (!filesId) {
      send({ type: "loop_error", text: "No loop directory. Run the wizard first." });
      return;
    }
    var dir = path.join(cwd, ".claude", "loops", filesId);
    var files = loopOpts.files || loopFiles.read(dir);
    if (files.prompt === null) {
      send({ type: "loop_error", text: "Missing PROMPT.md in " + dir });
      return;
    }
    var promptText = files.prompt;
    var judgeText = files.judge;

    var personId = loopOpts.personId || null;
    var refusal = loopRefusal(personId);
    if (refusal) {
      refuseRun(loopOpts.scheduleRecordId, refusal);
      return;
    }

    var baseCommit;
    try {
      baseCommit = loopGit(["rev-parse", "HEAD"], { timeout: 5000 }, personId).trim();
    } catch (e) {
      var why = "Failed to get git HEAD: " + (osUsers ? projectGit.failureText(e) : e.message);
      if (osUsers) refuseRun(loopOpts.scheduleRecordId, why);
      else send({ type: "loop_error", text: why });
      return;
    }

    var loopConfig = files.config;
    var isSimple = wizardData && wizardData.loopMode === "simple";
    loopState._loopSeq++;  // unique identity for this run; read by stopLoop() fallback guard (lr-e823)
    loopState.active = true;
    loopState.phase = "executing";
    loopState.loopId = loopId;
    loopState.loopFilesId = loopFilesId;
    loopState.wizardData = wizardData;
    loopState.approveTools = osUsers ? recordApprovesTools() : null;
    loopState.promptText = promptText;
    loopState.judgeText = isSimple ? null : judgeText;
    loopState.iteration = 0;
    if (isSimple) {
      loopState.maxIterations = (loopOpts.maxIterations >= 1 ? loopOpts.maxIterations : null) || loopConfig.maxIterations || 5;
    } else {
      loopState.maxIterations = judgeText ? ((loopOpts.maxIterations >= 1 ? loopOpts.maxIterations : null) || loopConfig.maxIterations || 20) : 1;
    }
    loopState.baseCommit = baseCommit;
    loopState.currentSessionId = null;
    loopState.judgeSessionId = null;
    loopState.results = [];
    loopState.stopping = false;
    // Set only here, once the start can no longer fail.
    loopState.activeRegistryId = loopOpts.scheduleRecordId || null;
    loopState.name = loopOpts.name || null;
    loopState.settings = loopConfig.settings || null;
    loopState.startedAt = Date.now();
    clearHandoffs(loopId);
    loopState.personId = personId;
    loopState.pendingUserMessages = [];
    loopState.starterWs = loopOpts.starterWs || null;
    saveLoopState();

    stopClaudeDirWatch();

    send({ type: "loop_started", maxIterations: loopState.maxIterations, name: loopState.name });
    runNextIteration();
  }

  // The loop's "Approve tools automatically during this loop" setting, read
  // from its registry record when each run's sessions are made. A loop with no
  // record, or a record from before the field existed, approves, as every loop
  // did.
  function loopApprovesTools() {
    return typeof loopState.approveTools === "boolean" ? loopState.approveTools : recordApprovesTools();
  }

  function recordApprovesTools() {
    var rec = loopRegistry.getById(loopState.loopId);
    return !(rec && rec.approveToolsAutomatically === false);
  }

  // Asked by every coder and judge turn as it ends: true when the turn must not
  // move the loop on. A turn of a run that is over or has been replaced counts
  // for nothing. A stop the user asked for ends the loop as stopped, whatever
  // the turn answered. A turn the daemon aborted to shut down is not finished:
  // the saved state resumes it.
  function turnNotCounted(session, runSeq) {
    if (runSeq !== loopState._loopSeq || !loopState.active) return true;
    if (loopState.stopping) {
      finishLoop("stopped");
      return true;
    }
    return !!session.destroying;
  }

  function runNextIteration() {
    if (contextClosing) return;
    console.log("[ralph-loop] runNextIteration called, iteration: " + loopState.iteration + ", active: " + loopState.active + ", stopping: " + loopState.stopping);
    if (!loopState.active || loopState.stopping) {
      finishLoop("stopped");
      return;
    }

    loopState.iteration++;
    if (loopState.iteration > loopState.maxIterations) {
      finishLoop("max_iterations");
      return;
    }
    // A restart resumes from the saved iteration.
    saveLoopState();

    // A person or account that is gone since the loop started stops it here,
    // before a session is made for it.
    var gone = loopRefusal(loopState.personId);
    if (gone) {
      send({ type: "loop_error", text: gone });
      finishLoop("error", gone);
      return;
    }

    var session = sm.createSession.apply(sm, runnerSessionArgs());
    var loopSource = loopRegistry.getById(loopState.loopId);
    var loopName = (loopState.wizardData && loopState.wizardData.name) || (loopSource && loopSource.name) || "";
    var loopSourceTag = (loopSource && loopSource.source) || null;
    var isRalphLoop = loopSourceTag === "ralph";
    session.loop = { active: true, iteration: loopState.iteration, role: "coder", loopId: loopState.loopId, name: loopName, source: loopSourceTag, startedAt: loopState.startedAt, approveTools: loopApprovesTools() };
    session.title = (isRalphLoop ? "Ralph" : "Task") + (loopName ? " " + loopName : "") + " #" + loopState.iteration;
    sm.saveSessionFile(session);
    sm.broadcastSessionList();

    loopState.currentSessionId = session.localId;

    send({
      type: "loop_iteration",
      iteration: loopState.iteration,
      maxIterations: loopState.maxIterations,
      sessionId: session.localId,
    });

    var coderCompleted = false;
    var coderRunSeq = loopState._loopSeq;
    session.onQueryComplete = function(completedSession) {
      if (coderCompleted) return;
      coderCompleted = true;
      if (coderWatchdog) { clearTimeout(coderWatchdog); coderWatchdog = null; }
      console.log("[ralph-loop] Coder #" + loopState.iteration + " onQueryComplete fired, history length: " + completedSession.history.length);
      if (turnNotCounted(completedSession, coderRunSeq)) return;
      // Check if session ended with error
      // lr-2ea2a7: slice(-3) on the heap tail — tolerant of a trimmed head by
      // construction (only ever wants the LAST 3 entries, which are always
      // in the retained tail window regardless of how much was trimmed).
      var lastItems = completedSession.history.slice(-3);
      var hadError = false;
      for (var i = 0; i < lastItems.length; i++) {
        if (lastItems[i].type === "error" || (lastItems[i].type === "done" && lastItems[i].code === 1)) {
          hadError = true;
          break;
        }
      }
      if (hadError) {
        loopState.results.push({
          iteration: loopState.iteration,
          verdict: "error",
          summary: "Iteration ended with error",
        });
        send({
          type: "loop_verdict",
          iteration: loopState.iteration,
          verdict: "error",
          summary: "Iteration ended with error, retrying...",
        });
        setTimeout(function() { runNextIteration(); }, 2000);
        return;
      }
      // lr-ed10: Write handoff-to-disk at the iteration boundary (opt-in).
      // writeHandoff is a no-op when compactHandoff is not enabled in loopSettings.
      writeHandoff({ loopState: loopState, session: completedSession, verdict: null });

      var _isSimple = loopState.wizardData && loopState.wizardData.loopMode === "simple";
      if (_isSimple) {
        // Simple mode: no judge, proceed to next iteration or finish
        if (loopState.iteration >= loopState.maxIterations) {
          finishLoop("complete");
        } else {
          setTimeout(function() { runNextIteration(); }, 1000);
        }
      } else if (loopState.judgeText && loopState.maxIterations > 1) {
        runJudge();
      } else {
        finishLoop("pass");
      }
    };

    // Watchdog: if onQueryComplete hasn't fired after 10 minutes, force error and retry
    var coderWatchdog = setTimeout(function() {
      if (!coderCompleted && coderRunSeq === loopState._loopSeq && loopState.active && !loopState.stopping) {
        console.error("[ralph-loop] Coder #" + loopState.iteration + " watchdog triggered — onQueryComplete never fired");
        coderCompleted = true;
        loopState.results.push({
          iteration: loopState.iteration,
          verdict: "error",
          summary: "Coder session timed out (no completion signal)",
        });
        send({
          type: "loop_verdict",
          iteration: loopState.iteration,
          verdict: "error",
          summary: "Coder session timed out, retrying...",
        });
        setTimeout(function() { runNextIteration(); }, 2000);
      }
    }, 10 * 60 * 1000);

    // lr-ed10: Prepend handoff preamble from prior iteration when compaction is enabled.
    // buildHandoffPreamble returns null on first iteration or when disabled — no-op.
    var _handoffPreamble = buildHandoffPreamble({ loopState: loopState });
    var _iterationPrompt = _handoffPreamble
      ? _handoffPreamble + loopState.promptText
      : loopState.promptText;

    // lr-e31b: Deliver human messages queued during the prior iteration at this
    // boundary. Ephemeral loop-iteration sessions are single-turn (their SDK
    // input stream is closed right after the messages are pushed - see
    // yoke/adapters/claude.js endInput()), so mid-flight injection into a live
    // iteration is not viable without a broader architecture change.
    //
    // Each queued message is the operator's own words, so it is sent to the
    // vendor as a user message of its own, ahead of the iteration message: it
    // carries the human initiator (the vendor's per-turn origin and the
    // published sender record) and its own message id, and is never merged into
    // or recorded under the iteration message, which keeps the loop initiator.
    var _queuedMsgs = loopState.pendingUserMessages || [];
    var _leadMessages = [];
    if (_queuedMsgs.length > 0) {
      for (var _qi = 0; _qi < _queuedMsgs.length; _qi++) {
        var _qm = _queuedMsgs[_qi];
        var _qUserMsg = stampRecord({ type: "user_message", text: _qm.text, _ts: _qm.ts || Date.now(), initiator: INITIATORS.HUMAN });
        if (_qm.from) { _qUserMsg.from = _qm.from; _qUserMsg.fromName = _qm.fromName || ""; }
        // lr-2ea2a7: routes through the shared history-cap helper (see
        // grep-guard test) — Ralph/crew loop sessions are exactly the
        // long-running isProcessing sessions this fix bounds.
        sm.recordHistoryEntry(session, _qUserMsg, true);
        sm.appendToSessionFile(session, _qUserMsg);
        _leadMessages.push({ text: _qm.text, initiator: INITIATORS.HUMAN, messageId: _qUserMsg.messageId });
      }
      loopState.pendingUserMessages = [];
      saveLoopState();
      send({ type: "loop_pending_messages", messages: [] });
    }

    var userMsg = consoleTurnEntry(INITIATORS.LOOP, _iterationPrompt, loopNote(loopName, "iteration " + loopState.iteration));
    sm.recordHistoryEntry(session, userMsg, true);
    sm.appendToSessionFile(session, userMsg);
    ledgerLoopTurn(session, userMsg);

    session.isProcessing = true;
    onProcessingChanged();
    session.sentToolResults = {};
    sendToSession(session.localId, { type: "status", status: "processing" });
    session.acceptEditsAfterStart = true;
    session.singleTurn = true;
    if (loopState.settings) session.loopSettings = loopState.settings;
    sdk.startQuery(session, _iterationPrompt, undefined, getLinuxUserForSession(session), INITIATORS.LOOP, userMsg.messageId, _leadMessages);
  }

  function runJudge() {
    if (!loopState.active || loopState.stopping) {
      finishLoop("stopped");
      return;
    }

    var diff;
    try {
      diff = loopGit(["diff", loopState.baseCommit], { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }, loopState.personId);
    } catch (e) {
      send({ type: "loop_error", text: "Failed to generate git diff: " + (osUsers ? projectGit.failureText(e) : e.message) });
      finishLoop("error");
      return;
    }

    var gitLog = "";
    try {
      gitLog = loopGit(["log", "--oneline", loopState.baseCommit + "..HEAD"], { timeout: 10000 }, loopState.personId).trim();
    } catch (e) { logSwallowed("ralph-loop", "git log for judge prompt", e); }

    var judgePrompt = "You are a judge evaluating whether a coding task has been completed.\n\n" +
      "## Original Task (PROMPT.md)\n\n" + loopState.promptText + "\n\n" +
      "## Evaluation Criteria (JUDGE.md)\n\n" + loopState.judgeText + "\n\n" +
      "## Commit History\n\n```\n" + (gitLog || "(no commits yet)") + "\n```\n\n" +
      "## Changes Made (git diff)\n\n```diff\n" + diff + "\n```\n\n" +
      "Based on the evaluation criteria, has the task been completed successfully?\n\n" +
      "IMPORTANT: The git diff above may not show everything. If criteria involve checking whether " +
      "specific files, classes, or features exist, use tools (Read, Glob, Grep, Bash) to verify " +
      "directly in the codebase. Do NOT assume something is missing just because it is not in the diff.\n\n" +
      "After your evaluation, respond with exactly one of:\n" +
      "- PASS: [brief explanation]\n" +
      "- FAIL: [brief explanation of what is still missing]";

    var judgeSession = sm.createSession.apply(sm, runnerSessionArgs());
    var judgeSource = loopRegistry.getById(loopState.loopId);
    var judgeName = (loopState.wizardData && loopState.wizardData.name) || (judgeSource && judgeSource.name) || "";
    var judgeSourceTag = (judgeSource && judgeSource.source) || null;
    var isRalphJudge = judgeSourceTag === "ralph";
    judgeSession.loop = { active: true, iteration: loopState.iteration, role: "judge", loopId: loopState.loopId, name: judgeName, source: judgeSourceTag, startedAt: loopState.startedAt, approveTools: loopApprovesTools() };
    judgeSession.title = (isRalphJudge ? "Ralph" : "Task") + (judgeName ? " " + judgeName : "") + " Judge #" + loopState.iteration;
    sm.saveSessionFile(judgeSession);
    sm.broadcastSessionList();
    loopState.judgeSessionId = judgeSession.localId;

    send({
      type: "loop_judging",
      iteration: loopState.iteration,
      sessionId: judgeSession.localId,
    });

    var judgeCompleted = false;
    var judgeRunSeq = loopState._loopSeq;
    judgeSession.onQueryComplete = function(completedSession) {
      if (judgeCompleted) return;
      judgeCompleted = true;
      if (judgeWatchdog) { clearTimeout(judgeWatchdog); judgeWatchdog = null; }
      console.log("[ralph-loop] Judge #" + loopState.iteration + " onQueryComplete fired, history length: " + completedSession.history.length);
      if (turnNotCounted(completedSession, judgeRunSeq)) return;
      var verdict = parseJudgeVerdict(completedSession);
      console.log("[ralph-loop] Judge verdict: " + (verdict.pass ? "PASS" : "FAIL") + " - " + verdict.explanation);

      loopState.results.push({
        iteration: loopState.iteration,
        verdict: verdict.pass ? "pass" : "fail",
        summary: verdict.explanation,
      });

      send({
        type: "loop_verdict",
        iteration: loopState.iteration,
        verdict: verdict.pass ? "pass" : "fail",
        summary: verdict.explanation,
      });

      // lr-ed10: Update the iteration handoff with the judge verdict (opt-in).
      // This overwrites the handoff written at the coder boundary with the verdict included.
      // writeHandoff is a no-op when compactHandoff is not enabled.
      writeHandoff({ loopState: loopState, session: completedSession, verdict: verdict.pass ? "pass" : "fail" });

      if (verdict.pass) {
        finishLoop("pass");
      } else {
        setTimeout(function() { runNextIteration(); }, 1000);
      }
    };

    // Watchdog: judge may use tools to verify, so allow more time
    var judgeWatchdog = setTimeout(function() {
      if (!judgeCompleted && judgeRunSeq === loopState._loopSeq && loopState.active && !loopState.stopping) {
        console.error("[ralph-loop] Judge #" + loopState.iteration + " watchdog triggered — onQueryComplete never fired");
        judgeCompleted = true;
        loopState.results.push({
          iteration: loopState.iteration,
          verdict: "error",
          summary: "Judge session timed out (no completion signal)",
        });
        send({
          type: "loop_verdict",
          iteration: loopState.iteration,
          verdict: "error",
          summary: "Judge session timed out, retrying...",
        });
        setTimeout(function() { runNextIteration(); }, 2000);
      }
    }, 10 * 60 * 1000);

    var userMsg = consoleTurnEntry(INITIATORS.LOOP, judgePrompt, loopNote(judgeName, "judge, iteration " + loopState.iteration));
    // lr-2ea2a7: routes through the shared history-cap helper (see grep-guard test).
    sm.recordHistoryEntry(judgeSession, userMsg, true);
    sm.appendToSessionFile(judgeSession, userMsg);
    ledgerLoopTurn(judgeSession, userMsg);

    judgeSession.isProcessing = true;
    onProcessingChanged();
    judgeSession.sentToolResults = {};
    judgeSession.acceptEditsAfterStart = true;
    judgeSession.singleTurn = true;
    if (loopState.settings) judgeSession.loopSettings = loopState.settings;
    sdk.startQuery(judgeSession, judgePrompt, undefined, getLinuxUserForSession(judgeSession), INITIATORS.LOOP, userMsg.messageId);
  }

  // lr-2ea2a7: forward-accumulates delta/text across the FULL heap array —
  // safe because judge sessions are singleTurn (project-loop.js's
  // runJudge()) and short, never approaching HISTORY_INMEM_MAX; the heap
  // array is always the complete judge conversation, never trimmed.
  function parseJudgeVerdict(session) {
    var text = "";
    for (var i = 0; i < session.history.length; i++) {
      var h = session.history[i];
      if (h.type === "delta" && h.text) text += h.text;
      if (h.type === "text" && h.text) text += h.text;
    }
    console.log("[ralph-loop] Judge raw text (last 500 chars): " + text.slice(-500));
    var upper = text.toUpperCase();
    var passIdx = upper.indexOf("PASS");
    var failIdx = upper.indexOf("FAIL");
    if (passIdx !== -1 && (failIdx === -1 || passIdx < failIdx)) {
      var explanation = text.substring(passIdx + 4).replace(/^[\s:]+/, "").split("\n")[0].trim();
      return { pass: true, explanation: explanation || "Task completed" };
    }
    if (failIdx !== -1) {
      var explanation = text.substring(failIdx + 4).replace(/^[\s:]+/, "").split("\n")[0].trim();
      return { pass: false, explanation: explanation || "Task not yet complete" };
    }
    return { pass: false, explanation: "Could not parse judge verdict" };
  }

  // `result`, when given, is recorded as the run's result instead of `reason`.
  function finishLoop(reason, result) {
    console.log("[ralph-loop] finishLoop called, reason: " + reason + ", iteration: " + loopState.iteration);

    // Unlock the last coder session so users can continue interacting with it.
    // Capture owner before clearing state so push routing still works.
    var _loopOwnerUserId = null;
    var _lastSessionId = loopState.currentSessionId;
    if (loopState.currentSessionId) {
      var lastCoderSession = sm.sessions.get(loopState.currentSessionId);
      if (lastCoderSession) {
        lastCoderSession.singleTurn = false;
        _loopOwnerUserId = lastCoderSession.ownerId || null;
      }
    }

    // lr-fd38ac: clear the stale-resumability marker on EVERY session that
    // belongs to this loop run, not just the last coder session. Four
    // writers set `session.loop.active = true` (coder at runNextIteration(),
    // judge at runJudge(), crafting at the two wizard-crafting sites) — every
    // judge session and every prior iteration's coder session was left
    // permanently orphaned at active:true, and the one session this used to
    // fix reverted across a daemon restart because the clear was never
    // persisted (sessions.js:109 writes session.loop into the on-disk meta
    // line; sessions.js:711 rehydrates it — an in-memory-only clear never
    // reaches either). Persist the clear on each session so it survives a
    // restart and so switching into ANY finished loop session (coder, judge,
    // any iteration) is resumable, not just the last one.
    if (loopState.loopId) {
      sm.sessions.forEach(function (s) {
        if (s && s.loop && s.loop.loopId === loopState.loopId && s.loop.active) {
          s.loop.active = false;
          sm.saveSessionFile(s);
        }
      });
    }

    loopState.active = false;
    loopState.phase = "done";
    loopState.stopping = false;
    loopState.currentSessionId = null;
    loopState.judgeSessionId = null;
    loopState.starterWs = null;
    // Drop any messages queued but never delivered to an iteration — the loop
    // is done, so there is no future boundary to deliver them at (lr-e31b).
    var _hadUndelivered = loopState.pendingUserMessages && loopState.pendingUserMessages.length > 0;
    loopState.pendingUserMessages = [];
    // Taken before the save: a finished run's saved state names no schedule.
    var _scheduleRecordId = loopState.activeRegistryId;
    loopState.activeRegistryId = null;
    saveLoopState();

    send({
      type: "loop_finished",
      reason: reason,
      iterations: loopState.iteration,
      results: loopState.results,
    });
    if (_hadUndelivered) {
      send({ type: "loop_pending_messages", messages: [] });
    }

    // Record result in loop registry
    if (loopState.loopId) {
      loopRegistry.recordRun(loopState.loopId, {
        reason: result || reason,
        startedAt: loopState.startedAt,
        iterations: loopState.iteration,
      });
    }
    if (_scheduleRecordId) {
      send({ type: "schedule_run_finished", recordId: _scheduleRecordId, reason: reason, iterations: loopState.iteration });
    }

    var _finishBody = reason === "pass" || reason === "complete"
      ? "Completed after " + loopState.iteration + " iteration(s)"
      : reason === "max_iterations"
        ? "Reached max iterations (" + loopState.maxIterations + ")"
        : reason === "stopped" ? "Stopped by user" : "Ended due to error";
    // One notify() per loop end, to the loop's owner alone (the push body
    // carries iteration status), landing on the loop's last session.
    notifyFor(pushModule).notify(reason === "error" ? "loop_error" : "loop_complete", {
      slug: slug,
      sessionId: _lastSessionId,
    }, {
      push: { title: "Loop Complete", body: _finishBody },
      banner: {
        reason: reason,
        name: loopState.name,
        iterations: loopState.iteration,
        maxIterations: loopState.maxIterations,
      },
    }, { ownerId: _loopOwnerUserId });

    // Process the next queued triggers until one starts a run
    if (pendingTriggers.length > 0 && !contextClosing) {
      setTimeout(function () {
        while (pendingTriggers.length > 0 && !loopState.active) {
          var next = pendingTriggers.shift();
          console.log("[loop-registry] Processing queued trigger: " + next.name);
          triggerFromQueue(next);
        }
      }, 1000);
    }
  }

  function abandonResume(why) {
    console.error("[ralph-loop] Cannot resume: " + why);
    loopState.active = false;
    loopState.phase = "idle";
    // No finish follows, so a later run must not report this schedule.
    loopState.activeRegistryId = null;
    saveLoopState();
  }

  // The project context is going away. A daemon shutdown leaves a running loop
  // saved for resume; removing the project ends it as stopped.
  function destroy(opts) {
    contextClosing = true;
    loopRegistry.stopTimer();
    if (opts.daemonShutdown) return;
    if (loopState.active) finishLoop("stopped");
  }

  function resumeLoop() {
    if (contextClosing) return;
    // The daemon went down before the user's stop had finished.
    if (loopState.stopping) {
      finishLoop("stopped");
      return;
    }
    // In os-users mode the run goes on as it was saved, with its own person and
    // text. Off: the person recorded now and the files as they are.
    var record = osUsers ? null : loopRegistry.getById(loopState.loopId);
    var person = record ? record.personId || null : loopState.personId;
    var refusal = loopRefusal(person);
    if (refusal) {
      var scheduleId = loopState.activeRegistryId;
      abandonResume(refusal);
      refuseRun(scheduleId, refusal);
      return;
    }
    loopState.personId = person;
    var _isSimpleResume = loopState.wizardData && loopState.wizardData.loopMode === "simple";
    if (osUsers) {
      // A run without a JUDGE.md has only its prompt to keep.
      if (typeof loopState.promptText !== "string") {
        var resultId = loopState.activeRegistryId || loopState.loopId;
        abandonResume(LOOP_TEXT_NOT_KEPT);
        refuseRun(resultId, LOOP_TEXT_NOT_KEPT);
        return;
      }
    } else {
      var dir = loopDir();
      if (!dir) {
        abandonResume("no loop directory");
        return;
      }
      var files = loopFiles.read(dir);
      if (files.prompt === null) {
        abandonResume("missing PROMPT.md");
        return;
      }
      if (!_isSimpleResume && files.judge === null) {
        abandonResume("missing JUDGE.md");
        return;
      }
      loopState.promptText = files.prompt;
      loopState.judgeText = _isSimpleResume ? null : files.judge;
    }
    // Retry the interrupted iteration (runNextIteration will increment)
    if (loopState.iteration > 0) {
      loopState.iteration--;
    }
    console.log("[ralph-loop] Resuming loop, next iteration will be " + (loopState.iteration + 1) + "/" + loopState.maxIterations);
    send({ type: "loop_started", maxIterations: loopState.maxIterations, name: loopState.name });
    runNextIteration();
  }

  function stopLoop() {
    if (!loopState.active) return;
    console.log("[ralph-loop] stopLoop called");
    loopState.stopping = true;
    // Saved at once: the daemon may go down before the loop finishes.
    saveLoopState();

    // Abort all loop-related sessions (coder + judge)
    var sessionIds = [loopState.currentSessionId, loopState.judgeSessionId];
    for (var i = 0; i < sessionIds.length; i++) {
      if (sessionIds[i] == null) continue;
      var s = sm.sessions.get(sessionIds[i]);
      if (!s) continue;
      // End message queue so SDK exits prompt wait
      if (s.messageQueue) { try { s.messageQueue.end(); } catch (e) { logSwallowed("ralph-loop", "message queue end on stop", e); } }
      // Abort active API call
      if (s.abortController) { try { s.abortController.abort(); } catch (e) { logSwallowed("ralph-loop", "abort on stop", e); } }
    }

    send({ type: "loop_stopping" });

    // Capture loop identity before the async gap so the fallback timer can
    // verify it is still operating on the same loop run — not a restarted one.
    // Without this snapshot a rapid stop/restart causes the timer to fire and
    // terminate the newly started loop. (lr-e823)
    var stoppingSeq = loopState._loopSeq;

    // Fallback: force finish if onQueryComplete hasn't fired after 5s
    setTimeout(function() {
      if (loopState._loopSeq === stoppingSeq && loopState.active && loopState.stopping) {
        console.log("[ralph-loop] Stop fallback triggered — forcing finishLoop");
        finishLoop("stopped");
      }
    }, 5000);
  }

  // --- Message handler for loop-related messages ---
  function handleLoopMessage(ws, msg) {
    if (msg.type === "loop_start") {
      // Refused like a run again, before anything is asked or changed.
      if (loopState.active || loopState.phase === "executing") {
        sendTo(ws, { type: "loop_registry_error", text: "A loop is already running" });
        return true;
      }
      var startId = loopState.loopId;
      var startFilesId = loopState.loopFilesId || startId;
      var startFiles = loopFiles.read(loopDir());
      if (!takesOn(ws, msg, startFilesId, startFiles)) return true;
      // The preview's "Approve tools automatically" choice is the record's, so it
      // holds for a scheduled loop too, which returns below without running.
      if (typeof msg.approveToolsAutomatically === "boolean" && startId) {
        loopRegistry.updateRecord(startId, { approveToolsAutomatically: msg.approveToolsAutomatically });
      }
      var hasSettings = !!(msg.settings && Object.keys(msg.settings).length > 0);
      var scheduledOnly = !!(loopState.wizardData && loopState.wizardData.cron);
      // Save per-loop settings to LOOP.json if provided
      if (hasSettings && !scheduledOnly && loopDir()) {
        var withSettings = loopFiles.withChange(startFiles, { settings: msg.settings });
        loopFiles.writeChanged(loopDir(), startFiles, withSettings);
        startFiles = withSettings;
      }
      // The loop's own record and that of the files it runs; with settings, every
      // record that runs those files, since the settings are part of them.
      var startRecords = loopRegistry.getAll().filter(function (r) {
        return r.id === startId || r.id === startFilesId || (hasSettings && filesIdOf(r) === startFilesId);
      });
      var recordless = !!startId && !startRecords.length && !!ws && !!ws._clagenticUser && loopState.personId !== ws._clagenticUser.id;
      var starter = claimLoop(ws, startRecords, startFiles, recordless);
      // If this loop has a cron schedule, don't run immediately
      if (scheduledOnly) {
        loopState.active = false;
        loopState.phase = "done";
        saveLoopState();
        send({ type: "loop_finished", reason: "scheduled", iterations: 0, results: [] });
        send({ type: "ralph_phase", phase: "idle", wizardData: null });
        send({ type: "loop_scheduled", recordId: loopState.loopId, cron: loopState.wizardData.cron });
        return true;
      }
      startLoop({ maxIterations: msg.maxIterations, starterWs: ws, personId: starter, files: startFiles });
      return true;
    }

    if (msg.type === "loop_stop") {
      stopLoop();
      return true;
    }

    // lr-e31b: Queue a human message for delivery at the next iteration
    // boundary. See the comment in runNextIteration() for why this is
    // boundary-delivered rather than injected into the live iteration.
    //
    // lr-6fe5fc: this gate and the client's queue-mode UI gate
    // (isLoopQueueSession() in app-loop-ui.js) are intentionally NOT the
    // same predicate. This one answers "does the project have a running
    // loop that will accept a queued message at all" — loopState.active
    // alone, since pendingUserMessages is a single project-wide queue
    // delivered at the next iteration boundary regardless of which session
    // sent the WS message (loop_message carries no sessionId — see
    // input.js). The client's gate additionally requires the loop's
    // current session to be the one actually being viewed, which is a UX
    // constraint (don't claim "queued for the next iteration" on a session
    // that has nothing to do with that queue) this server-side accept
    // check has no need to enforce, since it is already correctly scoped
    // to the one loop this project can run at a time. Collapsing these
    // into one shared function would misrepresent one of the two questions
    // as the other; each stays the single authority for what it actually
    // answers.
    if (msg.type === "loop_message") {
      if (!loopState.active) {
        sendTo(ws, { type: "loop_message_error", text: "No loop is currently running." });
        return true;
      }
      // A queued message becomes part of the loop's next turn, which runs as
      // the loop's person.
      if (osUsers && !(ws && ws._clagenticUser && ws._clagenticUser.id === loopState.personId)) {
        sendTo(ws, { type: "loop_message_error", text: LOOP_NOT_YOURS_MESSAGE });
        return true;
      }
      var _lmText = (msg.text || "").trim();
      if (!_lmText) return true;
      if (_lmText.length > LOOP_MESSAGE_MAX_TEXT_LENGTH) {
        sendTo(ws, {
          type: "loop_message_error",
          text: "Message too long (" + _lmText.length + " chars, max " + LOOP_MESSAGE_MAX_TEXT_LENGTH + "). Not queued.",
        });
        return true;
      }
      if (loopState.pendingUserMessages.length >= LOOP_MESSAGE_MAX_QUEUE_LENGTH) {
        sendTo(ws, {
          type: "loop_message_error",
          text: "Message queue is full (max " + LOOP_MESSAGE_MAX_QUEUE_LENGTH + " pending). Wait for the next iteration boundary before sending more.",
        });
        return true;
      }
      // lr-4a9c: stable per-message id so a queued message can be targeted
      // for removal (loop_message_remove below) independent of its array
      // position, which shifts as other messages are queued/delivered.
      var _lmEntry = { id: crypto.randomBytes(8).toString("hex"), text: _lmText, ts: Date.now() };
      if (ws && ws._clagenticUser) {
        _lmEntry.from = ws._clagenticUser.id;
        _lmEntry.fromName = ws._clagenticUser.displayName || ws._clagenticUser.username || "";
      }
      loopState.pendingUserMessages.push(_lmEntry);
      saveLoopState();
      send({ type: "loop_pending_messages", messages: loopState.pendingUserMessages });
      return true;
    }

    // lr-4a9c: Remove a single queued message before it is delivered at the
    // next iteration boundary. Mirrors loop_message's validation shape and
    // reuses the same pendingUserMessages / loop_pending_messages plumbing —
    // no parallel queue or broadcast mechanism.
    if (msg.type === "loop_message_remove") {
      if (!loopState.active) {
        sendTo(ws, { type: "loop_message_error", text: "No loop is currently running." });
        return true;
      }
      var _lmrId = msg.id;
      if (!_lmrId) {
        sendTo(ws, { type: "loop_message_error", text: "No message id given to remove." });
        return true;
      }
      var _lmrIdx = loopState.pendingUserMessages.findIndex(function (m) { return m.id === _lmrId; });
      if (_lmrIdx === -1) {
        sendTo(ws, { type: "loop_message_error", text: "Queued message not found (already delivered or removed)." });
        return true;
      }
      loopState.pendingUserMessages.splice(_lmrIdx, 1);
      saveLoopState();
      send({ type: "loop_pending_messages", messages: loopState.pendingUserMessages });
      return true;
    }

    if (msg.type === "ralph_wizard_complete") {
      // Starts a run and its crafting turn.
      if (contextClosing) return true;
      // One loop runs in a project at a time; a new one would take over its
      // record, its tool approval and its result.
      if (loopState.active || loopState.phase === "executing") {
        var runningRec = loopRegistry.getById(loopState.loopId);
        var runningName = loopState.name || (runningRec && runningRec.name) || loopState.loopId;
        sendTo(ws, {
          type: "loop_form_result",
          request: msg.type,
          ok: false,
          text: "A loop is already running in this project: " + runningName + ". Stop it or wait until it ends, then create the new one.",
        });
        return true;
      }
      sendTo(ws, { type: "loop_form_result", request: msg.type, ok: true });
      var wData = msg.data || {};
      var maxIter = wData.maxIterations || null;
      var wizardCron = wData.cron || null;
      var newLoopId = generateLoopId();
      loopState.loopId = newLoopId;
      loopState.loopFilesId = null;
      var recordSource = wData.source === "task" ? null : "ralph";
      loopState.wizardData = {
        name: wData.name || wData.task || "Untitled",
        task: wData.task || "",
        maxIterations: maxIter,
        cron: wizardCron,
        loopMode: wData.loopMode || "judge",
        promptAuthor: wData.promptAuthor || "clay",
        judgeAuthor: wData.judgeAuthor || null,
        source: recordSource,
      };
      loopState.phase = "crafting";
      loopState.startedAt = Date.now();
      saveLoopState();

      // Register in loop registry
      loopRegistry.register({
        id: newLoopId,
        name: loopState.wizardData.name,
        task: wData.task || "",
        cron: wizardCron,
        enabled: wizardCron ? true : false,
        maxIterations: maxIter,
        source: recordSource,
        personId: ws && ws._clagenticUser ? ws._clagenticUser.id : null,
      });

      // Create loop directory and write LOOP.json
      var lDir = loopDir();
      try { fs.mkdirSync(lDir, { recursive: true }); } catch (e) { logSwallowed("ralph-loop", "loop dir create", e); }
      var loopJsonPath = path.join(lDir, "LOOP.json");
      var tmpLoopJson = loopJsonPath + ".tmp";
      var loopJsonText = JSON.stringify({ maxIterations: maxIter, loopMode: wData.loopMode || "judge" }, null, 2);
      fs.writeFileSync(tmpLoopJson, loopJsonText);
      fs.renameSync(tmpLoopJson, loopJsonPath);

      var craftName = (loopState.wizardData && loopState.wizardData.name) || "";
      var isRalphCraft = recordSource === "ralph";

      // User provided their own PROMPT.md (and optionally JUDGE.md)
      if (wData.mode === "own" && wData.promptText) {
        // Write PROMPT.md
        var promptPath = path.join(lDir, "PROMPT.md");
        var tmpPrompt = promptPath + ".tmp";
        fs.writeFileSync(tmpPrompt, wData.promptText);
        fs.renameSync(tmpPrompt, promptPath);

        if (wData.judgeText) {
          // Both provided: write JUDGE.md too
          var judgePath = path.join(lDir, "JUDGE.md");
          var tmpJudge = judgePath + ".tmp";
          fs.writeFileSync(tmpJudge, wData.judgeText);
          fs.renameSync(tmpJudge, judgePath);
        } else if (wData.loopMode === "simple" || !recordSource) {
          // Simple loop or scheduled task with no judge: go straight to approval
          loopState.phase = "approval";
          saveLoopState();
          takeTyped(ws, newLoopId, { prompt: wData.promptText, loopJson: loopJsonText });
          send({ type: "ralph_phase", phase: "approval", source: recordSource, wizardData: loopState.wizardData });
          send({ type: "ralph_files_status", promptReady: true, judgeReady: false, bothReady: true });
          return true;
        } else {
          // Ralph with judge mode but no judge provided: start a crafting session to create JUDGE.md
          loopState.phase = "crafting";
          saveLoopState();

          var judgeCraftPrompt = "Use the /ralph-loop skill to design ONLY a JUDGE.md for an existing Ralph Loop. " +
            "The user has already provided PROMPT.md, so do NOT create or modify PROMPT.md. " +
            "You MUST invoke the ralph-loop skill — do NOT execute the task yourself. " +
            "Your job is to read the existing PROMPT.md and create a JUDGE.md " +
            "that will evaluate whether the coder session completed the task successfully.\n\n" +
            "## Task\n" + (wData.task || "") +
            "\n\n## Loop Directory\n" + lDir;

          var judgeCraftSession = createCraftingSession(ws);
          judgeCraftSession.title = (isRalphCraft ? "Ralph" : "Task") + (craftName ? " " + craftName : "") + " Crafting";
          judgeCraftSession.ralphCraftingMode = true;
          judgeCraftSession.loop = { active: true, iteration: 0, role: "crafting", loopId: newLoopId, name: craftName, source: recordSource, startedAt: loopState.startedAt };
          sm.saveSessionFile(judgeCraftSession);
          loopState.craftingSessionId = judgeCraftSession.localId;

          loopRegistry.updateRecord(newLoopId, { craftingSessionId: judgeCraftSession.localId });

          startClaudeDirWatch();

          // lr-2ea2a7: routes through the shared history-cap helper (see
          // grep-guard test); a single object instance now backs both the
          // heap entry and the durable append (previously two separate
          // literals — harmless before, but recordHistoryEntry mutates the
          // object it's given, so a shared reference is the correct shape).
          var judgeCraftUserMsg = consoleTurnEntry(INITIATORS.LOOP, judgeCraftPrompt, loopNote(craftName, "writing the judge"));
          sm.recordHistoryEntry(judgeCraftSession, judgeCraftUserMsg, true);
          sm.appendToSessionFile(judgeCraftSession, judgeCraftUserMsg);
          ledgerLoopTurn(judgeCraftSession, judgeCraftUserMsg);
          sendToSession(judgeCraftSession.localId, judgeCraftUserMsg);
          judgeCraftSession.isProcessing = true;
          onProcessingChanged();
          judgeCraftSession.sentToolResults = {};
          sendToSession(judgeCraftSession.localId, { type: "status", status: "processing" });
          sdk.startQuery(judgeCraftSession, judgeCraftPrompt, undefined, getLinuxUserForSession(judgeCraftSession), INITIATORS.LOOP, judgeCraftUserMsg.messageId);

          send({ type: "ralph_crafting_started", sessionId: judgeCraftSession.localId, taskId: newLoopId, source: recordSource });
          send({ type: "ralph_phase", phase: "crafting", wizardData: loopState.wizardData, craftingSessionId: judgeCraftSession.localId });
          send({ type: "ralph_files_status", promptReady: true, judgeReady: false, bothReady: false });
          return true;
        }

        // Both prompt and judge provided: go straight to approval
        loopState.phase = "approval";
        saveLoopState();
        takeTyped(ws, newLoopId, { prompt: wData.promptText, judge: wData.judgeText, loopJson: loopJsonText });
        send({ type: "ralph_phase", phase: "approval", source: recordSource, wizardData: loopState.wizardData });
        send({ type: "ralph_files_status", promptReady: true, judgeReady: true, bothReady: true });
        return true;
      }

      // Default: "draft" mode — crafts files via the ralph-loop skill
      var _draftIsSimple = wData.loopMode === "simple";
      var craftingPrompt;
      if (_draftIsSimple) {
        craftingPrompt = "Use the /ralph-loop skill to design a Ralph Loop for the following task. " +
          "You MUST invoke the ralph-loop skill — do NOT execute the task yourself. " +
          "This is a Simple Loop (no judge). Your job is to create ONLY a PROMPT.md file " +
          "that a future autonomous session will execute. Do NOT create a JUDGE.md file.\n\n" +
          "## Task\n" + (wData.task || "") +
          "\n\n## Loop Directory\n" + lDir;
      } else if (wData.judgeAuthor === "me") {
        craftingPrompt = "Use the /ralph-loop skill to design a Ralph Loop for the following task. " +
          "You MUST invoke the ralph-loop skill — do NOT execute the task yourself. " +
          "The user will provide their own JUDGE.md, so create ONLY a PROMPT.md file " +
          "that a future autonomous session will execute. Do NOT create a JUDGE.md file.\n\n" +
          "## Task\n" + (wData.task || "") +
          "\n\n## Loop Directory\n" + lDir;
      } else {
        craftingPrompt = "Use the /ralph-loop skill to design a Ralph Loop for the following task. " +
          "You MUST invoke the ralph-loop skill — do NOT execute the task yourself. " +
          "Your job is to interview me, then create PROMPT.md and JUDGE.md files " +
          "that a future autonomous session will execute.\n\n" +
          "## Task\n" + (wData.task || "") +
          "\n\n## Loop Directory\n" + lDir;
      }

      // Pre-write user-provided files before crafting starts
      if (wData.judgeText && wData.judgeAuthor === "me") {
        var _judgePathDraft = path.join(lDir, "JUDGE.md");
        var _tmpJudgeDraft = _judgePathDraft + ".tmp";
        fs.writeFileSync(_tmpJudgeDraft, wData.judgeText);
        fs.renameSync(_tmpJudgeDraft, _judgePathDraft);
      }

      // Create a new session for crafting
      var craftingSession = createCraftingSession(ws);
      craftingSession.title = (isRalphCraft ? "Ralph" : "Task") + (craftName ? " " + craftName : "") + " Crafting";
      craftingSession.ralphCraftingMode = true;
      craftingSession.loop = { active: true, iteration: 0, role: "crafting", loopId: newLoopId, name: craftName, source: recordSource, startedAt: loopState.startedAt };
      sm.saveSessionFile(craftingSession);
      loopState.craftingSessionId = craftingSession.localId;

      // Store crafting session ID in the registry record
      loopRegistry.updateRecord(newLoopId, { craftingSessionId: craftingSession.localId });

      // Start .claude/ directory watcher
      startClaudeDirWatch();

      // Send crafting prompt and start the conversation with Claude.
      // lr-2ea2a7: routes through the shared history-cap helper (see
      // grep-guard test); single object instance shared across the heap
      // entry, the durable append, and the client send.
      var craftingUserMsg = consoleTurnEntry(INITIATORS.LOOP, craftingPrompt, loopNote(craftName, "crafting the loop files"));
      sm.recordHistoryEntry(craftingSession, craftingUserMsg, true);
      sm.appendToSessionFile(craftingSession, craftingUserMsg);
      ledgerLoopTurn(craftingSession, craftingUserMsg);
      sendToSession(craftingSession.localId, craftingUserMsg);
      craftingSession.isProcessing = true;
      onProcessingChanged();
      craftingSession.sentToolResults = {};
      sendToSession(craftingSession.localId, { type: "status", status: "processing" });
      sdk.startQuery(craftingSession, craftingPrompt, undefined, getLinuxUserForSession(craftingSession), INITIATORS.LOOP, craftingUserMsg.messageId);

      send({ type: "ralph_crafting_started", sessionId: craftingSession.localId, taskId: newLoopId, source: recordSource });
      send({ type: "ralph_phase", phase: "crafting", wizardData: loopState.wizardData, craftingSessionId: craftingSession.localId });
      return true;
    }

    if (msg.type === "loop_registry_files") {
      var recId = msg.id;
      // Validate ID before using it as a path component (path traversal guard).
      if (!validateLoopId(recId)) {
        send({ type: "loop_registry_error", text: "invalid_loop_id" });
        return true;
      }
      var loopBase = path.resolve(cwd, ".claude", "loops");
      var lDir = path.resolve(loopBase, recId);
      if (!lDir.startsWith(loopBase + path.sep)) {
        send({ type: "loop_registry_error", text: "invalid_loop_id" });
        return true;
      }
      var promptContent = "";
      var judgeContent = "";
      var loopSettings = null;
      try { promptContent = fs.readFileSync(path.join(lDir, "PROMPT.md"), "utf8"); } catch (e) { logSwallowedMissingOk("ralph-loop", "PROMPT.md read", e); }
      try { judgeContent = fs.readFileSync(path.join(lDir, "JUDGE.md"), "utf8"); } catch (e) { logSwallowedMissingOk("ralph-loop", "JUDGE.md read", e); }
      try {
        var loopJson = JSON.parse(fs.readFileSync(path.join(lDir, "LOOP.json"), "utf8"));
        loopSettings = loopJson.settings || null;
      } catch (e) { logSwallowedMissingOk("ralph-loop", "LOOP.json read", e); }
      send({
        type: "loop_registry_files_content",
        id: recId,
        prompt: promptContent,
        judge: judgeContent,
        settings: loopSettings,
      });
      return true;
    }

    if (msg.type === "loop_registry_save_files") {
      var recId2 = msg.id;
      // Validate ID before using it as a path component (path traversal guard).
      if (!validateLoopId(recId2)) {
        send({ type: "loop_registry_error", text: "invalid_loop_id" });
        return true;
      }
      var loopBase2 = path.resolve(cwd, ".claude", "loops");
      var lDir2 = path.resolve(loopBase2, recId2);
      if (!lDir2.startsWith(loopBase2 + path.sep)) {
        send({ type: "loop_registry_error", text: "invalid_loop_id" });
        return true;
      }
      try {
        var saveBefore = loopFiles.read(lDir2);
        if (!takesOn(ws, msg, recId2, saveBefore)) return true;
        var saveAfter = loopFiles.withChange(saveBefore, { prompt: msg.prompt, judge: msg.judge, settings: msg.settings });
        fs.mkdirSync(lDir2, { recursive: true });
        loopFiles.writeChanged(lDir2, saveBefore, saveAfter);
        claimLoop(ws, recordsRunning(recId2), saveAfter);
        send({ type: "loop_registry_save_files_result", id: recId2, ok: true });
        // Re-send updated content so the UI refreshes
        var updatedPrompt = "";
        var updatedJudge = "";
        var updatedSettings = null;
        try { updatedPrompt = fs.readFileSync(path.join(lDir2, "PROMPT.md"), "utf8"); } catch (e) { logSwallowedMissingOk("ralph-loop", "PROMPT.md re-read", e); }
        try { updatedJudge = fs.readFileSync(path.join(lDir2, "JUDGE.md"), "utf8"); } catch (e) { logSwallowedMissingOk("ralph-loop", "JUDGE.md re-read", e); }
        try {
          var uj = JSON.parse(fs.readFileSync(path.join(lDir2, "LOOP.json"), "utf8"));
          updatedSettings = uj.settings || null;
        } catch (e) { logSwallowedMissingOk("ralph-loop", "LOOP.json re-read", e); }
        send({ type: "loop_registry_files_content", id: recId2, prompt: updatedPrompt, judge: updatedJudge, settings: updatedSettings });
      } catch (e) {
        send({ type: "loop_registry_save_files_result", id: recId2, ok: false, error: e.message });
      }
      return true;
    }

    if (msg.type === "ralph_preview_files") {
      var preview = loopFiles.read(loopDir());
      var content = { type: "ralph_files_content", prompt: preview.prompt || "", judge: preview.judge || "" };
      // Sent back with loop_start: these are the files the page has shown.
      // LOOP.json is part of what the fingerprint takes on, so it is shown too.
      if (osUsers) Object.assign(content, { fingerprint: preview.fingerprint, loopJson: preview.loopJson });
      sendTo(ws, content);
      return true;
    }

    if (msg.type === "ralph_wizard_cancel") {
      stopClaudeDirWatch();
      // Clean up loop directory
      var cancelDir = loopDir();
      if (cancelDir) {
        try { fs.rmSync(cancelDir, { recursive: true, force: true }); } catch (e) { logSwallowed("ralph-loop", "wizard cancel dir cleanup", e); }
      }
      clearLoopState();
      send({ type: "ralph_phase", phase: "idle", wizardData: null });
      return true;
    }

    if (msg.type === "ralph_cancel_crafting") {
      // Abort the crafting session if running
      if (loopState.craftingSessionId != null) {
        var craftSession = sm.sessions.get(loopState.craftingSessionId) || null;
        if (craftSession && craftSession.abortController) {
          craftSession.abortController.abort();
        }
      }
      stopClaudeDirWatch();
      // Clean up loop directory
      var craftCancelDir = loopDir();
      if (craftCancelDir) {
        try { fs.rmSync(craftCancelDir, { recursive: true, force: true }); } catch (e) { logSwallowed("ralph-loop", "crafting cancel dir cleanup", e); }
      }
      clearLoopState();
      send({ type: "ralph_phase", phase: "idle", wizardData: null });
      return true;
    }

    // --- Schedule create (from calendar click) ---
    if (msg.type === "schedule_create") {
      var sData = msg.data || {};
      var scheduler = ws && ws._clagenticUser ? ws._clagenticUser.id : null;
      var linkedTask = sData.taskId ? loopRegistry.getById(sData.taskId) : null;
      var scheduledFiles = osUsers ? loopFiles.read(filesDir(sData.taskId)) : null;
      if (scheduledFiles && !takesOn(ws, msg, sData.taskId, scheduledFiles)) return true;
      loopRegistry.register({
        personId: scheduler,
        textPrint: scheduler && scheduledFiles && !scheduledFiles.empty ? scheduledFiles.fingerprint : null,
        name: sData.name || "Untitled",
        task: sData.name || "",
        description: sData.description || "",
        date: sData.date || null,
        time: sData.time || null,
        allDay: sData.allDay !== undefined ? sData.allDay : true,
        linkedTaskId: sData.taskId || null,
        cron: sData.cron || null,
        enabled: sData.cron ? (sData.enabled !== false) : false,
        maxIterations: sData.maxIterations || 3,
        source: "schedule",
        color: sData.color || null,
        recurrenceEnd: sData.recurrenceEnd || null,
        skipIfRunning: sData.skipIfRunning !== undefined ? sData.skipIfRunning : true,
        intervalEnd: sData.intervalEnd || null,
        approveToolsAutomatically: sData.approveToolsAutomatically,
      });
      // A schedule of somebody else's task runs that task's text as whoever
      // made the schedule.
      if (linkedTask && scheduler && linkedTask.personId !== scheduler) sayNowYours(ws);
      sendTo(ws, { type: "loop_form_result", request: msg.type, ok: true });
      return true;
    }

    // --- Hub: cross-project schedule aggregation ---
    if (msg.type === "hub_schedules_list") {
      sendTo(ws, { type: "hub_schedules", schedules: getHubSchedules(ws._clagenticUser ? ws._clagenticUser.id : null, authOf(ws)) });
      return true;
    }

    // --- Hub: cross-project recent sessions ---
    if (msg.type === "hub_recent_sessions_list") {
      // Gather EVERY project uniformly (includeSelf=true) so the global recency
      // sort is honest. Previously self was special-cased: other projects came
      // through getAllProjectSessions() and self's sessions were appended
      // separately. Combined with a too-small top-10 slice, the currently
      // connected (most-recently-active) project crowded out the genuinely most
      // recent sessions overall. getAllProjectSessions returns annotated shallow
      // copies carrying _projectSlug/_projectTitle/_projectIcon for every project.
      var hubUserId = ws._clagenticUser ? ws._clagenticUser.id : null;
      var allSessions = getAllProjectSessions ? getAllProjectSessions(true, hubUserId, authOf(ws)) : [];
      allSessions = allSessions.filter(hasStarted);
      allSessions.sort(function (a, b) {
        return (b.lastActivity || b.createdAt || 0) - (a.lastActivity || a.createdAt || 0);
      });
      // Newest-first over every project, so the top 10 is the genuinely most
      // recent overall: a display cap, not a project-biased pool.
      var top = allSessions.slice(0, 10);
      var mapped = top.map(function (s) {
        var sessProjectSlug = s._projectSlug || slug;
        return {
          id: s.localId,
          title: s.title || "New Session",
          lastActivity: s.lastActivity || s.createdAt || 0,
          projectSlug: sessProjectSlug,
          projectTitle: s._projectTitle || slug,
          projectIcon: s._projectIcon || null,
          vendor: s.vendor || null,
          agentName: s.agentName || null,
          isProcessing: !!s.isProcessing,
          // lr-0aa7b6: THIS session's own unread count, not the project
          // aggregate — the client keys the merged status dot's alert(red)
          // state on this field so only the actually-notifying session's
          // row lights up, not every sibling row in the same project.
          unread: getSessionUnread(ws, sessProjectSlug, s.localId),
          // lr-66c118: multi-user activity tone. ownerId was already on the
          // session object (createSession) but never projected onto this
          // wire shape — the frontend derivation module (activity-state.js)
          // needs it to distinguish "my activity" from "another user's
          // activity" the same way session_list already does.
          ownerId: s.ownerId || null,
          waiting: sessionLiveness.activityOf(s) === sessionLiveness.ACTIVITY.WAITING,
        };
      });
      sendTo(ws, { type: "hub_recent_sessions", sessions: mapped });
      return true;
    }

    // --- Loop Registry messages ---
    if (msg.type === "loop_registry_list") {
      sendTo(ws, { type: "loop_registry_updated", records: getHubSchedules(ws._clagenticUser ? ws._clagenticUser.id : null, authOf(ws)) });
      return true;
    }

    if (msg.type === "loop_registry_update") {
      var updateData = msg.data || {};
      // The tool-approval choice alone is not a reschedule: update() would
      // recompute the next run, which can re-arm a one-off that already ran.
      var approvalOnly = Object.keys(updateData).length === 1 && typeof updateData.approveToolsAutomatically === "boolean";
      var editedRec = loopRegistry.getById(msg.id);
      var keepsPerson = !!editedRec && (onlyNameOrColor(editedRec, updateData) || (osUsers && onlyPauses(editedRec, updateData)));
      var editedFiles = null;
      if (osUsers && editedRec && !keepsPerson) {
        var editedFilesId = filesIdOf(Object.assign({}, editedRec, updateData.linkedTaskId !== undefined ? { linkedTaskId: updateData.linkedTaskId } : {}));
        editedFiles = loopFiles.read(filesDir(editedFilesId));
        if (!takesOn(ws, msg, editedFilesId, editedFiles)) return true;
      }
      var updatedRec = approvalOnly
        ? loopRegistry.updateRecord(msg.id, updateData)
        : loopRegistry.update(msg.id, updateData);
      if (updatedRec && !keepsPerson) claimLoop(ws, [updatedRec], editedFiles);
      if (!updatedRec) {
        sendTo(ws, { type: "loop_registry_error", text: "Record not found" });
        sendTo(ws, { type: "loop_form_result", request: msg.type, ok: false, text: "Record not found" });
      } else {
        sendTo(ws, { type: "loop_form_result", request: msg.type, ok: true });
      }
      return true;
    }

    if (msg.type === "loop_registry_rename") {
      if (msg.id && msg.name) {
        loopRegistry.updateRecord(msg.id, { name: String(msg.name).substring(0, 100) });
        sm.broadcastSessionList();
      }
      return true;
    }

    if (msg.type === "loop_registry_remove") {
      var removedRec = loopRegistry.remove(msg.id);
      if (!removedRec) {
        sendTo(ws, { type: "loop_registry_error", text: "Record not found" });
      }
      return true;
    }

    if (msg.type === "loop_registry_convert") {
      // Convert ralph source to regular task (remove source tag)
      var convertRec = msg.id ? loopRegistry.getById(msg.id) : null;
      if (convertRec) {
        var convertFiles = osUsers ? loopFiles.read(filesDir(filesIdOf(convertRec))) : null;
        if (convertFiles && !takesOn(ws, msg, filesIdOf(convertRec), convertFiles)) return true;
        loopRegistry.updateRecord(msg.id, { source: null });
        claimLoop(ws, [convertRec], convertFiles);
        sm.broadcastSessionList();
      }
      return true;
    }

    if (msg.type === "delete_loop_group") {
      // Delete all sessions belonging to this loopId, then remove registry record
      var loopIdToDel = msg.loopId;
      if (!loopIdToDel) return true;
      var sessionIds = [];
      sm.sessions.forEach(function (s, lid) {
        if (s.loop && s.loop.loopId === loopIdToDel) sessionIds.push(lid);
      });
      for (var di = 0; di < sessionIds.length; di++) {
        sm.deleteSessionQuiet(sessionIds[di]);
      }
      // lr-0827ba (PEACHES follow-up): notify clients of exactly which
      // sessions were deleted so per-session client state (rate-limit-state.js)
      // can be pruned instead of leaking a background timer forever.
      if (sessionIds.length > 0) sm.broadcastSessionDeleted(sessionIds);
      loopRegistry.remove(loopIdToDel);
      sm.broadcastSessionList();
      return true;
    }

    if (msg.type === "loop_registry_toggle") {
      var toggleRec = loopRegistry.getById(msg.id);
      var toggleFiles = null;
      // Switching a schedule on takes its text on; pausing it asks nothing and
      // leaves it with its person.
      if (osUsers && toggleRec && toggleRec.cron && !toggleRec.enabled) {
        toggleFiles = loopFiles.read(filesDir(filesIdOf(toggleRec)));
        if (!takesOn(ws, msg, filesIdOf(toggleRec), toggleFiles)) return true;
      }
      var toggledRec = loopRegistry.toggleEnabled(msg.id);
      if (!toggledRec) {
        sendTo(ws, { type: "loop_registry_error", text: "Record not found or not scheduled" });
      } else if (!osUsers || toggledRec.enabled) {
        claimLoop(ws, [toggledRec], toggleFiles);
      }
      return true;
    }

    if (msg.type === "loop_registry_rerun") {
      // Re-run an existing job (one-off from library)
      if (loopState.active || loopState.phase === "executing") {
        sendTo(ws, { type: "loop_registry_error", text: "A loop is already running" });
        return true;
      }
      var rerunRec = loopRegistry.getById(msg.id);
      if (!rerunRec) {
        sendTo(ws, { type: "loop_registry_error", text: "Record not found" });
        return true;
      }
      var rerunFiles = loopFiles.read(filesDir(rerunRec.id));
      if (rerunFiles.prompt === null) {
        sendTo(ws, { type: "loop_registry_error", text: "PROMPT.md missing for " + rerunRec.id });
        return true;
      }
      if (!takesOn(ws, msg, rerunRec.id, rerunFiles)) return true;
      var rerunner = claimLoop(ws, [rerunRec], rerunFiles);
      send({ type: "loop_rerun_started", recordId: rerunRec.id });
      // Its mode and name are its own, not those of the loop run before it.
      startLoop({
        loopId: rerunRec.id,
        loopFilesId: null,
        files: rerunFiles,
        wizardData: { loopMode: rerunFiles.config.loopMode || "judge" },
        name: rerunRec.name,
        personId: rerunner,
      });
      return true;
    }

    return false; // not handled
  }

  // --- Connection state: send loop state to newly connected client ---
  function sendConnectionState(ws) {
    // Ralph Loop availability
    var _connIsSimple = loopState.wizardData && loopState.wizardData.loopMode === "simple";
    var hasLoopFiles = false;
    try {
      fs.accessSync(path.join(cwd, ".claude", "PROMPT.md"));
      if (!_connIsSimple) fs.accessSync(path.join(cwd, ".claude", "JUDGE.md"));
      hasLoopFiles = true;
    } catch (e) { logSwallowedMissingOk("ralph-loop", "loop files probe", e); }
    // Also check loop directory files
    if (!hasLoopFiles && loopState.loopId) {
      var _avDir = loopDir();
      if (_avDir) {
        try {
          fs.accessSync(path.join(_avDir, "PROMPT.md"));
          if (!_connIsSimple) fs.accessSync(path.join(_avDir, "JUDGE.md"));
          hasLoopFiles = true;
        } catch (e) { logSwallowedMissingOk("ralph-loop", "loop dir files probe", e); }
      }
    }
    sendTo(ws, {
      type: "loop_available",
      available: hasLoopFiles,
      active: loopState.active,
      iteration: loopState.iteration,
      maxIterations: loopState.maxIterations,
      name: loopState.name || null,
    });

    // lr-e31b: Restore the queued-message indicator on reconnect so a
    // client that joins mid-iteration sees what is already queued.
    if (loopState.active && loopState.pendingUserMessages && loopState.pendingUserMessages.length > 0) {
      sendTo(ws, { type: "loop_pending_messages", messages: loopState.pendingUserMessages });
    }

    // Ralph phase state
    // Derive source from wizardData for reconnect (so client can distinguish ralph vs task)
    var _connSource = loopState.wizardData ? (loopState.wizardData.source || null) : null;
    sendTo(ws, {
      type: "ralph_phase",
      phase: loopState.phase,
      wizardData: loopState.wizardData,
      craftingSessionId: loopState.craftingSessionId || null,
      source: _connSource,
    });
    if (loopState.phase === "crafting" || loopState.phase === "approval") {
      var _hasPrompt = false;
      var _hasJudge = false;
      var _lDir = loopDir();
      if (_lDir) {
        try { fs.accessSync(path.join(_lDir, "PROMPT.md")); _hasPrompt = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "PROMPT.md probe", e); }
        try { fs.accessSync(path.join(_lDir, "JUDGE.md")); _hasJudge = true; } catch (e) { logSwallowedMissingOk("ralph-loop", "JUDGE.md probe", e); }
      }
      var _connBothReady = _connIsSimple ? _hasPrompt : (_hasPrompt && _hasJudge);
      sendTo(ws, {
        type: "ralph_files_status",
        promptReady: _hasPrompt,
        judgeReady: _hasJudge,
        bothReady: _connBothReady,
        taskId: loopState.loopId,
      });
    }
  }

  // --- Public API ---
  return {
    loopState: loopState,
    loopRegistry: loopRegistry,
    loopDir: loopDir,
    startLoop: startLoop,
    stopLoop: stopLoop,
    resumeLoop: resumeLoop,
    handleLoopMessage: handleLoopMessage,
    sendConnectionState: sendConnectionState,
    stopClaudeDirWatch: stopClaudeDirWatch,
    getSchedules: function () { return loopRegistry.getAll().map(listedRecord); },
    importSchedule: function (data) { return loopRegistry.register(data); },
    removeSchedule: function (id) { return loopRegistry.remove(id); },
    stopTimer: function () { loopRegistry.stopTimer(); },
    destroy: destroy,
  };
}

module.exports = {
  attachLoop: attachLoop,
  validateLoopId: validateLoopId,
  LOOP_NOW_YOURS: LOOP_NOW_YOURS,
  LOOP_MESSAGE_MAX_QUEUE_LENGTH: LOOP_MESSAGE_MAX_QUEUE_LENGTH,
  LOOP_MESSAGE_MAX_TEXT_LENGTH: LOOP_MESSAGE_MAX_TEXT_LENGTH,
};
