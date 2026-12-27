// A message pushed behind a running turn is delivered when the agent takes it.
// A query that ends first leaves it told as not taken: once, and nothing is sent
// again. A real server and real sessions; the agent is a stand-in.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var { contextOf, until } = require("./helpers/session-browser");

var H = null;
var realLog = console.log;
var queries = [];
var seq = 0;
var NOT_TAKEN = /turn ended before the agent confirmed the message from /;

// An agent whose turn goes on until the test ends it, and that takes nothing by itself.
function standInQuery() {
  var inbox = [];
  var waiting = null;
  function give(item) { if (waiting) { var w = waiting; waiting = null; w(item); } else inbox.push(item); }
  var query = {
    pushed: [],
    pushMessage: function (text, images, initiator, messageId) { query.pushed.push({ text: text, messageId: messageId }); },
    emit: function (frame) { give({ result: { value: frame, done: false } }); },
    finish: function () { give({ result: { done: true } }); },
    fail: function (error) { give({ error: error }); },
    requestStop: function () { query.finish(); },
    endInput: function () {},
    abort: function () { query.finish(); },
    close: function () { query.finish(); },
    [Symbol.asyncIterator]: function () {
      return {
        next: function () {
          return new Promise(function (resolve, reject) {
            function take(item) { if (item.error) reject(item.error); else resolve(item.result); }
            if (inbox.length) take(inbox.shift()); else waiting = take;
          });
        },
      };
    },
  };
  queries.push(query);
  return query;
}

function standIns() {
  var yoke = require("../lib/yoke");
  yoke.registry.ids().forEach(function (id) { yoke.registry.get(id).probeInstalled = function () { return true; }; });
  yoke.invalidateAuthCache();
  var claude = require("../lib/yoke/adapters/claude");
  var { claudeCapabilities } = require("../lib/yoke/adapters/claude-capabilities");
  var create = claude.createClaudeAdapter;
  claude.createClaudeAdapter = function (opts) {
    var adapter = create(opts);
    adapter.init = function () { return Promise.resolve({ models: [], skills: [], slashCommands: [], capabilities: claudeCapabilities() }); };
    adapter.supportedModels = function () { return Promise.resolve([]); };
    adapter.createQuery = function () { return Promise.resolve(standInQuery()); };
    return adapter;
  };
}

async function turnOn(slug) {
  var ctx = contextOf(H, slug);
  var session = ctx.sm.createSession({ activate: false, ownerId: H.people.ada.id });
  session.cliSessionId = "conversation-" + (++seq);
  ctx.sm.saveSessionFile(session);
  var before = queries.length;
  await ctx.sdk.startQuery(session, "go", undefined, null, "trigger");
  await until(function () { return queries.length > before; });
  session.isProcessing = true;
  return { session: session, query: queries[before] };
}

// A sender and a target, both mid-turn, and one message from the one to the other.
async function world(slug) {
  var sender = await turnOn(slug);
  var target = await turnOn(slug);
  var w = { slug: slug, ctx: contextOf(H, slug), sender: sender.session, target: target.session, query: target.query };
  w.send = function (prompt) {
    return H.relay.sessionInput.sendInput({ projectSlug: slug, sessionId: w.target.cliSessionId, prompt: prompt, senderProject: slug, senderSessionId: String(w.sender.localId) });
  };
  w.answer = await w.send("the message");
  w.id = w.query.pushed[w.query.pushed.length - 1].messageId;
  return w;
}

function told(session) { return session.history.filter(function (h) { return h.type === "info" && NOT_TAKEN.test(h.text); }); }

function outbound(w) {
  return H.relay.outboundQuery.list({ projectSlug: w.slug, sessionId: w.sender.cliSessionId }).messages;
}

async function stopByPerson(w) {
  var page = await H.connect(w.slug, "ada");
  page.send({ type: "switch_session", id: w.target.localId });
  await harness.settle(100);
  page.send({ type: "stop" });
}

var ROWS = [
  { slug: "stop", name: "a person presses Stop", end: stopByPerson, told: 1 },
  { slug: "killed", name: "the process is killed", end: function (w) { w.query.fail(new Error("killed")); }, told: 1 },
  { slug: "ended", name: "the session is ended with end-session", end: function (w) { return H.relay.sessionInput.endSession({ projectSlug: w.slug, sessionId: w.target.cliSessionId }); }, told: 1 },
  {
    slug: "taken", name: "the turn goes on and the agent takes it", told: 0,
    end: function (w) { w.query.emit({ yokeType: "result", userMessageUuids: [w.id] }); w.query.finish(); },
  },
  {
    slug: "later", name: "it runs only as the next turn", told: 0,
    end: function (w) { w.query.emit({ yokeType: "result" }); w.query.emit({ yokeType: "result", userMessageUuids: [w.id] }); w.query.finish(); },
  },
  {
    slug: "newer", name: "one is taken, one not, and a newer query holds a third", told: 1,
    end: async function (w) {
      await w.send("a second one");
      w.query.emit({ yokeType: "result", userMessageUuids: [w.id] });
      await harness.settle(50);
      w.target.queryInstance = null;
      var before = queries.length;
      await w.ctx.sdk.startQuery(w.target, "go on", undefined, null, "trigger");
      await w.send("a third one");
      assert.deepEqual(queries[before].pushed.map(function (p) { return p.text; }).slice(-1), ["a third one"]);
      w.query.finish();
    },
    results: ["delivered", "not-taken", "delivered"],
  },
  {
    slug: "waits", name: "it waits for a query that takes no more to end, and goes to the next one", told: 0,
    end: async function (w) {
      w.query.acceptsMessages = function () { return false; };
      w.query.stopPending = function () { return false; };
      await w.send("a waiting one");
      var before = queries.length;
      w.query.finish();
      await until(function () { return queries.length > before && queries[before].pushed.length === 1; });
    },
    results: ["delivered", "not-taken"],
  },
  {
    slug: "full", name: "the full buffer drops the oldest", told: 1,
    end: async function (w) {
      w.query.acceptsMessages = function () { return false; };
      w.query.stopPending = function () { return false; };
      for (var i = 0; i < 21; i++) await w.send("waiting " + i);
    },
    results: ["delivered", "not-taken"].concat(new Array(20).fill("delivered")),
  },
];

test.before(async function () {
  console.log = function () {};
  H = await harness.start({
    users: [{ key: "ada", username: "ada", role: "admin" }],
    multiUser: false,
    projects: ROWS.map(function (row) { return { slug: row.slug, visibility: "public", ownerKey: "ada" }; })
      .concat({ slug: "restart", visibility: "public", ownerKey: "ada" }),
    beforeServer: standIns,
  });
});

test.after(async function () {
  console.log = realLog;
  if (H) await H.stop();
});

ROWS.forEach(function (row) {
  test("a message from another session behind a turn: " + row.name, async function () {
    var w = await world(row.slug);
    assert.equal(w.answer.result, "delivered");
    assert.equal(w.answer.waitsForTurn, true);
    await row.end(w);
    await harness.settle(200);
    assert.equal(told(w.target).length, row.told, "lines in the session");
    var expected = row.results || [row.told ? "not-taken" : "delivered"];
    assert.deepEqual(outbound(w).map(function (m) { return m.result; }), expected, "one row for one message");
    if (row.told) assert.match(outbound(w).filter(function (m) { return m.result === "not-taken"; })[0].reason, /confirmed/);
  });
});

// Last: it closes every project.
test("a message from another session behind a turn: the console is restarted while it waits", async function () {
  var w = await world("restart");
  var file = path.join(w.ctx.sm.sessionsDir, w.target.cliSessionId + ".jsonl");
  await H.relay.destroyAll();
  // Read before anything else can run: the process may exit at once.
  var lines = fs.readFileSync(file, "utf8").trim().split("\n").map(function (l) { return JSON.parse(l); });
  assert.equal(lines.filter(function (l) { return l.type === "info" && NOT_TAKEN.test(l.text); }).length, 1);
  assert.deepEqual(outbound(w).map(function (m) { return m.result; }), ["not-taken"]);
  await harness.settle(200);
  assert.equal(told(w.target).length, 1, "told once, also when the stream's end comes after");
});
