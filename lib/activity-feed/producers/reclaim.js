"use strict";

// A session ended while it had agent work running, as a system item in Recent:
//
//   reclaim   the idle reaper, memory shedding or an operator's end took a
//             session with live background agents.
//   restart   the console shut down or restarted while a session had agent
//             work running (told at the first start after it).
//
// Both belong to one session, so only the viewers who may see that session are
// told: the item's audience is the session's owner and the diagnostic the page
// shows for it is delivered through the same check.

var itemLib = require("../item");
var scope = require("./scope");

function itemOf(kind, d) {
  return Object.assign(scope.sessionScope(d.slug, d.session), {
    id: itemLib.idFor("system", kind, d.slug, d.session.localId),
    source: "system",
    kind: kind,
    state: "info",
    title: kind === "restart" ? "Restarted while work was running" : "Session ended",
    detail: d.message,
  });
}

/**
 * @param {object} feed the feed (put, deliver).
 */
function createReclaimProducer(feed) {
  /**
   * A session was ended with agent work running. The diagnostic is sent only
   * to the viewers who may see the session.
   * @param {object} d
   * @param {string} d.slug the project; without one nobody can be chosen.
   * @param {object} d.session
   * @param {string} d.message the sentence naming what was interrupted.
   * @param {object} d.diagnostic the message the page shows for it.
   * @returns {boolean} true when the feed took delivery of the diagnostic.
   */
  function sessionReclaimed(d) {
    if (!d || !d.slug || !d.session) return false;
    var put = feed.put(itemOf("reclaim", d));
    if (!put) return false;
    feed.deliver(put, d.diagnostic);
    return true;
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
