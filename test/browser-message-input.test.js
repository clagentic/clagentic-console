"use strict";

// What the console does with browser messages that name a direct-message
// partner, and with a message whose handling raises an error. Real server, real
// sockets (test/access-harness.js).

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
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
    assert.equal(lines.length, 1, "case #" + i);
    assert.match(lines[0], /project=shared client=\S+ type=(\S+) error=Error: handler failed with a second line/);
    assert.equal(lines[0].match(/ type=(\S+)/)[1], cases[i].logged, "case #" + i);
    assert.ok(!/[\r\n]/.test(lines[0]) && !lines[0].includes(TEXT), "case #" + i);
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
