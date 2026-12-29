"use strict";

// What the console does with browser messages that name a direct-message
// partner, and with a message whose handling raises an error. Real server, real
// sockets (test/access-harness.js).

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");

// A message that goes through starts a turn, on the stand-in SDK.
nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

var harness = require("./access-harness");

var REFUSED = "This conversation cannot be opened.";
var FAILED = "This message could not be handled. The reason is in the log of the console.";
var TEXT = "lunch at noon";

var s;
var ids;
var conversationFile;
var uncaught = [];

function noteUncaught(err) { uncaught.push(err); }

test.before(async function () {
  process.on("uncaughtExceptionMonitor", noteUncaught);
  s = await harness.start({
    users: [
      { key: "alice", username: "alice" },
      { key: "bob", username: "bob" },
      { key: "carol", username: "carol" },
    ],
    projects: [{ slug: "shared", visibility: "public" }],
    // A stand-in handler that raises for a marked message of any type, or none.
    beforeServer: function () {
      var team = require("../lib/project-team");
      var attach = team.attachTeam;
      team.attachTeam = function (ctx) {
        var real = attach(ctx);
        var handle = real.handleClientMsg;
        real.handleClientMsg = function (ws, msg) {
          if (msg.raise) throw new Error("handler failed\nwith a second line");
          return handle(ws, msg);
        };
        return real;
      };
      var yoke = require("../lib/yoke");
      yoke.createAdapters = function (opts) {
        return { adapters: { claude: yoke.createAdapter({ vendor: "claude", cwd: opts.cwd }) }, auth: { claude: true } };
      };
    },
  });
  ids = { alice: s.people.alice.id, bob: s.people.bob.id, carol: s.people.carol.id };
  var dm = require("../lib/dm");
  var key = dm.dmKey(ids.alice, ids.bob);
  dm.sendMessage(key, ids.alice, TEXT);
  conversationFile = dm.dmFilePath(key);
});

test.after(async function () {
  process.removeListener("uncaughtExceptionMonitor", noteUncaught);
  if (s) await s.stop();
});

async function client(who) {
  var c = await s.connect("shared", who);
  assert.ok(c.ok);
  return c;
}

// Sends one message and resolves with the first reply that matches.
function ask(c, msg, pred) {
  c.inbox.length = 0;
  c.send(msg);
  return c.waitFor(pred);
}

function ofType(type) {
  return function (m) { return m.type === type; };
}

// Resolves once the server has handled everything this connection sent.
function caughtUp(c) {
  c.send({ type: "dm_list" });
  return c.waitFor(ofType("dm_list"));
}

test("a partner id that is not a user id opens no conversation", async function () {
  var carol = await client("carol");
  var wrong = [
    undefined,
    "",
    ":",
    ids.alice + ":" + ids.bob,
    "z/../../outside",
    7,
    { toString: 1 },
    [ids.alice],
    "a".repeat(5000),
  ];
  for (var i = 0; i < wrong.length; i++) {
    var reply = await ask(carol, { type: "dm_open", targetUserId: wrong[i] }, function (m) {
      return m.type === "error" || m.type === "dm_history";
    });
    assert.deepEqual(reply, { type: "error", text: REFUSED }, "partner id #" + i);
  }
  assert.deepEqual(uncaught, []);
});

test("a message or a favorite that is not a string stores and sends nothing", async function () {
  var alice = await client("alice");
  var bob = await client("bob");
  var key = require("../lib/dm").dmKey(ids.alice, ids.bob);
  var users = require("../lib/users");
  var stored = fs.readFileSync(conversationFile, "utf8");
  await caughtUp(alice);
  await caughtUp(bob);
  alice.inbox.length = 0;
  bob.inbox.length = 0;

  var dropped = [
    { type: "dm_send", dmKey: key, text: { length: 1 } },
    { type: "dm_send", dmKey: key, text: 7 },
    { type: "dm_send", dmKey: [key], text: "hello" },
    { type: "dm_typing", dmKey: [key], typing: true },
    { type: "dm_add_favorite", targetUserId: { id: ids.bob } },
    { type: "dm_add_favorite", targetUserId: 7 },
    { type: "dm_remove_favorite", targetUserId: [ids.bob] },
  ];
  dropped.forEach(function (msg) { alice.send(msg); });
  await caughtUp(alice);
  await caughtUp(bob);

  assert.equal(fs.readFileSync(conversationFile, "utf8"), stored);
  assert.deepEqual(alice.inbox.map(function (m) { return m.type; }), ["dm_list"]);
  assert.deepEqual(bob.inbox.map(function (m) { return m.type; }), ["dm_list"]);
  assert.deepEqual(users.getDmFavorites(ids.alice), []);
  assert.deepEqual(users.getDmHidden(ids.alice), []);
});

test("an error while a message is handled is logged and answered, and the console goes on", async function (t) {
  var alice = await client("alice");
  var bob = await client("bob");
  var lines = [];
  t.mock.method(console, "error", function () { lines.push(Array.from(arguments).join(" ")); });

  var cases = [
    { type: "some_type", logged: "some_type" },
    { logged: "-" },
    { type: 7, logged: "-" },
    { type: { toString: 1 }, logged: "-" },
    { type: "two\nlines", logged: "two_lines" },
  ];
  for (var i = 0; i < cases.length; i++) {
    lines.length = 0;
    var reply = await ask(alice, { type: cases[i].type, raise: true, text: TEXT }, ofType("error"));
    assert.deepEqual(reply, { type: "error", text: FAILED }, "case #" + i);
    // Other parts of the process may write to the error log at any time.
    var failed = lines.filter(function (l) { return l.startsWith("[project-connection] message failed: "); });
    assert.equal(failed.length, 1, "case #" + i);
    assert.match(failed[0], /project=shared client=\S+ type=(\S+) error=Error: handler failed with a second line/);
    assert.equal(failed[0].match(/ type=(\S+)/)[1], cases[i].logged, "case #" + i);
    assert.ok(!/[\r\n]/.test(failed[0]), "case #" + i);
    assert.ok(lines.every(function (l) { return !l.includes(TEXT); }), "case #" + i);
  }
  await caughtUp(alice);
  await caughtUp(bob);
  assert.deepEqual(uncaught, []);
});

test("two users use their conversation, also after one of them is removed", async function () {
  var alice = await client("alice");
  var bob = await client("bob");
  var history = await ask(alice, { type: "dm_open", targetUserId: ids.bob }, ofType("dm_history"));
  assert.equal(history.targetUser.username, "bob");
  assert.deepEqual(history.messages.map(function (m) { return m.text; }), [TEXT]);

  bob.inbox.length = 0;
  alice.send({ type: "dm_typing", dmKey: history.dmKey, typing: true });
  alice.send({ type: "dm_send", dmKey: history.dmKey, text: "see you" });
  assert.equal((await bob.waitFor(ofType("dm_typing"))).userId, ids.alice);
  assert.equal((await bob.waitFor(ofType("dm_message"))).message.text, "see you");

  var list = await ask(alice, { type: "dm_list" }, ofType("dm_list"));
  assert.deepEqual(list.dms.map(function (d) { return d.otherUserId; }), [ids.bob]);

  var added = await ask(alice, { type: "dm_add_favorite", targetUserId: ids.bob }, ofType("dm_favorites_updated"));
  assert.deepEqual(added.dmFavorites, [ids.bob]);
  var removed = await ask(alice, { type: "dm_remove_favorite", targetUserId: ids.bob }, ofType("dm_favorites_updated"));
  assert.deepEqual(removed.dmFavorites, []);

  require("../lib/users").removeUser(ids.bob);
  // A file in the message folder whose name gives no key is left out of the list.
  fs.writeFileSync(path.join(path.dirname(conversationFile), ids.alice + "_not a key.jsonl"), "");
  var after = await ask(alice, { type: "dm_open", targetUserId: ids.bob }, ofType("dm_history"));
  assert.equal(after.targetUser, null);
  assert.deepEqual(after.messages.map(function (m) { return m.text; }), [TEXT, "see you"]);
  var still = await ask(alice, { type: "dm_list" }, ofType("dm_list"));
  assert.deepEqual(still.dms.map(function (d) { return d.otherUserId; }), [ids.bob]);
});

// --- A message's text is text ------------------------------------------------

var NOT_TEXT = "This message was not sent: its text and pasted texts must be plain text.";
var BAD_MESSAGES = [
  { text: ["a list"] },
  { text: 7 },
  { text: { a: "b" } },
  { text: { toString: 1 } },
  { text: "words", pastes: 7 },
  { text: "words", pastes: { length: 0 } },
  { pastes: ["words", 5] },
];

var shared;

function sharedSession() {
  if (!shared) s.relay.forEachProject(function (c) { shared = c; });
  var session = shared.sm.createSessionRaw({ ownerId: ids.alice });
  session.cliSessionId = "text-" + session.localId;
  shared.sm.saveSessionFile(session);
  return session;
}

function fileOf(session) {
  return path.join(shared.sm.sessionsDir, session.cliSessionId + ".jsonl");
}

// What the page is sent between the start and the end of this session's history.
// A page is also sent one on connecting, so this session's own is picked out.
async function show(c, session) {
  c.inbox.length = 0;
  c.send({ type: "switch_session", id: session.localId });
  var from = -1;
  var to = -1;
  for (var i = 0; i < 100 && to === -1; i++) {
    await harness.settle(30);
    from = c.inbox.findIndex(function (m) { return m.type === "session_switched" && m.id === session.localId; });
    to = from === -1 ? -1 : c.inbox.findIndex(function (m, at) { return at > from && m.type === "history_done"; });
  }
  assert.ok(to !== -1, "the history arrives");
  return c.inbox.slice(from + 1, to);
}

test("a message or a mention whose text is not text is refused, and nothing is kept", { timeout: 30000 }, async function () {
  var alice = await client("alice");
  var session = sharedSession();
  await show(alice, session);
  var stored = fs.readFileSync(fileOf(session), "utf8");
  var title = session.title;
  var sends = [
    { type: "message", refusal: { type: "error", text: NOT_TEXT } },
    { type: "user_mention", targetUserId: ids.carol, refusal: { type: "user_mention_error", error: NOT_TEXT } },
  ];
  for (var kind of sends) {
    for (var i = 0; i < BAD_MESSAGES.length; i++) {
      var msg = Object.assign({ type: kind.type, targetUserId: kind.targetUserId }, BAD_MESSAGES[i]);
      var reply = await ask(alice, msg, ofType(kind.refusal.type));
      assert.deepEqual(reply, kind.refusal, kind.type + " #" + i);
    }
  }
  assert.equal(fs.readFileSync(fileOf(session), "utf8"), stored);
  assert.deepEqual([session.history.length, !!session.isProcessing, session.title], [0, false, title]);
  assert.deepEqual(uncaught, []);
});

var ODD_LINES = [
  { type: "user_message", text: "an ordinary message about bananas" },
  { type: "user_message", text: ["a list"] },
  { type: "user_message", text: 7 },
  { type: "user_message", text: { toString: 1 } },
  { type: "user_message", text: "with odd pastes", pastes: 7 },
  { type: "user_message", text: "with mixed pastes", pastes: ["kept", 5] },
  { type: "delta", text: { a: "b" } },
  { type: "mention_response", text: [1] },
  { type: "user_mention", text: 9, pastes: [{}] },
  { type: "user_message", text: "an ordinary message about cherries" },
].map(function (e) { return JSON.stringify(e); });
var SHOWN = [
  ["an ordinary message about bananas"], [""], [""], [""],
  ["with odd pastes"], ["with mixed pastes", ["kept"]],
  [""], [""], ["", []], ["an ordinary message about cherries"],
];

function textsOf(entries) {
  return entries.filter(function (e) { return e.text !== undefined; }).map(function (e) {
    return e.pastes ? [e.text, e.pastes] : [e.text];
  });
}

test("a stored entry that is not text is passed over by searches and views, and stays as it is", { timeout: 30000 }, async function () {
  var session = sharedSession();
  fs.appendFileSync(fileOf(session), ODD_LINES.join("\n") + "\n");
  session._historyLoaded = false; // as after a start: not read yet
  var alice = await client("alice");
  var carol = await client("carol");

  var palette = await s.request("GET", "/api/palette/search?q=cherries", "alice");
  assert.equal(palette.status, 200, palette.body);
  assert.deepEqual(JSON.parse(palette.body).results.map(function (r) { return r.sessionId; }), [session.localId]);
  var list = await ask(alice, { type: "search_sessions", query: "cherries" }, ofType("search_results"));
  assert.deepEqual(list.results.map(function (r) { return r.id; }), [session.localId]);
  var inside = await ask(alice, { type: "search_session_content", id: session.localId, query: "ordinary" }, ofType("search_content_results"));
  assert.deepEqual(inside.hits.map(function (h) { return h.historyIndex; }), [0, 9]);

  assert.deepEqual(textsOf(await show(alice, session)), SHOWN, "opened");
  var back = await ask(alice, { type: "load_more_history", before: ODD_LINES.length, target: 0 }, ofType("history_prepend"));
  assert.deepEqual(textsOf(back.items), SHOWN, "scrolled back");
  assert.deepEqual(textsOf(await show(carol, session)), SHOWN, "a second person");

  await ask(alice, { type: "rename_session", id: session.localId, title: "Renamed" }, ofType("session_list"));
  alice.send({ type: "message", text: "written afterwards", pastes: ["and a paste"] });
  await carol.waitFor(function (m) { return m.type === "user_message" && m.text === "written afterwards"; });
  var lines = fs.readFileSync(fileOf(session), "utf8").split("\n");
  assert.deepEqual(lines.slice(1, 1 + ODD_LINES.length), ODD_LINES);
  assert.deepEqual(uncaught, []);
});
