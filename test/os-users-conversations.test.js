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
var realExecFile = childProcess.execFile;
childProcess.execFile = function (command, args, options) {
  if (options && options.uid !== undefined) startedAs.push(options.uid);
  return realExecFile.apply(this, arguments);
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
      claudeQueries.push({ opts: queryOpts, report: function (event) { events.push(event); wake(); }, end: end });
      return Promise.resolve({
        pushMessage: function () {}, endInput: function () {}, abort: end, close: end,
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
