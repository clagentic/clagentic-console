"use strict";

// Who may send which loop message, and whose loop it may touch, through a real
// server, real sign-ins and sockets.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");

var server, engine, betaEngine, ctx, alice, bob, carol, erin, rootUser;
var removedProjects = [];

function allowed() { return { scheduledTasks: true }; }

test.before(async function () {
  server = await harness.start({
    users: [
      { key: "alice", username: "alice", permissions: allowed() },
      { key: "bob", username: "bob", permissions: allowed() },
      { key: "carol", username: "carol", permissions: { scheduledTasks: false } },
      { key: "erin", username: "erin", permissions: { scheduledTasks: true, sessionDelete: true } },
      { key: "root", username: "root", role: "admin", permissions: allowed() },
    ],
    projects: [{ slug: "alpha", ownerKey: "erin", visibility: "public" }, { slug: "beta", ownerKey: "erin", visibility: "public" }],
    beforeServer: function () {
      var mod = require("../lib/project-loop");
      var attach = mod.attachLoop;
      mod.attachLoop = function (c) { var made = attach(c); if (c.slug === "alpha" && !engine) engine = made; if (c.slug === "beta") betaEngine = made; return made; };
    },
    serverOpts: { onRemoveProject: function (slug) { removedProjects.push(slug); return { ok: true }; } },
  });
  server.relay.forEachProject(function (c, slug) { if (slug === "alpha") ctx = c; });
  alice = await server.connect("alpha", "alice");
  bob = await server.connect("alpha", "bob");
  carol = await server.connect("alpha", "carol");
  erin = await server.connect("alpha", "erin");
  rootUser = await server.connect("alpha", "root");
  await harness.settle(200);
});

test.after(async function () {
  if (server) await server.stop();
});

function loopDirOf(id) {
  return path.join(server.dirs.alpha, ".claude", "loops", id);
}

// A schedule of Alice's with its files, and nothing else in the registry.
function seed() {
  engine.loopRegistry.getAll().slice().forEach(function (r) { engine.loopRegistry.remove(r.id); });
  var record = engine.importSchedule({ name: "Alice nightly", task: "x", cron: "0 3 * * *", enabled: true, personId: server.people.alice.id });
  fs.mkdirSync(loopDirOf(record.id), { recursive: true });
  fs.writeFileSync(path.join(loopDirOf(record.id), "PROMPT.md"), "the prompt of alice\n");
  return record.id;
}

function setState(over) {
  var state = engine.loopState;
  Object.assign(state, {
    active: false, phase: "idle", loopId: null, loopFilesId: null, personId: null, wizardData: null,
    pendingUserMessages: [], craftingSessionId: null, currentSessionId: null, stopping: false,
    activeRegistryId: null,
  }, over);
}

function snapshot(id) {
  var state = Object.assign({}, engine.loopState);
  delete state.starterWs;
  var dir = loopDirOf(id);
  return JSON.stringify({
    state: state,
    records: engine.loopRegistry.getAll(),
    folders: fs.readdirSync(path.join(server.dirs.alpha, ".claude", "loops")).sort(),
    files: fs.existsSync(dir) ? fs.readdirSync(dir).sort().map(function (n) { return [n, fs.readFileSync(path.join(dir, n), "utf8")]; }) : null,
  });
}

var NOT_PERMITTED = "Scheduled tasks access is not permitted";
var running = function (id) { return { active: true, phase: "executing", loopId: id, personId: server.people.alice.id, pendingUserMessages: [{ id: "m1", text: "queued by alice", ts: 1, from: server.people.alice.id, fromName: "alice" }] }; };
var draft = function (id) { return { phase: "approval", loopId: id, personId: server.people.alice.id, wizardData: { name: "draft" } }; };

// One row for each message the module handles: the state it would act in, and
// what is sent. A type without a row fails the first test.
var TYPES = {
  loop_start: { state: draft },
  loop_stop: { state: running },
  loop_message: { state: running, msg: { text: "from carol" } },
  loop_message_remove: { state: running, msg: { id: "m1" } },
  ralph_wizard_complete: { msg: { formId: "f", data: { name: "new", task: "t", mode: "own", promptText: "p", judgeText: "j" } } },
  ralph_wizard_cancel: { state: draft },
  ralph_cancel_crafting: { state: draft },
  ralph_preview_files: { state: draft },
  loop_registry_files: { msg: function (id) { return { id: id }; } },
  loop_registry_save_files: { msg: function (id) { return { id: id, prompt: "from carol" }; } },
  schedule_create: { msg: { formId: "f", data: { name: "more", cron: "0 4 * * *" } } },
  loop_registry_list: {},
  loop_registry_update: { msg: function (id) { return { id: id, formId: "f", data: { name: "renamed" } }; } },
  loop_registry_rename: { msg: function (id) { return { id: id, name: "renamed" }; } },
  loop_registry_remove: { msg: function (id) { return { id: id }; } },
  loop_registry_convert: { msg: function (id) { return { id: id }; } },
  delete_loop_group: { msg: function (id) { return { loopId: id }; } },
  loop_registry_toggle: { msg: function (id) { return { id: id }; } },
  loop_registry_rerun: { msg: function (id) { return { id: id }; } },
};
var FORMS = ["schedule_create", "loop_registry_update", "ralph_wizard_complete"];
var HUB_LISTS = ["hub_schedules_list", "hub_recent_sessions_list"];
// How long a message that has to arrive is waited for.
var ARRIVES_MS = 5000;
// What a loop message can be answered with; a page is sent other things too.
var ANSWERS = /^(error|loop_|ralph_|schedule_|hub_)/;
function answers(person) {
  return person.inbox.map(function (m) { return m.type; }).filter(function (t) { return ANSWERS.test(t); });
}

test("every message the loop module handles has a row or is a hub list", function () {
  assert.deepEqual(Object.keys(engine.messageHandlers).sort(), Object.keys(TYPES).concat(HUB_LISTS).sort());
});

// Resolves once these pages have everything the project sent before now, so a
// late message is not taken for the answer to what is sent next.
var barriers = 0;
function arrived(pages) {
  var type = "probe_" + (++barriers);
  ctx.send({ type: type });
  return Promise.all(pages.map(function (p) { return p.waitFor(function (m) { return m.type === type; }); }));
}

async function refusedRow(type, row, person) {
  var id = seed();
  setState(row.state ? row.state(id) : {});
  var msg = typeof row.msg === "function" ? row.msg(id) : row.msg;
  await arrived([person, alice]);
  var before = snapshot(id);
  person.inbox.length = 0;
  alice.inbox.length = 0;
  person.send(Object.assign({ type: type }, msg));
  await person.waitFor(function (m) { return m.type === "error" && m.text === NOT_PERMITTED; }, 1500);
  if (FORMS.indexOf(type) !== -1) await person.waitFor(function (m) { return m.type === "loop_form_result"; }, ARRIVES_MS);
  await harness.settle(100);
  assert.equal(snapshot(id), before, "nothing changed");
  assert.deepEqual(answers(person), FORMS.indexOf(type) === -1 ? ["error"] : ["error", "loop_form_result"]);
  assert.deepEqual(answers(alice), [], "others are sent nothing");
}

test("a member without the permission changes nothing and is told", async function (t) {
  for (var type of Object.keys(TYPES)) {
    await t.test(type, function () { return refusedRow(type, TYPES[type], carol); });
  }
});

test("a message added to the module is refused without the permission", async function () {
  var ran = false;
  engine.messageHandlers.loop_added_later = function () { ran = true; return true; };
  try {
    await refusedRow("loop_added_later", {}, carol);
    assert.equal(ran, false);
  } finally {
    delete engine.messageHandlers.loop_added_later;
  }
});

test("the hub lists need no permission", async function () {
  for (var pair of [["hub_schedules_list", "hub_schedules"], ["hub_recent_sessions_list", "hub_recent_sessions"]]) {
    carol.inbox.length = 0;
    carol.send({ type: pair[0] });
    await carol.waitFor(function (m) { return m.type === pair[1]; });
  }
});

var NOT_THEIRS = "Only the loop's own person, the project's owner or an administrator can do this.";

function recordOf(id) { return engine.loopRegistry.getById(id); }

// What only the loop's person, the project's owner and an administrator may do.
var THEIRS = [
  { name: "loop_registry_remove", send: function (id) { return { type: "loop_registry_remove", id: id }; }, done: function (id) { return !recordOf(id); } },
  { name: "loop_registry_rename", send: function (id) { return { type: "loop_registry_rename", id: id, name: "renamed" }; }, done: function (id) { return recordOf(id).name === "renamed"; } },
  { name: "loop_registry_update of the name", send: function (id) { return { type: "loop_registry_update", id: id, data: { name: "renamed" } }; }, done: function (id) { return recordOf(id).name === "renamed"; } },
  { name: "loop_registry_update of the colour while pausing", send: function (id) { return { type: "loop_registry_update", id: id, data: { enabled: false, color: "#ff0000" } }; }, done: function (id) { return recordOf(id).enabled === false; } },
  { name: "delete_loop_group", send: function (id) { return { type: "delete_loop_group", loopId: id }; }, done: function (id) { return !recordOf(id); } },
  { name: "ralph_wizard_cancel", state: draft, send: function () { return { type: "ralph_wizard_cancel" }; }, done: function () { return engine.loopState.phase === "idle"; } },
  { name: "ralph_cancel_crafting", state: draft, send: function () { return { type: "ralph_cancel_crafting" }; }, done: function () { return engine.loopState.phase === "idle"; } },
];

test("another member with the permission is refused what is the loop's person's", async function (t) {
  for (var row of THEIRS) {
    await t.test(row.name, async function () {
      var id = seed();
      setState(row.state ? row.state(id) : {});
      var before = snapshot(id);
      bob.inbox.length = 0;
      bob.send(row.send(id));
      await bob.waitFor(function (m) { return m.type === "loop_registry_error" && m.text === NOT_THEIRS; }, 1500);
      await harness.settle(100);
      assert.equal(snapshot(id), before, "nothing changed");
    });
  }
});

test("the loop's person, the project's owner and an administrator do it", async function (t) {
  for (var row of THEIRS) {
    for (var who of [["its person", alice], ["the owner", erin], ["an administrator", rootUser]]) {
      await t.test(row.name + " by " + who[0], async function () {
        var id = seed();
        setState(row.state ? row.state(id) : {});
        who[1].send(row.send(id));
        await harness.settle(150);
        assert.ok(row.done(id));
      });
    }
  }
});

var PAUSES = [
  { name: "loop_registry_toggle", send: function (id) { return { type: "loop_registry_toggle", id: id }; } },
  { name: "loop_registry_update", send: function (id) { return { type: "loop_registry_update", id: id, data: { enabled: false } }; } },
];

test("another member pauses a schedule, which stays its person's", async function (t) {
  for (var row of PAUSES) {
    await t.test(row.name, async function () {
      var id = seed();
      setState({});
      bob.send(row.send(id));
      await harness.settle(150);
      assert.equal(recordOf(id).enabled, false);
      assert.equal(recordOf(id).personId, server.people.alice.id);
      assert.equal(recordOf(id).pausedBy, "bob");
      alice.send({ type: "loop_registry_toggle", id: id });
      await harness.settle(150);
      assert.equal(recordOf(id).enabled, true);
      assert.equal(recordOf(id).personId, server.people.alice.id);
      assert.equal(recordOf(id).pausedBy, null);
    });
  }
});

test("another member stops a running loop, and it says who did", async function () {
  var id = seed();
  setState(running(id));
  alice.inbox.length = 0;
  bob.send({ type: "loop_stop" });
  await alice.waitFor(function (m) { return m.type === "toast" && m.message === "bob stopped the loop."; }, 1500);
  assert.equal(engine.loopState.stopping, true);
  assert.equal(recordOf(id).stoppedBy, "bob");
  assert.equal(recordOf(id).personId, server.people.alice.id);
  setState({});
});

function groupSession(id, ownerKey, visibility) {
  var session = ctx.sm.createSessionRaw({ ownerId: server.people[ownerKey].id });
  session.sessionVisibility = visibility;
  session.title = ownerKey + " " + visibility;
  session.loop = { active: false, loopId: id, role: "coder", iteration: 1 };
  return session.localId;
}

test("a group with a private session is refused to another member", async function () {
  var id = seed();
  setState({});
  var own = groupSession(id, "alice", "private");
  var before = snapshot(id);
  bob.send({ type: "delete_loop_group", loopId: id });
  await harness.settle(150);
  assert.ok(ctx.sm.sessions.has(own));
  assert.equal(snapshot(id), before);
});

test("the owner deletes the sessions of a group the owner may read, and the record stays for the others", async function () {
  var id = seed();
  setState({});
  var shared = groupSession(id, "alice", "shared");
  var own = groupSession(id, "alice", "private");
  alice.inbox.length = 0;
  erin.inbox.length = 0;
  erin.send({ type: "delete_loop_group", loopId: id });
  await erin.waitFor(function (m) { return m.type === "toast" && /^1 session of this loop stays/.test(m.message); }, 1500);
  await harness.settle(150);
  assert.equal(ctx.sm.sessions.has(shared), false);
  assert.equal(ctx.sm.sessions.has(own), true);
  assert.ok(recordOf(id));
  alice.inbox.filter(function (m) { return m.type === "session_deleted"; }).forEach(function (m) {
    assert.equal(m.ids.indexOf(own), -1);
  });
});

test("something that is no loop id takes no session with it", async function () {
  var stray = groupSession("not a loop", "alice", "shared");
  erin.send({ type: "delete_loop_group", loopId: "not a loop" });
  await harness.settle(150);
  assert.ok(ctx.sm.sessions.has(stray));
});

// A group that stays says why, and names the schedule as a way out only where
// there is one the asker may remove.
var NO_DELETE = "you have no permission to delete sessions.";
var PRIVATE = "it is private to another person.";
var WAY_OUT = " You can still pause or remove its schedule.";
var ONE_STAYS = "1 session of this loop stays, and so does the loop: ";
var STAYS = [
  { name: "the loop's person without the permission to delete sessions", who: function () { return alice; }, visibility: "private", text: ONE_STAYS + NO_DELETE + WAY_OUT },
  { name: "the same, for a loop without a schedule", who: function () { return alice; }, visibility: "private", noRecord: true, text: ONE_STAYS + NO_DELETE },
  { name: "the owner, who may delete sessions but not read this one", who: function () { return erin; }, visibility: "private", text: ONE_STAYS + PRIVATE + WAY_OUT },
];

test("a group whose sessions stay says why", async function (t) {
  for (var row of STAYS) {
    await t.test(row.name, async function () {
      var id = seed();
      setState({});
      var own = groupSession(id, "alice", row.visibility);
      if (row.noRecord) engine.loopRegistry.remove(id);
      var who = row.who();
      who.inbox.length = 0;
      who.send({ type: "delete_loop_group", loopId: id });
      var told = await who.waitFor(function (m) { return m.type === "toast"; }, 1500);
      assert.equal(told.message, row.text);
      assert.ok(ctx.sm.sessions.has(own));
    });
  }
});

test("the loop's person who may not delete its sessions still pauses and removes the schedule", async function () {
  var id = seed();
  setState({});
  var own = groupSession(id, "alice", "private");
  alice.send({ type: "loop_registry_toggle", id: id });
  await harness.settle(150);
  assert.equal(recordOf(id).enabled, false);
  alice.send({ type: "loop_registry_remove", id: id });
  await harness.settle(150);
  assert.equal(recordOf(id), null);
  assert.ok(ctx.sm.sessions.has(own));
});

function queueArrives(person) {
  return person.waitFor(function (m) { return m.type === "loop_pending_messages" && m.messages.length > 0; }, ARRIVES_MS);
}

function queueOf(person) {
  var sent = person.inbox.filter(function (m) { return m.type === "loop_pending_messages"; });
  return sent.length ? sent[sent.length - 1].messages : null;
}

test("queued texts go to who may read the loop's session, the number to everybody else", async function () {
  var id = seed();
  var own = groupSession(id, "alice", "private");
  setState(Object.assign(running(id), { pendingUserMessages: [], currentSessionId: own }));
  [alice, bob, carol, erin].forEach(function (p) { p.inbox.length = 0; });
  alice.send({ type: "loop_message", text: "secret of alice" });
  await Promise.all([alice, bob, carol, erin].map(queueArrives));
  await harness.settle(200);
  assert.deepEqual(queueOf(alice).map(function (m) { return m.text; }), ["secret of alice"]);
  for (var other of [bob, carol, erin]) assert.deepEqual(queueOf(other), [{ hidden: true }]);
  var late = await server.connect("alpha", "carol");
  await late.waitFor(function (m) { return m.type === "loop_pending_messages"; });
  assert.deepEqual(queueOf(late), [{ hidden: true }]);

  var queued = engine.loopState.pendingUserMessages[0].id;
  bob.send({ type: "loop_message_remove", id: queued });
  await bob.waitFor(function (m) { return m.type === "loop_message_error" && /^Only who wrote/.test(m.text); }, 1500);
  assert.equal(engine.loopState.pendingUserMessages.length, 1);
  erin.send({ type: "loop_message_remove", id: queued });
  await harness.settle(150);
  assert.equal(engine.loopState.pendingUserMessages.length, 0);
  setState({});
});

test("who wrote a queued text reads and removes it", async function () {
  var id = seed();
  var own = groupSession(id, "alice", "private");
  setState(Object.assign(running(id), { pendingUserMessages: [], currentSessionId: own }));
  bob.inbox.length = 0;
  bob.send({ type: "loop_message", text: "from bob" });
  await queueArrives(bob);
  assert.deepEqual(queueOf(bob).map(function (m) { return [m.text, m.removable]; }), [["from bob", true]]);
  bob.send({ type: "loop_message_remove", id: engine.loopState.pendingUserMessages[0].id });
  await harness.settle(150);
  assert.equal(engine.loopState.pendingUserMessages.length, 0);
  setState({});
});

// Each way of making another's loop one's own, by Bob, on Alice's.
var TAKEOVERS = [
  { name: "loop_registry_update", send: function (id) { return { type: "loop_registry_update", id: id, data: { cron: "0 5 * * *" } }; } },
  { name: "loop_registry_save_files", send: function (id) { return { type: "loop_registry_save_files", id: id, prompt: "from bob" }; } },
  { name: "loop_registry_convert", send: function (id) { return { type: "loop_registry_convert", id: id }; } },
  { name: "loop_registry_toggle on", before: function (id) { engine.loopRegistry.toggleEnabled(id); }, send: function (id) { return { type: "loop_registry_toggle", id: id }; } },
  // The project folder is no git repository, so neither run gets as far as a session.
  { name: "loop_start", state: draft, send: function () { return { type: "loop_start" }; } },
  { name: "loop_registry_rerun", send: function (id) { return { type: "loop_registry_rerun", id: id }; } },
];

function assertTaken(record) {
  assert.equal(record.personId, server.people.bob.id);
  assert.equal(record.madeBy, "alice");
  assert.equal(record.takenBy, "bob");
  assert.ok(record.takenAt > 0);
}

test("a loop taken over keeps who made it, and who took it and when", async function (t) {
  for (var row of TAKEOVERS) {
    await t.test(row.name, async function () {
      var id = seed();
      setState(row.state ? row.state(id) : {});
      if (row.before) row.before(id);
      alice.inbox.length = 0;
      bob.send(row.send(id));
      // The list that names who took it over; an earlier one may come first.
      function listedIn(m) { return m.records.filter(function (r) { return r.id === id; })[0]; }
      var listed = await alice.waitFor(function (m) {
        return m.type === "loop_registry_updated" && !!listedIn(m) && listedIn(m).takenBy === "bob";
      }, ARRIVES_MS);
      await harness.settle(150);
      assertTaken(recordOf(id));
      engine.loopRegistry.load();
      assertTaken(recordOf(id));
      assertTaken(listedIn(listed));
    });
  }
});

test("a schedule moved by another member keeps who made it and says who took it over", async function () {
  var id = seed();
  setState({});
  bob.send({ type: "schedule_move", recordId: id, fromSlug: "alpha", toSlug: "beta" });
  await bob.waitFor(function (m) { return m.type === "schedule_move_result" && m.ok; }, 1500);
  var moved;
  server.relay.forEachProject(function (c, slug) { if (slug === "beta") moved = c.getSchedules()[0]; });
  assertTaken(moved);
});

test("a loop made through the console says who made it", async function () {
  seed();
  setState({});
  bob.send({ type: "schedule_create", formId: "f", data: { name: "of bob", cron: "0 4 * * *" } });
  await harness.settle(150);
  var made = engine.loopRegistry.getAll().filter(function (r) { return r.name === "of bob"; })[0];
  assert.equal(made.madeBy, "bob");
  assert.equal(made.takenBy, undefined);
});

// The loop module alone, with the console's own rights: os-users mode needs a
// second account for anything that reads a loop's files, and these read none.
function bareEngine(osUsers, noRights, prepare) {
  var noop = function () {};
  var said = [];
  var repo = fs.mkdtempSync(path.join(server.home, "bare-"));
  if (prepare) prepare(repo);
  var made = require("../lib/project-loop").attachLoop({
    cwd: repo, slug: "alpha", osUsers: osUsers,
    rights: noRights ? null : require("../lib/rights").createRights({
      users: require("../lib/users"), osUsers: osUsers, projects: new Map(),
      projectAccess: { resolve: function () { return { visibility: "public", ownerId: server.people.erin.id }; } },
    }),
    sm: { sessions: new Map(), setResolveLoopInfo: noop, saveSessionFile: noop, broadcastSessionList: noop },
    sdk: {}, send: function (m) { said.push(m); }, sendTo: function (ws, m) { said.push(m); }, sendToSession: noop, pushModule: null,
    getHubSchedules: function () { return []; }, getStatus: noop,
    getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop, hydrateImageRefs: noop,
  });
  made.stopTimer();
  made.said = said;
  made.repo = repo;
  return made;
}

test("in os-users mode too, stopping and pausing leave a loop with its person and removing is refused", async function (t) {
  var asBob = { readyState: 1, _clagenticUser: { id: server.people.bob.id, username: "bob", displayName: "bob" } };
  var rows = PAUSES.concat({ name: "loop_stop", send: function () { return { type: "loop_stop" }; } });
  for (var row of rows) {
    await t.test(row.name, function () {
      var made = bareEngine(true);
      var record = made.importSchedule({ name: "n", cron: "0 3 * * *", enabled: true, personId: server.people.alice.id });
      if (row.name === "loop_stop") Object.assign(made.loopState, { active: true, phase: "executing", loopId: record.id, personId: server.people.alice.id });
      made.handleLoopMessage(asBob, row.send(record.id));
      made.handleLoopMessage(asBob, { type: "loop_registry_remove", id: record.id });
      var after = made.loopRegistry.getById(record.id);
      assert.equal(after.personId, server.people.alice.id);
      assert.equal(row.name === "loop_stop" ? after.stoppedBy : after.pausedBy, "bob");
      assert.equal(after.takenBy, undefined);
      made.loopState.active = false;
    });
  }
});

test("the one user of a console does as before, and nothing names anybody", function () {
  var made = bareEngine(false);
  var record = made.importSchedule({ name: "n", cron: "0 3 * * *", enabled: true });
  made.handleLoopMessage({ readyState: 1 }, { type: "loop_registry_toggle", id: record.id });
  made.handleLoopMessage({ readyState: 1 }, { type: "loop_registry_rename", id: record.id, name: "renamed" });
  assert.deepEqual(["name", "madeBy", "takenBy", "pausedBy"].map(function (k) { return made.loopRegistry.getById(record.id)[k]; }), ["renamed", undefined, undefined, undefined]);
  made.handleLoopMessage({ readyState: 1 }, { type: "loop_registry_remove", id: record.id });
  assert.equal(made.loopRegistry.getById(record.id), null);
});

test("the page asks before a loop becomes the reader's, and names its people", async function () {
  var { store } = await import("../lib/public/modules/store.js");
  var people = await import("../lib/public/modules/loop-people.js");
  var asked = [];
  var had = globalThis.window;
  globalThis.window = { confirm: function (text) { asked.push(text); return false; } };
  try {
    store.set({ myUserId: "me" });
    assert.equal(people.confirmTakeover({ personId: "me" }), true);
    assert.equal(people.confirmTakeover({}), true);
    assert.deepEqual(asked, []);
    assert.equal(people.confirmTakeover({ personId: "another" }), false);
    assert.deepEqual(asked, [people.TAKEOVER_QUESTION]);
    assert.match(people.loopPeopleText({ madeBy: "a", takenBy: "b", takenAt: 1, pausedBy: "c", stoppedBy: "d" }), /^Made by a · Taken over by b on .+ · Paused by c · Stopped by d$/);
    assert.equal(people.loopPeopleText({}), "");
    assert.equal(people.loopPeopleText({ pausedBy: "c", enabled: true }), "", "a schedule that is on names nobody as pausing it");
  } finally {
    globalThis.window = had;
    store.set({ myUserId: null });
  }
});

test("a connection with a user record is refused where there are no rights to ask", function () {
  var made = bareEngine(false, true);
  var record = made.importSchedule({ name: "n", cron: "0 3 * * *", enabled: true, personId: server.people.alice.id });
  Object.assign(made.loopState, { active: true, phase: "executing", loopId: record.id, personId: server.people.alice.id, pendingUserMessages: [{ id: "m1", text: "queued", from: server.people.alice.id }] });
  var ws = { readyState: 1, _clagenticUser: { id: server.people.alice.id, username: "alice" } };
  made.said.length = 0;
  made.handleLoopMessage(ws, { type: "loop_registry_remove", id: record.id });
  assert.deepEqual(made.said.map(function (m) { return m.text; }), [NOT_PERMITTED]);
  assert.ok(made.loopRegistry.getById(record.id));
  made.said.length = 0;
  made.sendConnectionState(ws);
  var got = made.said.filter(function (m) { return m.type === "loop_pending_messages"; });
  assert.deepEqual(got[0].messages, [{ hidden: true }]);
  made.loopState.active = false;

  var session = { localId: 1 };
  var service = require("../lib/scheduled-input/service").createScheduledInputService({
    dir: fs.mkdtempSync(path.join(server.home, "no-rights-")),
    getProject: function () { return { cwd: server.home, sm: { sessions: new Map([[1, session]]) } }; },
    setTimer: function () { return 0; }, clearTimer: function () {},
  });
  service.attachProject("alpha");
  var text = service.create("alpha", { target: { sessionId: "1", sessionIdKind: "console" }, session: session, kind: "once", at: Date.now() + 60000, text: "t", createdBy: "x" });
  assert.equal(service.mayChange("alpha", server.people.alice.id, session, text.record.id), false);
  service.stop();
});

test("the choice to approve tools goes back when it is not taken", async function () {
  var { bindApproveToolsToggle } = await import("../lib/public/modules/approve-tools-toggle.js");
  var box = { checked: false };
  var had = globalThis.document;
  globalThis.document = { getElementById: function () { return box; } };
  try {
    [[false, true], [true, false]].forEach(function (row) {
      bindApproveToolsToggle("x", true, function () { return row[0] ? undefined : false; });
      box.checked = false;
      box.onchange();
      assert.equal(box.checked, row[1]);
    });
  } finally {
    globalThis.document = had;
  }
});

// --- Values that cannot be used, and records that are set aside ---------------

// One value each that cannot be used, and the field the refusal names.
var UNUSABLE = [
  ["name", {}], ["task", 5], ["description", {}], ["prompt", 5], ["promptText", 5], ["judgeText", 5],
  ["taskId", { toString: 1, valueOf: 1 }], ["linkedTaskId", { toString: 1, valueOf: 1 }],
  ["maxIterations", 0], ["maxIterations", 101], ["maxIterations", 2.5], ["maxIterations", "3"],
  ["cron", 5], ["cron", "0 9 * *"], ["cron", "0 9 * * 8"], ["cron", "abc 9 * * *"], ["cron", "5-1 9 * * *"],
  ["cron", "*/0 9 * * *"], ["cron", "0 9 */-2 * *"], ["cron", "0 9 30 2 *"], ["cron", "0 9 * * " + new Array(97).join("1,") + "1"],
  ["date", "soon"], ["time", "later"],
  ["recurrenceEnd", "x"], ["recurrenceEnd", { type: "never" }], ["recurrenceEnd", { type: "until", date: "soon" }],
  ["recurrenceEnd", { type: "after", count: 0 }], ["intervalEnd", { type: "until", time: "x" }], ["intervalEnd", { type: "after", count: 1.5 }],
];

// The three requests that bring a record, with a sound one of each.
var BRINGING = {
  schedule_create: function () { return { data: { name: "more", cron: "0 4 * * *" } }; },
  loop_registry_update: function (id) { return { id: id, data: { name: "renamed" } }; },
  ralph_wizard_complete: function () { return { data: { name: "new", task: "t", mode: "own", promptText: "p", judgeText: "j" } }; },
};

function formAnswer(person, type, msg) {
  person.inbox.length = 0;
  person.send(Object.assign({ type: type, formId: "f" }, msg));
  return person.waitFor(function (m) { return m.type === "loop_form_result"; }, 1500);
}

test("a value that cannot be used is refused where it comes in", async function (t) {
  for (var type of Object.keys(BRINGING)) {
    for (var row of UNUSABLE) {
      await t.test(type + " " + row[0] + " " + JSON.stringify(row[1]).slice(0, 30), async function () {
        var id = seed();
        setState({});
        var msg = BRINGING[type](id);
        msg.data[row[0]] = row[1];
        var before = snapshot(id);
        var answer = await formAnswer(alice, type, msg);
        assert.equal(answer.ok, false);
        assert.ok(answer.text.indexOf(row[0]) !== -1, answer.text);
        await harness.settle(20);
        assert.equal(snapshot(id), before, "nothing changed");
      });
    }
  }
});

// What the page's form makes, and a cron that says the same within the fields.
var FROM_THE_FORM = [
  { data: { cron: "0,30 * * * *", intervalEnd: { type: "after", count: 5 } } },
  { data: { cron: "0 1,9,17 * * *", intervalEnd: { type: "until", time: "18:00" } } },
  { data: { cron: "0 9 29-35 * 1" }, same: "0 9 29,30,31 * 1" },
  // 29 February is timed only within a year of it, on a clock set for the row.
  { data: { cron: "0 9 29 2 *", date: "2028-02-29", time: "09:00" }, at: new Date(2027, 11, 1).getTime(), runs: new Date(2028, 1, 29, 9, 0).getTime() },
  { data: { cron: "0 9 29 2 *", date: "2028-02-29", time: "09:00" }, at: new Date(2026, 11, 25).getTime(), runs: null },
  { data: { cron: "0 9 */45 * *" }, same: "0 9 1 * *" },
  { data: { cron: "0 9 31 */2 *", maxIterations: 100 } },
  { data: { cron: "*/1 * * * *", recurrenceEnd: { type: "until", date: "2999-02-29" }, maxIterations: 1 } },
  { data: { cron: "0 9 * * 1-5", recurrenceEnd: { type: "after", count: 10 }, description: "" } },
  { data: { date: "2999-02-28", time: "09:00", cron: null, recurrenceEnd: null, intervalEnd: null } },
];

test("what the form makes is taken, with the same next run", async function (t) {
  var next = require("../lib/scheduler").nextRunTime;
  for (var row of FROM_THE_FORM) {
    await t.test(JSON.stringify(row.data).slice(0, 60), async function (sub) {
      if (row.at) sub.mock.method(Date, "now", function () { return row.at; });
      var id = seed();
      setState({});
      var answer = await formAnswer(alice, "schedule_create", { data: Object.assign({ name: "of the form" }, row.data) });
      assert.equal(answer.ok, true, answer.text);
      var made = engine.loopRegistry.getAll().filter(function (r) { return r.id !== id; })[0];
      var cron = row.same || row.data.cron;
      if ("runs" in row) return assert.strictEqual(made.nextRunAt, row.runs);
      assert.equal(made.nextRunAt, cron ? next(cron, made.createdAt) : new Date(2999, 1, 28, 9, 0).getTime());
    });
  }
});

test("a change is asked only about the values that differ from the stored ones", async function () {
  var id = seed();
  setState({});
  var long = "0 3 * * " + new Array(126).join("1,") + "1";
  engine.loopRegistry.updateRecord(id, { cron: long, maxIterations: 150 });
  var answer = await formAnswer(alice, "loop_registry_update", { id: id, data: { name: "renamed", cron: long, maxIterations: 150 } });
  assert.equal(answer.ok, true, answer.text);
  assert.equal(recordOf(id).name, "renamed");
});

function registryFileOf(dir) {
  return path.join(require("../lib/config").CONFIG_DIR, "loops", require("../lib/utils").encodeCwd(dir) + ".jsonl");
}

// Alice's two sound schedules and one that is set aside, read as at a start.
function seedSetAside(engineOf, dir, personId) {
  var line = JSON.stringify({ id: "loop_aside", name: "aside", source: "schedule", enabled: true, cron: "0 9 30 2 *", date: 5, personId: personId });
  var sound = ["one", "two"].map(function (name) {
    return JSON.stringify({ id: "loop_" + name, name: name, source: "schedule", enabled: true, cron: "0 3 * * *", maxIterations: 150, personId: personId, runs: [] });
  });
  fs.writeFileSync(registryFileOf(dir), sound.concat(line).join("\n") + "\n");
  engineOf.loopRegistry.load();
  return line;
}

function fileHas(dir, line) {
  return fs.readFileSync(registryFileOf(dir), "utf8").split("\n").indexOf(line) !== -1;
}

// Reading `file` fails until the returned function is called.
function unreadable(t, file) {
  var read = fs.readFileSync;
  var denied = t.mock.method(fs, "readFileSync", function (p) {
    if (p === file) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return read.apply(fs, arguments);
  });
  return function () { denied.mock.restore(); };
}

test("with schedules that cannot be read, who makes one is told and no folder is made", function (t) {
  t.mock.method(console, "error", function () {});
  var made = bareEngine(false);
  var file = registryFileOf(made.repo);
  fs.writeFileSync(file, "kept\n");
  var restore = unreadable(t, file);
  made.loopRegistry.load();
  for (var type of ["schedule_create", "ralph_wizard_complete"]) {
    made.said.length = 0;
    made.handleLoopMessage({ readyState: 1 }, Object.assign({ type: type, formId: "f" }, BRINGING[type]()));
    var answer = made.said.filter(function (m) { return m.type === "loop_form_result"; })[0];
    assert.equal(answer.ok, false, type);
    assert.match(answer.text, /cannot be saved now/);
  }
  restore();
  assert.equal(fs.readFileSync(file, "utf8"), "kept\n");
  assert.ok(!fs.existsSync(path.join(made.repo, ".claude", "loops")));
});

function namesIn(engineOf) {
  return engineOf.loopRegistry.getAll().filter(function (r) { return r.name === "one" || r.name === "two"; })
    .map(function (r) { return [r.name, r.cron, r.maxIterations]; });
}

test("a move leaves a set-aside schedule, and a refused one takes nothing and keeps the project", async function (t) {
  t.mock.method(console, "error", function () {});
  setState({});
  var line = seedSetAside(engine, server.dirs.alpha, server.people.alice.id);
  var before = namesIn(engine);
  var restore = unreadable(t, registryFileOf(server.dirs.beta));
  betaEngine.loopRegistry.load();

  async function answerTo(msg, type) {
    rootUser.inbox.length = 0;
    rootUser.send(msg);
    return rootUser.waitFor(function (m) { return m.type === type; }, 1500);
  }
  var one = { type: "schedule_move", recordId: "loop_one", fromSlug: "alpha", toSlug: "beta" };
  var all = { type: "remove_project", slug: "alpha", moveTasksTo: "beta" };
  var aside = { type: "schedule_move", recordId: "loop_aside", fromSlug: "alpha", toSlug: "beta" };
  for (var msg of [one, all]) {
    var refused = await answerTo(msg, msg.type + "_result");
    assert.equal(refused.ok, false, msg.type);
    assert.match(refused.error, /cannot be saved now/);
    assert.deepEqual(namesIn(engine), before, "nothing is taken away");
  }
  assert.deepEqual(removedProjects, []);
  restore();
  betaEngine.loopRegistry.load();

  assert.equal((await answerTo(aside, "schedule_move_result")).ok, false);
  assert.equal((await answerTo(all, "remove_project_result")).ok, true);
  assert.deepEqual(removedProjects, ["alpha"]);
  assert.deepEqual(namesIn(betaEngine), before, "there once, with their values");
  assert.deepEqual(namesIn(engine), []);
  assert.ok(fileHas(server.dirs.alpha, line));
});

// --- Discarding a draft, and whose schedules a saved text is ------------------

var GONE = "Nothing was discarded or started: the prepared loop is no longer the one you saw.";
var DISCARDS = ["ralph_wizard_cancel", "ralph_cancel_crafting"];

function who(name) { return { alice: alice, bob: bob }[name]; }
function idOf(name) { return server.people[name].id; }

// A schedule of the loop with `taskId` that `person` made.
function scheduleOf(taskId, person) {
  return engine.importSchedule({ name: person + "'s of the task", source: "schedule", linkedTaskId: taskId, cron: "0 4 * * *", enabled: true, personId: idOf(person), madeBy: person }).id;
}

function answered(person, msg) {
  person.inbox.length = 0;
  person.send(msg);
  return harness.settle(150).then(function () {
    return person.inbox.filter(function (m) { return m.type === "loop_registry_error"; }).map(function (m) { return m.text; });
  });
}

// What a discard or a start may mean, by the state it arrives in.
var NOT_THE_DRAFT = [
  { name: "a schedule of another's task is running", running: true, state: function (task, mine) { return { active: true, phase: "executing", loopId: mine, loopFilesId: task, personId: idOf("bob") }; } },
  { name: "a schedule of another's task has run last", state: function (task, mine) { return { phase: "done", loopId: mine, loopFilesId: task, personId: idOf("bob") }; } },
  { name: "the draft named is another than the one there", named: "loop_seen", state: function (task, mine) { return { phase: "approval", loopId: mine, personId: idOf("bob"), wizardData: { name: "b" } }; } },
];

test("a discard touches nothing but the draft it means", async function (t) {
  for (var row of NOT_THE_DRAFT) {
    for (var type of DISCARDS.concat(row.running ? [] : ["loop_start"])) {
      await t.test(type + ": " + row.name, async function () {
        var task = seed();
        var mine = scheduleOf(task, "bob");
        setState(row.state(task, mine));
        var before = snapshot(task);
        var said = await answered(bob, { type: type, loopId: row.named });
        assert.equal(snapshot(task), before, "nothing changed");
        assert.deepEqual(said, [GONE]);
        setState({});
      });
    }
  }
});

test("the one user of a console is told when the draft is no longer the one seen", function () {
  var made = bareEngine(false);
  Object.assign(made.loopState, { phase: "approval", loopId: "loop_now", wizardData: {} });
  made.said.length = 0;
  made.handleLoopMessage({ readyState: 1 }, { type: "ralph_wizard_cancel", loopId: "loop_seen" });
  assert.deepEqual(made.said.map(function (m) { return m.text; }), [GONE]);
  assert.equal(made.loopState.loopId, "loop_now");
});

// A loop made through the console with both texts typed in; its id.
async function typedLoop(person) {
  var answer = await formAnswer(person, "ralph_wizard_complete", { data: { name: "typed", task: "t", mode: "own", promptText: "p", judgeText: "j" } });
  assert.equal(answer.ok, true, answer.text);
  await harness.settle(50);
  return engine.loopState.loopId;
}

test("a draft of one's own goes with its folder, named or not", async function (t) {
  for (var row of [["named", true], ["by a page that names none", false]]) {
    await t.test(row[0], async function () {
      seed();
      setState({});
      var id = await typedLoop(bob);
      assert.deepEqual(await answered(bob, { type: "ralph_wizard_cancel", loopId: row[1] ? id : undefined }), []);
      assert.equal(engine.loopState.phase, "idle");
      assert.ok(!fs.existsSync(loopDirOf(id)));
    });
  }
});

test("a draft whose record was removed is still its maker's to discard", async function () {
  seed();
  setState({ personId: idOf("alice") });
  var id = await typedLoop(bob);
  await answered(bob, { type: "loop_registry_remove", id: id });
  assert.deepEqual(await answered(bob, { type: "ralph_wizard_cancel", loopId: id }), []);
  assert.ok(!fs.existsSync(loopDirOf(id)));
});

test("discarding a new loop leaves the session of the draft before alone", async function (t) {
  seed();
  var theirs = ctx.sm.createSessionRaw({ ownerId: idOf("alice") });
  setState({ phase: "crafting", loopId: "loop_before", personId: idOf("alice"), craftingSessionId: theirs.localId, wizardData: {} });
  var stopped = t.mock.method(ctx.sdk, "stopTurn", function () {});
  var id = await typedLoop(bob);
  await answered(bob, { type: "ralph_cancel_crafting", loopId: id });
  assert.equal(engine.loopState.phase, "idle");
  assert.equal(stopped.mock.callCount(), 0);
});

test("the files of a second draft are noticed", async function (t) {
  t.mock.method(ctx.sdk, "startQuery", function () {});
  var draftOf = async function () {
    var answer = await formAnswer(alice, "ralph_wizard_complete", { data: { name: "d", task: "t" } });
    assert.equal(answer.ok, true, answer.text);
    return engine.loopState.loopId;
  };
  seed();
  setState({});
  await draftOf();
  var second = await draftOf();
  alice.inbox.length = 0;
  fs.writeFileSync(path.join(loopDirOf(second), "PROMPT.md"), "p\n");
  fs.writeFileSync(path.join(loopDirOf(second), "JUDGE.md"), "j\n");
  await alice.waitFor(function (m) { return m.type === "ralph_files_status" && m.bothReady && m.taskId === second; }, ARRIVES_MS);
  engine.stopClaudeDirWatch();
  setState({});
});

// Drafts the console takes up at its start, whose stored wizard data do not name them.
var TAKEN_UP = [
  { name: "a draft saved with another loop's id", wizardData: { name: "d", loopId: "loop_other" }, phase: "approval" },
  { name: "a draft saved with no id", wizardData: { name: "d" }, phase: "approval" },
  { name: "a loop found complete in its folder", phase: "idle" },
];

test("a draft taken up at a start is named by its own id", async function (t) {
  for (var row of TAKEN_UP) {
    await t.test(row.name, function () {
      var made = bareEngine(false, false, function (repo) {
        var dir = path.join(repo, ".claude", "loops", "loop_taken");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "PROMPT.md"), "p\n");
        fs.writeFileSync(path.join(dir, "LOOP.json"), JSON.stringify({ loopMode: "simple" }));
        if (row.phase === "idle") return;
        var loops = path.join(require("../lib/config").CONFIG_DIR, "loops");
        fs.mkdirSync(loops, { recursive: true });
        fs.writeFileSync(path.join(loops, require("../lib/utils").resolveEncodedFile(loops, repo, ".json") + ".json"),
          JSON.stringify({ phase: row.phase, loopId: "loop_taken", wizardData: row.wizardData }));
      });
      made.said.length = 0;
      made.sendConnectionState({ readyState: 1 });
      var phase = made.said.filter(function (m) { return m.type === "ralph_phase"; })[0];
      assert.equal(phase.wizardData.loopId, "loop_taken");
    });
  }
});

// Each way the text or settings of Alice's task are saved by her.
var SAVES = [
  { name: "its text", msg: function (task) { return { type: "loop_registry_save_files", id: task, prompt: "changed" }; } },
  { name: "its settings", msg: function (task) { return { type: "loop_registry_save_files", id: task, settings: { model: "m" } }; } },
  { name: "a start with settings", state: draft, msg: function () { return { type: "loop_start", settings: { model: "m" } }; } },
];

test("saving a task leaves each schedule of it with the person who made it", async function (t) {
  for (var row of SAVES) {
    await t.test(row.name, async function () {
      var task = seed();
      var hers = scheduleOf(task, "alice");
      var his = scheduleOf(task, "bob");
      setState(row.state ? row.state(task) : {});
      await answered(alice, row.msg(task));
      assert.deepEqual([task, hers, his].map(function (id) { return recordOf(id).personId; }), [idOf("alice"), idOf("alice"), idOf("bob")]);
      setState({});
    });
  }
});

var SHARED_TEXT = [
  { name: "a schedule of somebody else is named, and a no saves nothing", say: false, asks: 1 },
  { name: "with a yes it is saved", say: true, asks: 1 },
  { name: "schedules that are the reader's or nobody's are not asked about", say: false, others: false, asks: 0 },
  { name: "the one user of a console is asked nothing", say: false, me: null, asks: 0 },
];

test("before a text is saved the page names whose schedules use it", async function (t) {
  var { store } = await import("../lib/public/modules/store.js");
  var people = await import("../lib/public/modules/loop-people.js");
  var had = globalThis.window;
  try {
    for (var row of SHARED_TEXT) {
      await t.test(row.name, function () {
        var asked = [];
        globalThis.window = { confirm: function (text) { asked.push(text); return row.say; } };
        store.set({ myUserId: row.me === null ? null : "me" });
        var records = [
          { id: "loop_t", personId: "me" },
          { id: "s1", source: "schedule", linkedTaskId: "loop_t", name: "nightly", personId: row.others === false ? "me" : "bob", takenBy: "Bob" },
          { id: "s2", source: "schedule", linkedTaskId: "loop_t", name: "nobody's" },
          { id: "s3", source: "schedule", linkedTaskId: "loop_else", name: "elsewhere", personId: "bob" },
        ];
        var go = people.confirmTextChange(records[0], records, "loop_t");
        assert.equal(go, row.asks ? row.say : true);
        assert.equal(asked.length, row.asks);
        if (row.asks) {
          assert.match(asked[0], /- nightly, Bob\n/);
          assert.doesNotMatch(asked[0], /nobody|elsewhere/);
        }
      });
    }
  } finally {
    globalThis.window = had;
    store.set({ myUserId: null });
  }
});

test("discarding a ready draft ends the turn of its own agent", async function (t) {
  seed();
  setState({});
  var id = await typedLoop(bob);
  var own = ctx.sm.createSessionRaw({ ownerId: idOf("bob") });
  engine.loopState.craftingSessionId = own.localId;
  var stopped = t.mock.method(ctx.sdk, "stopTurn", function () {});
  await answered(bob, { type: "ralph_wizard_cancel", loopId: id });
  assert.deepEqual(stopped.mock.calls.map(function (c) { return c.arguments[0]; }), [own]);
});

// A draft half written at a stop of the console, and another loop that is
// complete in its folder: what is taken up at the start is that loop alone.
var BESIDE_A_HALF_WRITTEN = [
  { name: "one user", users: false },
  { name: "several people, the complete loop somebody else's task", users: true, record: "alice" },
  { name: "several people, the complete loop without a record", users: true },
];

test("a loop taken up at a start takes nothing of the draft before", async function (t) {
  for (var row of BESIDE_A_HALF_WRITTEN) {
    await t.test(row.name, function () {
      var config = require("../lib/config").CONFIG_DIR;
      var loops = path.join(config, "loops");
      var made = bareEngine(false, false, function (repo) {
        var dir = path.join(repo, ".claude", "loops", "loop_taken");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "PROMPT.md"), "p\n");
        fs.writeFileSync(path.join(dir, "LOOP.json"), JSON.stringify({ loopMode: "simple" }));
        fs.mkdirSync(loops, { recursive: true });
        if (row.record) fs.writeFileSync(path.join(loops, require("../lib/utils").encodeCwd(repo) + ".jsonl"),
          JSON.stringify({ id: "loop_taken", name: "done task", personId: idOf(row.record), runs: [] }) + "\n");
        fs.writeFileSync(path.join(loops, require("../lib/utils").resolveEncodedFile(loops, repo, ".json") + ".json"), JSON.stringify({
          phase: "crafting", loopId: "loop_half", personId: row.users ? idOf("bob") : null,
          wizardData: { name: "half written", task: "t", cron: "0 3 * * *", source: "ralph", loopId: "loop_half" },
        }));
      });
      var ws = row.users ? { readyState: 1, _clagenticUser: { id: idOf("bob"), username: "bob" } } : { readyState: 1 };
      made.said.length = 0;
      made.sendConnectionState(ws);
      var phase = made.said.filter(function (m) { return m.type === "ralph_phase"; })[0];
      assert.equal(phase.phase, "approval");
      assert.equal(phase.source, null, "no bar of a loop being prepared");
      assert.deepEqual(phase.wizardData, { name: row.record ? "done task" : null, loopMode: "simple", loopId: "loop_taken" });
      assert.equal(made.loopState.personId, null);
      var folder = path.join(made.repo, ".claude", "loops", "loop_taken");
      made.handleLoopMessage(ws, { type: "ralph_wizard_cancel", loopId: "loop_half" });
      assert.ok(fs.existsSync(folder), "a discard of the old draft removes nothing");
      if (!row.users) return;
      made.handleLoopMessage(ws, { type: "ralph_wizard_cancel", loopId: "loop_taken" });
      assert.ok(fs.existsSync(folder), "and the loop is not the other draft's maker's");
    });
  }
});

// A run of Alice's brought to its judge's answer, with a stand-in for the agent.
var judgedRepo = false;
async function judged(t, row) {
  if (!judgedRepo) {
    var git = function () { require("child_process").execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test"].concat(Array.prototype.slice.call(arguments)), { cwd: server.dirs.alpha, stdio: "ignore" }); };
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");
    judgedRepo = true;
  }
  var id = seed();
  fs.writeFileSync(path.join(loopDirOf(id), "JUDGE.md"), "judge it\n");
  setState({});
  var run = [];
  t.mock.method(ctx.sdk, "startQuery", function (session) { run.push(session); });
  alice.send({ type: "loop_registry_rerun", id: id });
  await harness.settle(150);
  run[0].onQueryComplete(run[0]);
  // Without os-users mode a run leaves its sessions without an owner.
  assert.equal(run[1].ownerId, null);
  if (row.owned) run[1].ownerId = server.people.alice.id;
  if (row.owned) run[1].sessionVisibility = row.visibility;
  run[1].history.push({ type: "delta", text: row.answer });
  [alice, bob, rootUser].forEach(function (p) { p.inbox.length = 0; });
  run[1].onQueryComplete(run[1]);
  engine.stopLoop();
  // After a fail the stop is seen when the next iteration would have begun.
  await harness.settle(row.verdict === "pass" ? 150 : 1300);
}

var ELSEWHERE = "The judge's reason is in its session, for those who may read it.";
var SECRET = "the word is kestrel";
// Alice is the loop's person and no administrator; root is one.
var VERDICTS = [
  { name: "a pass in a private session", owned: true, visibility: "private", verdict: "pass", bob: ELSEWHERE, root: ELSEWHERE },
  { name: "a fail in a private session", owned: true, visibility: "private", verdict: "fail", bob: ELSEWHERE, root: ELSEWHERE },
  { name: "a fail in a session the project reads", owned: true, visibility: "shared", verdict: "fail", bob: SECRET, root: SECRET },
  { name: "a fail in a session without an owner, as a run leaves it", owned: false, verdict: "fail", bob: ELSEWHERE, root: SECRET },
];

test("the judge's reason goes to the loop's person and who may read its session, and the ending carries none", async function (t) {
  for (var row of VERDICTS) {
    await t.test(row.name, async function (t) {
      row.answer = row.verdict.toUpperCase() + ": " + SECRET;
      await judged(t, row);
      var reasons = [alice, bob, rootUser].map(function (p) {
        return p.inbox.filter(function (m) { return m.type === "loop_verdict"; }).map(function (m) { return [m.verdict, m.summary]; });
      });
      assert.deepEqual(reasons, [SECRET, row.bob, row.root].map(function (said) { return [[row.verdict, said]]; }));
      [alice, bob, rootUser].forEach(function (p) {
        var ends = p.inbox.filter(function (m) { return m.type === "loop_finished"; });
        assert.equal(ends.length, 1);
        assert.equal(ends[0].results.length, 1);
        assert.equal(JSON.stringify(ends).indexOf("kestrel"), -1);
      });
    });
  }
});

var CONTENTS = [
  { name: "opened", msg: function (id) { return { type: "loop_registry_files", id: id }; }, content: [1, 0, 0], result: [0, 0, 0] },
  { name: "saved", msg: function (id) { return { type: "loop_registry_save_files", id: id, prompt: "changed" }; }, content: [1, 1, 0], result: [1, 0, 0] },
];

test("a loop's files are sent to who opened them, and after a save to who has the permission", async function (t) {
  for (var row of CONTENTS) {
    await t.test(row.name, async function () {
      var id = seed();
      setState({});
      var pages = [alice, bob, carol];
      await arrived(pages);
      pages.forEach(function (p) { p.inbox.length = 0; });
      alice.send(row.msg(id));
      await harness.settle(200);
      await arrived(pages);
      function count(type) { return pages.map(function (p) { return p.inbox.filter(function (m) { return m.type === type; }).length; }); }
      assert.deepEqual(count("loop_registry_files_content"), row.content);
      assert.deepEqual(count("loop_registry_save_files_result"), row.result);
    });
  }
});
