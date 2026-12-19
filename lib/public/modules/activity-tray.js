// activity-tray.js - the Activity tray: everything the console is doing, waiting
// on or has done, in four sections (Needs you / Running / Scheduled / Recent),
// drawn from the activity feed and nothing else. A desktop panel; at the
// width the stylesheets call a phone, a bottom sheet over the page.
//
// The tray is the one quiet surface: nothing here interrupts. What interrupts is
// a prompt's banner (app-notifications.js), and that has its row here too.

import { sendWs } from './ws-ref.js';
import { store } from './store.js';
import { createListPanel } from './list-panel.js';
import { isPhoneWidth } from './overlay-stack.js';
import { subscribe, activityItems, sectionOf, clearableRecentIds } from './activity-feed-store.js';
import { createRowRenderer, rowKeyOf, onSignInStarted } from './activity-rows.js';
import { onBuildOfferChange, resetBuildOffer, resendPendingDecline } from './build-offer.js';
import { isBuildOfferItem } from './activity-item.js';
import { initActivityIndicator } from './activity-indicator.js';

// The server takes at most this many ids in one ack (lib/activity-feed/ws.js).
var ACK_BATCH = 50;

var panel = null;
// What a re-init takes down: the listeners the last init put up.
var stops = [];
// Whether the last feed event held the build offer: its going ends the confirm step.
var offerHeld = false;

/** The row's X, and the answer to a sign-in dealt with: clears these ids for this person. */
export function ackItems(ids) {
  for (var i = 0; i < ids.length; i += ACK_BATCH) {
    sendWs({ type: "activity_ack", ids: ids.slice(i, i + ACK_BATCH) });
  }
}

// "Clear recent": the section's own control. The server leaves out what is not
// finished; the page names only what it shows as finished.
function clearRecent() {
  if (clearableRecentIds(activityItems()).length) sendWs({ type: "activity_ack_all", section: "recent" });
}

function presentation() {
  return isPhoneWidth() ? "sheet" : "panel";
}

function refresh() {
  if (!panel) return;
  panel.el.setAttribute("data-presentation", presentation());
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
    emptyText: "Nothing needs you, and nothing has happened yet.",
    closeLabel: "Close activity tray",
    opener: indicator.button,
    rowKey: rowKeyOf,
    renderRow: renderRow,
    groups: [
      { id: "needs", title: "Needs you", action: null },
      { id: "running", title: "Running", action: null },
      { id: "scheduled", title: "Scheduled", action: null },
      { id: "recent", title: "Recent", action: { label: "Clear recent", ariaLabel: "Clear recent activity", onClick: clearRecent } },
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
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("resize", refresh);
    stops.push(function () { window.removeEventListener("resize", refresh); });
  }
  refresh();
  return panel;
}
