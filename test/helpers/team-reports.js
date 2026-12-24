// What an agent's process reports about a team and about its own errors, fed
// into a real server of the access harness, and the files a team leaves in the
// home of the account it runs as. Require access-harness first.

"use strict";

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var harness = require("../access-harness");
var sessions = require("./session-browser");

var TEAM_TYPES = ["team_state", "team_member_update", "team_task_update", "team_message", "team_gone"];
var LIVENESS_MS = 15000;
var toolSeq = 0;

// A session of a person, with a conversation id as an agent would have named it.
function openSession(server, slug, ownerKey, visibility) {
  var ctx = sessions.contextOf(server, slug);
  var session = ctx.sm.createSession({
    vendor: "claude",
    ownerId: ownerKey ? server.people[ownerKey].id : null,
    sessionVisibility: visibility || "shared",
    activate: false,
  });
  session.cliSessionId = crypto.randomUUID();
  return session;
}

// `project` is for a report that comes after the project has left the server.
function report(server, slug, session, event, project) {
  (project || sessions.contextOf(server, slug)).sdk.processSDKMessage(session, event);
}

function teamCreate(server, slug, session, teamId, toolId) {
  var id = toolId || "tool-" + (++toolSeq);
  report(server, slug, session, { yokeType: "tool_executing", toolId: id, toolName: "TeamCreate", input: {} });
  report(server, slug, session, { yokeType: "tool_result", toolId: id, content: "Created team " + teamId });
}

function teamDelete(server, slug, session) {
  report(server, slug, session, { yokeType: "tool_executing", toolId: "tool-" + (++toolSeq), toolName: "TeamDelete", input: {} });
}

// Ends every team a test made, so no watcher or timer keeps the process up.
function endTeams(server, made) {
  made.forEach(function (m) { teamDelete(server, m.slug, m.session); });
}

// The folders a team's files lie in, under the home the console looks in.
function teamFiles(server, slug, session, teamId) {
  var utils = require("../../lib/utils");
  var config = require("../../lib/config");
  var claudeDir = path.join(config.REAL_HOME, ".claude");
  var teamDir = path.join(claudeDir, "teams", teamId);
  var taskDir = path.join(claudeDir, "tasks", teamId);
  var encoded = utils.resolveEncodedDir(path.join(config.CONFIG_DIR, "sessions"), server.dirs[slug]);
  var transcripts = path.join(claudeDir, "projects", encoded, session.cliSessionId, "subagents");
  [teamDir, taskDir, transcripts].forEach(function (dir) { fs.mkdirSync(dir, { recursive: true }); });
  function transcript(agentId) { return path.join(transcripts, "agent-" + agentId + ".jsonl"); }
  return {
    transcripts: transcripts,
    config: function (data) { fs.writeFileSync(path.join(teamDir, "config.json"), JSON.stringify(data)); },
    task: function (name, title) { fs.writeFileSync(path.join(taskDir, name + ".json"), JSON.stringify({ id: name, title: title })); },
    transcript: function (agentId) { fs.writeFileSync(transcript(agentId), ""); },
    say: function (agentId, text) {
      fs.appendFileSync(transcript(agentId), JSON.stringify({ message: { role: "assistant", content: [
        { type: "tool_use", name: "SendMessage", input: { to: "lead", message: text } },
      ] } }) + "\n");
    },
  };
}

// A connection of a person, with a session on screen when one is named.
async function page(server, slug, userKey, session) {
  var c = await server.connect(slug, userKey);
  if (session) {
    c.send({ type: "switch_session", id: session.localId });
    await c.waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
  }
  await harness.settle(150);
  c.inbox.length = 0;
  return c;
}

function teamTraffic(c) {
  return c.inbox.filter(function (m) { return TEAM_TYPES.indexOf(m.type) !== -1; });
}

function typesOf(c) {
  return teamTraffic(c).map(function (m) { return m.type; });
}

// Keeps the team timers a test starts, so it can run a liveness check itself
// and see which are still set.
function livenessTimers() {
  var realSet = global.setInterval;
  var realClear = global.clearInterval;
  var live = new Map();
  global.setInterval = function (fn, ms) {
    var handle = realSet.apply(this, arguments);
    if (ms === LIVENESS_MS) live.set(handle, fn);
    return handle;
  };
  global.clearInterval = function (handle) {
    live.delete(handle);
    return realClear.apply(this, arguments);
  };
  return {
    count: function () { return live.size; },
    check: function () { Array.from(live.values()).forEach(function (fn) { fn(); }); },
    restore: function () { global.setInterval = realSet; global.clearInterval = realClear; },
  };
}

function fileWatchers() {
  return process.getActiveResourcesInfo().filter(function (r) { return r === "FSEventWrap"; }).length;
}

// An agent process of the worker kind: the console's own relay of its messages,
// read by the console's own stream loop.
function workerError(server, slug, session, error) {
  var claude = require("../../lib/yoke/adapters/claude");
  var worker = { process: null, exitPromise: null, send: function () {}, onMessage: function (fn) { worker.handler = fn; } };
  session.queryInstance = claude._test_createWorkerQueryHandle(worker, null, null, null);
  var done = sessions.contextOf(server, slug).sdk.processQueryStream(session);
  worker.handler({ type: "worker_error", error: error });
  worker.handler({ type: "query_done" });
  return done;
}

module.exports = {
  openSession: openSession,
  report: report,
  teamCreate: teamCreate,
  teamDelete: teamDelete,
  endTeams: endTeams,
  teamFiles: teamFiles,
  page: page,
  teamTraffic: teamTraffic,
  typesOf: typesOf,
  livenessTimers: livenessTimers,
  fileWatchers: fileWatchers,
  workerError: workerError,
  contextOf: sessions.contextOf,
  standIns: sessions.standIns,
};
