"use strict";

// A session ended while it had agent work running, as a system item in Recent:
//
//   reclaim   the idle reaper, memory shedding or an operator's end took a
//             session with live background agents.
//   restart   the console shut down or restarted while a session had agent
//             work running (told at the first start after it).
//
// Both belong to one session and name its agents, so the item is for everyone
// who may see that session (canAccessSession), not only its owner: the same
// people the notice reached before the feed carried it. It is the one place the
// notice is told; each person's ack ends it for them alone.

var itemLib = require("../item");
var scope = require("./scope");

function itemOf(kind, d) {
  var item = Object.assign(scope.sessionScope(d.slug, d.session), {
    id: itemLib.idFor("system", kind, d.slug, d.session.localId),
    source: "system",
    kind: kind,
    state: "info",
    title: kind === "restart" ? "Restarted while work was running" : "Session ended",
    detail: d.message,
  });
  item.audience = Object.assign({}, item.audience, { sessionAccess: true });
  return item;
}

/**
 * @param {object} feed the feed (put).
 */
function createReclaimProducer(feed) {
  /**
   * A session was ended with agent work running.
   * @param {object} d
   * @param {string} d.slug the project; without one nobody can be chosen.
   * @param {object} d.session
   * @param {string} d.message the sentence naming what was interrupted.
   */
  function sessionReclaimed(d) {
    if (!d || !d.slug || !d.session) return;
    feed.put(itemOf("reclaim", d));
  }

  /**
   * The first start after a shutdown that interrupted a session's agents.
   * @param {object} d {slug, session, message}
   */
  function restartInterrupted(d) {
    if (!d || !d.slug || !d.session) return;
    feed.put(itemOf("restart", d));
  }

  return { sessionReclaimed: sessionReclaimed, restartInterrupted: restartInterrupted };
}

module.exports = { createReclaimProducer: createReclaimProducer };
