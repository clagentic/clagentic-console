"use strict";
// Who uses the host's tool servers: a real server (lib/server.js), real
// sockets, and stand-ins for the MCP servers in mcp.json.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var standIn = require("./helpers/mcp-stand-in");
var codex = require("./helpers/codex-app-server-stand-in");

var BROWSER_TOOL = { name: "browser_only", description: "d", inputSchema: { type: "object", properties: {} } };
var H = null;
var enabled = Object.create(null); // slug -> the project's switched-on servers
var writes = [];
var startupLog = [];

// A Codex session in the project's folder, from before this start.
function seedCodexSession(slug) {
  var sessions = path.join(require("../lib/config").CONFIG_DIR, "sessions");
  var dir = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "projects", slug);
  var folder = path.join(sessions, require("../lib/utils").resolveEncodedDir(sessions, dir));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "s1.jsonl"), JSON.stringify({ type: "meta", cliSessionId: "s1", vendor: "codex", createdAt: 1 }) + "\n");
}

test.before(async function () {
  enabled.beta = ["stand"];
  var log = console.log;
  console.log = function () { startupLog.push(Array.prototype.join.call(arguments, " ")); };
  H = await harness.start({
    users: [
      { key: "admin", username: "owner-admin", role: "admin" },
      { key: "member", username: "member" },
      { key: "setter", username: "setter", permissions: { projectSettings: true } },
    ],
    projects: [
      { slug: "alpha", visibility: "public", ownerKey: "admin" },
      { slug: "beta", visibility: "public", ownerKey: "admin" },
      { slug: "alpha--wt", parent: "alpha", ownerKey: "admin" },
      { slug: "delta", visibility: "public", ownerKey: "admin" },
      { slug: "epsilon", visibility: "public", ownerKey: "admin" },
    ],
    serverOpts: {
      onGetProjectMcpServers: function (slug) { return (enabled[slug] || []).slice(); },
      onSetProjectMcpServers: function (slug, list) { writes.push(slug); enabled[slug] = list.slice(); },
    },
    beforeServer: function () {
      standIn.writeConfig(["stand", "other"]);
      standIn.standInCodex();
      standIn.standInClaude();
      codex.install();
      seedCodexSession("beta");
    },
  }).finally(function () { console.log = log; });
});

test.after(async function () {
  if (H) await H.stop();
});

async function open(userKey) {
  var c = await H.connect("alpha", userKey);
  assert.equal(c.ok, true);
  return c;
}

// The first message after `from` that `pred` accepts.
function next(c, from, pred) {
  return c.waitFor(function (m) { return c.inbox.indexOf(m) >= from && pred(m); });
}

test("switching a tool server is a project setting", async function () {
  var rows = [
    { name: "a member without the permission switches on", user: "member", start: [], on: true, want: [], refused: true },
    { name: "a member without the permission switches off", user: "member", start: ["stand"], on: false, want: ["stand"], refused: true },
    { name: "a member with the permission switches on", user: "setter", start: [], on: true, want: ["stand"] },
    { name: "a member with the permission switches off", user: "setter", start: ["stand"], on: false, want: [] },
    { name: "an administrator switches on", user: "admin", start: [], on: true, want: ["stand"] },
  ];
  for (var row of rows) {
    var c = await open(row.user);
    enabled.alpha = row.start.slice();
    writes.length = 0;
    var from = c.inbox.length;
    c.send({ type: "mcp_toggle_server", name: "stand", enabled: row.on });
    await next(c, from, function (m) { return m.type === "mcp_servers_state"; });
    await harness.settle();
    assert.deepEqual(enabled.alpha, row.want, row.name);
    var said = c.inbox.slice(from).filter(function (m) { return m.type === "error"; });
    assert.equal(writes.length, row.refused ? 0 : 1, row.name);
    assert.deepEqual(said.map(function (m) { return m.text; }), row.refused ? ["Project settings access is not permitted"] : [], row.name);
    c.ws.close();
  }
});

test("a host server keeps its name against a browser's server", async function (t) {
  // The proxy set a session is given, over the host's own process manager.
  var localMcp = require("../lib/mcp-local").createLocalMcp();
  t.after(function () { localMcp.shutdown(); });
  await new Promise(function (resolve) {
    localMcp.initialize(function () {
      if (localMcp.getAvailableServers().every(function (s) { return s.ready; })) resolve();
    });
  });
  var mcp = require("../lib/project-mcp").attachMcp({
    send: function () {},
    sendTo: function () {},
    slug: "alpha",
    browser: { forSession: function () { return { servers: { stand: { name: "stand", enabled: true, tools: [BROWSER_TOOL] } } }; } },
    getEnabledMcpServers: function () { return ["stand"]; },
    setEnabledMcpServers: function () {},
    localMcp: localMcp,
  });
  var server = mcp.getMcpServers({ localId: 1 }).stand;
  var find = require("../lib/mcp-tool-schema").findRegisteredTool;
  assert.ok(find(server, "ping"), "the host's tools");
  assert.ok(!find(server, "browser_only"), "not the browser's");

  // And what the page is shown.
  enabled.alpha = ["stand"];
  var c = await open("admin");
  var from = c.inbox.length;
  c.send({ type: "mcp_servers_available", hostConnected: true, servers: [{ name: "stand", tools: [BROWSER_TOOL] }] });
  c.send({ type: "mcp_toggle_server", name: "stand", enabled: true });
  var state = await next(c, from, function (m) {
    return m.type === "mcp_servers_state" && m.servers.some(function (s) { return s.browserServerLeftOut; });
  });
  var named = state.servers.filter(function (s) { return s.name === "stand"; });
  assert.deepEqual(named.map(function (s) { return s.source; }), ["local"]);
  c.ws.close();
});

test("a server switched off takes no further call from a session that has its tools", async function (t) {
  var localMcp = require("../lib/mcp-local").createLocalMcp();
  t.after(function () { localMcp.shutdown(); });
  await new Promise(function (resolve) {
    localMcp.initialize(function () {
      if (localMcp.getAvailableServers().every(function (s) { return s.ready; })) resolve();
    });
  });
  // What reaches the host's servers and the browser.
  var reached = [];
  var callHost = localMcp.callTool;
  localMcp.callTool = function (server, tool, args) {
    reached.push(server);
    return callHost(server, tool, args);
  };
  var extension = {};
  var on = [];
  var mcp = require("../lib/project-mcp").attachMcp({
    send: function () {},
    sendTo: function (ws, msg) {
      reached.push(msg.server);
      mcp.handleMcpMessage(ws, { type: "mcp_tool_result", callId: msg.callId, result: {} });
    },
    slug: "alpha",
    browser: { forSession: function () { return { ws: extension, servers: { browser: { name: "browser", enabled: true, tools: [BROWSER_TOOL] } } }; } },
    getEnabledMcpServers: function () { return on; },
    setEnabledMcpServers: function () {},
    localMcp: localMcp,
  });
  var call = require("../lib/sdk-bridge").callMcpToolHandler;
  var tools = { stand: "ping", browser: "browser_only" };
  // The session's set is made while both are on.
  on = ["stand", "browser"];
  var set = mcp.getMcpServers({ localId: 1 });

  var off = /switched off for this project/;
  var rows = [
    { name: "host's, both on", on: ["stand", "browser"], server: "stand" },
    { name: "host's, switched off", on: ["browser"], server: "stand", refused: off },
    { name: "browser's, the host's off", on: ["browser"], server: "browser" },
    { name: "host's, switched on again", on: ["stand", "browser"], server: "stand" },
    { name: "browser's, switched off", on: ["stand"], server: "browser", refused: off },
    { name: "host's, the browser's off", on: ["stand"], server: "stand" },
    { name: "browser's, switched on again", on: ["stand", "browser"], server: "browser" },
    { name: "a server never offered", on: ["stand", "browser", "other"], server: "other", tool: "ping", refused: /MCP server not found/ },
    { name: "an unknown tool", on: ["stand", "browser"], server: "stand", tool: "nope", refused: /MCP tool not found/ },
  ];
  var wrong = [];
  for (var row of rows) {
    on = row.on;
    reached.length = 0;
    var reason = await call(set, row.server, row.tool || tools[row.server], {}).then(
      function () { return null; }, function (e) { return e.message; });
    var answered = row.refused ? reason !== null && row.refused.test(reason) : reason === null;
    var expected = row.refused ? "" : row.server;
    if (!answered || reached.join() !== expected) wrong.push(row.name + ": " + (reason || "answered") + ", reached [" + reached.join() + "]");
  }
  assert.deepEqual(wrong, []);
});

test("Codex is handed, and can call, only the servers switched on for the project", async function () {
  enabled.alpha = ["stand"];
  var c = await open("admin");
  var from = c.inbox.length;
  c.send({ type: "get_vendor_models", vendor: "codex" });
  await next(c, from, function (m) { return m.type === "model_info" && m.vendor === "codex"; });
  assert.deepEqual(codex.hostServers(), ["stand"]);
  c.ws.close();

  // Calls go over the console's bridge, which serves none of the host's.
  var cred = require("../lib/mcp-bridge-credential");
  var ctx = null;
  H.relay.forEachProject(function (p, slug) { if (slug === "alpha") ctx = p; });
  var header = {};
  header[cred.HEADER_NAME] = cred.credentialFor("alpha", ctx.sm.createSession({ ownerId: H.people.admin.id, activate: false }));
  var listed = await H.request("POST", "/p/alpha/api/mcp-bridge", null, { action: "list_tools" }, header);
  assert.ok(!/"server":"(stand|other)"/.test(listed.body), listed.body);
  var called = await H.request("POST", "/p/alpha/api/mcp-bridge", null, { action: "call_tool", server: "other", tool: "ping", args: {} }, header);
  assert.match(called.body, /Tool not found: other\/ping/);
});

test("a switch reaches the next Codex process of the project", async function (t) {
  var on = ["stand"];
  var adapter = require("../lib/yoke/adapters/codex").createCodexAdapter({
    cwd: H.dirs.alpha, slug: "alpha", getEnabledMcpServers: function () { return on; },
  });
  t.after(function () { return adapter.shutdown(); });
  var rows = [
    { name: "as switched on", on: ["stand"] },
    { name: "one more", on: ["stand", "other"] },
    { name: "none", on: [] },
  ];
  for (var row of rows) {
    on = row.on;
    await adapter.supportedModels({ runtimeEnv: null });
    assert.deepEqual(codex.hostServers(), row.on.slice().sort(), row.name);
  }
});

test("a project that used Codex is told which servers it had without a switch", async function () {
  var said = startupLog.filter(function (line) { return /Not switched on/.test(line); });
  assert.equal(said.length, 1);
  assert.match(said[0], /beta: .*Not switched on: other /);

  var c = await H.connect("beta", "admin");
  var state = await c.waitFor(function (m) { return m.type === "mcp_servers_state"; });
  assert.deepEqual(state.codexUnswitched, ["other"]);
  assert.ok(state.servers.some(function (s) { return s.name === "other" && !s.projectEnabled; }), "and can be switched on");
  assert.deepEqual(enabled.beta, ["stand"], "nothing is switched by itself");
  assert.ok(writes.indexOf("beta") === -1);
  c.ws.close();
});

// ---------- A worktree ----------

var MCP_JSON = function () { return path.join(process.env.CLAGENTIC_CONSOLE_HOME, "console", "mcp.json"); };
// A client that is not on the console host itself (lib/client-address.js).
var REMOTE = { headers: { "X-Forwarded-For": "203.0.113.9" } };

function editConfig(change) {
  var before = fs.readFileSync(MCP_JSON(), "utf8");
  var config = JSON.parse(before);
  change(config.mcpServers, config);
  fs.writeFileSync(MCP_JSON(), JSON.stringify(config));
  return function () { fs.writeFileSync(MCP_JSON(), before); };
}


function project(slug) {
  var ctx = null;
  H.relay.forEachProject(function (p, s) { if (s === slug) ctx = p; });
  return ctx;
}

async function bridge(slug, session, body) {
  var cred = require("../lib/mcp-bridge-credential");
  var header = {};
  header[cred.HEADER_NAME] = cred.credentialFor(slug, session);
  return (await H.request("POST", "/p/" + slug + "/api/mcp-bridge", null, body, header)).body;
}

function codexSession(slug) {
  return project(slug).sm.createSession({ ownerId: H.people.admin.id, vendor: "codex", activate: false });
}

// The panel's state after `send`, as `pred` wants it.
function stateAfter(c, msg, pred) {
  var from = c.inbox.length;
  c.send(msg);
  return next(c, from, function (m) { return m.type === "mcp_servers_state" && (!pred || pred(m)); });
}

function row(state, name) { return state.servers.filter(function (s) { return s.name === name; })[0]; }

async function codexStart(c) {
  var from = c.inbox.length;
  c.send({ type: "get_vendor_models", vendor: "codex" });
  await next(c, from, function (m) { return m.type === "model_info" && m.vendor === "codex"; });
  return codex.hostServers();
}

// What a Codex started by a message in the project is given.
async function codexRun(slug) {
  await project(slug).sdk.startQuery(codexSession(slug), "hi", null, null);
  await harness.settle();
  return codex.hostServers();
}

test("a worktree project has its parent's switches: Codex, the panel and who may switch", async function () {
  enabled.alpha = ["stand"];
  var c = await H.connect("alpha--wt", "admin");
  var state = await c.waitFor(function (m) { return m.type === "mcp_servers_state"; });
  assert.deepEqual(await codexStart(c), ["stand"], "Codex is given the parent's");
  state = await stateAfter(c, { type: "mcp_servers_available", servers: [] });
  assert.equal(row(state, "stand").projectEnabled, true, "the panel shows it switched on");

  var rows = [
    { user: "setter", want: ["stand", "other"], written: ["alpha"] },
    { user: "member", want: ["stand"], written: [] },
  ];
  for (var r of rows) {
    var w = await H.connect("alpha--wt", r.user);
    enabled.alpha = ["stand"];
    writes.length = 0;
    await stateAfter(w, { type: "mcp_toggle_server", name: "other", enabled: true });
    await harness.settle();
    assert.deepEqual(enabled.alpha, r.want, r.user);
    assert.deepEqual(writes, r.written, r.user);
    assert.equal(enabled["alpha--wt"], undefined, r.user);
    if (r.user === "setter") {
      assert.deepEqual(await codexRun("alpha--wt"), ["other", "stand"], "the worktree's Codex follows");
      assert.deepEqual(await codexRun("alpha"), ["other", "stand"], "and the parent's");
    }
    w.ws.close();
  }
  c.ws.close();
});


test("Codex's bridge lists a tool's own schema", async function () {
  enabled.alpha = ["listed"];
  var schema = {
    type: "object",
    $defs: { Tag: { type: "string", pattern: "^#" } },
    properties: { code: { type: "string", pattern: "^[a-z]+$" }, tag: { $ref: "#/$defs/Tag" } },
    required: ["code"],
  };
  var c = await open("admin");
  await stateAfter(c, { type: "mcp_servers_available", servers: [{ name: "listed", tools: [{ name: "t", description: "d", inputSchema: schema }] }] });
  var cred = require("../lib/mcp-bridge-credential");
  var header = {};
  header[cred.HEADER_NAME] = cred.credentialFor("alpha", codexSession("alpha"));
  var answer = await H.request("POST", "/p/alpha/api/mcp-bridge", null, { action: "list_tools" }, header);
  var found = /\{"server":"listed".*/.exec(answer.body);
  assert.ok(found, answer.body);
  var tools = JSON.parse(answer.body);
  var tool = (tools.result || tools.tools || tools).filter(function (x) { return x.server === "listed"; })[0];
  assert.deepEqual([tool.inputSchema.properties, tool.inputSchema.required, tool.inputSchema.$defs], [schema.properties, schema.required, schema.$defs]);
  c.ws.close();
});

test("a console whose host servers were never started lists those with a command, and Codex gets the one switched on", async function (t) {
  var restore = editConfig(function (servers) { servers.addr = { url: "http://127.0.0.1:9/mcp" }; });
  t.after(restore);
  enabled.delta = [];
  var c = await H.connect("delta", "admin", REMOTE);
  var state = await stateAfter(c, { type: "mcp_servers_available", servers: [] });
  assert.deepEqual(state.servers.map(function (s) { return s.name; }).sort(), ["other", "stand"]);
  state = await stateAfter(c, { type: "mcp_toggle_server", name: "stand", enabled: true });
  assert.equal(row(state, "stand").projectEnabled, true);
  assert.deepEqual(await codexStart(c), ["stand"]);

  // A browser's server of the name serves Claude while the host's is not started.
  state = await stateAfter(c, { type: "mcp_servers_available", servers: [{ name: "stand", tools: [BROWSER_TOOL] }] },
    function (m) { return row(m, "stand").browserServerLeftOut; });
  assert.equal(state.servers.filter(function (s) { return s.name === "stand"; }).length, 1, "one row");
  assert.equal(row(state, "stand").hostDown, "not started");
  c.ws.close();
});

test("a server added to mcp.json after the host's were started is listed too", async function (t) {
  var c = await open("admin");
  await c.waitFor(function (m) { return m.type === "mcp_servers_state"; });
  t.after(editConfig(function (servers) { servers.late = { command: process.execPath }; }));
  var state = await stateAfter(c, { type: "mcp_servers_available", servers: [] });
  assert.ok(row(state, "late"));
  c.ws.close();
});

test("five pages and one report of a browser read mcp.json at most twice", async function () {
  var pages = [];
  for (var i = 0; i < 5; i++) pages.push(await open("admin"));
  await harness.settle();
  var read = fs.readFileSync;
  var reads = 0;
  fs.readFileSync = function (file) {
    if (file === MCP_JSON()) reads++;
    return read.apply(this, arguments);
  };
  try {
    await stateAfter(pages[0], { type: "mcp_servers_available", servers: [{ name: "browser", tools: [BROWSER_TOOL] }] });
    await harness.settle();
  } finally {
    fs.readFileSync = read;
  }
  pages.forEach(function (p) { p.ws.close(); });
  assert.ok(reads <= 2, "read " + reads + " times");
});

test("Codex's bridge leaves out only the names Codex itself is given", async function (t) {
  enabled.alpha = ["stand"];
  var c = await open("admin");
  await stateAfter(c, { type: "mcp_servers_available", servers: [{ name: "stand", tools: [BROWSER_TOOL] }] });
  var session = codexSession("alpha");
  assert.ok(!/browser_only/.test(await bridge("alpha", session, { action: "list_tools" })), "the host's has a command");
  t.after(editConfig(function (servers) { servers.stand = { url: "http://127.0.0.1:9/mcp" }; }));
  assert.match(await bridge("alpha", session, { action: "list_tools" }), /browser_only/, "one with only an address");
  var from = c.inbox.length;
  var called = bridge("alpha", session, { action: "call_tool", server: "stand", tool: "browser_only", args: {} });
  var call = await next(c, from, function (m) { return m.type === "mcp_tool_call"; });
  c.send({ type: "mcp_tool_result", callId: call.callId, result: { content: [{ type: "text", text: "from the browser" }] } });
  assert.match(await called, /from the browser/);
  c.ws.close();
});

// ---------- One agent's tools, through the bridge's own query start ----------

var find = function (server, tool) { return !!(server && require("../lib/mcp-tool-schema").findRegisteredTool(server, tool)); };

async function hostOf(t, startIt) {
  var localMcp = require("../lib/mcp-local").createLocalMcp();
  t.after(function () { localMcp.shutdown(); });
  if (startIt) {
    localMcp.initialize();
    var deadline = Date.now() + 3000;
    while (Date.now() < deadline && !localMcp.getAvailableServers().every(function (s) { return s.ready; })) await harness.settle(20);
  }
  return localMcp;
}

// attachMcp with a browser that offers `offered`, and the console's SDK bridge
// over an agent that only records what a query is given.
function consoleWith(localMcp, offered, extra) {
  var w = { said: [], on: ["stand"], reached: [], started: [] };
  var extension = {};
  var mcp = require("../lib/project-mcp").attachMcp(Object.assign({
    send: function () {},
    sendTo: function (ws, msg) {
      w.reached.push(msg.server);
      mcp.handleMcpMessage(ws, { type: "mcp_tool_result", callId: msg.callId, result: {} });
    },
    slug: "alpha",
    browser: { forSession: function () { return { ws: extension, servers: offered }; } },
    getEnabledMcpServers: function () { return w.on; },
    setEnabledMcpServers: function () {},
    localMcp: localMcp,
    say: function (session, text) { w.said.push(text); },
  }, extra || {}));
  var adapter = {
    vendor: "claude",
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    createQuery: function (queryOpts) {
      w.started.push(queryOpts);
      return Promise.resolve({
        pushMessage: function () {}, close: function () {}, abort: function () {},
        [Symbol.asyncIterator]: function () { return { next: function () { return new Promise(function () {}); } }; },
      });
    },
  };
  var sm = {
    sessions: new Map(), modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "claude", currentBetas: [],
    saveSessionFile: function () {}, broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {}, sendAndRecord: function () {}, sendToSession: function () {},
  };
  var sdk = require("../lib/sdk-bridge").createSDKBridge({
    cwd: H.dirs.alpha, slug: "alpha", sessionManager: sm, send: function () {}, adapter: adapter, adapters: { claude: adapter },
    onProcessingChanged: function () {},
    mcpServers: extra && extra.inApp,
    getRemoteMcpServers: function (session, opts) { return mcp.getMcpServers(session, opts); },
  });
  w.mcp = mcp;
  w.session = {
    localId: 9000, vendor: "claude", history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
    pendingAskUser: {}, pendingElicitations: {}, activeTaskToolIds: {}, messageUUIDs: [], _isCountedLive: false,
  };
  sm.sessions.set(w.session.localId, w.session);
  // The agent starts (again): what its query is given.
  w.start = async function () {
    w.session.queryInstance = null;
    await sdk.startQuery(w.session, "hi", null, null);
    var query = w.started[w.started.length - 1];
    assert.ok(query, "a query was started");
    return query;
  };
  // What a call of a tool is answered without the person: allowed, or "asked".
  w.approve = async function (server, tool, opts) {
    var query = w.started[w.started.length - 1];
    var name = "mcp__" + server + "__" + tool;
    var answered = query.canUseTool(name, {}, Object.assign({ toolUseID: "u" + Math.random(), mcpServer: { name: server, source: "sdk" } }, opts || {}));
    var out = await Promise.race([answered, harness.settle(30).then(function () { return null; })]);
    return out ? out.behavior : "asked";
  };
  // The person's answer to the latest open prompt.
  w.answer = function (decision) {
    var ids = Object.keys(w.session.pendingPermissions);
    require("../lib/prompt-registry").promptsFor(sm).respond(ids[ids.length - 1], { decision: decision }, {});
  };
  w.grants = function () {
    return require("../lib/prompt-registry").promptsFor(sm).listGrants(w.session);
  };
  return w;
}

function browserServer(name) { return { name: name, enabled: true, tools: [BROWSER_TOOL] }; }

test("who serves a name is settled when the agent starts", async function (t) {
  var rows = [
    { name: "(a) the host's runs", start: true, host: true },
    { name: "(b) the host's is not started", start: false },
    { name: "(c) the host's program cannot be started", start: true, edit: function (s) { s.stand = { command: "/nonexistent-program" }; } },
    { name: "(d) the host's has only an address", start: true, edit: function (s) { s.stand = { url: "http://127.0.0.1:9/mcp" }; } },
  ];
  var wrong = [];
  for (var r of rows) {
    var restore = editConfig(r.edit || function () {});
    var localMcp = await hostOf(t, r.start);
    await harness.settle(50);
    var w = consoleWith(localMcp, { stand: browserServer("stand") });
    var server = (await w.start()).toolServers;
    server = server && server.stand;
    if (find(server, "ping") !== !!r.host || find(server, "browser_only") === !!r.host) wrong.push(r.name);
    else if (!r.host) {
      var call = require("../lib/sdk-bridge").callMcpToolHandler;
      await call({ stand: server }, "stand", "browser_only", {});
      if (w.reached.join() !== "stand") wrong.push(r.name + ": the call did not reach the browser");
    }
    // AC9: the server the session was given ends; its calls are refused.
    if (r.host) {
      localMcp.shutdown();
      await assert.rejects(require("../lib/sdk-bridge").callMcpToolHandler({ stand: server }, "stand", "ping", {}), /not running/);
      assert.deepEqual(w.reached, [], "never sent to the browser");
    }
    restore();
  }
  assert.deepEqual(wrong, []);
});

test("a yes for one server does not count for the other of the same name", async function (t) {
  var on = await hostOf(t, true);
  var off = await hostOf(t, false);
  var host = on;
  var both = { isReady: function () { return host.isReady(); }, getAvailableServers: function () { return host.getAvailableServers(); },
    getConfiguredNames: function () { return host.getConfiguredNames(); }, callTool: function (a, b, c) { return host.callTool(a, b, c); } };
  var w = consoleWith(both, { stand: browserServer("stand"), mine: browserServer("mine") });
  w.on = ["stand", "mine"];

  // The setting is on: the host's is approved by the switch, a stand-in is not.
  await w.start();
  assert.equal(await w.approve("stand", "ping"), "allow", "the host's");
  assert.equal(await w.approve("mine", "browser_only"), "allow", "a browser's server no host server shares a name with");
  host = off;
  await w.start();
  assert.equal(await w.approve("stand", "browser_only"), "asked", "the browser's standing in");
  assert.deepEqual(w.said.length, 1, "one line says which serves now");
  assert.match(w.said[0], /stand.*your browser/);
  await w.start();
  assert.equal(w.said.length, 1, "the same server: nothing said");

  // Allow for session, one for each server, under one tool name.
  host = on;
  await w.start();
  assert.equal(w.said.length, 2);
  assert.match(w.said[1], /stand.*console host/);
  w.session.allowedTools = Object.create(null);
  w.session.allowedTools["mcp__stand__ping"] = true; // stored before: the host's
  host = off;
  await w.start();
  assert.equal(await w.approve("stand", "ping"), "asked", "a yes for the host's does not count");
  w.answer("allow_always");
  assert.equal(await w.approve("stand", "ping"), "allow", "its own yes holds");
  var texts = w.grants().map(function (g) { return g.text; });
  assert.equal(texts.length, 2);
  assert.ok(texts.some(function (x) { return /your browser's server/.test(x); }), texts.join(" | "));
  assert.equal(texts.filter(function (x) { return /browser/.test(x); }).length, 1, texts.join(" | "));
  delete w.session.allowedTools["mcp__stand__ping"];
  host = on;
  await w.start();
  assert.equal(await w.approve("stand", "ping", { mcpServer: undefined }), "asked", "the browser's yes does not count for the host's");
});


// ---------- mcp.json ----------

test("a yes is for the server the card named, whoever serves when it arrives", async function (t) {
  var on = await hostOf(t, true);
  var off = await hostOf(t, false);
  var rows = [
    { name: "the card named the browser's", first: off, then: on, firstTool: "browser_only" },
    { name: "the card named the host's", first: on, then: off, firstTool: "ping" },
  ];
  var wrong = [];
  for (var r of rows) {
    var host = r.first;
    var w = consoleWith({ isReady: function () { return host.isReady(); }, getAvailableServers: function () { return host.getAvailableServers(); },
      getConfiguredNames: function () { return host.getConfiguredNames(); } }, { stand: browserServer("stand") });
    var forced = r.first === on ? { mcpServer: undefined } : {};
    await w.start();
    if ((await w.approve("stand", "ping", forced)) !== "asked") wrong.push(r.name + ": no card");
    host = r.then;
    await w.start();
    w.answer("allow_always");
    if ((await w.approve("stand", "ping", { mcpServer: undefined })) !== "asked") wrong.push(r.name + ": the other server's tool did not ask");
    host = r.first;
    await w.start();
    if ((await w.approve("stand", "ping", { mcpServer: undefined })) !== "allow") wrong.push(r.name + ": the yes does not hold");
  }
  assert.deepEqual(wrong, []);
});

test("a name nobody serves at a start is not kept from an earlier one", async function (t) {
  var offered = { stand: browserServer("stand") };
  var w = consoleWith(await hostOf(t, false), offered);
  await w.start();
  delete offered.stand;
  await w.start();
  // A yes for a server of that name that neither of the two is, such as the agent's own.
  w.session.allowedTools = { "mcp__stand__ping": true };
  assert.equal(await w.approve("stand", "ping", { mcpServer: undefined }), "allow");
});

test("an open panel is told when a host server's process ends or does not start", async function (t) {
  t.after(editConfig(function (servers) {
    servers.gone = { command: "/nonexistent-program" };
    servers.brief = { command: process.execPath, args: ["-e", "setTimeout(function () {}, 1500)"] };
  }));
  var c = await H.connect("epsilon", "admin");
  await c.waitFor(function (m) {
    return m.type === "mcp_servers_state" && ["gone", "brief"].every(function (n) { return row(m, n) && row(m, n).hostDown === "not running"; });
  });
  c.ws.close();
});

test("servers merged for a session are kept by any name", async function (t) {
  var named = function (name) { return { type: "stdio", command: name }; };
  var inApp = Object.fromEntries(["__proto__", "constructor", "plain"].map(function (name) { return [name, named(name)]; }));
  var w = consoleWith(await hostOf(t, false), {}, { inApp: function () { return inApp; } });
  var merged = (await w.start()).toolServers;
  assert.equal(Object.getPrototypeOf(merged), null);
  assert.deepEqual(Object.keys(merged), ["__proto__", "constructor", "plain"]);
});

test("os-users mode takes no name from a browser's server", function (t) {
  var localMcp = require("../lib/mcp-local").createLocalMcp({ osUsers: true });
  var mcp = require("../lib/project-mcp").attachMcp({
    send: function () {}, sendTo: function () {}, slug: "alpha", osUsers: true, localMcp: localMcp,
    browser: { forSession: function () { return { servers: { stand: browserServer("stand") } }; } },
    getEnabledMcpServers: function () { return ["stand"]; }, setEnabledMcpServers: function () {},
  });
  localMcp.initialize();
  [{}, { start: true }, { runsHost: true }].forEach(function (opts) {
    assert.ok(find(mcp.getMcpServers({ localId: 1 }, opts).stand, "browser_only"), JSON.stringify(opts));
  });
  assert.deepEqual(localMcp.getAvailableServers(), []);
  assert.deepEqual(require("../lib/mcp-local").readEnabledServers(["stand"], true), {});
});

test("a wrongly shaped mcp.json or include throws nothing and keeps the good servers", async function (t) {
  var good = { command: process.execPath, args: ["-e", ""] };
  var inc = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "inc.json");
  var other = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "inc2.json");
  fs.writeFileSync(other, JSON.stringify({ mcpServers: { kept: good } }));
  var before = fs.readFileSync(MCP_JSON(), "utf8");
  t.after(function () { fs.writeFileSync(MCP_JSON(), before); });
  var rows = [
    { name: "mcp.json is null", config: null, want: [] },
    { name: "mcp.json is a list", config: [], want: [] },
    { name: "mcpServers is a text", config: { mcpServers: "x", include: [other] }, want: ["kept"] },
    { name: "a server is null", config: { mcpServers: { bad: null, ok: good } }, want: ["ok"] },
    { name: "a server is a text", config: { mcpServers: { bad: "x", ok: good } }, want: ["ok"] },
    { name: "a command is no text", config: { mcpServers: { bad: { command: 5 }, ok: good } }, want: ["ok"] },
    { name: "include is no list", config: { mcpServers: { ok: good }, include: 5 }, want: ["ok"] },
    { name: "an include is no text", config: { mcpServers: { ok: good }, include: [null, 5, other] }, want: ["kept", "ok"] },
    { name: "an include file holds null", config: { mcpServers: { ok: good }, include: [inc, other] }, file: "null", want: ["kept", "ok"] },
    { name: "an include file holds a list", config: { mcpServers: { ok: good }, include: [inc, other] }, file: "[]", want: ["kept", "ok"] },
  ];
  var local = require("../lib/mcp-local");
  var warn = console.warn;
  console.warn = function () {};
  t.after(function () { console.warn = warn; });
  var wrong = [];
  for (var r of rows) {
    fs.writeFileSync(MCP_JSON(), JSON.stringify(r.config));
    fs.writeFileSync(inc, r.file || "{}");
    var ways = {
      "Codex": function () { return Object.keys(local.readMergedServers()); },
      "the console's own": function () {
        var m = local.createLocalMcp();
        try {
          m.initialize();
          assert.deepEqual(m.getConfiguredNames().sort(), r.want);
          return m.getAvailableServers().map(function (s) { return s.name; });
        } finally { m.shutdown(); }
      },
      "switched on": function () { return Object.keys(local.readEnabledServers(["ok", "kept", "bad"])); },
    };
    Object.keys(ways).forEach(function (way) {
      try { assert.deepEqual(ways[way]().sort(), r.want); }
      catch (e) { wrong.push(r.name + " (" + way + "): " + e.message.split("\n")[0]); }
    });
  }
  assert.deepEqual(wrong, []);
});
