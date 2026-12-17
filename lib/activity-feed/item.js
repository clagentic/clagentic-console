"use strict";

// The shape of one activity item and the rules that build it. Pure: nothing
// here reads a clock, a file or a connection.
//
// An item is one thing the console is doing, waiting on or has done, held once
// on the server and shown to each viewer who may see it:
//   id            deterministic: source, kind, project slug, session and, for a
//                 prompt, the request id. The same event raised twice is one item.
//   source        what produced it (SOURCES).
//   kind          the producer's own name for it (permission, background_task...).
//   slug          the project, or null for the console itself or a direct message.
//   sessionId     the console session (a string), or null.
//   state         waiting | running | scheduled | done | failed | info.
//   needsAttention  true only for what interrupts: a prompt, a sign-in, the
//                 build-update offer.
//   actionable    the actions its own session or the console offers: open and,
//                 for a few system items, a named one.
//   audience      { ownerId, admins, sessionAccess }: who may see it. Resolved
//                 against the live session owner and the project access at send
//                 time, never read from here alone (lib/activity-feed/audience.js).
//   notifyType    the notification type a notification raised it under, and
//   category      its preference category (lib/notification-prefs.js): what the
//                 page reads to honour the person's choices.
//   meta          what the card of a prompt, a sign-in or an offer is drawn from
//                 (the tool a prompt asks about, the agent to sign in to, the
//                 two builds), bounded by META_MAX_CHARS.

var SOURCES = Object.freeze(["prompt", "task", "schedule", "trigger", "turn", "message", "system"]);
var STATES = Object.freeze(["waiting", "running", "scheduled", "done", "failed", "info"]);
// What has finished: the only states kept across a restart. A live item is
// rebuilt from the thing that holds it.
var RECENT_STATES = Object.freeze(["done", "failed", "info"]);

var TITLE_MAX = 160;
var DETAIL_MAX = 400;
var ACTIONS_MAX = 4;
// A card's data (a prompt's tool input is cut to 2000 characters before it gets
// here; an offer lists a bounded number of commits) stays well inside this.
var META_MAX_CHARS = 20000;

function clip(value, max) {
  if (typeof value !== "string") return "";
  var one = value.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 3) + "..." : one;
}

function isId(value) {
  return typeof value === "string" && value !== "" && value.length <= 300;
}

function normalizeAudience(raw) {
  var a = raw && typeof raw === "object" ? raw : {};
  return {
    ownerId: typeof a.ownerId === "string" && a.ownerId ? a.ownerId : null,
    admins: a.admins === true,
    // Every person who may see the item's session (canAccessSession), not only
    // its owner: what an ended session's notice names is theirs to read.
    sessionAccess: a.sessionAccess === true,
  };
}

// A plain object that serializes within the bound, else null: an item never
// carries data the page cannot be sent whole.
function normalizeMeta(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  var text;
  try { text = JSON.stringify(raw); } catch (e) { return null; }
  if (text === undefined) return null;
  return text.length <= META_MAX_CHARS ? JSON.parse(text) : { _truncated: true };
}

function normalizeActions(raw) {
  if (!Array.isArray(raw)) return ["open"];
  var out = raw.filter(function (a) { return typeof a === "string" && /^[a-z_]{1,24}$/.test(a); });
  return out.slice(0, ACTIONS_MAX);
}

/**
 * The deterministic id of an item.
 * @param {string} source
 * @param {string} kind
 * @param {?string} slug
 * @param {?(string|number)} sessionId
 * @param {?string} [requestId]
 */
function idFor(source, kind, slug, sessionId, requestId) {
  var parts = [source, kind, slug || "", sessionId === null || sessionId === undefined ? "" : String(sessionId)];
  if (requestId) parts.push(String(requestId));
  return parts.join(":");
}

/**
 * Builds an item from a producer's spec, or returns null when the spec names no
 * valid item. `previous` is the item already held under the id: its creation
 * time is kept.
 * @param {object} spec
 * @param {number} now
 * @param {?object} [previous]
 */
function makeItem(spec, now, previous) {
  if (!spec || typeof spec !== "object") return null;
  if (!isId(spec.id)) return null;
  if (SOURCES.indexOf(spec.source) === -1 || STATES.indexOf(spec.state) === -1) return null;
  if (typeof spec.kind !== "string" || !/^[a-z0-9_]{1,40}$/.test(spec.kind)) return null;
  var createdAt = previous ? previous.createdAt : (Number.isFinite(spec.createdAt) ? spec.createdAt : now);
  return {
    id: spec.id,
    source: spec.source,
    kind: spec.kind,
    slug: typeof spec.slug === "string" && spec.slug ? spec.slug : null,
    sessionId: spec.sessionId === null || spec.sessionId === undefined || spec.sessionId === "" ? null : String(spec.sessionId),
    requestId: typeof spec.requestId === "string" && spec.requestId ? spec.requestId : null,
    audience: normalizeAudience(spec.audience),
    // The audience is the session's owner, read again at send time, so a
    // change of owner reaches the item without anyone updating it.
    followsOwner: spec.followsOwner === true,
    state: spec.state,
    needsAttention: spec.needsAttention === true,
    actionable: normalizeActions(spec.actionable),
    title: clip(spec.title, TITLE_MAX),
    detail: clip(spec.detail, DETAIL_MAX),
    dueAt: Number.isFinite(spec.dueAt) ? spec.dueAt : null,
    createdAt: createdAt,
    updatedAt: now,
    expiresAt: Number.isFinite(spec.expiresAt) ? spec.expiresAt : null,
    // Its text names what is live now (the build offer, an available update):
    // it is rebuilt from that state and never kept across a restart.
    ephemeral: spec.ephemeral === true,
    notifyType: typeof spec.notifyType === "string" && /^[a-z_]{1,40}$/.test(spec.notifyType) ? spec.notifyType : null,
    category: typeof spec.category === "string" && /^[a-z_]{1,40}$/.test(spec.category) ? spec.category : null,
    meta: normalizeMeta(spec.meta),
  };
}

// The fields whose change is worth telling a viewer; updatedAt is not one.
var COMPARED = ["source", "kind", "slug", "sessionId", "requestId", "followsOwner", "state", "needsAttention",
  "title", "detail", "dueAt", "expiresAt", "ephemeral", "notifyType", "category"];

function sameContent(a, b) {
  if (!a || !b) return false;
  for (var i = 0; i < COMPARED.length; i++) {
    if (a[COMPARED[i]] !== b[COMPARED[i]]) return false;
  }
  return a.actionable.join(",") === b.actionable.join(",")
    && a.audience.ownerId === b.audience.ownerId && a.audience.admins === b.audience.admins
    && a.audience.sessionAccess === b.audience.sessionAccess
    && JSON.stringify(a.meta) === JSON.stringify(b.meta);
}

function isRecent(item) {
  return RECENT_STATES.indexOf(item.state) !== -1;
}

/** Only a finished item that is not about live state outlives a restart. */
function isPersistable(item) {
  return isRecent(item) && item.ephemeral !== true;
}

/**
 * The item as one viewer receives it. The audience is said as a kind only: the
 * ids of the people behind it are never sent.
 * @param {object} item
 * @param {{acked: boolean, audienceKind: string}} view
 */
function toWire(item, view) {
  return {
    id: item.id,
    source: item.source,
    kind: item.kind,
    slug: item.slug,
    sessionId: item.sessionId,
    requestId: item.requestId,
    audience: view.audienceKind,
    state: item.state,
    needsAttention: item.needsAttention,
    actionable: item.actionable.slice(),
    title: item.title,
    detail: item.detail,
    dueAt: item.dueAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.expiresAt,
    notifyType: item.notifyType,
    category: item.category,
    meta: item.meta,
    acked: view.acked === true,
  };
}

module.exports = {
  SOURCES: SOURCES,
  STATES: STATES,
  RECENT_STATES: RECENT_STATES,
  idFor: idFor,
  makeItem: makeItem,
  sameContent: sameContent,
  isRecent: isRecent,
  isPersistable: isPersistable,
  normalizeAudience: normalizeAudience,
  toWire: toWire,
  clip: clip,
};
