"use strict";

// Scheduled inputs (text the console sends into a session later, once or on a
// repeat) as items: scheduled while armed, done or ended in Recent once the
// record has run its course or its session is gone, withdrawn when cancelled.
// The scheduled-input service already names each change (queued, sent, changed,
// ended, cancelled) to its publisher; this producer is told the same events.
//
// The record names its session by the agent's id or the console's. deps.sessionOf
// resolves it to the live session, whose id and owner the item takes; a session
// that cannot be found leaves the item with no owner, so only the admins (or the
// one person of a single-user install) see it.

var itemLib = require("../item");

var KIND = "scheduled_input";
var SCHEDULED = "armed";

function scheduleId(slug, record) {
  return itemLib.idFor("schedule", KIND, slug, "", record.id);
}

function describeRepeat(record) {
  if (record.kind !== "recurring") return "Once";
  var minutes = Math.round(record.every / 60000);
  return "Every " + minutes + " min, sent " + record.firedCount + (record.firedCount === 1 ? " time" : " times");
}

function titleOf(record) {
  // The summary a restart is rebuilt from carries a preview, not the text.
  var text = record.note || record.text || record.preview || "";
  return "Scheduled: " + itemLib.clip(text, 80);
}

/**
 * @param {object} feed the feed (put, drop).
 * @param {{sessionOf: function(string, object): ?object}} deps sessionOf(slug,
 *   record) is the live session the record names, or null.
 */
function createScheduleProducer(feed, deps) {
  function itemOf(slug, record) {
    var session = deps.sessionOf ? deps.sessionOf(slug, record) : null;
    var armed = record.state === SCHEDULED;
    var detail = armed ? describeRepeat(record) : (record.endReason || record.state);
    return {
      id: scheduleId(slug, record),
      source: "schedule",
      kind: KIND,
      slug: slug,
      sessionId: session ? session.localId : null,
      audience: { ownerId: session ? session.ownerId || null : null },
      followsOwner: !!session,
      state: armed ? "scheduled" : (record.state === "ended" ? "info" : "done"),
      title: titleOf(record),
      detail: detail,
      dueAt: armed ? record.nextAt : null,
      createdAt: record.createdAt,
    };
  }

  /**
   * @param {{type: string, slug: string, record: object}} event the service's
   *   event: queued, sent, changed, ended or cancelled.
   */
  function scheduleEvent(event) {
    if (!event || !event.record || !event.slug) return;
    if (event.type === "cancelled") {
      feed.drop(scheduleId(event.slug, event.record));
      return;
    }
    feed.put(itemOf(event.slug, event.record));
  }

  /** A project's records as they stand: what a restart left armed. */
  function schedulesRestored(slug, records) {
    (records || []).forEach(function (record) {
      if (record.state === SCHEDULED) feed.put(itemOf(slug, record));
    });
  }

  return { scheduleEvent: scheduleEvent, schedulesRestored: schedulesRestored };
}

module.exports = { createScheduleProducer: createScheduleProducer, scheduleId: scheduleId };
