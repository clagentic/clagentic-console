// Whose page a connection is, as the server knows it. Connections without a user
// are all the one person of a console that one person uses.
function personOf(ws) { return ws._clagenticUser ? ws._clagenticUser.id : null; }

/**
 * Attach the multi-user presence relays, between clients viewing the same
 * session: the composer text goes to the sender's own other pages, the cursor
 * position and text selection to every other client.
 *
 * ctx fields:
 *   sendToSessionOthers
 */
function attachPresenceRelay(ctx) {
  var sendToSessionOthers = ctx.sendToSessionOthers;

  function handlePresenceMessage(ws, msg) {
    if (msg.type === "input_sync") {
      // A draft follows the pages of the person who types it, nobody else's.
      sendToSessionOthers(ws, ws._clagenticActiveSession, msg, function (page) { return personOf(page) === personOf(ws); });
      return true;
    }

    if (msg.type === "cursor_move" || msg.type === "cursor_leave" || msg.type === "text_select") {
      if (!ws._clagenticUser) return true;
      var u = ws._clagenticUser;
      // With sharing off only what clears is passed on, whatever the page sends.
      var clears = msg.type === "cursor_leave" || (msg.type === "text_select" && !(msg.ranges && msg.ranges.length));
      if (u.cursorSharing === false && !clears) return true;
      var p = u.profile || {};
      var cursorMsg = {
        type: msg.type,
        userId: u.id,
        displayName: p.name || u.displayName || u.username,
        avatarStyle: p.avatarStyle || "thumbs",
        avatarSeed: p.avatarSeed || u.username,
        avatarCustom: p.avatarCustom || "",
      };
      if (msg.type === "cursor_move") {
        cursorMsg.turn = msg.turn;
        if (msg.rx != null) cursorMsg.rx = msg.rx;
        if (msg.ry != null) cursorMsg.ry = msg.ry;
      }
      if (msg.type === "text_select") {
        cursorMsg.ranges = clears ? [] : msg.ranges;
      }
      sendToSessionOthers(ws, ws._clagenticActiveSession, cursorMsg);
      return true;
    }

    return false;
  }

  return { handlePresenceMessage: handlePresenceMessage };
}

module.exports = { attachPresenceRelay: attachPresenceRelay };
