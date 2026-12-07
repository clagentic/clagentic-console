var { canSetSessionVisibility } = require("./project-access");

/**
 * Attach the per-session flag handlers: visibility, bookmark and bookmark
 * order, keep-alive and prompt reminders.
 *
 * ctx fields:
 *   sm, sendTo, usersModule, broadcastPresence, getNotificationsModule
 */
function attachSessionFlags(ctx) {
  var sm = ctx.sm;
  var sendTo = ctx.sendTo;
  var usersModule = ctx.usersModule;
  var broadcastPresence = ctx.broadcastPresence;
  var getNotificationsModule = ctx.getNotificationsModule;

  function handleSessionFlagMessage(ws, msg) {
    if (msg.type === "set_session_visibility") {
      if (typeof msg.sessionId === "number" && (msg.visibility === "shared" || msg.visibility === "private")) {
        var visTarget = sm.sessions.get(msg.sessionId);
        if (!visTarget) return true;
        if (ws._clagenticUser) {
          // A session the caller cannot read is not acknowledged to exist.
          if (!usersModule.canAccessSession(ws._clagenticUser.id, visTarget, { visibility: "public" })) return true;
          if (!canSetSessionVisibility(ws._clagenticUser, visTarget)) {
            sendTo(ws, { type: "error", text: "Only the owner of a session can change its visibility." });
            return true;
          }
        }
        sm.setSessionVisibility(msg.sessionId, msg.visibility);
        // Viewers who lost access were unbound; presence follows.
        broadcastPresence();
      }
      return true;
    }

    if (msg.type === "set_session_bookmark") {
      if (typeof msg.sessionId === "number") {
        var bookmarkTarget = sm.sessions.get(msg.sessionId);
        if (!bookmarkTarget) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, bookmarkTarget, { visibility: "public" })) return true;
        }
        sm.setSessionBookmarked(msg.sessionId, !!msg.bookmarked);
      }
      return true;
    }

    if (msg.type === "set_session_keep_alive") {
      if (typeof msg.sessionId === "number") {
        var keepAliveTarget = sm.sessions.get(msg.sessionId);
        if (!keepAliveTarget) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, keepAliveTarget, { visibility: "public" })) return true;
        }
        sm.setSessionKeepAlive(msg.sessionId, msg.keepAlive === true);
      }
      return true;
    }

    if (msg.type === "set_session_prompt_reminders") {
      if (typeof msg.sessionId === "number") {
        var reminderTarget = sm.sessions.get(msg.sessionId);
        if (!reminderTarget) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, reminderTarget, { visibility: "public" })) return true;
        }
        sm.setSessionPromptReminders(msg.sessionId, msg.enabled !== false);
        // A live reminder of a session just switched off goes now, not at the next tick.
        var reminderNm = getNotificationsModule();
        if (reminderNm && typeof reminderNm.reconcileReminders === "function") reminderNm.reconcileReminders();
      }
      return true;
    }

    if (msg.type === "reorder_session_bookmarks") {
      if (typeof msg.sourceId === "number" && typeof msg.targetId === "number" && msg.sourceId !== msg.targetId) {
        var source = sm.sessions.get(msg.sourceId);
        var target = sm.sessions.get(msg.targetId);
        if (!source || !target) return true;
        if (ws._clagenticUser) {
          if (!usersModule.canAccessSession(ws._clagenticUser.id, source, { visibility: "public" })) return true;
          if (!usersModule.canAccessSession(ws._clagenticUser.id, target, { visibility: "public" })) return true;
        }
        sm.reorderBookmarkedSessions(msg.sourceId, msg.targetId, msg.insertBefore !== false);
      }
      return true;
    }

    return false;
  }

  return { handleSessionFlagMessage: handleSessionFlagMessage };
}

module.exports = { attachSessionFlags: attachSessionFlags };
