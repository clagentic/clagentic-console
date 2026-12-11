"use strict";

// WS entry point for a session's background tasks and subagents: stop one task,
// stop everything (the session abort), list the subagents a session has spawned
// and read one of them. The task set itself is session state
// (lib/session-background-tasks.js) and the panel is told it by
// lib/session-task-panel.js; this module only maps the client's messages onto
// the bridge.
//
// Reading a subagent is reading the session, so it applies the session-read
// rule (lib/project-access.js canReadSession): a user who may not read the
// session is answered with an error that names nothing about it.

var backgroundTasks = require("./session-background-tasks");
var { shapeMessage, pageFrom } = require("./subagent-transcript");

/**
 * ctx fields: sm, sdk, sendTo, getSessionForWs, projectAccess
 */
function attachSessionTasks(ctx) {
  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var sendTo = ctx.sendTo;
  var getSessionForWs = ctx.getSessionForWs;
  var projectAccess = ctx.projectAccess;

  // The session a message names (the connection's own when it names none), if
  // the connection may read it.
  function readableSession(ws, msg) {
    var session = msg.sessionId === undefined || msg.sessionId === null
      ? getSessionForWs(ws)
      : (typeof msg.sessionId === "number" && sm.sessions ? sm.sessions.get(msg.sessionId) : null);
    if (!session || !projectAccess) return null;
    return projectAccess.canReadSession(ws && ws._clagenticUser, session, projectAccess.authOf(ws)) ? session : null;
  }

  // Said, not dropped, so the client can clear its "loading". It names nothing
  // about the session, which this user may not see.
  function unavailable(type, msg) {
    return { type: type, sessionId: msg.sessionId === undefined ? null : msg.sessionId, error: "that session is not available to you" };
  }

  function failure(type, session, e) {
    return { type: type, sessionId: session.localId, error: (e && e.message) ? e.message : String(e) };
  }

  async function sendSubagentList(ws, session) {
    try {
      var ids = await sdk.listSubagents(session);
      var live = {};
      backgroundTasks.list(session).forEach(function (t) { live[t.id] = t; });
      sendTo(ws, {
        type: "subagent_list",
        sessionId: session.localId,
        subagents: ids.map(function (id) {
          return { id: id, running: !!live[id], label: live[id] ? live[id].label : null };
        }),
      });
    } catch (e) {
      sendTo(ws, failure("subagent_list", session, e));
    }
  }

  async function sendSubagentTranscript(ws, session, msg) {
    var base = { type: "subagent_transcript", sessionId: session.localId, agentId: typeof msg.agentId === "string" ? msg.agentId : null };
    try {
      // Only an id the session lists is read: the id names a transcript file.
      var known = typeof msg.agentId === "string" ? await sdk.listSubagents(session) : [];
      if (known.indexOf(msg.agentId) === -1) {
        sendTo(ws, Object.assign(base, { error: "that subagent does not belong to this session" }));
        return;
      }
      var page = pageFrom(msg);
      var raw = await sdk.getSubagentMessages(session, msg.agentId, page);
      sendTo(ws, Object.assign(base, {
        messages: raw.map(shapeMessage),
        offset: page.offset,
        hasMore: raw.length >= page.limit,
      }));
    } catch (e) {
      sendTo(ws, Object.assign(base, { error: (e && e.message) ? e.message : String(e) }));
    }
  }

  /** Returns true when msg was a task or subagent message (handled). */
  function handleTaskMessage(ws, msg) {
    if (msg.type === "stop_task") {
      if (msg.taskId) {
        // The requester's own session, so a multi-session install stops the
        // right one rather than the globally active one.
        sdk.stopTask(msg.taskId, getSessionForWs(ws));
      }
      return true;
    }

    if (msg.type === "stop_all_tasks") {
      var session = getSessionForWs(ws);
      if (session) sdk.stopAllTasks(session);
      return true;
    }

    if (msg.type === "list_subagents") {
      var listed = readableSession(ws, msg);
      if (!listed) sendTo(ws, unavailable("subagent_list", msg));
      else sendSubagentList(ws, listed);
      return true;
    }

    if (msg.type === "get_subagent_messages") {
      var read = readableSession(ws, msg);
      if (!read) sendTo(ws, unavailable("subagent_transcript", msg));
      else sendSubagentTranscript(ws, read, msg);
      return true;
    }

    return false;
  }

  return { handleTaskMessage: handleTaskMessage };
}

module.exports = { attachSessionTasks: attachSessionTasks };
