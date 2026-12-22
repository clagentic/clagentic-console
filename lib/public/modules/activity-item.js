// activity-item.js - what the page reads off one activity feed item: the card it
// draws as, where it opens, and whether it belongs to the session on screen. The
// prompt banners (app-notifications.js) and the tray's rows (activity-rows.js)
// share it, so a prompt looks and routes the same on both.

import { store } from './store.js';

// The notification type each kind of item was raised as, for the types the card
// draws specially (notification-card.js reads the type). The server names it
// (item.notifyType); this is the fallback for an item that carries none.
var TYPE_OF_KIND = {
  permission: "permission_request",
  question: "ask_user",
  input: "elicitation",
  auth_required: "auth_required",
  build_update_offer: "build_update_offer",
  update_available: "update_available",
};

/** A prompt a person must answer (a permission, a question, a request for input). */
export function isPromptItem(item) {
  return !!item && item.source === "prompt" && item.state === "waiting";
}

/** The "not logged in" notice of a session's agent. */
export function isSignInItem(item) {
  return !!item && item.source === "system" && item.kind === "auth_required" && item.state === "waiting";
}

/**
 * What a person can put away: a finished item, or a "not logged in" notice (a
 * sign-in already done elsewhere), not cleared yet. A row's X and "Clear all"
 * both ask this; everything else ends its own way.
 */
export function isClearable(item) {
  if (!item || item.acked === true) return false;
  return item.state === "done" || item.state === "failed" || item.state === "info" || isSignInItem(item);
}

/** The build-update offer, for an admin. */
export function isBuildOfferItem(item) {
  return !!item && item.source === "system" && item.kind === "build_update_offer";
}

/** The "update available" notice, for an admin. */
export function isUpdateItem(item) {
  return !!item && item.source === "system" && item.kind === "update_available";
}

/** What interrupts: the items that get a banner as they arrive. */
export function isBannerItem(item) {
  return isPromptItem(item) || isSignInItem(item);
}

/**
 * The item as a notification, the shape notification-card.js draws and the
 * service worker's reconcile reads.
 * @param {object} item
 * @returns {object}
 */
export function notifOf(item) {
  var meta = item.meta && typeof item.meta === "object" ? item.meta : {};
  return {
    id: item.id,
    type: item.notifyType || TYPE_OF_KIND[item.kind] || item.kind,
    category: item.category || null,
    slug: item.slug || "",
    sessionId: item.sessionId,
    peerId: meta.peerId || null,
    title: item.title,
    body: item.detail,
    meta: meta,
    createdAt: item.createdAt,
  };
}

/** Where Open goes: the target the one router (notify-client.js routeTo) reads. */
export function routeOf(item) {
  var meta = item.meta && typeof item.meta === "object" ? item.meta : {};
  return {
    slug: item.slug || null,
    sessionId: item.sessionId === null || item.sessionId === undefined ? null : item.sessionId,
    requestId: item.requestId || null,
    peerId: meta.peerId || null,
  };
}

/** Whether Open has a place to go: a session, a conversation or a console place. */
export function canOpen(item) {
  var r = routeOf(item);
  return !!(r.sessionId || r.peerId || isBuildOfferItem(item) || isUpdateItem(item));
}

// Session local ids are unique only within a project: a session id names the
// session on screen only together with the project's slug.
/** Whether the item belongs to the session this page shows. */
export function isOwnSession(item) {
  if (!item || !item.slug || item.sessionId === null || item.sessionId === undefined) return false;
  var active = store.get("activeSessionId");
  if (active === null || active === undefined) return false;
  return item.slug === (store.get("currentSlug") || "") && String(item.sessionId) === String(active);
}
