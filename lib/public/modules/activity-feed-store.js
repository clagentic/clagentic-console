// activity-feed-store.js - the activity feed the server keeps (lib/activity-feed/),
// held in the page store and drawn by nothing yet. The server sends the viewer's
// whole feed on connect (activity_snapshot) and coalesced changes after it
// (activity_changed); the page never derives an item from any other message.
//
// The list in the store (activityItems) is newest first. A page that missed any
// number of changes holds what a page that saw them all holds after the next
// snapshot.

import { store } from './store.js';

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
