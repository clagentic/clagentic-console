// session-takeover.js - the page's side of a session that belongs to nobody on
// a console with several people. A message written into it is kept in the
// composer while the person is asked whether to take the session over, and is
// sent only after a yes. The server holds the message back too and decides who
// may take over.

import { store } from './store.js';
import { showConfirm } from './app-modals.js';

// What the composer lends:
// { send(frame) -> bool, restore(sent), note(text, isError) }.
var composer = null;
var held = null;     // the message the question is about
var sent = null;     // the last message sent, for one the server held back unasked
var dialog = null;
var shown = null;    // marks the dialog on screen, so a replaced one changes nothing

var RUNNING_QUESTION = "This session belongs to nobody and a turn is running in it, so it cannot be taken over now. " +
  "Stop the turn, and you are asked about taking it over. Your message stays in the composer.";
var NOT_CONNECTED = "Not connected: your message was not sent. It is still in the composer.";
var OWNED_NOW = "This session has an owner now, so your message was not sent. It is still in the composer.";

export function registerTakeoverComposer(parts) { composer = parts; }

export function needsTakeover() { return !!store.get('sessionNeedsOwner'); }

/** What taking the session over means, with what is scheduled into it. */
export function takeoverQuestion(msg) {
  var scheduled = msg.scheduled || [];
  return [
    "This session belongs to nobody. If you take it over it is yours, and from now on its work runs as you, with " +
      (msg.account ? "your account, your browser and your tool servers." : "your browser and your tool servers."),
    "What a schedule, a trigger or the command line sends into it later runs as you too.",
    scheduled.length === 0 ? "Nothing is scheduled into it now." : "Scheduled into it now:\n" + scheduled.map(function (input) {
      return "- " + input.preview + " (" + (input.kind === "recurring" ? "repeats, next " : "") +
        new Date(input.nextAt).toLocaleString() + ")";
    }).join("\n"),
  ].concat(msg.background ? ["Background work that is still running in this session ends when you take it over."] : []).join("\n\n");
}

function closeQuestion() {
  var open = dialog;
  dialog = null;
  shown = null;
  if (open) open.close();
}

function ask(msg) {
  var message = held;
  var mine = {};
  shown = mine;
  dialog = showConfirm(msg.processing ? RUNNING_QUESTION : takeoverQuestion(msg), function () {
    dialog = null;
    if (held !== message) return;
    if (msg.processing) stopTheTurn(msg);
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
  held = null;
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

function stopTheTurn(msg) {
  held.stopped = Object.assign({}, msg, { processing: false });
  if (!store.get('processing')) return askAfterStop();
  if (transmit({ type: "stop" })) composer.note("Stopping the turn. You are asked about taking the session over once it has stopped.", false);
}

function askAfterStop() {
  if (!held || !held.stopped || store.get('processing')) return;
  var msg = held.stopped;
  held.stopped = null;
  ask(msg);
}

store.subscribe(['processing'], askAfterStop);

/**
 * Asks about a message into a session that belongs to nobody, and keeps it until
 * the answer is in.
 * @param {{payload: object, deliver: function(): boolean}} message  deliver
 *   sends it once the session is the person's
 */
export function holdForTakeover(message) {
  closeQuestion();
  held = null;
  // Marked as only a question: the server never carries this one out.
  if (!transmit(Object.assign({ askFirst: true }, message.payload))) return;
  held = Object.assign({ localId: store.get('activeSessionId'), saidYes: false, stopped: null }, message);
}

/** A message went out as usual; kept in case the server holds it back. */
export function noteSentMessage(message) {
  sent = Object.assign({ localId: store.get('activeSessionId') }, message);
}

/** A session is on screen: what was asked about another, or before, is over. */
export function handleTakeoverSessionShown(msg) {
  closeQuestion();
  held = null;
  sent = null;
  store.set({ sessionNeedsOwner: !!msg.needsOwner });
}

export function handleSessionUnowned(msg) {
  if (msg.localId !== store.get('activeSessionId')) return;
  store.set({ sessionNeedsOwner: true });
  if (held) {
    held.saidYes = false;
    held.stopped = null;
    ask(msg);
    return;
  }
  // The page did not know when it sent: the text goes back to the composer.
  if (!sent || sent.localId !== msg.localId) return;
  composer.restore(sent);
  sent = null;
  composer.note("This session belongs to nobody, so your message was not sent. Send it again to take the session over.", true);
}

export function handleSessionHasOwner(msg) {
  if (msg.localId !== store.get('activeSessionId')) return;
  store.set({ sessionNeedsOwner: false });
  if (!held || held.localId !== msg.localId) return;
  var message = held;
  held = null;
  closeQuestion();
  if (!msg.mine || !message.saidYes) composer.note(OWNED_NOW, true);
  else if (!message.deliver()) composer.note(NOT_CONNECTED, true);
}

export function handleTakeoverRefused(msg) {
  if (!held || held.localId !== msg.localId) return;
  held = null;
  closeQuestion();
  composer.note(msg.text, true);
}
