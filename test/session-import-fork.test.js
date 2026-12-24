"use strict";
// Importing and forking a session on a console with several users and no Linux
// account per person: through a real server, real sign-ins and sockets, and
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

test.before(async function () {
  server = await harness.start({
    users: [
      { key: "admin", username: "admin", role: "admin" },
      { key: "alice", username: "alice" },
      { key: "bob", username: "bob" },
    ],
    projects: [
      { slug: "p", visibility: "public", ownerKey: "alice" },
      { slug: "linked", folder: path.relative(path.join(os.tmpdir(), "home", "projects"), LINKED), visibility: "public", ownerKey: "alice" },
    ],
    beforeServer: function () {
      browsers.standIns();
      var AppServer = require("../lib/yoke/codex-app-server").CodexAppServer;
      var send = AppServer.prototype.send;
      AppServer.prototype.send = function (method) {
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
  var session = manager(slug).createSession(Object.assign({ vendor: vendor, ownerId: server.people[userKey].id, activate: false }, more || {}));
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
  var count = manager(slug).sessions.size;
  var answer = await answerTo(client, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
  await harness.settle(200);
  var said = client.inbox.filter(function (m) { return m.type === "fork_complete" || m.type === "error"; });
  return { client: client, answer: answer, said: said, added: manager(slug).sessions.size - count, copy: answer.sessionId && manager(slug).sessions.get(answer.sessionId) };
}

test("without Linux accounts, listing, importing, renaming and helper texts are as before", async function () {
  transcripts.conversation(consoleHome, id("from a terminal"), { cwd: project, words: "made in a terminal" });
  var alice = await connect("alice");
  var list = await answerTo(alice, { type: "list_cli_sessions" }, ["cli_session_list"]);
  assert.ok(list.sessions.some(function (s) { return s.sessionId === id("from a terminal"); }), "listed");

  var answer = await answerTo(alice, { type: "resume_session", cliSessionId: id("from a terminal") }, ["session_switched", "error"]);
  var session = Array.from(manager().sessions.values()).filter(function (s) { return s.cliSessionId === id("from a terminal"); })[0];
  assert.equal(session.ownerId || null, null, "no owner is set");
  assert.equal(answer.type, "error", "a user without a say in it is refused");
  assert.match(String(answer.error), /Access denied/);
  var bob = await connect("bob");
  assert.equal((await answerTo(bob, { type: "switch_session", id: session.localId }, ["session_switched", "error"]).catch(function () { return { type: "nothing" }; })).type, "nothing");
  var admin = await connect("admin");
  var opened = await answerTo(admin, { type: "switch_session", id: session.localId }, ["session_switched"]);
  assert.equal(opened.forkRefusal, undefined);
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
  ];
  await everyRow(rows, async function (row) {
    var made = withTurn(row.owner, row.name, { vendor: row.vendor, sessionVisibility: row.visibility });
    var before = JSON.stringify(made.session.history);
    var forked = await fork(row.forker, made);
    assert.equal(forked.answer.type, "fork_complete", row.name + ": " + forked.answer.text);
    assert.deepEqual(forked.said.map(function (m) { return m.type; }), ["fork_complete"], row.name);
    assert.equal(forked.copy.ownerId, server.people[row.forker].id, row.name + ": the owner");
    assert.equal(forked.copy.sessionVisibility, row.visibility, row.name + ": the visibility");
    assert.equal(forked.copy.vendor, row.vendor, row.name + ": the agent");
    assert.match(textsOf(forked.copy), new RegExp(row.name), row.name + ": the history");
    assert.equal(JSON.stringify(made.session.history), before, row.name + ": the original");
    await answerTo(forked.client, { type: "switch_session", id: forked.copy.localId }, ["session_switched"]);
  });
});

test("a copy takes the settings file and the forker's own approvals, or is not made", async function () {
  var settings = transcripts.write(path.join(SANDBOX, "settings.json"), "{\"permissions\":{\"deny\":[\"Bash\"]}}");
  var rows = [
    { name: "with its file", vendor: "claude", gone: false },
    { name: "with its file gone", vendor: "claude", gone: true },
    { name: "Codex with its file gone", vendor: "codex", gone: true },
  ];
  await everyRow(rows, async function (row) {
    var made = withTurn("alice", row.name, { vendor: row.vendor });
    made.session.settingsFile = row.gone ? path.join(SANDBOX, "no-such-settings.json") : settings;
    made.session.permissionMode = "bypassPermissions";
    made.session.allowedTools.Bash = true;
    // An administrator can open any copy, so each row is about the copy alone.
    var forked = await fork("admin", made);
    if (row.gone) {
      assert.deepEqual(forked.said.map(function (m) { return m.type; }), ["error"], row.name + ": one message");
      assert.match(forked.answer.text, /^Fork failed: .*settings file/, row.name);
      assert.equal(forked.added, 0, row.name + ": no session");
      return;
    }
    assert.equal(forked.answer.type, "fork_complete", row.name + ": " + forked.answer.text);
    assert.equal(forked.copy.settingsFile, settings, row.name);
    assert.notEqual(forked.copy.permissionMode, "bypassPermissions", row.name);
    assert.deepEqual(Object.keys(forked.copy.allowedTools), [], row.name);
  });
});

test("a fork in a project registered through a link holds the conversation", async function () {
  var made = withTurn("alice", "words through a link", null, "linked");
  made.session.history = [];
  var forked = await fork("admin", made, "linked");
  assert.equal(forked.answer.type, "fork_complete", forked.answer.text);
  assert.match(textsOf(forked.copy), /words through a link/);
});
