// session-lost-conversation.js - what happens to a session whose agent does not
// have the conversation a start asked it to resume.

var queuedChat = require("./queued-chat");
var { INITIATORS, takeTurnAutomated } = require("./turn-initiator");

var CANNOT_CONTINUE = "Clagentic: Console cannot continue this session, because the agent no longer has its conversation. What is shown here stays. Start a new session to go on.";

// ctx: sm, sendAndRecord(session, obj), sendToSession(session, obj),
// onProcessingChanged(), hydrateImageRefs
function createLostConversation(ctx) {
  var sm = ctx.sm;
  var hydrate = ctx.hydrateImageRefs || function (entry) { return entry; };

  /** One start of an agent: the id it resumed and the messages it was given. */
  function begin(session, resume, sent) {
    return { resume: resume || null, sent: sent, missing: false, stops: session.stopCount };
  }

  /** Whether this start's resume was answered with "no such conversation". */
  function seen(start, found) {
    if (start && start.resume && found && found.conversationMissing === start.resume) start.missing = true;
    return !!(start && start.missing);
  }

  // A person's messages go back to the composer by the return of dropped text,
  // and are kept with the session until a page has them.
  function giveBack(session, sent) {
    sent.forEach(function (message) {
      if (message.initiator !== INITIATORS.HUMAN) return;
      var entry = session.history.find(function (h) { return h.type === "user_message" && h.messageId === message.messageId; });
      if (!entry) return;
      var restore = { text: entry.text || "", pastes: entry.pastes || [], imageCount: entry.imageCount || 0, images: hydrate(entry).images || [] };
      queuedChat.park(session, entry.messageId, restore, "conversation_gone");
      ctx.sendToSession(session, Object.assign({ type: "queued_message_cancelled", messageId: entry.messageId, result: "dropped", cause: "conversation_gone", sessionId: session.localId }, restore));
    });
    sm.saveSessionFile(session);
  }

  /** At the end of a start whose resume found nothing. */
  function recover(session, start) {
    if (!start || !start.missing || session.removed || session.destroying || session.stopCount !== start.stops) return;
    console.error("[session-lost-conversation] session " + session.localId + ": the agent does not have the conversation");
    // No result ends this turn, so its tally ends here.
    takeTurnAutomated(session);
    ctx.onProcessingChanged();
    ctx.sendAndRecord(session, { type: "error", text: CANNOT_CONTINUE });
    ctx.sendAndRecord(session, { type: "done", code: 1 });
    giveBack(session, start.sent);
    sm.broadcastSessionList();
  }

  return { begin: begin, seen: seen, recover: recover };
}

module.exports = { createLostConversation: createLostConversation };
