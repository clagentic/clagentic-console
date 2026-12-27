// A message pushed behind a running turn is delivered when the agent takes it.
// A query that ends first leaves it told as not taken: once, and nothing is sent
// again. A real server and real sessions; the agent is a stand-in.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var crypto = require("crypto");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var { contextOf, until } = require("./helpers/session-browser");
var records = require("../lib/scheduled-input/records");

var H = null;
var realLog = console.log;
var queries = [];
var nextStart = null;    // how the next agent to be made fails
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
    adapter.createQuery = function () {
      var how = nextStart;
      nextStart = null;
      if (how === "no agent") return Promise.reject(new Error("no agent"));
      var query = standInQuery();
      if (how === "after the message") query.endInput = function () { throw new Error("broke after the message"); };
      return Promise.resolve(query);
    };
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

// The console's own end of a turn takes back what waits, drawn by a page or not.
async function endedOverBypass(w) {
  var page = await H.connect(w.slug, "ada");
  page.send({ type: "switch_session", id: w.target.localId });
  await harness.settle(100);
  var mine = [crypto.randomUUID(), crypto.randomUUID()];
  page.send({ type: "message", text: "waiting words", messageId: mine[0] });
  page.send({ type: "message", text: "words sent now", messageId: mine[1], sendNow: true });
  await harness.settle(100);
  var calls = [];
  w.query.setPermissionMode = function (mode) { calls.push("switch " + mode); return Promise.resolve(); };
  w.query.cancelQueuedMessage = function (id) { calls.push("withdraw " + id); return Promise.resolve(true); };
  w.query.emit({ yokeType: "init", permissionMode: "bypassPermissions" });
  await harness.settle(200);
  assert.deepEqual(calls, ["switch default"].concat([w.id].concat(mine).map(function (id) { return "withdraw " + id; })));
  var back = page.inbox.filter(function (m) { return m.type === "queued_message_cancelled" && m.result === "dropped"; });
  assert.deepEqual(back.map(function (m) { return m.messageId; }).sort(), mine.slice().sort(), "each of the person's texts back once");
  assert.equal(notices(w.slug).length, 1, "one notice to the sender");
}

var ROWS = [
  { slug: "stop", name: "a person presses Stop", end: stopByPerson, told: 1 },
  { slug: "bypass", name: "the console ends the turn over Bypass permissions, a person's two waiting too", end: endedOverBypass, told: 1 },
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
    slug: "waits", name: "one waits for a query that takes no more to end, and goes to the next one", told: 1,
    end: async function (w) {
      w.query.acceptsMessages = function () { return false; };
      w.query.stopPending = function () { return false; };
      await w.send("a waiting one");
      var before = queries.length;
      w.query.finish();
      await until(function () { return queries.length > before && queries[before].pushed.length === 1; });
    },
    results: ["not-taken", "delivered"],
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

var HOURLY = { kind: "recurring", every: 3600000, count: 5, at: undefined };

var SCHEDULED = [
  { slug: "fired", name: "Fire now into a turn that is stopped", running: true, outcome: /^not taken: .*confirmed/, state: "done", lines: 1 },
  { slug: "repeat", name: "Fire now of a repeat into a turn that is stopped", running: true, extra: HOURLY, outcome: /^not taken: /, state: "armed", lines: 1 },
  { slug: "unconfirmed", name: "a start that breaks after the agent has the message", start: "after the message", outcome: /^could not be confirmed: /, state: "done", lines: 0 },
  { slug: "noagent", name: "a start that breaks before", start: "no agent", outcome: null, state: "armed", lines: 0 },
];

function notices(slug) {
  return H.relay.scheduledInput.list(slug, { state: "any" }).inputs.filter(function (r) { return r.createdBy === "not-taken"; });
}

function endSender(w) { return H.relay.sessionInput.endSession({ projectSlug: w.slug, sessionId: w.sender.cliSessionId }); }

// Who is told that a message of its own was not taken. The sender is mid-turn
// with a turn of its own.
var NOTICES = [
  { slug: "told", name: "a sender that is a session of this console", notices: 1 },
  { slug: "endedsender", name: "a sender ended on request", before: endSender, notices: 0 },
  { slug: "deletedsender", name: "a sender that was deleted", before: function (w) { w.ctx.sm.deleteSession(w.sender.localId); }, notices: 0 },
  { slug: "declared", name: "a sender only declared", declared: true, notices: 0 },
];

test.before(async function () {
  console.log = function () {};
  H = await harness.start({
    users: [{ key: "ada", username: "ada", role: "admin" }],
    multiUser: false,
    projects: ROWS.map(function (row) { return row.slug; }).concat(SCHEDULED.concat(NOTICES).map(function (row) { return row.slug; }), "told2", "woken", "restart")
      .map(function (slug) { return { slug: slug, visibility: "public", ownerKey: "ada" }; }),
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

// An input of the schedule, sent with Fire now.
async function fireNow(slug, session, extra) {
  var service = H.relay.scheduledInput;
  var made = service.create(slug, Object.assign({ target: records.targetOf(session), session: session, kind: "once", text: "scheduled words", createdBy: "test", at: Date.now() + 3600000 }, extra));
  await service.sendNow(slug, made.record.id, session);
  return function () { return service.list(slug, { state: "any" }).inputs.filter(function (r) { return r.id === made.record.id; })[0]; };
}

SCHEDULED.forEach(function (row) {
  test("a scheduled input: " + row.name, async function () {
    var turn = row.running ? await turnOn(row.slug) : null;
    var session = turn ? turn.session : contextOf(H, row.slug).sm.createSession({ activate: false, ownerId: H.people.ada.id });
    if (!turn) {
      session.cliSessionId = "conversation-" + (++seq);
      // The one step after the hand-over that a stand-in can break.
      session.singleTurn = true;
      nextStart = row.start;
    }
    var record = await fireNow(row.slug, session, row.extra);
    var fired = record().nextAt;
    if (turn) {
      turn.query.requestStop();
      await harness.settle(200);
    }
    if (row.outcome) assert.match(record().lastOutcome, row.outcome);
    assert.equal(record().state, row.state, "a text the agent may have is not armed again");
    if (row.state === "armed" && row.outcome) assert.ok(fired > Date.now(), "a repeat goes on to its next time");
    assert.equal(told(session).length, row.lines);
  });
});

NOTICES.forEach(function (row) {
  test("the notice of a message not taken: " + row.name, async function () {
    var w = await world(row.slug);
    if (row.declared) {
      await H.relay.sessionInput.sendInput({ projectSlug: row.slug, sessionId: w.target.cliSessionId, prompt: "declared words", from: "a script" });
      w.query.emit({ yokeType: "result", userMessageUuids: [w.id] });
    }
    if (row.before) await row.before(w);
    w.query.requestStop();
    await harness.settle(200);
    assert.equal(notices(row.slug).length, row.notices);
  });
});

// A notice that finds its sender busy is tried again some seconds later, so the
// two that need that share the wait.
test("a waiting notice comes once after the sender's turn, causes none itself, and wakes nobody ended since", async function () {
  var w = await world("told2");
  var query = queries[queries.length - 2];
  var ended = await world("woken");
  w.query.requestStop();
  ended.query.requestStop();
  await harness.settle(1500);
  assert.equal(notices("told2").length, 1);
  assert.equal(query.pushed.length, 1, "not into the turn under way");
  await endSender(ended);
  var before = queries.length;
  query.emit({ yokeType: "result", subtype: "success" });
  w.sender.isProcessing = false;
  for (var i = 0; i < 1000 && !(notices("told2")[0].state === "done" && notices("woken")[0].state === "done"); i++) await harness.settle(20);
  var text = query.pushed[query.pushed.length - 1].text;
  assert.match(text, /^Clagentic: Console: of your message to .* at .*, the turn ended before the agent confirmed .* It was not sent again\. It began: "the message"$/);
  assert.equal(queries.length, before, "no agent is started for the ended sender");
  // The sender's own query ends before it takes the notice.
  query.requestStop();
  await harness.settle(200);
  assert.equal(notices("told2").length, 1, "a notice causes no notice");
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
