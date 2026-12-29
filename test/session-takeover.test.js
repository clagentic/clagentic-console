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
  standIns, codexTurn, claudeTurn, claudeQueries, threadCalls, contextOf, browser, bridgeNames, bridge,
} = require("./helpers/session-browser");

var H = null;
var realLog = console.log;
var seq = 0;
var PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
// What the daemon would answer for the server and for each project's switches.
var permissionSettings = {};
var switchedOn = Object.create(null);

test.before(async function () {
  console.log = function () {};
  var projects = ["view", "write", "turn", "plain", "two", "armed", "fresh", "gone", "one", "owned", "private", "loop", "choices", "codex", "deleting", "last", "scheduled", "grants"];
  H = await harness.start({
    users: [
      { key: "ada", username: "ada", role: "admin" },
      { key: "abe", username: "abe", role: "admin" },
      { key: "uma", username: "uma", permissions: { sessionDelete: true } },
    ],
    projects: projects.map(function (slug) { return { slug: slug, visibility: "public", ownerKey: "uma" }; }),
    serverOpts: {
      onGetPermissionSettings: function () { return permissionSettings; },
      onGetProjectMcpServers: function (slug) { return (switchedOn[slug] || []).slice(); },
    },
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
    var question = await ask(ada, Object.assign({ type: "message", vendor: "claude", messageId: "11111111-1111-4111-8111-111111111111", sendId: "sent-" + name }, MESSAGES[name]), "session_unowned");
    await idle();
    assert.equal(question.localId, session.localId);
    assert.equal(question.sendId, "sent-" + name, "the answer names the message it answers");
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
  var second = await ask(abe, takeOver(session), "session_takeover_refused");
  assert.equal(second.text, "This session is not available.");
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

test("a session that is taken over is its new owner's alone until they share it", async function () {
  var sm = contextOf(H, "private").sm;
  var session = seed("private", null, { vendor: "claude" });
  var ada = await open("private", "ada", session);
  var abe = await open("private", "abe", session);
  abe.inbox.length = 0;
  await ask(ada, takeOver(session), "session_has_owner");
  await idle();
  assert.equal(stored("private", session).meta.sessionVisibility, "private");
  assert.equal(of(abe, "session_has_owner")[0].mine, false, "the second administrator is told");
  assert.deepEqual([of(ada, "session_has_owner")[0].readable, of(abe, "session_has_owner")[0].readable], [undefined, false]);
  assert.equal(abe.inbox.filter(function (m) { return m.type === "error" && m.text === "This session is not available."; }).length, 1, "and is no longer on it");
  abe.inbox.length = 0;
  sm.sendAndRecord(session, { type: "delta", text: "after the taking over" });
  var uma = await open("private", "uma", session);
  uma.send({ type: "message", text: "let me in" });
  await idle();
  assert.equal(JSON.stringify(abe.inbox).indexOf("after the taking over"), -1);
  assert.equal(JSON.stringify(uma.inbox).indexOf(session.title), -1, "a member neither sees nor opens it");
  assert.equal(recorded(session).length, 1, "nor writes into it");
  ada.send({ type: "set_session_visibility", sessionId: session.localId, visibility: "shared" });
  await idle();
  assert.equal(session.sessionVisibility, "shared");
});

test("a loop's session that is taken over asks before a tool runs, and the loop's others do not change", async function () {
  var loop = { active: true, iteration: 1, role: "coder", loopId: "loop_2" };
  var session = seed("loop", null, { vendor: "claude" });
  var other = seed("loop", null, { vendor: "claude" });
  // What the loop left in memory on each, and a turn of the finished round.
  var ended = 0;
  [session, other].forEach(function (s) {
    Object.assign(s, { loop: Object.assign({}, loop), loopSettings: { permissionMode: "acceptEdits", disableAllHooks: true }, singleTurn: true, onQueryComplete: function () { ended++; } });
  });
  var round = (await claudeTurn(H, "loop", session)).adapterOptions.CLAUDE;
  assert.deepEqual([round.permissionMode, round.settings.disableAllHooks], ["acceptEdits", true]);
  session.queryInstance.close();
  for (var j = 0; j < 50 && session.queryInstance; j++) await harness.settle(20);
  session.acceptEditsAfterStart = true;
  ended = 0;
  var ada = await open("loop", "ada", session);
  await ask(ada, takeOver(session), "session_has_owner");
  var shown = of(ada, "config_state").pop();
  var before = claudeQueries.length;
  ada.send({ type: "message", text: "my turn" });
  for (var i = 0; i < 50 && claudeQueries.length === before; i++) await harness.settle(20);
  var mine = claudeQueries[before].opts.adapterOptions.CLAUDE;
  assert.deepEqual([shown.mode, mine.permissionMode, (mine.settings || {}).disableAllHooks], [null, undefined, undefined]);
  claudeQueries[before].opts.canUseTool("Bash", { command: "rm -r build" }, { toolUseID: "loop-tool" });
  var asked = await ada.waitFor(function (m) { return m.type === "prompt_request"; });
  assert.equal(asked.kind, "permission");
  session.queryInstance.close();
  await idle();
  assert.equal(ended, 0, "the loop's handler is not set off");
  assert.deepEqual([other.loop, other.loopSettings.disableAllHooks, other.singleTurn, typeof other.onQueryComplete], [loop, true, true, "function"]);
});

test("what somebody else allowed or chose for a session does not go over to its new owner", async function () {
  var sm = contextOf(H, "choices").sm;
  sm._savedDefaultMode = "default";
  var file = path.join(H.home, "extra-settings.json");
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash"], deny: ["WebFetch"] } }));
  var session = seed("choices", null, { vendor: "claude", permissionMode: "acceptEdits", settingsFile: file });
  session.allowedTools = { Bash: true };
  var ada = await open("choices", "ada", session);
  var question = await ask(ada, { type: "message", text: "hi" }, "session_unowned");
  assert.deepEqual([question.settingsFile, question.allowRules], [file, true]);
  await ask(ada, takeOver(session), "session_has_owner");
  var meta = stored("choices", session).meta;
  assert.deepEqual([Object.keys(session.allowedTools), meta.allowedTools, meta.permissionMode, meta.settingsFile], [[], undefined, "default", file]);
});

// A tool of a host's server and one of a browser's server, of two names.
var GRANTED = [["stand", "ping"], ["mine", "browser_only"]];

async function reportBrowser(c) {
  c.send({ type: "mcp_servers_available", hostConnected: true, servers: [
    { name: "mine", tools: [{ name: "browser_only", description: "d", inputSchema: { type: "object", properties: {} } }] },
  ] });
  await idle();
}

// Calls both tools of a started agent. A call the person is asked about reads
// "asked", and its card is answered with `decision` on their page.
async function callBoth(query, c, decision) {
  var out = [];
  for (var pair of GRANTED) {
    c.inbox.length = 0;
    var answered = query.canUseTool("mcp__" + pair[0] + "__" + pair[1], {}, { toolUseID: "grant-" + (++seq), mcpServer: { name: pair[0], source: "sdk" } });
    var early = await Promise.race([answered, idle().then(function () { return null; })]);
    out.push(early ? early.behavior : "asked");
    if (early) continue;
    var card = await c.waitFor(function (m) { return m.type === "prompt_request"; });
    c.send({ type: "permission_response", requestId: card.requestId, decision: decision });
    await answered;
  }
  return out;
}

// The agent the owner's next message starts.
async function startedBy(c) {
  var before = claudeQueries.length;
  c.send({ type: "message", text: "call them" });
  for (var i = 0; i < 100 && claudeQueries.length === before; i++) await harness.settle(20);
  return claudeQueries[before].opts;
}

test("\"Allow for session\" for a host's tool server and a browser's does not go over to a new owner, also after a restart", async function () {
  require("./helpers/mcp-stand-in").writeConfig(["stand"]);
  switchedOn.grants = ["stand", "mine"];
  permissionSettings = { autoApproveReadOnly: false };
  // The yeses are given while the session is one person's, whose browser it has.
  var session = seed("grants", "abe", { vendor: "claude" });
  var abe = await open("grants", "abe", session);
  await reportBrowser(abe);
  await abe.waitFor(function (m) {
    return m.type === "mcp_servers_state" && m.servers.some(function (s) { return s.name === "stand" && !s.hostDown; });
  });
  var query = await claudeTurn(H, "grants", session);
  assert.deepEqual(await callBoth(query, abe, "allow_always"), ["asked", "asked"]);
  assert.deepEqual(await callBoth(query, abe, "deny"), ["allow", "allow"], "both yeses hold");
  assert.deepEqual(Object.keys(session.allowedTools).sort(), ["browser:mcp__mine__browser_only", "mcp__stand__ping"]);
  session.queryInstance.close();
  await idle();
  delete session.ownerId;
  contextOf(H, "grants").sm.saveSessionFile(session);
  abe.ws.close();

  var ada = await open("grants", "ada", session);
  await reportBrowser(ada);
  await ask(ada, takeOver(session), "session_has_owner");
  assert.deepEqual(await callBoth(await startedBy(ada), ada, "deny"), ["asked", "asked"]);
  assert.deepEqual((await ask(ada, { type: "list_session_grants" }, "session_grants")).grants, []);
  assert.equal(stored("grants", session).meta.allowedTools, undefined);

  // The project is loaded anew from what is on disk.
  session.queryInstance.close();
  await idle();
  ada.ws.close();
  H.relay.removeProject("grants");
  H.relay.addProject(H.dirs.grants, "grants", "grants", null, H.people.uma.id);
  var sm = contextOf(H, "grants").sm;
  var again = Array.from(sm.sessions.values()).filter(function (s) { return s.cliSessionId === session.cliSessionId; })[0];
  assert.equal(again.ownerId, H.people.ada.id);
  var back = await open("grants", "ada", again);
  await reportBrowser(back);
  await back.waitFor(function (m) {
    return m.type === "mcp_servers_state" && m.servers.some(function (s) { return s.name === "stand" && !s.hostDown; });
  });
  assert.deepEqual(await callBoth(await startedBy(back), back, "deny"), ["asked", "asked"]);
  assert.deepEqual((await ask(back, { type: "list_session_grants" }, "session_grants")).grants, []);
  assert.equal(stored("grants", again).meta.allowedTools, undefined);
  again.queryInstance.close();
  permissionSettings = {};
});

// The permission mode of a session of nobody, the project's default (`saved`),
// and the one the new owner gets. `loop` is a mode a loop set for itself.
var MODES = [
  { name: "plan, under a default of acceptEdits", own: "plan", saved: "acceptEdits", holds: "plan" },
  { name: "default, under a default of acceptEdits", own: "default", saved: "acceptEdits", holds: "default" },
  { name: "plan, under a default of auto", own: "plan", saved: "auto", holds: "plan" },
  { name: "default, under a default of auto", own: "default", saved: "auto", holds: "default" },
  { name: "auto, under a default of default", own: "auto", saved: "default", holds: "default" },
  { name: "acceptEdits, under a default of default", own: "acceptEdits", saved: "default", holds: "default" },
  { name: "none of its own", own: undefined, saved: "acceptEdits", holds: undefined, shows: null },
  { name: "a loop's session, whose loop ran in another", own: "acceptEdits", loop: "plan", saved: "default", holds: "default" },
];

MODES.forEach(function (row) {
  test("taking over keeps the less approving mode: " + row.name, async function () {
    var sm = contextOf(H, "choices").sm;
    var session = seed("choices", null, { vendor: "claude" });
    sm._savedDefaultMode = sm.currentPermissionMode = row.saved;
    session.permissionMode = row.own;
    if (row.loop) Object.assign(session, { loopSettings: { permissionMode: row.loop }, _loopPermissionMode: row.loop });
    var ada = await open("choices", "ada", session);
    await ask(ada, takeOver(session), "session_has_owner");
    await idle();
    var shown = of(ada, "config_state").pop();
    var before = claudeQueries.length;
    ada.send({ type: "message", text: "my turn" });
    for (var i = 0; i < 50 && claudeQueries.length === before; i++) await harness.settle(20);
    var started = claudeQueries[before].opts.adapterOptions.CLAUDE.permissionMode;
    sm._savedDefaultMode = sm.currentPermissionMode = "default";
    assert.deepEqual([stored("choices", session).meta.permissionMode, shown.mode, started], [row.holds, "shows" in row ? row.shows : row.holds, row.holds]);
  });
});

// The Codex sandbox and approval policy of a session of nobody, and the ones a
// new session of the project would get (`saved`, else the built-in ones).
var CODEX_ACCESS = [
  { name: "looser than the built-in default", own: ["danger-full-access", "never"], holds: ["workspace-write", "on-request"], told: /sandbox is now Workspace.*approval policy is now Ask/ },
  { name: "of a session whose agent is Claude, which is told of none", vendor: "claude", own: ["danger-full-access", "never"], holds: ["workspace-write", "on-request"] },
  { name: "tighter than it", own: ["read-only", "untrusted"], holds: ["read-only", "untrusted"] },
  { name: "equal to it", own: ["workspace-write", "on-request"], holds: ["workspace-write", "on-request"] },
  { name: "empty", own: [undefined, undefined], holds: ["workspace-write", "on-request"] },
  { name: "of a value nobody knows", own: ["everything", "on-request"], holds: ["workspace-write", "on-request"], told: /sandbox is now Workspace/ },
  { name: "one looser and one tighter than the saved default", saved: ["read-only", "never"], own: ["workspace-write", "untrusted"], holds: ["read-only", "untrusted"], told: /sandbox is now Read Only/ },
  { name: "looser than a saved default that is loose too", saved: ["workspace-write", "never"], own: ["danger-full-access", "never"], holds: ["workspace-write", "never"], told: /sandbox is now Workspace/ },
];

CODEX_ACCESS.forEach(function (row) {
  test("taking over keeps the tighter Codex access: " + row.name, async function () {
    var sm = contextOf(H, "codex").sm;
    var session = seed("codex", null, { vendor: row.vendor || "codex" });
    sm._savedDefaultCodexSandbox = row.saved ? row.saved[0] : null;
    sm._savedDefaultCodexApproval = row.saved ? row.saved[1] : null;
    session.codexSandbox = row.own[0];
    session.codexApproval = row.own[1];
    session.codexWebSearch = "live";
    var ada = await open("codex", "ada", session);
    ada.inbox.length = 0;
    var answer = await ask(ada, takeOver(session), "session_has_owner");
    await idle();
    var meta = stored("codex", session).meta;
    assert.deepEqual([meta.codexSandbox, meta.codexApproval, meta.codexWebSearch], row.holds.concat("live"));
    var shown = of(ada, "codex_config").pop();
    assert.deepEqual([shown.sandbox, shown.approval], row.holds);
    if (row.told) assert.match(answer.tightened || "", row.told);
    else assert.equal(answer.tightened, undefined);
  });
});

test("Codex is told the tighter access before the new owner's first turn, on a conversation it holds", async function () {
  var sm = contextOf(H, "codex").sm;
  sm._savedDefaultCodexSandbox = null;
  sm._savedDefaultCodexApproval = null;
  var session = seed("codex", null, { vendor: "codex" });
  session.codexSandbox = "danger-full-access";
  session.codexApproval = "never";
  var loaded = await codexTurn(H, "codex", session);
  assert.equal(loaded.call.params.sandbox, "danger-full-access");
  session.isProcessing = false;
  var ada = await open("codex", "ada", session);
  var other = await open("codex", "abe", session);
  other.inbox.length = 0;
  var before = threadCalls("thread/resume").length;
  await ask(ada, takeOver(session), "session_has_owner");
  ada.send({ type: "message", text: "mine now" });
  for (var i = 0; i < 100 && threadCalls("thread/resume").length === before; i++) await harness.settle(20);
  var told = threadCalls("thread/resume")[before].params;
  assert.deepEqual([told.sandbox, told.approvalPolicy], ["workspace-write", "on-request"]);
  assert.deepEqual(of(other, "session_has_owner").map(function (m) { return m.tightened; }), [undefined], "nobody else is told");
});

// Who is moved when the session on screen is deleted: the person who deleted it,
// whoever opened a session last.
["delete_session", "bulk_delete_sessions"].forEach(function (type) {
  test("after " + type + " of the session on their screen a person is moved, and nobody else", async function () {
    var sm = contextOf(H, "deleting").sm;
    var mine = seed("deleting", "ada");
    var theirs = seed("deleting", "abe");
    var ada = await open("deleting", "ada", mine);
    var abe = await open("deleting", "abe", theirs);
    ada.inbox.length = 0;
    abe.inbox.length = 0;
    ada.send(type === "delete_session" ? { type: type, id: mine.localId } : { type: type, sessionIds: [mine.localId, seed("deleting", "ada").localId] });
    await idle();
    var shown = of(ada, "session_switched").pop();
    assert.ok(shown && sm.sessions.has(shown.id), "put into a session that is there");
    assert.deepEqual(of(abe, "session_switched"), []);
    ada.ws.close();
    abe.ws.close();
    await idle();
  });
});

test("deleting the last session from a page whose own was deleted elsewhere leaves a new one", async function () {
  var sm = contextOf(H, "last").sm;
  var one = seed("last", "ada");
  var two = seed("last", "ada");
  var first = await open("last", "ada", one);
  var second = await open("last", "ada", two);
  assert.deepEqual([...sm.sessions.keys()].slice(-2), [one.localId, two.localId]);
  [...sm.sessions.keys()].slice(0, -2).forEach(function (id) { sm.deleteSessionQuiet(id); });
  assert.equal(sm.sessions.size, 2);
  second.send({ type: "delete_session", id: one.localId });
  await idle();
  first.send({ type: "delete_session", id: two.localId });
  await idle();
  assert.deepEqual([...sm.sessions.values()].map(function (s) { return s.ownerId; }), [H.people.ada.id]);
});

test("what somebody else scheduled is not sent into a session that was taken over and stays private", async function () {
  var service = H.relay.scheduledInput;
  var session = seed("scheduled", null, { vendor: "claude" });
  var made = service.create("scheduled", { target: { sessionId: String(session.localId), sessionIdKind: "console" }, session: session, kind: "once", text: "theirs", createdBy: "test", at: Date.now() + 1500, authorId: H.people.abe.id, authorName: "abe" });
  assert.equal(made.ok, true, made.reason);
  var ada = await open("scheduled", "ada", session);
  await ask(ada, takeOver(session, [made.record.id]), "session_has_owner");
  await harness.settle(1600);
  service.tick();
  var armed = function () { return service.armedForSession("scheduled", session)[0]; };
  for (var i = 0; i < 50 && !(armed() || {}).notSent; i++) await harness.settle(20);
  assert.match((armed() || {}).notSent || "", /session/);
  // And the new owner's list of scheduled texts holds it, with that reason.
  var listed = await ask(ada, { type: "scheduled_input_list_request" }, "scheduled_input_list");
  assert.deepEqual(listed.inputs.map(function (i) { return [i.text, i.notSent]; }), [["theirs", armed().notSent]]);
  assert.equal(recorded(session).length, 1);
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
  assert.equal(written.sessionVisibility, "shared");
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
