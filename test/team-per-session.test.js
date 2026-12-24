"use strict";
// Whose an agent process's error is: a real server
// (lib/server.js), real users and sockets, and reports as an agent's process
// sends them.

var test = require("node:test");
var assert = require("node:assert/strict");
var harness = require("./access-harness");
var team = require("./helpers/team-reports");

var SLUGS = ["errors"];

var H = null;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }, { key: "bob", username: "bob" }],
    projects: SLUGS.map(function (slug) { return { slug: slug, visibility: "public" }; }),
    beforeServer: team.standIns,
  });
});

test.after(async function () {
  if (!H) return;
  await H.stop();
});

var WORKER_ERRORS = [
  { what: "a text", error: "the model could not be set", told: "the model could not be set" },
  { what: "an object instead of a text", error: { toString: 1 }, told: "The agent's process reported an error." },
];

test("an error of an agent's process goes to the pages that have its session on screen", async function (ctx) {
  for (var i = 0; i < WORKER_ERRORS.length; i++) {
    var row = WORKER_ERRORS[i];
    await ctx.test(row.what, async function (sub) {
      var session = team.openSession(H, "errors", "alice", "private");
      var onScreen = await team.page(H, "errors", "alice", session);
      var elsewhere = await team.page(H, "errors", "alice", team.openSession(H, "errors", "alice"));
      var bob = await team.page(H, "errors", "bob");
      var logged = sub.mock.method(console, "warn");

      await team.workerError(H, "errors", session, row.error);
      await harness.settle(200);

      function errors(c) {
        return c.inbox.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.text; });
      }
      assert.deepEqual(errors(bob), []);
      assert.deepEqual(errors(elsewhere), []);
      assert.deepEqual(errors(onScreen), [row.told]);
      var line = logged.mock.calls.map(function (c) { return c.arguments.join(" "); })
        .filter(function (text) { return text.indexOf("worker error") !== -1; });
      assert.equal(line.length, 1, "one log line");
      assert.ok(line[0].indexOf("session=" + session.localId) !== -1 && line[0].indexOf(row.told) !== -1, line[0]);
      [onScreen, elsewhere, bob].forEach(function (c) { c.ws.terminate(); });
    });
  }
});
