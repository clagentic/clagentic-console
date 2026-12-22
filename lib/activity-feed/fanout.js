"use strict";

// Delivery to the connected viewers. Every message is built for one connection
// from what that connection's user may see right now, never from one shared
// body, and the id of an item a viewer may not see is never in a message to
// them.
//
// Changes are coalesced: any number of puts and drops in one tick reach a
// viewer as one activity_changed. Each connection also keeps the ids it was
// told (a snapshot and the changes after it), so an item that leaves its
// audience (the session changed owner, access was revoked) is withdrawn from
// the viewers who held it, by id only, and a viewer who never held it hears
// nothing.
//
// deps:
//   store, acks, audience   the feed's own parts
//   forEachConnection(fn)   fn(ws, { userId, proof }) for each open connection
//   now()                   the clock (default Date.now)

var itemLib = require("./item");
var { userKey } = require("./acks");
var { createReadout } = require("./readout");

function createFanout(deps) {
  var store = deps.store;
  var acks = deps.acks;
  var audience = deps.audience;
  var now = deps.now || Date.now;
  var known = new WeakMap();
  var dirty = new Set();
  var removed = new Set();
  var timer = null;
  var readout = createReadout({ store: store, audience: audience });

  function send(ws, msg) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (e) {
      process.stderr.write("[activity-feed] send failed: " + (e && e.message ? e.message : e) + "\n");
      return false;
    }
  }

  function knownOf(ws) {
    var ids = known.get(ws);
    if (!ids) {
      ids = new Set();
      known.set(ws, ids);
    }
    return ids;
  }

  function wireFor(item, viewer) {
    return itemLib.toWire(item, {
      acked: acks.isAcked(viewer.userId, item),
      audienceKind: audience.audienceOf(item).kind,
    });
  }

  function newestFirst(a, b) {
    return b.updatedAt - a.updatedAt;
  }

  /** The viewer's whole feed, replacing what the connection held. */
  function snapshot(ws, viewer) {
    var expired = store.expire();
    expired.forEach(function (id) { removed.add(id); });
    // The viewers who already hold an expired item are told on the next tick.
    if (expired.length) schedule();
    var ids = new Set();
    var items = [];
    store.list().forEach(function (item) {
      if (audience.canSee(item, viewer)) items.push(item);
      else readout.notSent(item.id);
    });
    items.sort(newestFirst);
    items.forEach(function (item) { ids.add(item.id); });
    known.set(ws, ids);
    // `at` is the server's time of the snapshot: the page judges a push sent
    // before it against what the snapshot holds, and one sent after it not at all.
    return { type: "activity_snapshot", at: now(), items: items.map(function (item) { return wireFor(item, viewer); }) };
  }

  /** The snapshot built by snapshot() has gone out to the viewer's connection. */
  function snapshotSent(ws, viewer, msg) {
    // The caller's sendTo drops silently on a socket that is not open; count the
    // same way send() does, so a snapshot that went nowhere is not a delivery.
    if (!ws || ws.readyState !== 1) return;
    var key = userKey(viewer.userId);
    msg.items.forEach(function (w) { readout.delivered(w.id, key); });
  }

  function flush() {
    if (timer) clearImmediate(timer);
    timer = null;
    store.expire().forEach(function (id) { removed.add(id); dirty.delete(id); });
    var changed = Array.from(dirty).map(function (id) { return store.get(id); }).filter(Boolean);
    var gone = Array.from(removed);
    dirty.clear();
    removed.clear();
    if (!changed.length && !gone.length) return 0;
    var sent = 0;
    deps.forEachConnection(function (ws, viewer) {
      var held = knownOf(ws);
      var upserts = [];
      var withdrawn = [];
      changed.forEach(function (item) {
        if (audience.canSee(item, viewer)) upserts.push(wireFor(item, viewer));
        else if (held.has(item.id)) withdrawn.push(item.id);
        else readout.notSent(item.id);
      });
      gone.forEach(function (id) {
        if (held.has(id) && withdrawn.indexOf(id) === -1) withdrawn.push(id);
      });
      if (!upserts.length && !withdrawn.length) return;
      // What the connection holds changes only once the message has gone out.
      if (!send(ws, { type: "activity_changed", upserts: upserts, removed: withdrawn })) return;
      sent++;
      var key = userKey(viewer.userId);
      upserts.forEach(function (w) { held.add(w.id); readout.delivered(w.id, key); });
      withdrawn.forEach(function (id) { held.delete(id); readout.withdrawn(id, key); });
    });
    return sent;
  }

  function schedule() {
    if (!timer) timer = setImmediate(flush);
  }

  /** The item was put or changed. */
  function markChanged(id) {
    dirty.add(id);
    removed.delete(id);
    schedule();
  }

  /** The item left the registry. */
  function markRemoved(id) {
    removed.add(id);
    dirty.delete(id);
    schedule();
  }

  /**
   * The user acknowledged these items: every connection of that user is told
   * they are acked, and no one else is told anything.
   */
  function ackChanged(userId, items) {
    var key = userKey(userId);
    deps.forEachConnection(function (ws, viewer) {
      if (userKey(viewer.userId) !== key) return;
      var held = knownOf(ws);
      var upserts = items.filter(function (item) { return audience.canSee(item, viewer); }).map(function (item) {
        return wireFor(item, viewer);
      });
      if (upserts.length && send(ws, { type: "activity_changed", upserts: upserts, removed: [] })) {
        upserts.forEach(function (w) { held.add(w.id); readout.delivered(w.id, key); });
      }
    });
  }

  function stop() {
    if (timer) clearImmediate(timer);
    timer = null;
    dirty.clear();
    removed.clear();
  }

  return {
    snapshot: snapshot,
    snapshotSent: snapshotSent,
    deliveryReadout: readout.snapshot,
    flush: flush,
    markChanged: markChanged,
    markRemoved: markRemoved,
    ackChanged: ackChanged,
    send: send,
    stop: stop,
  };
}

module.exports = { createFanout: createFanout };
