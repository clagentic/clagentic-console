"use strict";

// An external trigger (a file dropped in the triggers directory) that reached a
// session, as a quiet item in Recent. It is information, not a request: nobody
// is asked anything and no push is sent for it. The item is raised where the
// delivery is recorded in the session (lib/session-input.js), so a trigger that
// was refused or never delivered raises none.

var itemLib = require("../item");
var scope = require("./scope");

var KIND = "external_trigger";

/**
 * @param {object} feed the feed (put).
 */
function createTriggerProducer(feed) {
  /**
   * @param {object} d
   * @param {string} d.slug the project.
   * @param {object} d.session the session the trigger reached.
   * @param {string} d.triggerId the trigger file's id.
   * @param {?string} d.contextNote the writer's own description of it.
   * @param {string} d.prompt the text it delivered.
   */
  function triggerDelivered(d) {
    if (!d || !d.slug || !d.session || !d.triggerId) return;
    feed.put(Object.assign(scope.sessionScope(d.slug, d.session), {
      id: itemLib.idFor("trigger", KIND, d.slug, d.session.localId, d.triggerId),
      source: "trigger",
      kind: KIND,
      state: "info",
      title: d.contextNote || "External trigger",
      detail: d.prompt || "",
    }));
  }

  return { triggerDelivered: triggerDelivered };
}

module.exports = { createTriggerProducer: createTriggerProducer };
