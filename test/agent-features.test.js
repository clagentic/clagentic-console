"use strict";
// An agent's optional features (lib/agent-features.js, Claude's list in
// lib/yoke/adapters/claude-features.js): what a session's Claude is handed, in
// the console's process and in the worker of a Linux account, what is stored by
// the real daemon, and what an Allow for session grants on a tool that is one
// name over many actions. The Claude Agent SDK is the recording stand-in.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");

nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

var world = require("./prompt-harness-world");
var { startWorkerProcess } = require("./helpers/worker-process");
var { bootDaemon, signalPid, waitForExit } = require("./fixtures/daemon-harness");
var WebSocket = require("ws");
var { execFileSync } = require("child_process");

var ON = "CLAUDE_CODE_ARTIFACT";
var OFF = "CLAUDE_CODE_DISABLE_ARTIFACT";
var LOGIN_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

// The two variables as one word each, so a row names both.
function artifactVars(env) {
  return [env[ON] === undefined ? "-" : env[ON], env[OFF] === undefined ? "-" : env[OFF]].join(" ");
}

// Runs fn with a process environment that names none of the variables and a
// Claude config dir of its own, holding `settingsEnv` as its env block.
async function withClaudeHome(settingsEnv, fn) {
  var saved = Object.assign({}, process.env);
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-features-"));
  LOGIN_NAMES.concat([ON, OFF]).forEach(function (name) { delete process.env[name]; });
  process.env.CLAUDE_CONFIG_DIR = dir;
  if (settingsEnv) fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: settingsEnv }));
  try {
    return await fn(dir);
  } finally {
    Object.keys(process.env).forEach(function (name) { if (!(name in saved)) delete process.env[name]; });
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

var ENV_ROWS = [
  { name: "nothing chosen", on: true, want: "1 -" },
  { name: "turned off", on: false, want: "- 1" },
  { name: "the on variable named by the daemon", base: { CLAUDE_CODE_ARTIFACT: "0" }, on: false, want: "0 -" },
  { name: "the off variable named by Settings, empty", overlay: { CLAUDE_CODE_DISABLE_ARTIFACT: "" }, on: true, want: "- " },
  { name: "an API key", base: { ANTHROPIC_API_KEY: "k" }, on: true, want: "- -" },
  { name: "a token from Settings", overlay: { ANTHROPIC_AUTH_TOKEN: "t" }, on: true, want: "- -" },
  { name: "Bedrock", base: { CLAUDE_CODE_USE_BEDROCK: "1" }, on: true, want: "- -" },
  { name: "Vertex from the settings file", settingsEnv: { CLAUDE_CODE_USE_VERTEX: "1" }, on: true, want: "- -" },
  { name: "Foundry", base: { CLAUDE_CODE_USE_FOUNDRY: "true" }, on: true, want: "- -" },
  { name: "a provider switch that is off", base: { CLAUDE_CODE_USE_BEDROCK: "0" }, on: true, want: "1 -" },
  { name: "a provider switched off by the settings file", base: { CLAUDE_CODE_USE_BEDROCK: "1" }, settingsEnv: { CLAUDE_CODE_USE_BEDROCK: "0" }, on: true, want: "1 -" },
  { name: "an API key, turned off", base: { ANTHROPIC_API_KEY: "k" }, on: false, want: "- 1" },
];

test("what a Claude environment holds for artifacts, by choice, environment and settings file", async function () {
  var turnInitiator = require("../lib/turn-initiator");
  for (var row of ENV_ROWS) {
    await withClaudeHome(row.settingsEnv, async function () {
      var env = turnInitiator.claudeProcessEnv(Object.assign({}, row.base), row.overlay, null, null, { artifacts: row.on });
      assert.equal(artifactVars(env), row.want, row.name);
    });
  }
  var none = turnInitiator.claudeProcessEnv({}, null);
  assert.equal(artifactVars(none), "- -", "no choices given: nothing is turned on");
});

test("the in-process start hands Claude the session's choices; the model-list warmup none", async function () {
  await withClaudeHome(null, async function () {
    var adapter = require("../lib/yoke/adapters/claude").createClaudeAdapter({ cwd: os.tmpdir() });
    function lastEnv() {
      var all = globalThis.__fakeAgentSdkQueries;
      return all[all.length - 1].env;
    }
    var handle = await adapter.createQuery({ cwd: os.tmpdir(), features: { artifacts: true } });
    assert.equal(artifactVars(lastEnv()), "1 -");
    handle.close();
    await adapter.init({ cwd: os.tmpdir() });
    assert.equal(artifactVars(lastEnv()), "- -");
  });
});

test("the worker of an account decides by its own environment and settings file", async function () {
  var worker = await startWorkerProcess({ prefix: "clagentic-worker-features-" });
  async function start(options) {
    worker.send({ type: "query_start", prompt: null, options: Object.assign({ cwd: os.tmpdir() }, options), singleTurn: false });
    return (await worker.probe("env")).event;
  }
  try {
    var first = await start({ features: { artifacts: true } });
    assert.equal(artifactVars(first.env), "1 -");
    assert.ok(first.optionKeys.indexOf("features") === -1, "the choices go no further than the environment");
    fs.mkdirSync(path.join(worker.dir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(worker.dir, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "the account's own" } }));
    assert.equal(artifactVars((await start({ features: { artifacts: true } })).env), "- -");
  } finally {
    await worker.stop();
  }
});

test("a session starts with the choices in force; a loop's own session with none", async function () {
  var server = await world.createServer();
  try {
    var rows = [
      { name: "a person's session", loop: null, want: { artifacts: true } },
      { name: "a loop's coder", loop: { active: true, role: "coder" }, want: undefined },
      { name: "a loop's judge", loop: { active: true, role: "judge" }, want: undefined },
      { name: "a loop's crafting session", loop: { active: true, role: "crafting" }, want: { artifacts: true } },
    ];
    for (var row of rows) {
      server.session.loop = row.loop;
      await server.startQuery();
      assert.deepEqual(server.queryOptions[server.queryOptions.length - 1].features, row.want, row.name);
      await server.endQuery();
    }
  } finally {
    server.shutdown();
    world.removeHome(server.home);
  }
});

test("Allow for session on a built-in artifact tool holds for its one action", async function () {
  var server = await world.createServer();
  try {
    await server.startQuery();
    var grantKeys = require("../lib/grant-keys");
    var rows = [
      { tool: "Artifact", granted: { action: "list" }, covers: { action: "list", limit: 3 }, asks: [{ action: "publish" }, {}, { action: "delete" }] },
      { tool: "Artifact", granted: {}, covers: { action: "publish" }, asks: [{ action: "read" }] },
      { tool: "ArtifactData", granted: { action: "get" }, covers: { action: "get" }, asks: [{ action: "set" }, {}] },
      { tool: "ArtifactComments", granted: { action: "read" }, covers: { action: "read" }, asks: [{ action: "reply" }] },
      { tool: "mcp__claude-artifacts__publish_version", granted: { url: "a" }, covers: { url: "b" }, asks: [] },
    ];
    var prompts = require("../lib/prompt-registry").promptsFor(server.sm);
    for (var row of rows) {
      server.session.allowedTools = Object.create(null);
      prompts.grant(server.session, row.tool, row.granted);
      assert.equal(server.ask(row.tool, row.covers).id, null, row.tool + " " + JSON.stringify(row.covers) + " is covered");
      row.asks.forEach(function (input) {
        assert.notEqual(server.ask(row.tool, input).id, null, row.tool + " " + JSON.stringify(input) + " asks");
      });
    }
    assert.match(grantKeys.describeGrantKey("Artifact:list").text, /action list, not its other actions/);

    // A data or comment call that names no action can read or write.
    ["ArtifactData", "ArtifactComments"].forEach(function (tool) {
      server.session.allowedTools = Object.create(null);
      require("../lib/prompt-registry").promptsFor(server.sm).grant(server.session, tool, {});
      var unnamed = server.ask(tool, {});
      assert.notEqual(unnamed.id, null, tool + " asks despite an earlier grant");
      var card = prompts.pendingMessages(server.session).filter(function (m) { return m.requestId === unnamed.id; })[0];
      assert.equal(card.noSessionGrant, true, tool + " offers no Allow for session");
    });

    // The agent's sentence rides with the ask, whichever way Claude runs.
    var relay = require("../lib/yoke/adapters/permission-relay");
    var wire = JSON.parse(JSON.stringify(relay.toRequestMessage("r", "Artifact", {}, { toolUseID: "t", description: "Publish report.html" })));
    var asked = server.ask("Artifact", { action: "unpin" }, relay.toCanUseToolOptions(wire, server.issueSignal().signal));
    var shown = prompts.pendingMessages(server.session).filter(function (m) { return m.requestId === asked.id; })[0];
    assert.equal(shown.description, "Publish report.html");
    assert.match(shown.grantCover, /action unpin/);
  } finally {
    server.shutdown();
    world.removeHome(server.home);
  }
});

test("one more entry in the list is a whole feature", async function () {
  var claudeFeatures = require("../lib/yoke/adapters/claude-features");
  var agentFeatures = require("../lib/agent-features");
  var registry = require("../lib/yoke").registry;
  var turnInitiator = require("../lib/turn-initiator");
  var extra = {
    id: "second", label: "Second", description: "One more.", defaultOn: false,
    variables: function (env, on) { return { SECOND_FEATURE: on ? "on" : "off" }; },
  };
  claudeFeatures.FEATURES.push(extra);
  try {
    var claude = registry.describeForClient({}).filter(function (v) { return v.id === "claude"; })[0];
    assert.deepEqual(claude.optionalFeatures[1], { id: "second", label: "Second", description: "One more.", defaultOn: false });
    var server = {};
    assert.equal(agentFeatures.writeChoice(server, "claude", "second", true), true);
    var choices = agentFeatures.resolveChoices("claude", { server: server.agentFeatures, project: null });
    assert.deepEqual(choices, { artifacts: true, second: true });
    await withClaudeHome(null, async function () {
      assert.equal(turnInitiator.claudeProcessEnv({}, null, null, null, choices).SECOND_FEATURE, "on");
    });
  } finally {
    claudeFeatures.FEATURES.pop();
  }
});

// ---------------------------------------------------------------------------
// The stored choices, through the real daemon
// ---------------------------------------------------------------------------

async function until(what, fn) {
  var end = Date.now() + 15000;
  while (Date.now() < end) {
    var got = fn();
    if (got) return got;
    await new Promise(function (r) { setTimeout(r, 50); });
  }
  throw new Error("timed out waiting for " + what);
}

test("the daemon stores only choices somebody made, refuses the unknown, and keeps them over a restart", async function (t) {
  var daemon = await bootDaemon({ config: { agentFeatures: { "an-agent-of-later": { thing: true } } } });
  t.after(function () { return daemon.cleanup(); });
  var socket = await daemon.openAdminSocket();
  function read() { return JSON.parse(fs.readFileSync(path.join(daemon.consoleDir, "daemon.json"), "utf8")); }
  function send(level, feature, value, agent) {
    socket.ws.send(JSON.stringify({ type: "set_" + level + "_default_agent_feature", agent: agent || "claude", feature: feature, value: value }));
  }
  function lastSaved() {
    return socket.messages.filter(function (m) { return m.type === "saved_defaults"; }).pop();
  }
  await until("the saved defaults", lastSaved);

  send("server", "artifacts", false);
  send("project", "artifacts", true);
  await until("both choices", function () {
    var m = lastSaved();
    return m.server.agentFeatures && m.project.agentFeatures;
  });
  var kept = { "an-agent-of-later": { thing: true }, claude: { artifacts: false } };
  // The daemon writes its file after it has answered.
  await until("daemon.json to hold both", function () { return read().agentFeatures.claude && read().projects[0].agentFeatures; });
  assert.deepEqual(read().agentFeatures, kept);
  assert.deepEqual(read().projects[0].agentFeatures, { claude: { artifacts: true } });

  var refused = [
    ["server", "artifacts", "off"], ["server", "nothing", true], ["project", "artifacts", true, "codex"], ["project", "artifacts", true, "__proto__"],
  ];
  refused.forEach(function (row) { send.apply(null, row); });
  await until("a sentence for each refusal", function () {
    return socket.messages.filter(function (m) { return m.type === "error"; }).length === refused.length;
  });

  send("project", "artifacts", null);
  await until("the project's choice to go", function () { return !lastSaved().project.agentFeatures; });
  await until("daemon.json to drop it", function () { return read().projects[0].agentFeatures === undefined; });
  socket.ws.close();

  signalPid(daemon.proc.pid, "SIGTERM");
  await waitForExit(daemon.proc, 15000);
  await daemon.respawn();
  assert.deepEqual(read().agentFeatures, kept);
});

test("a worktree has its project's choice, and a change there is the project's", async function (t) {
  var repo = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-features-repo-"));
  [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]]
    .forEach(function (args) { execFileSync("git", args, { cwd: repo }); });
  var daemon = await bootDaemon({ config: { projects: [{ path: repo, slug: "entry-project", addedAt: 1, visibility: "public" }] } });
  var sockets = [];
  t.after(function () {
    sockets.forEach(function (s) { s.ws.close(); });
    return daemon.cleanup().finally(function () { fs.rmSync(repo, { recursive: true, force: true }); });
  });
  var cookie = await daemon.adminCookie();
  function open(slug) {
    var socket = { ws: new WebSocket("ws://127.0.0.1:" + daemon.port + "/p/" + slug + "/ws", { headers: { Cookie: cookie } }), messages: [] };
    socket.ws.on("message", function (raw) { socket.messages.push(JSON.parse(raw.toString())); });
    socket.send = function (msg) { socket.ws.send(JSON.stringify(msg)); };
    sockets.push(socket);
    return new Promise(function (resolve, reject) {
      socket.ws.once("open", function () { resolve(socket); });
      socket.ws.once("error", reject);
    });
  }
  function choice(socket) {
    var saved = socket.messages.filter(function (m) { return m.type === "saved_defaults"; }).pop();
    return saved && saved.project.agentFeatures && saved.project.agentFeatures.claude.artifacts;
  }
  function change(socket, value) {
    socket.send({ type: "set_project_default_agent_feature", agent: "claude", feature: "artifacts", value: value });
  }
  var project = await open("entry-project");
  change(project, false);
  project.send({ type: "create_worktree", branch: "side", dirName: "side" });
  var made = await until("the worktree", function () {
    return project.messages.filter(function (m) { return m.type === "create_worktree_result"; })[0];
  });
  assert.equal(made.ok, true, made.error);
  var worktree = await open(made.slug);
  await until("the worktree's page to show the project's off", function () { return choice(worktree) === false; });

  change(worktree, true);
  await until("both pages to show on", function () { return choice(worktree) === true && choice(project) === true; });
  await until("the project to hold it", function () {
    var stored = JSON.parse(fs.readFileSync(path.join(daemon.consoleDir, "daemon.json"), "utf8"));
    return stored.projects.length === 1 && stored.projects[0].agentFeatures.claude.artifacts === true;
  });
  change(project, false);
  await until("the worktree's open page to follow", function () { return choice(worktree) === false; });
});

test("who may switch a feature is who may change the default mode", async function () {
  var server = await world.createServer();
  try {
    var { createProjectAccess } = require("../lib/project-access");
    var stored = [];
    var handlers = require("../lib/project-sessions").attachSessions(Object.assign({}, server.handlerContext, {
      projectAccess: createProjectAccess({
        users: { canAccessProject: function () { return true; }, canAccessSession: function () { return true; } },
        isMultiUser: function () { return true; },
      }),
      getProjectOwnerId: function () { return "owner-1"; },
      opts: {
        onSetProjectAgentFeature: function () { stored.push("project"); },
        onSetServerAgentFeature: function () { stored.push("server"); },
      },
    }));
    var rows = [
      { who: { id: "u9", role: "user" }, ok: { project: false, server: false } },
      { who: null, ok: { project: false, server: false } },
      { who: { id: "owner-1", role: "user" }, ok: { project: true, server: false } },
      { who: { id: "a1", role: "admin" }, ok: { project: true, server: true } },
    ];
    rows.forEach(function (row) {
      ["project", "server"].forEach(function (level) {
        var c = world.client();
        c.ws._clagenticUser = row.who;
        c.ws._clagenticAuthenticated = true;
        server.connect(c.ws);
        c.inbox.length = 0;
        stored.length = 0;
        handlers.handleSessionsMessage(c.ws, { type: "set_" + level + "_default_agent_feature", agent: "claude", feature: "artifacts", value: false });
        var what = level + " " + JSON.stringify(row.who);
        assert.deepEqual(stored, row.ok[level] ? [level] : [], what);
        assert.equal(c.inbox.filter(function (m) { return m.type === "error"; }).length, row.ok[level] ? 0 : 1, what);
      });
    });

    // A change that cannot be stored, and a worktree whose project has changed
    // hands since the worktree was made.
    var failing = require("../lib/project-sessions").attachSessions(Object.assign({}, server.handlerContext, {
      getProjectOwnerId: function () { return "owner-1"; },
      getAccessOwnerId: function () { return "owner-2"; },
      opts: { onSetProjectAgentFeature: function () { return { ok: false, error: "Project not found" }; } },
    }));
    [
      { who: { id: "a1", role: "admin" }, says: /was not saved: Project not found/, told: 1 },
      { who: { id: "owner-1", role: "user" }, says: /access is not permitted/, told: 0 },
    ].forEach(function (row) {
      var c = world.client();
      c.ws._clagenticUser = row.who;
      c.ws._clagenticAuthenticated = true;
      server.connect(c.ws);
      c.inbox.length = 0;
      failing.handleSessionsMessage(c.ws, { type: "set_project_default_agent_feature", agent: "claude", feature: "artifacts", value: false });
      assert.match(c.inbox.filter(function (m) { return m.type === "error"; })[0].text, row.says);
      assert.equal(c.inbox.filter(function (m) { return m.type === "saved_defaults"; }).length, row.told, "the page is told what holds");
    });
  } finally {
    server.shutdown();
    world.removeHome(server.home);
  }
});
