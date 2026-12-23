"use strict";

// session-end.js - stands one live session down on request (the end-session
// verb). The mechanics are the idle reaper's (lib/sdk-bridge.js), plus the two
// steps a session blocked on an operator prompt needs: its pending prompts are
// settled and the running turn is aborted, because a turn waiting on a prompt
// never reads the closed input queue.
//
// An end is a reap, not a delete: the session file and history stay, and input
// to the session's id resumes it.

var sessionReclaim = require("./session-reclaim");
var queuedChat = require("./queued-chat");
var promptSource = require("./prompt-source");
var { promptsFor } = require("./prompt-registry");

var CANCEL_REASON = "ended";
var ANNOUNCE_REASON = "ended_by_request";
var REASON_MAX = 200;

function errText(e) {
  return e && e.message ? e.message : String(e);
}

// The cancel source for an end: caller:<from> when a caller named itself, else
// user (the operator's own CLI). Returns { source } or { error }.
function sourceFor(from) {
  return promptSource.callerSource(from, "an end");
}

// The free-text reason as one bounded line, or "" when none was given.
function cleanReason(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
}

function causeFor(endedBy, reason) {
  var cause = "Clagentic: Console ended this session at the request of " + (endedBy === promptSource.CANCEL.USER ? "the operator" : endedBy.replace(/^caller:/, "")) + ".";
  return reason ? cause + " Reason: " + reason + "." : cause;
}

// Empties what waits for a turn that will not take it; a message the page still
// draws as queued is handed back.
function dropWaiting(session, cause) {
  var ids = (session.pendingMessages || []).map(function (m) { return m.messageId; });
  session.pendingMessages = [];
  queuedChat.drop(session, ids, cause || "closed");
}

// The one way a session's turn is stopped. The abort signal fires only once, so
// a query that can be asked again is asked each time. markRequested says the
// session is to be told the turn was stopped.
function stopTurn(session, markRequested) {
  if (markRequested) session.taskStopRequested = true;
  // A turn that is being started has no query to ask: the start sees the count
  // and gives up, and what waited behind it goes with it.
  session.stopCount = (session.stopCount || 0) + 1;
  var query = session.queryInstance;
  if (!query) dropWaiting(session, "stopped");
  if (query && typeof query.requestStop === "function") query.requestStop();
  if (session.abortController && typeof session.abortController.abort === "function") session.abortController.abort();
}

// Ends the session's runtime. Never throws: each step reports its own failure
// and the later steps still run, so a failed abort cannot leave the prompts
// pending or the query open. A failed step is returned, not hidden, so the
// caller can tell an end that left prompts unsettled from a clean one.
//
// o: { session, sm, slug, source, reason, notice }
// notice, when given, is the one line written to the session in place of the
// announcement, which says the session resumes on the next message.
// Returns { agents, failures } - the background agents the announcement named,
// and { step, error } for each step that failed (step: announce, prompts, abort, close).
function endLiveSession(o) {
  var session = o.session;
  var failures = [];

  function failed(step, what, e) {
    console.error("[session-end] could not " + what + " of session " + session.localId + ":", errText(e));
    failures.push({ step: step, error: errText(e) });
  }

  // First: cancelling the prompts forgets the background agents, and the
  // announcement has to name them.
  var announced = { labels: [] };
  try {
    if (o.notice) {
      o.sm.sendAndRecord(session, { type: "error", text: o.notice });
    } else {
      announced = sessionReclaim.announceLiveAgentReclaim({
        session: session,
        sm: o.sm,
        slug: o.slug,
        reason: ANNOUNCE_REASON,
        cause: causeFor(o.source, cleanReason(o.reason)),
      });
    }
  } catch (e) {
    failed("announce", "announce the end", e);
  }

  try {
    promptsFor(o.sm).cancelSession(session, CANCEL_REASON, { source: o.source });
  } catch (e) {
    failed("prompts", "settle the prompts", e);
  }

  // What waits for the session goes, so that nothing starts it again.
  dropWaiting(session);
  try { stopTurn(session); }
  catch (e) { failed("abort", "abort the turn", e); }

  try {
    if (session.queryInstance && typeof session.queryInstance.close === "function") session.queryInstance.close();
    else if (session.messageQueue && typeof session.messageQueue.end === "function") session.messageQueue.end();
  } catch (e) {
    failed("close", "close the query", e);
  }

  return { agents: announced.labels, failures: failures };
}

// Records on the session that it was stood down on request, and saves it, so the
// session directory can tell it from one that only lost its runtime.
function recordEnd(sm, session, source) {
  // Counted so that a start can tell an end that came after it began.
  session.endCount = (session.endCount || 0) + 1;
  session.endedBy = source;
  session.endedAt = new Date().toISOString();
  saveQuietly(sm, session);
}

// Input resumed the session or started a turn on it: it is open again. Every
// path that starts or feeds a turn calls this (lib/sdk-bridge.js).
function clearEnd(sm, session) {
  if (session) delete session.resumeStopped;
  if (!session || (!session.endedBy && !session.endedAt)) return;
  delete session.endedBy;
  delete session.endedAt;
  saveQuietly(sm, session);
}

function saveQuietly(sm, session) {
  if (!sm || typeof sm.saveSessionFile !== "function") return;
  try { sm.saveSessionFile(session); }
  catch (e) { console.error("[session-end] could not save the end record of session " + session.localId + ":", errText(e)); }
}

module.exports = { dropWaiting: dropWaiting, stopTurn: stopTurn, endLiveSession: endLiveSession, sourceFor: sourceFor, cleanReason: cleanReason, recordEnd: recordEnd, clearEnd: clearEnd };
