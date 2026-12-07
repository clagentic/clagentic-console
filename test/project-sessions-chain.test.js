"use strict";
// handleSessionsMessage chains the one-concern handler modules after the core
// handlers. One row per module that no other test reaches through the chain:
// the message type is answered (returns true) and an unknown type falls
// through (returns false).

var test = require("node:test");
var assert = require("node:assert/strict");

var { attachSessions } = require("../lib/project-sessions");
var { createProjectAccess } = require("../lib/project-access");

var noop = function () {};

var ROWS = [
  { module: "project-sessions-presence", type: "input_sync", msg: { text: "x" } },
  { module: "project-sessions-agents", type: "get_agents", msg: {} },
  { module: "project-sessions-flags", type: "set_session_bookmark", msg: { sessionId: 99, bookmarked: true } },
  { module: "project-sessions-lite", type: "get_lite_project_status", msg: {} },
  { module: "project-sessions-projects", type: "reorder_projects", msg: { slugs: [] } },
  { module: "project-sessions-daemon", type: "get_daemon_config", msg: {} },
  { module: "project-sessions-tuning", type: "set_betas", msg: { betas: [] } },
  { module: "project-sessions-config", type: "set_effort", msg: { effort: "high" } },
];

function build() {
  var sent = [];
  var ctx = {
    cwd: "/tmp/test-sessions-chain", slug: "test", osUsers: false, currentVersion: "0.0.0",
    sm: { sessions: new Map(), saveSessionFile: noop },
    sdk: {},
    tm: { list: function () { return []; } },
    clients: new Set(),
    send: function (m) { sent.push(m); },
    sendTo: function (ws, m) { sent.push(m); },
    sendToAdmins: noop, sendToSession: noop, sendToSessionOthers: noop,
    opts: {},
    usersModule: { getEffectivePermissions: function () { return {}; } },
    userPresence: { setPresence: noop },
    pushModule: null,
    getSessionForWs: function () { return null; },
    ensureProjectAccessForSession: noop,
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: noop, broadcastPresence: noop,
    adapter: null,
    getScheduleCount: function () { return 0; },
    moveScheduleToProject: noop, moveAllSchedulesToProject: noop,
    getHubSchedules: function () { return []; },
    fetchVersion: noop, isNewer: function () { return false; },
    IGNORED_DIRS: new Set(),
    getProjectOwnerId: function () { return null; },
    setProjectOwnerId: noop,
    getUpdateChannel: function () { return "stable"; },
    setUpdateChannel: noop,
    getLatestVersion: function () { return "0.0.0"; },
    setLatestVersion: noop,
    projectAccess: createProjectAccess({
      users: {}, onGetProjectAccess: null, isMultiUser: function () { return false; },
    }),
  };
  return { sent: sent, handlers: attachSessions(ctx) };
}

var ws = { readyState: 1, send: noop, _clagenticUser: null, _clagenticAuthenticated: true };

ROWS.forEach(function (row) {
  test(row.module + ": " + row.type + " is answered through handleSessionsMessage", function () {
    var t = build();
    assert.equal(t.handlers.handleSessionsMessage(ws, Object.assign({ type: row.type }, row.msg)), true);
  });
});

test("an unknown message type falls through every chained module", function () {
  var t = build();
  assert.equal(t.handlers.handleSessionsMessage(ws, { type: "no_such_message_type" }), false);
  assert.equal(t.sent.length, 0);
});
