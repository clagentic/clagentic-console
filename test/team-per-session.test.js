"use strict";
// Whose an agent team and an agent process's error are: a real server
// (lib/server.js), real users and sockets, and reports as an agent's process
// sends them.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var team = require("./helpers/team-reports");

var SLUGS = ["private-team", "shared-team", "two-teams", "newest", "turned-private", "deleted", "removed", "odd", "tool-id", "errors"];

var H = null;
var made = [];

test.before(async function () {
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }, { key: "bob", username: "bob" }],
    projects: SLUGS.map(function (slug) { return { slug: slug, visibility: "public" }; }),
    beforeServer: team.standIns,
  });
});

test.after(async function () {
  if (!H) return;
  team.endTeams(H, made);
  await H.stop();
});

// A session with a team whose files are there: one member, one task.
function makeTeam(slug, ownerKey, visibility, teamId) {
  var session = team.openSession(H, slug, ownerKey, visibility);
  var files = team.teamFiles(H, slug, session, teamId);
  files.config({ name: teamId + " name", members: [{ agentId: "a1" }] });
  files.task("1", teamId + " first task");
  files.transcript("a1");
  return {
    slug: slug,
    session: session,
    files: files,
    create: function () {
      made.push({ slug: slug, session: session });
      team.teamCreate(H, slug, session, teamId);
      return harness.settle(200);
    },
    change: async function () {
      files.config({ name: teamId + " name", members: [{ agentId: "a1" }, { agentId: "a2" }] });
      files.task("2", teamId + " second task");
      files.say("a1", teamId + " message");
      await harness.settle(300);
    },
    remove: function () {
      team.teamDelete(H, slug, session);
      return harness.settle(200);
    },
  };
}

function names(c) {
  return team.teamTraffic(c).filter(function (m) { return m.type === "team_state"; })
    .map(function (m) { return m.team.teamName; });
}

test("a private session's team reaches the people who may read the session", async function () {
  var t = makeTeam("private-team", "alice", "private", "team-own");
  var alice = await team.page(H, t.slug, "alice", t.session);
  var bob = await team.page(H, t.slug, "bob");

  await t.create();
  await t.change();
  bob.send({ type: "team_request_state" });
  await harness.settle(200);

  ["team_state", "team_member_update", "team_task_update", "team_message"].forEach(function (type) {
    assert.ok(team.typesOf(alice).indexOf(type) !== -1, "the owner gets " + type);
  });
  assert.deepEqual(team.typesOf(bob), [], "the other person gets nothing");
});

test("a shared session's team reaches both people, whatever is on screen", async function () {
  var t = makeTeam("shared-team", "alice", "shared", "team-both");
  var alice = await team.page(H, t.slug, "alice", t.session);
  var bob = await team.page(H, t.slug, "bob", team.openSession(H, t.slug, "bob"));

  await t.create();

  assert.deepEqual(names(alice), ["team-both name"]);
  assert.deepEqual(names(bob), ["team-both name"]);
});

test("a team made, changed or deleted in one session leaves the others alone", async function () {
  var mine = makeTeam("two-teams", "alice", "private", "team-mine");
  var theirs = makeTeam("two-teams", "bob", "private", "team-theirs");
  var alice = await team.page(H, mine.slug, "alice", mine.session);

  await mine.create();
  await theirs.create();
  await theirs.change();
  await theirs.remove();
  await mine.change();
  alice.inbox.push({ type: "asked" });
  alice.send({ type: "team_request_state" });
  await harness.settle(200);

  assert.deepEqual(names(alice), ["team-mine name", "team-mine name"]);
  assert.ok(team.typesOf(alice).indexOf("team_task_update") !== -1, "its updates go on");
  assert.equal(team.typesOf(alice).indexOf("team_gone"), -1);
  assert.equal(JSON.stringify(alice.inbox).indexOf("team-theirs"), -1);
});

test("a page is told of the newest team it may read, then of the one before it", async function () {
  var older = makeTeam("newest", "alice", "shared", "team-older");
  var newer = makeTeam("newest", "bob", "shared", "team-newer");
  var alice = await team.page(H, older.slug, "alice");
  await older.create();
  await newer.create();

  alice.inbox.length = 0;
  await older.change();
  assert.deepEqual(team.typesOf(alice), [], "nothing of the older one");

  await newer.change();
  assert.ok(team.typesOf(alice).indexOf("team_task_update") !== -1);

  alice.inbox.length = 0;
  await newer.remove();
  assert.deepEqual(team.typesOf(alice), ["team_state"]);
  assert.deepEqual(names(alice), ["team-older name"]);

  alice.inbox.length = 0;
  await older.remove();
  assert.deepEqual(team.typesOf(alice), ["team_gone"]);
});

test("a team whose session becomes private stops reaching the other person", async function () {
  var t = makeTeam("turned-private", "alice", "shared", "team-closing");
  var bob = await team.page(H, t.slug, "bob");
  await t.create();
  assert.deepEqual(names(bob), ["team-closing name"]);

  team.contextOf(H, t.slug).sm.setSessionVisibility(t.session.localId, "private");
  bob.inbox.length = 0;
  await t.change();

  assert.deepEqual(team.typesOf(bob), ["team_gone"]);
});

test("the team of a deleted session ends at the next liveness check", async function (ctx) {
  var t = makeTeam("deleted", "alice", "shared", "team-orphan");
  var bob = await team.page(H, t.slug, "bob");
  var timers = team.livenessTimers();
  ctx.after(timers.restore);
  var watchers = team.fileWatchers();
  await t.create();
  assert.equal(timers.count(), 1);
  assert.ok(team.fileWatchers() > watchers);

  team.contextOf(H, t.slug).sm.deleteSession(t.session.localId);
  timers.check();
  await harness.settle(200);

  assert.equal(timers.count(), 0, "no timer is left");
  assert.equal(team.fileWatchers(), watchers, "no watcher is left");
  assert.equal(team.typesOf(bob).pop(), "team_gone");
});

test("removing a project releases its teams' watchers and timers", async function (ctx) {
  var t = makeTeam("removed", "alice", "shared", "team-removed");
  var project = team.contextOf(H, t.slug);
  var timers = team.livenessTimers();
  ctx.after(timers.restore);
  var realWatch = fs.watch;
  var open = new Set();
  ctx.mock.method(fs, "watch", function (file) {
    var watcher = realWatch.apply(fs, arguments);
    if (String(file).indexOf("team-removed") !== -1 || String(file).endsWith(".jsonl")) {
      var close = watcher.close;
      open.add(watcher);
      watcher.close = function () { open.delete(watcher); return close.apply(watcher, arguments); };
    }
    return watcher;
  });
  team.teamCreate(H, t.slug, t.session, "team-removed");
  // Whatever the removal leaves is ended here, so it cannot keep the process up.
  ctx.after(function () { team.report(H, t.slug, t.session, { yokeType: "tool_executing", toolId: "done", toolName: "TeamDelete", input: {} }, project); });
  await harness.settle(200);
  assert.equal(timers.count(), 1);
  assert.equal(open.size, 3, "its config, task folder and transcript are watched");

  H.relay.removeProject(t.slug);
  await harness.settle(200);

  assert.equal(timers.count(), 0, "no timer is left");
  assert.equal(open.size, 0, "no watcher is left");
});

var ODD_MEMBERS = [
  { what: "the id __proto__", odd: { agentId: "__proto__" }, shown: true },
  { what: "the id constructor", odd: { id: "constructor" }, shown: true },
  { what: "the id ../x", odd: "../x", shown: true },
  { what: "an id that names a way out of the folder", odd: { agentId: "x/../../outside" }, shown: true },
  { what: "a null", odd: null },
  { what: "a number", odd: 7 },
  { what: "an object without an id", odd: { name: "nobody" } },
  { what: "a members value that is no list", list: { a1: true } },
];

test("an odd member of a team", async function (ctx) {
  for (var i = 0; i < ODD_MEMBERS.length; i++) {
    var row = ODD_MEMBERS[i];
    await ctx.test(row.what, async function (sub) {
      var session = team.openSession(H, "odd", "alice");
      var files = team.teamFiles(H, "odd", session, "team-odd-" + ODD_MEMBERS.indexOf(row));
      var members = row.list || [row.odd, { agentId: "a1" }];
      files.config({ members: members });
      ["a1", "__proto__", "constructor"].forEach(files.transcript);
      var opened = [];
      var realWatch = fs.watch;
      sub.mock.method(fs, "watch", function (file) {
        if (String(file).endsWith(".jsonl")) opened.push(String(file));
        return realWatch.apply(fs, arguments);
      });
      var alice = await team.page(H, "odd", "alice");
      var timers = team.livenessTimers();
      sub.after(timers.restore);
      var watchers = team.fileWatchers();

      made.push({ slug: "odd", session: session });
      team.teamCreate(H, "odd", session, "team-odd-" + i);
      await harness.settle(200);
      var state = alice.inbox.filter(function (m) { return m.type === "team_state"; }).pop();
      assert.ok(state, "the team is shown");
      var shown = state.team.members;
      assert.ok(Array.isArray(shown), "as a list");
      if (!row.list) assert.equal(shown.length, row.shown ? 2 : 1, "with the members that can be shown");

      // Reloaded: the same members and one more, then checked for liveness twice.
      if (!row.list) files.config({ members: members.concat([{ agentId: "a3" }]) });
      await harness.settle(200);
      assert.doesNotThrow(timers.check);
      await harness.settle(100);
      alice.inbox.length = 0;
      timers.check();
      await harness.settle(100);
      assert.deepEqual(team.typesOf(alice), [], "an unchanged status is not told again");

      opened.forEach(function (file) { assert.equal(path.dirname(file), files.transcripts); });
      team.teamDelete(H, "odd", session);
      await harness.settle(100);
      assert.equal(team.fileWatchers(), watchers, "every watcher is released");
      alice.ws.terminate();
    });
  }
});

test("a tool id __proto__ makes one team, once", async function () {
  var session = team.openSession(H, "tool-id", "alice");
  var alice = await team.page(H, "tool-id", "alice");
  made.push({ slug: "tool-id", session: session });

  team.teamCreate(H, "tool-id", session, "team-proto", "__proto__");
  team.report(H, "tool-id", session, { yokeType: "tool_result", toolId: "__proto__", content: "Created team team-again" });
  await harness.settle(200);

  assert.deepEqual(names(alice), ["team-proto"]);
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
