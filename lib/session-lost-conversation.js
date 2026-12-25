// session-lost-conversation.js - what happens to a session whose agent does not
// have the conversation a start asked it to resume. A session the agent never
// gave anything to is started once more under the same id, with what it never
// took in; any other one is left as it is.

var fs = require("fs");
var path = require("path");
var queuedChat = require("./queued-chat");
var { INITIATORS, takeTurnAutomated } = require("./turn-initiator");
var { composeUserText } = require("./injected-sender");

var CANNOT_CONTINUE = "Clagentic: Console cannot continue this session, because the agent no longer has its conversation. What is shown here stays. Start a new session to go on.";

// What the console writes itself around a turn the agent gave nothing to. Any
// other kind of entry counts as the agent's.
var NOT_OUTPUT = new Set(["user_message", "info", "error", "done", "session_id", "diagnostic", "context_preview", "fast_mode_state"]);

function isAgentOutput(entry) {
  // A stop writes one without a duration; the agent's own thinking has one.
  if (entry.type === "thinking_stop") return typeof entry.duration === "number";
  if (entry.type === "message_uuid") return entry.messageType !== "user";
  return !NOT_OUTPUT.has(entry.type);
}

// The line Claude itself notes after a turn that was stopped.
var INTERRUPTED = "[Request interrupted by user]";

// One message, so one turn: pushed one by one, a text stopped as wrong would be
// carried out before its correction. Id, initiator and peer are the last one's.
function asOne(messages, stopped) {
  var last = messages.length - 1;
  var images = messages.reduce(function (all, m) { return all.concat(m.images || []); }, []);
  return Object.assign({}, messages[last], {
    text: messages.map(function (m, i) { return i < last && stopped.has(m) ? m.text + "\n" + INTERRUPTED : m.text; }).join("\n\n"),
    images: images.length ? images : undefined,
  });
}

// ctx: sm, sendAndRecord(session, obj), sendToSession(session, obj),
// onProcessingChanged(), hydrateImageRefs, imagesDir
function createLostConversation(ctx) {
  var sm = ctx.sm;
  var hydrate = ctx.hydrateImageRefs || function (entry) { return entry; };

  /**
   * One start of an agent. `resume` is the id it resumed, `sent` the messages it
   * was given, `main` the turn's own; `returns`, second start only: the first's.
   */
  function begin(session, start) {
    return Object.assign({ session: session, missing: false, began: false, stops: session.stopCount }, start);
  }

  /**
   * Whether this start failed for want of the conversation. `found` is a frame,
   * a thrown error, or null where the stream has ended.
   */
  function seen(start, found) {
    if (!start || start.session.stopCount !== start.stops) return !!(start && start.missing);
    if (!start.returns) {
      if (start.resume && found && found.conversationMissing === start.resume) start.missing = true;
    } else if (found && (found.yokeType === "init" || (found.yokeType === "result" && found.subtype === "success"))) {
      start.began = true;
    } else if (!start.began && (!found || found instanceof Error || found.yokeType === "result")) {
      // Whatever ends the second start before the agent has taken it.
      start.missing = true;
    }
    return start.missing;
  }

  // The whole history, what is not yet written included. Read short of whole, it
  // counts as answered.
  function hasAnswered(session) {
    try {
      return session.history.some(isAgentOutput) || !!sm.findNewestHistoryEntry(session, isAgentOutput, true);
    } catch (e) {
      console.error("[session-lost-conversation] session " + session.localId + ": the history could not be read:", e.message);
      return true;
    }
  }

  // Every message of the history in order, as this start was given it where it
  // was: `turn` up to the one that started the turn, `behind` what waited.
  function heldMessages(session, start) {
    var sent = start.sent;
    var given = new Map(sent.map(function (m) { return [m.messageId, m]; }));
    var missingImages = [];
    function fromEntry(entry) {
      var images = [];
      var paths = [];
      (entry.imageRefs || []).forEach(function (ref) {
        var file = path.join(ctx.imagesDir, path.basename(ref.file));
        try {
          images.push({ mediaType: ref.mediaType, data: fs.readFileSync(file).toString("base64") });
          paths.push(file);
        } catch (e) {
          console.error("[session-lost-conversation] session " + session.localId + ": stored image not read:", e.message);
          missingImages.push(path.basename(ref.file));
        }
      });
      return { text: composeUserText(entry.text, entry.pastes, paths), images: images.length ? images : undefined, initiator: entry.initiator, messageId: entry.messageId };
    }
    sm.loadFullSessionHistory(session);
    var messages = [];
    var open = [];
    var stopped = new Set();
    session.history.forEach(function (entry) {
      // A stop writes a thinking_stop of its own; any other end only its done.
      if (entry.type === "done") open = [];
      if (entry.type === "thinking_stop" && typeof entry.duration !== "number") open.forEach(function (m) { stopped.add(m); });
      if (entry.type !== "user_message") return;
      var message = entry.messageId && given.get(entry.messageId);
      if (message) given.delete(entry.messageId);
      else message = fromEntry(entry);
      messages.push(message);
      open.push(message);
    });
    sm.retrimHistory(session);
    missingImages.forEach(function (name) {
      ctx.sendAndRecord(session, { type: "info", text: "Clagentic: Console: the image " + name + " of an earlier message is no longer stored, so it was not sent." });
    });
    // What this start was given without a history entry of its own.
    var all = messages.concat(sent.filter(function (m) { return !m.messageId || given.has(m.messageId); }));
    var behind = all.splice(all.indexOf(start.main) + 1);
    return { turn: asOne(all, stopped), behind: behind };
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

  function cannotContinue(session, sent) {
    // No result ends this turn, so its tally ends here.
    takeTurnAutomated(session);
    ctx.onProcessingChanged();
    ctx.sendAndRecord(session, { type: "error", text: CANNOT_CONTINUE });
    ctx.sendAndRecord(session, { type: "done", code: 1 });
    giveBack(session, sent);
    sm.broadcastSessionList();
  }

  function startAnew(session, start, restart) {
    var anew = { returns: start.sent };
    if (start.acceptEdits) session.acceptEditsAfterStart = true;
    var held = heldMessages(session, start);
    anew.behind = held.behind;
    restart(session, held.turn, anew).then(function () {
      var asked = session._agentStart && session._agentStart.returns === anew.returns;
      if (asked || session.stopCount !== start.stops || session.removed || session.destroying) return;
      // Refused before an agent was asked, and the refusal has said why.
      giveBack(session, start.sent);
      if (session.onQueryComplete) session.onQueryComplete(session);
    }).catch(function (e) {
      console.error("[session-lost-conversation] session " + session.localId + ": the new start failed:", e.message);
    });
  }

  /**
   * At the end of a start that found no conversation: restart(session, message,
   * anew) is called once, or the turn ends as failed. True when it restarted.
   */
  function recover(session, start, restart) {
    if (!start || !start.missing || session.removed || session.destroying || session.stopCount !== start.stops) return false;
    console.error("[session-lost-conversation] session " + session.localId + ": the agent does not have the conversation");
    if (!start.returns && !hasAnswered(session)) {
      startAnew(session, start, restart);
      return true;
    }
    cannotContinue(session, start.returns || start.sent);
    return false;
  }

  /** The error of a rewind or a fork, in plain words where the conversation is missing. */
  function plain(err, missing) {
    return missing || (err && err.conversationMissing) ? new Error(CANNOT_CONTINUE) : err;
  }

  return { begin: begin, seen: seen, recover: recover, plain: plain };
}

module.exports = { createLostConversation: createLostConversation };
