// session-takeover.js - the page's side of a session that belongs to nobody on
// a console with several people. A message written into it is kept in the
// composer while the person is asked whether to take the session over, and is
// sent only after a yes. The server holds the message back too and decides who
// may take over.

import { store } from './store.js';
import { showConfirm } from './app-modals.js';
import { showToast } from './utils.js';
import { makerOf } from './schedule-time.js';

// What the composer lends:
// { send(frame) -> bool, keep() -> putBack(), restore(sent, ahead) -> ahead,
//   unqueue(messageId), note(text, isError) }.
var composer = null;
var held = null;     // the message the question is about
var sent = [];       // the latest messages sent, for those the server held back unasked
var putBack = null;  // what of those is back, at the front of the composer
var dialog = null;
var shown = null;    // marks the dialog on screen, so a replaced one changes nothing

var RUNNING_QUESTION = "This session belongs to nobody and a turn is running in it, so it cannot be taken over now. " +
  "Stop the turn, and you are asked about taking it over. Your message has not been sent.";
var UNSTOPPABLE = "This session belongs to nobody, and a turn the agent started itself is running in it. It cannot be " +
  "stopped from here and ends by itself. Your message was not sent. Send it again once the turn has ended.";
var NOT_CONNECTED = "Not connected: your message was not sent.";
var OWNED_NOW = "This session has an owner now, so your message was not sent.";
// Says nothing of where the text is: it also holds while the composer has it.
var NOT_SENT = "This session belongs to nobody, so your message was not sent.";

export function registerTakeoverComposer(parts) { composer = parts; }

export function needsTakeover() { return !!store.get('sessionNeedsOwner'); }

/** What taking the session over means, with what is scheduled into it. */
export function takeoverQuestion(msg) {
  var scheduled = msg.scheduled || [];
  return [
    "This session belongs to nobody. If you take it over it is yours, and from now on its work runs as you, with " +
      (msg.account ? "your account, your browser and your tool servers." : "your browser and your tool servers."),
    "What a schedule, a trigger or the command line sends into it later runs as you too.",
    "Afterwards only you can read it, and you can share it. While it stays private, what somebody else scheduled into it is not sent.",
    msg.settingsFile ? "Its settings file " + msg.settingsFile + " stays, and its rules, those that allow and those that deny, go on to hold." + (msg.allowRules ? " It has allow rules." : "") : "",
    scheduled.length === 0 ? "Nothing is scheduled into it now." : "Scheduled into it now:",
  ].concat(scheduled.flatMap(function (input) {
    return [{ quoted: String(input.text || input.preview).replace(/\r\n?|[\u2028\u2029]/g, "\n") },
      ((input.text || "").length >= 2000 ? "[first 2000 characters] " : "") + "(" + (input.kind === "recurring" ? "repeats, next " : "") +
        new Date(input.nextAt).toLocaleString() + (makerOf(input) ? ", made by " + makerOf(input) : "") + ")" +
        (input.notSent ? "\nNot sent by itself: " + input.notSent : "")];
  }), msg.background ? ["Background work that is still running in this session ends when you take it over."] : []).filter(Boolean);
}

function closeQuestion() {
  var open = dialog;
  dialog = null;
  shown = null;
  if (open) open.close();
}

function ask(msg) {
  if (msg.processing && !msg.stoppable) {
    held = null;
    closeQuestion();
    composer.note(UNSTOPPABLE, true);
    return;
  }
  var message = held;
  var mine = {};
  shown = mine;
  dialog = showConfirm(msg.processing ? RUNNING_QUESTION : takeoverQuestion(msg), function () {
    dialog = null;
    if (held !== message) return;
    if (msg.processing) stopTheTurn();
    else sayYes(msg);
  }, msg.processing ? "Stop the turn" : "Take over and send", false, undefined, function () {
    // Closed without a yes: nothing changes and the composer keeps the message.
    if (shown !== mine) return;
    dialog = null;
    held = null;
  });
}

function transmit(frame) {
  if (composer.send(frame)) return true;
  // Still held, so that its attachments stay when the session is shown again.
  held.unsent = true;
  held.saidYes = false;
  composer.note(NOT_CONNECTED, true);
  return false;
}

function sayYes(msg) {
  held.saidYes = true;
  transmit({
    type: "take_over_session",
    localId: held.localId,
    scheduled: (msg.scheduled || []).map(function (input) { return input.id; }),
    background: !!msg.background,
  });
}

// What follows the stop is asked of the server again once the turn has ended:
// the old answer may not hold any more.
function stopTheTurn() {
  if (!transmit({ type: "stop" })) return;
  if (held.ended) return askAgain();
  held.waiting = true;
  composer.note("Stopping the turn. You are asked about taking the session over once it has stopped.", false);
}

function askAgain() {
  held.waiting = false;
  // Marked as only a question: the server never carries this one out.
  transmit(Object.assign({ askFirst: true }, held.payload));
}

/** The turn of the session on screen has ended. */
export function handleTakeoverTurnEnded() {
  if (!held) return;
  held.ended = true;
  if (held.waiting) askAgain();
}

store.subscribe(['processing'], function (state) {
  // A lost connection ends no turn that could be asked about.
  if (!state.processing && state.connected !== false) handleTakeoverTurnEnded();
});

/**
 * Asks about a message into a session that belongs to nobody, and keeps it until
 * the answer is in.
 * @param {{payload: object, deliver: function()}} message  deliver sends the composer
 */
export function holdForTakeover(message) {
  if (store.get('sessionNeedsOwner') === "gone") return composer.note("This session is no longer available to you, so your message was not sent.", true);
  closeQuestion();
  // An answer can still come for what was asked about just before.
  var asked = (held ? held.asked : []).concat(message.payload.sendId);
  held = Object.assign({ localId: store.get('activeSessionId'), saidYes: false, waiting: false, ended: false, asked: asked }, message);
  askAgain();
}

/** A message went out as usual; kept in case the server holds it back. */
export function noteSentMessage(message) {
  putBack = null;
  sent = sent.slice(-19).concat(Object.assign({ localId: store.get('activeSessionId') }, message));
}

/** Whether the composer holds a message that is being asked about. */
export function holdsForTakeover() { return !!held && !held.unsent; }

/** A session is on screen: what was asked about another, or before, is over. Where a
 *  message is held in it, answers what puts its attachments back after the clearing. */
export function handleTakeoverSessionShown(msg) {
  var keptBack = held && held.localId === msg.id ? composer.keep() : null;
  closeQuestion();
  held = null;
  sent = [];
  putBack = null;
  store.set({ sessionNeedsOwner: !!msg.needsOwner });
  return keptBack && function () {
    keptBack();
    showToast("Your message was not sent. It is still in the composer.", "warn");
  };
}

// A message the page did not know to ask about: its text goes back to its session.
function giveBack(message) {
  sent.splice(sent.indexOf(message), 1);
  if (message.messageId) composer.unqueue(message.messageId);
  var said = !!putBack;
  putBack = composer.restore(message, putBack);
  if (said) return;
  var line = held ? NOT_SENT : NOT_SENT + " Send it again to take the session over.";
  // A direct message has the conversation too, so the line does not go into it.
  if (store.get('dmMode')) showToast(line, "warn");
  else composer.note(line, true);
}

export function handleSessionUnowned(msg) {
  if (msg.localId !== store.get('activeSessionId')) return;
  store.set({ sessionNeedsOwner: true });
  // Looked up first: a question about another message stays as it is.
  var back = sent.find(function (message) { return message.localId === msg.localId && msg.sendId && message.sendId === msg.sendId; });
  if (back) return giveBack(back);
  // Without a name it answers what is being asked about, a take-over included.
  if (held && (!msg.sendId || held.asked.indexOf(msg.sendId) !== -1)) {
    held.saidYes = false;
    held.waiting = false;
    held.ended = false;
    ask(msg);
    return;
  }
  composer.note(NOT_SENT, true);
}

export function handleSessionHasOwner(msg) {
  if (msg.localId !== store.get('activeSessionId')) return;
  store.set({ sessionNeedsOwner: msg.readable === false && "gone", forkRefusal: msg.forkRefusal || "" });
  if (msg.tightened) composer.note(msg.tightened, false);
  if (!held || held.localId !== msg.localId) return;
  var message = held;
  held = null;
  closeQuestion();
  if (!msg.mine || !message.saidYes) composer.note(OWNED_NOW, true);
  else message.deliver();
}

export function handleTakeoverRefused(msg) {
  if (!held || held.localId !== msg.localId) return;
  held = null;
  closeQuestion();
  composer.note(msg.text, true);
}
