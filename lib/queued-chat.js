// queued-chat.js - chat pushed into a running turn that the agent has not yet
// taken in. The message is already with the agent (native timing: it is folded
// in at the agent's next step), so the console only tracks it, by the message id
// the page minted, until the agent reports it consumed it (delivered) or the
// sender withdraws it (cancelled). Exactly one of the two ever happens for an
// id: whichever the session sees first removes the entry, and the other finds
// nothing and changes nothing.
//
// A message the agent has not taken stays tracked across turns: the agent's
// queue keeps it and runs it as a later turn (as the native CLI does), so a
// turn ending with it still waiting is not a drop. It is dropped only when the
// query that held it is closed (dropAll), because then nothing will ever take it.
//
// One exception: a cancel the SDK answers false to. The SDK's cancel_async_message
// answer is only `response.cancelled` (a boolean; sdk.mjs cancelAsyncMessage), and
// false does not say whether the message runs: it also covers the representative
// of a coalesced batch (the whole batch is dropped) and a held-back uuid (dropped
// later by the drain), see the SDKControlInterruptResponse notes in sdk.d.ts.
// Such a message stays tracked as unconfirmed. An unconfirmed message ends in one
// of three ways only: taken (delivered), dropped "not_taken" by the idle grace
// settle (settleIdle, which never fires while a turn runs), or dropped "closed"
// with its query. The end of a turn settles nothing: a turn that ends with the
// message untaken does not say the agent will not run it as the next turn.
//
// Send now (requestSendNow) interrupts the running turn so a tracked message runs
// as the next input; it does not end the message. It still ends delivered, unless
// the interrupt receipt says the agent no longer holds it (dropped, send_now_missed).
//
// No I/O here: what delivery and a drop do (record the message, tell the page)
// is passed in by the caller that registered the message.

var STATE_KEY = "_queuedChat";
// Registration counter, and its value when the last turn ended: a message
// registered before that point was waiting for the next turn's batch (used only
// to choose which waiting messages a representative cancel puts in doubt).
var SEQ_KEY = "_queuedChatSeq";
var BOUNDARY_KEY = "_queuedChatBoundary";
// Messages that ended send_now_missed, kept only so a later delivery report for one
// of them is not lost (see consume). Not tracked, so never listed, saved or settled.
var MISSED_KEY = "_queuedChatMissed";

// The id is handed to the agent as the message's uuid, so it must be a uuid.
var UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a value from a page is usable as a message id. */
function isMessageId(value) {
  return typeof value === "string" && UUID_SHAPE.test(value);
}

// A waiting message a page draws: the only kind a page may withdraw or hurry.
function drawn(entry) {
  return !!entry.restore && !entry.restore.inHistory;
}

function table(session) {
  if (!session[STATE_KEY]) session[STATE_KEY] = new Map();
  return session[STATE_KEY];
}

/**
 * Starts tracking a pushed message.
 * @param {object} session
 * @param {string} messageId
 * @param {{onDelivered: function(): void, onDropped: function(string): void, onUnconfirmed: (function(): void)|undefined}} hooks
 *   onDelivered runs once when the agent takes the message; onDropped runs once
 *   with the cause when the message is never taken and never cancelled:
 *   "closed" (its query closed) or "not_taken" (a cancel the agent answered false
 *   to was followed by the idle grace with no turn running and no delivery);
 *   onUnconfirmed runs when a
 *   cancel of another message puts this one in doubt, so its page can say so.
 * @param {{text: string, pastes: string[], imageCount: number, author: (string|undefined)}} [restore]  what
 *   the page needs to hand the message back to its sender when it can no longer
 *   find its own queued item (a switched session, a reload)
 */
function register(session, messageId, hooks, restore, owner) {
  var seq = (session[SEQ_KEY] || 0) + 1;
  session[SEQ_KEY] = seq;
  table(session).set(messageId, { hooks: hooks, restore: restore || null, owner: owner || null, cancelling: null, seq: seq, unconfirmed: false, sendNow: null });
}

function restoreRecord(messageId, restore) {
  var record = { messageId: messageId, text: restore.text, pastes: restore.pastes.slice(), imageCount: restore.imageCount };
  // Where the stored images can be fetched, for a page that attaches them again.
  if (Array.isArray(restore.images)) record.images = restore.images;
  // Who wrote it: the text goes back to that person alone.
  if (restore.author) record.author = restore.author;
  return record;
}

/**
 * The messages still tracked as queued, with what the page needs to draw each
 * one again (a reload, a second tab). Messages registered without restore data
 * are not listed: there is nothing to draw.
 * sendNow is present (true) only for a message Send now was pressed on: a page
 * draws it as sending, never as queued again.
 * @returns {Array<{messageId: string, text: string, pastes: string[], imageCount: number, unconfirmed: boolean, sendNow?: boolean}>}
 */
function pending(session, all) {
  var tracked = session[STATE_KEY];
  if (!tracked) return [];
  var out = [];
  tracked.forEach(function (entry, id) {
    if (!entry.restore || (entry.restore.inHistory && !all)) return;
    var record = Object.assign(restoreRecord(id, entry.restore), { unconfirmed: entry.unconfirmed });
    if (entry.sendNow) record.sendNow = true;
    out.push(record);
  });
  return out;
}

// Text of messages that will never run (their query closed, or the daemon
// restarted), kept until a page acknowledges it. Every dropped hand-back is parked
// here, whether or not a page was viewing when it was sent live, because a socket
// can close before the frame or the page's ack arrives. The text lives with the
// session, so a restart does not lose it, and goes out again on every show until
// a page acknowledges the id (acknowledge); the page restores an id at most once.
// Each record is {messageId, text, pastes, imageCount, cause}; cause is "closed"
// in this process and "restart" once read back from the session file.
var PARKED_KEY = "_queuedChatParked";

// The most ids one acknowledgement is read for; the rest of the list is ignored.
var ACK_MAX_IDS = 50;

/** Keeps a dropped message's text until a page acknowledges it. A record already kept for the id stays as it is. */
function park(session, messageId, restore, cause) {
  if (!restore) return;
  if (!session[PARKED_KEY]) session[PARKED_KEY] = [];
  if (session[PARKED_KEY].some(function (p) { return p.messageId === messageId; })) return;
  session[PARKED_KEY].push(Object.assign(restoreRecord(messageId, restore), { cause: cause }));
}

// Whether a record's text is this page's to have. A page without a user (a
// console without users) has any record; a signed-in one, its own and those with
// no author. With no page named, only those with no author.
function isFor(record, page) {
  return !record.author || (!!page && (!page._clagenticUser || page._clagenticUser.id === record.author));
}

/** A record as a page is sent it: the author stays with the server. */
function forPage(record) {
  var sent = Object.assign({}, record);
  delete sent.author;
  return sent;
}

/** The kept records, for this page. Nothing is cleared: only an acknowledgement removes a record. */
function parked(session, page) {
  return (session[PARKED_KEY] || []).filter(function (p) { return isFor(p, page); }).map(forPage);
}

/**
 * A page restored these ids to its composer: the records are no longer needed.
 * Ids that are malformed or not kept change nothing; only the first ACK_MAX_IDS
 * entries of the list are read.
 * @returns {string[]} the ids that were removed
 */
function acknowledge(session, ids, page) {
  var kept = session[PARKED_KEY];
  if (!Array.isArray(ids) || !kept || kept.length === 0) return [];
  var named = new Set(ids.slice(0, ACK_MAX_IDS).filter(isMessageId));
  var removed = [];
  session[PARKED_KEY] = kept.filter(function (p) {
    if (!named.has(p.messageId) || !isFor(p, page)) return true;
    removed.push(p.messageId);
    return false;
  });
  return removed;
}

/**
 * What survives a restart: the tracked messages and the parked ones, as plain
 * records for the session file. After a restart none of them is tracked any more
 * (the agent that held them is gone), so they all come back as parked.
 */
function durable(session) {
  var records = pending(session, true).map(function (p) { return restoreRecord(p.messageId, p); });
  (session[PARKED_KEY] || []).forEach(function (p) {
    records.push(restoreRecord(p.messageId, p));
  });
  return records;
}

/** Reads records from a session file back as parked messages; anything malformed is skipped. */
function loadParked(session, records) {
  if (!Array.isArray(records)) return;
  records.forEach(function (r) {
    if (!r || !isMessageId(r.messageId) || typeof r.text !== "string") return;
    var pastes = Array.isArray(r.pastes) ? r.pastes.filter(function (p) { return typeof p === "string"; }) : [];
    var imageCount = Number.isInteger(r.imageCount) && r.imageCount > 0 ? r.imageCount : 0;
    var images = Array.isArray(r.images) ? r.images.filter(function (i) { return i && typeof i.url === "string"; }) : undefined;
    var author = typeof r.author === "string" ? r.author : undefined;
    park(session, r.messageId, { text: r.text, pastes: pastes, imageCount: imageCount, images: images, author: author }, images ? "conversation_gone" : "restart");
  });
}

/** The text of a tracked message, as registered, or null when it is not tracked. */
function restoreOf(session, messageId) {
  var entry = session[STATE_KEY] && session[STATE_KEY].get(messageId);
  return entry ? entry.restore : null;
}

function has(session, messageId) {
  return !!session[STATE_KEY] && session[STATE_KEY].has(messageId);
}

/**
 * The agent reports these message ids as consumed. Each tracked id is delivered
 * once; an id that is not tracked (already delivered, cancelled, or never
 * queued) is ignored.
 * @param {object} session
 * @param {string[]} ids
 * @returns {string[]} the ids that were delivered by this call
 */
function consume(session, ids) {
  var tracked = session[STATE_KEY];
  var missed = session[MISSED_KEY];
  if (!Array.isArray(ids) || ((!tracked || tracked.size === 0) && (!missed || missed.size === 0))) return [];
  if (tracked) tracked.forEach(function (entry, id) { if (entry.takenAs && ids.indexOf(entry.takenAs) !== -1) ids = ids.concat(id); });
  var delivered = [];
  ids.forEach(function (id) {
    var entry = tracked && tracked.get(id);
    if (entry) {
      tracked.delete(id);
    } else if (missed && missed.has(id)) {
      // Ended send_now_missed, then the agent reported it consumed after all: the
      // receipt raced the SDK taking it into the interrupted turn. It ran, so it is
      // recorded once and the page is told; the page was already handed the text.
      entry = missed.get(id);
      missed.delete(id);
      // Its text was kept for a page to restore; it ran, so it must not come back.
      if (session[PARKED_KEY]) session[PARKED_KEY] = session[PARKED_KEY].filter(function (p) { return p.messageId !== id; });
    } else {
      return;
    }
    delivered.push(id);
    entry.hooks.onDelivered();
  });
  return delivered;
}

/**
 * Withdraws a tracked message.
 * @param {object} session
 * @param {string} messageId
 * @param {function(string): Promise<boolean>} cancelFn  asks the agent; true
 *   only when the agent still held the message and dropped it
 * @returns {Promise<"cancelled"|"already_delivered"|"pending">} already_delivered
 *   covers a message already consumed, one cancelled before, and an unknown id:
 *   in each the page must not expect the message back. pending: the agent did
 *   not drop it from its queue, which does not say whether it runs; it stays
 *   tracked and ends delivered or dropped (see settleIdle, dropAll). Rejects when the
 *   agent could not answer; the message is then still tracked. An unconfirmed
 *   message is asked about again: until it is delivered or dropped the agent may
 *   still hold it, and a cancel the builder made must reach the agent.
 */
function cancel(session, messageId, cancelFn) {
  var tracked = session[STATE_KEY];
  var entry = tracked && tracked.get(messageId);
  if (!entry || !drawn(entry)) return Promise.resolve("already_delivered");
  if (entry.cancelling) return entry.cancelling;
  var asked = Promise.resolve().then(function () { return cancelFn(messageId); }).then(function (withdrawn) {
    entry.cancelling = null;
    // A delivery that was processed while the agent was answering already
    // removed the entry; it wins, whatever the agent said.
    if (tracked.get(messageId) !== entry) return "already_delivered";
    if (withdrawn === true) {
      tracked.delete(messageId);
      return "cancelled";
    }
    // The SDK's answer is a bare boolean (see the file header). false covers a
    // message that runs (taken already, a non-representative member of a
    // coalesced batch), one that is dropped (the batch representative drops the
    // whole batch; a held-back message is dropped by the drain later) and an
    // unknown id, with no field telling them apart. The message therefore stays
    // tracked: its delivery still delivers it; if nothing takes it and no turn
    // runs for the grace period, settleIdle drops it with its text.
    suspect(session, entry);
    return "pending";
  }, function (err) {
    entry.cancelling = null;
    throw err;
  });
  entry.cancelling = asked;
  return asked;
}

/**
 * Send now on a message that is already with the agent: the running turn is
 * interrupted (the agent's queue is kept) so the message runs as the next input
 * at once. The message is never pushed again; the interrupt receipt says whether
 * the agent still holds it.
 *
 * The agent's receipt lists the uuids that survive the interrupt and WILL run
 * unless cancelled. A uuid in the list: the message is marked send-now (it is
 * never drawn queued again) and still ends as delivered. A uuid absent while the
 * message was not delivered meanwhile: nothing holds it any more, so it is dropped
 * "send_now_missed" with its text. A receipt that is absent (an agent too old to
 * send one) cannot say either way, so the message stays marked and tracked: a
 * restore could run it twice. A second request for a message already marked asks
 * the agent nothing and answers the first request's outcome.
 * @param {object} session
 * @param {string} messageId
 * @param {{turnRunning: boolean, liveOwner: *, interrupt: function(): Promise<{stillQueued: (string[]|null)}>}} how
 *   liveOwner is the session's current query, the one interrupt() reaches
 * @returns {Promise<"requested"|"missed"|"already_delivered"|"no_turn">} already_delivered
 *   covers a message delivered, cancelled or never tracked; no_turn: nothing was
 *   interrupted because no turn runs, or the message was pushed into a query that
 *   is no longer the live one. Rejects when the agent could not interrupt;
 *   the message is then unmarked and can be asked again.
 */
function requestSendNow(session, messageId, how) {
  var tracked = session[STATE_KEY];
  var entry = tracked && tracked.get(messageId);
  if (!entry || !drawn(entry)) return Promise.resolve("already_delivered");
  if (entry.sendNow) return entry.sendNow;
  if (!how.turnRunning) return Promise.resolve("no_turn");
  // The interrupt reaches the session's live query. An entry pushed into an older
  // query that is still unwinding is not in it: interrupting would cut off an
  // unrelated turn. Nothing is interrupted; the old query's close drops the entry.
  if (entry.owner !== null && entry.owner !== how.liveOwner) return Promise.resolve("no_turn");
  var asked = Promise.resolve().then(function () { return how.interrupt(); }).then(function (receipt) {
    // A delivery processed while the agent was answering already removed the
    // entry; it wins, and the text reached the agent once.
    if (tracked.get(messageId) !== entry) return "already_delivered";
    var kept = receipt && Array.isArray(receipt.stillQueued) ? receipt.stillQueued : null;
    if (kept === null || kept.indexOf(messageId) !== -1) {
      entry.sendNow = Promise.resolve("requested");
      return "requested";
    }
    dropEntries(session, [[messageId, entry]], "send_now_missed");
    if (!session[MISSED_KEY]) session[MISSED_KEY] = new Map();
    session[MISSED_KEY].set(messageId, entry);
    return "missed";
  }, function (err) {
    entry.sendNow = null;
    throw err;
  });
  entry.sendNow = asked;
  return asked;
}

// Marks the cancelled message, and the messages that were waiting with it for
// the same turn's batch (registered before the last turn ended), as unconfirmed,
// and tells the page of each member newly put in doubt.
//
// Which messages a representative cancel drops: sdk.d.ts:4890 (0.3.318, and the
// batch wording of 0.3.295 at sdk.d.ts:4638) says "once a batch is dequeued and
// coalesced into one turn, ... cancelling the batch-representative uuid drops the
// WHOLE coalesced batch". The batch is what was in the queue when the turn was
// dequeued, i.e. the messages registered before the previous turn's result. A
// message registered after that result was pushed while this turn runs: it was
// not in the queue at dequeue, so it is not in the dropped batch; it is taken
// by a fold-in of this turn or waits for the next batch, and stays correctly
// queued (a held-back uuid's cancel-pending mark names only its own uuid). A
// message registered between the result and the dequeue (milliseconds) is
// treated as outside the batch too; if the SDK did drop it, the idle settle
// still returns its text, never a loss.
function suspect(session, entry) {
  var boundary = session[BOUNDARY_KEY] || 0;
  entry.unconfirmed = true;
  table(session).forEach(function (other) {
    if (other === entry || other.unconfirmed || other.seq > boundary) return;
    other.unconfirmed = true;
    if (typeof other.hooks.onUnconfirmed === "function") other.hooks.onUnconfirmed();
  });
}

function dropEntries(session, picked, cause) {
  var tracked = session[STATE_KEY];
  var ids = [];
  picked.forEach(function (pair) {
    tracked.delete(pair[0]);
    ids.push(pair[0]);
  });
  picked.forEach(function (pair) { pair[1].hooks.onDropped(cause); });
  return ids;
}

function unconfirmedPairs(session, onlyIds) {
  var tracked = session[STATE_KEY];
  if (!tracked) return [];
  // A message Send now was pressed on is excluded: the interrupt receipt names it
  // as still held by the agent (or the agent sent no receipt), so the idle grace,
  // which guesses, must not hand its text back while it may still run.
  return Array.from(tracked.entries()).filter(function (pair) {
    return pair[1].unconfirmed && !pair[1].sendNow && (!onlyIds || onlyIds.indexOf(pair[0]) !== -1);
  });
}

/**
 * A turn ended (its result frame). Records the registration count so a later
 * representative cancel can tell the batch dequeued for the next turn from
 * messages pushed after it. It neither delivers nor drops anything.
 * @param {object} session
 */
function markTurnEnd(session) {
  session[BOUNDARY_KEY] = session[SEQ_KEY] || 0;
}

/**
 * Whether any message is waiting for the outcome of a cancel the agent answered false to.
 * @param {string[]} [onlyIds]  look at these messages only
 */
function hasUnconfirmed(session, onlyIds) {
  return unconfirmedPairs(session, onlyIds).length > 0;
}

/**
 * Called some time after a cancel answered false. With no turn running nothing
 * is left that could take the message, so each unconfirmed message is dropped
 * now; with a turn running it is left alone (the agent may still take it, or run
 * it as the next turn) and the caller asks again later.
 * @param {string[]} [onlyIds]  settle these messages only (each has its own deadline)
 * @returns {string[]} the dropped ids
 */
function settleIdle(session, turnRunning, onlyIds) {
  if (turnRunning) return [];
  return dropEntries(session, unconfirmedPairs(session, onlyIds), "not_taken");
}

/** The console held these messages for a turn and will not send them: the tracked ones are dropped. */
function drop(session, messageIds, cause) {
  var tracked = session[STATE_KEY];
  if (!tracked) return [];
  return dropEntries(session, Array.from(tracked.entries()).filter(function (pair) { return messageIds.indexOf(pair[0]) !== -1; }), cause);
}

/**
 * The query was closed and these messages were never taken: nothing will
 * deliver them now, so each is dropped once. Not for the end of a turn: the
 * agent runs a message still waiting then as its next turn.
 * @param {object} session
 * @param {object} [owner]  the query that closed. A rewind can replace the query
 *   while the old one is still unwinding, so a message pushed into the new query
 *   must survive the old one's close: only messages pushed into this query (or
 *   registered with no query to name, which a close cannot tell apart) are
 *   dropped. Omitted: every tracked message.
 * @param {string[]} [keep]  ids that wait for another query: they stay tracked,
 *   with no query as their owner until one adopts them
 * @returns {string[]} the dropped ids
 */
function dropAll(session, owner, keep) {
  var missed = session[MISSED_KEY];
  if (missed) {
    Array.from(missed.entries()).forEach(function (pair) {
      if (owner === undefined || pair[1].owner === owner || pair[1].owner === null) missed.delete(pair[0]);
    });
  }
  var tracked = session[STATE_KEY];
  if (!tracked || tracked.size === 0) return [];
  var entries = Array.from(tracked.entries()).filter(function (pair) {
    if (keep && keep.indexOf(pair[0]) !== -1) {
      pair[1].owner = null;
      return false;
    }
    return owner === undefined || pair[1].owner === owner || pair[1].owner === null;
  });
  entries.forEach(function (pair) { tracked.delete(pair[0]); });
  entries.forEach(function (pair) { pair[1].hooks.onDropped("closed"); });
  return entries.map(function (pair) { return pair[0]; });
}

/** The id of every tracked message a close of `owner` would drop, drawn by a page or not. */
function heldBy(session, owner) {
  return Array.from(session[STATE_KEY] || []).filter(function (pair) { return pair[1].owner === owner || pair[1].owner === null; }).map(function (pair) { return pair[0]; });
}

/** These messages went out as part of the message `asId`: they are taken when it is. */
function join(session, ids, asId) {
  ids.forEach(function (id) {
    var entry = session[STATE_KEY] && session[STATE_KEY].get(id);
    if (entry && id !== asId) entry.takenAs = asId;
  });
}

/** Stops tracking, with nothing told, a message the agent was never given. A person's waiting one stays. */
function forget(session, messageId) {
  var entry = session[STATE_KEY] && session[STATE_KEY].get(messageId);
  if (entry && !drawn(entry)) session[STATE_KEY].delete(messageId);
}

/** The query that now holds these messages. */
function adopt(session, ids, owner) {
  ids.forEach(function (id) {
    var entry = session[STATE_KEY] && session[STATE_KEY].get(id);
    if (entry) entry.owner = owner;
  });
}

module.exports = { join: join, forget: forget, isFor: isFor, forPage: forPage, adopt: adopt, isMessageId: isMessageId, register: register, has: has, restoreOf: restoreOf, consume: consume, cancel: cancel, requestSendNow: requestSendNow, markTurnEnd: markTurnEnd, settleIdle: settleIdle, drop: drop, hasUnconfirmed: hasUnconfirmed, dropAll: dropAll, pending: pending, heldBy: heldBy, park: park, parked: parked, acknowledge: acknowledge, ACK_MAX_IDS: ACK_MAX_IDS, durable: durable, loadParked: loadParked };
