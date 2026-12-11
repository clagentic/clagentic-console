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
 * The message a client is sent when it starts viewing the session, or null
 * for an agent without background tasks.
 */
function snapshotFor(sm, session, adapterVendor) {
  return supported(sm, session, adapterVendor) ? snapshotMessage(session) : null;
}

/**
 * Tell every client of the session its task list, when it differs from the last
 * list sent. A session never told anything and holding no tasks sends nothing.
 */
function publish(sm, session, adapterVendor) {
  if (!supported(sm, session, adapterVendor)) return;
  var message = snapshotMessage(session);
  var signature = JSON.stringify(message.tasks);
  if (signature === (session.taskPanelSent || "[]")) return;
  session.taskPanelSent = signature;
  sm.sendToSession(session, message);
}

module.exports = {
  MESSAGE_TYPE: MESSAGE_TYPE,
  supported: supported,
  snapshotMessage: snapshotMessage,
  snapshotFor: snapshotFor,
  publish: publish,
};
