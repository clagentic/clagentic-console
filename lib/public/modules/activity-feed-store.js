// activity-feed-store.js - the activity feed the server keeps (lib/activity-feed/),
// held in the page. The server sends the viewer's whole feed on connect
// (activity_snapshot) and coalesced changes after it (activity_changed); the page
// never derives an item from any other message. The Activity indicator, the tray
// and the prompt banners are all drawn from what is held here.
//
// The list in the store (activityItems) is newest first. A page that missed any
// number of changes holds what a page that saw them all holds after the next
// snapshot.

import { store } from './store.js';

var items = new Map();
var snapshotAt = 0;
var listeners = [];

function isItem(item) {
  return !!item && typeof item === "object" && typeof item.id === "string" && item.id !== "";
}

function sorted() {
  return Array.from(items.values()).sort(function (a, b) { return b.updatedAt - a.updatedAt; });
}

function publish(event) {
  var list = sorted();
  store.set({ activityItems: list, activitySnapshotAt: snapshotAt });
  event.items = list;
  listeners.slice().forEach(function (fn) {
    try {
      fn(event);
    } catch (e) {
      console.error("[activity] a listener failed:", e && e.message ? e.message : e);
    }
  });
}

/**
 * Calls fn after every snapshot and change with
 * { kind: "snapshot"|"changed", items, added, removed }: items is the whole feed
 * now, added the items this page had not held before (a change only: a snapshot
 * is state, not arrival), removed the ids that left it.
 * @param {function(object): void} fn
 * @returns {function(): void} unsubscribes.
 */
export function subscribe(fn) {
  listeners.push(fn);
  return function () { listeners = listeners.filter(function (l) { return l !== fn; }); };
}

/** The items the page holds, newest first. */
export function activityItems() {
  return sorted();
}

/** The server time of the snapshot the page holds (0 before the first). */
export function activitySnapshotTime() {
  return snapshotAt;
}

export function handleActivitySnapshot(msg) {
  var before = items;
  items = new Map();
  (Array.isArray(msg.items) ? msg.items : []).filter(isItem).forEach(function (item) { items.set(item.id, item); });
  snapshotAt = typeof msg.at === "number" ? msg.at : snapshotAt;
  var removed = [];
  before.forEach(function (item, id) { if (!items.has(id)) removed.push(id); });
  publish({ kind: "snapshot", added: [], removed: removed });
}

export function handleActivityChanged(msg) {
  var removed = (Array.isArray(msg.removed) ? msg.removed : []).filter(function (id) { return items.has(id); });
  removed.forEach(function (id) { items.delete(id); });
  var added = [];
  (Array.isArray(msg.upserts) ? msg.upserts : []).filter(isItem).forEach(function (item) {
    if (!items.has(item.id)) added.push(item);
    items.set(item.id, item);
  });
  publish({ kind: "changed", added: added, removed: removed });
}

// --- Sections: what the tray shows and the indicator counts ---

export var SECTIONS = ["needs", "running", "scheduled", "recent"];

/**
 * The tray section an item belongs to. A waiting item is something the person
 * has to act on. Waiting is the one state a person can also put away (an ack),
 * for a notice that has no answer (a sign-in already done elsewhere): a waiting
 * item that was acked belongs to no section.
 * @param {object} item
 * @returns {?string}
 */
export function sectionOf(item) {
  if (item.state === "waiting") return item.acked === true ? null : "needs";
  if (item.state === "running") return "running";
  if (item.state === "scheduled") return "scheduled";
  return "recent";
}

/**
 * The feed split into the tray's sections. Recent lists what is new first and
 * what was already cleared after it; Scheduled is soonest first.
 * @param {object[]} list
 * @returns {{needs: object[], running: object[], scheduled: object[], recent: object[]}}
 */
export function sectionsOf(list) {
  var out = { needs: [], running: [], scheduled: [], recent: [] };
  list.forEach(function (item) {
    var section = sectionOf(item);
    if (section) out[section].push(item);
  });
  out.scheduled.sort(function (a, b) { return (a.dueAt || Infinity) - (b.dueAt || Infinity); });
  out.recent.sort(function (a, b) { return (a.acked === true) - (b.acked === true); });
  return out;
}

/** What needs the person: the indicator's count. */
export function needsCount(list) {
  return list.filter(function (item) { return sectionOf(item) === "needs"; }).length;
}

/**
 * The ids a "Clear recent" acknowledges: what is finished and not yet cleared.
 * The server skips prompts and the build offer itself; the page names none of them.
 */
export function clearableRecentIds(list) {
  return list.filter(function (item) { return sectionOf(item) === "recent" && item.acked !== true; })
    .map(function (item) { return item.id; });
}

/**
 * The feed as the service worker's reconcile reads the page's list (the shape
 * lib/public/notify-sw-logic.js judges a shown push against): a prompt as
 * { key, meta: { requestId } }, and a session with a prompt waiting as
 * { meta: { reminderKey } } so its prompt reminder is not closed under it.
 * @param {object[]} list
 * @param {function(object): string} reminderKeyOf the session key of an item.
 */
export function reconcileEntriesOf(list, reminderKeyOf) {
  var out = [];
  list.forEach(function (item) {
    if (item.source !== "prompt" || item.state !== "waiting") return;
    out.push({ key: null, slug: item.slug, sessionId: item.sessionId, meta: { requestId: item.requestId } });
    out.push({ key: null, meta: { reminderKey: reminderKeyOf(item) } });
  });
  return out;
}
