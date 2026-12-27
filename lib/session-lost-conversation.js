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
// In front of a joined message, so that it never begins as a command does.
var EARLIER_FIRST = "Messages sent earlier in this conversation come first, the new one last.";

// What one message holds of pictures: their number, and their size in base64.
var PICTURE_LIMITS = { count: 20, encodedBytes: 16 * 1024 * 1024 };

// One message, so one turn: pushed one by one, a text stopped as wrong would be
// carried out before its correction. Id, initiator and peer are the last one's.
function asOne(messages, stopped) {
  var last = messages.length - 1;
  var images = messages.reduce(function (all, m) { return all.concat(m.images || []); }, []);
  var text = messages.map(function (m, i) { return i < last && stopped.has(m) ? m.text + "\n" + INTERRUPTED : m.text; }).join("\n\n");
  return Object.assign({}, messages[last], {
    text: last > 0 ? EARLIER_FIRST + "\n\n" + text : text,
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
   * `tracked` marks a message queued-chat.js holds as not yet taken.
   */
  function begin(session, start) {
    start.sent.forEach(function (m) { m.tracked = queuedChat.has(session, m.messageId); });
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
      if (found && found.yokeType === "result" && found.subtype === "success") start.began = true;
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

  /** A tracked message handed to the live agent process after its start. */
  function pushed(session, message) {
    var start = session._agentStart;
    if (start && start.resume && !start.returns && !start.began && queuedChat.has(session, message.messageId)) start.sent.push(Object.assign({ tracked: true }, message));
  }

  // Every message still to be sent, in order, as this start was given it where
  // it was: `turn` what starts the turn, `behind` what follows it. Null where
  // the turn's message was taken back and none waits.
  function heldMessages(session, start) {
    var sent = start.sent;
    var given = new Map(sent.map(function (m) { return [m.messageId, m]; }));
    var missingImages = [];
    // The pictures of the new messages are counted first, then the earlier ones
    // from the newest down, until one does not fit.
    var count = 0;
    var bytes = 0;
    var left = 0;
    sent.forEach(function (m) {
      (m.images || []).forEach(function (image) { count++; bytes += image.data.length; });
    });
    function fromEntry(entry) {
      var images = [];
      var paths = [];
      (entry.imageRefs || []).slice().reverse().forEach(function (ref) {
        var file = path.join(ctx.imagesDir, path.basename(ref.file));
        try {
          var size = left ? 0 : Math.ceil(fs.statSync(file).size / 3) * 4;
          if (left || count >= PICTURE_LIMITS.count || bytes + size > PICTURE_LIMITS.encodedBytes) {
            left++;
            return;
          }
          images.unshift({ mediaType: ref.mediaType, data: fs.readFileSync(file).toString("base64") });
          paths.unshift(file);
          count++;
          bytes += size;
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
    var returned = new Set(session.givenBack);
    session.history.forEach(function (entry) {
      // A stop writes a thinking_stop of its own; any other end only its done.
      if (entry.type === "done") open = [];
      if (entry.type === "thinking_stop" && typeof entry.duration !== "number") open.forEach(function (m) { stopped.add(m); });
      if (entry.type !== "user_message") return;
      var message = entry.messageId && given.get(entry.messageId);
      if (message) given.delete(entry.messageId);
      else if (returned.has(entry.messageId)) return;
      else message = { entry: entry };
      messages.push(message);
      open.push(message);
    });
    sm.retrimHistory(session);
    // What this start was given without a history entry of its own.
    var unrecorded = sent.filter(function (m) { return !m.messageId || given.has(m.messageId); });
    var all = messages.concat(unrecorded);
    var behind = all.splice(all.indexOf(start.main) + 1);
    // One taken back since is not sent.
    function kept(m) { return !m.tracked || unrecorded.indexOf(m) === -1 || queuedChat.has(session, m.messageId); }
    var mainKept = kept(start.main);
    all = all.filter(kept);
    behind = behind.filter(kept);
    if (!mainKept) {
      if (!behind.length) return null;
      all.push(behind.shift());
    }
    // Claude takes a command only at the start of a message, so it goes alone.
    var main = all[all.length - 1];
    var follows = [];
    if (String(main.entry ? main.entry.text : main.text).charAt(0) === "/") {
      var earlier = all.slice(0, -1);
      follows = earlier.filter(function (m) { return !stopped.has(m); });
      behind = follows.concat(behind);
      if (earlier.some(function (m) { return stopped.has(m); })) {
        ctx.sendAndRecord(session, { type: "info", text: "Clagentic: Console: the stopped messages before this command were not sent with it." });
      }
      all = [main];
    }
    all.concat(behind).reverse().forEach(function (m) { if (m.entry) Object.assign(m, fromEntry(m.entry)); });
    queuedChat.join(session, idsOf(all), main.messageId);
    // Written in the history already, so nothing else would say it was never taken.
    follows.forEach(function (m) {
      if (!m.messageId || queuedChat.has(session, m.messageId)) return;
      queuedChat.register(session, m.messageId, { onDelivered: function () {}, onDropped: function () { giveBack(session, [m]); } });
    });
    if (left) {
      ctx.sendAndRecord(session, { type: "info", text: "Clagentic: Console: " + left + (left === 1 ? " picture" : " pictures") + " of earlier messages not sent: one message holds at most " + PICTURE_LIMITS.count + " pictures and " + PICTURE_LIMITS.encodedBytes / 1048576 + " MB of them." });
    }
    missingImages.forEach(function (name) {
      ctx.sendAndRecord(session, { type: "info", text: "Clagentic: Console: the image " + name + " of an earlier message is no longer stored, so it was not sent." });
    });
    return { turn: asOne(all, stopped), behind: behind };
  }

  // A person's messages go back to the composer by the return of dropped text,
  // and are kept with the session until a page has them.
  function giveBack(session, sent) {
    sent.forEach(function (message) {
      if (message.initiator !== INITIATORS.HUMAN) return;
      var entry = session.history.find(function (h) { return h.type === "user_message" && h.messageId === message.messageId; });
      if (!entry) return;
      var restore = { text: entry.text || "", pastes: entry.pastes || [], imageCount: entry.imageCount || 0, images: hydrate(entry).images || [], author: entry.from };
      queuedChat.park(session, entry.messageId, restore, "conversation_gone");
      // Its author sends it again if it is still wanted: a new start leaves it out.
      session.givenBack = (session.givenBack || []).concat(entry.messageId);
      sm.handBack(session, entry.messageId, restore, "conversation_gone", function (frame) { ctx.sendToSession(session, frame); });
    });
    sm.saveSessionFile(session);
  }

  // The turn's message was taken back and none waits: there is nothing to start.
  function endUnstarted(session) {
    takeTurnAutomated(session);
    ctx.onProcessingChanged();
    ctx.sendAndRecord(session, { type: "done", code: 0 });
    sm.broadcastSessionList();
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

  function idsOf(messages) { return messages.map(function (m) { return m.messageId; }); }

  // No agent took the second start, so what was sent goes back.
  function unstarted(session, start, held) {
    giveBack(session, start.sent);
    var waiting = session.pendingMessages || [];
    session.pendingMessages = waiting.filter(function (m) { return held.behind.indexOf(m) === -1 && !queuedChat.has(session, m.messageId); });
    queuedChat.drop(session, idsOf(start.sent).concat(idsOf(waiting)), "closed");
    if (session.onQueryComplete) session.onQueryComplete(session);
  }

  function startAnew(session, start, held, restart) {
    var anew = { returns: start.sent };
    if (start.acceptEdits) session.acceptEditsAfterStart = true;
    // What follows the turn waits where a stop, an end and a withdrawal look.
    session.pendingMessages = held.behind.concat(session.pendingMessages || []);
    function taken() {
      var asked = session._agentStart && session._agentStart.returns === anew.returns;
      if (asked || session.removed || session.destroying) return true;
      // No agent will take what is still drawn as queued.
      queuedChat.drop(session, idsOf(start.sent), "closed");
      return false;
    }
    // A start that throws is answered like one that rejects.
    new Promise(function (resolve) { resolve(restart(session, held.turn, anew)); }).then(function () {
      // Refused before an agent was asked, and the refusal has said why.
      if (!taken() && session.stopCount === start.stops) unstarted(session, start, held);
    }, function (e) {
      console.error("[session-lost-conversation] session " + session.localId + ": the new start failed:", e.message);
      if (taken()) return;
      // Nothing else ends this turn or says why.
      takeTurnAutomated(session);
      session.isProcessing = false;
      ctx.onProcessingChanged();
      ctx.sendAndRecord(session, { type: "error", text: "Clagentic: Console could not start this session again, so the message was not sent: " + e.message });
      ctx.sendAndRecord(session, { type: "done", code: 1 });
      sm.broadcastSessionList();
      if (session.stopCount === start.stops) unstarted(session, start, held);
    }).catch(function (e) {
      console.error("[session-lost-conversation] session " + session.localId + ": the unsent messages could not be settled:", e.message);
    });
  }

  function failedForWant(session, start) {
    return !!(start && start.missing) && !session.removed && !session.destroying && session.stopCount === start.stops;
  }

  function startsAnew(session, start) {
    return failedForWant(session, start) && !start.returns && !hasAnswered(session);
  }

  /** The ids of the messages that wait for a second start, or null where none is made. */
  function waitsFor(session, start) {
    return startsAnew(session, start) ? idsOf(start.sent) : null;
  }

  /**
   * At the end of a start that found no conversation: restart(session, message,
   * anew) is called once, or the turn ends as failed. True when it restarted.
   */
  function recover(session, start, restart) {
    if (!failedForWant(session, start)) return false;
    console.error("[session-lost-conversation] session " + session.localId + ": the agent does not have the conversation");
    if (startsAnew(session, start)) {
      var held = heldMessages(session, start);
      if (held) startAnew(session, start, held, restart);
      else endUnstarted(session);
      return !!held;
    }
    cannotContinue(session, start.returns || start.sent);
    return false;
  }

  /** The error of a rewind or a fork, in plain words where the conversation is missing. */
  function plain(err, missing) {
    return missing || (err && err.conversationMissing) ? new Error(CANNOT_CONTINUE) : err;
  }

  return { begin: begin, pushed: pushed, seen: seen, waitsFor: waitsFor, recover: recover, plain: plain };
}

module.exports = { createLostConversation: createLostConversation, PICTURE_LIMITS: PICTURE_LIMITS };
