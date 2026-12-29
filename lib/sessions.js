var fs = require("fs");
var path = require("path");
var config = require("./config");
var { readableEntry } = require("./entry-text");
var utils = require("./utils");
var sessionIdGuard = require("./session-id");
var conversationPlace = require("./conversation-place");
var users = require("./users");
var { isVisibleHistoryEvent } = require("./history-visibility");
var { createPromptRegistry } = require("./prompt-registry");
var promptSource = require("./prompt-source");
var { registerExitFlush } = require("./exit-flush");
var { needsOwner, isNobodysBlank } = require("./session-takeover");
var sessionReclaim = require("./session-reclaim");
var sessionLiveness = require("./session-liveness");
var sessionFileScan = require("./session-file-scan");
var { findNameHolder } = require("./session-name-holder");
var { createSenderRecorder } = require("./message-sender-record");
var { checkPermissionMode, savedModeOrDefault } = require("./permission-mode-policy");
var { logField } = require("./log-field");
var { logSwallowed } = require("./log-swallowed");
var queuedChat = require("./queued-chat");
var userPresence = require("./user-presence");
var sessionTitle = require("./session-title");
var { resolveVendor, vendorSourceLabel } = require("./session-vendor");
var sessionSettings = require("./session-settings");
var taskPanel = require("./session-task-panel");
var { stopTurn } = require("./session-end");
var { effectiveSessionSettings } = sessionSettings;
var { CODEX_KEYS, codexSessionField, savedCodexDefault } = require("./codex-values");
var { identityMessage } = require("./identity/actor");

// lr-2ea2a7: hard cap on how many history entries a session may hold in the
// heap array, regardless of isProcessing state. On-disk JSONL remains the
// single source of truth for full history; the in-heap array is always a
// bounded TAIL window, never the full record, for every session including
// an actively-processing loop that runs for hours. Without this, the
// LRU_HISTORY_LIMIT isProcessing-skip (below) left a never-terminating loop
// session's heap history completely unbounded — the root cause diagnosed in
// lr-2ea2a7 (4th daemon OOM incident). Trim-to has hysteresis (trims well
// below the cap) so a session sitting exactly at the boundary doesn't
// re-trigger a trim on every single append.
var HISTORY_INMEM_MAX_DEFAULT = 1000;
var HISTORY_INMEM_TRIM_TO_DEFAULT = 800;

// The in-heap rewind index (session.messageUUIDs) keeps the newest entries
// only. Rewind and fork call loadFullSessionHistory, which rebuilds the full
// list from disk, so a target older than the window still resolves; the cap
// bounds what a long-running session holds between those calls. Trim-to leaves
// hysteresis so a session at the cap does not trim on every message.
var MESSAGE_UUIDS_MAX = 2000;
var MESSAGE_UUIDS_TRIM_TO = 1600;

// The rewind-index entry a message_uuid history record stands for: the same
// shape the message processor pushes live, with the vendor's turn id when the
// record carries one. Every rebuild of messageUUIDs from history goes through
// here (a reload, a full load, a fork's copy), so none can drop the turn id.
function messageUUIDEntry(record, historyIndex) {
  var entry = { uuid: record.uuid, type: record.messageType, historyIndex: historyIndex };
  if (typeof record.turnId === "string" && record.turnId) entry.turnId = record.turnId;
  return entry;
}

// Drops the oldest entries once the list passes MESSAGE_UUIDS_MAX.
function capMessageUUIDs(session) {
  var list = session && session.messageUUIDs;
  if (Array.isArray(list) && list.length > MESSAGE_UUIDS_MAX) {
    list.splice(0, list.length - MESSAGE_UUIDS_TRIM_TO);
  }
}

// lr-041af8: single source of truth for "what model should THIS session's
// clients see right now" — a session's own persisted/live choice always
// wins, falling back to the project/global default (sm.currentModel) only
// when the session has never picked one of its own (e.g. brand new, or a
// pre-lr-db0437 session file with no persisted model). This is the same
// precedence every per-session config_state sender already used ad hoc
// (project-sessions.js's switch_session/set_model targeted replies); lifted
// out here so the connect/hydration path and every other sender can share
// it instead of re-deriving it (and risking a third divergence — see
// lr-db0437, which fixed the WRITE side of this same shared-mutable-state
// class but never enumerated the SENDERS, which is what lr-041af8 fixes).
function effectiveSessionModel(session, sm) {
  if (session && session.model) return session.model;
  return (sm && sm.currentModel) || "";
}

// The permission mode THIS session's clients should see: the session's own
// (saved with it), else the one Claude named for it, else none. Every
// client-facing push of a session's mode reads it here, never
// the shared sm.currentPermissionMode, which is the project default and not any
// one session's mode (the same split as effectiveSessionModel above).
function effectiveSessionMode(session, sm) {
  if (session) return session.permissionMode || session.reportedMode || null;
  return (sm && sm.currentPermissionMode) || null;
}

// The config_state push for one session: its model, its mode and its effective
// effort, betas and thinking (lib/session-settings.js). Every sender that
// describes a session builds the push here.
function sessionConfigState(session, sm) {
  return sessionSettings.configStateFor(session, sm, effectiveSessionModel(session, sm), effectiveSessionMode(session, sm));
}

// Message types whose client-side handler writes the global client-local
// 'processing'/'sessionIsProcessing' edge latch (app-messages.js's status/
// done/auth_required handlers). Stamping localId at the shared send choke
// points (doSendToSession/doSendAndRecord below, and project.js's own
// sendToSession/sendToSessionOthers which reuse this same list) means every
// one of the ~15 status/done/auth_required send sites across sessions.js/
// project.js/project-loop.js/sdk-bridge.js gets session-scoping for free,
// mirroring the existing scheduled_message_queued/sent localId pattern
// (project.js), without widening this to every message type — most types
// are already inherently session-scoped by their own handler logic and
// don't need it.
var ACTIVITY_LATCH_TYPES = { status: true, done: true, auth_required: true };

function stampActivityLocalId(session, obj) {
  if (ACTIVITY_LATCH_TYPES[obj.type] && obj.localId === undefined) {
    obj.localId = (session && session.localId !== undefined) ? session.localId : session;
  }
  return obj;
}

function createSessionManager(opts) {
  var cwd = opts.cwd;
  var send = opts.send;          // function(obj) - broadcast to all clients
  var sendTo = opts.sendTo || null; // function(ws, obj) - send to specific client
  var sendEach = opts.sendEach || null; // function(fn) - call fn(ws) for each connected client
  var sendAndRecord = null;      // set after init via setSendAndRecord
  var removedSessions = new Map(); // deleted sessions awaiting their session_deleted broadcast
  var onSessionDone = opts.onSessionDone || function () {};
  // lr-13c047: fired whenever a session is permanently removed (single or
  // bulk delete) so the server's cross-project unread map (keyed
  // "slug::localId", lib/server.js) can prune the entry for this session
  // instead of leaking it forever — the "prune-on-session-delete" half of
  // Badge A's fix. No-op default keeps this opt-in for callers that don't
  // wire cross-project unread tracking (e.g. tests constructing a bare
  // SessionManager).
  var onSessionDeleted = opts.onSessionDeleted || function () {};
  // Called with the session object as it was, after it left the manager, for a
  // listener that needs more than the id: scheduled input ends the records
  // bound to the session's vendor session id.
  var onSessionRemoved = opts.onSessionRemoved || function () {};

  // daemon.json knob `historyInMemMax` (lr-2ea2a7): operators may override the
  // in-heap tail cap. TRIM_TO is derived as 80% of the configured max so the
  // hysteresis gap scales with the cap instead of a fixed 200-entry offset
  // that would be meaningless (or negative) for a small custom override.
  var HISTORY_INMEM_MAX = (typeof opts.historyInMemMax === "number" && opts.historyInMemMax > 0)
    ? opts.historyInMemMax
    : HISTORY_INMEM_MAX_DEFAULT;
  var HISTORY_INMEM_TRIM_TO = (typeof opts.historyInMemMax === "number" && opts.historyInMemMax > 0)
    ? Math.max(1, Math.floor(HISTORY_INMEM_MAX * 0.8))
    : HISTORY_INMEM_TRIM_TO_DEFAULT;

  // --- LRU eviction limit: max sessions with in-memory history ---
  var LRU_HISTORY_LIMIT = 50;
  // Access order for loaded sessions: most-recently-accessed localId is last.
  var lruOrder = [];

  // --- Multi-session state ---
  var nextLocalId = 1;
  // Names a session without a lasting id on the page; new whenever numbers are.
  var draftMark = require("crypto").randomUUID();
  var sessions = new Map();     // localId -> session object
  var activeSessionId = null;   // currently active local ID
  var slashCommands = null;     // shared across sessions (deprecated, use slashCommandsByVendor)
  var slashCommandsByVendor = {}; // vendor -> array of slash commands
  // The palette list for the session a client views: what its own agent
  // reported, else the vendor's warmup list, else the project-level list.
  // Null when none of the three exists yet.
  function slashCommandsFor(session, vendor) {
    return (session && session.slashCommands) ||
      (vendor && slashCommandsByVendor[vendor]) ||
      slashCommands ||
      null;
  }
  // requestId -> sessionLocalId (O(1) lookup). Keyed by ids that arrive from
  // clients, so it has no prototype to answer for "constructor" or "__proto__".
  var permissionRequestIndex = Object.create(null);
  // Sole writer of every session's operator-prompt state; see
  // lib/prompt-registry.js. Built before any session exists because
  // construction itself may create and switch to one.
  // A prompt opening or settling changes what the session list shows (the
  // waiting indicator), and nothing else broadcasts the list for it. Every
  // list broadcast goes through this one scheduler: any number of requests in a
  // tick send one list, built from the state at send time (a cancelled turn can
  // settle several prompts at once; one turn calls for the list several times).
  // The delay is one tick, never a timer, so a state change still reaches
  // clients in the turn that made it.
  var listDirty = false;
  var listFlushScheduled = false;
  var managerDestroyed = false;
  function scheduleSessionListBroadcast() {
    if (managerDestroyed || (!send && !sendEach)) return;
    listDirty = true;
    if (listFlushScheduled) return;
    listFlushScheduled = true;
    setImmediate(function () {
      listFlushScheduled = false;
      if (!listDirty || managerDestroyed) return;
      sendSessionListNow();
    });
  }
  function onPromptsChanged() {
    if (typeof opts.onProcessingChanged === "function") opts.onProcessingChanged();
    scheduleSessionListBroadcast();
  }
  var prompts = createPromptRegistry({
    index: permissionRequestIndex,
    getSession: function (localId) { return sessions.get(localId) || null; },
    sendAndRecord: function (session, obj) { return doSendAndRecord(session, obj); },
    saveSessionFile: function (session) { return saveSessionFile(session); },
    onProcessingChanged: onPromptsChanged,
    getProjectName: opts.getProjectName,
    getProjectSlug: opts.getProjectSlug,
    getPushModule: opts.getPushModule,
    getConfig: function () { return config.loadConfig(); },
  });
  var capabilitiesByVendor = null; // set by sdk-bridge after adapter init
  var defaultVendor = null;        // set by sdk-bridge
  // Publishes who sent each user message (lib/message-sender-record.js).
  var senderRecorder = createSenderRecorder({ getBaseDir: function () { return opts.senderRecordDir || config.CONFIG_DIR; } });

  // --- Session persistence (centralized in ~/.clagentic/sessions/{encoded-cwd}/) ---
  var sessionsBase = path.join(config.CONFIG_DIR, "sessions");
  var encodedCwd = utils.resolveEncodedDir(sessionsBase, cwd);
  var sessionsDir = path.join(sessionsBase, encodedCwd);
  fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

  function sessionFilePath(cliSessionId) {
    return sessionIdGuard.sessionPathWithin(sessionsDir, cliSessionId, ".jsonl");
  }

  function buildMetaLine(session) {
    var metaObj = {
      type: "meta",
      localId: session.localId,
      cliSessionId: session.cliSessionId,
      title: session.title,
      createdAt: session.createdAt,
    };
    if (session.ownerId) metaObj.ownerId = session.ownerId;
    if (session.vendor) metaObj.vendor = session.vendor;
    if (session.sessionVisibility) metaObj.sessionVisibility = session.sessionVisibility;
    if (session.bookmarked) metaObj.bookmarked = true;
    // Archived by the operator: the session file stays, the sidebar moves the
    // session to its Archived section. Written only while it is archived.
    if (session.archived) metaObj.archived = true;
    // Operator-set keep-alive: the idle reaper skips the session (see
    // startIdleReaper in lib/sdk-bridge.js). Written only when on, so a
    // session that was never pinned carries no field.
    if (session.keepAlive) metaObj.keepAlive = true;
    // Operator switch: no reminders for this session's unanswered prompts
    // (lib/prompt-reminders.js). Written only when off.
    if (session.promptRemindersOff) metaObj.promptRemindersOff = true;
    if (typeof session.favoriteOrder === "number") metaObj.favoriteOrder = session.favoriteOrder;
    if (session.lastRewindUuid) metaObj.lastRewindUuid = session.lastRewindUuid;
    if (session.agentName) metaObj.agentName = session.agentName;
    if (session.sessionName) metaObj.sessionName = session.sessionName;
    // The stand-down end-session recorded (lib/session-end.js), so list-sessions
    // can tell an ended session from one that merely lost its runtime, across a
    // daemon restart. Written only while the record stands.
    if (session.endedBy && session.endedAt) {
      metaObj.endedBy = session.endedBy;
      metaObj.endedAt = session.endedAt;
    }
    if (session.loop) metaObj.loop = session.loop;
    // lr-db0437: persist the session's own model choice so it survives a
    // daemon restart / resume. Without this, session.model only ever lived
    // in memory — a restart silently reset every session back to whatever
    // the project/global default happened to be, indistinguishable from the
    // user never having picked a model at all.
    if (session.model) metaObj.model = session.model;
    // The session's own permission mode, so a resume or a restart keeps it
    // instead of taking whatever the project default is by then.
    if (session.permissionMode) metaObj.permissionMode = session.permissionMode;
    if (session.permissionMode !== undefined) metaObj.modeChosen = !!session.permissionMode; // undefined: not yet known
    // The session's own effort, betas, thinking and prompt expiry, kept the same
    // way. betas is written when it is an array, empty included: an empty list is
    // the choice "none", not "unset".
    if (session.effort) metaObj.effort = session.effort;
    if (Array.isArray(session.betas)) metaObj.betas = session.betas;
    if (session.thinking) metaObj.thinking = session.thinking;
    if (typeof session.thinkingBudget === "number") metaObj.thinkingBudget = session.thinkingBudget;
    // The session's own Codex approval policy, sandbox and web search.
    CODEX_KEYS.forEach(function (key) {
      var field = codexSessionField(key);
      if (session[field]) metaObj[field] = session[field];
    });
    if (typeof session.promptExpiryMinutes === "number") metaObj.promptExpiryMinutes = session.promptExpiryMinutes;
    // The session's additive settings file path, kept across resume and restart.
    if (session.settingsFile) metaObj.settingsFile = session.settingsFile;
    // Persist per-session "allow for session" tool grants (lr-8b2e) so they
    // survive daemon restart / resume-by-cliSessionId rehydration instead of
    // silently re-prompting. Only written when non-empty — grants that were
    // never given must stay absent, not round-trip as {}.
    if (session.allowedTools && Object.keys(session.allowedTools).length > 0) {
      metaObj.allowedTools = session.allowedTools;
    }
    // lr-f36626: durable AUTO-RESUME marker set by lib/memory-shed.js when a
    // session with a live background child was force-evicted under memory
    // pressure. Persisted (not just in-memory) so the marker survives a
    // daemon restart between the reclaim and the operator's next reconnect —
    // otherwise the "never a silent orphan" guarantee only holds until the
    // next process restart.
    if (session.pendingAutoResume) {
      metaObj.pendingAutoResume = true;
      if (session.pendingAutoResumeReason) metaObj.pendingAutoResumeReason = session.pendingAutoResumeReason;
      // Names of the agents a daemon shutdown interrupted, for the notice at
      // the next startup (lib/session-reclaim.js).
      var resumeAgents = sessionReclaim.sanitizeAgentLabels(session.pendingAutoResumeAgents);
      if (resumeAgents) metaObj.pendingAutoResumeAgents = resumeAgents;
    }
    // Durable title state: titleManuallySet (the operator renamed the session,
    // which always wins) and titleAutoGenerated (the title is the CLI's own,
    // see session-ai-title.js) must survive a daemon restart.
    // titleProvisional marks a title set from the raw first-message
    // truncation (project-user-message.js).
    if (session.titleAutoGenerated) metaObj.titleAutoGenerated = true;
    if (session.titleManuallySet) metaObj.titleManuallySet = true;
    if (session.titleProvisional) metaObj.titleProvisional = true;
    if (typeof session.turnCount === "number" && session.turnCount > 0) metaObj.turnCount = session.turnCount;
    // Which identity provider vouched for the session and at what grade. Only
    // present when a provider is configured: a plain session has no such field.
    if (session.identity) metaObj.identity = session.identity;
    // Chat the agent has not taken in, and text handed back to no page yet: what a
    // restart would otherwise lose (lib/queued-chat.js). Present only while any waits.
    var queued = queuedChat.durable(session);
    if (queued.length > 0) metaObj.queuedChat = queued;
    // Messages handed back to their author, which a new start of the agent leaves out.
    if (session.givenBack) metaObj.givenBack = session.givenBack;
    return JSON.stringify(metaObj);
  }

  // Whether memory holds the whole conversation, so the file may be written from it.
  function holdsWholeHistory(session) {
    return !!session._historyLoaded && !session._historyBaseIndex;
  }

  // Memory holding the whole conversation keeps it until the file has it all.
  function awaitsWholeWrite(session) {
    return !!session.cliSessionId && !session._historyBaseIndex && !historyMatchesDisk(session);
  }

  // Rewrite only the first (meta) line of an on-disk session file, keeping every
  // other byte. Returns false only when writing the whole file from memory is
  // right: there is no file, or its first line is not a meta line and it holds no
  // more entries than memory does. A file that cannot be read or written is
  // logged and left as it is.
  function rewriteMetaLineInPlace(session) {
    var sfPath = sessionFilePath(session.cliSessionId);
    var content;
    try {
      content = fs.readFileSync(sfPath);
    } catch (e) {
      if (e.code === "ENOENT") return false;
      logSwallowed("session", "session " + session.cliSessionId + " not saved: file read", e);
      return true;
    }
    var nl = content.indexOf(10);
    var first;
    try { first = JSON.parse(content.toString("utf8", 0, nl === -1 ? content.length : nl)); } catch (e) { first = null; }
    // The first line can be history: entries are appended before a first save.
    var rest = content;
    if (first && first.type === "meta") rest = content.subarray(nl === -1 ? content.length : nl + 1);
    else if (content.toString("utf8").split("\n").filter(Boolean).length <= session.history.length) return false;
    var meta = Buffer.from(buildMetaLine(session) + "\n");
    if (writeSessionFileAtomic(sfPath, Buffer.concat([meta, rest]))) session._fileModeSet = true;
    return true;
  }

  // Shared atomic write for every session-file save. The temp file is created
  // with mode 0600 (no chmod-after-write window) and is only renamed into
  // place if that succeeded; a failure is logged and nothing is installed.
  // Returns true when the file was installed.
  function writeSessionFileAtomic(sfPath, content) {
    var tmpPath = sfPath + ".tmp." + process.pid;
    var fd;
    try {
      // The creation mode only applies to a new file, so drop any leftover
      // temp file that may carry broader permissions.
      try { fs.unlinkSync(tmpPath); } catch (e) { logSwallowed("session", "stale temp unlink", e, { missingOk: true }); }
      fd = fs.openSync(tmpPath, "wx", 0o600);
      fs.writeFileSync(fd, content);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmpPath, sfPath);
      return true;
    } catch (e) {
      logSwallowed("session", "atomic session file write " + sfPath, e);
      if (fd !== undefined) try { fs.closeSync(fd); } catch (ce) { logSwallowed("session", "temp fd close", ce); }
      try { fs.unlinkSync(tmpPath); } catch (ue) { logSwallowed("session", "temp unlink", ue, { missingOk: true }); }
      return false;
    }
  }

  // lr-f940 (N1, top-3): has session.history changed since the last time it
  // was durably written to disk in full (either by a full saveSessionFile
  // rewrite, or by the normal doSendAndRecord + appendToSessionFile buffered
  // append path, which keeps disk in sync one entry at a time)?
  //
  // Tracked via length comparison rather than an opt-in flag callers must
  // remember to set: session._historyPersistedLength records how many
  // entries are known to be reflected on disk. doSendAndRecord increments it
  // by exactly one per durably-appended entry; a full rewrite here sets it to
  // session.history.length. ANY other direct mutation of session.history
  // (push/pop/slice/splice/reassignment — e.g. rewind trimming or fork
  // copying a new session's history wholesale) changes session.history.length
  // without updating the counter, so the mismatch is detected automatically
  // and a whole memory is written again — no caller needs to opt in, and no
  // pre-existing "loaded session save always does a full rewrite" contract
  // (lr-79c6's own regression test) is broken by adding this fast path.
  //
  // lr-2ea2a7: _historyPersistedLength is now the ABSOLUTE persisted count
  // (how many entries exist on disk total), not the heap array length —
  // once recordHistoryEntry() starts trimming the heap tail,
  // session.history.length alone under-counts what's actually durable.
  // _historyBaseIndex (count of entries trimmed off the head) plus the
  // current heap length recovers the absolute count for comparison. A
  // session that has never been trimmed keeps _historyBaseIndex === 0, so
  // this is exactly the pre-lr-2ea2a7 comparison for every existing caller
  // and regression test (lr-79c6, lr-f940).
  function historyMatchesDisk(session) {
    return (session._historyPersistedLength || 0) === (session._historyBaseIndex || 0) + session.history.length;
  }

  // lr-2ea2a7: single choke point for every session.history.push() in the
  // codebase (grep-guarded by test/session-history-cap-lr-2ea2a7.test.js —
  // no other file may call session.history.push directly). Responsible for:
  //   (a) pushing the entry when history is loaded in memory,
  //   (b) counting the entry in _historyPersistedLength: every caller pairs
  //       this with appendToSessionFile,
  //   (c) enforcing the bounded in-heap tail cap with hysteresis, advancing
  //       _historyBaseIndex by however many entries were trimmed off the head
  //       so absolute indices (messageUUIDs[].historyIndex, history_meta
  //       total/from, load_more_history before/target) stay valid.
  //
  // Only entries already durable on disk may ever be trimmed off the heap —
  // trimming is driven purely by HISTORY_INMEM_MAX against the CURRENT heap
  // length, and every heap entry at trim time was pushed here in call order,
  // so entries older than the trim point were appended (and, for the
  // doSendAndRecord path, buffer-flushed synchronously on every
  // loadSessionHistory/saveSessionFile call) before this trim ever runs.
  //
  // @param {object} session
  // @param {object} obj - the history entry to record
  function recordHistoryEntry(session, obj) {
    // Every user message the console sends passes here, whichever writer built
    // it, so the published per-message sender record covers all of them. Before
    // the history-loaded check: the record does not depend on the heap window.
    if (obj && obj.type === "user_message") senderRecorder.note(session, obj, defaultVendor);
    // The processor pushes the uuid entry just before it records this line.
    if (obj && obj.type === "message_uuid") capMessageUUIDs(session);
    if (!session._historyLoaded) return;
    session.history.push(obj);
    session._historyPersistedLength = (session._historyPersistedLength || 0) + 1;
    // Without an id nothing was appended: the next save owes these to the file.
    if (!session.cliSessionId) session._recordedWithoutId = (session._recordedWithoutId || 0) + 1;
    if (session.history.length > HISTORY_INMEM_MAX && !awaitsWholeWrite(session)) {
      var trimCount = session.history.length - HISTORY_INMEM_TRIM_TO;
      session.history.splice(0, trimCount);
      session._historyBaseIndex = (session._historyBaseIndex || 0) + trimCount;
    }
  }

  function saveSessionFile(session) {
    if (!session.cliSessionId || session.removed) return;
    userPresence.follow(session);
    // Flush any pending async-append buffer before rewriting the file so that
    // lines already queued by doSendAndRecord are not double-appended once the
    // timer fires after the atomic rename completes (lr-e0de).
    flushSessionBuffer(session);
    // Taken before any write, so a failed one cannot lead to entries written twice.
    var owed = session._recordedWithoutId || 0;
    session._recordedWithoutId = 0;
    try {
      // lr-f940 (N1, top-3): saveSessionFile() used to re-serialize the ENTIRE
      // in-memory history on every metadata-only mutation (title rename,
      // bookmark/favorite toggle, owner transfer, visibility change, agent
      // change, vendor bind) whenever the session's history happened to be
      // loaded (_historyLoaded) — the overwhelmingly common case for an
      // active/processing session, since that session is never LRU-evicted
      // (_lruEvictIfNeeded skips the active session and any isProcessing
      // session). That is an O(n) full-file rewrite (CPU + a second full
      // string in memory) for a change that only ever touches the meta line.
      //
      // So only the meta line is rewritten when history is unchanged since the
      // last durable write, and always when memory holds only part of the
      // conversation: the file is never replaced from such a memory.
      if (!holdsWholeHistory(session) || historyMatchesDisk(session)) {
        if (rewriteMetaLineInPlace(session)) {
          if (owed) session.history.slice(-owed).forEach(function (entry) { appendToSessionFile(session, entry); });
          if (session._historyLoaded && !historyMatchesDisk(session)) {
            var missing = (session._historyBaseIndex || 0) + session.history.length - (session._historyPersistedLength || 0);
            console.error("[session] " + session.cliSessionId + ": memory and file differ by " + missing +
              " entries; only part of the history is in memory, so the file's entries are kept as they are");
          }
          return;
        }
      }
      var meta = buildMetaLine(session);
      var lines = [meta];
      for (var i = 0; i < session.history.length; i++) {
        lines.push(JSON.stringify(session.history[i]));
      }
      var sfPath = sessionFilePath(session.cliSessionId);
      // Atomic write: temp file then rename, so a crash mid-write cannot
      // leave a truncated/corrupted session file.
      if (!writeSessionFileAtomic(sfPath, lines.join("\n") + "\n")) return;
      session._fileModeSet = true;
      // Memory and disk now agree. Entries left out at the head are counted
      // too, or every later save would differ.
      session._historyPersistedLength = (session._historyBaseIndex || 0) + session.history.length;
    } catch(e) {
      console.error("[session] Failed to save session file:", e.message);
    }
  }

  // Whether a file is there. Any failure other than "not there" throws.
  function fileIsThere(filePath) {
    try {
      fs.lstatSync(filePath);
      return true;
    } catch (e) {
      if (e.code === "ENOENT") return false;
      // A folder name too long for the system holds no file. A file name that
      // is too long comes from the id, and stays a failure.
      if (e.code === "ENAMETOOLONG" && Buffer.byteLength(path.basename(filePath)) <= 255) return false;
      throw e;
    }
  }

  function hadConversationId(session, id) {
    return session.cliSessionId === id || !!(session.earlierConversationIds && session.earlierConversationIds.has(id));
  }

  // The session gives up the id it has and remembers that it had it.
  function dropConversationId(session) {
    if (!session.cliSessionId) return;
    // What waits to be written belongs to the file of the id being given up.
    flushSessionBuffer(session);
    if (!session.earlierConversationIds) session.earlierConversationIds = new Set();
    session.earlierConversationIds.add(session.cliSessionId);
    session.cliSessionId = null;
  }

  // Why the session cannot have the id, or null.
  function conversationIdRefusal(session, id, takeOpts) {
    var other = null;
    var earlierHolder = null;
    sessions.forEach(function (s) {
      if (s === session) return;
      if (s.cliSessionId === id) other = s;
      else if (hadConversationId(s, id)) earlierHolder = s;
    });
    var inUse = "Another session of this project uses that conversation";
    if (other) return { reason: inUse, log: "session " + other.localId + " has it" };
    if (hadConversationId(session, id)) return null;
    try {
      if (!takeOpts.fromRecord && fileIsThere(sessionFilePath(id))) {
        return { reason: inUse, log: earlierHolder ? "the record of session " + earlierHolder.localId + " has it" : "a stored record has it" };
      }
      // With a Linux account per person, a conversation in the console's own
      // home belongs to a session that had it there, or that the console itself
      // resumes or forks it for.
      if (!takeOpts.consoleHomeAllowed && opts.agentUsesConsoleHome && !opts.agentUsesConsoleHome(session)) {
        var home = config.REAL_HOME || require("os").homedir();
        if (conversationPlace.conversationPaths(home, cwd, id).some(fileIsThere)) {
          return { reason: "This session has not had that conversation", log: "the console's own home has it", consoleHome: true };
        }
      }
    } catch (e) {
      return { reason: "The console could not check whether that conversation is in use", log: "the check failed: " + (e.code || e.message) };
    }
    return null;
  }

  // The one way a session gets a conversation id. The check and the taking run
  // with no wait between them. A session that is refused keeps the id it has.
  //   fromRecord: the session is being made from the stored record of the id.
  //   consoleHomeAllowed: the session is made from the id's stored record.
  // A refusal of an id that lies in the console's own home says so (consoleHome).
  //   quiet: the refusal is not logged again.
  function takeConversationId(session, id, takeOpts) {
    var how = takeOpts || {};
    if (id === session.cliSessionId) return { ok: true };
    var refusal = sessionIdGuard.isSafeSessionId(id)
      ? conversationIdRefusal(session, id, how)
      : { reason: "That is not a usable conversation id", log: "it is not a usable id" };
    if (refusal) {
      if (!how.quiet) console.warn("[sessions] conversation id not taken for session " + session.localId + ": " + refusal.log);
      return { ok: false, reason: refusal.reason, consoleHome: !!refusal.consoleHome };
    }
    dropConversationId(session);
    session.cliSessionId = id;
    return { ok: true };
  }

  // Moves a session to another vendor session id: a Codex rewind lands on the
  // thread it forked. The whole in-memory history is written under the new id
  // first and the old file is removed only once that write is in place, so a
  // failed write leaves the session as it was and a restart loads exactly one
  // session, never two with the same localId. A null id (a rewind to before the
  // first message) leaves the session without a file until its first turn names
  // a thread, as a new session has none. The caller holds the FULL history
  // (loadFullSessionHistory): a tail window would be written as the whole
  // conversation.
  function rekeySession(session, newCliSessionId) {
    var oldId = session.cliSessionId || null;
    var newId = newCliSessionId || null;
    if (newId === oldId) return;
    if (session._historyLoaded !== true || (session._historyBaseIndex || 0) !== 0) {
      throw new Error("The session's full history is not loaded, so its file cannot be moved");
    }
    // Throws for an id that does not pass, before the session takes it.
    var newFile = newId ? sessionFilePath(newId) : null;
    flushSessionBuffer(session);
    if (newId) {
      var taken = takeConversationId(session, newId);
      if (!taken.ok) throw new Error(taken.reason);
      var lines = [buildMetaLine(session)];
      for (var i = 0; i < session.history.length; i++) lines.push(JSON.stringify(session.history[i]));
      if (!writeSessionFileAtomic(newFile, lines.join("\n") + "\n")) {
        session.cliSessionId = oldId;
        throw new Error("The session file for the new thread could not be written");
      }
      session._fileModeSet = true;
    } else {
      dropConversationId(session);
    }
    session._historyPersistedLength = session.history.length;
    userPresence.follow(session);
    if (oldId) {
      try { fs.unlinkSync(sessionFilePath(oldId)); } catch (e) { logSwallowed("session", "old session file unlink", e, { missingOk: true }); }
    }
  }

  // --- Write buffer state for async append (Finding 1) ---
  // Per-session write buffer: localId -> { lines: string[], timer: Timeout|null }
  var _writeBuffers = {};

  // Flush all pending lines for a session synchronously.  Called on session
  // end and process exit — must be synchronous so no lines are lost.
  function flushSessionBuffer(session) {
    var buf = _writeBuffers[session.localId];
    if (!buf || buf.lines.length === 0) return;
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (!session.cliSessionId) {
      buf.lines = [];
      return;
    }
    try {
      var afPath = sessionFilePath(session.cliSessionId);
      fs.appendFileSync(afPath, buf.lines.join(""), { mode: 0o600 });
    } catch(e) {
      console.error("[session] Failed to flush session buffer:", e.message);
    }
    buf.lines = [];
  }

  // Flush from the batching timer/threshold (called "async" because it is
  // invoked off the hot path -- the 50ms timer or the 20-line threshold in
  // appendToSessionFile -- rather than synchronously inline with every
  // append). The write itself uses appendFileSync rather than
  // fs.promises.appendFile.
  //
  // This used to use fs.promises.appendFile. Because that write is not
  // awaited by its caller, a session-end/process-exit synchronous flush
  // (flushSessionBuffer) or a saveSessionFile() atomic rename could run
  // before the pending promise's write actually landed on disk -- appending
  // after a rename writes into a file that no longer exists at the recorded
  // path (silently lost), or interleaves with saveSessionFile's rewritten
  // content, corrupting replay order (lr-1bdb item D). Using appendFileSync
  // here removes the race outright: since Node's event loop is
  // single-threaded, a synchronous fs call cannot be interleaved with any
  // other JS (including another flush) -- every write for a given session is
  // trivially serialized in call order, with no in-flight promise that a
  // later synchronous flush could race.
  function _flushBufferAsync(session) {
    var buf = _writeBuffers[session.localId];
    if (!buf || buf.lines.length === 0) return;
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }
    if (!session.cliSessionId) {
      buf.lines = [];
      return;
    }
    var toWrite = buf.lines.join("");
    buf.lines = [];
    try {
      var afPath = sessionFilePath(session.cliSessionId);
      fs.appendFileSync(afPath, toWrite, { mode: 0o600 });
    } catch (e) {
      console.error("[session] Failed to async-flush session buffer:", e.message);
    }
  }

  function appendToSessionFile(session, obj) {
    if (!session.cliSessionId || session.removed) return;
    session.lastActivity = Date.now();

    // Ensure a buffer entry exists for this session.
    if (!_writeBuffers[session.localId]) {
      _writeBuffers[session.localId] = { lines: [], timer: null };
    }
    var buf = _writeBuffers[session.localId];
    buf.lines.push(JSON.stringify(obj) + "\n");

    // Set file mode exactly once at first append if saveSessionFile hasn't
    // done it yet (e.g. for sessions that receive appends before their first
    // full save).
    if (!session._fileModeSet && process.platform !== "win32") {
      // Tightens a pre-existing file; a not-yet-created one is made 0600 by
      // the flush's create mode.
      try { fs.chmodSync(sessionFilePath(session.cliSessionId), 0o600); } catch (chmodErr) { logSwallowed("session", "session file chmod", chmodErr, { missingOk: true }); }
      session._fileModeSet = true;
    }

    // Flush immediately if threshold reached; otherwise arm the 50ms timer.
    if (buf.lines.length >= 20) {
      _flushBufferAsync(session);
    } else if (!buf.timer) {
      buf.timer = setTimeout(function() {
        buf.timer = null;
        _flushBufferAsync(session);
      }, 50);
    }
  }

  // --- Lazy history load and LRU eviction (Findings 2 & 3) ---

  // Remove a localId from lruOrder (helper used by eviction and delete).
  function _lruRemove(localId) {
    var idx = lruOrder.indexOf(localId);
    if (idx !== -1) lruOrder.splice(idx, 1);
  }

  // Touch a session in the LRU order: move it to the most-recently-used end.
  function _lruTouch(localId) {
    _lruRemove(localId);
    lruOrder.push(localId);
  }

  // Unload a single session's history from memory (disk file remains the
  // source of truth) and drop it from the LRU order. Shared by the
  // one-at-a-time post-load eviction (_lruEvictIfNeeded) and the
  // pressure-driven bulk eviction (forceEvictToLimit, lr-5e70).
  //
  // Note: this never touches candidate.queryInstance — an evicted session's
  // live query (if any) keeps running; only its in-heap history window is
  // dropped and reloaded lazily on next access. That is what makes force-
  // eviction of a session with a live background child (lr-f36626) safe on
  // its own — the child process is not killed here. See forceEvictToLimit's
  // header for the escalation this enables.
  function _evictSession(candidate) {
    candidate.history = [];
    candidate._historyLoaded = false;
    // _historyLoaded=false alone already forces the meta-only save path on
    // the next saveSessionFile() regardless of _historyPersistedLength;
    // reset it for clarity so a future reload starts from a clean known
    // state (lr-f940 — see loadSessionHistory, which sets it correctly).
    candidate._historyPersistedLength = 0;
    // lr-2ea2a7: reset alongside _historyPersistedLength — the next
    // loadSessionHistory() tail-load recomputes this from the disk scan;
    // a stale non-zero value here would corrupt absolute-index math
    // (historyMatchesDisk, replay from/total) before that reload happens.
    candidate._historyBaseIndex = 0;
    // Rebuilt in full from disk by the next loadSessionHistory().
    candidate.messageUUIDs = [];
    _lruRemove(candidate.localId);
  }

  // Evict the least-recently-used loaded session if we are over the limit.
  // Never evicts the active session or one that is currently processing.
  function _lruEvictIfNeeded() {
    if (lruOrder.length <= LRU_HISTORY_LIMIT) return;
    for (var ei = 0; ei < lruOrder.length; ei++) {
      var candidateId = lruOrder[ei];
      if (candidateId === activeSessionId) continue;
      var candidate = sessions.get(candidateId);
      if (!candidate || candidate.isProcessing) continue;
      _evictSession(candidate);
      return;
    }
  }

  // lr-5e70: force-evict loaded sessions down to an arbitrary pressure limit,
  // driven by a MemoryHigh watermark crossing rather than the normal
  // post-load LRU check. Unlike _lruEvictIfNeeded (which evicts at most one
  // session per call, since it runs on every loadSessionHistory), this loops
  // until the limit is reached or no further candidate remains — a single
  // shedding pass may need to evict many sessions at once to bring memory
  // down quickly. Same exemptions as the normal LRU path: never evicts the
  // active session or an isProcessing session (skip-active-session and
  // skip-processing are both load-bearing invariants, not incidental).
  //
  // lr-f36626: a session with a live registered background child
  // (session.activeTaskToolIds non-empty) is a LAST-RESORT candidate, not an
  // exempt one — under real memory pressure the ceiling (lr-c10f6d) still
  // wins. Pass 1 below only evicts childless candidates; pass 2 falls back to
  // live-child candidates solely when pass 1 could not reach the limit alone.
  // Eviction here never kills the child (_evictSession never touches
  // queryInstance — see its header), so this is not the reap-and-orphan
  // failure mode lr-f36626 diagnosed; it only unloads in-heap history. The
  // caller (lib/memory-shed.js) uses reclaimedLiveChild to durably checkpoint
  // and notify both UI surfaces for each such session, per lr-f36626's
  // "never a silent orphan" requirement.
  //
  // @param {number} limit — target max loaded-session count after this call
  // @returns {{ evicted: number, reclaimedLiveChild: Array<object> }}
  //   reclaimedLiveChild holds the actual session objects (not just ids) that
  //   were evicted while carrying a live registered child, in eviction order.
  function forceEvictToLimit(limit) {
    var evicted = 0;
    var reclaimedLiveChild = [];
    var guard = lruOrder.length; // upper bound on loop iterations — no infinite loop

    function hasLiveChild(candidate) {
      return !!(candidate.activeTaskToolIds && Object.keys(candidate.activeTaskToolIds).length > 0);
    }

    // Pass 1: childless candidates only (the normal, non-escalated case).
    while (lruOrder.length > limit && guard-- > 0) {
      var evictedOne = false;
      for (var ei = 0; ei < lruOrder.length; ei++) {
        var candidateId = lruOrder[ei];
        if (candidateId === activeSessionId) continue;
        var candidate = sessions.get(candidateId);
        if (!candidate || candidate.isProcessing) continue;
        if (hasLiveChild(candidate)) continue; // deferred to pass 2
        _evictSession(candidate);
        evicted++;
        evictedOne = true;
        break;
      }
      if (!evictedOne) break; // no further childless candidate — stop, try pass 2
    }

    // Pass 2 (last resort): still over limit and childless candidates are
    // exhausted — fall back to live-child candidates so the memory ceiling
    // is never silently deferred to in favor of a background dispatch.
    guard = lruOrder.length;
    while (lruOrder.length > limit && guard-- > 0) {
      var evictedOne2 = false;
      for (var ej = 0; ej < lruOrder.length; ej++) {
        var candidateId2 = lruOrder[ej];
        if (candidateId2 === activeSessionId) continue;
        var candidate2 = sessions.get(candidateId2);
        if (!candidate2 || candidate2.isProcessing) continue;
        reclaimedLiveChild.push(candidate2);
        _evictSession(candidate2);
        evicted++;
        evictedOne2 = true;
        break;
      }
      if (!evictedOne2) break; // no further evictable candidate at all — stop
    }

    return { evicted: evicted, reclaimedLiveChild: reclaimedLiveChild };
  }

  // Parse every history line in a session's on-disk JSONL file (skipping the
  // meta line 0). Returns { lines: [parsedEntry, ...], messageUUIDs: [...] }
  // where messageUUIDs carries ABSOLUTE historyIndex values (position within
  // the full on-disk sequence, not any in-heap subset) — the wire contract
  // (messageUUIDs[].historyIndex, rewind/fork targeting) depends on this
  // being correct regardless of how much of `lines` a caller keeps in heap.
  // Shared by loadSessionHistory (tail-only) and loadFullSessionHistory
  // (keeps everything) so both stay consistent with the same parse pass.
  function _parseSessionFileLines(session) {
    var filePath = sessionFilePath(session.cliSessionId);
    var content;
    try { content = fs.readFileSync(filePath, "utf8"); } catch { content = ""; }
    var rawLines = content.trim().split("\n");
    var lines = [];
    var messageUUIDs = [];
    // Skip line 0 — it's the meta record, already loaded at startup.
    for (var j = 1; j < rawLines.length; j++) {
      if (!rawLines[j]) continue;
      var entry;
      try { entry = JSON.parse(rawLines[j]); } catch { continue; }
      if (entry.type === "message_uuid") {
        messageUUIDs.push(messageUUIDEntry(entry, lines.length));
      }
      lines.push(entry);
    }
    return { lines: lines, messageUUIDs: messageUUIDs };
  }

  // Synchronously load a session's history from disk if it has not been
  // loaded. lr-2ea2a7: loads only the TAIL (last HISTORY_INMEM_TRIM_TO
  // entries) into the heap array — on-disk JSONL, not the heap, is the
  // source of truth for full history. messageUUIDs is still reconstructed
  // in FULL (uuid + type + absolute historyIndex per entry is small — no
  // reason to cap it) by scanning every line, so rewind/fork targeting by
  // uuid keeps working for any point in the conversation, not just the tail.
  // session._historyBaseIndex records how many entries were skipped so
  // absolute-index math (historyMatchesDisk, history_meta total/from,
  // load_more_history) stays correct.
  function loadSessionHistory(session) {
    if (session._historyLoaded) {
      _lruTouch(session.localId);
      return;
    }
    if (!session.cliSessionId) {
      // Brand-new session with no file yet — history is already [] and that is correct.
      session._historyLoaded = true;
      return;
    }

    // Flush any buffered appends first so we read the full on-disk state.
    flushSessionBuffer(session);

    var parsed = _parseSessionFileLines(session);
    var allLines = parsed.lines;
    var skipCount = Math.max(0, allLines.length - HISTORY_INMEM_TRIM_TO);
    session.history = allLines.slice(skipCount);
    session._historyBaseIndex = skipCount;
    session.messageUUIDs = parsed.messageUUIDs;
    capMessageUUIDs(session);
    session._historyLoaded = true;
    // lr-f940 (N1): freshly loaded from disk — history exactly matches what
    // is durably persisted, so a subsequent metadata-only save can safely
    // take the meta-only fast path until something changes history.length.
    // lr-2ea2a7: persisted length is the ABSOLUTE on-disk count, not the
    // (possibly tail-trimmed) heap length — see historyMatchesDisk().
    session._historyPersistedLength = allLines.length;

    _lruTouch(session.localId);
    _lruEvictIfNeeded();
  }

  // lr-2ea2a7: cap-exempt full materialization. Used by rewind/fork, which
  // may target ANY point in the conversation — including one older than the
  // current tail-loaded window — and need the complete history in heap to
  // trim/copy/rewrite correctly. Callers MUST pair this with retrimHistory()
  // once done (or a save/switch), so the heap does not permanently hold an
  // unbounded history after the operation completes.
  function loadFullSessionHistory(session) {
    if (!session.cliSessionId) {
      session._historyLoaded = true;
      return;
    }
    flushSessionBuffer(session);
    var parsed = _parseSessionFileLines(session);
    session.history = parsed.lines;
    session._historyBaseIndex = 0;
    session.messageUUIDs = parsed.messageUUIDs;
    session._historyLoaded = true;
    session._historyPersistedLength = parsed.lines.length;
    _lruTouch(session.localId);
  }

  // lr-2ea2a7: re-apply the bounded tail cap after a loadFullSessionHistory()
  // call (or any other operation that grew the heap array past the cap
  // outside the normal recordHistoryEntry() append path — e.g. rewind's
  // truncation or fork's wholesale copy can each still legally exceed the
  // cap if the pre-trim conversation itself was long). Idempotent / no-op
  // when history is already within bounds.
  function retrimHistory(session) {
    capMessageUUIDs(session);
    if (session.history.length <= HISTORY_INMEM_MAX || awaitsWholeWrite(session)) return;
    var trimCount = session.history.length - HISTORY_INMEM_TRIM_TO;
    session.history.splice(0, trimCount);
    session._historyBaseIndex = (session._historyBaseIndex || 0) + trimCount;
  }

  // First line of a file, or null when it cannot be read. The meta line can be
  // long (queued chat text rides on it), so it reads on until the line ends
  // rather than stopping at a fixed size.
  // Throws on an open or read failure, so a caller that must tell "no line"
  // from "could not read" can.
  function readFirstLineStrict(filePath) {
    var fd;
    try {
      fd = fs.openSync(filePath, "r");
      var buf = Buffer.alloc(4096);
      var offset = 0;
      var chunks = [];
      var lineEnd = -1;
      while (lineEnd === -1) {
        var bytesRead = fs.readSync(fd, buf, 0, 4096, offset);
        if (bytesRead === 0) break;
        var piece = Buffer.from(buf.subarray(0, bytesRead));
        lineEnd = piece.indexOf(10);
        chunks.push(lineEnd === -1 ? piece : piece.subarray(0, lineEnd));
        offset += bytesRead;
      }
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { logSwallowed("session", "meta line fd close", e); }
    }
  }

  function readFirstLine(filePath) {
    try { return readFirstLineStrict(filePath); } catch (e) { return null; }
  }

  // The text of the first recorded user message, read from the head of the
  // session file only (bounded), or null. History is otherwise lazy-loaded, so
  // a restore that needs one prompt must not load it all.
  var FIRST_PROMPT_SCAN_BYTES = 65536;
  function readFirstPrompt(cliSessionId) {
    var fd;
    try {
      fd = fs.openSync(sessionFilePath(cliSessionId), "r");
      var buf = Buffer.alloc(FIRST_PROMPT_SCAN_BYTES);
      var n = fs.readSync(fd, buf, 0, FIRST_PROMPT_SCAN_BYTES, 0);
      var lines = buf.subarray(0, n).toString("utf8").split("\n");
      // The last line may be cut by the bound: it is not parsed.
      for (var li = 1; li < lines.length - 1; li++) {
        var rec;
        try { rec = JSON.parse(lines[li]); } catch { continue; }
        if (rec && rec.type === "user_message" && typeof rec.text === "string" && rec.text.trim()) return rec.text;
      }
      return null;
    } catch (e) {
      logSwallowed("session", "first prompt read for a restored title", e, { missingOk: true });
      return null;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { logSwallowed("session", "first prompt fd close", e); }
    }
  }

  // Looks up the vendor the session's stored meta line records. Three states:
  // "present" (vendor set), "absent" (the meta was read and records no vendor,
  // or there is no file yet) and "error" (the file could not be opened, read or
  // parsed). Only "absent" may be bound to a default; an error says nothing
  // about the session's real vendor.
  function lookupMetaVendor(session) {
    if (!session || !session.cliSessionId) return { state: "absent", vendor: null };
    var line;
    try {
      line = readFirstLineStrict(sessionFilePath(session.cliSessionId));
    } catch (e) {
      if (e && e.code === "ENOENT") return { state: "absent", vendor: null };
      return { state: "error", vendor: null };
    }
    if (!line) return { state: "absent", vendor: null };
    var meta;
    try { meta = JSON.parse(line); } catch (e) { return { state: "error", vendor: null }; }
    if (meta && meta.type === "meta" && typeof meta.vendor === "string" && meta.vendor) {
      return { state: "present", vendor: meta.vendor };
    }
    return { state: "absent", vendor: null };
  }

  // The recorded vendor, or null when there is none or it could not be read.
  function readMetaVendor(session) {
    return lookupMetaVendor(session).vendor;
  }

  function loadSessions() {
    var files;
    try { files = fs.readdirSync(sessionsDir); } catch { return; }

    // Clean up stale temp files from interrupted atomic writes
    for (var ti = 0; ti < files.length; ti++) {
      if (files[ti].indexOf(".tmp.") !== -1) {
        try { fs.unlinkSync(path.join(sessionsDir, files[ti])); } catch (e) { logSwallowed("session", "stale session file unlink", e, { missingOk: true }); }
      }
    }

    var loaded = [];
    for (var i = 0; i < files.length; i++) {
      if (!files[i].endsWith(".jsonl")) continue;
      // Read only the first line (meta record) — history is lazy-loaded on demand.
      var firstLine = readFirstLine(path.join(sessionsDir, files[i]));
      if (firstLine === null) continue;

      var meta;
      try { meta = JSON.parse(firstLine); } catch { continue; }
      if (meta.type !== "meta" || !meta.cliSessionId) continue;

      var fileMtime = 0;
      try { fileMtime = fs.statSync(path.join(sessionsDir, files[i])).mtimeMs; } catch (e) { logSwallowed("session", "session file stat", e, { missingOk: true }); }
      loaded.push({ meta: meta, mtime: fileMtime });
    }

    loaded.sort(function(a, b) { return a.meta.createdAt - b.meta.createdAt; });

    for (var i = 0; i < loaded.length; i++) {
      var m = loaded[i].meta;
      var localId = nextLocalId++;
      var session = {
        localId: localId,
        queryInstance: null,
        messageQueue: null,
        cliSessionId: m.cliSessionId,
        blocks: {},
        sentToolResults: {},
        pendingPermissions: Object.create(null),
        pendingAskUser: Object.create(null),
        // Hydrate previously-granted "allow for session" tool decisions from
        // durable state (lr-8b2e); default to {} only when none was saved so
        // grants that were never given remain empty, not re-prompted.
        // Sanitized (lr-8b2e hardening) so a malformed/injected persisted
        // record cannot silently auto-approve a tool.
        allowedTools: utils.sanitizeAllowedTools(m.allowedTools),
        isProcessing: false,
        title: m.title || "",
        createdAt: m.createdAt || Date.now(),
        lastActivity: loaded[i].mtime || m.createdAt || Date.now(),
        // History is not loaded yet; populated lazily by loadSessionHistory().
        history: [],
        _historyLoaded: false,
        // lr-2ea2a7: count of entries trimmed off the head of the in-heap
        // history array; absolute index = _historyBaseIndex + heapOffset.
        // Set for real by loadSessionHistory() once history is actually
        // loaded (tail-only load skips this many entries from disk).
        _historyBaseIndex: 0,
        messageUUIDs: [],
        lastRewindUuid: m.lastRewindUuid || null,
        // File mode already correct on disk — skip chmod on first append.
        _fileModeSet: true,
      };
      if (m.vendor) session.vendor = m.vendor;
      if (m.agentName) session.agentName = m.agentName;
      if (m.sessionName) session.sessionName = m.sessionName;
      if (typeof m.endedBy === "string" && m.endedBy && typeof m.endedAt === "string" && m.endedAt) {
        session.endedBy = m.endedBy;
        session.endedAt = m.endedAt;
      }
      if (m.loop) session.loop = m.loop;
      // The saved permission mode, through the same check as any mode entering
      // the server. One that fails it (a bypass written while the server
      // allowed it, or by hand) loads as "default" and says so. The vendor
      // check waits for query start, when the vendor's capabilities are known.
      var stored = sessionSettings.storedSessionSettings(m);
      if (stored.permissionMode) {
        var savedMode = savedModeOrDefault(stored.permissionMode);
        if (savedMode.error) {
          console.warn("[sessions] saved permission mode " + logField(m.permissionMode) + " of session " + logField(m.cliSessionId) + " refused (" + savedMode.error + "); using default");
        }
        stored.permissionMode = savedMode.mode;
      }
      Object.assign(session, stored);
      if (typeof m.settingsFile === "string" && m.settingsFile) session.settingsFile = m.settingsFile;
      if (m.ownerId) session.ownerId = m.ownerId;
      session.sessionVisibility = m.sessionVisibility || "shared";
      session.bookmarked = !!m.bookmarked;
      session.archived = m.archived === true;
      session.keepAlive = m.keepAlive === true;
      session.promptRemindersOff = m.promptRemindersOff === true;
      session.favoriteOrder = typeof m.favoriteOrder === "number" ? m.favoriteOrder : null;
      // lr-f36626: restore the durable AUTO-RESUME marker across a daemon
      // restart — see buildMetaLine's write side for why this must persist.
      if (m.pendingAutoResume) {
        session.pendingAutoResume = true;
        session.pendingAutoResumeReason = m.pendingAutoResumeReason || null;
        session.pendingAutoResumeAgents = sessionReclaim.sanitizeAgentLabels(m.pendingAutoResumeAgents);
      }
      // lr-62157d: restore auto-title state across a daemon restart — see
      // buildMetaLine's write side for why this must persist. Without this,
      // the guards at sdk-message-processor.js/sdk-bridge.js always saw
      // false/0 after a restart no matter what actually happened before it.
      session.titleAutoGenerated = !!m.titleAutoGenerated;
      session.titleManuallySet = !!m.titleManuallySet;
      session.titleProvisional = !!m.titleProvisional;
      // A session saved with the placeholder title takes its name, else the
      // first line of its first prompt. The next save writes it.
      if (sessionTitle.isPlaceholderTitle(session.title) && !session.titleManuallySet) {
        var better = sessionTitle.restoredTitle(
          { title: session.title, sessionName: session.sessionName, titleManuallySet: session.titleManuallySet },
          session.sessionName ? null : readFirstPrompt(m.cliSessionId)
        );
        if (better) {
          session.title = better;
          session.titleProvisional = better !== session.sessionName;
        }
      }
      session.turnCount = typeof m.turnCount === "number" ? m.turnCount : 0;
      if (m.identity) {
        var identityRecord = require("./identity/record").sanitizeRecord(m.identity);
        if (identityRecord) session.identity = identityRecord;
      }
      // Chat that was waiting when the daemon last stopped: no agent holds it now,
      // so it is handed back the first time a page shows the session.
      queuedChat.loadParked(session, m.queuedChat);
      if (Array.isArray(m.givenBack)) session.givenBack = m.givenBack;
      sessions.set(localId, session);
    }
  }

  // Load persisted sessions from disk
  loadSessions();

  // Drain all write buffers synchronously on process exit to prevent trailing
  // event loss when the daemon shuts down cleanly.
  // Registered with the shared exit flusher, not as a listener of its own:
  // one process listener per project tripped the MaxListeners warning at
  // startup. sm.destroy() unregisters it when the project is torn down.
  function _onProcessExit() {
    sessions.forEach(function(session) {
      flushSessionBuffer(session);
    });
  }
  var unregisterExitFlush = registerExitFlush(_onProcessExit);

  function getActiveSession() {
    return sessions.get(activeSessionId) || null;
  }

  var resolveLoopInfo = null; // optional callback: (loopId) => { name, source } or null

  function setResolveLoopInfo(fn) {
    resolveLoopInfo = fn;
  }

  // The part of a session's list entry that no client changes. `active` and
  // `unread` hold their place in the key order and are set per client.
  function mapSessionBase(s) {
    var loop = s.loop ? Object.assign({}, s.loop) : null;
    if (loop && loop.loopId && resolveLoopInfo) {
      var info = resolveLoopInfo(loop.loopId);
      if (info) {
        if (info.name) loop.name = info.name;
        if (info.source) loop.source = info.source;
      }
    }
    return {
      id: s.localId,
      cliSessionId: s.cliSessionId || null,
      title: s.title || "New Session",
      active: false,
      isProcessing: s.isProcessing,
      compacting: !!s.compacting,
      waiting: sessionLiveness.activityOf(s) === sessionLiveness.ACTIVITY.WAITING,
      lastActivity: s.lastActivity || s.createdAt || 0,
      loop: loop,
      ownerId: s.ownerId || null,
      sessionVisibility: s.sessionVisibility || "shared",
      bookmarked: !!s.bookmarked,
      archived: !!s.archived,
      keepAlive: !!s.keepAlive,
      promptRemindersOff: !!s.promptRemindersOff,
      favoriteOrder: typeof s.favoriteOrder === "number" ? s.favoriteOrder : null,
      unread: 0,
      vendor: s.vendor || null,
      agentName: s.agentName || null,
    };
  }

  function entryForClient(base, clientActiveId, wsUnread) {
    var isActive = (typeof clientActiveId === "number") ? base.id === clientActiveId : base.id === activeSessionId;
    return Object.assign({}, base, { active: isActive, unread: (wsUnread || {})[base.id] || 0 });
  }

  function mapSessionForClient(s, clientActiveId, wsUnread) {
    return entryForClient(mapSessionBase(s), clientActiveId, wsUnread);
  }

  function getVisibleSessions() {
    return [...sessions.values()].filter(function (s) {
      if (s.hidden) return false;
      return true;
    });
  }

  // Sends the list now, to every client, from the state at this moment.
  function sendSessionListNow() {
    listDirty = false;
    var allVisible = getVisibleSessions();
    // Built once per broadcast: each client adds only its own active, unread
    // and visibility filter.
    var bases = new Map();
    allVisible.forEach(function (s) { bases.set(s, mapSessionBase(s)); });
    if (sendEach) {
      // Per-client filtering (multi-user mode)
      sendEach(function (ws, filterFn) {
        if (ws.readyState !== 1) return;
        var filtered = filterFn ? allVisible.filter(filterFn) : allVisible;
        var clientActiveId = ws._clagenticActiveSession;
        var wsUnread = ws._clagenticUnread || {};
        ws.send(JSON.stringify({
          type: "session_list",
          sessions: filtered.map(function (s) { return entryForClient(bases.get(s), clientActiveId, wsUnread); }),
        }));
      });
    } else if (send) {
      send({
        type: "session_list",
        sessions: allVisible.map(function (s) { return entryForClient(bases.get(s)); }),
      });
    }
  }

  // The list reaches clients once per tick, after every change made in it.
  function broadcastSessionList() {
    scheduleSessionListBroadcast();
  }

  // For the caller whose next message depends on the client already holding the
  // list (switchSession: session_switched, then the list, then the history).
  function broadcastSessionListNow() {
    if (managerDestroyed) return;
    sendSessionListNow();
  }

  // A new session takes its mode at creation and keeps it (it is saved with the
  // session): the mode the creator names, else the project's default. Before the
  // project has loaded its default (the session made while this manager is
  // built) there is none to give; lib/project.js gives it once it does.
  function giveStartingMode(session, sessionOpts) {
    var mode;
    if (sessionOpts && sessionOpts.permissionMode) {
      // Named by the creator, or read from a stored record on resume: checked
      // like any mode that enters the server, with the session's vendor once
      // that vendor has reported what it can run.
      var vendorCaps = capabilitiesByVendor && (sessionOpts.vendor || defaultVendor)
        ? capabilitiesByVendor[sessionOpts.vendor || defaultVendor] : null;
      var verdict = checkPermissionMode(sessionOpts.permissionMode, {
        supportedModes: vendorCaps && Array.isArray(vendorCaps.permissionModes) ? vendorCaps.permissionModes : null,
      });
      if (!verdict.ok) {
        console.warn("[sessions] permission mode " + logField(sessionOpts.permissionMode) + " refused for a new session (" + verdict.error + "); using default");
      }
      mode = verdict.ok ? sessionOpts.permissionMode : "default";
    } else { // null: a copy or a record without a choice
      mode = sessionOpts && sessionOpts.permissionMode === null ? null : (_instance || {})._savedDefaultMode;
    }
    if (mode !== undefined) session.permissionMode = mode;
  }

  // A new session takes the saved defaults for effort, betas and thinking at
  // creation and keeps them (they are saved with the session), so a later change
  // of a default never reaches it and no other session's pick can. Before the
  // project has loaded its defaults there are none to give; adoptDefaultSettings
  // gives them once it does.
  function giveStartingSettings(session) {
    var d = _instance;
    if (!d) return;
    if (!session.effort && d._savedDefaultEffort) session.effort = d._savedDefaultEffort;
    if (!Array.isArray(session.betas) && Array.isArray(d._savedDefaultBetas)) session.betas = d._savedDefaultBetas.slice();
    if (!session.thinking && d._savedDefaultThinking) session.thinking = d._savedDefaultThinking;
    if (!session.thinkingBudget && d._savedDefaultThinkingBudget) session.thinkingBudget = d._savedDefaultThinkingBudget;
    CODEX_KEYS.forEach(function (key) {
      var field = codexSessionField(key);
      var saved = savedCodexDefault(d, key);
      if (!session[field] && saved) session[field] = saved;
    });
  }

  function createSession(sessionOpts, targetWs) {
    var localId = nextLocalId++;
    var session = {
      localId: localId,
      queryInstance: null,
      messageQueue: null,
      cliSessionId: null,
      blocks: {},
      sentToolResults: {},
      pendingPermissions: Object.create(null),
      pendingAskUser: Object.create(null),
      allowedTools: Object.create(null),
      isProcessing: false,
      title: "",
      titleAutoGenerated: false,
      turnCount: 0,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      history: [],
      _historyLoaded: true, // new in-memory session — nothing to load from disk
      _historyBaseIndex: 0, // lr-2ea2a7: nothing trimmed yet
      messageUUIDs: [],
      ownerId: (sessionOpts && sessionOpts.ownerId) || null,
      sessionVisibility: (sessionOpts && sessionOpts.sessionVisibility) || "shared",
      bookmarked: false,
      favoriteOrder: null,
      vendor: (sessionOpts && sessionOpts.vendor) || null,
      agentName: (sessionOpts && sessionOpts.agentName) || null,
      sessionName: (sessionOpts && sessionOpts.sessionName) || null,
      settingsFile: (sessionOpts && sessionOpts.settingsFile) || null,
    };
    // Settings the creator names are the session's own; defaults fill the rest.
    Object.assign(session, sessionSettings.carriedSessionSettings(sessionOpts || {}));
    giveStartingMode(session, sessionOpts);
    giveStartingSettings(session);
    // A creator that names a conversation gets no session when it is refused.
    if (sessionOpts && sessionOpts.cliSessionId) {
      var taken = takeConversationId(session, sessionOpts.cliSessionId);
      if (!taken.ok) throw new Error(taken.reason);
    }
    sessions.set(localId, session);
    // activate:false has the meaning it has in resumeSession: the session is
    // created and listed, but no client's active session (and not
    // activeSessionId) changes. For an IPC-opened session nobody asked to look
    // at: switching would move every connected tab off the session it is on.
    if (sessionOpts && sessionOpts.activate === false) {
      broadcastSessionList();
    } else {
      switchSession(localId, targetWs);
    }
    return session;
  }

  // Create a session without switching to it (used for mate/background sessions)
  function createSessionRaw(sessionOpts) {
    var localId = nextLocalId++;
    var session = {
      localId: localId,
      queryInstance: null,
      messageQueue: null,
      cliSessionId: null,
      blocks: {},
      sentToolResults: {},
      pendingPermissions: Object.create(null),
      pendingAskUser: Object.create(null),
      allowedTools: Object.create(null),
      isProcessing: false,
      title: "",
      titleAutoGenerated: false,
      turnCount: 0,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      history: [],
      _historyLoaded: true, // new in-memory session — nothing to load from disk
      _historyBaseIndex: 0, // lr-2ea2a7: nothing trimmed yet
      messageUUIDs: [],
      ownerId: (sessionOpts && sessionOpts.ownerId) || null,
      sessionVisibility: (sessionOpts && sessionOpts.sessionVisibility) || "shared",
      bookmarked: false,
      favoriteOrder: null,
      vendor: (sessionOpts && sessionOpts.vendor) || null,
      agentName: (sessionOpts && sessionOpts.agentName) || null,
    };
    giveStartingMode(session, sessionOpts);
    giveStartingSettings(session);
    sessions.set(localId, session);
    return session;
  }

  // Initial replay payload size. Lowered from 200 to reduce client-side
  // layout work on resume — older items are loaded progressively on
  // scroll-up via the existing pagination path.
  var HISTORY_PAGE_SIZE = 100;

  // Hard cap on how many additional turn-boundary steps a page window may be
  // extended backward by when searching for visible content (lr-c24b). Each
  // step is itself bounded by HISTORY_PAGE_SIZE (see findTurnBoundary), so the
  // total worst-case scan is MAX_VISIBILITY_EXTENSIONS * HISTORY_PAGE_SIZE —
  // bounded, not unbounded (codex engrams 2026-05-27/29 flagged unbounded
  // backward scans as a structural trap for this exact pagination path).
  var MAX_VISIBILITY_EXTENSIONS = 5;

  // One assistant reply is stored as a run of consecutive delta records. A page
  // that starts inside the run renders the reply as two messages, so a start
  // index inside a run moves back to the run's first record. The scan is
  // bounded by the run itself, which is one message the client must render
  // whole anyway.
  function alignToDeltaRunStart(history, index) {
    while (index > 0 && history[index] && history[index].type === "delta" &&
           history[index - 1] && history[index - 1].type === "delta") {
      index--;
    }
    return index;
  }

  // Scan backward from the END of history (hard-capped at HISTORY_PAGE_SIZE) to
  // find the most recent user_message. This ensures the initial replay window
  // always starts at a clean turn boundary rather than mid-stream, regardless of
  // how large the most recent turn is. For a session whose last user_message is
  // at index N near the end, this returns N → typically ~10-100 events replayed
  // instead of thousands.
  function findLastTurnStart(history) {
    var searchFloor = Math.max(0, history.length - HISTORY_PAGE_SIZE);
    for (var i = history.length - 1; i >= searchFloor; i--) {
      if (history[i] && history[i].type === "user_message") return i;
    }
    // No turn boundary found within the window — hard-cap at searchFloor.
    return searchFloor;
  }

  // Scan backward from targetIndex (capped at HISTORY_PAGE_SIZE below it) to find
  // the nearest user_message turn boundary. Used by load_more_history scroll-up
  // pagination to align the prepended page to a clean turn start. Falls back to
  // targetIndex if no boundary is found within the window — a partial turn at
  // the top is preferable to an unbounded backward scan, except that the top
  // never falls inside a delta run (alignToDeltaRunStart).
  function findTurnBoundary(history, targetIndex) {
    var searchFloor = Math.max(0, targetIndex - HISTORY_PAGE_SIZE);
    for (var i = targetIndex; i >= searchFloor; i--) {
      if (history[i] && history[i].type === "user_message") return i;
    }
    return alignToDeltaRunStart(history, targetIndex);
  }

  // Returns true when history[from..to) contains at least one event that
  // app-messages.js will render as a new visible message (lr-c24b). A page
  // window can otherwise land entirely on invisible-yield events (todo/task
  // bookkeeping, hidden plan tools, state events, thinking deltas) and render
  // zero bubbles even though it advanced historyFrom.
  function sliceHasVisibleEvent(history, from, to) {
    for (var i = from; i < to; i++) {
      if (isVisibleHistoryEvent(history[i])) return true;
    }
    return false;
  }

  // Extend a turn-boundary-aligned page window backward, one turn boundary at
  // a time, until the slice [from, to) contains at least one visibly-rendering
  // event or from reaches 0 — capped at MAX_VISIBILITY_EXTENSIONS additional
  // steps so the scan stays bounded even for pathological all-invisible runs.
  // `to` never changes; only `from` moves backward.
  function extendWindowForVisibility(history, from, to) {
    var steps = 0;
    while (from > 0 && !sliceHasVisibleEvent(history, from, to) && steps < MAX_VISIBILITY_EXTENSIONS) {
      var next = findTurnBoundary(history, from - 1);
      if (next >= from) break; // no further progress possible — avoid an infinite loop
      from = next;
      steps++;
    }
    return from;
  }

  // fromIndex (when passed) is an ABSOLUTE index per the wire contract — no
  // current caller passes one (see call sites below), but the contract is
  // preserved for future callers. Internally this function works with the
  // heap array (session.history) using HEAP-RELATIVE offsets, translating to
  // absolute only at the boundary (history_meta.total/from and each
  // messageUUIDs-adjacent index the client already tracks) — lr-2ea2a7.
  // A shallow copy of a history entry carrying its absolute index (`_hidx`), the
  // key under which the client files the message node the entry begins. A copy,
  // so the recorded entry is never changed. Anything that is not an object has
  // no place to carry it and passes through.
  function stampHistoryIndex(entry, absoluteIndex) {
    if (!entry || typeof entry !== "object") return entry;
    return Object.assign({}, entry, { _hidx: absoluteIndex });
  }

  function replayHistory(session, fromIndex, targetWs, transform) {
    // Ensure history is in memory before replaying.
    loadSessionHistory(session);

    var _send = (targetWs && sendTo) ? function (obj) { sendTo(targetWs, obj); } : send;
    var baseIndex = session._historyBaseIndex || 0;
    var heapLen = session.history.length;
    var total = baseIndex + heapLen; // absolute total per the wire contract
    var heapFrom;
    if (typeof fromIndex === "number") {
      // Caller-supplied fromIndex is absolute; translate to heap-relative and
      // clamp to the trimmed head (a caller cannot request replay from below
      // baseIndex — that range no longer exists in heap; see
      // load_more_history in project-sessions.js for the disk-backed path
      // that serves ranges below baseIndex).
      heapFrom = Math.max(0, fromIndex - baseIndex);
    } else if (heapLen <= HISTORY_PAGE_SIZE) {
      heapFrom = 0;
    } else {
      // Start from the most recent complete turn within the PAGE_SIZE window.
      // max() ensures we never go past the hard floor even if the last turn
      // start somehow lands below it.
      var hardFloor = Math.max(0, heapLen - HISTORY_PAGE_SIZE);
      var lastTurn = findLastTurnStart(session.history);
      heapFrom = alignToDeltaRunStart(session.history, Math.max(hardFloor, lastTurn));
      // Same yield guarantee as load_more_history (lr-c24b): a turn
      // dominated by invisible-yield events (todo/task bookkeeping, hidden
      // plan tools, thinking deltas) can otherwise replay zero visible
      // bubbles on initial resume.
      heapFrom = extendWindowForVisibility(session.history, heapFrom, heapLen);
    }

    _send({ type: "history_meta", total: total, from: baseIndex + heapFrom });

    var annotatePrompt = prompts.replayAnnotator(session, session.history, heapFrom);
    for (var i = heapFrom; i < heapLen; i++) {
      var _item = session.history[i];
      // Skip internal bookkeeping entries not meant for the UI
      if (_item && _item.type === "digest_checkpoint") continue;
      _item = annotatePrompt(_item);
      _send(stampHistoryIndex(transform ? transform(_item) : readableEntry(_item), baseIndex + i));
    }

    // Find the last result message in the full history for accurate context data
    var lastUsage = null;
    var lastModelUsage = null;
    var lastCost = null;
    var lastStreamInputTokens = null;
    for (var j = heapLen - 1; j >= 0; j--) {
      if (session.history[j].type === "result") {
        var r = session.history[j];
        lastUsage = r.usage || null;
        lastModelUsage = r.modelUsage || null;
        lastCost = r.cost != null ? r.cost : null;
        lastStreamInputTokens = r.lastStreamInputTokens || null;
        break;
      }
    }

    _send({ type: "history_done", lastUsage: lastUsage, lastModelUsage: lastModelUsage, lastCost: lastCost, lastStreamInputTokens: lastStreamInputTokens, contextUsage: session.lastContextUsage || null });
  }

  // Why `user` may not fork the session, or "".
  function forkRefusal(session, user) {
    return opts.forkRefusal ? opts.forkRefusal(session, user) : "";
  }

  // The session_switched payload, built here for every sender (a switch and a
  // reconnect's hydration) so the two cannot drift. The vendor is the same
  // resolution a query uses (session, stored meta, project default); building
  // the message only reads it and binds nothing. `vendorSource` tells the client
  // an unreadable meta from an absent vendor. The model is the session's own
  // effective model so a client hydrating from this message alone never guesses
  // the shared default. hasHistory is the caller's, as each counts it its own way.
  function buildSessionSwitchedMessage(session, hasHistory, viewer) {
    var resolved = resolveVendor(session, { lookupMetaVendor: lookupMetaVendor, defaultVendor: defaultVendor });
    var caps = (resolved.vendor && (capabilitiesByVendor || {})[resolved.vendor]) || {};
    var message = { type: "session_switched", id: session.localId, cliSessionId: session.cliSessionId || null, loop: session.loop || null, vendor: resolved.vendor || null, vendorSource: vendorSourceLabel(resolved.source), model: effectiveSessionModel(session, _instance), mode: effectiveSessionMode(session, _instance), modeChosen: !!session.permissionMode, hasHistory: !!hasHistory, capabilities: caps, isProcessing: !!session.isProcessing, agentName: session.agentName || null, compacting: !!session.compacting, needsOwner: needsOwner(session, opts.severalPeople) };
    var noFork = viewer ? forkRefusal(session, viewer) : "";
    if (noFork) message.forkRefusal = noFork;
    return message;
  }

  // The session's background task list for a client that starts viewing it,
  // from the same state every later change is sent from; null for an agent
  // without background tasks, which is told nothing.
  function buildBackgroundTasksMessage(session) {
    var resolved = resolveVendor(session, { lookupMetaVendor: lookupMetaVendor, defaultVendor: defaultVendor });
    var caps = (resolved.vendor && (capabilitiesByVendor || {})[resolved.vendor]) || {};
    return caps.backgroundTasks === true ? taskPanel.snapshotMessage(session) : null;
  }

  // What a person is shown is remembered at once, however they got there, so a
  // restart brings them back to it (lib/user-presence.js).
  function rememberShown(ws, session) {
    var user = ws._clagenticUser;
    userPresence.setPresence(opts.getProjectSlug && opts.getProjectSlug(), user ? user.id : "_default", session);
  }

  // `redraw`: the page shows this session already and its history has changed.
  function switchSession(localId, targetWs, transform, redraw) {
    if (!sessions.has(localId)) {
      // Only send structured error when a client ws is the initiator. Internal
      // callers (createSession, deleteSession, resumeSession, project-loop) pass
      // targetWs=null and are always trusted.
      if (targetWs && sendTo) {
        sendTo(targetWs, { type: "error", error: "Session not found" });
      }
      return;
    }
    var session = sessions.get(localId);

    // Access check for client-initiated switches. Defer to users.canAccessSession
    // (same rules as getVisibleSessions / server-palette). Internal callers
    // (targetWs=null) bypass this gate — they operate on already-validated session
    // references.
    //
    // No-auth / single-user connections have _clagenticUser === null (set by
    // project-connection.js:92 as wsUser || null). In that deployment there is
    // no user identity to check — the connection is the implicit owner.  We skip
    // the gate entirely for null users so that _clagenticActiveSession is still
    // bound below, keeping the live-broadcast filter (doSendAndRecord /
    // doSendToSession) in sync.  Authenticated users who lack access are still
    // rejected by canAccessSession. (regression introduced by dca60a7, lr-690b)
    if (targetWs) {
      var requestingUser = targetWs._clagenticUser || null;
      if (requestingUser) {
        // Use { visibility: "public" } so canAccessProject passes and the
        // session-level ownership/visibility rules do the real work.
        if (!users.canAccessSession(requestingUser.id, session, { visibility: "public" })) {
          if (sendTo) sendTo(targetWs, { type: "error", error: "Access denied" });
          return;
        }
      }
      // null requestingUser = no-auth deployment; fall through to bind _clagenticActiveSession.
    }

    activeSessionId = localId;
    if (targetWs) {
      targetWs._clagenticActiveSession = localId;
      // A redraw is not its person coming here.
      if (!redraw) rememberShown(targetWs, session);
      // Clear unread for this session (multi-user)
      if (targetWs._clagenticUnread) targetWs._clagenticUnread[localId] = 0;
    } else if (sendEach) {
      // No specific target: update all connected clients (server-initiated switch)
      sendEach(function (ws) {
        ws._clagenticActiveSession = localId;
        rememberShown(ws, session);
      });
    }
    // Update LRU when a session is switched to (history will be loaded in replayHistory).
    _lruTouch(localId);

    // In multi-user mode with a specific client, only send to that client
    var _send = (targetWs && sendTo) ? function (obj) { sendTo(targetWs, obj); } : send;

    var _switchedMsg = buildSessionSwitchedMessage(session, (session._historyLoaded ? session.history.length > 0 : !!session.cliSessionId), targetWs && targetWs._clagenticUser);
    if (redraw) _switchedMsg.redraw = true;
    var _sessionVendor = _switchedMsg.vendor;
    _send(_switchedMsg);
    // The actor can name a person, so it is never part of a message that can be
    // broadcast: with no target page it goes only to pages that may read this.
    if (session.identityActor) {
      if (targetWs && sendTo) sendTo(targetWs, identityMessage(session));
      else doSendToSession(session, identityMessage(session));
    }
    // Send vendor-specific slash commands
    var _vendorCmds = slashCommandsFor(session, _sessionVendor) || [];
    _send({ type: "slash_commands", commands: _vendorCmds, vendor: _sessionVendor });
    broadcastSessionListNow();
    replayHistory(session, undefined, targetWs, transform);

    if (session.isProcessing) {
      _send({ type: "status", status: "processing" });
    }

    var _tasksMsg = buildBackgroundTasksMessage(session);
    if (_tasksMsg) _send(_tasksMsg);

    // Re-present every prompt still awaiting the operator.
    prompts.pendingMessages(session).forEach(_send);

    // Re-send active mention indicator so returning clients restore the mate avatar state
    if (session._mentionInProgress && session._mentionActiveMateId) {
      _send({ type: "mention_processing", mateId: session._mentionActiveMateId, active: true });
    }

    sendWaitingChat(session, targetWs);
  }

  // The chat that still waits, for a page that has just replayed the session's
  // history: after a switch to it and after a connect into it.
  function sendWaitingChat(session, targetWs) {
    var _send = (targetWs && sendTo) ? function (obj) { sendTo(targetWs, obj); } : send;

    // Chat the agent has not taken in. The page rebuilt its transcript and holds no
    // queued item of its own (a reload, a second tab), so it is told what is still
    // waiting and draws it again. Text the server handed back (the daemon
    // restarted, or the query closed) is sent on every show until a page
    // acknowledges it with queued_message_ack; a page restores an id at most once.
    queuedChat.pending(session).forEach(function (p) {
      var tracked = { type: "queued_message_tracked", messageId: p.messageId, text: p.text, pastes: p.pastes, imageCount: p.imageCount, unconfirmed: p.unconfirmed };
      // Send now was pressed: the page draws it as sending, never as queued again.
      if (p.sendNow) tracked.sendNow = true;
      _send(tracked);
    });
    // A switch with no page of its own sends no text that has an author.
    queuedChat.parked(session, targetWs).forEach(function (p) {
      _send(Object.assign({ type: "queued_message_cancelled", result: "dropped", sessionId: session.localId }, p));
    });
  }

  function cleanupMentionSessions(session) {
    if (session._mentionSessions) {
      var mateIds = Object.keys(session._mentionSessions);
      for (var mi = 0; mi < mateIds.length; mi++) {
        try { session._mentionSessions[mateIds[mi]].close(); } catch (e) { logSwallowed("session", "mention session close", e); }
      }
      session._mentionSessions = {};
    }
  }

  // Stops a deleted session's live work and removes its file. Each step is
  // best-effort: one failing must not leave the later ones undone.
  function teardownSessionRuntime(session) {
    // A stream may end after this: nothing is recorded or saved for the session
    // any more, and nothing that waited for it is started.
    session.removed = true;
    session.pendingMessages = [];
    try { stopTurn(session); } catch (e) { logSwallowed("session", "abort on delete", e); }
    // Close SDK query to terminate the underlying claude child process
    if (session.queryInstance && typeof session.queryInstance.close === "function") {
      try { session.queryInstance.close(); } catch (e) { logSwallowed("session", "query close on delete", e); }
    }
    session.queryInstance = null;
    if (session.messageQueue) {
      try { session.messageQueue.end(); } catch (e) { logSwallowed("session", "message queue end on delete", e); }
    }
    if (session.worker) {
      try { session.worker.kill(); } catch (e) { logSwallowed("session", "worker kill on delete", e); }
      session.worker = null;
    }
    if (session.cliSessionId) {
      try { fs.unlinkSync(sessionFilePath(session.cliSessionId)); } catch (e) { logSwallowed("session", "session file unlink", e, { missingOk: true }); }
    }
  }

  // lr-0827ba (PEACHES follow-up): explicit notification that a session was
  // deleted, carrying its localId, so the client can prune any per-session
  // state it tracks (e.g. rate-limit-state.js's armed-schedule map and
  // background reset timers) instead of leaking it forever. Prior to this,
  // the only client-observable signal was a fresh session_list broadcast
  // that simply omitted the deleted id — nothing told the client WHICH id(s)
  // disappeared, so nothing could target cleanup at them.
  //
  // Each id goes only to the clients that could read the session. The session
  // is gone by now, so the deleters keep it in `removedSessions` until this
  // broadcast has used it; an id with no kept session goes to no one.
  function broadcastSessionDeleted(localIds) {
    var ids = Array.isArray(localIds) ? localIds : [localIds];
    var visited = 0;
    if (sendEach) {
      sendEach(function (ws, canRead) {
        visited++;
        var mine = canRead ? ids.filter(function (id) {
          var gone = removedSessions.get(id);
          return !!gone && canRead(gone);
        }) : ids;
        if (mine.length > 0 && ws.readyState === 1) ws.send(JSON.stringify({ type: "session_deleted", ids: mine }));
      });
    }
    // No per-client delivery to make (no client enumerator, or no client
    // connected): the plain broadcast has no one to over-tell.
    if (visited === 0) send({ type: "session_deleted", ids: ids });
    ids.forEach(function (id) { removedSessions.delete(id); });
  }

  // The session made because a person deleted the last one is theirs.
  function createReplacement(targetWs) {
    var user = targetWs && targetWs._clagenticUser;
    createSession(user ? { ownerId: user.id } : null, targetWs);
  }

  // Where a person goes when the session on screen was deleted: the newest of
  // the others, else one of their own. With several people, of those only one
  // they may read and that is not a blank session of nobody.
  function switchAfterDeletion(targetWs) {
    var remaining = [...sessions.keys()];
    var user = targetWs && targetWs._clagenticUser;
    if (user && opts.severalPeople && opts.severalPeople()) {
      remaining = remaining.filter(function (id) {
        var session = sessions.get(id);
        return !isNobodysBlank(session, opts.severalPeople) && users.canAccessSession(user.id, session, { visibility: "public" });
      });
    }
    if (remaining.length > 0) switchSession(remaining[remaining.length - 1], targetWs);
    else createReplacement(targetWs);
  }

  // Whether a deletion takes away what the deleting person has on screen,
  // whoever opened a session last; without a connection, the last one opened.
  function wasOnScreen(ids, targetWs) {
    var on = targetWs && targetWs._clagenticActiveSession;
    return ids.indexOf(typeof on === "number" ? on : activeSessionId) !== -1;
  }

  function deleteSession(localId, targetWs) {
    var session = sessions.get(localId);
    if (!session) return;

    // Drain any pending write buffer before removing the session.
    flushSessionBuffer(session);
    delete _writeBuffers[localId];
    _lruRemove(localId);

    cleanupMentionSessions(session);
    // Settled before the abort below so no abort listener records an event
    // into a history that is about to be deleted.
    prompts.cancelSession(session, "session_deleted", { record: false, source: promptSource.CANCEL.SESSION_END });

    teardownSessionRuntime(session);

    removedSessions.set(localId, session);
    sessions.delete(localId);
    broadcastSessionDeleted(localId);
    onSessionDeleted(localId);
    onSessionRemoved(session);

    // With no page asking, or one that has gone, only the pages on the removed
    // session move on.
    if ((!targetWs || targetWs.readyState !== 1) && sendEach) {
      if (activeSessionId === localId) activeSessionId = [...sessions.keys()].pop() || null;
      sendEach(function (ws) {
        if (ws._clagenticActiveSession === localId && ws.readyState === 1) switchAfterDeletion(ws);
      });
      broadcastSessionList();
    } else if (sessions.size === 0 || wasOnScreen([localId], targetWs)) {
      switchAfterDeletion(targetWs);
    } else {
      broadcastSessionList();
    }
  }

  function deleteSessionQuiet(localId) {
    var session = sessions.get(localId);
    if (!session) return;

    // Drain any pending write buffer before removing the session.
    flushSessionBuffer(session);
    delete _writeBuffers[localId];
    _lruRemove(localId);

    cleanupMentionSessions(session);
    prompts.cancelSession(session, "session_deleted", { record: false, source: promptSource.CANCEL.SESSION_END });
    teardownSessionRuntime(session);
    removedSessions.set(localId, session);
    sessions.delete(localId);
    onSessionDeleted(localId);
    onSessionRemoved(session);
  }

  function deleteSessionsBulk(localIds, targetWs) {
    if (!Array.isArray(localIds) || localIds.length === 0) return;

    var seen = {};
    var ids = [];
    for (var i = 0; i < localIds.length; i++) {
      var id = localIds[i];
      if (typeof id !== "number" || seen[id] || !sessions.has(id)) continue;
      seen[id] = true;
      ids.push(id);
    }
    if (ids.length === 0) return;

    var deletedActive = wasOnScreen(ids, targetWs);
    for (var j = 0; j < ids.length; j++) deleteSessionQuiet(ids[j]);
    broadcastSessionDeleted(ids);

    if (sessions.size === 0 || deletedActive) {
      switchAfterDeletion(targetWs);
    } else {
      broadcastSessionList();
    }
  }

  function doSendToSession(session, obj) {
    stampActivityLocalId(session, obj);
    // Send to active clients without recording to history/disk (ephemeral data)
    if (sendEach) {
      var data = JSON.stringify(obj);
      sendEach(function (ws, canRead) {
        if (canRead && !canRead(session)) return;
        if (ws._clagenticActiveSession === session.localId && ws.readyState === 1) {
          ws.send(data);
        }
      });
    } else if (session.localId === activeSessionId) {
      send(obj);
    }
  }

  // Text that will not be sent goes back to its author's pages; another page
  // only drops the item it drew. With no author, sendAll gives it to every page.
  function doHandBack(session, messageId, restore, cause, sendAll) {
    var frame = Object.assign({ type: "queued_message_cancelled", messageId: messageId, result: "dropped", cause: cause, sessionId: session.localId }, queuedChat.forPage(restore));
    if (!restore.author || !sendEach) return sendAll(frame);
    var mine = JSON.stringify(frame);
    var others = JSON.stringify({ type: "queued_message_cancelled", messageId: messageId, result: "cancelled" });
    sendEach(function (ws, canRead) {
      if (canRead && !canRead(session)) return;
      if (ws._clagenticActiveSession !== session.localId || ws.readyState !== 1) return;
      ws.send(queuedChat.isFor(restore, ws) ? mine : others);
    });
  }

  // Live only, to the clients on the session that are its owner's.
  function doSendToOwner(session, obj) {
    if (!sendEach) return;
    var data = JSON.stringify(obj);
    sendEach(function (ws, canRead) {
      if (canRead && !canRead(session)) return;
      if (ws._clagenticActiveSession !== session.localId || ws.readyState !== 1) return;
      if (ws._clagenticUser && ws._clagenticUser.id === session.ownerId) ws.send(data);
    });
  }

  function doSendAndRecord(session, obj) {
    // A removed session is neither told nor counted as unread.
    if (session.removed) return;
    stampActivityLocalId(session, obj);
    // Stamp every recorded message so history replay preserves original times
    if (!obj._ts) obj._ts = Date.now();
    // If history has not been loaded from disk yet, do not trigger a load just
    // to append — the append path writes directly to the file buffer.  History
    // will be loaded lazily on the next switchSession/replayHistory call.
    // lr-f940 (N1): this entry is queued for a durable append (below) that
    // saveSessionFile's flushSessionBuffer() call always drains before
    // checking historyMatchesDisk() — safe to count it as persisted now so
    // a later metadata-only save can still take the meta-only fast path.
    // lr-2ea2a7: routes through recordHistoryEntry() so this session — even
    // when isProcessing keeps it permanently exempt from LRU eviction below —
    // still has its in-heap history bounded to a tail window.
    recordHistoryEntry(session, obj);
    appendToSessionFile(session, obj);
    // The client files each message node under the history index of the entry
    // that began it, so it can page evicted nodes back in. The stamp goes on the
    // wire copy only: the recorded entry stays as it is on disk. An unloaded
    // history was not pushed to, so there is no index to name.
    var wire = session._historyLoaded
      ? stampHistoryIndex(obj, (session._historyBaseIndex || 0) + session.history.length - 1)
      : obj;
    if (sendEach) {
      // Multi-user: send to clients whose active session matches this one
      var data = JSON.stringify(wire);
      var ioData = null;
      sendEach(function (ws, canRead) {
        // A client that cannot read this session gets nothing of it: no
        // stream, no activity marker carrying its id.
        if (canRead && !canRead(session)) return;
        if (ws._clagenticActiveSession === session.localId) {
          if (ws.readyState === 1) ws.send(data);
        } else if (session.isProcessing && !session._ioThrottle) {
          if (!ioData) ioData = JSON.stringify({ type: "session_io", id: session.localId });
          if (ws.readyState === 1) ws.send(ioData);
        }
        // Track unread: increment on "done" for clients not viewing this session
        // Only count if session has no owner (my session) or owner matches this client
        if (obj.type === "done" && ws._clagenticActiveSession !== session.localId) {
          var _isMySession = !session.ownerId || (ws._clagenticUser && ws._clagenticUser.id === session.ownerId);
          if (_isMySession) {
            if (!ws._clagenticUnread) ws._clagenticUnread = {};
            ws._clagenticUnread[session.localId] = (ws._clagenticUnread[session.localId] || 0) + 1;
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({ type: "session_unread", id: session.localId, count: ws._clagenticUnread[session.localId] }));
            }
          }
        }
      });
      if (session.isProcessing && !session._ioThrottle && ioData) {
        session._ioThrottle = true;
        setTimeout(function () { session._ioThrottle = false; }, 80);
      }
    } else if (session.localId === activeSessionId) {
      send(wire);
    }
    // Notify server for cross-project unread tracking. Pass the session's
    // own localId (lr-0aa7b6) so cross-project unread can be attributed to
    // the SPECIFIC session that finished, not just "this project has an
    // unread somewhere" — localId alone is only unique within this
    // project's SessionManager (nextLocalId is a per-project counter), so
    // the receiving side must pair it with the source project's slug
    // (already known to the caller wired in server.js) to form a globally
    // unique key.
    if (obj.type === "done") onSessionDone(session.localId);
  }

  function resumeSession(cliSessionId, opts, targetWs) {
    // The id names a file under sessionsDir; declining here keeps an unvalidated
    // id from reaching saveSessionFile for any caller.
    if (!sessionIdGuard.isSafeSessionId(cliSessionId)) return null;
    // If a session with this cliSessionId already exists, just switch to it. A
    // fork is a new session, so it is refused below instead.
    var existing = null;
    sessions.forEach(function (s) {
      if (s.cliSessionId === cliSessionId) existing = s;
    });
    if (existing && !(opts && opts.fork)) {
      existing.lastActivity = Date.now();
      switchSession(existing.localId, targetWs);
      return existing;
    }

    var cliHistory = (opts && opts.history) || [];
    var title = (opts && opts.title) || "Resumed session";
    var localId = nextLocalId++;
    var session = {
      localId: localId,
      queryInstance: null,
      messageQueue: null,
      cliSessionId: null,
      blocks: {},
      sentToolResults: {},
      pendingPermissions: Object.create(null),
      pendingAskUser: Object.create(null),
      // Hydrate previously-granted "allow for session" tool decisions from
      // durable state (lr-8b2e); default to {} only when none was saved.
      // Sanitized (lr-8b2e hardening) so a malformed/injected persisted
      // record cannot silently auto-approve a tool.
      allowedTools: utils.sanitizeAllowedTools(opts && opts.allowedTools),
      isProcessing: false,
      title: title,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      history: cliHistory,
      _historyLoaded: true, // caller provided history directly
      // lr-2ea2a7: resumeSession's cliHistory is caller-provided full history
      // (readCliSessionHistory / fork's forkHistory slice) with absolute
      // index 0 as its own start — no entries have been trimmed off it yet.
      _historyBaseIndex: 0,
      messageUUIDs: [],
      bookmarked: false,
      favoriteOrder: null,
    };
    Object.assign(session, sessionSettings.carriedSessionSettings(opts || {}));
    // A session resumed from its stored record keeps the mode saved with it.
    giveStartingMode(session, opts);
    giveStartingSettings(session);
    if (opts && opts.sessionName) {
      // The resume is never refused over a name: when another session holds it,
      // this one comes back unnamed and saveSessionFile below clears the meta.
      var nameHolder = findNameHolder(sessions, opts.sessionName, localId);
      if (nameHolder) {
        console.warn("[sessions] resume of " + cliSessionId + ": name " + JSON.stringify(opts.sessionName) +
          " is held by session " + nameHolder.localId + "; resumed unnamed");
      } else {
        session.sessionName = opts.sessionName;
      }
    }
    if (opts && opts.sessionVisibility) session.sessionVisibility = opts.sessionVisibility;
    if (opts && opts.ownerId) session.ownerId = opts.ownerId;
    // Anything but a fork resumes what is stored under the id.
    var taken = takeConversationId(session, cliSessionId, { fromRecord: !(opts && opts.fork), consoleHomeAllowed: !!(opts && opts.stored) });
    if (!taken.ok) throw Object.assign(new Error(taken.reason), { consoleHome: taken.consoleHome });
    sessions.set(localId, session);
    saveSessionFile(session);
    // activate:false is for a resume nobody asked to look at (injected input):
    // switching would move every connected client off the session it is on.
    if (!(opts && opts.activate === false)) switchSession(localId, targetWs);
    return session;
  }

  // --- Spawn initial session only if no persisted sessions ---
  if (sessions.size === 0) {
    createSession();
  } else {
    // Activate the most recently used session
    var allSessions = [...sessions.values()];
    var mostRecent = allSessions[0];
    for (var i = 1; i < allSessions.length; i++) {
      if ((allSessions[i].lastActivity || 0) > (mostRecent.lastActivity || 0)) {
        mostRecent = allSessions[i];
      }
    }
    activeSessionId = mostRecent.localId;
  }

  // lr-2ea2a7: read a session's FULL history straight from disk without
  // touching any in-memory session state (session.history, _historyLoaded,
  // messageUUIDs, LRU order). Used by search, which previously called
  // loadSessionHistory() and so permanently loaded full history for up to 50
  // sessions into heap on every content search — itself an unbounded-growth
  // path this fix closes, not just the isProcessing leak. For a session
  // whose history IS already loaded, disk is still queried directly (rather
  // than reading session.history) so search results are identical regardless
  // of a session's current load state — no special-casing needed here, and
  // no risk of a stale/trimmed heap view producing incomplete search hits.
  function readSessionHistoryFromDisk(session) {
    if (!session.cliSessionId) return [];
    flushSessionBuffer(session);
    return _parseSessionFileLines(session).lines.map(readableEntry);
  }

  // The newest stored history entry `accept` takes, or null. A bounded reverse
  // read of the session file: memory is the chunk, not the history, and no
  // session state is touched. Throws when the file cannot be read.
  function findNewestHistoryEntry(session, accept, whole) {
    if (!session.cliSessionId) return null;
    flushSessionBuffer(session);
    return sessionFileScan.findNewestEntry(sessionFilePath(session.cliSessionId), accept, undefined, whole);
  }

  // canSee (optional): predicate over a session; a session it rejects is
  // skipped before its title or any of its content is examined.
  function searchSessions(query, canSee) {
    if (!query) return [];
    var q = query.toLowerCase();
    var results = [];
    sessions.forEach(function (session) {
      if (canSee && !canSee(session)) return;
      var titleMatch = (session.title || "New Session").toLowerCase().indexOf(q) !== -1;
      var contentMatch = false;
      if (titleMatch) {
        // Skip content search when title already matches — avoids a disk
        // read for sessions that are guaranteed to appear in results anyway.
      } else {
        var diskHistory = readSessionHistoryFromDisk(session);
        for (var i = 0; i < diskHistory.length; i++) {
          var entry = diskHistory[i];
          if ((entry.type === "delta" || entry.type === "user_message" || entry.type === "mention_user" || entry.type === "mention_response") && entry.text) {
            if (entry.text.toLowerCase().indexOf(q) !== -1) {
              contentMatch = true;
              break;
            }
          }
        }
      }
      if (titleMatch || contentMatch) {
        results.push({
          id: session.localId,
          cliSessionId: session.cliSessionId || null,
          title: session.title || "New Session",
          active: session.localId === activeSessionId,
          isProcessing: session.isProcessing,
          lastActivity: session.lastActivity || session.createdAt || 0,
          matchType: titleMatch && contentMatch ? "both" : titleMatch ? "title" : "content",
        });
      }
    });
    return results;
  }

  function searchSessionContent(localId, query) {
    if (!query) return { hits: [], total: 0 };
    var session = sessions.get(localId);
    if (!session) return { hits: [], total: 0 };

    // lr-2ea2a7: streaming disk scan — does NOT call loadSessionHistory() and
    // does NOT mutate session.history/_historyLoaded/LRU state. historyIndex
    // values below are already absolute (disk line order), matching the
    // wire contract with no translation needed.
    var history = readSessionHistoryFromDisk(session);

    var q = query.toLowerCase();
    var qLen = query.length;
    var hits = [];

    // Assistant turns can consist of many streaming deltas (especially Codex,
    // where agentMessage/delta fragments arrive in small chunks). We accumulate
    // delta text per turn, scan for ALL occurrences of the query across the
    // accumulated buffer, then map each occurrence back to the historyIndex of
    // the delta that contains its starting offset. This catches multiple
    // matches within a single turn and also matches that straddle delta
    // boundaries.
    var turnBuffer = "";
    var turnSegments = []; // [{ start, end, historyIndex, ts }]

    function pushScalarHits(text, historyIndex, role, ts) {
      if (!text) return;
      var lower = text.toLowerCase();
      var from = 0;
      while (true) {
        var idx = lower.indexOf(q, from);
        if (idx === -1) break;
        var s = Math.max(0, idx - 15);
        var e = Math.min(text.length, idx + qLen + 15);
        var snippet = (s > 0 ? "…" : "") + text.substring(s, e) + (e < text.length ? "…" : "");
        hits.push({ historyIndex: historyIndex, snippet: snippet, role: role, ts: ts });
        from = idx + qLen;
      }
    }

    function flushTurn() {
      if (!turnBuffer || turnSegments.length === 0) {
        turnBuffer = "";
        turnSegments = [];
        return;
      }
      var lowerBuf = turnBuffer.toLowerCase();
      var from = 0;
      var segCursor = 0;
      while (true) {
        var idx = lowerBuf.indexOf(q, from);
        if (idx === -1) break;
        // Advance segCursor to the segment containing idx.
        while (segCursor < turnSegments.length - 1 && turnSegments[segCursor].end <= idx) {
          segCursor++;
        }
        var seg = turnSegments[segCursor];
        var s = Math.max(0, idx - 15);
        var e = Math.min(turnBuffer.length, idx + qLen + 15);
        var snippet = (s > 0 ? "…" : "") + turnBuffer.substring(s, e) + (e < turnBuffer.length ? "…" : "");
        hits.push({ historyIndex: seg.historyIndex, snippet: snippet, role: "assistant", ts: seg.ts });
        from = idx + qLen;
      }
      turnBuffer = "";
      turnSegments = [];
    }

    for (var i = 0; i < history.length; i++) {
      var entry = history[i];
      var t = entry.type;
      if (t === "user_message" || t === "mention_user") {
        flushTurn();
        pushScalarHits(entry.text, i, t === "user_message" ? "user" : "assistant", entry._ts || null);
      } else if (t === "delta" && entry.text) {
        turnSegments.push({
          start: turnBuffer.length,
          end: turnBuffer.length + entry.text.length,
          historyIndex: i,
          ts: entry._ts || null,
        });
        turnBuffer += entry.text;
      } else if (t === "mention_response" && entry.text) {
        flushTurn();
        pushScalarHits(entry.text, i, "assistant", entry._ts || null);
      }
    }
    flushTurn();
    return { hits: hits, total: history.length };
  }

  var _migrationFailedIds = {};
  // Brings the agents' own session titles to the console's. Each session is
  // handled by its OWN agent (never the project's default one), and only when
  // that agent can list and rename its sessions; a title the operator did not
  // choose goes only to an agent that takes it as its own. `vendorSessions` is the bridge's
  // { listVendorSessions(vendor, opts?), renameVendorSession(session, title),
  // listsPerOwner? }: with the last set, each owner's sessions are listed apart.
  function migrateSessionTitles(vendorSessions) {
    var byVendor = {};
    sessions.forEach(function(s) {
      if (!s.cliSessionId || !s.title || s.title === "New Session" || s.title === "Resumed session"
          || _migrationFailedIds[s.cliSessionId]) return;
      var vendor = resolveVendor(s, { lookupMetaVendor: lookupMetaVendor, defaultVendor: defaultVendor }).vendor;
      var caps = vendor && capabilitiesByVendor ? capabilitiesByVendor[vendor] : null;
      if (!caps || caps.sessionList !== true || caps.sessionRename !== true) return;
      if (!s.titleManuallySet && caps.provisionalTitleSync !== true) return;
      var group = JSON.stringify([vendor, vendorSessions.listsPerOwner ? s.ownerId || null : null]);
      (byVendor[group] = byVendor[group] || []).push({ session: s, cliSessionId: s.cliSessionId, title: s.title });
    });
    Object.keys(byVendor).forEach(function(group) {
      var candidates = byVendor[group];
      var listOpts = vendorSessions.listsPerOwner ? { session: candidates[0].session } : undefined;
      migrateVendorTitles(vendorSessions, JSON.parse(group)[0], candidates, listOpts);
    });
  }

  function migrateVendorTitles(vendorSessions, vendor, candidates, listOpts) {
    vendorSessions.listVendorSessions(vendor, listOpts).then(function(sdkSessions) {
      var sdkTitles = {};
      for (var i = 0; i < sdkSessions.length; i++) {
        if (sdkSessions[i].customTitle) {
          sdkTitles[sdkSessions[i].sessionId] = sdkSessions[i].customTitle;
        }
      }
      var toMigrate = candidates.filter(function(item) {
        var relayTitle = (item.title || "").trim();
        var sdkTitle = (sdkTitles[item.cliSessionId] || "").trim();
        return sdkTitle !== relayTitle;
      });
      if (toMigrate.length === 0) return;
      var migrated = 0;
      var failed = 0;
      var chain = Promise.resolve();
      for (var j = 0; j < toMigrate.length; j++) {
        (function(item) {
          chain = chain.then(function() {
            return vendorSessions.renameVendorSession(item.session, item.title.trim()).then(function(done) {
              if (done && done.ran) migrated++;
            }).catch(function(e) {
              failed++;
              _migrationFailedIds[item.cliSessionId] = true;
            });
          });
        })(toMigrate[j]);
      }
      chain.then(function() {
        if (migrated > 0) {
          console.log("[session] Migrated " + migrated + " session title(s) to SDK format");
        }
        if (failed > 0) {
          console.log("[session] Skipped " + failed + " session(s) (CLI session not found for current user)");
        }
      }).catch(function(e) {
        console.error("[session] Migration chain failed:", e.message || e);
      });
    }).catch(function(e) { logSwallowed("session", "title migration listing", e); });
  }

  // lr-041af8: captured once so internal functions (e.g. switchSession, which
  // may be invoked either as sm.switchSession(...) or directly by another
  // internal function like createSession — `this` is not reliably bound in
  // the latter case) can read ad hoc properties external callers set directly
  // on the returned instance (sm.currentModel, sm.modelsByVendor, etc.) that
  // were never declared as closure variables in this file.
  var _instance;

  _instance = {
    get activeSessionId() { return activeSessionId; },
    get nextLocalId() { return nextLocalId; },
    draftMark: draftMark,
    // slashCommands and slashCommandsByVendor store {name, desc, type}[] (lr-1c7f).
    // Previously string[]; now enriched objects. Setters are generic pass-through.
    get slashCommands() { return slashCommands; },
    set slashCommands(v) { slashCommands = v; },
    get slashCommandsByVendor() { return slashCommandsByVendor; },
    setSlashCommandsForVendor: function(vendor, cmds) {
      slashCommandsByVendor[vendor] = cmds || [];
    },
    getSlashCommandsForVendor: function(vendor) {
      return slashCommandsByVendor[vendor] || [];
    },
    slashCommandsFor: slashCommandsFor,
    get capabilitiesByVendor() { return capabilitiesByVendor; },
    set capabilitiesByVendor(v) { capabilitiesByVendor = v; },
    get defaultVendor() { return defaultVendor; },
    set defaultVendor(v) { defaultVendor = v; },
    readMetaVendor: readMetaVendor,
    lookupMetaVendor: lookupMetaVendor,
    sessions: sessions,
    sessionsDir: sessionsDir,
    // Once the project has loaded its default mode: a session made before
    // the default was known takes
    // that default now and keeps it, so a later change of the default does not
    // move it. In memory only; it is saved with the session's next write.
    adoptDefaultMode: function (mode) {
      sessions.forEach(function (s) { if (s.permissionMode === undefined) s.permissionMode = mode; });
    },
    // Same idea for effort, betas and thinking, once the project has loaded its
    // saved defaults: a session saved before sessions kept them takes the
    // defaults now and keeps them. In memory only; saved with the next write.
    adoptDefaultSettings: function () {
      sessions.forEach(giveStartingSettings);
    },
    HISTORY_PAGE_SIZE: HISTORY_PAGE_SIZE,
    getActiveSession: getActiveSession,
    createSession: createSession,
    createSessionRaw: createSessionRaw,
    switchSession: switchSession,
    sendWaitingChat: sendWaitingChat,
    deleteSession: deleteSession,
    deleteSessionQuiet: deleteSessionQuiet,
    deleteSessionsBulk: deleteSessionsBulk,
    resumeSession: resumeSession,
    mapSessionForClient: mapSessionForClient,
    broadcastSessionList: broadcastSessionList,
    broadcastSessionListNow: broadcastSessionListNow,
    broadcastSessionDeleted: broadcastSessionDeleted,
    getTotalUnread: function (ws) {
      var unreadMap = (ws && ws._clagenticUnread) ? ws._clagenticUnread : {};
      var total = 0;
      var keys = Object.keys(unreadMap);
      for (var i = 0; i < keys.length; i++) {
        total += unreadMap[keys[i]] || 0;
      }
      return total;
    },
    saveSessionFile: saveSessionFile,
    rekeySession: rekeySession,
    takeConversationId: takeConversationId,
    dropConversationId: dropConversationId,
    appendToSessionFile: appendToSessionFile,
    loadSessionHistory: loadSessionHistory,
    // lr-2ea2a7: cap-exempt full materialization + re-trim, for rewind/fork
    // consumers in project-sessions.js that may target a point older than
    // the current tail-loaded window.
    loadFullSessionHistory: loadFullSessionHistory,
    retrimHistory: retrimHistory,
    // lr-2ea2a7: the single choke point every session.history.push() site
    // must route through — see the grep-guard test.
    recordHistoryEntry: recordHistoryEntry,
    // Per-message sender record (lib/message-sender-record.js): the processor
    // flushes a session's held records once its vendor session id is known and
    // binds a vendor turn id to the message that started it.
    flushSenderRecords: function (session) { senderRecorder.flush(session, defaultVendor); },
    bindSenderTurn: function (session, messageId, turnId) { senderRecorder.bindTurn(session, messageId, turnId, defaultVendor); },
    HISTORY_INMEM_MAX: HISTORY_INMEM_MAX,
    HISTORY_INMEM_TRIM_TO: HISTORY_INMEM_TRIM_TO,
    LRU_HISTORY_LIMIT: LRU_HISTORY_LIMIT,
    // lr-5e70: pressure-driven bulk eviction consumed by lib/memory-shed.js
    // on a MemoryHigh watermark crossing — see forceEvictToLimit above for
    // why this is distinct from the normal one-at-a-time _lruEvictIfNeeded.
    forceEvictToLimit: forceEvictToLimit,
    flushSessionBuffer: flushSessionBuffer,
    sendAndRecord: doSendAndRecord,
    sendToSession: doSendToSession,
    handBack: doHandBack,
    sendToOwner: doSendToOwner,
    findTurnBoundary: findTurnBoundary,
    findLastTurnStart: findLastTurnStart,
    extendWindowForVisibility: extendWindowForVisibility,
    replayHistory: replayHistory,
    stampHistoryIndex: stampHistoryIndex,
    searchSessions: searchSessions,
    searchSessionContent: searchSessionContent,
    // lr-2ea2a7: streaming disk read with no heap retention — shared by
    // search internally and exposed for other full-history-scan consumers
    // (project-filesystem.js's fs_file_history) so they don't have to call
    // loadSessionHistory()/mutate session state just to scan for a match.
    readSessionHistoryFromDisk: readSessionHistoryFromDisk,
    findNewestHistoryEntry: findNewestHistoryEntry,
    // lr-2ea2a7 observability: per-session heap footprint + top-5 by
    // heapEntries, consumed by project-sessions.js's process_stats handler
    // so a future incident is diagnosable without a heap snapshot.
    getHistoryStats: function () {
      var perSession = [];
      sessions.forEach(function (s) {
        perSession.push({
          id: s.localId,
          heapEntries: s.history ? s.history.length : 0,
          baseIndex: s._historyBaseIndex || 0,
          isProcessing: !!s.isProcessing,
        });
      });
      var top5 = perSession.slice().sort(function (a, b) {
        return b.heapEntries - a.heapEntries;
      }).slice(0, 5);
      return { sessions: perSession, top5: top5 };
    },
    setResolveLoopInfo: setResolveLoopInfo,
    migrateSessionTitles: migrateSessionTitles,
    setSessionVisibility: function (localId, visibility) {
      var session = sessions.get(localId);
      if (!session) return { error: "Session not found" };
      session.sessionVisibility = visibility;
      saveSessionFile(session);
      // Whoever has it open and can no longer read it is unbound and told,
      // before the list goes out.
      if (sendEach) {
        sendEach(function (ws, canRead) {
          if (!canRead || ws._clagenticActiveSession !== localId || canRead(session)) return;
          ws._clagenticActiveSession = null;
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: "error", text: "This session is not available." }));
        });
      }
      broadcastSessionList();
      return { ok: true };
    },
    setSessionBookmarked: function (localId, bookmarked) {
      var session = sessions.get(localId);
      if (!session) return { error: "Session not found" };
      session.bookmarked = !!bookmarked;
      if (session.bookmarked) {
        var maxOrder = -1;
        sessions.forEach(function (s) {
          if (s.bookmarked && typeof s.favoriteOrder === "number" && s.favoriteOrder > maxOrder) {
            maxOrder = s.favoriteOrder;
          }
        });
        session.favoriteOrder = maxOrder + 1;
      } else {
        session.favoriteOrder = null;
      }
      saveSessionFile(session);
      broadcastSessionList();
      return { ok: true };
    },
    setSessionArchived: function (localId, archived) {
      var session = sessions.get(localId);
      if (!session) return { error: "Session not found" };
      session.archived = !!archived;
      saveSessionFile(session);
      broadcastSessionList();
      return { ok: true };
    },
    setSessionKeepAlive: function (localId, keepAlive) {
      var session = sessions.get(localId);
      if (!session) return { error: "Session not found" };
      session.keepAlive = !!keepAlive;
      saveSessionFile(session);
      broadcastSessionList();
      return { ok: true };
    },
    setSessionPromptReminders: function (localId, enabled) {
      var session = sessions.get(localId);
      if (!session) return { error: "Session not found" };
      session.promptRemindersOff = !enabled;
      saveSessionFile(session);
      broadcastSessionList();
      return { ok: true };
    },
    reorderBookmarkedSessions: function (sourceId, targetId, insertBefore) {
      var source = sessions.get(sourceId);
      var target = sessions.get(targetId);
      if (!source || !target) return { error: "Session not found" };
      if (!source.bookmarked || !target.bookmarked) return { error: "Only favorites can be reordered" };

      var favorites = [];
      sessions.forEach(function (s) {
        if (s.bookmarked) favorites.push(s);
      });
      favorites.sort(function (a, b) {
        var ao = typeof a.favoriteOrder === "number" ? a.favoriteOrder : Number.MAX_SAFE_INTEGER;
        var bo = typeof b.favoriteOrder === "number" ? b.favoriteOrder : Number.MAX_SAFE_INTEGER;
        if (ao !== bo) return ao - bo;
        return (b.lastActivity || 0) - (a.lastActivity || 0);
      });

      var reordered = [];
      for (var i = 0; i < favorites.length; i++) {
        if (favorites[i].localId !== sourceId) reordered.push(favorites[i]);
      }

      var targetIdx = -1;
      for (var j = 0; j < reordered.length; j++) {
        if (reordered[j].localId === targetId) {
          targetIdx = j;
          break;
        }
      }
      if (targetIdx === -1) return { error: "Target favorite not found" };
      if (!insertBefore) targetIdx++;
      reordered.splice(targetIdx, 0, source);

      for (var k = 0; k < reordered.length; k++) {
        reordered[k].favoriteOrder = k;
        saveSessionFile(reordered[k]);
      }
      broadcastSessionList();
      return { ok: true };
    },
    setSessionOwner: function (localId, ownerId) {
      var session = sessions.get(localId);
      if (!session) return { error: "Session not found" };
      // Its new owner's alone until they share it, in the same save.
      session.ownerId = ownerId;
      session.sessionVisibility = "private";
      saveSessionFile(session);
      return { ok: true };
    },
    permissionRequestIndex: permissionRequestIndex,
    // lr-041af8: exposed on the instance too (in addition to the module
    // export) so every existing `sm.<method>` call-site convention in
    // project-sessions.js / project-connection.js can call
    // `sm.effectiveSessionModel(session)` without importing this module
    // separately.
    effectiveSessionModel: function (session) { return effectiveSessionModel(session, _instance); },
    effectiveSessionMode: function (session) { return effectiveSessionMode(session, _instance); },
    effectiveSessionSettings: function (session) { return effectiveSessionSettings(session, _instance); },
    sessionConfigState: function (session) { return sessionConfigState(session, _instance); },
    buildSessionSwitchedMessage: buildSessionSwitchedMessage,
    forkRefusal: forkRefusal,
    // A copy is never more open than its original: one of nobody is read by
    // administrators alone, so its copy is private.
    copyVisibility: function (session) {
      return !needsOwner(session, opts.severalPeople) && (session.sessionVisibility == null || session.sessionVisibility === "shared") ? "shared" : "private";
    },
    buildBackgroundTasksMessage: buildBackgroundTasksMessage,
    // Called when the project owning this session manager is torn down. No
    // prompt resolver outlives it, so every pending prompt ends here and its
    // outcome is flushed to disk; then the exit flusher registered above is
    // unregistered so nothing accumulates across project open/close cycles.
    destroy: function() {
      managerDestroyed = true;
      prompts.shutdown();
      _onProcessExit();
      unregisterExitFlush();
    },
  };
  _instance.prompts = prompts;
  return _instance;
}

module.exports = { createSessionManager, effectiveSessionModel, effectiveSessionMode, effectiveSessionSettings, sessionConfigState, stampActivityLocalId, messageUUIDEntry };
