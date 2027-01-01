"use strict";
// Importing and forking a session on a console with several users and no Linux
// account per person, where only administrators list and import conversations
// made in a terminal: through a real server, real sign-ins and sockets, and
// Claude's own library, with the running agents stood in.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "import-fork-")));
test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });
delete process.env.SUDO_USER;
delete process.env.CLAUDE_CONFIG_DIR;

var REASON = "Only an administrator can import a conversation made in a terminal on this console.";
var THREAD = "codex-thread-from-a-terminal";

var processes = [];
var realExecFile = childProcess.execFile;
childProcess.execFile = function (command, args) {
  processes.push(String((args || []).join(" ")));
  return realExecFile.apply(this, arguments);
};

var CODEX_STAND_IN = path.join(SANDBOX, "codex");
fs.writeFileSync(CODEX_STAND_IN, "#!/bin/sh\necho 'codex-cli 0.162.1'\n", { mode: 0o755 });
process.env.CLAGENTIC_CONSOLE_CODEX_PATH = CODEX_STAND_IN;

var harness = require("./access-harness");
var browsers = require("./helpers/session-browser");
var transcripts = require("./helpers/claude-transcript");

// A project registered through a link to its folder. The harness takes the
// folder relative to one of its own, two levels down in the temp folder.
var LINKED = path.join(SANDBOX, "linked");
fs.mkdirSync(path.join(SANDBOX, "linked.real_dir"));
fs.symlinkSync(path.join(SANDBOX, "linked.real_dir"), LINKED);

var server;
var project;
var consoleHome;
var codexForkIds = 0;
var codexTurns = [];
var codexQueries = [];

test.before(async function () {
  server = await harness.start({
    users: [
      { key: "admin", username: "admin", role: "admin" },
      { key: "alice", username: "alice" },
      { key: "bob", username: "bob" },
    ],
    projects: [
      { slug: "p", visibility: "public", ownerKey: "alice" },
      { slug: "closed", visibility: "private", ownerKey: "admin", allowedKeys: ["alice"] },
      { slug: "linked", folder: path.relative(path.join(os.tmpdir(), "home", "projects"), LINKED), visibility: "public", ownerKey: "alice" },
    ],
    beforeServer: function () {
      browsers.standIns();
      var codexAdapter = require("../lib/yoke/adapters/codex");
      var createAdapter = codexAdapter.createCodexAdapter;
      codexAdapter.createCodexAdapter = function () {
        var adapter = createAdapter.apply(this, arguments);
        var createQuery = adapter.createQuery;
        adapter.createQuery = function (queryOpts) {
          codexQueries.push(queryOpts.adapterOptions.CODEX);
          return createQuery.apply(adapter, arguments);
        };
        return adapter;
      };
      var AppServer = require("../lib/yoke/codex-app-server").CodexAppServer;
      var send = AppServer.prototype.send;
      AppServer.prototype.send = function (method, params) {
        if (method === "turn/start") codexTurns.push(params);
        if (method === "model/list") return Promise.resolve({ data: [{ model: "m", isDefault: true }, { model: "model-own" }] });
        if (method === "thread/list") return Promise.resolve({ data: [{ id: THREAD, preview: "typed into Codex in a terminal", createdAt: 1, updatedAt: 2 }] });
        if (method === "thread/fork") return Promise.resolve({ thread: { id: "codex-copy-" + (++codexForkIds), turns: [{ id: "turn-1" }] } });
        return send.apply(this, arguments);
      };
    },
  });
  project = server.dirs.p;
  consoleHome = process.env.HOME;
});

test.after(async function () {
  if (server) await server.stop();
});

function manager(slug) { return browsers.contextOf(server, slug || "p").sm; }

async function connect(userKey, slug) {
  var client = await server.connect(slug || "p", userKey);
  await harness.settle();
  return client;
}

async function answerTo(client, message, types) {
  function answers() { return client.inbox.filter(function (m) { return types.indexOf(m.type) !== -1; }); }
  var before = answers().length;
  client.send(message);
  return browsers.until(function () { return answers()[before]; });
}

var IDS = {};
function id(name) {
  if (!IDS[name]) IDS[name] = require("crypto").randomUUID();
  return IDS[name];
}

// Runs every row and names each one that does not hold.
async function everyRow(rows, holds) {
  var failed = [];
  for (var row of rows) {
    try {
      await holds(row);
    } catch (e) {
      failed.push(row.name + ": " + e.message.split("\n")[0]);
    }
  }
  assert.deepEqual(failed, []);
}

function textsOf(session) {
  return session.history.map(function (entry) { return entry.text || ""; }).join("\n");
}

// A session of `userKey` with one turn: in Claude's files for Claude, in the
// console's history for Codex. Returns { session, uuid }.
function withTurn(userKey, name, more, slug) {
  var vendor = (more && more.vendor) || "claude";
  var cwd = fs.realpathSync(server.dirs[slug || "p"]);
  var made = vendor === "claude"
    ? transcripts.conversation(consoleHome, id(name), { cwd: cwd, words: name })
    : { userUuid: name + "-uuid", replyUuid: name + "-uuid" };
  var session = manager(slug).createSession(Object.assign({ vendor: vendor, ownerId: userKey ? server.people[userKey].id : null, activate: false }, more || {}));
  session.cliSessionId = id(name);
  session.history.push({ type: "user_message", text: name },
    { type: "message_uuid", uuid: made.userUuid, messageType: "user", turnId: "turn-1" },
    { type: "delta", text: "reply to " + name });
  session.messageUUIDs.push({ uuid: made.userUuid, type: "user", historyIndex: 1, turnId: "turn-1" });
  manager(slug).saveSessionFile(session);
  return { session: session, uuid: made.replyUuid };
}

async function fork(userKey, made, slug) {
  var client = await connect(userKey, slug);
  await answerTo(client, { type: "switch_session", id: made.session.localId }, ["session_switched"]);
  await harness.settle(100);
  var count = manager(slug).sessions.size;
  var from = client.inbox.length;
  var answer = await answerTo(client, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
  await harness.settle(200);
  var said = client.inbox.filter(function (m) { return m.type === "fork_complete" || m.type === "error"; });
  return { client: client, answer: answer, said: said, after: client.inbox.slice(from), added: manager(slug).sessions.size - count, copy: answer.sessionId && manager(slug).sessions.get(answer.sessionId) };
}

function sessionOf(cliSessionId, slug) {
  return Array.from(manager(slug).sessions.values()).filter(function (s) { return s.cliSessionId === cliSessionId; })[0] || null;
}

function storedFiles(slug) { return fs.readdirSync(manager(slug).sessionsDir).filter(function (f) { return f.endsWith(".jsonl"); }).sort(); }

// Every question to an agent or a transcript that could tell what a conversation
// made in a terminal holds, counted as it is asked.
function watchReaders(t, slug) {
  var asked = [];
  var sdk = browsers.contextOf(server, slug || "p").sdk;
  [[sdk, "listAllVendorSessions"], [sdk, "listStoredSessions"], [sdk, "findVendorSessionInfo"],
    [require("../lib/cli-sessions"), "listCliSessions"], [require("../lib/cli-sessions"), "readCliSessionHistory"]].forEach(function (pair) {
    var real = pair[0][pair[1]];
    t.mock.method(pair[0], pair[1], function () {
      asked.push(pair[1]);
      return real.apply(this, arguments);
    });
  });
  return asked;
}

test("without Linux accounts, an ordinary user is told why and gets no list of the conversations made in a terminal", async function (t) {
  var rows = [{ name: "a public project", slug: "p" }, { name: "a private project that lets them in", slug: "closed" }];
  await everyRow(rows, async function (row) {
    var words = "words typed in a terminal for " + row.slug;
    transcripts.conversation(consoleHome, id(words), { cwd: fs.realpathSync(server.dirs[row.slug]), words: words });
    var alice = await connect("alice", row.slug);
    var asked = watchReaders(t, row.slug);
    var answer = await answerTo(alice, { type: "list_cli_sessions" }, ["cli_session_list", "error"]);
    await harness.settle(200);
    var seen = asked.slice();
    t.mock.restoreAll();
    assert.equal(answer.type, "error", row.name + ": answered with " + answer.type);
    assert.equal(answer.text, REASON, row.name);
    assert.deepEqual(alice.inbox.filter(function (m) { return m.type === "cli_session_list"; }), [], row.name);
    assert.equal(JSON.stringify(alice.inbox).indexOf(words), -1, row.name + ": the words");
    assert.deepEqual(seen, [], row.name + ": asked");
    var admin = await connect("admin", row.slug);
    var positive = watchReaders(t, row.slug);
    var list = await answerTo(admin, { type: "list_cli_sessions" }, ["cli_session_list"]);
    assert.ok(positive.indexOf("listAllVendorSessions") !== -1, row.name + ": the watch sees a list");
    t.mock.restoreAll();
    assert.ok(list.sessions.some(function (s) { return s.sessionId === id(words) && s.firstPrompt === words; }), row.name + ": the administrator's list");
  });
});

test("without Linux accounts, an ordinary user's import is refused before anything is read or made", async function (t) {
  var words = "not yet imported";
  transcripts.conversation(consoleHome, id(words), { cwd: project, words: words });
  var rows = [
    { name: "a Claude conversation from a terminal", cliSessionId: id(words) },
    { name: "a Codex thread from a terminal", cliSessionId: THREAD },
    { name: "an id that is nowhere", cliSessionId: id("nowhere") },
  ];
  await everyRow(rows, async function (row) {
    var alice = await connect("alice");
    var files = storedFiles();
    var sessions = manager().sessions.size;
    var asked = watchReaders(t);
    var answer = await answerTo(alice, { type: "resume_session", cliSessionId: row.cliSessionId }, ["session_switched", "error"]);
    await harness.settle(200);
    var seen = asked.slice();
    t.mock.restoreAll();
    assert.equal(answer.type, "error", row.name + ": answered with " + answer.type);
    assert.equal(answer.text, "Could not resume this session: " + REASON, row.name + ": " + (answer.text || answer.error));
    assert.equal(sessionOf(row.cliSessionId), null, row.name + ": no session");
    assert.equal(manager().sessions.size, sessions, row.name);
    assert.deepEqual(storedFiles(), files, row.name + ": no file");
    assert.deepEqual(seen, [], row.name + ": read");
    assert.equal(JSON.stringify(alice.inbox).indexOf(words), -1, row.name + ": the words");
  });
  var admin = await connect("admin");
  var list = await answerTo(admin, { type: "list_cli_sessions" }, ["cli_session_list"]);
  assert.ok(list.sessions.some(function (s) { return s.sessionId === id(words); }), "the administrator still sees it");
});

test("without Linux accounts, a session the console knows is resumed by who may see it", async function () {
  var rows = [
    { name: "their own", owner: "alice", visibility: "private", opens: true },
    { name: "somebody else's shared one", owner: "bob", visibility: "shared", opens: true },
    { name: "somebody else's private one", owner: "bob", visibility: "private", opens: false },
    { name: "one without an owner", owner: null, visibility: "shared", opens: false },
    { name: "their own, held in memory, whose stored file is missing", owner: "alice", visibility: "private", opens: true, fileGone: true },
  ];
  await everyRow(rows, async function (row) {
    var made = withTurn(row.owner || "bob", "known: " + row.name, { sessionVisibility: row.visibility });
    if (!row.owner) {
      made.session.ownerId = null;
      manager().saveSessionFile(made.session);
    }
    if (row.fileGone) {
      manager().flushSessionBuffer(made.session);
      fs.unlinkSync(path.join(manager().sessionsDir, made.session.cliSessionId + ".jsonl"));
    }
    var sessions = manager().sessions.size;
    var alice = await connect("alice");
    var answer = await answerTo(alice, { type: "resume_session", cliSessionId: made.session.cliSessionId }, ["session_switched", "error"]);
    if (row.opens) {
      assert.equal(answer.type, "session_switched", row.name + ": " + (answer.text || answer.error));
      assert.equal(answer.id, made.session.localId, row.name);
    } else {
      assert.equal(answer.type, "error", row.name);
      assert.equal(answer.error, "Access denied", row.name);
    }
    assert.equal(manager().sessions.size, sessions, row.name);
  });
});

test("without Linux accounts, injected input reaches a stored session whoever it belongs to", async function () {
  var rows = [{ name: "a person's private session", owner: "bob" }, { name: "a session without an owner", owner: null }];
  await everyRow(rows, async function (row) {
    var made = withTurn(row.owner || "bob", "injected into " + row.name, { sessionVisibility: "private" });
    if (!row.owner) {
      made.session.ownerId = null;
      manager().saveSessionFile(made.session);
    }
    manager().flushSessionBuffer(made.session);
    manager().sessions.delete(made.session.localId);
    var result = await server.relay.sessionInput.sendInput({ projectSlug: "p", sessionId: made.session.cliSessionId, prompt: "from outside" });
    if (row.owner) assert.equal(result.ok, true, row.name + ": " + result.reason);
    var back = sessionOf(made.session.cliSessionId);
    assert.ok(back, row.name + ": resumed: " + result.reason);
    assert.equal(back.ownerId || null, row.owner ? server.people[row.owner].id : null, row.name);
  });
});

function usersFile() { return path.join(server.home, "console", "users.json"); }

function editUsers(change) {
  var data = JSON.parse(fs.readFileSync(usersFile(), "utf8"));
  change(data);
  fs.writeFileSync(usersFile(), JSON.stringify(data), { mode: 0o600 });
}

function setRole(userKey, role) {
  editUsers(function (data) {
    data.users.filter(function (u) { return u.id === server.people[userKey].id; })[0].role = role;
  });
}

// A change of any person's permissions makes the console look at rights again.
async function lookAtRights() {
  var url = "/api/admin/users/" + server.people.bob.id + "/permissions";
  var res = await server.request("PUT", url, "admin", { permissions: { sessionDelete: false } });
  assert.equal(res.status, 200, res.body);
}

async function toldOf(client, act) {
  function told() { return client.inbox.filter(function (m) { return m.type === "my_permissions"; }); }
  var before = told().length;
  await act();
  return browsers.until(function () { return told()[before]; });
}

async function listAnswer(client) {
  return (await answerTo(client, { type: "list_cli_sessions" }, ["cli_session_list", "error"])).type;
}

test("without Linux accounts, the page is told the reason and follows the role in the user file", async function () {
  var page = await connect("alice");
  var first = await page.waitFor(function (m) { return m.type === "my_permissions"; });
  assert.equal(first.importRefusal, REASON, "an ordinary user, on connect");
  assert.equal((await page.waitFor(function (m) { return m.type === "my_permissions"; })).permissions.sessionDelete, false);
  var admin = await connect("admin");
  assert.equal((await admin.waitFor(function (m) { return m.type === "my_permissions"; })).importRefusal, "", "an administrator");
  try {
    setRole("alice", "admin");
    assert.equal(await listAnswer(page), "cli_session_list", "made an administrator: the next request");
    assert.equal((await toldOf(page, lookAtRights)).importRefusal, "", "made an administrator: the open page");
    setRole("alice", "user");
    assert.equal(await listAnswer(page), "error", "made a user again: the next request");
    assert.equal((await toldOf(page, lookAtRights)).importRefusal, REASON, "made a user again: the open page");
    var again = await connect("alice");
    assert.equal((await again.waitFor(function (m) { return m.type === "my_permissions"; })).importRefusal, REASON, "a new connection");
  } finally {
    setRole("alice", "user");
  }
});

test("without Linux accounts, nothing is listed or imported for a person whose record cannot be had", async function (t) {
  var words = "waiting in a terminal";
  transcripts.conversation(consoleHome, id(words), { cwd: project, words: words });
  var rows = [
    { name: "a user file that cannot be read", edit: function () { fs.writeFileSync(usersFile(), "{ not json", { mode: 0o600 }); }, logged: true },
    { name: "a person who is gone", edit: function () {
      editUsers(function (data) { data.users = data.users.filter(function (u) { return u.id !== server.people.alice.id; }); });
    } },
  ];
  await everyRow(rows, async function (row) {
    var page = await connect("alice");
    var files = storedFiles();
    var users = fs.readFileSync(usersFile(), "utf8");
    var lines = [];
    var asked = watchReaders(t);
    t.mock.method(console, "error", function () { lines.push(Array.prototype.join.call(arguments, " ")); });
    try {
      row.edit();
      page.inbox.length = 0;
      page.send({ type: "list_cli_sessions" });
      page.send({ type: "resume_session", cliSessionId: id(words) });
      await harness.settle(400);
    } finally {
      fs.writeFileSync(usersFile(), users, { mode: 0o600 });
      var seen = asked.slice();
      t.mock.restoreAll();
    }
    assert.deepEqual(seen, [], row.name + ": asked");
    assert.deepEqual(page.inbox.filter(function (m) { return m.type === "cli_session_list" || m.type === "session_switched"; }), [], row.name);
    assert.equal(sessionOf(id(words)), null, row.name);
    assert.deepEqual(storedFiles(), files, row.name);
    if (row.logged) assert.ok(lines.some(function (l) { return /user file cannot be read/.test(l); }), row.name + ": the log: " + lines.join(" | "));
  });
});

test("without Linux accounts, an administrator lists and imports, and renaming and helper texts work", async function () {
  transcripts.conversation(consoleHome, id("from a terminal"), { cwd: project, words: "made in a terminal" });
  var admin = await connect("admin");
  var list = await answerTo(admin, { type: "list_cli_sessions" }, ["cli_session_list"]);
  assert.ok(list.sessions.some(function (s) { return s.sessionId === id("from a terminal") && s.firstPrompt === "made in a terminal"; }), "listed");
  var opened = await answerTo(admin, { type: "resume_session", cliSessionId: id("from a terminal") }, ["session_switched", "error"]);
  assert.equal(opened.type, "session_switched", opened.text);
  assert.equal(opened.forkRefusal, undefined);
  var session = manager().sessions.get(opened.id);
  assert.equal(session.ownerId || null, null, "no owner is set");
  assert.match(textsOf(session), /made in a terminal/);

  var mine = withTurn("alice", "renamed words");
  var owner = await connect("alice");
  transcripts.helperAgent(consoleHome, id("renamed words"), "ab12", { cwd: project, words: "what a helper was asked" });
  await answerTo(owner, { type: "switch_session", id: mine.session.localId }, ["session_switched"]);
  var helper = await answerTo(owner, { type: "get_subagent_messages", sessionId: mine.session.localId, agentId: "ab12" }, ["subagent_transcript"]);
  assert.match(JSON.stringify(helper), /what a helper was asked/);

  owner.send({ type: "rename_session", id: mine.session.localId, title: "A new name" });
  var file = path.join(transcripts.folderOf(consoleHome, project), id("renamed words") + ".jsonl");
  await browsers.until(function () { return fs.readFileSync(file, "utf8").indexOf("A new name") !== -1; }, 8000);
  assert.deepEqual(processes.filter(function (line) { return /account-conversations/.test(line); }), [], "no process of an account");
});

test("without Linux accounts, an administrator's import has no owner and writing into it asks", async function () {
  transcripts.conversation(consoleHome, id("imported by an administrator"), { cwd: project, words: "made in a terminal too" });
  var admin = await connect("admin");
  var opened = await answerTo(admin, { type: "resume_session", cliSessionId: id("imported by an administrator") }, ["session_switched", "error"]);
  assert.equal(opened.type, "session_switched", opened.text);
  var session = manager().sessions.get(opened.id);
  assert.equal(session.ownerId || null, null);
  var asked = await answerTo(admin, { type: "message", text: "hello" }, ["session_unowned"]);
  assert.equal(asked.localId, session.localId);
  assert.equal(session.ownerId || null, null);
});

test("the copy of a fork belongs to the person who forks, who can open it", async function () {
  var rows = [
    { name: "another's shared Claude session", vendor: "claude", owner: "alice", forker: "bob", visibility: "shared" },
    { name: "another's shared Codex session", vendor: "codex", owner: "alice", forker: "bob", visibility: "shared" },
    { name: "their own private Claude session", vendor: "claude", owner: "alice", forker: "alice", visibility: "private" },
    { name: "their own private Codex session", vendor: "codex", owner: "bob", forker: "bob", visibility: "private" },
    { name: "a Claude session of nobody", vendor: "claude", owner: null, forker: "admin", visibility: "shared", copy: "private" },
    { name: "a session of a visibility nobody knows", vendor: "claude", owner: "alice", forker: "alice", visibility: "team", copy: "private" },
  ];
  await everyRow(rows, async function (row) {
    var made = withTurn(row.owner, row.name, { vendor: row.vendor, sessionVisibility: row.visibility });
    var before = JSON.stringify(made.session.history);
    var forked = await fork(row.forker, made);
    assert.equal(forked.answer.type, "fork_complete", row.name + ": " + forked.answer.text);
    assert.deepEqual(forked.said.map(function (m) { return m.type; }), ["fork_complete"], row.name);
    assert.equal(forked.copy.ownerId, server.people[row.forker].id, row.name + ": the owner");
    assert.equal(forked.copy.sessionVisibility, row.copy || row.visibility, row.name + ": the visibility");
    assert.equal(forked.copy.vendor, row.vendor, row.name + ": the agent");
    assert.match(textsOf(forked.copy), new RegExp(row.name), row.name + ": the history");
    assert.equal(JSON.stringify(made.session.history), before, row.name + ": the original");
    await answerTo(forked.client, { type: "switch_session", id: forked.copy.localId }, ["session_switched"]);
  });
});

// The settings a session holds of its own, and saved defaults that differ from each.
var CLAUDE_OWN = {
  agentName: "agent-a", model: "model-own", effort: "high", betas: [], thinking: "enabled", thinkingBudget: 4321,
  promptExpiryMinutes: 7,
};
var CODEX_OWN = {
  model: "model-own", effort: "high", codexApproval: "never", codexSandbox: "read-only", codexWebSearch: "live",
};
var SAVED = {
  _savedDefaultEffort: "low", _savedDefaultBetas: ["beta-default"], _savedDefaultThinking: "disabled",
  _savedDefaultThinkingBudget: 1111, _savedDefaultCodexApproval: "on-request", _savedDefaultCodexSandbox: "workspace-write",
  _savedDefaultCodexWebSearch: "cached",
};
var SETTING_KEYS = Object.keys(Object.assign({}, CLAUDE_OWN, CODEX_OWN));

function settingsOf(session) {
  return Object.fromEntries(SETTING_KEYS.map(function (key) { return [key, session[key] === null ? undefined : session[key]]; }));
}

// What a session made now, with nothing of its own, is given.
function defaultSettings() {
  return settingsOf(manager().createSessionRaw({}));
}

// The meta line of a session's file, as it is on disk now.
function metaOf(session) {
  manager().flushSessionBuffer(session);
  return JSON.parse(fs.readFileSync(path.join(manager().sessionsDir, session.cliSessionId + ".jsonl"), "utf8").split("\n")[0]);
}

// The project's sessions as a console started now would load them.
function restarted() {
  var sm = require("../lib/sessions").createSessionManager({ cwd: project, send: function () {}, sendTo: function () {}, sendEach: function () {} });
  assert.equal(sm.sessionsDir, manager().sessionsDir);
  return sm;
}

function afterRestart(cliSessionId) {
  return Array.from(restarted().sessions.values()).filter(function (s) { return s.cliSessionId === cliSessionId; })[0];
}

function savedDefaults(t, values) {
  var sm = manager();
  var before = Object.assign({}, sm);
  Object.assign(sm, values);
  t.after(function () { Object.keys(values).forEach(function (key) { sm[key] = before[key]; }); });
}

function toldCodex(message) { return [message.approval, message.sandbox, message.webSearch]; }

async function firstCodexTurn(session) {
  var before = codexTurns.length;
  var thread = (await browsers.codexTurn(server, "p", session)).call.params;
  var turn = await browsers.until(function () { return codexTurns[before]; });
  // Web search is handed to the agent's adapter with the query.
  return [thread.approvalPolicy, thread.sandbox, codexQueries[codexQueries.length - 1].webSearchMode, thread.model, turn.effort];
}

test("a copy takes the session's own settings and the settings file, never what was allowed, or is not made", async function (t) {
  savedDefaults(t, Object.assign({ _savedDefaultMode: "default" }, SAVED));
  var settings = transcripts.write(path.join(SANDBOX, "settings.json"), "{\"permissions\":{\"deny\":[\"Bash\"]}}");
  var rows = [
    { name: "Claude settings of its own", vendor: "claude", own: CLAUDE_OWN },
    { name: "Codex settings of its own", vendor: "codex", own: CODEX_OWN },
    { name: "another's Codex settings", vendor: "codex", forker: "bob", own: Object.assign({ promptExpiryMinutes: 7 }, CODEX_OWN), dropped: ["promptExpiryMinutes"] },
    { name: "another's prompt expiry, by an ordinary user", vendor: "claude", forker: "bob", own: CLAUDE_OWN, dropped: ["promptExpiryMinutes"] },
    { name: "another's prompt expiry, by an administrator", vendor: "claude", own: { promptExpiryMinutes: 0 } },
    { name: "nothing of its own", vendor: "claude", own: {} },
    { name: "Codex with nothing of its own", vendor: "codex", own: {} },
    // The mode of the source, the project's default, and the copy's.
    { name: "plan", mode: "plan", project: "auto", want: "plan" },
    { name: "default", mode: "default", project: "bypassPermissions", want: "default" },
    { name: "dontAsk", mode: "dontAsk", project: "acceptEdits", want: "dontAsk" },
    { name: "acceptEdits against auto", mode: "acceptEdits", project: "auto", want: "acceptEdits" },
    { name: "auto against bypassPermissions", mode: "auto", project: "bypassPermissions", want: "auto" },
    { name: "auto against default", mode: "auto", project: "default", want: "default" },
    { name: "auto against plan", mode: "auto", project: "plan", want: "plan" },
    { name: "auto against acceptEdits", mode: "auto", project: "acceptEdits", want: "acceptEdits" },
    { name: "bypassPermissions against acceptEdits", mode: "bypassPermissions", project: "acceptEdits", want: "acceptEdits" },
    { name: "bypassPermissions against itself", mode: "bypassPermissions", project: "bypassPermissions", want: "default" },
    { name: "with its file gone", vendor: "claude", gone: true },
    { name: "Codex with its file gone", vendor: "codex", gone: true },
  ];
  await everyRow(rows, async function (row) {
    var vendor = row.vendor || "claude";
    var forker = row.forker || "admin";
    var made = withTurn("alice", "copied: " + row.name, { vendor: vendor });
    Object.assign(made.session, row.own || {});
    made.session.settingsFile = row.gone ? path.join(SANDBOX, "no-such-settings.json") : settings;
    made.session.permissionMode = row.mode || "default";
    made.session.allowedTools.Bash = true;
    manager()._savedDefaultMode = row.project || "default";
    var expected = defaultSettings();
    var own = Object.assign({}, row.own);
    (row.dropped || []).forEach(function (key) { delete own[key]; });
    Object.assign(expected, own);

    var forked = await fork(forker, made);
    if (row.gone) {
      assert.deepEqual(forked.said.map(function (m) { return m.type; }), ["error"], row.name + ": one message");
      assert.match(forked.answer.text, /^Fork failed: .*settings file/, row.name);
      assert.equal(forked.added, 0, row.name + ": no session");
      return;
    }
    assert.equal(forked.answer.type, "fork_complete", row.name + ": " + forked.answer.text);
    var copy = forked.copy;
    assert.equal(copy.ownerId, server.people[forker].id, "the owner");
    assert.equal(copy.settingsFile, settings);
    assert.equal(copy.permissionMode, row.want || "default", "the mode");
    assert.deepEqual(Object.keys(copy.allowedTools), [], "allowed");
    assert.deepEqual(settingsOf(copy), expected, "the copy");
    var meta = metaOf(copy);
    assert.deepEqual(settingsOf(meta), expected, "its file");
    assert.equal(meta.permissionMode, row.want || "default", "the mode in its file");
    if (!row.own) return;
    var again = afterRestart(copy.cliSessionId);
    assert.deepEqual(settingsOf(again), expected, "after a restart");

    var config = forked.after.filter(function (m) { return m.type === "config_state"; })[0];
    assert.ok(config, "a config_state for the copy");
    if (row.own.model) {
      assert.deepEqual([config.model, config.effort], [expected.model, expected.effort], "the page");
    }
    if (vendor === "claude" && row.own.thinking) {
      assert.deepEqual([config.betas, config.thinking, config.thinkingBudget], [[], "enabled", 4321], "the page");
    }
    if (vendor === "codex" && row.own.codexSandbox) {
      var codex = forked.after.filter(function (m) { return m.type === "codex_config"; }).pop();
      assert.ok(codex, "a codex_config for the copy");
      assert.deepEqual(toldCodex(codex), ["never", "read-only", "live"], "the page");
      assert.deepEqual(await firstCodexTurn(copy), ["never", "read-only", "live", "model-own", "high"], "the first turn");
    }
  });
});

// A session of alice's that only its file holds: written with `values`, then
// dropped from memory.
function storedOnly(name, vendor, values) {
  var made = withTurn("alice", name, { vendor: vendor });
  Object.assign(made.session, values);
  manager().saveSessionFile(made.session);
  manager().flushSessionBuffer(made.session);
  manager().sessions.delete(made.session.localId);
  return made.session.cliSessionId;
}

async function takeUp(how, cliSessionId) {
  if (how === "send-input") {
    var result = await server.relay.sessionInput.sendInput({ projectSlug: "p", sessionId: cliSessionId, prompt: "from outside" });
    assert.equal(result.ok, true, result.reason);
  } else {
    var admin = await connect("admin");
    var answer = await answerTo(admin, { type: "resume_session", cliSessionId: cliSessionId }, ["session_switched", "error"]);
    assert.equal(answer.type, "session_switched", answer.text || answer.error);
  }
  await harness.settle(100);
  return sessionOf(cliSessionId);
}

test("a stored session that is taken up again has its own settings, and its file keeps them", async function (t) {
  savedDefaults(t, SAVED);
  var settings = transcripts.write(path.join(SANDBOX, "stored-settings.json"), "{}");
  var rows = [
    { name: "Codex from the page", vendor: "codex", how: "page", own: CODEX_OWN },
    { name: "Codex by send-input", vendor: "codex", how: "send-input", own: CODEX_OWN },
    { name: "Claude from the page", vendor: "claude", how: "page", own: CLAUDE_OWN },
    { name: "Claude by send-input", vendor: "claude", how: "send-input", own: CLAUDE_OWN },
    { name: "an import from the terminal", how: "page", imported: true, own: {} },
  ];
  await everyRow(rows, async function (row) {
    var expected = Object.assign(defaultSettings(), row.own);
    var cliSessionId;
    if (row.imported) {
      cliSessionId = id("taken up: " + row.name);
      transcripts.conversation(consoleHome, cliSessionId, { cwd: fs.realpathSync(project), words: row.name });
    } else {
      cliSessionId = storedOnly("taken up: " + row.name, row.vendor, Object.assign({ settingsFile: settings }, row.own));
    }
    var back = await takeUp(row.how, cliSessionId);
    assert.deepEqual(settingsOf(back), expected, "the session");
    assert.deepEqual(settingsOf(metaOf(back)), expected, "its file");
    manager().saveSessionFile(back);
    assert.deepEqual(settingsOf(metaOf(back)), expected, "its file after the next save");
  });
});

test("a stored value that does not hold is refused alike at the start and when a session is taken up again", async function (t) {
  savedDefaults(t, SAVED);
  var bad = {
    model: "model-own", effort: 5, betas: ["beta-own", 5], thinking: 7, thinkingBudget: -1, promptExpiryMinutes: "10",
    codexApproval: "never", codexSandbox: "wide-open", codexWebSearch: "",
  };
  var cliSessionId = storedOnly("a record that holds anything", "codex", {});
  var file = path.join(manager().sessionsDir, cliSessionId + ".jsonl");
  var lines = fs.readFileSync(file, "utf8").split("\n");
  lines[0] = JSON.stringify(Object.assign(JSON.parse(lines[0]), bad));
  fs.writeFileSync(file, lines.join("\n"));

  var warned = t.mock.method(console, "warn", function () {});
  function refusals() {
    return warned.mock.calls.map(function (c) { return String(c.arguments[0]); }).filter(function (line) { return line.indexOf(cliSessionId) !== -1; });
  }
  var rows = [
    {
      name: "loaded at the start",
      read: function () {
        var sm = restarted();
        Object.assign(sm, SAVED);
        sm.adoptDefaultSettings();
        return Array.from(sm.sessions.values()).filter(function (s) { return s.cliSessionId === cliSessionId; })[0];
      },
    },
    { name: "taken up again", read: function () { return takeUp("page", cliSessionId); } },
  ];
  var expected = Object.assign(defaultSettings(), { model: "model-own", betas: ["beta-own"], codexApproval: "never" });
  await everyRow(rows, async function (row) {
    var before = refusals().length;
    var session = await row.read();
    assert.deepEqual(settingsOf(session), expected, "the session");
    var said = refusals().slice(before);
    assert.equal(said.length, 1, "one log line");
    assert.match(said[0], /saved Codex sandbox "?wide-open"? .*refused; using the default/);
  });
});

test("every value a session's file can hold is taken over by a copy or left out on purpose", function () {
  var leftOut = [
    // Of this record and this conversation.
    "type", "localId", "cliSessionId", "title", "createdAt", "lastRewindUuid", "turnCount",
    "titleAutoGenerated", "titleManuallySet", "titleProvisional", "titleFromAgent", "titleUnsent", "titleSettled",
    // Who it belongs to and how it may be approved: decided by the fork itself.
    "ownerId", "sessionVisibility", "permissionMode", "modeChosen", "allowedTools",
    // Marks and state of the one session.
    "bookmarked", "archived", "keepAlive", "promptRemindersOff", "favoriteOrder", "sessionName", "endedBy",
    "endedAt", "loop", "pendingAutoResume", "pendingAutoResumeReason", "pendingAutoResumeAgents", "identity",
    "queuedChat", "givenBack",
  ];
  var written = require("./helpers/source-body").bodyOf(fs.readFileSync(path.join(__dirname, "..", "lib", "sessions.js"), "utf8"), "function buildMetaLine");
  var first = /var metaObj = \{([^}]*)\}/.exec(written)[1];
  var names = Array.from(first.matchAll(/(\w+):/g)).concat(Array.from(written.matchAll(/metaObj\.(\w+)\s*=/g))).map(function (m) { return m[1]; });
  var codex = require("../lib/codex-values");
  assert.match(written, /metaObj\[field\] = session\[field\]/);
  names = names.concat(codex.CODEX_KEYS.map(codex.codexSessionField));
  var every = Object.fromEntries(names.map(function (name) { return [name, 1]; }));
  var taken = Object.keys(require("../lib/session-settings").carriedSessionSettings(every));
  assert.deepEqual(names.filter(function (name) { return taken.indexOf(name) === -1 && leftOut.indexOf(name) === -1; }), [], "in neither");
  assert.deepEqual(leftOut.filter(function (name) { return taken.indexOf(name) !== -1; }), [], "in both");
  assert.deepEqual(leftOut.concat(taken).filter(function (name) { return names.indexOf(name) === -1; }), [], "not written");
});

test("AC17: a fork keeps '(fork)' on a name somebody gave, and otherwise takes the agent's title", async function () {
  var rows = [
    { name: "a title nobody gave", fields: {}, expect: "The agent's newer title" },
    { name: "a person's name", fields: { titleManuallySet: true }, expect: "Source title (fork)" },
  ];
  await everyRow(rows, async function (row) {
    var made = withTurn("alice", "fork titles " + row.name, Object.assign({ activate: false }));
    Object.assign(made.session, { title: "Source title" }, row.fields);
    var forked = await fork("alice", made);
    assert.equal(forked.answer.type, "fork_complete", forked.answer.text);
    assert.equal(forked.copy.title, "Source title (fork)");
    var cwd = fs.realpathSync(server.dirs.p);
    var folder = require("./helpers/claude-transcript").folderOf(consoleHome, cwd);
    fs.appendFileSync(path.join(folder, forked.copy.cliSessionId + ".jsonl"),
      JSON.stringify({ type: "ai-title", aiTitle: "The agent's newer title", sessionId: forked.copy.cliSessionId }) + "\n");
    await browsers.contextOf(server, "p").sdk.refreshAiTitle(forked.copy);
    assert.equal(forked.copy.title, row.expect);
  });
});

test("a fork in a project registered through a link holds the conversation", async function () {
  var made = withTurn("alice", "words through a link", null, "linked");
  made.session.history = [];
  var forked = await fork("admin", made, "linked");
  assert.equal(forked.answer.type, "fork_complete", forked.answer.text);
  assert.match(textsOf(forked.copy), /words through a link/);
});
