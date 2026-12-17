"use strict";

// What the background tasks panel is told. The panel is drawn from the
// session's live task set (lib/session-background-tasks.js), so every message
// here is the whole current list, never a change to it: a client that missed
// any number of changes, or connects in the middle of a task, is told the same
// list as the clients that saw each one.
//
// Only an agent that declares the backgroundTasks capability is told anything.
// A session on an agent without it gets no message, whatever its task set holds.

var backgroundTasks = require("./session-background-tasks");
var sessionCapabilities = require("./session-capabilities");
var activityFeed = require("./activity-feed");

var MESSAGE_TYPE = "background_tasks";

/**
 * Whether the session's agent supports background tasks, read from the
 * resolved capabilities recorded for it.
 * @param {object} sm session manager
 * @param {object} session
 * @param {?string} [adapterVendor] the vendor of the adapter serving the session
 */
function supported(sm, session, adapterVendor) {
  var vendorId = sessionCapabilities.effectiveVendorId(sm, session, adapterVendor);
  return sessionCapabilities.capabilitiesFor(sm, vendorId).backgroundTasks === true;
}

/** The message carrying a session's current task list. */
function snapshotMessage(session) {
  return { type: MESSAGE_TYPE, localId: session.localId, tasks: backgroundTasks.list(session) };
}

/**
 * Tell every client of the session its task list, when it differs from the last
 * list sent. A session never told anything and holding no tasks sends nothing.
 * @param {?string} [slug] the project; the activity feed keeps the same list.
 */
function publish(sm, session, adapterVendor, slug) {
  if (!supported(sm, session, adapterVendor)) return;
  var message = snapshotMessage(session);
  var signature = JSON.stringify(message.tasks);
  if (signature === (session.taskPanelSent || "[]")) return;
  session.taskPanelSent = signature;
  sm.sendToSession(session, message);
  activityFeed.current().tasksChanged(slug, session, message.tasks);
}

module.exports = {
  supported: supported,
  snapshotMessage: snapshotMessage,
  publish: publish,
};
