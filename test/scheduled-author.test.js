"use strict";

// A scheduled text keeps who made it: whether it is still sent, and who may
// cancel it or send it at once.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var harness = require("./access-harness");
var dom = require("./fake-dom-prompt-cards");
var { removeTempHome } = require("./helpers/remove-temp-home");

var server, ctx, session, people, access;
// What the server's own service handed on for delivery; no turn is started.
var delivered = [];

function inAnHour() { return Date.now() + 3600000; }

test.before(async function () {
  server = await harness.start({
    users: ["alice", "bob", "carol"].map(function (n) { return { key: n, username: n }; })
      .concat({ key: "root", username: "root", role: "admin" }),
    projects: [{ slug: "alpha", ownerKey: "alice", visibility: "public" }],
    beforeServer: function () {
      var mod = require("../lib/session-input");
      var create = mod.createSessionInput;
      mod.createSessionInput = function (deps) {
        var made = create(deps);
        made.fireScheduled = function (req) { delivered.push(req.prompt); return { ok: true, result: "delivered" }; };
        return made;
      };
    },
  });
  server.relay.forEachProject(function (c) { ctx = c; });
  people = {};
  for (var key of ["alice", "bob", "carol", "root"]) people[key] = await server.connect("alpha", key);
  session = ctx.sm.createSessionRaw({ ownerId: server.people.alice.id });
  session.sessionVisibility = "shared";
  for (var name of Object.keys(people)) {
    people[name].send({ type: "switch_session", id: session.localId });
    await people[name].waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
  }
});

test.after(async function () {
  if (server) await server.stop();
});

function service() { return server.relay.scheduledInput; }
function armed() { return service().armedForSession("alpha", session); }
function clear() { armed().forEach(function (r) { service().remove("alpha", r.id); }); }

async function scheduleAs(key, text) {
  people[key].send({ type: "schedule_message", text: text, resetsAt: inAnHour() });
  await harness.settle(150);
  return armed().filter(function (r) { return r.text === text; })[0];
}

test("a text says who it is sent for, and no page is sent the id", async function () {
  clear();
  people.alice.inbox.length = 0;
  var made = await scheduleAs("bob", "from bob");
  assert.equal(made.onBehalfOf, "bob");
  assert.equal((await import(dom.moduleUrl("schedule-time.js"))).makerOf(made), "bob");
  assert.equal(made.sessionOwner, "alice");
  var list = people.alice.inbox.filter(function (m) { return m.type === "scheduled_input_list"; }).pop();
  assert.equal(list.inputs[0].onBehalfOf, "bob");
  assert.equal(JSON.stringify(list).indexOf(server.people.bob.id), -1);
});

var CHANGES = [
  { name: "cancel by id", msg: function (id) { return { type: "cancel_scheduled_message", id: id }; } },
  { name: "cancel without an id", msg: function () { return { type: "cancel_scheduled_message" }; } },
  { name: "send now by id", msg: function (id) { return { type: "send_scheduled_now", id: id }; } },
  { name: "send now without an id", msg: function () { return { type: "send_scheduled_now" }; } },
];

test("another reader of the session is refused and told", async function (t) {
  for (var row of CHANGES) {
    await t.test(row.name, async function () {
      clear();
      var made = await scheduleAs("bob", "kept");
      people.carol.inbox.length = 0;
      people.carol.send(row.msg(made.id));
      await people.carol.waitFor(function (m) { return m.type === "error" && /only its author, the session's owner or an administrator/.test(m.text); }, 1500);
      assert.deepEqual(armed().map(function (r) { return [r.id, r.firedCount]; }), [[made.id, 0]]);
    });
  }
});

var ALLOWED = [
  { name: "cancel", type: "cancel_scheduled_message", sent: [] },
  { name: "send at once", type: "send_scheduled_now", sent: ["mine to act on"] },
];

test("the author, the session's owner and an administrator cancel it or send it at once", async function (t) {
  for (var row of ALLOWED) {
    for (var who of ["bob", "alice", "root"]) {
      await t.test(row.name + " by " + who, async function () {
        clear();
        var made = await scheduleAs("bob", "mine to act on");
        delivered.length = 0;
        people[who].send({ type: row.type, id: made.id });
        await harness.settle(150);
        assert.equal(armed().length, 0);
        assert.deepEqual(delivered, row.sent);
      });
    }
  }
});

test("a text without an author is for the session's owner and an administrator", async function () {
  clear();
  var made = service().create("alpha", { target: { sessionId: String(session.localId), sessionIdKind: "console" }, session: session, kind: "once", text: "older", createdBy: "browser:bob", at: inAnHour() });
  assert.equal(made.ok, true, made.reason);
  people.bob.send({ type: "cancel_scheduled_message", id: made.record.id });
  await harness.settle(150);
  assert.equal(armed().length, 1);
  people.alice.send({ type: "cancel_scheduled_message", id: made.record.id });
  await harness.settle(150);
  assert.equal(armed().length, 0);
});

var LOSSES = [
  { name: "the session is made private", why: "its author may no longer read this session.", lose: function () { session.sessionVisibility = "private"; }, back: function () { session.sessionVisibility = "shared"; } },
  { name: "the author loses the project", why: "its author no longer has access to this project.", lose: function () { access.visibility = "private"; }, back: function () { access.visibility = "public"; } },
];

// The timing of a repeat needs a clock of its own.
function withClock(rightsAnswer, run) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-author-"));
  var clock = { now: Date.now() };
  var sent = [];
  var made = require("../lib/scheduled-input/service").createScheduledInputService({
    dir: dir,
    getProject: function () { return { cwd: dir, sm: ctx.sm }; },
    sessionInput: { fireScheduled: function (r) { sent.push(r.prompt); return { ok: true, result: "sent" }; } },
    rights: { authorRefusal: function () { return rightsAnswer(); } },
    now: function () { return clock.now; },
    setTimer: function () { return 0; },
    clearTimer: function () {},
  });
  made.attachProject("alpha");
  return Promise.resolve(run(made, clock, sent)).finally(function () { made.stop(); return removeTempHome(dir); });
}

test("a text of an author who lost access is not sent, says why and is not made up", async function (t) {
  var refusals = [
    { name: "deleted", answer: { text: "its author no longer has a user account.", unknown: false } },
    { name: "the project", answer: { text: LOSSES[1].why, unknown: false } },
    { name: "the session", answer: { text: LOSSES[0].why, unknown: false } },
  ];
  for (var row of refusals) {
    await t.test(row.name, function () {
      var answer = row.answer;
      return withClock(function () { return answer; }, async function (made, clock, sent) {
        var target = { sessionId: String(session.localId), sessionIdKind: "console" };
        made.create("alpha", { target: target, session: session, kind: "recurring", every: 60000, count: 5, text: "again", createdBy: "x", authorId: "u1", authorName: "bob" });
        made.create("alpha", { target: target, session: session, kind: "once", at: clock.now, text: "once", createdBy: "x", authorId: "u1", authorName: "bob" });
        clock.now += 61000;
        made.tick();
        await harness.settle(20);
        assert.deepEqual(sent, []);
        made.armedForSession("alpha", session).forEach(function (r) {
          assert.equal(r.notSent, row.answer.text);
          assert.equal(r.onBehalfOf, "bob");
          assert.equal(r.firedCount, 0);
        });
        answer = null;
        made.tick();
        await harness.settle(20);
        assert.deepEqual(sent, [], "nothing missed is sent late");
        clock.now += 61000;
        made.tick();
        await harness.settle(20);
        assert.deepEqual(sent, ["again"]);
      });
    });
  }
});

test("a text written without an author is sent as before", function () {
  return withClock(function () { return { text: "refused", unknown: false }; }, async function (made, clock, sent) {
    made.create("alpha", { target: { sessionId: String(session.localId), sessionIdKind: "console" }, session: session, kind: "once", at: clock.now, text: "older", createdBy: "browser:bob" });
    made.tick();
    await harness.settle(20);
    assert.deepEqual(sent, ["older"]);
  });
});

test("an author who cannot be asked about is waited for", function () {
  var answer = { text: "the access of its author could not be checked.", unknown: true };
  return withClock(function () { return answer; }, async function (made, clock, sent) {
    made.create("alpha", { target: { sessionId: String(session.localId), sessionIdKind: "console" }, session: session, kind: "once", at: clock.now, text: "later", createdBy: "x", authorId: "u1", authorName: "bob" });
    made.tick();
    await harness.settle(20);
    assert.deepEqual(sent, []);
    assert.equal(made.armedForSession("alpha", session)[0].notSent, undefined);
    answer = null;
    clock.now += 16000;
    made.tick();
    await harness.settle(20);
    assert.deepEqual(sent, ["later"]);
  });
});

test("the console's rights answer for an author", async function (t) {
  var rights = require("../lib/rights").createRights({
    users: require("../lib/users"),
    projectAccess: { resolve: function () { return access; } },
    projects: new Map(),
  });
  access = { visibility: "public", ownerId: server.people.alice.id, allowedUsers: [] };
  var bob = server.people.bob.id;
  assert.equal(rights.authorRefusal("alpha", bob, session), null);
  assert.equal(rights.authorRefusal("alpha", undefined, session), null);
  assert.equal(rights.authorRefusal("alpha", "gone", session).text, "its author no longer has a user account.");
  for (var row of LOSSES) {
    await t.test(row.name, function () {
      row.lose();
      try {
        assert.deepEqual(rights.authorRefusal("alpha", bob, session), { text: row.why, unknown: false });
      } finally {
        row.back();
      }
    });
  }
});

test("a text sent with the command line out of a session is sent for its owner and made by its agent", async function () {
  clear();
  var commands = require("../lib/scheduled-input/ipc");
  session.isProcessing = true;
  var makerOf = (await import(dom.moduleUrl("schedule-time.js"))).makerOf;
  var deps = { service: service(), getProject: function () { return { sm: ctx.sm }; } };
  var named = session.agentName;
  try {
    for (var row of [{ name: "from a session", sender: { senderProject: "alpha", senderSessionId: String(session.localId) }, onBehalfOf: "alice", maker: /^[a-z]+@alpha$/ }, { name: "from the plain command line", sender: {}, onBehalfOf: undefined, maker: /^the command line$/ }].concat([
      { name: "a name with line breaks", agentName: " two\r\n\u202elines\t", by: "two lines@alpha" },
      { name: "a long name", agentName: "n".repeat(200), by: "n".repeat(114) + "@alpha" },
      { name: "a name like the clock button's", agentName: "browser:ann", by: "agent browser:ann@alpha" },
      { name: "an ordinary name", agentName: "reviewer", by: "reviewer@alpha" },
    ].map(function (r) {
      return Object.assign({ sender: { senderProject: "alpha", senderSessionId: String(session.localId) }, onBehalfOf: "alice", maker: /@alpha$/ }, r);
    }))) {
      clear();
      session.agentName = row.agentName;
      var out = await commands.handleScheduledInputCommand(deps, Object.assign({ cmd: "schedule_input_create", projectSlug: "alpha", sessionId: String(session.localId), prompt: row.name, at: inAnHour() }, row.sender));
      assert.equal(out.ok, true, out.reason);
      assert.equal(out.record.onBehalfOf, row.onBehalfOf, row.name);
      assert.equal(out.record.author, undefined, row.name);
      assert.match(makerOf(out.record), row.maker, row.name);
      if (row.by) assert.equal(out.record.createdBy, row.by, row.name);
    }
  } finally {
    session.agentName = named;
    session.isProcessing = false;
    clear();
  }
});
