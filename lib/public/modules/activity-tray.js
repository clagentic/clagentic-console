// activity-tray.js - the Activity tray: everything the console is doing, waiting
// on or has done, in four sections (Needs you / Running / Scheduled / Recent),
// drawn from the activity feed and nothing else, in the shared list panel.
//
// The tray is the one quiet surface: nothing here interrupts. What interrupts is
// a prompt's banner (app-notifications.js), and that has its row here too.

import { sendWs } from './ws-ref.js';
import { store } from './store.js';
import { createListPanel } from './list-panel.js';
import { subscribe, activityItems, sectionOf } from './activity-feed-store.js';
import { createRowRenderer, rowKeyOf, onSignInStarted, putAway } from './activity-rows.js';
import { onBuildOfferChange, resetBuildOffer, resendPendingDecline } from './build-offer.js';
import { isBuildOfferItem, isClearable } from './activity-item.js';
import { initActivityIndicator } from './activity-indicator.js';

// The server takes at most this many ids in one ack (lib/activity-feed/ws.js).
var ACK_BATCH = 50;

var panel = null;
// What a re-init takes down: the listeners the last init put up.
var stops = [];
// Whether the last feed event held the build offer: its going ends the confirm step.
var offerHeld = false;

/** Asks the server to clear these ids for this person. */
export function ackItems(ids) {
  for (var i = 0; i < ids.length; i += ACK_BATCH) {
    sendWs({ type: "activity_ack", ids: ids.slice(i, i + ACK_BATCH) });
  }
}

// "Clear all": every row that has an X, as listed now. What finishes after the
// press stays.
function clearAll() {
  putAway(activityItems().filter(isClearable).map(function (item) { return item.id; }), ackItems);
}

function refresh() {
  if (!panel) return;
  panel.sync(activityItems().filter(function (item) { return sectionOf(item) !== null; }));
}

/** Opens the tray (a tap on a console notice's push opens it too). */
export function openActivityTray() {
  if (panel) panel.open();
}

export function closeActivityTray() {
  if (panel) panel.close();
}

/** The tray's node (the prompt answers in its rows are restored with the banners'). */
export function trayElement() {
  return panel ? panel.el : null;
}

/**
 * Draws the indicator and the tray, and keeps both on the feed.
 * @param {Document} [doc]
 */
export function initActivityTray(doc) {
  // A second init starts over: one set of listeners, one panel.
  stops.forEach(function (stop) { stop(); });
  stops = [];
  offerHeld = activityItems().some(isBuildOfferItem);
  var indicator = initActivityIndicator(doc);
  stops.push(indicator.stop);
  var renderRow = createRowRenderer({
    doc: doc,
    ack: ackItems,
    close: closeActivityTray,
  });
  panel = createListPanel({
    id: "activity-tray",
    title: "Activity",
    emptyText: "Nothing needs you.",
    clearLabel: "Clear all activity",
    canClear: function (items) { return items.some(isClearable); },
    onClear: clearAll,
    closeLabel: "Close activity tray",
    opener: indicator.button,
    rowKey: rowKeyOf,
    renderRow: renderRow,
    groups: [
      { id: "needs", title: "Needs you" },
      { id: "running", title: "Running" },
      { id: "scheduled", title: "Scheduled" },
      { id: "recent", title: "Recent" },
    ],
    groupOf: sectionOf,
    doc: doc,
  });
  // A re-init draws a new panel: the old one leaves the document with its listeners.
  var drawn = panel;
  stops.push(function () {
    if (drawn.isOpen()) drawn.close();
    if (drawn.el.parentNode) drawn.el.parentNode.removeChild(drawn.el);
  });
  stops.push(subscribe(function (event) {
    // The confirm step belongs to the offer: with the offer gone it goes too.
    var heldBefore = offerHeld;
    offerHeld = event.items.some(isBuildOfferItem);
    if (heldBefore && !offerHeld) resetBuildOffer();
    // A decline the last connection could not carry goes now, if the offer stands.
    else if (event.kind === "snapshot") resendPendingDecline(event.items.filter(isBuildOfferItem)[0] || null);
    refresh();
  }));
  stops.push(onBuildOfferChange(refresh));
  stops.push(onSignInStarted(refresh));
  // A prompt's answers show only for the session on screen.
  stops.push(store.subscribe(["activeSessionId", "currentSlug"], refresh));
  refresh();
  return panel;
}
