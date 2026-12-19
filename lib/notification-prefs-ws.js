"use strict";

// notification-prefs-ws.js - the websocket side of the per-user notification
// preferences (lib/notification-prefs.js holds them): the state a connecting
// client is sent and the two messages that change it. What the console is doing
// or waiting on is not here: that is the activity feed (lib/activity-feed/).
//
// One instance is shared by every project, like the preference store itself.

var notificationPrefs = require("./notification-prefs");

/**
 * @param {object} ctx
 * @param {?object} ctx.prefsStore the preference store (createPrefsStore).
 * @param {function(string, object)} [ctx.sendToUser] (userId, msg): every
 *   connection of the user.
 * @param {function(object)} ctx.broadcastAll
 * @returns {{sendConnectionState: function, handleNotificationMessage: function}}
 */
function attachNotificationPrefs(ctx) {
  var prefsStore = ctx.prefsStore || null;
  var sendToUser = ctx.sendToUser || null;
  var broadcastAll = ctx.broadcastAll;

  function userIdOf(ws) {
    return ws && ws._clagenticUser ? ws._clagenticUser.id : null;
  }

  function prefsMessage(userId) {
    var v = prefsStore.view(userId);
    return {
      type: "notification_prefs",
      prefs: v.prefs,
      preset: v.preset,
      known: v.known,
      categories: notificationPrefs.CATEGORIES.map(function (id) {
        return { id: id, label: notificationPrefs.CATEGORY_LABELS[id] };
      }),
      presets: Object.keys(notificationPrefs.PRESETS).map(function (id) {
        return { id: id, label: notificationPrefs.PRESETS[id].label };
      }),
    };
  }

  // Every connection of the user (the phone and the desktop) hears the change.
  function sendPrefsToUser(userId) {
    var msg = prefsMessage(userId);
    if (userId && typeof sendToUser === "function") sendToUser(userId, msg);
    else broadcastAll(msg);
  }

  // The preferences are sent first on connect: the page decides whether a
  // prompt raises a banner from the user's choice for its category.
  function sendConnectionState(ws, sendTo) {
    if (!sendTo || !prefsStore) return;
    sendTo(ws, prefsMessage(userIdOf(ws)));
  }

  /** @returns {boolean} whether the message was one of the preferences'. */
  function handleNotificationMessage(ws, msg) {
    if (!prefsStore) return false;
    if (msg.type === "notification_prefs_set") {
      prefsStore.set(userIdOf(ws), { preset: msg.preset, surfaces: msg.surfaces });
      sendPrefsToUser(userIdOf(ws));
      return true;
    }
    if (msg.type === "notification_prefs_migrate") {
      // First load after the preferences moved to the server: carry what this
      // browser held, once.
      var legacy = msg.legacy && typeof msg.legacy === "object" ? { sound: msg.legacy.sound !== false } : null;
      prefsStore.migrateLegacy(userIdOf(ws), legacy);
      sendPrefsToUser(userIdOf(ws));
      return true;
    }
    return false;
  }

  return { sendConnectionState: sendConnectionState, handleNotificationMessage: handleNotificationMessage };
}

module.exports = { attachNotificationPrefs: attachNotificationPrefs };
