// session-resume.js - bring a stored session back into a project's session
// manager on its own vendor and agent. One implementation for the browser's
// resume_session message and for input injected from outside (session-input.js).
//
// A failure is reported as a failure: every function here either answers
// positively (a session, or a verified absence) or rejects with an Error whose
// `retryable` says whether trying again can help. An unreadable store and a
// history that cannot be loaded are never read as "no such session" or as an
// empty history.

var fs = require("fs");
var utils = require("./utils");
var sessionIdGuard = require("./session-id");
var { storedSessionSettings } = require("./session-settings");

var isSafeSessionId = sessionIdGuard.isSafeSessionId;

function messageOf(err) {
  return err && err.message ? err.message : String(err);
}

function resumeError(message, retryable) {
  var err = new Error(message);
  err.retryable = retryable;
  return err;
}

// An unsafe id is refused, never read as "no such session" and passed on.
function assertSafeSessionId(cliSessionId) {
  if (!isSafeSessionId(cliSessionId)) {
    throw resumeError("unsafe session id " + JSON.stringify(String(cliSessionId).slice(0, 64)) + " refused", false);
  }
}

// A record is a JSON object; null, numbers, strings and arrays are not.
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Reads the console's own record of a session: its meta line and its history.
// Returns null only when there is no such file. An unsafe id, a file that is
// there but cannot be read, or one whose records are damaged, throws (see
// resumeError).
//
// Every history line must parse to a JSON object, wherever it is: skipping or
// accepting anything else would hand the vendor a history with a hole in it.
// The only thing tolerated besides records is the single newline that ends the
// file, which the console's writer always adds.
function readStoredSession(sessionsDir, cliSessionId) {
  assertSafeSessionId(cliSessionId);
  if (!sessionsDir) return null;
  var file;
  try { file = sessionIdGuard.sessionPathWithin(sessionsDir, cliSessionId, ".jsonl"); }
  catch (e) { throw resumeError(messageOf(e), false); }
  var raw;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw resumeError("cannot read stored session " + cliSessionId + ": " + messageOf(e), true);
  }
  var lines = (raw.endsWith("\n") ? raw.slice(0, -1) : raw).split("\n");
  var meta;
  try { meta = JSON.parse(lines[0]); }
  catch (e) { throw resumeError("stored session " + cliSessionId + " is damaged: its meta record is not valid JSON", false); }
  if (!isRecord(meta) || meta.type !== "meta") {
    throw resumeError("stored session " + cliSessionId + " is damaged: its first record is not a meta record", false);
  }
  var history = [];
  for (var i = 1; i < lines.length; i++) {
    var record;
    try { record = JSON.parse(lines[i]); }
    catch (e) {
      throw resumeError("stored session " + cliSessionId + " is damaged: line " + (i + 1) + " is malformed", false);
    }
    if (!isRecord(record)) {
      throw resumeError("stored session " + cliSessionId + " is damaged: line " + (i + 1) + " is not a JSON object", false);
    }
    history.push(record);
  }
  return { meta: meta, history: history };
}

// Whether the console's own store holds a session. Sessions the vendor holds
// but the console never recorded are not addressable by injected input.
// Rejects when the record is there but unreadable or damaged.
function sessionExistsInStore(sm, cliSessionId) {
  return Promise.resolve().then(function () {
    return readStoredSession(sm.sessionsDir, cliSessionId) !== null;
  });
}

function titleFromHistory(history) {
  for (var i = 0; i < history.length; i++) {
    if (history[i].type === "user_message" && history[i].text) return history[i].text.substring(0, 50);
  }
  return "Resumed session";
}

function defaultReadHistory(cwd, cliSessionId) {
  return require("./cli-sessions").readCliSessionHistory(cwd, cliSessionId);
}

function heldInMemory(sm, cliSessionId) {
  return Array.from(sm.sessions.values()).some(function (session) { return session.cliSessionId === cliSessionId; });
}

// Resumes cliSessionId into deps.sm and resolves the session (null when the
// session manager declines). Rejects, with `retryable` set, when the stored
// record or the vendor's history cannot be loaded: a session is never resumed
// on a history that failed to load.
// Vendor, agent, owner, visibility, settings and granted tools come from the
// stored meta record so the session continues as what it was, not as the project's
// default. Without a console record the vendor's own history is used.
//
// deps: { sm, adapter, cwd, readHistory?, importer?, importRefusal? }
//   importRefusal: why the asker may not import a conversation the console has
//       no record of (project-access.js), or empty
//   readHistory(cwd, id) -> Promise<history[]|null>, null for no such conversation
//   importer { ownerId }: set when a session made from the vendor's history
//       belongs to whoever asks, who is given only a conversation of their own
// opts: { ws, activate }  ws is the requesting browser connection, if any;
//       activate:false keeps every connected client on the session it is viewing.
function resumeStoredSession(deps, cliSessionId, opts) {
  var sm = deps.sm;
  var ws = (opts && opts.ws) || undefined;
  var activate = !(opts && opts.activate === false);

  return Promise.resolve().then(function () {
    // First, before the id reaches the store, the adapter or the vendor's files.
    assertSafeSessionId(cliSessionId);
    var stored = readStoredSession(sm.sessionsDir, cliSessionId);
    var meta = stored && stored.meta;
    var resumeOpts = { activate: activate };
    if (meta) {
      Object.assign(resumeOpts, storedSessionSettings(meta));
      if (meta.vendor) resumeOpts.vendor = meta.vendor;
      if (meta.agentName) resumeOpts.agentName = meta.agentName;
      if (meta.sessionName) resumeOpts.sessionName = meta.sessionName;
      if (meta.ownerId) resumeOpts.ownerId = meta.ownerId;
      if (meta.sessionVisibility) resumeOpts.sessionVisibility = meta.sessionVisibility;
      // The mode the session had; the session manager checks it before use.
      if (typeof meta.permissionMode === "string" && meta.permissionMode) resumeOpts.permissionMode = meta.permissionMode;
      if (typeof meta.settingsFile === "string" && meta.settingsFile) resumeOpts.settingsFile = meta.settingsFile;
      // Sanitized so a crafted meta record cannot auto-approve a tool.
      if (meta.allowedTools) resumeOpts.allowedTools = utils.sanitizeAllowedTools(meta.allowedTools);
    }

    // Said alike for an id that is nowhere and one that is not theirs.
    function notFound() { return resumeError("No conversation with this id was found", false); }

    function finish(extra) {
      var session = sm.resumeSession(cliSessionId, Object.assign(resumeOpts, extra), ws);
      if (session && typeof sm.retrimHistory === "function") sm.retrimHistory(session);
      return session || null;
    }

    if (stored) {
      return finish({
        stored: true,
        history: stored.history,
        title: meta.title || titleFromHistory(stored.history),
      });
    }

    // No record on disk or in memory makes this an import. Refused before the
    // title and the history are read, in the same words whether or not such a
    // conversation exists.
    if (deps.importRefusal && !heldInMemory(sm, cliSessionId)) throw resumeError(deps.importRefusal, false);

    // An imported conversation is its owner's alone until they share it.
    if (deps.importer) {
      resumeOpts.ownerId = deps.importer.ownerId;
      resumeOpts.sessionVisibility = "private";
    }

    var readHistory = deps.readHistory || defaultReadHistory;
    // The summary only names the resumed session; a lookup that fails leaves
    // the title taken from the history instead and does not affect delivery.
    var titlePromise = Promise.resolve()
      .then(function () {
        // The project reaches agents in their own environments through
        // deps.getSessionInfo; a bare adapter in deps is the seam for a caller with
        // no bridge and is asked only when that is absent.
        if (typeof deps.getSessionInfo === "function") return deps.getSessionInfo(cliSessionId);
        return deps.adapter ? deps.adapter.getSessionInfo(cliSessionId, { dir: deps.cwd }) : null;
      })
      .catch(function () { return null; });

    var historyPromise = Promise.resolve()
      .then(function () { return readHistory(deps.cwd, cliSessionId); })
      .catch(function (err) {
        throw resumeError("could not load the history of session " + cliSessionId + ": " + messageOf(err), true);
      });

    return Promise.all([historyPromise, titlePromise]).then(function (results) {
      var info = results[1];
      if (results[0] === null && !info) throw notFound();
      var history = results[0] || [];
      var summary = info && info.summary ? info.summary.substring(0, 100) : null;
      try {
        return finish({ history: history, title: summary || titleFromHistory(history) });
      } catch (e) {
        throw deps.importer && e.consoleHome ? notFound() : e;
      }
    });
  });
}

module.exports = {
  isSafeSessionId: isSafeSessionId,
  readStoredSession: readStoredSession,
  sessionExistsInStore: sessionExistsInStore,
  resumeStoredSession: resumeStoredSession,
};
