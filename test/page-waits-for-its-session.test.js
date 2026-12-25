"use strict";
// Every place on the server that can move a connected page to another session.
// A page holds back what acts on a session from the frame that asks for the move,
// so a new place has to say which frame that is.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var LIB = path.join(__dirname, "..", "lib");
var MOVE = /\b(switchSession|createSession|resumeSession)\(|_clagenticActiveSession = (?!null)/;
var NOT_A_CALL = /^\s*(\/\/|\*|\/\*)|\bfunction\b/;

// [file, the line that moves, how often, the frame that begins the wait, or why none does]
var PLACES = [
  ["project-connection.js", "active = sm.createSession(autoOpts, ws);", 1, "a new connection"],
  ["project-connection.js", "ws._clagenticActiveSession = active.localId;", 1, "a new connection"],
  ["project-loop.js", "var session = sm.createSession(person ? personSession(person) : undefined, ws);", 1, "none: a loop's next round"],
  ["project-prompt-responses.js", "var newSession = sm.createSession(Object.assign(carriedSessionSettings(session), {", 1, "none: a plan approved with a cleared context"],
  ["project-sessions.js", "var newSess = sm.createSession(sessionOpts, ws);", 1, "new_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = newSess.localId;", 1, "new_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = resumed.localId;", 1, "resume_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = msg.id;", 1, "switch_session"],
  ["project-sessions.js", "sm.switchSession(msg.id, ws, hydrateImageRefs);", 1, "switch_session"],
  ["project-sessions.js", "sm.switchSession(session.localId, ws, hydrateImageRefs);", 1, "rewind_execute"],
  ["project-sessions.js", "var forked = sm.createSession(Object.assign({ cliSessionId: result.sessionId }, copyOpts), ws);", 1, "fork_session"],
  ["project-sessions.js", "sm.switchSession(forked.localId, ws, hydrateImageRefs);", 1, "fork_session"],
  ["project-sessions.js", "var forked = sm.resumeSession(result.sessionId, Object.assign({ history: history || [], title: forkTitle, fork: true }, copyOpts), ws);", 1, "fork_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = forked.localId;", 1, "fork_session"],
  ["session-input.js", "var sess = sm.createSession(created);", 1, "moves no page: activate is false"],
  ["session-resume.js", "var session = sm.resumeSession(cliSessionId, Object.assign(resumeOpts, extra), ws);", 1, "resume_session; injected input moves no page"],
  ["sessions.js", "switchSession(localId, targetWs);", 1, "the frame of its caller: createSession"],
  ["sessions.js", "targetWs._clagenticActiveSession = localId;", 1, "the frame of its caller: switchSession"],
  ["sessions.js", "ws._clagenticActiveSession = localId;", 1, "the frame of its caller: switchSession for every page"],
  ["sessions.js", "createSession(user ? { ownerId: user.id } : null, targetWs);", 1, "delete_session, bulk_delete_sessions"],
  ["sessions.js", "if (remaining.length > 0) switchSession(remaining[remaining.length - 1], targetWs);", 1, "delete_session, bulk_delete_sessions"],
  ["sessions.js", "switchSession(existing.localId, targetWs);", 1, "resume_session"],
  ["sessions.js", "if (!(opts && opts.activate === false)) switchSession(localId, targetWs);", 1, "resume_session"],
  ["sessions.js", "createSession();", 1, "the start of the console, before any page"],
];

// The login's own createSession is a sign-in, not a conversation.
function serverFiles() {
  return fs.readdirSync(LIB).filter(function (name) { return /\.js$/.test(name) && !/^(server|users)/.test(name); });
}

test("every place that moves a page is named with the frame that begins the wait", function () {
  var found = {};
  serverFiles().forEach(function (name) {
    fs.readFileSync(path.join(LIB, name), "utf8").split("\n").forEach(function (line) {
      if (!MOVE.test(line) || NOT_A_CALL.test(line)) return;
      var key = name + " | " + line.trim();
      found[key] = (found[key] || 0) + 1;
    });
  });
  var named = {};
  PLACES.forEach(function (row) { named[row[0] + " | " + row[1]] = row[2]; });
  assert.deepEqual(found, named);
});
