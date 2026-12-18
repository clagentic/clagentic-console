// build-offer.js - the build-update offer's actions, drawn in its Needs-you row of
// the Activity tray (activity-rows.js).
//
// The offer itself is a feed item (kind build_update_offer, for admins): it says a
// newer build is installed than the one running. Applying it takes two steps.
// Restart asks the daemon for the offer (what a restart would end); nothing
// restarts. The answer arrives as a diagnostic carrying a one-use token, held here
// as the offer's confirm step, and only "Restart now" sends that token back.
// Decline is its own action: the server withdraws the offer for every admin on
// every device and keeps it quiet for a cooldown, so a reload or another device
// does not bring it back.

import { sendWs } from './ws-ref.js';
import { buildUpdateDetailEl } from './build-update-detail.js';
import { sessionLinesOf, messageWithoutSessions, buildSessionsEl } from './build-update-sessions.js';
import { showToast } from './utils.js';

// A click disables its button until the daemon answers. The answer is a
// restart_for_build_update_result frame, but a refused request (admin gate) or a
// reply lost with the socket is never followed by one, so the wait is bounded: a
// button that stayed dimmed for ever looked like a restart under way.
var REPLY_TIMEOUT_MS = 15000;
var SEND_FAILED_TEXT = "Not connected to Clagentic: Console right now. Wait for it to reconnect, then try again.";
var DECLINE_PENDING_TEXT = "Not connected to Clagentic: Console right now. Decline will be sent when it reconnects.";
var NO_ANSWER_TEXT = "Clagentic: Console did not answer, so the restart may not have been requested. Try again.";
var RESTARTING_TEXT = "Restarting Clagentic: Console to apply the installed update. This page reconnects when it is back.";

// The confirm step the daemon issued to this admin: { message, buildUpdate }.
var confirmOffer = null;
// A Decline pressed while the socket was down, waiting for the next connect.
var declinePending = null;
var nextRequestId = 1;
var awaitingReply = []; // [{btn, timer, requestId, label}]
// The daemon scheduled the restart: every request button of the offer reads as
// pending from now on, however often the row is drawn, until the offer is gone.
var restartScheduled = false;
var CONFIRM_LABEL = "Restart now";
var changeListeners = [];

function changed() {
  changeListeners.slice().forEach(function (fn) { fn(); });
}

/**
 * Calls fn when the confirm step appears or goes (the row redraws).
 * @returns {function(): void} stops calling fn.
 */
export function onBuildOfferChange(fn) {
  changeListeners.push(fn);
  return function () { changeListeners = changeListeners.filter(function (l) { return l !== fn; }); };
}

/** Whether the confirm step is held (the offer row draws it in place of the offer). */
export function buildConfirmHeld() {
  return confirmOffer !== null;
}

/**
 * The daemon's answer to a Restart click: what a restart would end, with the
 * token that confirms it. A newer one replaces the older (the daemon spends a
 * token on first use).
 * @param {{message: string, buildUpdate: object}} entry
 */
export function setBuildConfirm(entry) {
  if (!entry || !entry.buildUpdate || typeof entry.buildUpdate.token !== "string") return;
  // A new confirm step is a fresh button: a request still waiting on the spent
  // token has been answered by this offer.
  if (!confirmOffer || confirmOffer.buildUpdate.token !== entry.buildUpdate.token) dropWaiting(CONFIRM_LABEL);
  confirmOffer = { message: entry.message || "", buildUpdate: entry.buildUpdate };
  changed();
}

function dropWaiting(label) {
  awaitingReply = awaitingReply.filter(function (slot) {
    if (label && slot.label !== label) return true;
    clearTimeout(slot.timer);
    return false;
  });
}

/** The daemon withdrew the confirm step (a retraction). A scheduled restart stays pending. */
export function clearBuildConfirm() {
  if (confirmOffer === null) return;
  confirmOffer = null;
  changed();
}

/** The offer is gone (adopted, declined, or no longer stale): nothing of it is kept. */
export function resetBuildOffer() {
  declinePending = null;
  restartScheduled = false;
  dropWaiting(null);
  clearBuildConfirm();
}

function setSendFailedNote(btn, text) {
  var host = btn.parentNode;
  if (!host) return;
  var note = host.querySelectorAll(".build-update-send-failed")[0];
  if (!text) {
    if (note && note.parentNode) note.parentNode.removeChild(note);
    return;
  }
  if (!note) {
    note = document.createElement("div");
    note.className = "build-update-send-failed";
    host.appendChild(note);
  }
  note.textContent = text;
}

function releaseSlot(slot, reenable, note) {
  clearTimeout(slot.timer);
  awaitingReply = awaitingReply.filter(function (s) { return s !== slot; });
  if (reenable) slot.btn.disabled = false;
  if (note) setSendFailedNote(slot.btn, note);
}

function awaitReply(btn, requestId, label) {
  var slot = { btn: btn, timer: null, requestId: requestId, label: label };
  slot.timer = setTimeout(function () { releaseSlot(slot, true, NO_ANSWER_TEXT); }, REPLY_TIMEOUT_MS);
  awaitingReply.push(slot);
}

/**
 * The daemon's answer to a restart request. `ok: true` means the restart is
 * scheduled: the buttons stay disabled and the page says so. Anything else (a
 * fresh offer to confirm, a refusal, nothing to apply) gives the buttons back so
 * the admin can act on what is now on screen. Only the slot whose requestId the
 * result echoes is released; a result that names no pending request releases
 * nothing (the slot's own timeout covers it).
 */
export function settleBuildUpdateRequest(result) {
  var requestId = result && typeof result.requestId === "string" ? result.requestId : null;
  if (!requestId) return;
  var restarting = result.ok === true;
  var refusal = !restarting && typeof result.error === "string" ? result.error : null;
  var slots = awaitingReply.filter(function (s) { return s.requestId === requestId; });
  // A scheduled restart is kept by label, not on the button: the row is drawn
  // again as the feed changes, and a new button must come up still pending.
  if (restarting && slots.length) restartScheduled = true;
  slots.forEach(function (slot) { releaseSlot(slot, !restarting, refusal); });
  if (restarting && slots.length) showToast(RESTARTING_TEXT, "info");
}

// A button that sends one frame and waits for its answer. `frame(requestId)` is
// the message; a frame that did not reach an open socket leaves the button usable.
function requestButton(label, frame) {
  var btn = document.createElement("button");
  btn.className = "activity-row-action activity-row-action-primary";
  btn.setAttribute("type", "button");
  btn.textContent = label;
  btn.addEventListener("click", function (e) {
    if (e && e.stopPropagation) e.stopPropagation();
    var requestId = "bu-" + (nextRequestId++);
    if (sendWs(frame(requestId)) !== true) {
      setSendFailedNote(btn, SEND_FAILED_TEXT);
      return;
    }
    setSendFailedNote(btn, null);
    btn.disabled = true;
    awaitReply(btn, requestId, label);
  });
  // A redraw of the row while a request waits, or after the restart was
  // scheduled, brings the button up in the same state.
  if (restartScheduled) btn.disabled = true;
  awaitingReply.forEach(function (slot) {
    if (slot.label === label) { slot.btn = btn; btn.disabled = true; }
  });
  return btn;
}

/**
 * Decline: the server withdraws the offer everywhere; nothing is answered here.
 * A decline that did not reach an open socket is not lost: the row says so and
 * keeps the confirm step, and the decline is sent when the connection is back
 * (resendPendingDecline). The decline names the build pair the admin saw, so the
 * server withdraws only that offer, and a pending one is kept for that pair alone.
 * @param {Element} [btn] the button pressed, for the note.
 * @param {?string} identity the build pair of the offer on screen (offerIdentityOf).
 * @returns {boolean} whether the decline was sent.
 */
export function declineBuildOffer(btn, identity) {
  if (sendWs({ type: "build_update_decline", build: identity || null }) !== true) {
    declinePending = identity || null;
    if (btn) setSendFailedNote(btn, DECLINE_PENDING_TEXT);
    return false;
  }
  declinePending = null;
  confirmOffer = null;
  changed();
  return true;
}

/**
 * The build pair an offer item names: the identity a decline carries. Built
 * exactly as the daemon builds it (offerIdentity in lib/build-update-notify.js),
 * so both sides agree for any offer, a missing sha included; change both together.
 */
export function offerIdentityOf(item) {
  var b = item && item.meta && item.meta.buildUpdate;
  if (!b || typeof b !== "object") return null;
  return String(b.loadedBuildSha) + ":" + String(b.installedBuildSha);
}

/**
 * Sends a decline the connection could not carry, once it can (called on each
 * connect with the offer item the snapshot holds, or null). A pending decline
 * is for the offer it was pressed on: a different offer, or none, drops it.
 */
export function resendPendingDecline(heldItem) {
  if (!declinePending) return;
  if (!heldItem || offerIdentityOf(heldItem) !== declinePending) {
    declinePending = null;
    return;
  }
  declineBuildOffer(null, declinePending);
}

function declineButton(identity) {
  var btn = document.createElement("button");
  btn.className = "activity-row-action";
  btn.setAttribute("type", "button");
  btn.textContent = "Decline";
  btn.addEventListener("click", function (e) {
    if (e && e.stopPropagation) e.stopPropagation();
    declineBuildOffer(btn, identity);
  });
  return btn;
}

/**
 * The offer row's body and actions. The offer says what changed; once the
 * daemon has issued the confirm step the row says what a restart would end, with
 * "Restart now" in place of "Restart".
 * @param {object} item the build_update_offer feed item.
 * @returns {Node[]}
 */
export function buildOfferNodes(item) {
  var nodes = [];
  var offer = confirmOffer ? confirmOffer.buildUpdate : (item.meta && item.meta.buildUpdate) || null;
  if (confirmOffer) {
    var lines = sessionLinesOf(offer);
    var text = document.createElement("div");
    text.className = "activity-row-detail diagnostic-multiline";
    text.textContent = messageWithoutSessions(confirmOffer.message, lines);
    nodes.push(text);
    var sessions = buildSessionsEl(lines);
    if (sessions) nodes.push(sessions);
  }
  var detail = buildUpdateDetailEl(offer);
  if (detail) nodes.push(detail);
  var actions = document.createElement("div");
  actions.className = "activity-row-actions";
  if (confirmOffer) {
    var token = offer.token;
    actions.appendChild(requestButton("Restart now", function (requestId) {
      return { type: "restart_for_build_update", confirmToken: token, requestId: requestId };
    }));
  } else {
    actions.appendChild(requestButton("Restart", function (requestId) {
      return { type: "restart_for_build_update", requestId: requestId };
    }));
  }
  actions.appendChild(declineButton(offerIdentityOf(item)));
  nodes.push(actions);
  return nodes;
}
