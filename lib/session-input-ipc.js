// session-input-ipc.js - the daemon IPC side of open-session and send-input:
// which fields of an IPC message reach lib/session-input.js. Kept out of
// daemon.js so the handler a CLI call reaches can be exercised without booting
// the daemon.

// Handles one IPC message with a session-input instance. Returns the result
// (or a Promise of it), or undefined when msg.cmd is not a session command.
function handleSessionCommand(sessionInput, msg) {
  if (msg.cmd === "open_session") {
    return sessionInput.openSession({
      projectSlug: msg.projectSlug,
      to: msg.to,
      prompt: msg.prompt,
      contextNote: msg.contextNote,
      from: msg.from,
      fromSession: msg.fromSession,
      senderProject: msg.senderProject,
      senderSessionId: msg.senderSessionId,
      vendor: msg.vendor,
      agentName: msg.agentName,
      user: msg.user,
      sessionName: msg.sessionName,
      sessionVisibility: msg.sessionVisibility,
      permissionMode: msg.permissionMode,
      settingsFile: msg.settingsFile,
      initiator: msg.initiator,
    });
  }
  if (msg.cmd === "send_session_input") {
    return sessionInput.sendInput({
      projectSlug: msg.projectSlug,
      sessionId: msg.sessionId,
      to: msg.to,
      reply: msg.reply,
      prompt: msg.prompt,
      contextNote: msg.contextNote,
      from: msg.from,
      fromSession: msg.fromSession,
      senderProject: msg.senderProject,
      senderSessionId: msg.senderSessionId,
      initiator: msg.initiator,
    });
  }
  if (msg.cmd === "end_session") {
    return sessionInput.endSession({
      projectSlug: msg.projectSlug,
      sessionId: msg.sessionId,
      to: msg.to,
      reason: msg.reason,
      from: msg.from,
      fromSession: msg.fromSession,
      senderProject: msg.senderProject,
      senderSessionId: msg.senderSessionId,
    });
  }
  if (msg.cmd === "answer_prompt") {
    return sessionInput.answerPrompt({
      projectSlug: msg.projectSlug,
      sessionId: msg.sessionId,
      to: msg.to,
      requestId: msg.requestId,
      decision: msg.decision,
      from: msg.from,
      fromSession: msg.fromSession,
      senderProject: msg.senderProject,
      senderSessionId: msg.senderSessionId,
    });
  }
  if (msg.cmd === "list_sessions") {
    return sessionInput.listSessions({
      projectSlug: msg.projectSlug,
      agentName: msg.agentName,
      vendor: msg.vendor,
      state: msg.state,
      limit: msg.limit,
      verbose: msg.verbose,
    });
  }
  return undefined;
}

// The read side of the outbound ledger (lib/outbound-query.js).
function handleOutboundCommand(outboundQuery, msg) {
  return outboundQuery.list({
    sessionId: msg.sessionId,
    projectSlug: msg.projectSlug,
    sinceMs: msg.sinceMs,
    kind: msg.kind,
  });
}

module.exports = { handleSessionCommand: handleSessionCommand, handleOutboundCommand: handleOutboundCommand };
