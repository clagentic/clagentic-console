"use strict";
// In os-users mode the files of a project and of a person's home are read as
// the person: through a real server, real sockets and real routes, with the
// agents stood in. As root the person is a second account (a uid without an
// entry, answered for by a stand-in getent); otherwise it is whoever runs the
// suite. A private file has mode 000, which neither of the two may read.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "person-files-")));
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

var logged = [];
var realWarn = console.warn;
console.warn = function () {
  logged.push(Array.prototype.join.call(arguments, " "));
  return realWarn.apply(console, arguments);
};

var CODEX_STAND_IN = path.join(SANDBOX, "codex");
fs.writeFileSync(CODEX_STAND_IN, "#!/bin/sh\necho 'codex-cli 0.162.1'\n", { mode: 0o755 });
process.env.CLAGENTIC_CONSOLE_CODEX_PATH = CODEX_STAND_IN;

// The reading process, and what runs in its place while `instead` is set.
var instead = null;
var realExecFile = childProcess.execFile;
childProcess.execFile = function (command, args, options, done) {
  if (!instead || !args || args.indexOf("-e") === -1) return realExecFile.apply(this, arguments);
  return realExecFile(process.execPath, ["-e", instead], Object.assign({}, options, { uid: undefined, gid: undefined, timeout: 1500 }), done);
};

var harness = require("./access-harness");
var browsers = require("./helpers/session-browser");

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
  return file;
}

// A file nobody but root reads, outside every project and home.
function privateFile(name, content) {
  return write(path.join(SANDBOX, "outside", name), content, 0o000);
}

function link(target, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}

function skill(description) { return "---\ndescription: " + description + "\nversion: 1.2.3\n---\n"; }
function flow(name, description) { return "export const meta = { name: '" + name + "', description: '" + description + "' }\n"; }
function agent(description) { return "---\ndescription: " + description + "\n---\nbody of " + description + "\n"; }

// The same set of skill, workflow and agent files, below a project or a home.
function plant(base, where) {
  var dot = path.join(base, ".claude");
  write(path.join(dot, "skills", where + "-skill", "SKILL.md"), skill("open " + where + " skill"));
  link(privateFile(where + "-skill", skill("PRIVATE " + where + " skill")), path.join(dot, "skills", where + "-hidden", "SKILL.md"));
  write(path.join(dot, "workflows", where + "-flow.js"), flow(where + "-flow", "open " + where + " flow"));
  link(privateFile(where + "-js", flow(where + "-hidden-js", "PRIVATE " + where + " js")), path.join(dot, "workflows", where + "-hidden.js"));
  link(privateFile(where + "-md", "PRIVATE " + where + " md\n"), path.join(dot, "workflows", where + "-hidden-md.md"));
  write(path.join(dot, "agents", where + "-agent.md"), agent("open " + where + " agent"));
  link(privateFile(where + "-agent", agent("PRIVATE " + where + " agent")), path.join(dot, "agents", where + "-hidden-agent.md"));
}

var server;
var project;
var claudeStarts = [];
var codexTexts = [];

// A claude that reports its commands once and then stays.
function standInClaude() {
  var claude = require("../lib/yoke/adapters/claude");
  var create = claude.createClaudeAdapter;
  claude.createClaudeAdapter = function (opts) {
    var adapter = create(opts);
    adapter.init = function () { return Promise.resolve({ models: [], skills: [], slashCommands: [] }); };
    adapter.supportedModels = function () { return Promise.resolve([]); };
    adapter.createQuery = function (queryOpts) {
      claudeStarts.push(queryOpts);
      var done = null;
      var finished = new Promise(function (resolve) { done = resolve; });
      var events = [{ yokeType: "init", skills: [], slashCommands: ["help"] }];
      return Promise.resolve({
        pushMessage: function () {}, endInput: function () {}, abort: function () { done(); }, close: function () { done(); },
        [Symbol.asyncIterator]: function () {
          return { next: function () {
            if (events.length) return Promise.resolve({ value: events.shift(), done: false });
            return finished.then(function () { return { done: true }; });
          } };
        },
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
      { key: "none", username: "none", role: "admin" },
    ],
    projects: [{ slug: "p", visibility: "public", ownerKey: "one" }],
    beforeServer: function () {
      browsers.standIns();
      standInClaude();
      var AppServer = require("../lib/yoke/codex-app-server").CodexAppServer;
      var send = AppServer.prototype.send;
      AppServer.prototype.send = function (method, params) {
        if (method === "turn/start") codexTexts.push(params.input[0].text);
        return send.apply(this, arguments);
      };
    },
  });
  project = server.dirs.p;
  [path.dirname(path.dirname(project)), path.dirname(project), project].forEach(function (dir) { fs.chmodSync(dir, 0o755); });

  plant(project, "project");
  plant(ONE.home, "home");
  var consoleHome = process.env.HOME;
  write(path.join(consoleHome, ".claude", "skills", "console-skill", "SKILL.md"), skill("PRIVATE console skill"));
  write(path.join(consoleHome, ".claude", "workflows", "console-flow.js"), flow("console-flow", "PRIVATE console flow"));
  write(path.join(consoleHome, ".claude", "agents", "console-agent.md"), agent("PRIVATE console agent"));

  // The instruction files: a link to a private file, a private file, a link
  // inside the project and an ordinary file.
  link(privateFile("claude", "PRIVATE claude notes"), path.join(project, "CLAUDE.md"));
  link(privateFile("agents-md", "PRIVATE agents notes"), path.join(project, "AGENTS.md"));
  write(path.join(project, ".cursorrules"), "PRIVATE cursor notes", 0o000);
  write(path.join(project, "docs", "copilot.md"), "open linked notes");
  link(path.join("..", "docs", "copilot.md"), path.join(project, ".github", "copilot-instructions.md"));
  write(path.join(project, "COPILOT.md"), "open copilot notes");

  link(privateFile("named", agent("PRIVATE named agent")), path.join(ONE.home, ".claude", "agents", "named.md"));
  link(privateFile("settings", "PRIVATE settings"), path.join(project, ".claude", "settings.json"));
  write(path.join(ONE.home, ".claude", "settings.json"), JSON.stringify({ hooks: { NoSuchEvent: [] } }));
});

test.after(async function () {
  console.warn = realWarn;
  if (server) await server.stop();
});

async function newSession(userKey, vendor) {
  var c = await server.connect("p", userKey);
  function switches() { return c.inbox.filter(function (m) { return m.type === "session_switched"; }); }
  // The switch that a connection starts with is not the new session's.
  await harness.settle();
  var before = switches().length;
  c.send({ type: "new_session", vendor: vendor });
  c.sessionId = (await browsers.until(function () { return switches()[before]; })).id;
  return c;
}

async function started(list, send) {
  var before = list.length;
  send();
  return browsers.until(function () { return list.length > before && list[before]; });
}

function names(list) { return list.map(function (entry) { return entry.name; }).sort(); }

function assertNothingPrivate(value, what) {
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE/, what);
}

var turn = null;
async function claudeTurn() {
  if (turn) return turn;
  var c = await newSession("one", "claude");
  c.send({ type: "set_session_agent", sessionId: c.sessionId, agentName: "named" });
  var opts = await started(claudeStarts, function () { c.send({ type: "message", text: "go" }); });
  var commands = await c.waitFor(function (m) { return m.type === "slash_commands" && m.commands.some(function (x) { return x.name === "help"; }); });
  turn = { client: c, opts: opts, commands: commands.commands };
  return turn;
}

test("instructions of a claude query hold what the person may read, in order", async function () {
  var prompt = (await claudeTurn()).opts.systemPrompt;
  assertNothingPrivate(prompt, "instructions");
  assert.ok(prompt.indexOf("open linked notes") !== -1 && prompt.indexOf("open linked notes") < prompt.indexOf("open copilot notes"), prompt);
});

test("instructions of a codex query hold what the person may read", async function () {
  var c = await newSession("one", "codex");
  var text = await started(codexTexts, function () { c.send({ type: "message", text: "go" }); });
  assertNothingPrivate(text, "instructions");
  assert.match(text, /open copilot notes/);
});

test("the file of the named agent is read as the person, and the session starts", async function () {
  var opts = (await claudeTurn()).opts;
  assertNothingPrivate(opts.adapterOptions.CLAUDE.systemPrompt || "", "the agent's text");
});

test("a session's command list holds the person's and the project's readable skills and workflows", async function () {
  var commands = (await claudeTurn()).commands;
  assertNothingPrivate(commands, "the command list");
  assert.deepEqual(names(commands), ["help", "home-flow", "home-skill", "project-flow", "project-skill"]);
});

test("the list of agents holds those of the project and of the person's home that they may read", async function () {
  var c = await server.connect("p", "one");
  c.send({ type: "get_agents" });
  var list = await c.waitFor(function (m) { return m.type === "project_agents_list"; });
  assertNothingPrivate(list, "agents");
  assert.deepEqual(names(list.agents), ["home-agent", "project-agent"]);
});

test("the installed skills are those the person may read", async function () {
  var res = await server.request("GET", "/p/p/api/installed-skills", "one");
  assertNothingPrivate(res.body, "installed skills");
  assert.deepEqual(Object.keys(JSON.parse(res.body).installed).sort(), ["home-skill", "project-skill"]);
});

test("a skill update check reads as the person and takes a folder name only", async function () {
  var res = await server.request("POST", "/p/p/api/check-skill-updates", "one", { skills: [
    { name: "home-skill", url: "none" }, { name: "home-hidden", url: "none" },
  ] });
  var versions = {};
  JSON.parse(res.body).results.forEach(function (r) { versions[r.name] = r.installedVersion; });
  assert.deepEqual(versions, { "home-skill": "1.2.3", "home-hidden": "" });
  var bad = await server.request("POST", "/p/p/api/check-skill-updates", "one", { skills: [{ name: "../skills/home-skill", url: "none" }] });
  assert.equal(bad.status, 400);
});

test("the settings check shows the person's own findings to them alone, and nothing of a private file", async function () {
  var other = await newSession("two", "claude");
  var t = await claudeTurn();
  await t.client.waitFor(function (m) { return m.type === "diagnostic" && /NoSuchEvent/.test(m.message); });
  await harness.settle();
  assertNothingPrivate(t.client.inbox, "what the person was sent");
  assertNothingPrivate(other.inbox, "what another person was sent");
  assert.doesNotMatch(JSON.stringify(other.inbox), /NoSuchEvent/);
});

test("without a usable account nothing is read, the lists are empty and the log says it once", async function () {
  var c = await server.connect("p", "none");
  var before = logged.length;
  for (var i = 0; i < 2; i++) {
    c.inbox.length = 0;
    c.send({ type: "get_agents" });
    var list = await c.waitFor(function (m) { return m.type === "project_agents_list"; });
    assert.deepEqual(list.agents, []);
    var res = await server.request("GET", "/p/p/api/installed-skills", "none");
    assert.deepEqual(JSON.parse(res.body).installed, {});
  }
  var lines = logged.slice(before).filter(function (line) { return /not read/.test(line); });
  assert.equal(lines.length, 2, "one line for each kind of file:\n" + lines.join("\n"));
});

test("two people with different rights each get their own", { skip: !IS_ROOT && "needs a second account that can be started here" }, async function () {
  var file = write(path.join(project, ".claude", "agents", "one-only.md"), agent("of one"), 0o600);
  fs.chownSync(file, ONE.uid, ONE.gid);
  var seen = {};
  for (var key of ["one", "two", "one"]) {
    var c = await server.connect("p", key);
    c.send({ type: "get_agents" });
    var list = await c.waitFor(function (m) { return m.type === "project_agents_list"; });
    seen[key] = names(list.agents).indexOf("one-only") !== -1;
  }
  fs.unlinkSync(file);
  assert.deepEqual(seen, { one: true, two: false });
});

test("while a reading process hangs the console answers others, then goes on without what was not read", async function () {
  var waiting = await server.connect("p", "one");
  var other = await server.connect("p", "two");
  var c = await newSession("one", "claude");
  instead = "setTimeout(function () {}, 30000)";
  try {
    var startsBefore = claudeStarts.length;
    waiting.send({ type: "get_agents" });
    c.send({ type: "message", text: "go" });
    await harness.settle();
    other.send({ type: "list_agents" });
    await other.waitFor(function (m) { return m.type === "agents_list"; });
    assert.equal(waiting.inbox.filter(function (m) { return m.type === "project_agents_list"; }).length, 0);
    assert.equal(claudeStarts.length, startsBefore);
    var list = await waiting.waitFor(function (m) { return m.type === "project_agents_list"; });
    assert.deepEqual(list.agents, []);
    var opts = await browsers.until(function () { return claudeStarts[startsBefore]; });
    assert.equal(opts.systemPrompt, undefined);
  } finally {
    instead = null;
  }
});

test("a query starts without the files when the reading process answers in another shape", async function () {
  var c = await newSession("one", "claude");
  var before = logged.length;
  instead = "var wants = JSON.parse(require('fs').readFileSync(0, 'utf8')).wants;" +
    "process.stdout.write(JSON.stringify(wants.map(function () { return { text: { a: 1 } }; })));";
  try {
    var opts = await started(claudeStarts, function () { c.send({ type: "message", text: "go" }); });
    assert.equal(opts.systemPrompt, undefined);
    assert.ok(logged.slice(before).some(function (line) { return /project instructions not read as .*could not be understood/.test(line); }));
  } finally {
    instead = null;
  }
});
