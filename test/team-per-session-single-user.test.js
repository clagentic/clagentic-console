"use strict";
// A console with one user: a team and an error of the session on screen, seen
// by that user's page. A real server and socket.

var test = require("node:test");
var assert = require("node:assert/strict");
var harness = require("./access-harness");
var team = require("./helpers/team-reports");

var H = null;
var made = [];

test.before(async function () {
  H = await harness.start({
    users: [{ key: "owner", username: "owner" }],
    projects: [{ slug: "alpha", visibility: "public" }],
    beforeServer: team.standIns,
  });
});

test.after(async function () {
  if (!H) return;
  team.endTeams(H, made);
  await H.stop();
});

test("a team is made, changed and deleted, and a worker error shows", async function () {
  var session = team.openSession(H, "alpha", "owner");
  var files = team.teamFiles(H, "alpha", session, "team-solo");
  files.config({ name: "solo", members: [{ agentId: "a1" }] });
  files.task("1", "first");
  files.transcript("a1");
  var owner = await team.page(H, "alpha", "owner", session);

  made.push({ slug: "alpha", session: session });
  team.teamCreate(H, "alpha", session, "team-solo");
  await harness.settle(200);
  files.config({ name: "solo", members: [{ agentId: "a1" }, { agentId: "a2" }] });
  files.task("2", "second");
  files.say("a1", "hello");
  await harness.settle(300);
  team.teamDelete(H, "alpha", session);
  await team.workerError(H, "alpha", session, "no such model");
  await harness.settle(200);

  var types = team.typesOf(owner);
  ["team_state", "team_member_update", "team_task_update", "team_message"].forEach(function (type) {
    assert.ok(types.indexOf(type) !== -1, "gets " + type);
  });
  assert.equal(types[types.length - 1], "team_gone");
  assert.deepEqual(owner.inbox.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.text; }), ["no such model"]);
});

var ENDED = [
  { name: "its config file is there, so the files decide", config: true, shown: [] },
  { name: "its config file was never there", config: false, shown: ["team_gone"] },
];

test("a minute after the query of a team in a console that reads its files", async function (t) {
  for (var row of ENDED) {
    await t.test(row.name, async function (t) {
      var now = Date.now();
      t.mock.method(Date, "now", function () { return now; });
      var timers = team.livenessTimers();
      var session = team.openSession(H, "alpha", "owner");
      try {
        var id = row.config ? "team-kept" : "team-unwritten";
        if (row.config) team.teamFiles(H, "alpha", session, id).config({ name: id, members: [] });
        var owner = await team.page(H, "alpha", "owner", session);
        made.push({ slug: "alpha", session: session });
        team.teamCreate(H, "alpha", session, id);
        await harness.settle(100);
        owner.inbox.length = 0;
        now += 61000;
        timers.check();
        await harness.settle(100);
        assert.deepEqual(team.typesOf(owner), row.shown);
      } finally {
        team.teamDelete(H, "alpha", session);
        timers.restore();
      }
    });
  }
});
