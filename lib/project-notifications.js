// project-notifications.js - Global notification queue, event-based creation
// Single instance shared by all projects. All formatting logic lives here.
// Follows attachXxx(ctx) pattern per MODULE_MAP.md

var fs = require("fs");
var path = require("path");
var config = require("./config");
var yokeRegistry = require("./yoke").registry;
var notificationPrefs = require("./notification-prefs");
var audienceFor = require("./push-audience").audienceFor;
var notifyCore = require("./notify");

var NOTIF_FILE = path.join(config.CONFIG_DIR, "notifications.json");

// Bounds on what the daemon holds and rewrites for the whole of its life. The
// list is newest-first, so the cap drops the oldest. A prompt banner carries
// tool input, which can be a whole file; only a short preview of each value is
// kept. A notification older than the age limit is dropped when the file loads.
var MAX_NOTIFICATIONS = 200;
var MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
var TOOL_INPUT_BUDGET_CHARS = 2000;
var TOOL_INPUT_VALUE_CHARS = 500;

function clip(text) {
  return text.length > TOOL_INPUT_VALUE_CHARS ? text.slice(0, TOOL_INPUT_VALUE_CHARS) + "... (truncated)" : text;
}

// One top-level value, cut. A string is clipped; an oversized nested object or
// array becomes a small marker object, so a field the banner reads as an
// object stays an object. Anything else is kept.
function shrinkValue(v) {
  if (typeof v === "string") return clip(v);
  if (v !== null && typeof v === "object") {
    var text = JSON.stringify(v);
    if (text.length <= TOOL_INPUT_VALUE_CHARS) return v;
    return { _truncated: true, preview: clip(text) };
  }
  return v;
}

// An object input keeps its top-level keys (the banner reads fields from it),
// each large value cut by shrinkValue, and is held to the total budget by
// keeping leading keys until the next would overflow; a cut input carries
// _truncated. Each entry is serialized once. An input within the budget is
// returned as it is; a non-object input over it becomes a clipped string.
function truncateToolInput(input) {
  if (input === null || input === undefined) return input;
  var serialized;
  try { serialized = JSON.stringify(input); } catch (e) { return "(tool input not serializable)"; }
  if (serialized === undefined || serialized.length <= TOOL_INPUT_BUDGET_CHARS) return input;
  if (typeof input !== "object" || Array.isArray(input)) return clip(serialized);
  var out = { _truncated: true };
  var size = JSON.stringify(out).length;
  var keys = Object.keys(input);
  for (var i = 0; i < keys.length; i++) {
    var value = shrinkValue(input[keys[i]]);
    var valueText = JSON.stringify(value);
    if (valueText === undefined) continue;
    // "key":value plus the comma that joins it to the entries before it.
    var entrySize = JSON.stringify(keys[i]).length + 1 + valueText.length + 1;
    if (size + entrySize > TOOL_INPUT_BUDGET_CHARS) break;
    out[keys[i]] = value;
    size += entrySize;
  }
  return out;
}

function generateId() {
  var rand = Math.random().toString(36).substring(2, 8);
  return "n_" + Date.now() + "_" + rand;
}

// ========================================================
// Event -> notification formatters
// ========================================================

var formatters = {
  auth_required: function (data) {
    var vendor = data.vendor || yokeRegistry.ids()[0];
    var vendorName = yokeRegistry.isKnown(vendor) ? yokeRegistry.displayNameFor(vendor) : vendor;
    var title = data.title || (vendorName + " is not logged in");
    return {
      type: "auth_required",
      title: title,
      body: data.body || "Open a terminal, then click the URL and follow the instructions.",
      meta: {
        vendor: vendor,
        loginCommand: data.loginCommand || "",
        linuxUser: data.linuxUser || null,
        canAutoLogin: !!data.canAutoLogin,
        // Stays until acted on; the banner reads this flag, not a type list.
        persistent: true,
      },
    };
  },

  // The installed build is newer than the running one. The page builds the
  // diagnostics entry (the place its restart action lives) from the offer in
  // meta; the offer carries no restart token, which is issued per requester.
  build_update_offer: function (data) {
    return {
      type: "build_update_offer",
      title: data.title || "",
      body: data.body || "",
      meta: {
        message: data.message || "",
        buildUpdate: data.buildUpdate || null,
        actionable: data.actionable || null,
      },
    };
  },

  update_available: function (data) {
    return {
      type: "update_available",
      title: data.title || "Update available",
      body: data.body || "",
      meta: { version: data.version || "", current: data.current || "" },
    };
  },

  loop_complete: function (data) {
    var reason = data.reason || "complete";
    var body = (reason === "pass" || reason === "complete")
      ? "Completed after " + (data.iterations || 0) + " iteration(s)"
      : reason === "max_iterations"
        ? "Reached max iterations (" + (data.maxIterations || "?") + ")"
        : reason === "stopped"
          ? "Stopped by user"
          : "Ended due to error";
    return {
      type: reason === "error" ? "loop_error" : "loop_complete",
      title: (data.name || "Loop") + " " + (reason === "error" ? "failed" : "complete"),
      body: body,
      meta: { reason: reason, iterations: data.iterations },
    };
  },

  response_done: function (data) {
    return {
      type: "response_done",
      title: data.title || "Response ready",
      body: data.preview || "",
    };
  },

  permission_request: function (data) {
    return {
      type: "permission_request",
      title: data.title || "Permission requested",
      body: data.body || "",
      meta: {
        requestId: data.requestId,
        kind: data.kind || "permission",
        toolName: data.toolName,
        toolInput: data.toolInput || null,
        // So the banner offers the answers the card does (see prompt-banner.js).
        suppressAlwaysAllowRule: data.suppressAlwaysAllowRule === true ? true : undefined,
        defaultToNo: data.defaultToNo === true ? true : undefined,
        noSessionGrant: data.noSessionGrant === true ? true : undefined,
        // Who asked: a banner reaches every client whatever project it is
        // viewing.
        label: data.label || null,
      },
    };
  },

  // A question to the person and an MCP server's request for input. Not
  // actionable from the banner: the answer needs the prompt card, so a click goes
  // to the session. Closed by the prompt registry when the prompt settles.
  ask_user: function (data) {
    return {
      type: "ask_user",
      title: data.title || "Claude has a question",
      body: data.body || "",
      meta: { requestId: data.requestId, kind: "ask_user" },
    };
  },

  elicitation: function (data) {
    return {
      type: "elicitation",
      title: data.title || "Input requested",
      body: data.body || "",
      meta: { requestId: data.requestId, kind: "elicitation" },
    };
  },

  // The one live reminder of a session's unanswered prompts (see
  // lib/prompt-reminders.js). Not actionable: it names what waits, and a click
  // goes to the session, where the prompt card answers.
  permission_reminder: function (data) {
    return {
      type: "permission_reminder",
      title: data.title || "Prompts waiting",
      body: data.body || "",
      meta: {
        requestIds: data.requestIds || [],
        count: data.count || 0,
        ageMs: data.ageMs || 0,
        agents: data.agents || [],
        tools: data.tools || [],
      },
    };
  },

  mate_dm: function (data) {
    return {
      type: "mate_dm",
      title: data.senderName || "Message",
      body: data.preview || "Sent you a message",
    };
  },

  mention_response: function (data) {
    return {
      type: "mention_response",
      title: data.title || "Mention response ready",
      body: data.preview || "",
      meta: { avatarMateId: data.avatarMateId || null },
    };
  },

  user_mention: function (data) {
    return {
      type: "user_mention",
      title: "@" + (data.fromName || "Someone"),
      body: data.preview || "Mentioned you",
      meta: {
        fromUserId: data.fromUserId || null,
        fromName: data.fromName || "",
        fromAvatarStyle: data.fromAvatarStyle || null,
        fromAvatarSeed: data.fromAvatarSeed || null,
        fromAvatarColor: data.fromAvatarColor || null,
        fromAvatarCustom: data.fromAvatarCustom || "",
        persistent: true,
      },
    };
  },
};

// A loop that ended in error is its own type, so it is registered and filtered
// as one; the formatter reads the reason either way.
formatters.loop_error = formatters.loop_complete;

// ========================================================
// Module (global singleton)
// ========================================================

function attachNotifications(ctx) {
  var broadcastAll = ctx.broadcastAll;
  var sendToUser = ctx.sendToUser || null; // (userId, msg) -> void; iterates all project clients
  // (buildMsg(viewerId) -> msg) -> void; one message per live connection, so a
  // count can differ by viewer. Absent: the global count goes to everyone.
  var broadcastPerViewer = ctx.broadcastPerViewer || null;
  var pushModule = ctx.pushModule;
  var notifications = loadNotifications();
  var prefsStore = ctx.prefsStore || null;
  var reconcileReminders = null;
  var isMultiUser = ctx.isMultiUser || null;
  var listAdmins = ctx.listAdmins || null;

  var onResolvedByOperator = typeof ctx.onResolvedByOperator === "function" ? ctx.onResolvedByOperator : null;

  // A prompt notification (and the reminder about it) is actionable only while
  // its prompt's resolver lives in this process; none survives a restart, so a
  // persisted one would offer buttons for a prompt nothing can answer. A type
  // registered ephemeral (the build-update offer) is rebuilt from live state.
  function loadNotifications() {
    try {
      var raw = fs.readFileSync(NOTIF_FILE, "utf8");
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        var oldest = Date.now() - MAX_AGE_MS;
        return parsed.filter(function (n) {
          if (!n) return false;
          if (typeof n.createdAt === "number" && n.createdAt < oldest) return false;
          var registered = notifyCore.getType(n.type);
          return !(registered && (registered.ephemeral || registered.liveInState)) && n.type !== "permission_request" && n.type !== "permission_reminder";
        }).slice(0, MAX_NOTIFICATIONS).map(function (n) {
          // Entries written before the budget existed keep their full input.
          if (n.meta && n.meta.toolInput) {
            n.meta = Object.assign({}, n.meta, { toolInput: truncateToolInput(n.meta.toolInput) });
          }
          return n;
        });
      }
    } catch (e) {
      // No file yet is the first-run case.
      if (e && e.code !== "ENOENT") console.error("[notifications] Failed to load:", e.message);
    }
    return [];
  }

  function saveNotifications() {
    var tmp = NOTIF_FILE + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(notifications, null, 2));
      fs.renameSync(tmp, NOTIF_FILE);
    } catch (e) {
      console.error("[notifications] Failed to save:", e.message);
    }
  }

  function getUnreadCount() {
    return notifications.length;
  }

  // The badge counts what this viewer is shown, never a banner withheld from
  // them (a larger count would reveal that it exists).
  function unreadCountFor(viewer) {
    return notifications.filter(function (n) { return visibleTo(n, viewer); }).length;
  }

  // Sends buildMsg(viewer) to the given user ids, or to every connection.
  function deliver(userIds, buildMsg) {
    if (userIds && typeof sendToUser === "function") {
      userIds.forEach(function (id) { sendToUser(id, buildMsg(id)); });
    } else if (broadcastPerViewer) {
      broadcastPerViewer(buildMsg);
    } else {
      broadcastAll(buildMsg(null));
    }
  }

  // --- Core API ---

  // meta, set by the notification core when it delivers a banner (lib/notify/):
  //   key         the collapse identity; a banner under the same key replaces
  //               the earlier one, and a resolve closes the banners under it.
  //   collapse    "request" | "session", the key's rule.
  //   persistent  the registry says the banner is not auto-dismissed.
  //   liveInState the page may check the banner against the live prompts.
  // They travel on the notification (key, collapse, persistent, liveInState).
  function notify(event, data, meta) {
    meta = meta || {};
    data = data || {};
    var formatter = formatters[event];
    if (!formatter) {
      console.warn("[notifications] Unknown event: " + event);
      return null;
    }
    var formatted = formatter(data || {});
    if (!formatted) return null;

    // A prompt banner carries tool input, so it follows the push audience
    // (lib/push-audience.js): the owner, or the admins for an ownerless session
    // in multi-user mode, never every client.
    if (event === "permission_request" && !data.targetUserId && !Array.isArray(data.targetUserIds)) {
      var audience = audienceFor(data.ownerId, isMultiUser, listAdmins);
      data = Object.assign({}, data, {
        targetUserId: audience.kind === "owner" ? audience.userIds[0] : null,
        targetUserIds: audience.kind === "admins" ? audience.userIds : null,
      });
    }

    var notif = {
      id: generateId(),
      type: formatted.type || event,
      category: notificationPrefs.categoryOfNotification(formatted.type || event),
      title: formatted.title || "",
      body: formatted.body || "",
      slug: data.slug || "",
      sessionId: data.sessionId || null,
      mateId: data.mateId || null,
      peerId: data.peerId || null,
      ownerId: data.ownerId || null,
      targetUserId: data.targetUserId || null,
      targetUserIds: Array.isArray(data.targetUserIds) ? data.targetUserIds : null,
      createdAt: Date.now(),
      key: meta.key || null,
      collapse: meta.collapse || null,
      persistent: meta.persistent === true,
      liveInState: meta.liveInState === true,
      meta: formatted.meta || {},
    };
    if (notif.meta && notif.meta.toolInput) {
      notif.meta = Object.assign({}, notif.meta, { toolInput: truncateToolInput(notif.meta.toolInput) });
    }
    notifications.unshift(notif);
    if (notifications.length > MAX_NOTIFICATIONS) notifications.length = MAX_NOTIFICATIONS;
    saveNotifications();
    // Targeted at specific users: only their connections hear it. Otherwise
    // every connection does.
    var recipients = null;
    if (notif.targetUserIds && typeof sendToUser === "function") recipients = notif.targetUserIds;
    else if (notif.targetUserId && typeof sendToUser === "function") recipients = [notif.targetUserId];
    deliver(recipients, function (viewer) {
      return {
        type: "notification_created",
        notification: notif,
        unreadCount: recipients || broadcastPerViewer ? unreadCountFor(viewer) : getUnreadCount(),
      };
    });
    return notif;
  }

  function dismiss(ids, opts) {
    var replaced = !!(opts && opts.replaced);
    var removed = notifications.filter(function (n) { return ids.indexOf(n.id) !== -1; });
    if (removed.length) {
      notifications = notifications.filter(function (n) { return ids.indexOf(n.id) === -1; });
      saveNotifications();
      deliver(null, function (viewer) {
        // Each viewer is told only the ids it could see go, so an admin-only
        // notification's id is not handed to anyone else. Without per-viewer
        // delivery there is one message for everyone.
        var told = removed.filter(function (n) { return !broadcastPerViewer || visibleTo(n, viewer); })
          .map(function (n) { return n.id; });
        return {
          type: "notification_dismissed",
          ids: told,
          replaced: replaced,
          unreadCount: broadcastPerViewer ? unreadCountFor(viewer) : getUnreadCount(),
        };
      });
    }
  }

  // The core's banner surface (lib/notify/): a banner under a key the
  // notification just collapsed to replaces the earlier one on every client,
  // the dismissal and the new banner travelling together.
  function show(event, data, meta) {
    var key = meta && meta.key;
    if (key) {
      var old = idsByKey([key]);
      // Marked as a replacement: the page keeps what it shows for the key
      // (an offer's pop-up) and swaps it for the notification that follows.
      if (old.length) dismiss(old, { replaced: true });
    }
    return notify(event, data, meta);
  }

  function idsByKey(keys) {
    return notifications.filter(function (n) {
      return n.key && keys.indexOf(n.key) !== -1;
    }).map(function (n) { return n.id; });
  }

  // A prompt notification is only actionable while its prompt is pending; the
  // core calls this when a target resolves, so the banner buttons never
  // outlive the prompt.
  function dismissKeys(keys) {
    var ids = idsByKey(keys || []);
    if (ids.length) dismiss(ids);
  }

  // The banners of one prompt, when only its request id is known (a stale
  // answer no session claims). The slug scopes it to the prompt's project and
  // is required: a request id alone names nothing, so no slug dismisses nothing.
  function dismissRequest(slug, requestId) {
    if (!slug || !requestId) return;
    var ids = notifications.filter(function (n) {
      return n.collapse === "request" && n.meta && n.meta.requestId === requestId && n.slug === slug;
    }).map(function (n) { return n.id; });
    if (ids.length) dismiss(ids);
  }

  // The operator closed these banners. A notification of a type that is also
  // shown on the phone (push) is closed there too, and the type's owner is told
  // it was declined, so a close in one window is a close on every device.
  function resolveDismissed(list) {
    if (!pushModule && !onResolvedByOperator) return;
    var core = notifyCore.notifyFor(pushModule, api);
    var seen = Object.create(null);
    list.forEach(function (n) {
      var type = notifyCore.getType(n.type);
      if (!type || type.category !== "system" || type.closeOnResolve || seen[n.type]) return;
      // Only a system type about the console itself (no project, no session)
      // is closed this way; a sign-in notice belongs to its session.
      if (n.sessionId || n.slug) return;
      seen[n.type] = true;
      core.resolve({ slug: null, sessionId: null }, { ownerId: null, isMultiUser: isMultiUser, listAdmins: listAdmins }, { type: n.type });
      if (onResolvedByOperator) onResolvedByOperator(n.type);
    });
  }

  // A type that asks the operator for a decision (the build-update offer) is
  // not cleared with the rest: it ends by its own close or its resolve, so a
  // clear-all never declines it. The message names what stands.
  function survivesClearAll(n) {
    var type = notifyCore.getType(n.type);
    return !!(type && type.survivesClearAll);
  }

  // A client's clear-all clears what the requester is shown (visibleTo); what
  // is aimed at others stays, and is neither removed nor resolved.
  function dismissAll(viewer) {
    if (notifications.length > 0) {
      var closing = notifications.filter(function (n) { return !survivesClearAll(n) && visibleTo(n, viewer); });
      notifications = notifications.filter(function (n) { return closing.indexOf(n) === -1; });
      var standing = notifications;
      saveNotifications();
      deliver(null, function (viewer) {
        // The ids a viewer is told are only those it can see: an admin-only
        // offer's id is not handed to anyone else. Without per-viewer delivery
        // there is one message for everyone, as with the unread count.
        var kept = standing.filter(function (n) { return !broadcastPerViewer || visibleTo(n, viewer); })
          .map(function (n) { return n.id; });
        return {
          type: "notification_dismissed_all",
          kept: kept,
          unreadCount: broadcastPerViewer ? unreadCountFor(viewer) : getUnreadCount(),
        };
      });
      resolveDismissed(closing);
    }
  }

  // --- Prompt reminders (scheduling lives in lib/prompt-reminders.js) ---

  function setReminderReconciler(fn) {
    reconcileReminders = typeof fn === "function" ? fn : null;
  }

  // Recounts or clears live reminders after a prompt settled or a session's
  // reminders were switched. A fault here must not undo the settle that
  // called it.
  function reconcileRemindersNow() {
    if (!reconcileReminders) return;
    try {
      reconcileReminders();
    } catch (e) {
      console.error("[notifications] reminder reconcile failed:", e && e.message ? e.message : e);
    }
  }

  // A notification aimed at users is shown to them alone, whatever its type:
  // the live delivery and the list a connecting client is handed agree.
  function visibleTo(n, viewer) {
    if (Array.isArray(n.targetUserIds)) return n.targetUserIds.indexOf(viewer) !== -1;
    if (n.targetUserId) return n.targetUserId === viewer;
    return true;
  }

  // --- Connection state (called per-client with sendTo) ---

  // livePrompts: the prompts awaiting the operator in this project when the
  // client connected (lib/notify/live-prompts.js); the page checks the
  // notifications on the device against it.
  function sendConnectionState(ws, sendTo, livePrompts) {
    if (!sendTo) return;
    // A notification aimed at admins only, or a prompt banner aimed at its
    // owner, is not handed to anyone else on connect, as it is not live.
    var viewer = userIdOf(ws);
    // The preferences first: the page decides whether a standing offer pops up
    // from the state that follows, by the user's banner choice for its category.
    if (prefsStore) sendTo(ws, prefsMessage(viewer));
    sendTo(ws, {
      type: "notifications_state",
      notifications: notifications.filter(function (n) { return visibleTo(n, viewer); }),
      unreadCount: unreadCountFor(viewer),
      livePrompts: livePrompts || null,
    });
  }

  // --- Per-user preferences (lib/notification-prefs.js) ---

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

  // --- Message handler ---

  function handleNotificationMessage(ws, msg) {
    if (msg.type === "notification_dismiss") {
      var ids = Array.isArray(msg.ids) ? msg.ids : [];
      var viewer = userIdOf(ws);
      var named = notifications.filter(function (n) { return ids.indexOf(n.id) !== -1; });
      var closing = named.filter(function (n) { return visibleTo(n, viewer); });
      // An id the requester is not shown is a no-op, never an answer that
      // confirms it exists.
      if (closing.length !== named.length) {
        console.warn("[notifications] dismiss refused: " + (named.length - closing.length) + " notification(s) outside the requester's audience");
      }
      dismiss(closing.map(function (n) { return n.id; }));
      resolveDismissed(closing);
      return true;
    }
    if (msg.type === "notification_dismiss_all") {
      dismissAll(userIdOf(ws));
      return true;
    }
    if (prefsStore && msg.type === "notification_prefs_set") {
      prefsStore.set(userIdOf(ws), { preset: msg.preset, surfaces: msg.surfaces });
      sendPrefsToUser(userIdOf(ws));
      return true;
    }
    if (prefsStore && msg.type === "notification_prefs_migrate") {
      // First load after the preferences moved to the server: carry what this
      // browser held, once.
      var legacy = msg.legacy && typeof msg.legacy === "object" ? { sound: msg.legacy.sound !== false } : null;
      prefsStore.migrateLegacy(userIdOf(ws), legacy);
      sendPrefsToUser(userIdOf(ws));
      return true;
    }
    return false;
  }

  var api = {
    notify: notify,
    show: show,
    dismissKeys: dismissKeys,
    dismissRequest: dismissRequest,
    setReminderReconciler: setReminderReconciler,
    reconcileReminders: reconcileRemindersNow,
    getUnreadCount: getUnreadCount,
    sendConnectionState: sendConnectionState,
    handleNotificationMessage: handleNotificationMessage,
  };
  return api;
}

module.exports = {
  attachNotifications: attachNotifications,
  MAX_NOTIFICATIONS: MAX_NOTIFICATIONS,
  NOTIF_FILE: NOTIF_FILE,
};
