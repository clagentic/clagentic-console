"use strict";

// Which items each person has acknowledged, kept on the server so the phone and
// the desktop of one user agree and a restart forgets nothing.
//
// Store: <console config dir>/activity-acks.json, written atomically with mode
// 0600:
//   { "version": 1, "users": { "<userId or _default>": { "<itemId>": <ackedAt ms> } } }
// "_default" is the one user of a daemon that has no accounts. An ack older
// than 30 days is dropped when the file loads and when it is written.
//
// An ack is the person's own: it never changes what anyone else is shown. An
// item that changes after the ack (a task that ends, a schedule that fires)
// is unacknowledged again, because the ack names the item as it was.

var fs = require("fs");
var path = require("path");
var config = require("../config");
var fileStore = require("../store");

var FILE_NAME = "activity-acks.json";
var DEFAULT_USER = "_default";
var MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function userKey(userId) {
  return typeof userId === "string" && userId ? userId : DEFAULT_USER;
}

function logFailure(what, err) {
  process.stderr.write("[activity-acks] " + what + ": " + (err && err.message ? err.message : err) + "\n");
}

/**
 * @param {object} [o]
 * @param {string} [o.file] absolute path of the store file (tests).
 * @param {function(): number} [o.now]
 * @param {function(object): Promise} [o.persist] writes the whole document.
 */
function createAcks(o) {
  o = o || {};
  var now = o.now || Date.now;
  var file = o.file || path.join(config.CONFIG_DIR, FILE_NAME);
  var persist = o.persist || function (doc) { return fileStore.writeJsonAt(file, doc); };
  var users = Object.create(null);
  var lastWrite = Promise.resolve();

  function prune() {
    var oldest = now() - MAX_AGE_MS;
    Object.keys(users).forEach(function (key) {
      Object.keys(users[key]).forEach(function (id) {
        if (!(users[key][id] >= oldest)) delete users[key][id];
      });
      if (!Object.keys(users[key]).length) delete users[key];
    });
  }

  try {
    var saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (saved && saved.users && typeof saved.users === "object") {
      Object.keys(saved.users).forEach(function (key) {
        var row = saved.users[key];
        if (!row || typeof row !== "object") return;
        users[key] = Object.create(null);
        Object.keys(row).forEach(function (id) {
          if (Number.isFinite(row[id])) users[key][id] = row[id];
        });
      });
      prune();
    }
  } catch (e) {
    if (e.code !== "ENOENT") logFailure("ignoring unreadable " + file, e);
  }

  function save() {
    prune();
    var doc = { version: 1, users: Object.create(null) };
    Object.keys(users).forEach(function (key) { doc.users[key] = Object.assign(Object.create(null), users[key]); });
    lastWrite = Promise.resolve(persist(doc)).catch(function (err) { logFailure("save failed", err); });
    return lastWrite;
  }

  /**
   * Records the user's ack of each item, as it stands now. An ack never goes
   * backwards: the later time wins.
   * @param {?string} userId
   * @param {{id: string, updatedAt: number}[]} items the items acknowledged.
   */
  function ack(userId, items) {
    if (!items.length) return;
    var key = userKey(userId);
    if (!users[key]) users[key] = Object.create(null);
    var t = now();
    items.forEach(function (item) {
      var at = Math.max(t, item.updatedAt);
      if (!(users[key][item.id] >= at)) users[key][item.id] = at;
    });
    save();
  }

  /** Whether the user has acknowledged the item as it stands. */
  function isAcked(userId, item) {
    var row = users[userKey(userId)];
    return !!row && row[item.id] >= item.updatedAt;
  }

  function flush() {
    return lastWrite;
  }

  return { ack: ack, isAcked: isAcked, flush: flush, file: file };
}

module.exports = { createAcks: createAcks, userKey: userKey, FILE_NAME: FILE_NAME, DEFAULT_USER: DEFAULT_USER, MAX_AGE_MS: MAX_AGE_MS };
