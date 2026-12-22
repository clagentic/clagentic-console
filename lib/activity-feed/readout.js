"use strict";

// What the fanout delivered, per item, for an agent to read from the running
// console (clagentic-console --activity-diagnostics). It records only; it never
// decides who is sent what. A record holds ids, counts and the same user keys the
// acks use, never a title, detail or any other content of an item.
//
//   per item id:  per user key {deliveries, withdrawals}
//                 checkedNotSent: connections the item was checked against and
//                 not sent (the viewer may not see it and did not hold it)
//
// One number bounds it: the store's item cap (MAX_RECENT). At most that many
// records are kept (the oldest goes first) and snapshot() returns at most that
// many entries, the items the store holds first, then dropped items' records.

var { MAX_RECENT } = require("./store");

function createReadout(deps) {
  var store = deps.store;
  var audience = deps.audience;
  var records = new Map();

  function recordOf(id) {
    var rec = records.get(id);
    if (!rec) {
      rec = { users: Object.create(null), checkedNotSent: 0 };
      records.set(id, rec);
      if (records.size > MAX_RECENT) records.delete(records.keys().next().value);
    }
    return rec;
  }

  function userOf(id, key) {
    var rec = recordOf(id);
    if (!rec.users[key]) rec.users[key] = { deliveries: 0, withdrawals: 0 };
    return rec.users[key];
  }

  /** A message carrying the item went out to one connection of this user. */
  function delivered(id, key) {
    userOf(id, key).deliveries++;
  }

  /** A message told one connection of this user the item is gone. */
  function withdrawn(id, key) {
    userOf(id, key).withdrawals++;
  }

  /** One connection was checked for the item and not sent it. */
  function notSent(id) {
    recordOf(id).checkedNotSent++;
  }

  function entryOf(id, item, rec) {
    var users = {};
    Object.keys(rec.users).forEach(function (key) {
      users[key] = { deliveries: rec.users[key].deliveries, withdrawals: rec.users[key].withdrawals };
    });
    return {
      id: id,
      // An item the store no longer holds keeps its record, so a withdrawal is
      // still readable; its own fields went with it.
      held: !!item,
      source: item ? item.source : null,
      kind: item ? item.kind : null,
      state: item ? item.state : null,
      audience: item ? audience.audienceOf(item).kind : null,
      users: users,
      checkedNotSent: rec.checkedNotSent,
    };
  }

  /** @returns {object[]} an entry per held item, then per dropped item's record, at most MAX_RECENT. */
  function snapshot() {
    var seen = new Set();
    var out = store.list().map(function (item) {
      seen.add(item.id);
      return entryOf(item.id, item, records.get(item.id) || { users: Object.create(null), checkedNotSent: 0 });
    });
    records.forEach(function (rec, id) {
      if (!seen.has(id)) out.push(entryOf(id, null, rec));
    });
    return out.slice(0, MAX_RECENT);
  }

  return { delivered: delivered, withdrawn: withdrawn, notSent: notSent, snapshot: snapshot };
}

module.exports = { createReadout: createReadout };
