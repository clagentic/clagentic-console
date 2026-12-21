"use strict";

// The wire of the feed: what a connection is sent when it connects and what it
// may ask.
//
//   s2c activity_snapshot { at, items }          the viewer's whole feed, sent on
//                                                connect after the preferences
//   s2c activity_changed  { upserts, removed }   coalesced, per viewer
//   c2s activity_ack      { ids }                at most 50 ids
//   c2s activity_ack_all  { section: "recent" }  everything finished in Recent
//
// An ack of an id the user may not see changes nothing and gets no answer: no
// reply confirms that an item exists. Prompts and the build-update offer are
// never part of ack_all: they end when they are answered, never by being read.

var itemLib = require("./item");

var MAX_ACK_IDS = 50;
var TYPES = Object.freeze(["activity_ack", "activity_ack_all"]);

function ackAllable(item) {
  return itemLib.isRecent(item) && item.source !== "prompt" && item.kind !== "build_update_offer" && !item.needsAttention;
}

/**
 * @param {object} deps
 * @param {object} deps.store
 * @param {object} deps.acks
 * @param {object} deps.audience
 * @param {object} deps.fanout
 * @param {function(object): {userId: ?string, proof: object}} deps.viewerOf
 */
function createWsHandler(deps) {
  function ackFor(viewer, items) {
    var fresh = items.filter(function (item) { return !deps.acks.isAcked(viewer.userId, item); });
    if (!fresh.length) return;
    deps.acks.ack(viewer.userId, fresh);
    deps.fanout.ackChanged(viewer.userId, fresh);
  }

  function handleAck(viewer, msg) {
    var ids = Array.isArray(msg.ids) ? msg.ids.slice(0, MAX_ACK_IDS) : [];
    var seen = new Set();
    var visible = [];
    ids.forEach(function (id) {
      if (typeof id !== "string" || seen.has(id)) return;
      seen.add(id);
      var item = deps.store.get(id);
      if (item && deps.audience.canSee(item, viewer)) visible.push(item);
    });
    ackFor(viewer, visible);
  }

  function handleAckAll(viewer, msg) {
    if (msg.section !== "recent") return;
    ackFor(viewer, deps.store.list(function (item) {
      return ackAllable(item) && deps.audience.canSee(item, viewer);
    }));
  }

  /** @returns {boolean} whether the message was the feed's. */
  function handleMessage(ws, msg) {
    if (!msg || TYPES.indexOf(msg.type) === -1) return false;
    var viewer = deps.viewerOf(ws);
    if (msg.type === "activity_ack") handleAck(viewer, msg);
    else handleAckAll(viewer, msg);
    return true;
  }

  /** Sends the connecting client its snapshot. */
  function connect(ws, sendTo) {
    var viewer = deps.viewerOf(ws);
    var msg = deps.fanout.snapshot(ws, viewer);
    sendTo(ws, msg);
    deps.fanout.snapshotSent(ws, viewer, msg);
  }

  return { handleMessage: handleMessage, connect: connect };
}

module.exports = { createWsHandler: createWsHandler, MAX_ACK_IDS: MAX_ACK_IDS, TYPES: TYPES };
