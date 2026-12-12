"use strict";

// thread-cut.js - where a rewind or a fork cuts a vendor thread. An agent that
// numbers its own turns (Codex) names each message's turn on the rewind index
// (session.messageUUIDs[].turnId); a cut is named by one of those ids, never by
// counting turns, so a turn appended by another writer cannot shift it.

var UNNAMED_REASON = "This message was recorded before its turn was named, so the conversation cannot be cut there";

// A message's own turn may hold several index entries (the user message and the
// reply). The entries before the target that belong to another turn are what a
// rewind keeps.

/**
 * The turn a rewind to `targetIdx` keeps through: the last turn before the
 * target's own. { ok: true, turnId: null } when nothing precedes it (the target
 * is the first message: the next query starts a new thread). A target that is an
 * assistant entry cuts before its own turn as well. { ok: false,
 * reason } when the target, or an entry before it, carries no turn id (a message
 * from before turn ids were kept): the cut cannot be named, so nothing is cut.
 * @param {Array<{turnId?: string}>} entries session.messageUUIDs, oldest first
 * @param {number} targetIdx index of the rewind target in `entries`
 * @returns {{ok: true, turnId: ?string}|{ok: false, reason: string}}
 */
function lastTurnBefore(entries, targetIdx) {
  var target = entries[targetIdx];
  if (!target) return { ok: false, reason: UNNAMED_REASON };
  // The first message keeps nothing, so it needs no id to be named.
  if (targetIdx === 0) return { ok: true, turnId: null };
  if (!target.turnId) return { ok: false, reason: UNNAMED_REASON };
  for (var i = targetIdx - 1; i >= 0; i--) {
    var turnId = entries[i].turnId;
    if (!turnId) return { ok: false, reason: UNNAMED_REASON };
    if (turnId !== target.turnId) return { ok: true, turnId: turnId };
  }
  return { ok: true, turnId: null };
}

/**
 * The turn a fork at `targetIdx` keeps through: the target's own, inclusive.
 * @param {Array<{turnId?: string}>} entries
 * @param {number} targetIdx
 * @returns {{ok: true, turnId: string}|{ok: false, reason: string}}
 */
function turnOf(entries, targetIdx) {
  var target = entries[targetIdx];
  if (!target || !target.turnId) return { ok: false, reason: UNNAMED_REASON };
  return { ok: true, turnId: target.turnId };
}

/**
 * Where a message's own record begins in `history`: a message_uuid record sits
 * after the user_message record that opened its turn, so a cut made before the
 * message walks back to that user_message. Unchanged when none precedes it.
 * @param {Array<{type: string}>} history
 * @param {number} historyIndex the message_uuid record's index in `history`
 * @returns {number}
 */
function startOfMessage(history, historyIndex) {
  for (var k = historyIndex - 1; k >= 0; k--) {
    if (history[k].type === "user_message") return k;
  }
  return historyIndex;
}

/**
 * How much of `history` a fork through the target's turn copies: everything
 * before the next turn's first message, or all of it when the target's turn is
 * the last. This is the history the forked thread holds. The rule is
 * lastTurnBefore's: an entry without a turn id says nothing about where a turn
 * ends, so it refuses the cut instead of being taken for another turn.
 * @param {Array<{turnId?: string, historyIndex: number}>} entries
 * @param {Array<{type: string}>} history
 * @param {number} targetIdx
 * @returns {{ok: true, end: number}|{ok: false, reason: string}} end: the length of the prefix to copy
 */
function endOfTurn(entries, history, targetIdx) {
  var turnId = entries[targetIdx] && entries[targetIdx].turnId;
  if (!turnId) return { ok: false, reason: UNNAMED_REASON };
  for (var i = targetIdx + 1; i < entries.length; i++) {
    if (!entries[i].turnId) return { ok: false, reason: UNNAMED_REASON };
    if (entries[i].turnId !== turnId) return { ok: true, end: startOfMessage(history, entries[i].historyIndex) };
  }
  return { ok: true, end: history.length };
}

/**
 * Re-maps the turn ids stored on kept messages onto the ids of the thread a fork
 * created. Positional, which is sound here and only here: right after the fork
 * the new thread belongs to this session alone, holds exactly the turns up to the
 * cut, and they are in the order the kept messages first name them. The source
 * thread is never counted. When the counts differ (the kept messages do not name
 * every turn of the fork) nothing is re-mapped: a stored id the fork does not
 * know is refused by the app-server at the next cut, so a wrong turn is never cut.
 * Returns new arrays (the records may be shared with another session), or null
 * when nothing was re-mapped.
 * @param {Array<{turnId?: string}>} entries kept rewind-index entries
 * @param {Array<object>} history the kept history, message_uuid records included
 * @param {?string[]} newIds the new thread's turn ids, oldest first
 * @returns {?{entries: object[], history: object[]}}
 */
function remapTurnIds(entries, history, newIds) {
  if (!Array.isArray(newIds) || newIds.length === 0) return null;
  var order = [];
  entries.forEach(function (e) { if (e.turnId && order.indexOf(e.turnId) === -1) order.push(e.turnId); });
  if (order.length !== newIds.length) return null;
  var to = {};
  order.forEach(function (id, i) { to[id] = newIds[i]; });
  return {
    entries: entries.map(function (e) { return e.turnId ? Object.assign({}, e, { turnId: to[e.turnId] }) : e; }),
    history: history.map(function (r) {
      return r && r.type === "message_uuid" && r.turnId && to[r.turnId] ? Object.assign({}, r, { turnId: to[r.turnId] }) : r;
    }),
  };
}

module.exports = {
  remapTurnIds: remapTurnIds,
  lastTurnBefore: lastTurnBefore,
  turnOf: turnOf,
  startOfMessage: startOfMessage,
  endOfTurn: endOfTurn,
  UNNAMED_REASON: UNNAMED_REASON,
};
