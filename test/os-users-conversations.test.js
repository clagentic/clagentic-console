"use strict";
// In os-users mode a conversation is listed, imported, titled, renamed and
// forked as the person it belongs to, from their home: through a real server,
// real sockets and Claude's own library, with the running agent stood in. As
// root the person is a second account (a uid without an entry, answered for by
// a stand-in getent); otherwise it is whoever runs the suite.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "conversations-")));
fs.chmodSync(SANDBOX, 0o755);
test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });
delete process.env.SUDO_USER;
delete process.env.CLAUDE_CONFIG_DIR;

function account(name, uid) {
  var home = path.join(SANDBOX, name);
  fs.mkdirSync(home);
  if (IS_ROOT) fs.chownSync(home, uid, uid);
  return { name: name, uid: IS_ROOT ? uid : process.getuid(), gid: IS_ROOT ? uid : process.getgid(), home: home };
}
var ONE = account("person-one", 65534);
var TWO = account("person-two", 65533);
var ACCOUNTS = [ONE, TWO];

var realExec = childProcess.execFileSync;
childProcess.execFileSync = function (command, args, options) {
  var key = args && args[args.length - 1];
  var found = ACCOUNTS.filter(function (a) { return a.name === key; })[0];
  if (command === "getent" && found) return [found.name, "x", found.uid, found.gid, "", found.home, "/bin/sh"].join(":") + "\n";
  if (command === "id" && found) return found.gid + "\n";
  if (command === "setfacl" || command === "su" || command === "loginctl") return "";
  return realExec.apply(this, arguments);
};

// Every process started under another account, by uid.
var startedAs = [];
// While `oddAnswer` is set, the process that reads conversations answers with
// what that script writes.
var oddAnswer = null;
// The processes that read conversations and have not ended, and the most there
// were at once, by account.
var reading = {};
var mostReading = {};
var realExecFile = childProcess.execFile;
childProcess.execFile = function (command, args, options) {
  if (options && options.uid !== undefined) startedAs.push(options.uid);
  var at = (args || []).findIndex(function (a) { return /account-conversations-process\.js$/.test(a); });
  if (at === -1) return realExecFile.apply(this, arguments);
  if (oddAnswer !== null) arguments[1] = args.slice(0, at).concat("-e", oddAnswer, args.slice(at + 1));
  var uid = options.uid;
  reading[uid] = (reading[uid] || 0) + 1;
  mostReading[uid] = Math.max(mostReading[uid] || 0, reading[uid]);
  var child = realExecFile.apply(this, arguments);
  child.on("exit", function () { reading[uid]--; });
  return child;
};

var logged = [];
var realWarn = console.warn;
console.warn = function () {
  logged.push(Array.prototype.join.call(arguments, " "));
  return realWarn.apply(console, arguments);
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
fs.mkdirSync(path.join(SANDBOX, "linked.real_dir"), { mode: 0o755 });
fs.symlinkSync(path.join(SANDBOX, "linked.real_dir"), LINKED);

var server;
var project;
var consoleHome;
var claudeQueries = [];
var listFails = false;
var codexForks = 0;

// The real Claude adapter, with only the running agent stood in.
function standInClaude() {
  var claude = require("../lib/yoke/adapters/claude");
  var create = claude.createClaudeAdapter;
  claude.createClaudeAdapter = function (opts) {
    var adapter = create(opts);
    var list = adapter.listSessions;
    adapter.listSessions = function () {
      return listFails ? Promise.reject(new Error("stand-in: cannot list")) : list.apply(adapter, arguments);
    };
    adapter.init = function () { return Promise.resolve({ models: [], skills: [], slashCommands: [] }); };
    adapter.supportedModels = function () { return Promise.resolve([]); };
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
      var pushed = [];
      claudeQueries.push({ opts: queryOpts, pushed: pushed, report: function (event) { events.push(event); wake(); }, end: end });
      return Promise.resolve({
        pushMessage: function (text) { pushed.push(text); }, endInput: function () {}, abort: end, close: end,
        [Symbol.asyncIterator]: function () { return { next: next }; },
      });
    };
    return adapter;
  };
}

// Long enough that Claude cuts the folder name, short enough that the console
// can still name its own folder for the project.
var LONG_PATH = 230;
var LONG = (function () {
  var rest = LONG_PATH - (fs.realpathSync(os.tmpdir()) + "/clagentic-access-XXXXXX/projects/").length;
  var parts = [];
  for (; rest > 0; rest -= 61) parts.push("x".repeat(Math.min(60, Math.max(1, rest))));
  return parts.join("/");
})();

test.before(async function () {
  server = await harness.start({
    osUsers: true,
    users: [
      { key: "one", username: "one", linuxUser: ONE.name },
      { key: "two", username: "two", linuxUser: TWO.name },
      { key: "none", username: "none", role: "admin" },
      { key: "head", username: "head", role: "admin", linuxUser: TWO.name },
      { key: "plain", username: "plain" },
    ],
    projects: [
      { slug: "p", visibility: "public", ownerKey: "one" },
      { slug: "dotted", folder: "web.site two_b", visibility: "public", ownerKey: "one" },
      { slug: "long", folder: LONG, visibility: "public", ownerKey: "one" },
      { slug: "older", folder: "kept.here_before", visibility: "public", ownerKey: "one" },
      { slug: "linked", folder: path.relative(path.join(os.tmpdir(), "home", "projects"), LINKED), visibility: "public", ownerKey: "one" },
    ],
    beforeServer: function () {
      browsers.standIns();
      standInClaude();
      var AppServer = require("../lib/yoke/codex-app-server").CodexAppServer;
      var send = AppServer.prototype.send;
      AppServer.prototype.send = function (method) {
        if (method === "thread/fork") codexForks++;
        if (method === "thread/list" && listFails) return Promise.reject(new Error("stand-in: cannot list"));
        return send.apply(this, arguments);
      };
    },
  });
  project = server.dirs.p;
  consoleHome = process.env.HOME;
  [path.dirname(path.dirname(project)), path.dirname(project)].forEach(function (dir) { fs.chmodSync(dir, 0o755); });
  Object.keys(server.dirs).forEach(function (slug) {
    for (var dir = server.dirs[slug]; dir.indexOf(path.dirname(project)) === 0; dir = path.dirname(dir)) fs.chmodSync(dir, 0o755);
  });
});

test.after(async function () {
  console.warn = realWarn;
  if (server) await server.stop();
});

// --- Steps ---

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

async function listed(userKey) {
  var client = await connect(userKey);
  return (await answerTo(client, { type: "list_cli_sessions" }, ["cli_session_list"])).sessions;
}

function holder(id, slug) {
  return Array.from(manager(slug).sessions.values()).filter(function (s) { return s.cliSessionId === id; })[0];
}

async function importAs(userKey, id, slug) {
  var client = await connect(userKey, slug);
  var answer = await answerTo(client, { type: "resume_session", cliSessionId: id }, ["session_switched", "error"]);
  return { client: client, answer: answer, session: holder(id, slug) };
}

// A session of `userKey` under `id`, open in no page yet.
function sessionOf(userKey, id, more, slug) {
  var session = manager(slug).createSession(Object.assign({ vendor: "claude", ownerId: server.people[userKey].id, activate: false }, more || {}));
  session.cliSessionId = id;
  manager(slug).saveSessionFile(session);
  return session;
}

async function open(userKey, session, slug) {
  var client = await connect(userKey, slug);
  client.send({ type: "switch_session", id: session.localId });
  await client.waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
  return client;
}

// One message, and the agent that takes it.
async function say(client, session, text) {
  var before = claudeQueries.length;
  client.send({ type: "message", text: text });
  await browsers.until(function () { return claudeQueries.length > before && session.queryInstance; }, 8000);
  return claudeQueries[before];
}

function mine(id, words, more) {
  return transcripts.conversation(ONE.home, id, Object.assign({ cwd: project, words: words, uid: ONE.uid }, more || {}));
}

function consoles(id, words, more) {
  return transcripts.conversation(consoleHome, id, Object.assign({ cwd: project, words: words }, more || {}));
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

// --- The list and the import ---

test("the list shows the asker's own conversations, read as them", async function () {
  mine(id("own-listed"), "my own listed words");
  consoles(id("console-listed"), "words of the console account");
  var rows = [
    { name: "the agent's list", fails: false },
    { name: "the list read by hand", fails: true },
  ];
  await everyRow(rows, async function (row) {
    listFails = row.fails;
    try {
      var before = startedAs.length;
      var got = (await listed("one")).map(function (s) { return s.sessionId; });
      assert.ok(got.indexOf(id("own-listed")) !== -1, row.name + ": their own");
      assert.equal(got.indexOf(id("console-listed")), -1, row.name + ": not the console's");
      assert.ok(startedAs.slice(before).indexOf(ONE.uid) !== -1, row.name + ": a process of theirs");
    } finally {
      listFails = false;
    }
  });
});

test("an import takes their own conversation and makes the session theirs", async function () {
  mine(id("own-import"), "my own imported words");
  var made = await importAs("one", id("own-import"));
  assert.equal(made.answer.type, "session_switched", made.answer.error || made.answer.text);
  assert.equal(made.session.ownerId, server.people.one.id);
  assert.equal(made.session.sessionVisibility, "private");
  assert.match(textsOf(made.session), /my own imported words[\s\S]*reply to my own imported words/);
  assert.match(made.session.title, /my own imported words/);
  var query = await say(made.client, made.session, "go on");
  assert.equal(query.opts.resumeSessionId, id("own-import"));
});

test("an id found only in the console's home is not found, as an id that is nowhere", async function () {
  consoles(id("console-only"), "words only the console account has");
  var rows = [
    { name: "a user", user: "one" },
    { name: "an administrator without an account", user: "none" },
  ];
  for (var row of rows) {
    var count = manager().sessions.size;
    var nowhere = await importAs(row.user, id("nowhere " + row.user));
    var only = await importAs(row.user, id("console-only"));
    assert.equal(only.answer.type, "error", row.name);
    assert.equal(only.answer.text, nowhere.answer.text, row.name + ": the same words");
    assert.doesNotMatch(JSON.stringify(only.client.inbox), /words only the console account has/, row.name);
    assert.equal(manager().sessions.size, count, row.name + ": no session");
    assert.equal(fs.existsSync(path.join(manager().sessionsDir, id("console-only") + ".jsonl")), false, row.name + ": no record");
  }
});

test("a person without an account is given nothing, and the log says so once", async function () {
  consoles(id("console-unmapped"), "words for nobody");
  assert.deepEqual(await listed("none"), []);
  assert.deepEqual(await listed("none"), []);
  assert.equal(logged.filter(function (l) { return /conversations not read/.test(l); }).length, 1);
});

test("a long conversation of their own is listed, titled and imported while others are answered", async function () {
  mine(id("own-long"), "the long one", { filler: " " + "word ".repeat(1100000) });
  var got = await listed("one");
  assert.ok(got.some(function (s) { return s.sessionId === id("own-long"); }), "listed");
  var ticks = 0;
  var timer = setInterval(function () { ticks++; }, 5);
  try {
    var made = await importAs("one", id("own-long"));
    assert.equal(made.answer.type, "session_switched", made.answer.text);
    assert.match(made.session.title, /the long one/);
    assert.ok(textsOf(made.session).length > 5000000, "the whole history");
    assert.ok(ticks > 3, "the console went on: " + ticks);
  } finally {
    clearInterval(timer);
  }
});

test("an odd answer from the person's process is refused, and the console goes on", async function () {
  function writes(text) { return "process.stdout.write(" + text + ")"; }
  var rows = [
    { name: "not an answer", script: writes("'nothing of the kind'"), says: /could not be understood/ },
    { name: "another shape", script: writes("JSON.stringify({ result: { length: 1 } })"), says: /could not be understood/ },
    { name: "a date outside any calendar", script: writes("JSON.stringify({ result: [{ sessionId: 'a', createdAt: 1e300 }] })"), says: /could not be understood/ },
    { name: "a value nested too deep to send on", script: writes("'{\"result\":[{\"type\":\"tool_executing\",\"input\":{\"a\":' + '['.repeat(200000) + ']'.repeat(200000) + '}}]}'"), says: /could not be understood/ },
    { name: "millions of values", script: writes("'{\"result\":[' + '{},'.repeat(5000000) + '{}]}'"), says: /answered with too much/ },
    { name: "too many bytes", script: writes("Buffer.alloc(80 * 1024 * 1024, 32)"), says: /answered with too much/ },
  ];
  await everyRow(rows, async function (row) {
    oddAnswer = row.script;
    try {
      assert.deepEqual(await listed("one"), [], "an empty list");
      var made = await importAs("one", id("odd " + row.name));
      assert.equal(made.answer.type, "error", "no session");
      assert.match(made.answer.text, row.says);
      assert.equal(made.session, undefined);
    } finally {
      oddAnswer = null;
    }
    assert.ok(Array.isArray(await listed("one")), "the console goes on");
  });
});

test("what the person's process loads starts nothing of the console", function () {
  var lib = path.join(__dirname, "..", "lib");
  var script = ["account-conversations-process", "claude-transcripts", "cli-transcript-title"].map(function (name) {
    return "require(" + JSON.stringify(path.join(lib, name)) + ");";
  }).join("") + "process.stdout.write(JSON.stringify(Object.keys(require.cache)));";
  var loaded = JSON.parse(childProcess.execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }))
    .map(function (file) { return path.relative(lib, file); }).sort();
  assert.deepEqual(loaded, ["account-conversations-process.js", "claude-transcripts.js", "cli-transcript-title.js", "conversation-place.js",
    "grant-keys.js", "request-body.js", "session-id.js", "utils.js"]);
});

test("an imported conversation is private until its owner shares it", async function () {
  var cliId = id("own-private");
  mine(cliId, "words kept to myself");
  var other = await connect("two");
  var made = await importAs("one", cliId);
  assert.equal(made.answer.type, "session_switched", made.answer.error || made.answer.text);
  var localId = made.session.localId;
  function listsIt(message) {
    return message.type === "session_list" && message.sessions.some(function (s) { return s.id === localId; });
  }
  function ownRow() {
    var rows = [].concat.apply([], made.client.inbox.filter(listsIt).map(function (m) { return m.sessions; }));
    return rows.filter(function (s) { return s.id === localId; }).pop();
  }
  await browsers.until(ownRow);
  assert.equal(ownRow().sessionVisibility, "private", "the importer sees it as private");

  other.send({ type: "switch_session", id: localId });
  other.send({ type: "resume_session", cliSessionId: cliId });
  await say(made.client, made.session, "go on");
  manager().broadcastSessionList();
  await harness.settle(300);
  assert.deepEqual(other.inbox.filter(listsIt), [], "in no list of the other member, the first or a later one");
  assert.doesNotMatch(JSON.stringify(other.inbox), /words kept to myself/);

  made.client.send({ type: "set_session_visibility", sessionId: localId, visibility: "shared" });
  await browsers.until(function () { return other.inbox.filter(listsIt).length; });
  var opened = await answerTo(other, { type: "switch_session", id: localId }, ["session_switched"]);
  assert.equal(opened.id, localId);
  assert.match(JSON.stringify(other.inbox), /words kept to myself/);
});

test("a session with a record keeps the visibility it has when it is resumed", async function () {
  var session = sessionOf("one", id("recorded-shared"));
  mine(id("recorded-shared"), "recorded and shared");
  var made = await importAs("one", id("recorded-shared"));
  assert.equal(made.session.localId, session.localId);
  assert.equal(made.session.sessionVisibility, "shared");
});

// --- An id that lies in the console's own home ---

test("an import takes no id the console's own home holds, and nothing is copied", async function () {
  var cliId = id("in-both-homes");
  consoles(cliId, "words only the console may hand on");
  var theirs = mine(cliId, "a file put under that name");
  var copy = theirs.file;
  var nowhere = await importAs("one", id("nowhere at all"));
  var made = await importAs("one", cliId);
  fs.rmSync(copy);
  if (made.session) await say(made.client, made.session, "go on");
  assert.equal(fs.existsSync(copy), false, "nothing is copied into their home");
  assert.equal(made.answer.type, "error", "refused");
  assert.equal(made.answer.text, nowhere.answer.text, "the words for an id that is nowhere");
  assert.equal(made.session, undefined, "no session");
  assert.equal(fs.existsSync(path.join(manager().sessionsDir, cliId + ".jsonl")), false, "no record");
});

// --- What the person's process says, and how many there are ---

test("what the person's process says is one clean line, in the page and in the log", async function () {
  var forged = JSON.stringify("first\nsecond\u001b[31m\r[forged] line");
  var rows = [
    { name: "a failure it answers", script: "process.stdout.write(JSON.stringify({ failed: " + forged + " }))" },
    { name: "what it writes to its error output", script: "process.stderr.write(" + forged + ".replace(/\\n/g, ' ')); process.exitCode = 1;" },
  ];
  var control = /[\u0000-\u001f\u007f\u2028\u2029]/;
  await everyRow(rows, async function (row) {
    var from = logged.length;
    oddAnswer = row.script;
    try {
      assert.deepEqual(await listed("one"), []);
      var made = await importAs("one", id("said " + row.name));
      assert.equal(made.answer.type, "error");
      assert.match(made.answer.text, /forged/);
      assert.doesNotMatch(made.answer.text, control, "the page");
    } finally {
      oddAnswer = null;
    }
    var said = logged.slice(from).filter(function (line) { return /forged/.test(line); });
    assert.ok(said.length > 0, "logged");
    said.forEach(function (line) { assert.doesNotMatch(line, control, "the log"); });
  });
});

test("a few of one account's requests run at a time, and each is answered", async function () {
  var client = await connect("one");
  mostReading = {};
  // Every one of them fails, slowly enough that they pile up.
  oddAnswer = "setTimeout(function () { process.stdout.write('nothing'); }, 300)";
  function lists() { return client.inbox.filter(function (m) { return m.type === "cli_session_list"; }); }
  try {
    for (var i = 0; i < 7; i++) client.send({ type: "list_cli_sessions" });
    var other = listed("two");
    await client.waitFor(function () { return lists().length === 7; }, 20000);
    await other;
  } finally {
    oddAnswer = null;
  }
  assert.equal(mostReading[ONE.uid], 3, "of one account at once");
  if (IS_ROOT) assert.ok(mostReading[TWO.uid] >= 1, "another account is not held up by them");
});

// --- The title, helper agents and the rename of a session with an owner ---

function aiTitle(title, sessionId) { return { type: "ai-title", aiTitle: title, sessionId: sessionId }; }

test("the agent's title and helper texts are read as the session's owner, whoever looks", async function () {
  var sessionId = id("titled");
  mine(sessionId, "titled words", { extra: [aiTitle("The owner's title", sessionId)] });
  transcripts.helperAgent(ONE.home, sessionId, "ab12", { cwd: project, words: "what the owner's helper was asked", uid: ONE.uid });
  consoles(sessionId, "other words", { extra: [aiTitle("The console account's title", sessionId)] });
  transcripts.helperAgent(consoleHome, sessionId, "cd34", { cwd: project, words: "what another helper was asked" });
  var session = sessionOf("one", sessionId);
  var other = await open("two", session);

  var before = startedAs.length;
  var texts = await answerTo(other, { type: "get_subagent_messages", sessionId: session.localId, agentId: "ab12" }, ["subagent_transcript"]);
  assert.match(JSON.stringify(texts), /what the owner's helper was asked/);
  assert.ok(startedAs.slice(before).indexOf(ONE.uid) !== -1, "helper texts by a process of the owner");

  var owner = await open("one", session);
  var query = await say(owner, session, "title me");
  before = startedAs.length;
  query.report({ yokeType: "result", cost: null, duration: null, sessionId: sessionId });
  await browsers.until(function () { return session.title === "The owner's title"; }, 8000);
  assert.ok(startedAs.slice(before).indexOf(ONE.uid) !== -1, "the title by a process of the owner");
});

test("AC18: names in the owner's transcript and sidecar are read as the owner", async function () {
  var rows = [
    { name: "a /rename over the agent's title", extra: ["A person's name"], expect: "A person's name" },
    { name: "a sidecar name written over", extra: ["a first line"], sidecar: "Kept name", expect: "Kept name" },
  ];
  await everyRow(rows, async function (row) {
    var sessionId = id("names " + row.name);
    var made = mine(sessionId, "a first line", { extra: [aiTitle("The agent's title", sessionId)].concat(row.extra.map(function (title) {
      return { type: "custom-title", customTitle: title, sessionId: sessionId };
    })) });
    if (row.sidecar) {
      transcripts.write(path.join(path.dirname(made.file), sessionId, "custom-title.json"), JSON.stringify({ customTitle: row.sidecar, by: "command" }), ONE.uid);
    }
    var session = sessionOf("one", sessionId);
    delete session.titleSettled;
    await browsers.contextOf(server, "p").sdk.refreshAiTitle(session);
    assert.equal(session.title, row.expect);
  });
});

test("a rename of a shared session is written in the owner's home, whoever renames", async function () {
  var sessionId = id("renamed");
  var theirs = mine(sessionId, "to be renamed");
  var session = sessionOf("one", sessionId);
  var other = await open("two", session);
  other.send({ type: "rename_session", id: session.localId, title: "Named by the other one" });
  await browsers.until(function () { return fs.readFileSync(theirs.file, "utf8").indexOf("Named by the other one") !== -1; }, 8000);
  assert.equal(fs.existsSync(path.join(transcripts.folderOf(consoleHome, project), sessionId + ".jsonl")), false);
});

// --- Fork ---

async function withTurn(userKey, sessionId, words, more) {
  var made = mine(sessionId, words);
  var session = sessionOf(userKey, sessionId, more);
  session.history.push({ type: "user_message", text: words }, { type: "message_uuid", uuid: made.userUuid, messageType: "user" },
    { type: "delta", text: "reply to " + words });
  session.messageUUIDs.push({ uuid: made.userUuid, type: "user", historyIndex: 1 });
  manager().saveSessionFile(session);
  return { session: session, uuid: made.replyUuid };
}

test("a fork of their own session is made and read in their home, and is theirs", async function () {
  var sessionId = id("fork-own");
  var made = await withTurn("one", sessionId, "fork these words", { sessionVisibility: "private" });
  var client = await open("one", made.session);
  var inConsole = fs.existsSync(path.join(consoleHome, ".claude", "projects")) ? fs.readdirSync(transcripts.folderOf(consoleHome, project)).sort() : [];
  var answer = await answerTo(client, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
  assert.equal(answer.type, "fork_complete", answer.text);
  var copy = manager().sessions.get(answer.sessionId);
  assert.equal(copy.ownerId, server.people.one.id);
  assert.equal(copy.sessionVisibility, "private");
  assert.match(textsOf(copy), /fork these words[\s\S]*reply to fork these words/);
  assert.equal(fs.existsSync(path.join(transcripts.folderOf(ONE.home, project), copy.cliSessionId + ".jsonl")), true);
  assert.deepEqual(fs.readdirSync(transcripts.folderOf(consoleHome, project)).sort(), inConsole);
  var query = await say(client, copy, "go on in the copy");
  assert.equal(query.opts.resumeSessionId, copy.cliSessionId);
});

test("a fork of a conversation the console holds copies it first, or says once why not", async function () {
  var rows = [
    { name: "recorded in the console's home", user: "one", blocked: false },
    { name: "a copy that cannot be made", user: "one", blocked: true },
    { name: "one that is nowhere", user: "one", blocked: false, nowhere: true },
  ];
  await everyRow(rows, async function (row) {
    var sessionId = id("fork " + row.name);
    var made = row.nowhere ? { userUuid: id("nowhere-user"), replyUuid: id("nowhere-reply") } : consoles(sessionId, row.name);
    var session = sessionOf(row.user, sessionId);
    session.history.push({ type: "user_message", text: row.name }, { type: "message_uuid", uuid: made.userUuid, messageType: "user" },
      { type: "delta", text: "reply to " + row.name });
    session.messageUUIDs.push({ uuid: made.userUuid, type: "user", historyIndex: 1 });
    manager().saveSessionFile(session);
    var client = await open(row.user, session);
    var before = JSON.stringify(session.history);
    var count = manager().sessions.size;
    var copy = path.join(transcripts.folderOf(ONE.home, project), sessionId + ".jsonl");
    // Something already in the way of the unfinished copy that cannot be removed.
    if (row.blocked) {
      fs.mkdirSync(path.join(copy + ".part", "kept"), { recursive: true });
      fs.chmodSync(copy + ".part", 0o500);
      if (IS_ROOT) fs.chownSync(copy + ".part", 0, 0);
    }
    var said = client.inbox.length;
    var answer;
    try {
      answer = await answerTo(client, { type: "fork_session", uuid: made.replyUuid }, ["fork_complete", "error"]);
      await harness.settle(200);
    } finally {
      // Left as it is, an account without root's rights could not clear it away.
      if (row.blocked) fs.chmodSync(copy + ".part", 0o700);
    }
    if (row.nowhere) {
      assert.match(String(answer.text), /^Fork failed: Clagentic: Console cannot continue this session, because the agent no longer has its conversation/);
      assert.equal(manager().sessions.size, count, "no session");
      return;
    }
    if (!row.blocked) {
      assert.equal(answer.type, "fork_complete", answer.text);
      assert.equal(fs.existsSync(copy), true, "copied into their home");
      return;
    }
    assert.equal(answer.type, "error");
    assert.match(answer.text, /^Fork failed: .*could not be copied/);
    assert.deepEqual(client.inbox.slice(said).filter(function (m) { return m.type === "error" || m.type === "fork_complete"; }).length, 1, "one message");
    assert.equal(manager().sessions.size, count, "no session");
    assert.equal(JSON.stringify(session.history), before, "the original");
  });
});

test("a fork whose new id the console's own home holds is refused, and nothing is copied", async function () {
  var cliId = id("named-for-fork");
  consoles(cliId, "words only the console may hand on");
  var made = await withTurn("one", id("fork-naming"), "ordinary words");
  var client = await open("one", made.session);
  var count = manager().sessions.size;
  var said = client.inbox.length;
  // The person's process names that id as the copy it made.
  oddAnswer = "var q = JSON.parse(require('fs').readFileSync(0, 'utf8'));" +
    "process.stdout.write(JSON.stringify({ result: q.op === 'fork' ? { sessionId: '" + cliId + "' } : null }))";
  var answer;
  try {
    answer = await answerTo(client, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
    await harness.settle(200);
  } finally {
    oddAnswer = null;
  }
  if (answer.type === "fork_complete") await say(client, manager().sessions.get(answer.sessionId), "go on");
  assert.equal(fs.existsSync(path.join(transcripts.folderOf(ONE.home, project), cliId + ".jsonl")), false, "nothing is copied into their home");
  assert.equal(answer.type, "error", "refused");
  assert.match(answer.text, /^Fork failed: /);
  assert.equal(client.inbox.slice(said).filter(function (m) { return m.type === "error" || m.type === "fork_complete"; }).length, 1, "one message");
  assert.equal(manager().sessions.size, count, "no session");
});

test("a fork of an imported conversation is private, as the import is", async function () {
  var cliId = id("import-then-fork");
  var theirs = mine(cliId, "imported and forked");
  var made = await importAs("one", cliId);
  assert.equal(made.answer.type, "session_switched", made.answer.text);
  var forked = await answerTo(made.client, { type: "fork_session", uuid: theirs.replyUuid }, ["fork_complete", "error"]);
  assert.equal(forked.type, "fork_complete", forked.text);
  var copy = manager().sessions.get(forked.sessionId);
  assert.equal(copy.ownerId, server.people.one.id);
  assert.equal(copy.sessionVisibility, "private");
});

test("another person's session is not offered for a fork, and is refused", async function () {
  var rows = [
    { name: "Claude", make: function () { return withTurn("one", id("fork-other"), "not to be copied"); } },
    { name: "Codex", make: async function () {
      var session = sessionOf("one", "thread-of-one", { vendor: "codex" });
      session.history.push({ type: "user_message", text: "codex words" }, { type: "message_uuid", uuid: "cx-1", messageType: "user", turnId: "turn-1" });
      session.messageUUIDs.push({ uuid: "cx-1", type: "user", historyIndex: 1, turnId: "turn-1" });
      manager().saveSessionFile(session);
      return { session: session, uuid: "cx-1" };
    } },
  ];
  for (var row of rows) {
    var made = await row.make();
    var client = await connect("two");
    var switched = await answerTo(client, { type: "switch_session", id: made.session.localId }, ["session_switched"]);
    assert.match(String(switched.forkRefusal), /only by the person it belongs to/, row.name + ": the page is told");
    var owner = await connect("one");
    var ownSwitch = await answerTo(owner, { type: "switch_session", id: made.session.localId }, ["session_switched"]);
    assert.equal(ownSwitch.forkRefusal, undefined, row.name + ": the owner");
    var count = manager().sessions.size;
    var forks = codexForks;
    var answer = await answerTo(client, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
    assert.equal(answer.type, "error", row.name);
    assert.match(answer.text, /only by the person it belongs to/, row.name);
    assert.equal(manager().sessions.size, count, row.name + ": no session");
    assert.equal(codexForks, forks, row.name + ": no thread forked");
  }
});

// --- A session of nobody ---

// A stored session that belongs to nobody, with one turn the console holds.
function nobodys(sessionId, words) {
  var made = consoles(sessionId, words);
  var session = manager().createSession({ vendor: "claude", activate: false });
  session.cliSessionId = sessionId;
  session.history.push({ type: "user_message", text: words }, { type: "message_uuid", uuid: made.userUuid, messageType: "user" },
    { type: "delta", text: "reply to " + words });
  session.messageUUIDs.push({ uuid: made.userUuid, type: "user", historyIndex: 1 });
  manager().saveSessionFile(session);
  return { session: session, uuid: made.replyUuid };
}

test("nothing of the agent's store is read for a session of nobody, and no error is shown", async function () {
  var sessionId = id("nobody-read");
  var made = nobodys(sessionId, "read from the console's record");
  fs.appendFileSync(path.join(transcripts.folderOf(consoleHome, project), sessionId + ".jsonl"),
    JSON.stringify({ type: "ai-title", aiTitle: "A title of the agent", sessionId: sessionId }) + "\n");
  var title = made.session.title;
  var client = await open("none", made.session);
  var before = startedAs.length;
  var said = client.inbox.length;
  var listedTexts = await answerTo(client, { type: "list_subagents" }, ["subagent_list"]);
  assert.deepEqual(listedTexts.subagents, []);
  assert.equal(listedTexts.error, undefined);
  browsers.contextOf(server, "p").sdk.processSDKMessage(made.session, { yokeType: "result", cost: null, duration: null, sessionId: sessionId });
  await harness.settle(300);
  assert.equal(made.session.title, title, "no title of the agent");
  assert.equal(startedAs.length, before, "no process reads for nobody");
  assert.deepEqual(client.inbox.slice(said).filter(function (m) { return m.type === "error"; }), []);
});

test("taking a session over tells each page on it whether it may fork it", async function () {
  var made = nobodys(id("taken-while-seen"), "taken while two look");
  var other = await open("none", made.session);
  var taker = await open("head", made.session);
  taker.send({ type: "take_over_session", localId: made.session.localId, scheduled: [] });
  function owned(m) { return m.type === "session_has_owner" && m.localId === made.session.localId; }
  assert.equal((await taker.waitFor(owned)).forkRefusal, "", "the new owner");
  assert.match(String((await other.waitFor(owned)).forkRefusal), /only by the person it belongs to/, "somebody else who has it open");
});

test("after a takeover a fork and the first turn work from the new owner's home", async function () {
  var sessionId = id("taken-then-forked");
  var made = nobodys(sessionId, "held by the console for whoever takes it");
  var client = await open("head", made.session);
  client.send({ type: "take_over_session", localId: made.session.localId, scheduled: [] });
  await client.waitFor(function (m) { return m.type === "session_has_owner" && m.localId === made.session.localId; });
  var answer = await answerTo(client, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
  assert.equal(answer.type, "fork_complete", answer.text);
  var copy = manager().sessions.get(answer.sessionId);
  assert.equal(copy.ownerId, server.people.head.id);
  [sessionId, copy.cliSessionId].forEach(function (name) {
    assert.equal(fs.statSync(path.join(transcripts.folderOf(TWO.home, project), name + ".jsonl")).uid, TWO.uid, name);
  });
  var back = await open("head", made.session);
  var query = await say(back, made.session, "the first turn");
  assert.equal(query.opts.resumeSessionId, sessionId);
  assert.equal(query.opts.readAsUser, TWO.name);
});

test("after a takeover the new owner may rewind and fork, and somebody who may not is refused both", async function () {
  var made = nobodys(id("taken-then-rewound"), "rewound by its new owner only");
  var session = made.session;
  var target = session.messageUUIDs[0].uuid;
  var owner = await open("head", session);
  owner.send({ type: "take_over_session", localId: session.localId, scheduled: [] });
  var taken = await owner.waitFor(function (m) { return m.type === "session_has_owner" && m.localId === session.localId; });
  assert.equal(taken.forkRefusal, "", "the new owner may fork");
  owner.send({ type: "set_session_visibility", sessionId: session.localId, visibility: "shared" });
  await browsers.until(function () { return session.sessionVisibility === "shared"; });

  // What the other person's page draws both controls from.
  var other = await open("plain", session);
  function last(type) { return other.inbox.filter(function (m) { return m.type === type; }).pop(); }
  assert.equal(last("my_permissions").permissions.sessionDelete, false);
  assert.equal(last("session_list").sessions.filter(function (s) { return s.id === session.localId; })[0].ownerId, server.people.head.id);
  assert.match(String(last("session_switched").forkRefusal), /only by the person it belongs to/);

  var history = session.history.length;
  var count = manager().sessions.size;
  var preview = await answerTo(other, { type: "rewind_preview", uuid: target }, ["rewind_preview_result", "rewind_error"]);
  var rewind = await answerTo(other, { type: "rewind_execute", uuid: target, mode: "chat" }, ["rewind_complete", "rewind_error"]);
  [preview, rewind].forEach(function (answer) {
    assert.equal(answer.text, "Only the owner of this session, or somebody who may delete sessions, can rewind it.", answer.type);
  });
  var fork = await answerTo(other, { type: "fork_session", uuid: made.uuid }, ["fork_complete", "error"]);
  assert.match(String(fork.text), /only by the person it belongs to/, fork.type);
  assert.equal(session.history.length, history, "nothing is cut");
  assert.equal(manager().sessions.size, count, "no copy");

  var done = await answerTo(owner, { type: "rewind_execute", uuid: target, mode: "chat" }, ["rewind_complete", "rewind_error"]);
  assert.equal(done.type, "rewind_complete", done.text);
  assert.equal(session.messageUUIDs.length, 0, "the conversation is cut");
});

// --- A conversation the agent does not have ---

// A session of "one" whose first turn was stopped before the agent wrote anything.
function stoppedFirstTurn(sessionId) {
  var session = sessionOf("one", sessionId);
  session.history.push({ type: "user_message", text: "stopped", messageId: sessionId + "-m" }, { type: "thinking_stop" }, { type: "done", code: 0 });
  manager().saveSessionFile(session);
  return session;
}

function lost(query, sessionId) {
  query.report({ yokeType: "result", subtype: "error_during_execution", conversationMissing: sessionId });
  query.end();
}

test("a new session whose first turn was stopped is started under the known id as its owner", async function () {
  var sessionId = id("stopped-first");
  var session = stoppedFirstTurn(sessionId);
  var client = await open("one", session);
  var first = await say(client, session, "go on");
  assert.equal(first.opts.resumeSessionId, sessionId);
  var count = claudeQueries.length;
  lost(first, sessionId);
  var second = await browsers.until(function () { return claudeQueries.length > count && claudeQueries[count].pushed.length && claudeQueries[count]; }, 8000);
  assert.deepEqual([second.opts.resumeSessionId, second.opts.newSessionId, second.opts.readAsUser], [undefined, sessionId, ONE.name]);
  second.report({ yokeType: "turn_start", uuid: "anew-uuid", messageType: "user", sessionId: sessionId });
  second.report({ yokeType: "result", subtype: "success", cost: null, duration: null, sessionId: sessionId });
  await harness.settle(300);
  assert.equal(session.cliSessionId, sessionId);
  assert.deepEqual(session.history.filter(function (e) { return e.type === "error" || e.type === "system_info"; }), []);
});

test("a stop while the instruction files are read starts nothing", async function () {
  var instructions = require("../lib/yoke/instructions");
  var real = instructions.scanAndMergeAs;
  var rows = [
    { name: "the start of a turn", second: false },
    { name: "the second start of a lost conversation", second: true },
  ];
  await everyRow(rows, async function (row) {
    var sessionId = id("stop " + row.name);
    var session = stoppedFirstTurn(sessionId);
    var client = await open("one", session);
    var release = null;
    function hold() {
      instructions.scanAndMergeAs = function () {
        var self = this;
        var args = arguments;
        return new Promise(function (resolve) { release = resolve; }).then(function () { return real.apply(self, args); });
      };
    }
    var count = claudeQueries.length;
    try {
      if (row.second) {
        var first = await say(client, session, "go on");
        hold();
        lost(first, sessionId);
        count = claudeQueries.length;
      } else {
        hold();
        client.send({ type: "message", text: "go on" });
      }
      await browsers.until(function () { return release; }, 8000);
      client.send({ type: "stop" });
      await harness.settle(100);
      release();
      await browsers.until(function () { return claudeQueries.length > count; }, 8000);
      await harness.settle(300);
    } finally {
      instructions.scanAndMergeAs = real;
    }
    assert.deepEqual(claudeQueries[count].pushed, [], "nothing is pushed");
    assert.equal(!!session.queryInstance, false);
    assert.equal(!!session.isProcessing, false);
  });
});

// --- Where the copy into a person's account goes ---

test("a recorded conversation is copied to the folder the agent reads it from", async function () {
  var rows = [
    { name: "a path with a dot, an underscore and a space", slug: "dotted" },
    { name: "a long path", slug: "long" },
    { name: "a project registered through a link", slug: "linked" },
    { name: "a conversation under an older folder name", slug: "older", folder: function (cwd) { return cwd.replace(/\//g, "-"); } },
  ];
  await everyRow(rows, async function (row) {
    var cwd = server.dirs[row.slug];
    var resolved = fs.realpathSync(cwd);
    var sessionId = id("copy " + row.slug);
    transcripts.conversation(consoleHome, sessionId, {
      cwd: resolved,
      words: "recorded before",
      folder: row.folder ? path.join(consoleHome, ".claude", "projects", row.folder(resolved)) : null,
    });
    var session = sessionOf("two", sessionId, null, row.slug);
    var client = await open("two", session, row.slug);
    var query = await say(client, session, "carry on");
    assert.equal(query.opts.resumeSessionId, sessionId, row.name);
    assert.equal(transcripts.agentFinds(TWO.home, cwd, sessionId), true, row.name);
  });
});
