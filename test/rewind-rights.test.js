"use strict";
// Who may rewind a session on a console with several users, and which other
// pages a rewind redraws: real sign-ins and sockets against the real server, the
// real Claude adapter over the stand-in SDK and the real Codex adapter over a
// stand-in app-server.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");

nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);
require("./helpers/codex-app-server-stand-in").install();

// The stand-in answers a fork with the turns it keeps, and every fork is counted.
var forks = [];
var CodexAppServer = require("../lib/yoke/codex-app-server").CodexAppServer;
var standInSend = CodexAppServer.prototype.send;
CodexAppServer.prototype.send = function (method, params) {
  if (method !== "thread/fork") return standInSend.call(this, method, params);
  forks.push(params);
  return Promise.resolve({ thread: { id: "fork-" + forks.length, turns: [{ id: "t1" }] } });
};

var harness = require("./access-harness");

var REASON = "Only the owner of this session, or somebody who may delete sessions, can rewind it.";
var MODES = ["both", "chat", "files"];
var VENDORS = ["claude", "codex"];

var server = null;
var sm = null;
var made = 0;

test.before(async function () {
  server = await harness.start({
    users: [
      { key: "admin", username: "boss", role: "admin" },
      { key: "owner", username: "owner" },
      { key: "member", username: "member" },
      { key: "deleter", username: "deleter", permissions: { sessionDelete: true } },
    ],
    projects: [{ slug: "alpha", visibility: "private", ownerKey: "admin", allowedKeys: ["owner", "member", "deleter"], files: { "kept.txt": "one\n" } }],
    beforeServer: function () {
      var yoke = require("../lib/yoke");
      yoke.createAdapters = function (opts) {
        return {
          adapters: {
            claude: yoke.createAdapter({ vendor: "claude", cwd: opts.cwd }),
            codex: yoke.createAdapter({ vendor: "codex", cwd: opts.cwd, slug: opts.slug }),
          },
          auth: { claude: true, codex: true },
        };
      };
    },
  });
  server.relay.forEachProject(function (ctx) { sm = ctx.sm; });
});

test.after(async function () {
  if (server) await server.stop();
});

function makeSession(vendor, visibility) {
  var n = ++made;
  var session = sm.createSessionRaw({ ownerId: server.people.owner.id, sessionVisibility: visibility || "shared" });
  session.vendor = vendor;
  session.cliSessionId = "thread-" + n;
  session.history = [
    { type: "user_message", text: "first" },
    { type: "message_uuid", uuid: "u1", messageType: "user", turnId: "t1" },
    { type: "delta", text: "answer one" },
    { type: "user_message", text: "second" },
    { type: "message_uuid", uuid: "u2", messageType: "user", turnId: "t2" },
    { type: "delta", text: "answer two" },
  ];
  session.messageUUIDs = [
    { uuid: "u1", type: "user", historyIndex: 1, turnId: "t1" },
    { uuid: "u2", type: "user", historyIndex: 4, turnId: "t2" },
  ];
  sm.saveSessionFile(session);
  return session;
}

// Everything a rewind could change, and every start of an agent.
function stateOf(session) {
  sm.flushSessionBuffer(session);
  var file = fs.readdirSync(sm.sessionsDir).filter(function (f) { return f === session.cliSessionId + ".jsonl"; })[0];
  return {
    thread: session.cliSessionId,
    history: JSON.stringify(session.history),
    uuids: JSON.stringify(session.messageUUIDs),
    file: file ? fs.readFileSync(path.join(sm.sessionsDir, file), "utf8") : null,
    project: fs.readFileSync(path.join(server.dirs.alpha, "kept.txt"), "utf8"),
    queries: (globalThis.__fakeAgentSdkQueries || []).length,
    restores: (globalThis.__fakeAgentSdkRewinds || []).length,
    forks: forks.length,
  };
}

async function open(key) {
  var page = await server.connect("alpha", key);
  assert.equal(page.ok, true, "the page opens: " + page.status);
  return page;
}

async function show(page, session) {
  page.inbox.length = 0;
  page.send({ type: "switch_session", id: session.localId });
  await page.waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
}

// The answer to a rewind message: the preview, the completion or the refusal.
async function ask(page, message) {
  page.inbox.length = 0;
  page.send(message);
  return page.waitFor(function (m) { return /^rewind_(preview_result|complete|error)$/.test(m.type); });
}

function requests() {
  return [{ type: "rewind_preview", uuid: "u2" }].concat(MODES.map(function (mode) {
    return { type: "rewind_execute", uuid: "u2", mode: mode };
  }));
}

async function assertRefused(page, session, label) {
  for (var message of requests()) {
    var before = stateOf(session);
    var answer = await ask(page, message);
    var what = label + ", " + message.type + " " + (message.mode || "");
    assert.equal(answer.type, "rewind_error", what);
    assert.equal(answer.text, REASON, what);
    await harness.settle();
    assert.deepEqual(stateOf(session), before, what + ": nothing changed");
  }
}

test("a member who may not delete sessions is refused another person's session", async function (t) {
  for (var vendor of VENDORS) {
    await t.test(vendor, async function () {
      var session = makeSession(vendor);
      var page = await open("member");
      await show(page, session);
      await assertRefused(page, session, "member");
      page.ws.close();
    });
  }
});

test("the owner, an administrator and whoever may delete sessions rewind a shared session", async function (t) {
  for (var vendor of VENDORS) {
    for (var who of ["owner", "admin", "deleter"]) {
      await t.test(vendor + ": " + who, async function () {
        var session = makeSession(vendor);
        var page = await open(who);
        await show(page, session);
        assert.equal((await ask(page, requests()[0])).type, "rewind_preview_result");
        var restores = (globalThis.__fakeAgentSdkRewinds || []).length;
        var done = await ask(page, { type: "rewind_execute", uuid: "u2", mode: "both" });
        assert.equal(done.type, "rewind_complete", done.text);
        assert.equal(session.messageUUIDs.length, 1, "the conversation is cut");
        if (vendor === "claude") assert.ok((globalThis.__fakeAgentSdkRewinds || []).length > restores, "the files are restored");
        page.ws.close();
      });
    }
  }
});

test("another person's private session is nobody else's to rewind", async function (t) {
  for (var who of ["admin", "deleter"]) {
    await t.test(who + " names it", async function () {
      var session = makeSession("claude", "private");
      var page = await open(who);
      var before = stateOf(session);
      page.send({ type: "switch_session", id: session.localId });
      page.send({ type: "rewind_execute", uuid: "u2", mode: "chat" });
      await harness.settle(400);
      assert.equal(stateOf(session).history, before.history);
      page.ws.close();
    });
    await t.test(who + " had it open when it went private", async function () {
      var session = makeSession("claude");
      var page = await open(who);
      await show(page, session);
      session.sessionVisibility = "private";
      var before = stateOf(session);
      page.inbox.length = 0;
      requests().forEach(page.send);
      await harness.settle(400);
      assert.deepEqual(stateOf(session), before);
      assert.deepEqual(page.inbox.filter(function (m) { return /^rewind_(preview_result|complete)$/.test(m.type); }), []);
      page.ws.close();
    });
  }
});

test("the permission taken away while the page is open is gone for that page", async function () {
  var session = makeSession("claude");
  var page = await open("deleter");
  await show(page, session);
  assert.equal((await ask(page, requests()[0])).type, "rewind_preview_result");
  var url = "/api/admin/users/" + server.people.deleter.id + "/permissions";
  page.inbox.length = 0;
  var res = await server.request("PUT", url, "admin", { permissions: { sessionDelete: false } });
  assert.equal(res.status, 200, res.body);
  try {
    var told = await page.waitFor(function (m) { return m.type === "my_permissions"; });
    assert.equal(told.permissions.sessionDelete, false, "the page is told");
    await assertRefused(page, session, "taken away");
    var again = await open("deleter");
    var first = await again.waitFor(function (m) { return m.type === "my_permissions"; });
    assert.equal(first.permissions.sessionDelete, false, "a new connection is told");
    again.ws.close();
  } finally {
    await server.request("PUT", url, "admin", { permissions: { sessionDelete: true } });
    page.ws.close();
  }
});

test("while the user file cannot be read nothing is rewound", async function () {
  var session = makeSession("claude");
  var page = await open("owner");
  await show(page, session);
  var file = path.join(server.home, "console", "users.json");
  var users = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "{ not json", { mode: 0o600 });
  try {
    var before = stateOf(session);
    page.send({ type: "rewind_execute", uuid: "u2", mode: "chat" });
    await harness.settle(400);
    assert.deepEqual(stateOf(session), before);
  } finally {
    fs.writeFileSync(file, users, { mode: 0o600 });
    page.ws.close();
  }
});

// What a page was sent of a session's history: what lies between the frames
// that open and close a replay.
function replayOf(page) {
  var from = page.inbox.findIndex(function (m) { return m.type === "history_meta"; });
  var to = page.inbox.findIndex(function (m) { return m.type === "history_done"; });
  assert.ok(from === -1 || to > from, "a replay that was opened is closed");
  return from === -1 ? null : page.inbox.slice(from + 1, to);
}

function ofType(page, type) { return page.inbox.filter(function (m) { return m.type === type; }); }

// Each row: the owner rewinds, from one of two pages, a Claude session that a
// member has open too, while another page of the member shows another session.
//   redrawn  which of "second" (the owner's) and "member" are sent the session anew
//   arrange  what holds when the rewind is asked
//   acting   the session has an acting agent, which every page shown it is told again
var REDRAWS = [
  { name: "the conversation", mode: "chat", redrawn: ["second", "member"] },
  { name: "conversation and files", mode: "both", redrawn: ["second", "member"] },
  { name: "files only", mode: "files", redrawn: [] },
  { name: "a member who can no longer read the session", mode: "chat", redrawn: ["second"],
    arrange: function (session) { session.sessionVisibility = "private"; } },
  { name: "a refused rewind", mode: "chat", redrawn: [], actor: "member", refused: true },
  { name: "a session with an acting agent", mode: "chat", redrawn: ["second", "member"], acting: true,
    arrange: function (session) { session.identityActor = { actor: "agent:lead-agent" }; } },
  { name: "a turn running and a permission asked", mode: "chat", redrawn: ["second", "member"],
    arrange: function (session) {
      session.isProcessing = true;
      require("../lib/prompt-registry").promptsFor(sm).open(session, "permission", { toolName: "Bash", toolInput: { command: "true" } });
    } },
];

test("a rewind of the conversation redraws every other page on the session", async function (t) {
  for (var row of REDRAWS) {
    await t.test(row.name, async function () {
      var session = makeSession("claude");
      var pages = { first: await open("owner"), second: await open("owner"), member: await open("member"), elsewhere: await open("member") };
      await show(pages.first, session);
      await show(pages.second, session);
      await show(pages.member, session);
      await show(pages.elsewhere, makeSession("claude"));
      if (row.arrange) row.arrange(session);
      await harness.settle();
      Object.keys(pages).forEach(function (key) { pages[key].inbox.length = 0; });

      // The session a new page of the member would open on.
      var presence = require("../lib/user-presence");
      var remembered = JSON.stringify(presence.getPresence("alpha", server.people.member.id));

      var actor = row.actor ? pages[row.actor] : pages.first;
      actor.send({ type: "rewind_execute", uuid: "u2", mode: row.mode });
      await actor.waitFor(function (m) { return m.type === (row.refused ? "rewind_error" : "rewind_complete"); });
      await harness.settle(300);

      ["second", "member", "elsewhere"].forEach(function (key) {
        var page = pages[key];
        var switched = ofType(page, "session_switched");
        if (row.redrawn.indexOf(key) === -1) {
          assert.deepEqual(switched, [], key + " is not redrawn");
          assert.equal(replayOf(page), null, key + " is sent nothing of the history");
          return;
        }
        assert.deepEqual(switched.map(function (m) { return [m.id, m.redraw, m.isProcessing]; }), [[session.localId, true, false]], key);
        assert.deepEqual(replayOf(page), replayOf(pages.first), key + " has the history of the page that rewound");
        assert.equal(ofType(page, "rewind_complete").length, 1, key + " has one line about the rewind");
        var after = page.inbox.slice(page.inbox.indexOf(switched[0]));
        assert.deepEqual(after.filter(function (m) { return m.type === "permission_request" || (m.type === "status" && m.status === "processing"); }), [], key);
      });
      // A page forgets the actor on session_switched, so it has to follow.
      if (row.acting) ["first"].concat(row.redrawn).forEach(function (key) {
        var told = pages[key].inbox.filter(function (m) { return m.type === "session_switched" || m.type === "session_identity"; });
        assert.deepEqual(told.map(function (m) { return m.type; }), ["session_switched", "session_identity"], key);
        assert.equal(told[1].actor.actor, "agent:lead-agent", key);
      });
      if (row.acting) assert.deepEqual(ofType(pages.elsewhere, "session_identity"), [], "a page on another session is told none");
      assert.equal(JSON.stringify(presence.getPresence("alpha", server.people.member.id)), remembered, "a redraw is not the member coming to the session");
      if (!row.refused) assert.equal(ofType(pages.first, "session_switched")[0].redraw, undefined, "the page that rewound switches as ever");
      Object.keys(pages).forEach(function (key) { pages[key].ws.close(); });
    });
  }
});

// Last: it changes what kind of console this is.
test("the one user of a console for one user rewinds as before", async function () {
  var file = path.join(server.home, "console", "users.json");
  var data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.multiUser = false;
  data.users = data.users.filter(function (u) { return u.id === server.people.owner.id; });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  var session = makeSession("claude");
  var page = await open("owner");
  await show(page, session);
  var done = await ask(page, { type: "rewind_execute", uuid: "u2", mode: "both" });
  assert.equal(done.type, "rewind_complete", done.text);
  page.ws.close();
});
