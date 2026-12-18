"use strict";

// What each notification type is as an activity item. The notification core
// (lib/notify/) raises a prompt, a finished turn, a loop end, a direct message,
// a mention, a sign-in need, the build-update offer and an available update;
// the bridge (../notify-bridge.js) mirrors each into the feed through this
// table, so the same call that sends the push and the banner is the one that
// raises the item and no emitter says it twice.
//
// A type with no row here (the prompt reminder, which only restates prompts the
// feed already holds) raises no item.

var itemLib = require("../item");
var { truncateToolInput } = require("../../notify/tool-input");

function same(title) {
  return function () { return title; };
}

// What the page draws a card from, beyond its title and detail: the tool a
// prompt asks about, the agent to sign in to, the two builds of an offer. A
// type with no builder carries none.
var METAS = {
  permission_request: function (b, norm) {
    return {
      requestId: norm.requestId,
      kind: b.kind || "permission",
      toolName: b.toolName,
      toolInput: truncateToolInput(b.toolInput || null),
      // So the card offers the answers the prompt's own card does.
      suppressAlwaysAllowRule: b.suppressAlwaysAllowRule === true ? true : undefined,
      defaultToNo: b.defaultToNo === true ? true : undefined,
      noSessionGrant: b.noSessionGrant === true ? true : undefined,
      // Who asked: the card reaches every client whatever project it is viewing.
      label: b.label || null,
    };
  },
  // A direct message opens the conversation with the other person.
  mate_dm: function (b, norm) { return { peerId: norm.peerId || null }; },
  ask_user: function (b, norm) { return { requestId: norm.requestId, kind: "ask_user" }; },
  elicitation: function (b, norm) { return { requestId: norm.requestId, kind: "elicitation" }; },
  auth_required: function (b) {
    return { vendor: b.vendor || null, loginCommand: b.loginCommand || "", linuxUser: b.linuxUser || null, canAutoLogin: !!b.canAutoLogin };
  },
  // The offer carries no restart token: it is issued per requester, in answer
  // to that person's own click.
  build_update_offer: function (b) {
    return { message: b.message || "", buildUpdate: b.buildUpdate || null };
  },
  update_available: function (b) { return { version: b.version || "", current: b.current || "" }; },
};

var SPECS = Object.freeze({
  permission_request: { source: "prompt", kind: "permission", state: "waiting", needsAttention: true, follows: true },
  ask_user: { source: "prompt", kind: "question", state: "waiting", needsAttention: true, follows: true },
  elicitation: { source: "prompt", kind: "input", state: "waiting", needsAttention: true, follows: true },
  response_done: { source: "turn", kind: "response", state: "done", follows: true },
  // A loop is a task while it runs and a finished one in Recent; its end is
  // what the notification core reports.
  loop_complete: { source: "task", kind: "loop", state: "done", follows: true, title: same("Loop complete") },
  loop_error: { source: "task", kind: "loop", state: "failed", follows: true, title: same("Loop failed") },
  // A direct message and a mention are addressed to one person: the recipient
  // the emitter names, whatever the session's owner is.
  mate_dm: { source: "message", kind: "dm", state: "info", follows: false },
  user_mention: { source: "message", kind: "mention", state: "info", follows: false },
  auth_required: { source: "system", kind: "auth_required", state: "waiting", needsAttention: true, follows: true, actionable: ["sign_in", "open"] },
  build_update_offer: { source: "system", kind: "build_update_offer", state: "waiting", needsAttention: true, actionable: ["restart", "decline"], ephemeral: true },
  update_available: { source: "system", kind: "update_available", state: "waiting", ephemeral: true },
});

function specOf(typeName) {
  return Object.prototype.hasOwnProperty.call(SPECS, typeName) ? SPECS[typeName] : null;
}

/**
 * The id of the item a notification raises, the same from the emitter's side
 * (notify) and the resolver's (resolve): the type's kind, the target and, for a
 * prompt, its request.
 * @param {string} typeName
 * @param {"request"|"session"} collapse the type's collapse rule.
 * @param {object} norm a normalised target (lib/notify/target.js).
 * @returns {?string}
 */
function itemIdFor(typeName, collapse, norm) {
  var spec = specOf(typeName);
  if (!spec) return null;
  var place = norm.sessionId || (norm.peerId ? "dm-" + norm.peerId : "");
  return itemLib.idFor(spec.source, spec.kind, norm.slug, place, collapse === "request" ? norm.requestId : null);
}

function textOf(spec, banner, push) {
  var title = typeof spec.title === "function" ? spec.title(banner, push) : (banner.title || banner.senderName || push.title);
  return { title: title || "", detail: banner.body || banner.preview || push.body || "" };
}

/**
 * The item spec a notification raises, or null for a type with no row.
 * @param {string} typeName
 * @param {object} type the registered type.
 * @param {object} norm a normalised target.
 * @param {{push: ?object, banner: ?object}} content what each surface shows.
 * @param {{ownerId: ?string}} audience who the notification belongs to.
 */
function itemFor(typeName, type, norm, content, audience) {
  var spec = specOf(typeName);
  if (!spec) return null;
  var banner = content.banner || {};
  var text = textOf(spec, banner, content.push || {});
  return {
    id: itemIdFor(typeName, type.collapse, norm),
    source: spec.source,
    kind: spec.kind,
    slug: norm.slug,
    sessionId: norm.sessionId,
    requestId: norm.requestId,
    // A type the core fixes to the admins ignores the owner the emitter names.
    audience: { ownerId: type.audience === "admins" ? null : (audience && audience.ownerId) || null, admins: type.audience === "admins" },
    followsOwner: spec.follows === true && !!norm.slug && !!norm.sessionId,
    state: spec.state,
    needsAttention: spec.needsAttention === true,
    actionable: spec.actionable || ["open"],
    title: text.title,
    detail: text.detail,
    ephemeral: spec.ephemeral === true,
    notifyType: typeName,
    category: type.category || null,
    meta: METAS[typeName] ? METAS[typeName](banner, norm) : null,
  };
}

module.exports = { itemFor: itemFor, itemIdFor: itemIdFor, specOf: specOf, SPECS: SPECS };
