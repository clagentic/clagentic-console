"use strict";
// A reported team where each person works under their own Linux account: the
// team's files are that account's, so nothing is read for it in the console's
// own home. A real server in that mode and real sockets.

var test = require("node:test");
var assert = require("node:assert/strict");
var os = require("os");
var harness = require("./access-harness");
var team = require("./helpers/team-reports");

var H = null;
var made = [];

test.before(async function () {
  H = await harness.start({
    osUsers: true,
    users: [{ key: "person", username: "person", linuxUser: os.userInfo().username }],
    projects: [{ slug: "alpha", visibility: "public" }],
    beforeServer: function () {
      team.standIns();
      // Nothing runs as anyone here, so no file's mode needs opening.
      require("../lib/yoke/adapters/worker-access").prepareWorkerAccess = function () {};
    },
  });
});

test.after(async function () {
  if (!H) return;
  team.endTeams(H, made);
  await H.stop();
});

test("nothing of a team folder in the console's own home reaches a page", async function () {
  var session = team.openSession(H, "alpha", "person");
  var files = team.teamFiles(H, "alpha", session, "team-reported");
  files.config({ name: "kept here", description: "kept here", members: [{ agentId: "a1", name: "kept here" }] });
  files.task("1", "kept here");
  files.transcript("a1");
  var person = await team.page(H, "alpha", "person");

  made.push({ slug: "alpha", session: session });
  team.teamCreate(H, "alpha", session, "team-reported");
  await harness.settle(200);
  files.config({ name: "kept here too", members: [{ agentId: "a1", name: "kept here" }] });
  files.task("2", "kept here");
  files.say("a1", "kept here");
  person.send({ type: "team_request_state" });
  await harness.settle(400);

  var states = team.teamTraffic(person);
  assert.equal(states[0] && states[0].team.teamName, "team-reported", "the team is shown by its id");
  assert.deepEqual(states[0].team.members, []);
  assert.equal(JSON.stringify(states).indexOf("kept here"), -1);
});
