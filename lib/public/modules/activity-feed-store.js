// activity-feed-store.js - the activity feed the server keeps (lib/activity-feed/),
// held in the page store and drawn by nothing yet. The server sends the viewer's
// whole feed on connect (activity_snapshot) and coalesced changes after it
// (activity_changed); the page never derives an item from any other message.
//
// The list in the store is newest first. A page that missed any number of
// changes holds what a page that saw them all holds after the next snapshot.

import { store } from './store.js';
import { sendWs } from './ws-ref.js';

var MAX_ACK_IDS = 50;
var items = new Map();

function isItem(item) {
  return !!item && typeof item === "object" && typeof item.id === "string" && item.id !== "";
}

function publish() {
  var list = Array.from(items.values()).sort(function (a, b) { return b.updatedAt - a.updatedAt; });
  store.set({ activityItems: list });
}

export function handleActivitySnapshot(msg) {
  items = new Map();
  (Array.isArray(msg.items) ? msg.items : []).filter(isItem).forEach(function (item) { items.set(item.id, item); });
  publish();
}

export function handleActivityChanged(msg) {
  (Array.isArray(msg.removed) ? msg.removed : []).forEach(function (id) { items.delete(id); });
  (Array.isArray(msg.upserts) ? msg.upserts : []).filter(isItem).forEach(function (item) { items.set(item.id, item); });
  publish();
}

/** Acknowledge items, as this user, on every device. */
export function ackActivity(ids) {
  var named = (Array.isArray(ids) ? ids : []).filter(function (id) { return typeof id === "string"; });
  for (var i = 0; i < named.length; i += MAX_ACK_IDS) {
    sendWs({ type: "activity_ack", ids: named.slice(i, i + MAX_ACK_IDS) });
  }
}

/** Acknowledge everything finished in Recent. */
export function ackAllRecent() {
  sendWs({ type: "activity_ack_all", section: "recent" });
}

/** The held items, newest first (read-only). */
export function getActivityItems() {
  return store.get("activityItems") || [];
}
