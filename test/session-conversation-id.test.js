"use strict";
// Which session has a conversation id: through a real server and real sockets,
// with a Linux account per person and the agents stood in. As root each person
// is a second account (a uid without an entry, answered for by a stand-in
// getent); otherwise it is whoever runs the suite.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "conversation-id-")));
fs.chmodSync(SANDBOX, 0o755);
test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });
delete process.env.SUDO_USER;

function account(name, uid) {
  var home = path.join(SANDBOX, name);
  fs.mkdirSync(home);
  if (IS_ROOT) fs.chownSync(home, uid, uid);
  return { name: name, uid: IS_ROOT ? uid : process.getuid(), gid: IS_ROOT ? uid : process.getgid(), home: home };
}
var ONE = account("person-one", 65534);
var TWO = account("person-two", 65533);
// An account whose home is the console's own; its path is set once the server
// has one.
var OWN = account("person-own", 65532);
var ACCOUNTS = [ONE, TWO, OWN];

var realExec = childProcess.execFileSync;
childProcess.execFileSync = function (command, args) {
  var key = args && args[args.length - 1];
  var found = ACCOUNTS.filter(function (a) { return a.name === key; })[0];
  if (command === "getent" && found) return [found.name, "x", found.uid, found.gid, "", found.home, "/bin/sh"].join(":") + "\n";
  if (command === "id" && found) return found.gid + "\n";
  if (command === "setfacl" || command === "su" || command === "loginctl") return "";
  return realExec.apply(this, arguments);
};

var logged = [];
["log", "warn"].forEach(function (level) {
  var real = console[level];
  console[level] = function () {
    logged.push(Array.prototype.join.call(arguments, " "));
    return real.apply(console, arguments);
  };
  test.after(function () { console[level] = real; });
});

var CODEX_STAND_IN = path.join(SANDBOX, "codex");
fs.writeFileSync(CODEX_STAND_IN, "#!/bin/sh\necho 'codex-cli 0.162.1'\n", { mode: 0o755 });
process.env.CLAGENTIC_CONSOLE_CODEX_PATH = CODEX_STAND_IN;

var harness = require("./access-harness");
var browsers = require("./helpers/session-browser");

var server;
var project;
var sm;
var claudeQueries = [];
// The ids the next forks are answered with, oldest first.
var claudeForkIds = [];
var codexForkIds = [];
// While set, the Codex server does not have the thread it is asked to resume.
var codexLacks = null;
var codexStarted = 0;

// A claude whose reports the test sends one by one.
function standInClaude() {
  var claude = require("../lib/yoke/adapters/claude");
  var create = claude.createClaudeAdapter;
  claude.createClaudeAdapter = function (opts) {
    var adapter = create(opts);
    adapter.init = function () { return Promise.resolve({ models: [], skills: [], slashCommands: [] }); };
    adapter.supportedModels = function () { return Promise.resolve([]); };
    adapter.forkSession = function () { return Promise.resolve({ sessionId: claudeForkIds.shift() }); };
    adapter.createQuery = function (queryOpts) {
      var waiting = null;
      var events = [];
      var ended = false;
      function next() {
        if (events.length) return Promise.resolve({ value: events.shift(), done: false });
        if (ended) return Promise.resolve({ done: true });
        return new Promise(function (resolve) { waiting = resolve; });
      }
      function wake() {
        if (!waiting) return;
        var resolve = waiting;
        waiting = null;
        next().then(resolve);
      }
      function end() { ended = true; wake(); }
      var query = {
        opts: queryOpts,
        report: function (event) { events.push(event); wake(); },
        end: end,
      };
      claudeQueries.push(query);
      return Promise.resolve({
        pushMessage: function () {}, endInput: function () {}, abort: end, close: end,
        [Symbol.asyncIterator]: function () { return { next: next }; },
      });
    };
    return adapter;
  };
}

test.before(async function () {
  server = await harness.start({
    osUsers: true,
    users: [
      { key: "one", username: "one", role: "admin", linuxUser: ONE.name },
      { key: "two", username: "two", role: "admin", linuxUser: TWO.name },
      { key: "own", username: "own", role: "admin", linuxUser: OWN.name },
    ],
    projects: [
      { slug: "p", visibility: "public", ownerKey: "one" },
      { slug: "dotted", folder: "web.site two_b", visibility: "public", ownerKey: "one" },
    ],
    beforeServer: function () {
      browsers.standIns();
      standInClaude();
      var AppServer = require("../lib/yoke/codex-app-server").CodexAppServer;
      var send = AppServer.prototype.send;
      AppServer.prototype.send = function (method) {
        if (method === "thread/start") codexStarted++;
        if (method === "thread/resume" && codexLacks) return Promise.reject(new Error("no rollout found for thread id " + codexLacks));
        if (method === "thread/fork" && codexForkIds.length) {
          return Promise.resolve({ thread: { id: codexForkIds.shift(), turns: [{ id: "turn-1" }] } });
        }
        return send.apply(this, arguments);
      };
    },
  });
  project = server.dirs.p;
  [path.dirname(path.dirname(project)), path.dirname(project), project, server.dirs.dotted].forEach(function (dir) { fs.chmodSync(dir, 0o755); });
  sm = browsers.contextOf(server, "p").sm;
  OWN.home = process.env.HOME;
});

test.after(async function () {
  if (server) await server.stop();
});

// --- Steps ---

function managerOf(slug) { return browsers.contextOf(server, slug || "p").sm; }

async function connect(userKey, slug) {
  var client = await server.connect(slug || "p", userKey);
  client.userKey = userKey;
  await harness.settle();
  return client;
}

// A person's new session, private to them.
async function newSession(userKey, slug) {
  var client = await connect(userKey, slug);
  var manager = managerOf(slug);
  function switches() { return client.inbox.filter(function (m) { return m.type === "session_switched"; }); }
  var before = switches().length;
  client.send({ type: "new_session", vendor: "claude" });
  var id = (await browsers.until(function () { return switches()[before]; })).id;
  var session = manager.sessions.get(id);
  manager.setSessionVisibility(id, "private");
  return { client: client, session: session };
}

// One message from the person; the running agent, or a new one, takes it.
async function say(who, text) {
  var session = who.session;
  var running = !!session.queryInstance;
  var before = claudeQueries.length;
  var said = session.history.filter(isText(text)).length;
  who.client.send({ type: "message", text: text });
  await browsers.until(function () { return session.history.filter(isText(text)).length > said; });
  if (!running) {
    await browsers.until(function () { return claudeQueries.length > before && session.queryInstance; });
    who.query = claudeQueries[before];
  }
}

function isText(text) {
  return function (entry) { return entry.text === text; };
}

// One reply of the agent under the conversation id it reports.
async function reply(who, id, text) {
  who.query.report({ yokeType: "text_start", blockId: 1, sessionId: id });
  who.query.report({ yokeType: "text_delta", blockId: 1, text: text || "ok", sessionId: id });
  await browsers.until(function () { return who.session.history.some(isText(text || "ok")); });
}

// A person's session that has had one turn under `id`.
async function sessionOn(userKey, id, secret) {
  var who = await newSession(userKey);
  await say(who, "question for " + id);
  await reply(who, id, secret || "answer under " + id);
  await written();
  return who;
}

// History lines reach the file a moment after they are recorded.
function written() { return harness.settle(120); }

function storedPath(id) { return path.join(sm.sessionsDir, id + ".jsonl"); }

function stored(id) { return fs.readFileSync(storedPath(id), "utf8"); }

function storedMeta(id) { return JSON.parse(stored(id).split("\n")[0]); }

// What a console that starts now would hold for the id.
function reloaded(id) {
  var manager = require("../lib/sessions").createSessionManager({ cwd: project, send: function () {} });
  try {
    var holders = Array.from(manager.sessions.values()).filter(function (s) { return s.cliSessionId === id; });
    assert.equal(holders.length, 1, "one stored session has " + id);
    manager.loadSessionHistory(holders[0]);
    return { ownerId: holders[0].ownerId, visibility: holders[0].sessionVisibility, history: JSON.stringify(holders[0].history) };
  } finally {
    manager.destroy();
  }
}

// What must stay of a session that others leave alone.
function recordOf(id) {
  var meta = storedMeta(id);
  return { ownerId: meta.ownerId, visibility: meta.sessionVisibility, lines: stored(id).split("\n").slice(1).join("\n") };
}

async function assertUntouched(id, before, ownerKey) {
  await harness.settle(120);
  assert.deepEqual(recordOf(id), before, "the other session's record");
  assert.equal(before.ownerId, server.people[ownerKey].id);
  var after = reloaded(id);
  assert.equal(after.ownerId, before.ownerId, "the owner after a restart");
  assert.equal(after.visibility, "private", "the visibility after a restart");
}

// Where Claude keeps a conversation of the project in `cwd`, in the console's
// own home: every character that is no letter or digit becomes "-".
function consoleConversation(id, cwd) {
  return path.join(process.env.HOME, ".claude", "projects", (cwd || project).replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// A record the console holds no session for.
function writeStoredRecord(id, ownerKey) {
  writeFile(storedPath(id), [
    { type: "meta", localId: 9999, cliSessionId: id, title: "stored", createdAt: Date.now(), ownerId: server.people[ownerKey].id, sessionVisibility: "private", vendor: "claude" },
    { type: "user_message", text: "stored text of " + id },
  ].map(function (line) { return JSON.stringify(line); }).join("\n") + "\n");
}

function sessionCount() { return sm.sessions.size; }

async function answerTo(client, send, types) {
  function answers() { return client.inbox.filter(function (m) { return types.indexOf(m.type) !== -1; }); }
  var before = answers().length;
  send();
  return browsers.until(function () { return answers()[before]; });
}

// A Codex session of a person with two turns, open in their page.
async function codexSession(userKey, id) {
  var client = await connect(userKey);
  var session = sm.createSession({ vendor: "codex", ownerId: server.people[userKey].id, sessionVisibility: "private", activate: false });
  session.cliSessionId = id;
  ["first", "second"].forEach(function (word, i) {
    var uuid = id + "-" + word;
    var turnId = "turn-" + (i + 1);
    session.messageUUIDs.push({ uuid: uuid, type: "user", historyIndex: session.history.length + 1, turnId: turnId });
    session.history.push({ type: "user_message", text: word + " of " + id });
    session.history.push({ type: "message_uuid", uuid: uuid, messageType: "user", turnId: turnId });
    session.history.push({ type: "delta", text: "reply to " + word });
  });
  sm.saveSessionFile(session);
  client.send({ type: "switch_session", id: session.localId });
  await browsers.until(function () { return client.inbox.some(function (m) { return m.type === "session_switched" && m.id === session.localId; }); });
  return { client: client, session: session };
}

// --- What the agent reports ---

test("a reply under an id another session has leaves both sessions their own", async function () {
  var alice = await sessionOn("one", "held-alice", "alice's first answer");
  var bob = await sessionOn("two", "held-bob");
  var before = recordOf("held-alice");

  await reply(bob, "held-alice", "bob's next answer");

  await assertUntouched("held-alice", before, "one");
  assert.equal(alice.session.cliSessionId, "held-alice");
  assert.equal(bob.session.cliSessionId, "held-bob");
  await say(bob, "bob goes on");
  await harness.settle(120);
  assert.match(stored("held-bob"), /bob's next answer[\s\S]*bob goes on/);
  assert.doesNotMatch(stored("held-alice"), /bob/);
});

test("a reply under an id that only a stored record has leaves that record", async function () {
  writeStoredRecord("stored-only", "one");
  var before = recordOf("stored-only");
  var bob = await sessionOn("two", "stored-bob");

  await reply(bob, "stored-only", "bob's answer under a stored id");

  await assertUntouched("stored-only", before, "one");
  assert.equal(bob.session.cliSessionId, "stored-bob");
});

test("of two sessions that are given one new id together, one gets it", async function () {
  var rows = [
    { name: "without an id", ids: [null, null], order: [0, 1], save: false },
    { name: "the other way round", ids: [null, null], order: [1, 0], save: false },
    { name: "with ids of their own", ids: ["own-a", "own-b"], order: [0, 1], save: false },
    { name: "with a save in between", ids: ["own-c", "own-d"], order: [1, 0], save: true },
  ];
  for (var row of rows) {
    var both = [await newSession("one"), await newSession("two")];
    for (var i = 0; i < 2; i++) {
      await say(both[i], "start " + row.name);
      if (row.ids[i]) await reply(both[i], row.ids[i]);
    }
    var id = "together-" + rows.indexOf(row);
    var first = both[row.order[0]];
    var second = both[row.order[1]];
    first.query.report({ yokeType: "text_start", blockId: 2, sessionId: id });
    if (row.save) sm.saveSessionFile(first.session);
    second.query.report({ yokeType: "text_start", blockId: 2, sessionId: id });
    await harness.settle(120);
    var holders = both.filter(function (who) { return who.session.cliSessionId === id; });
    assert.equal(holders.length, 1, row.name + ": one holder");
    assert.equal(storedMeta(id).ownerId, holders[0].session.ownerId, row.name + ": the record is the holder's");
  }
});

test("an id of a conversation in the console's own home is not taken, and nothing of it is copied", async function () {
  var bob = await sessionOn("two", "home-bob");
  writeFile(consoleConversation("home-console"), "{}\n");

  await reply(bob, "home-console", "bob's answer under a console id");
  assert.equal(bob.session.cliSessionId, "home-bob");

  bob.query.end();
  await browsers.until(function () { return !bob.session.queryInstance; });
  await say(bob, "bob starts again");
  var mirrored = path.join(TWO.home, ".claude", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "home-console.jsonl");
  assert.equal(fs.existsSync(mirrored), false, "not copied into the person's home");
  assert.equal(bob.query.opts.resumeSessionId, "home-bob");
});

test("an id of a conversation in the console's own home is not taken in a project with a dot and a space in its path", async function () {
  var bob = await newSession("two", "dotted");
  await say(bob, "question");
  await reply(bob, "dotted-bob");
  writeFile(consoleConversation("dotted-console", server.dirs.dotted), "{}\n");

  await reply(bob, "dotted-console", "an answer under that id");
  assert.equal(bob.session.cliSessionId, "dotted-bob");
});

test("an id that nobody has is taken, and so is one the session had before", async function () {
  var alice = await sessionOn("one", "change-first");

  // As Claude reports a change: on the start of a conversation.
  alice.query.report({ yokeType: "init", sessionId: "change-second", slashCommands: [] });
  await browsers.until(function () { return alice.session.cliSessionId === "change-second"; });
  await reply(alice, "change-second", "after a change");
  assert.equal(alice.session.cliSessionId, "change-second");
  assert.equal(storedMeta("change-second").ownerId, server.people.one.id);

  // As Codex reports its thread: on the end of a turn.
  alice.query.report({ yokeType: "result", cost: null, duration: null, sessionId: "change-first" });
  await browsers.until(function () { return alice.session.cliSessionId === "change-first"; });
  assert.equal(alice.session.cliSessionId, "change-first");
});

test("an account whose home is the console's own takes the id of its conversation there", async function () {
  var who = await newSession("own");
  await say(who, "first words");
  writeFile(consoleConversation("own-home-first"), "{}\n");
  await reply(who, "own-home-first", "a first reply");
  assert.equal(who.session.cliSessionId, "own-home-first");
});

test("a session whose conversation is in the console's home keeps it, and it is copied for it", async function () {
  // Under an older folder name, which is still read.
  writeFile(path.join(process.env.HOME, ".claude", "projects", project.replace(/\//g, "-"), "before-account.jsonl"), "{}\n");
  writeStoredRecord("before-account", "two");
  var client = await connect("two");
  client.send({ type: "resume_session", cliSessionId: "before-account" });
  var session = await browsers.until(function () {
    return Array.from(sm.sessions.values()).filter(function (s) { return s.cliSessionId === "before-account"; })[0];
  });
  var who = { client: client, session: session };
  assert.ok(session.history.some(isText("stored text of before-account")), "with its history");
  assert.equal(session.ownerId, server.people.two.id);
  await say(who, "carry on");
  await reply(who, "before-account", "carried on");
  assert.equal(session.cliSessionId, "before-account");
  assert.equal(who.query.opts.resumeSessionId, "before-account");
  var mirrored = path.join(TWO.home, ".claude", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "before-account.jsonl");
  assert.equal(fs.existsSync(mirrored), true, "copied into the person's home");
});

test("a person resumes a conversation the console holds no record of from their own home only", async function () {
  var words = JSON.stringify({ type: "user", message: { role: "user", content: "older words" } }) + "\n";
  var own = path.join(TWO.home, ".claude", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "own-no-record.jsonl");
  writeFile(consoleConversation("no-record"), words);
  writeFile(own, words);
  if (IS_ROOT) childProcess.execFileSync("chown", ["-R", TWO.uid + ":" + TWO.gid, path.join(TWO.home, ".claude")]);
  var client = await connect("two");
  var refused = await answerTo(client, function () { client.send({ type: "resume_session", cliSessionId: "no-record" }); }, ["session_switched", "error"]);
  assert.equal(refused.type, "error");
  assert.equal(Array.from(sm.sessions.values()).some(function (s) { return s.cliSessionId === "no-record"; }), false);
  var switched = await answerTo(client, function () { client.send({ type: "resume_session", cliSessionId: "own-no-record" }); }, ["session_switched", "error"]);
  assert.notEqual(switched.type, "error", switched.text);
});

test("an id of a conversation in the console's own home is not taken in a project registered through a link", function () {
  var real = fs.mkdtempSync(path.join(SANDBOX, "real.dir-"));
  var link = real + "-link";
  fs.symlinkSync(real, link);
  var manager = require("../lib/sessions").createSessionManager({
    cwd: link, send: function () {}, agentUsesConsoleHome: function () { return false; },
  });
  try {
    writeFile(consoleConversation("linked-held", fs.realpathSync(real)), "{}\n");
    assert.equal(manager.takeConversationId(manager.createSessionRaw({}), "linked-held").ok, false);
  } finally {
    manager.destroy();
  }
});

// --- The one way a session gets an id ---

test("a session is given an id, or is told why not", function () {
  var cwd = fs.mkdtempSync(path.join(SANDBOX, "table.dir _x-"));
  var ownHome = true;
  var manager = require("../lib/sessions").createSessionManager({
    cwd: cwd, send: function () {}, agentUsesConsoleHome: function () { return ownHome; },
  });
  var inHome = function (id) { return consoleConversation(id, cwd); };
  // Folders older namings of the same project lead to.
  var inOlder = function (folder, id) { return path.join(process.env.HOME, ".claude", "projects", folder, id + ".jsonl"); };
  var file = function (id) { writeFile(path.join(manager.sessionsDir, id + ".jsonl"), "{}\n"); };
  try {
    var other = manager.createSessionRaw({});
    assert.equal(manager.takeConversationId(other, "held").ok, true);

    var rows = [
      { name: "nobody has it", id: "free", ok: true },
      { name: "another session in memory", id: "held", ok: false },
      { name: "only a stored record", id: "filed", setUp: file, ok: false },
      { name: "the stored record the session is made from", id: "filed-own", setUp: file, how: { fromRecord: true }, ok: true },
      { name: "the id it has", id: "mine", before: ["mine"], setUp: file, ok: true },
      { name: "an id it had before", id: "earlier", before: ["earlier", "later"], setUp: file, ok: true },
      { name: "an id it gave up", id: "given-up", before: ["given-up", null], setUp: file, ok: true },
      { name: "the console's home, one account for all", id: "home-shared", setUp: function (id) { writeFile(inHome(id), ""); }, ok: true },
      { name: "the console's home, an account per person", id: "home-own", setUp: function (id) { writeFile(inHome(id), ""); }, apart: true, ok: false },
      { name: "the console's home, resumed or forked by the console", id: "home-made", setUp: function (id) { writeFile(inHome(id), ""); }, apart: true, how: { consoleHomeAllowed: true }, ok: true },
      { name: "the console's home, with slashes and dots replaced", id: "home-dots", setUp: function (id) { writeFile(inOlder(cwd.replace(/[\/.]/g, "-"), id), ""); }, apart: true, ok: false },
      { name: "the console's home, with slashes replaced", id: "home-slashes", setUp: function (id) { writeFile(inOlder(cwd.replace(/\//g, "-"), id), ""); }, apart: true, ok: false },
      { name: "nowhere yet, an account per person", id: "new-apart", apart: true, ok: true },
      { name: "a look that fails", id: "blocked", setUp: function () {
        var dir = path.dirname(inHome("blocked"));
        fs.rmSync(dir, { recursive: true, force: true });
        writeFile(dir, "not a folder");
      }, apart: true, ok: false },
      { name: "not a usable id", id: "../out", ok: false },
    ];
    rows.forEach(function (row) {
      var session = manager.createSessionRaw({});
      ownHome = true;
      (row.before || []).forEach(function (id) {
        if (id) manager.takeConversationId(session, id);
        else manager.dropConversationId(session);
      });
      if (row.setUp) row.setUp(row.id);
      ownHome = !row.apart;
      var had = session.cliSessionId;
      var answer = manager.takeConversationId(session, row.id, row.how);
      assert.equal(answer.ok, row.ok, row.name);
      assert.equal(session.cliSessionId, row.ok ? row.id : had, row.name);
      if (!row.ok) assert.ok(answer.reason, row.name + ": a reason");
    });
    assert.equal(other.cliSessionId, "held");
  } finally {
    manager.destroy();
  }
});

test("a session is given an id by what lies in the folders cut short for a long project path", function () {
  var cwd = "/srv/" + "long-project-name/".repeat(12).slice(0, 215);
  assert.equal(cwd.length, 220);
  var manager = require("../lib/sessions").createSessionManager({
    cwd: cwd, send: function () {}, agentUsesConsoleHome: function () { return false; },
  });
  var projects = path.join(process.env.HOME, ".claude", "projects");
  var start = cwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200);
  var aside = projects + ".aside";
  function given(id) { return manager.takeConversationId(manager.createSessionRaw({}), id).ok; }
  try {
    writeFile(path.join(projects, start + "-1abc2de", "cut-held.jsonl"), "{}\n");
    writeFile(path.join(projects, start.slice(0, 199) + "x-1abc2de", "cut-other.jsonl"), "{}\n");
    writeFile(path.join(projects, start + "-a-file"), "not a folder");
    assert.equal(given("cut-held"), false, "a conversation in such a folder");
    assert.equal(given("cut-free"), true, "a free id");
    assert.equal(given("cut-other"), true, "a folder of another project");

    fs.renameSync(projects, aside);
    assert.equal(given("cut-no-projects"), true, "no projects folder");
    writeFile(projects, "not a folder");
    assert.equal(given("cut-unreadable"), false, "the projects folder cannot be listed");
  } finally {
    if (fs.existsSync(aside)) {
      fs.rmSync(projects, { force: true });
      fs.renameSync(aside, projects);
    }
    manager.destroy();
  }
});

test("a session is given a free id when an older naming of the project path is too long for a folder", function () {
  // Under 255 characters and over 255 bytes: only the older namings keep them.
  var cwd = "/srv/" + "\u6f22".repeat(100);
  var manager = require("../lib/sessions").createSessionManager({
    cwd: cwd, send: function () {}, agentUsesConsoleHome: function () { return false; },
  });
  function given(id) { return manager.takeConversationId(manager.createSessionRaw({}), id).ok; }
  try {
    writeFile(consoleConversation("wide-held", cwd), "{}\n");
    assert.equal(given("wide-free"), true, "a free id");
    assert.equal(given("wide-held"), false, "a conversation in the console's home");
    assert.equal(given("w".repeat(300)), false, "an id too long to name a file");
  } finally {
    manager.destroy();
  }
});

// --- Fork and rewind ---

async function askingBob(name) {
  var bob = await sessionOn("two", name);
  bob.query.report({ yokeType: "turn_start", uuid: name + "-uuid", messageType: "user", sessionId: name });
  await browsers.until(function () { return bob.session.messageUUIDs.length; });
  await written();
  return bob;
}

test("a fork or a rewind that lands on another session's id fails and changes nothing", async function (t) {
  var rows = [
    { name: "fork with the agent's history", ask: function (id) { return askingBob(id); }, ids: claudeForkIds,
      msg: function (id) { return { type: "fork_session", uuid: id + "-uuid" }; }, failed: /^Fork failed: ./ },
    { name: "fork with the console's history", ask: function (id) { return codexSession("two", id); }, ids: codexForkIds,
      msg: function (id) { return { type: "fork_session", uuid: id + "-second" }; }, failed: /^Fork failed: ./ },
    { name: "rewind", ask: function (id) { return codexSession("two", id); }, ids: codexForkIds,
      msg: function (id) { return { type: "rewind_execute", uuid: id + "-second", mode: "chat" }; }, failed: /^Rewind failed: ./ },
  ];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    await t.test(row.name, async function () {
      var held = "landing-held-" + i;
      var alice = await sessionOn("one", held, "alice's answer for landing");
      var before = recordOf(held);
      var id = "landing-asking-" + i;
      var who = await row.ask(id);
      var record = recordOf(id);
      var count = sessionCount();
      function switches() { return who.client.inbox.filter(function (m) { return m.type === "session_switched"; }).length; }
      var opened = switches();
      row.ids.length = 0;
      row.ids.push(held);
      var answer = await answerTo(who.client, function () { who.client.send(row.msg(id)); },
        ["error", "rewind_error", "fork_complete", "rewind_complete"]);
      assert.match(String(answer.text), row.failed);
      await harness.settle(120);
      assert.equal(sessionCount(), count, "no session is added");
      assert.equal(switches(), opened, "nothing is opened");
      assert.equal(who.session.cliSessionId, id);
      assert.deepEqual(recordOf(id), record, "the asking session's record");
      await assertUntouched(held, before, "one");
      assert.equal(alice.session.cliSessionId, held);
    });
  }
});

test("a fork and a rewind that land on a new id work", async function () {
  var bob = await askingBob("fork-bob");
  // Where the person's own fork writes it.
  writeFile(path.join(TWO.home, ".claude", "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "fork-made.jsonl"),
    JSON.stringify({ type: "user", message: { role: "user", content: "copied" } }) + "\n");
  if (IS_ROOT) childProcess.execFileSync("chown", ["-R", TWO.uid + ":" + TWO.gid, path.join(TWO.home, ".claude")]);
  claudeForkIds.push("fork-made");
  var forked = await answerTo(bob.client, function () { bob.client.send({ type: "fork_session", uuid: "fork-bob-uuid" }); }, ["error", "fork_complete"]);
  assert.equal(forked.type, "fork_complete", forked.text);
  assert.equal(sm.sessions.get(forked.sessionId).cliSessionId, "fork-made");

  var codex = await codexSession("two", "fork-codex");
  codexForkIds.push("fork-codex-copy");
  var copied = await answerTo(codex.client, function () { codex.client.send({ type: "fork_session", uuid: "fork-codex-second" }); }, ["error", "fork_complete"]);
  assert.equal(copied.type, "fork_complete", copied.text);
  assert.equal(sm.sessions.get(copied.sessionId).cliSessionId, "fork-codex-copy");
  assert.equal(storedMeta("fork-codex-copy").ownerId, server.people.two.id);

  var rewinding = await codexSession("two", "rewind-codex");
  codexForkIds.push("rewind-codex-new");
  var rewound = await answerTo(rewinding.client, function () {
    rewinding.client.send({ type: "rewind_execute", uuid: "rewind-codex-second", mode: "chat" });
  }, ["rewind_error", "rewind_complete"]);
  assert.equal(rewound.type, "rewind_complete", rewound.text);
  assert.equal(rewinding.session.cliSessionId, "rewind-codex-new");
});

test("a Codex thread the new owner's agent does not have is said to be missing, and no other is started", async function () {
  var session = sm.createSession({ vendor: "codex", activate: false });
  session.cliSessionId = "thread-elsewhere";
  session.history.push({ type: "user_message", text: "before anybody owned it" });
  sm.saveSessionFile(session);
  var client = await connect("one");
  client.send({ type: "switch_session", id: session.localId });
  await browsers.until(function () { return client.inbox.some(function (m) { return m.type === "session_switched" && m.id === session.localId; }); });
  client.send({ type: "take_over_session", localId: session.localId, scheduled: [] });
  await browsers.until(function () { return session.ownerId; });
  var started = codexStarted;
  codexLacks = "thread-elsewhere";
  try {
    client.send({ type: "message", text: "go on" });
    await browsers.until(function () {
      return session.history.some(function (e) { return e.type === "error" && /no rollout found for thread id thread-elsewhere/.test(e.text); });
    }, 8000);
  } finally {
    codexLacks = null;
  }
  assert.equal(codexStarted, started);
  assert.equal(session.cliSessionId, "thread-elsewhere");
});

// --- What is said when an id is not taken ---

test("an id that is not taken is said once, and the session's texts stay complete", async function () {
  await sessionOn("one", "said-alice");
  var bob = await sessionOn("two", "said-bob");
  logged.length = 0;

  await reply(bob, "said-alice", "first reply after");
  await say(bob, "next message");
  await reply(bob, "said-alice", "second reply after");
  await harness.settle(120);

  var notices = bob.session.history.filter(function (e) { return e.type === "system_info" && /conversation id/.test(e.text); });
  assert.equal(notices.length, 1, "said once");
  assert.match(notices[0].text, /may be missing for the agent/);
  var record = stored("said-bob");
  ["first reply after", "next message", "second reply after"].forEach(function (text) {
    assert.match(record, new RegExp(text));
    assert.ok(bob.client.inbox.some(function (m) { return m.text === text; }) || text === "next message", text + " reaches the page");
  });
  var alice = Array.from(sm.sessions.values()).filter(function (s) { return s.cliSessionId === "said-alice"; })[0];
  var lines = logged.filter(function (l) { return /conversation id/.test(l); });
  assert.equal(lines.length, 1, "logged once");
  assert.match(lines[0], new RegExp("session " + bob.session.localId + "\\b"));
  assert.match(lines[0], new RegExp("session " + alice.localId + "\\b"));
  assert.doesNotMatch(notices[0].text, /one|session \d/);
});

function noticesOf(session) {
  return session.history.filter(function (e) { return e.type === "system_info" && /conversation id/.test(e.text); });
}

test("a session without an id that does not get one is told once that it is not saved", async function () {
  await sessionOn("one", "unsaved-alice");
  var bob = await newSession("two");
  await say(bob, "words that no record holds");

  await reply(bob, "unsaved-alice", "a first answer");
  await reply(bob, "unsaved-alice", "a second answer");

  var notices = noticesOf(bob.session);
  assert.equal(notices.length, 1, "said once");
  assert.match(notices[0].text, /not being saved/);
  assert.match(notices[0].text, /not here after a restart/);
  assert.match(notices[0].text, /start a new session/);
});

test("after a look that fails for a moment, the next id is taken and the session is saved", async function () {
  var bob = await newSession("two");
  await say(bob, "words before the failure");
  var real = fs.lstatSync;
  fs.lstatSync = function (file) {
    if (String(file).indexOf("moment-first.jsonl") !== -1 && String(file).indexOf(".claude") !== -1) {
      throw Object.assign(new Error("input/output error"), { code: "EIO" });
    }
    return real.apply(this, arguments);
  };
  try {
    await reply(bob, "moment-first", "an answer during the failure");
    assert.equal(bob.session.cliSessionId, null);
  } finally {
    fs.lstatSync = real;
  }

  await reply(bob, "moment-second", "an answer after it");
  await written();
  assert.equal(bob.session.cliSessionId, "moment-second");
  assert.match(stored("moment-second"), /words before the failure[\s\S]*an answer during the failure[\s\S]*an answer after it/);
});
