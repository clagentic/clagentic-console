"use strict";

// The registry of activity items, in memory. One Map keyed by item id.
//
// Only what has finished (done, failed, info) and is not about live state is
// written to disk: <console config dir>/activity-feed.json, capped at 200 items
// and 30 days. A live item (waiting, running, scheduled) is rebuilt from the
// thing that holds it: a prompt from its session, a schedule from its list.

var fs = require("fs");
var path = require("path");
var config = require("../config");
var fileStore = require("../store");
var itemLib = require("./item");

var FILE_NAME = "activity-feed.json";
var MAX_RECENT = 200;
var MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function logFailure(what, err) {
  process.stderr.write("[activity-feed] " + what + ": " + (err && err.message ? err.message : err) + "\n");
}

/**
 * @param {object} [o]
 * @param {string} [o.file] absolute path of the store file (tests).
 * @param {function(): number} [o.now]
 * @param {function(object): Promise} [o.persist] writes the whole document.
 */
function createStore(o) {
  o = o || {};
  var now = o.now || Date.now;
  var file = o.file || path.join(config.CONFIG_DIR, FILE_NAME);
  var persist = o.persist || function (doc) { return fileStore.writeJsonAt(file, doc); };
  var items = new Map();
  var writeTimer = null;
  var lastWrite = Promise.resolve();

  function load() {
    var saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") logFailure("ignoring unreadable " + file, e);
      return;
    }
    var rows = saved && Array.isArray(saved.items) ? saved.items : [];
    var oldest = now() - MAX_AGE_MS;
    rows.forEach(function (row) {
      if (!row || typeof row.updatedAt !== "number" || row.updatedAt < oldest) return;
      var item = itemLib.makeItem(row, row.updatedAt, row);
      if (!item || !itemLib.isPersistable(item)) return;
      items.set(item.id, item);
    });
    trim();
  }

  // Newest first, the oldest past the cap dropped.
  function recentItems() {
    return Array.from(items.values()).filter(itemLib.isPersistable)
      .sort(function (a, b) { return b.updatedAt - a.updatedAt; });
  }

  function trim() {
    var oldest = now() - MAX_AGE_MS;
    var kept = recentItems();
    var dropped = [];
    kept.forEach(function (item, i) {
      if (i >= MAX_RECENT || item.updatedAt < oldest) dropped.push(item.id);
    });
    dropped.forEach(function (id) { items.delete(id); });
    return dropped;
  }

  function writeNow() {
    writeTimer = null;
    var doc = { version: 1, items: recentItems() };
    lastWrite = Promise.resolve(persist(doc)).catch(function (err) { logFailure("save failed", err); });
  }

  // Many changes in one tick are one write.
  function schedulePersist() {
    if (writeTimer) return;
    writeTimer = setImmediate(writeNow);
  }

  /**
   * Holds the item under its id. Returns { item, changed, trimmed }: changed is
   * false when the item equals what was held (nothing to tell anyone), trimmed
   * names the older items the cap dropped.
   */
  function put(spec) {
    var previous = items.get(spec.id) || null;
    var item = itemLib.makeItem(spec, now(), previous);
    if (!item) return null;
    if (previous && itemLib.sameContent(previous, item)) return { item: previous, changed: false, trimmed: [] };
    items.set(item.id, item);
    var trimmed = trim();
    if (itemLib.isPersistable(item) || (previous && itemLib.isPersistable(previous))) schedulePersist();
    return { item: item, changed: true, trimmed: trimmed };
  }

  function remove(id) {
    var item = items.get(id);
    if (!item) return null;
    items.delete(id);
    if (itemLib.isPersistable(item)) schedulePersist();
    return item;
  }

  function get(id) {
    return items.get(id) || null;
  }

  function list(filter) {
    var all = Array.from(items.values());
    return typeof filter === "function" ? all.filter(filter) : all;
  }

  // An item past its own expiry is gone; the ids are returned so a caller can
  // tell the viewers who held it.
  function expire() {
    var t = now();
    var gone = [];
    items.forEach(function (item, id) {
      if (item.expiresAt !== null && item.expiresAt <= t) gone.push(id);
    });
    gone.forEach(function (id) { remove(id); });
    return gone;
  }

  // Writes what is pending and resolves when the file is written.
  function flush() {
    if (writeTimer) {
      clearImmediate(writeTimer);
      writeNow();
    }
    return lastWrite;
  }

  load();
  return { put: put, remove: remove, get: get, list: list, expire: expire, flush: flush, file: file };
}

module.exports = { createStore: createStore, FILE_NAME: FILE_NAME, MAX_RECENT: MAX_RECENT, MAX_AGE_MS: MAX_AGE_MS };
