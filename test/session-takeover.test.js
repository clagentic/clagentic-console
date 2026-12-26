// How a session that belongs to nobody gets an owner. With several people,
// opening or writing into one makes nobody its owner; a person who may read it
// takes it over, and only while no turn runs. A real server, real sockets and
// real sessions: the agents are stand-ins that record what they are started
// with.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var backgroundTasks = require("../lib/session-background-tasks");
var {
  standIns, codexTurn, claudeTurn, contextOf, browser, bridgeNames, bridge,
} = require("./helpers/session-browser");

var H = null;
var realLog = console.log;
var seq = 0;
var PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test.before(async function () {
  console.log = function () {};
  var projects = ["view", "write", "turn", "plain", "two", "armed", "fresh", "gone", "one", "owned"];
  H = await harness.start({
    users: [
      { key: "ada", username: "ada", role: "admin" },
      { key: "abe", username: "abe", role: "admin" },
      { key: "uma", username: "uma", permissions: { sessionDelete: true } },
    ],
    projects: projects.map(function (slug) { return { slug: slug, visibility: "public", ownerKey: "uma" }; }),
    beforeServer: standIns,
  });
});

test.after(async function () {
  console.log = realLog;
  if (H) await H.stop();
});

// A stored session with one turn behind it that belongs to `key`, or to nobody.
function seed(slug, key, fields) {
  var sm = contextOf(H, slug).sm;
  var session = sm.createSession(Object.assign({ activate: false }, key ? { ownerId: H.people[key].id } : {}, fields || {}));
  session.cliSessionId = "stored-" + (++seq);
  session.title = "seeded " + seq;
  sm.sendAndRecord(session, { type: "user_message", text: "from the command line" });
  sm.saveSessionFile(session);
  return session;
}

function stored(slug, session) {
  var file = path.join(contextOf(H, slug).sm.sessionsDir, session.cliSessionId + ".jsonl");
  var lines = fs.readFileSync(file, "utf8").trim().split("\n");
  return { meta: JSON.parse(lines[0]), lines: lines.length };
}

function idle() { return harness.settle(150); }

async function open(slug, key, session) {
  var c = await H.connect(slug, key);
  assert.ok(c.ok);
  if (session) c.send({ type: "switch_session", id: session.localId });
  await idle();
  return c;
}

async function ask(c, msg, type) {
  c.inbox.length = 0;
  c.send(msg);
  return c.waitFor(function (m) { return m.type === type; });
}

function of(c, type) { return c.inbox.filter(function (m) { return m.type === type; }); }

function recorded(session) {
  return session.history.filter(function (e) { return e.type === "user_message"; });
}

function takeOver(session, scheduled) {
  return { type: "take_over_session", localId: session.localId, scheduled: scheduled || [] };
}

test("opening, switching to and reloading a session of nobody makes nobody its owner", async function () {
  var session = seed("view", null, { vendor: "codex" });
  var turn = await codexTurn(H, "view", session);
  session.isProcessing = true; // set by whoever sends a turn's message
  var ada = await browser(H, "view", "ada", "ada");
  ada.send({ type: "switch_session", id: session.localId });
  await idle();
  ada.ws.close();
  await idle();
  var again = await browser(H, "view", "ada", "ada");
  assert.equal(again.inbox.filter(function (m) { return m.type === "session_switched"; })[0].id, session.localId, "restored into it");
  assert.equal(session.ownerId, null);
  assert.equal(stored("view", session).meta.ownerId, undefined);
  assert.equal(session.isProcessing, true);
  assert.deepEqual(await bridgeNames(H, "view", turn.credential), [], "the running turn is offered no browser");
  await bridge(H, "view", turn.credential, { action: "call_tool", server: "clay-browser", tool: "browser_read_page", args: { tabId: 7 } });
  assert.deepEqual(again.commands, []);
});

// One row for each thing a message can carry.
var MESSAGES = {
  "text": { text: "hello" },
  "a paste": { text: "", pastes: ["pasted words"] },
  "an image": { text: "", images: [{ mediaType: "image/png", data: PIXEL }] },
  "a send into the turn": { text: "now", sendNow: true },
};

Object.keys(MESSAGES).forEach(function (name) {
  test("a message into a session of nobody changes nothing and is asked about: " + name, async function () {
    var session = seed("write", null);
    var ada = await open("write", "ada", session);
    var when = Date.now() + 3600000;
    ada.send({ type: "schedule_message", text: "later " + name, resetsAt: when });
    await idle();
    var before = { history: session.history.length, disk: stored("write", session), title: session.title, images: imagesOf("write") };
    var question = await ask(ada, Object.assign({ type: "message", vendor: "claude", messageId: "11111111-1111-4111-8111-111111111111" }, MESSAGES[name]), "session_unowned");
    await idle();
    assert.equal(question.localId, session.localId);
    assert.equal(question.processing, false);
    assert.deepEqual(question.scheduled.map(function (s) { return s.text; }), ["later " + name]);
    assert.equal(session.ownerId, null);
    assert.equal(session.vendor, null);
    assert.equal(session.title, before.title);
    assert.equal(session.history.length, before.history);
    assert.deepEqual(stored("write", session), before.disk);
    assert.equal(imagesOf("write"), before.images);
    assert.equal(session.isProcessing, false);
    assert.equal(session.queryInstance, null);
  });
});

function imagesOf(slug) {
  var dir = path.join(H.home, "console", "images");
  var count = 0;
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      if (e.isDirectory()) walk(path.join(d, e.name)); else count++;
    });
  })(dir);
  return count;
}

test("after a yes the person owns it and the message arrives once, whole", async function () {
  var session = seed("plain", null, { vendor: "claude" });
  var ada = await open("plain", "ada", session);
  var msg = {
    type: "message", text: "carry on", messageId: "22222222-2222-4222-8222-222222222222",
    pastes: ["pasted words"], images: [{ mediaType: "image/png", data: PIXEL }],
  };
  await ask(ada, msg, "session_unowned");
  var answer = await ask(ada, takeOver(session), "session_has_owner");
  assert.deepEqual([answer.localId, answer.mine], [session.localId, true]);
  assert.equal(session.ownerId, H.people.ada.id);
  assert.equal(stored("plain", session).meta.ownerId, H.people.ada.id);
  assert.equal(recorded(session).length, 1, "nothing was sent by the taking over");
  ada.send(msg);
  await idle();
  var mine = recorded(session).slice(1);
  assert.equal(mine.length, 1);
  assert.deepEqual([mine[0].text, mine[0].messageId, mine[0].pastes, mine[0].imageCount, mine[0].from],
    ["carry on", msg.messageId, ["pasted words"], 1, H.people.ada.id]);
});

test("nothing is taken over or steered while a turn runs, and it can be once stopped", async function () {
  var session = seed("turn", null, { vendor: "claude" });
  var query = await claudeTurn(H, "turn", session);
  session.isProcessing = true;
  var ada = await open("turn", "ada", session);
  var question = await ask(ada, { type: "message", text: "into the turn", sendNow: true }, "session_unowned");
  assert.deepEqual([question.processing, question.stoppable], [true, true]);
  var again = await ask(ada, takeOver(session), "session_unowned");
  assert.equal(again.processing, true);
  assert.equal(session.ownerId, null);
  assert.equal(recorded(session).length, 1);
  assert.equal(session.messageQueue === "worker" ? session.pendingMessages.length : 0, 0);
  assert.deepEqual(of(ada, "session_has_owner"), []);
  assert.ok(query);
  ada.send({ type: "stop" });
  await idle();
  // The stand-in does not watch the abort signal, so its stream is ended here.
  if (session.queryInstance) session.queryInstance.close();
  for (var i = 0; i < 50 && session.isProcessing; i++) await harness.settle(20);
  assert.equal(session.isProcessing, false);
  assert.equal((await ask(ada, takeOver(session), "session_has_owner")).mine, true);
  assert.equal(session.queryInstance, null, "the agent that ran for nobody is not used again");
});

test("a person who may not read it is refused and learns nothing of it", async function () {
  var session = seed("plain", null, { vendor: "claude" });
  var uma = await open("plain", "uma");
  var answer = await ask(uma, takeOver(session), "session_takeover_refused");
  await idle();
  assert.equal(answer.text, "This session is not available.");
  assert.equal(session.ownerId, null);
  assert.equal(JSON.stringify(uma.inbox).indexOf(session.title), -1);
  assert.deepEqual(of(uma, "session_has_owner").concat(of(uma, "session_unowned")), []);
});

test("of two administrators who say yes the first owns it and the second is told", async function () {
  var session = seed("two", null, { vendor: "claude" });
  var ada = await open("two", "ada", session);
  var abe = await open("two", "abe", session);
  await ask(ada, { type: "message", text: "mine" }, "session_unowned");
  await ask(abe, { type: "message", text: "no, mine" }, "session_unowned");
  abe.inbox.length = 0;
  await ask(ada, takeOver(session), "session_has_owner");
  var told = await abe.waitFor(function (m) { return m.type === "session_has_owner"; });
  assert.equal(told.mine, false);
  var second = await ask(abe, takeOver(session), "session_has_owner");
  assert.equal(second.mine, false);
  assert.equal(session.ownerId, H.people.ada.id);
  assert.equal(recorded(session).length, 1);
});

test("input scheduled between the question and the yes makes the question come again", async function () {
  var session = seed("armed", null, { vendor: "claude" });
  var ada = await open("armed", "ada", session);
  var first = await ask(ada, { type: "message", text: "hi" }, "session_unowned");
  assert.deepEqual(first.scheduled, []);
  ada.send({ type: "schedule_message", text: "added meanwhile", resetsAt: Date.now() + 3600000 });
  await idle();
  var again = await ask(ada, takeOver(session), "session_unowned");
  assert.equal(again.scheduled.length, 1);
  assert.equal(session.ownerId, null);
  var ids = again.scheduled.map(function (s) { return s.id; });
  assert.equal((await ask(ada, takeOver(session, ids), "session_has_owner")).mine, true);
});

test("a loop's session without an owner is asked about like any other", async function () {
  var session = seed("armed", null, { vendor: "claude" });
  session.loop = { active: false, role: "crafting", loopId: "loop_1" };
  var ada = await open("armed", "ada", session);
  await ask(ada, { type: "message", text: "an answer" }, "session_unowned");
  assert.equal(session.ownerId, null);
});

// What the page sends to be asked about is never carried out, whoever owns the
// session by the time it arrives.
test("a message sent to be asked about is not carried out once another person owns the session", async function () {
  var session = seed("two", "ada", { vendor: "claude" });
  var abe = await open("two", "abe", session);
  var answer = await ask(abe, { type: "message", text: "may I", askFirst: true }, "session_has_owner");
  await idle();
  assert.equal(answer.mine, false);
  assert.equal(recorded(session).length, 1);
  assert.equal(session.isProcessing, false);
  assert.equal(session.queryInstance, null);
});

test("a turn the agent started itself counts as running, and no stop reaches it", async function () {
  var session = seed("turn", null, { vendor: "claude" });
  session.streamTurnOpen = true;
  var ada = await open("turn", "ada", session);
  var question = await ask(ada, takeOver(session), "session_unowned");
  assert.deepEqual([question.processing, question.stoppable], [true, false]);
  assert.equal(session.ownerId, null);
  var stops = session.stopCount;
  ada.send({ type: "stop" });
  await idle();
  assert.equal(session.stopCount, stops);
  assert.equal(session.streamTurnOpen, true);
});

test("background work that taking over would end is named first, and ends with it", async function () {
  var session = seed("turn", null, { vendor: "claude" });
  await claudeTurn(H, "turn", session); // a query that waits between turns
  var ada = await open("turn", "ada", session);
  assert.equal((await ask(ada, { type: "message", text: "hi", askFirst: true }, "session_unowned")).background, false);
  backgroundTasks.add(session, "bg-1", "local_bash", "a build");
  var again = await ask(ada, takeOver(session), "session_unowned");
  assert.equal(again.background, true);
  assert.equal(session.ownerId, null);
  var yes = Object.assign(takeOver(session), { background: true });
  assert.equal((await ask(ada, yes, "session_has_owner")).mine, true);
  assert.equal(session.queryInstance, null);
  assert.equal(backgroundTasks.count(session), 0);
});

// The blank sessions the console makes itself raise no question.
async function writesWithoutBeingAsked(c, slug) {
  var sm = contextOf(H, slug).sm;
  var shown = c.inbox.filter(function (m) { return m.type === "session_switched"; }).pop();
  var session = sm.sessions.get(shown.id);
  session.vendor = "claude";
  c.send({ type: "message", text: "first words" });
  await idle();
  assert.deepEqual(of(c, "session_unowned"), []);
  assert.equal(session.ownerId, H.people.ada.id);
  assert.equal(recorded(session).length, 1);
}

test("the first message into a new project is sent without a question", async function () {
  var blank = Array.from(contextOf(H, "fresh").sm.sessions.values())[0];
  var ada = await open("fresh", "ada");
  assert.equal(blank.ownerId, null, "the console's own blank session is left alone");
  await writesWithoutBeingAsked(ada, "fresh");
});

["delete_session", "bulk_delete_sessions"].forEach(function (type) {
  test("the session made after the last one is deleted belongs to who deleted it: " + type, async function () {
    var sm = contextOf(H, "gone").sm;
    var ada = await open("gone", "ada");
    Array.from(sm.sessions.keys()).slice(0, -1).forEach(function (id) { sm.deleteSessionQuiet(id); });
    var last = Array.from(sm.sessions.keys())[0];
    ada.send({ type: "switch_session", id: last });
    await idle();
    ada.inbox.length = 0;
    ada.send(type === "delete_session" ? { type: type, id: last } : { type: type, sessionIds: [last] });
    await idle();
    var made = Array.from(sm.sessions.values()).pop();
    assert.notEqual(made.localId, last);
    assert.equal(made.ownerId, H.people.ada.id, "theirs from the start");
    await writesWithoutBeingAsked(ada, "gone");
  });
});

// Where a person is put after deleting the session on screen. Each row lists
// what else the project holds, then the deleted one is the person's own.
var AFTER_DELETION = [
  { name: "a blank session of nobody is left alone", key: "ada", other: "blank", chosen: false },
  { name: "a session of nobody with a history is chosen", key: "ada", other: "history", chosen: true },
  { name: "one the person may not read is left alone", key: "uma", other: "history", chosen: false },
];

["delete_session", "bulk_delete_sessions"].forEach(function (type) {
  AFTER_DELETION.forEach(function (row) {
    test("after " + type + ", " + row.name, async function () {
      var sm = contextOf(H, "gone").sm;
      var c = await open("gone", row.key);
      var own = seed("gone", row.key);
      Array.from(sm.sessions.keys()).forEach(function (id) { if (id !== own.localId) sm.deleteSessionQuiet(id); });
      var other = row.other === "blank" ? sm.createSession({ activate: false }) : seed("gone", null);
      c.send({ type: "switch_session", id: own.localId });
      await idle();
      c.inbox.length = 0;
      c.send(type === "delete_session" ? { type: type, id: own.localId } : { type: type, sessionIds: [own.localId] });
      await idle();
      var shown = of(c, "session_switched").pop();
      assert.ok(shown, "put into a session");
      if (row.chosen) {
        assert.equal(shown.id, other.localId);
      } else {
        assert.notEqual(shown.id, other.localId);
        assert.equal(sm.sessions.get(shown.id).ownerId, H.people[row.key].id);
      }
      assert.equal(other.ownerId, null);
      c.ws.close();
      await idle();
    });
  });
});

test("others open and write into a session that has an owner with no question", async function () {
  var session = seed("owned", "uma", { vendor: "claude" });
  var ada = await open("owned", "ada", session);
  ada.send({ type: "message", text: "joining" });
  await idle();
  assert.deepEqual(of(ada, "session_unowned"), []);
  assert.equal(session.ownerId, H.people.uma.id);
  assert.equal(recorded(session).length, 2);
});

// The same console with one user, then with no users at all. The user store is
// read at each use, so it is rewritten under the running server.
function setPeople(multiUser, keys) {
  var file = path.join(H.home, "console", "users.json");
  var data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.multiUser = multiUser;
  data.users = data.users.filter(function (u) { return keys.indexOf(u.username) !== -1; });
  fs.writeFileSync(file, JSON.stringify(data));
}

test("with one user, opening or writing into a session of nobody takes no question", async function () {
  setPeople(true, ["ada"]);
  var viewed = seed("one", null, { vendor: "claude" });
  var c = await open("one", "ada", viewed);
  var written = seed("one", null, { vendor: "claude" });
  c.send({ type: "switch_session", id: written.localId });
  await idle();
  c.send({ type: "message", text: "hello" });
  await idle();
  assert.deepEqual(of(c, "session_unowned"), []);
  assert.equal(recorded(written).length, 2);
  assert.equal(written.ownerId, H.people.ada.id);
});

test("without users, a session of nobody is written into and stays nobody's", async function () {
  setPeople(false, []);
  var session = seed("one", null, { vendor: "claude" });
  var project = contextOf(H, "one");
  var inbox = [];
  var ws = { readyState: 1, _clagenticAuthenticated: true, on: function () {}, send: function (data) { inbox.push(JSON.parse(data)); } };
  project.handleConnection(ws, null);
  project.handleMessage(ws, { type: "switch_session", id: session.localId });
  project.handleMessage(ws, { type: "message", text: "hello" });
  await idle();
  assert.deepEqual(inbox.filter(function (m) { return m.type === "session_unowned"; }), []);
  assert.equal(recorded(session).length, 2, JSON.stringify(inbox.filter(function (m) { return m.type === "error"; })));
  assert.equal(session.ownerId, null);
});
