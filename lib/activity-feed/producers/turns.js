"use strict";

// The end of a turn nobody was waiting on (a scheduled firing, an external
// trigger, a loop iteration) as a quiet item in Recent. A turn a person started
// is raised by the notification core with its push (lib/notify/types.js,
// response_done) and reaches the feed through the bridge under the same id, so
// the next turn of the session replaces either kind. This one is raised where
// the core is deliberately not called: no push, no banner.

var itemLib = require("../item");
var scope = require("./scope");

/**
 * @param {object} feed the feed (put).
 */
function createTurnProducer(feed) {
  /**
   * @param {object} d
   * @param {string} d.slug the project.
   * @param {object} d.session
   * @param {string} d.title the session's name.
   * @param {string} d.preview the start of the response.
   */
  function automatedTurnEnded(d) {
    if (!d || !d.slug || !d.session) return;
    feed.put(Object.assign(scope.sessionScope(d.slug, d.session), {
      id: itemLib.idFor("turn", "response", d.slug, d.session.localId),
      source: "turn",
      kind: "automated_response",
      state: "done",
      title: d.title || scope.sessionName(d.session),
      detail: d.preview || "",
    }));
  }

  return { automatedTurnEnded: automatedTurnEnded };
}

module.exports = { createTurnProducer: createTurnProducer };
