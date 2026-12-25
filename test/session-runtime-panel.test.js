"use strict";
// The server side of the session MCP and extensibility panels: a live Claude
// session's MCP servers (status, reconnect, toggle, add, remove) and its plugins,
// output styles and hooks. Driven through the real WS handlers, session manager and
// SDK bridge of the shared harness, with the real Claude query handles on the
// in-process and worker paths over a fake SDK Query. One table per surface; each row
// runs on both paths.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var world = require("./prompt-harness-world");
var claudeAdapter = require("../lib/yoke/adapters/claude");
var runtimeControl = require("../lib/yoke/adapters/claude-runtime-control");
var { createProjectAccess } = require("../lib/project-access");
var { attachSessionRuntime } = require("../lib/project-session-runtime");

var flatten = claudeAdapter._test_flattenEvent;
var queue = { push: function () {}, end: function () {} };

var SECRETS = ["ARGSECRET", "ENVSECRET", "PASSSECRET", "QSECRET", "HDRSECRET"];

function settle() {
  return world.flush().then(world.flush).then(world.flush).then(world.flush).then(world.flush).then(world.flush);
}

// A fake SDK Query holding MCP servers, plugins and output styles, recording every
// control it is asked to make. A server whose name starts with "bad" fails to connect.
function fakeQuery() {
  var state = {
    style: "default",
    styles: ["default", "concise"],
    servers: [
      {
        name: "files", status: "connected", scope: "project", source: "project",
        serverInfo: { name: "files-server", version: "1.2.0" },
        config: { type: "stdio", command: "npx", args: ["-y", "pkg-ARGSECRET"], env: { API_KEY: "ENVSECRET" } },
        tools: [{ name: "read", description: "Read a file", annotations: { readOnly: true }, _meta: { ui: { resourceUri: "ui://files/read" } } }],
      },
      {
        name: "remote", status: "failed", error: "connect ECONNREFUSED", scope: "user", source: "user",
        config: { type: "http", url: "https://user:PASSSECRET@mcp.example.com/api?token=QSECRET", headers: { Authorization: "HDRSECRET" } },
      },
    ],
  };
  var calls = [];
  function find(name) {
    var hit = state.servers.filter(function (s) { return s.name === name; })[0];
    if (!hit) throw new Error("No MCP server named " + name);
    return hit;
  }
  var query = {
    calls: calls,
    state: state,
    mcpServerStatus: function () { calls.push(["status"]); return Promise.resolve(JSON.parse(JSON.stringify(state.servers))); },
    reconnectMcpServer: function (name) {
      calls.push(["reconnect", name]);
      var s = find(name);
      s.status = "connected";
      delete s.error;
      return Promise.resolve();
    },
    toggleMcpServer: function (name, enabled) {
      calls.push(["toggle", name, enabled]);
      find(name).status = enabled ? "connected" : "disabled";
      return Promise.resolve();
    },
    setMcpServers: function (servers) {
      calls.push(["set", JSON.parse(JSON.stringify(servers))]);
      var before = state.servers.filter(function (s) { return s.source === "dynamic"; }).map(function (s) { return s.name; });
      var names = Object.keys(servers);
      var errors = {};
      state.servers = state.servers.filter(function (s) { return s.source !== "dynamic" || names.indexOf(s.name) !== -1; });
      names.forEach(function (n) {
        if (before.indexOf(n) !== -1) return;
        var bad = n.indexOf("bad") === 0;
        if (bad) errors[n] = "spawn failed";
        state.servers.push({ name: n, status: bad ? "failed" : "connected", error: bad ? "spawn failed" : undefined, scope: "dynamic", source: "dynamic", config: servers[n] });
      });
      return Promise.resolve({
        added: names.filter(function (n) { return before.indexOf(n) === -1; }),
        removed: before.filter(function (n) { return names.indexOf(n) === -1; }),
        errors: errors,
      });
    },
    reloadPlugins: function () {
      calls.push(["reloadPlugins"]);
      return Promise.resolve({
        commands: [], agents: [], error_count: 1,
        plugins: [{ name: "lint-tools", path: "/opt/plugins/lint-tools", source: "marketplace", version: "2.0.1" }],
        mcpServers: JSON.parse(JSON.stringify(state.servers)),
      });
    },
    reloadOutputStyles: function () {
      calls.push(["reloadOutputStyles"]);
      if (state.styles.indexOf("custom") === -1) state.styles.push("custom");
      return Promise.resolve({ available_output_styles: state.styles.slice() });
    },
    initializationResult: function () {
      calls.push(["init"]);
      return Promise.resolve({ output_style: state.style, available_output_styles: state.styles.slice() });
    },
    applyFlagSettings: function (settings) {
      calls.push(["flag", settings]);
      state.style = settings.outputStyle;
      return Promise.resolve();
    },
    updateSettings: function () { calls.push(["updateSettings"]); return Promise.resolve(); },
    interrupt: function () { calls.push(["interrupt"]); return Promise.resolve(); },
    close: function () { calls.push(["close"]); },
  };
  return query;
}

function inProcess(q, env) {
  return claudeAdapter._test_createQueryHandle(q, queue, null, env || {});
}

// The worker handle with the worker's own request handler on the other end of the
// IPC pair, so each request travels as the worker would receive it.
function viaWorker(q) {
  var worker = { process: null, exitPromise: null, handler: null };
  worker.onMessage = function (fn) { worker.handler = fn; };
  var peer = runtimeControl.createWorkerRuntimeHandler({
    getQuery: function () { return q; },
    sendToDaemon: function (msg) { worker.handler(JSON.parse(JSON.stringify(msg))); },
  });
  worker.send = function (msg) {
    var wire = JSON.parse(JSON.stringify(msg));
    if (wire.type === runtimeControl.REQUEST) peer(wire);
  };
  var handle = claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null);
  handle._worker = worker;
  return handle;
}

var PATHS = [
  { name: "in-process handle", make: function (q, env) { return inProcess(q, env); } },
  { name: "worker handle over IPC", make: function (q) { return viaWorker(q); } },
];

function viewer(server, user) {
  var c = world.client();
  c.ws._clagenticAuthenticated = true;
  if (user) c.ws._clagenticUser = user;
  server.connect(c.ws);
  return c;
}

async function lane(pathRow, fn, env) {
  await world.withServer(async function (server) {
    server.sm.defaultVendor = "claude";
    var q = fakeQuery();
    server.session.queryInstance = pathRow.make(q, env);
    var c = viewer(server);
    c.inbox.length = 0;
    async function ask(type, body) {
      c.inbox.length = 0;
      server.handlers.handleSessionsMessage(c.ws, Object.assign({ type: type }, body));
      await settle();
      var want = type === "session_mcp_request" ? "session_mcp_state" : "session_extensibility_state";
      return c.inbox.filter(function (m) { return m.type === want; });
    }
    await fn({ server: server, q: q, c: c, ask: ask, mcp: function (b) { return ask("session_mcp_request", b); }, ext: function (b) { return ask("session_extensibility_request", b); } });
  });
}

function names(state) { return state.servers.map(function (s) { return s.name; }); }
function controlCalls(q) { return q.calls.filter(function (x) { return x[0] !== "status" && x[0] !== "init"; }); }

// --- MCP controls ------------------------------------------------------------

var mcpRows = [
  {
    name: "AC1 status lists each server with its status, error and tools' _meta, and no configuration secret",
    run: async function (t) {
      var out = await t.mcp({ action: "status" });
      assert.equal(out.length, 1);
      var servers = out[0].servers;
      assert.deepEqual(names(out[0]), ["files", "remote"]);
      var files = servers[0];
      assert.equal(files.status, "connected");
      assert.equal(files.transport, "stdio");
      assert.equal(files.tools[0].name, "read");
      assert.deepEqual(files.tools[0]._meta, { ui: { resourceUri: "ui://files/read" } }, "the tool's _meta is kept");
      assert.equal(files.serverInfo.version, "1.2.0");
      var remote = servers[1];
      assert.equal(remote.status, "failed");
      assert.equal(remote.error, "connect ECONNREFUSED", "a server that failed shows failed with its error");
      assert.equal(remote.endpoint, "https://mcp.example.com", "the endpoint is the origin only: no credentials, path or query string");
      var wire = JSON.stringify(t.c.inbox);
      SECRETS.forEach(function (s) { assert.equal(wire.indexOf(s), -1, s + " reached the client"); });
      assert.equal(out[0].servers.every(function (s) { return s.sessionScoped === false; }), true);
    },
  },
  {
    name: "AC2 reconnect calls the control and the answer shows the refreshed status",
    run: async function (t) {
      var out = await t.mcp({ action: "reconnect", name: "remote" });
      assert.deepEqual(t.q.calls.filter(function (x) { return x[0] === "reconnect"; }), [["reconnect", "remote"]]);
      var remote = out[0].servers.filter(function (s) { return s.name === "remote"; })[0];
      assert.equal(remote.status, "connected");
      assert.equal(remote.error, null);
    },
  },
  {
    name: "AC2 disable and enable call toggleMcpServer and show the new status",
    run: async function (t) {
      var off = await t.mcp({ action: "toggle", name: "files", enabled: false });
      assert.equal(off[0].servers[0].status, "disabled");
      var on = await t.mcp({ action: "toggle", name: "files", enabled: true });
      assert.equal(on[0].servers[0].status, "connected");
      assert.deepEqual(t.q.calls.filter(function (x) { return x[0] === "toggle"; }), [["toggle", "files", false], ["toggle", "files", true]]);
    },
  },
  {
    name: "AC2 a control that the CLI refuses is answered with the error and the current list",
    run: async function (t) {
      var out = await t.mcp({ action: "reconnect", name: "nope" });
      assert.match(out[0].error, /No MCP server named nope/);
      assert.deepEqual(names(out[0]), ["files", "remote"], "the list is sent with the error");
    },
  },
  {
    name: "AC2 a bad argument is refused before the CLI is asked",
    run: async function (t) {
      var out = await t.mcp({ action: "toggle", name: "files", enabled: "yes" });
      assert.match(out[0].error, /true or false/);
      assert.deepEqual(controlCalls(t.q), []);
    },
  },
  {
    name: "AC3 add sends the full set, shows added and errors, and a second add keeps the first",
    run: async function (t) {
      var first = await t.mcp({ action: "add", name: "docs", config: { type: "http", url: "https://docs.example.com/mcp" } });
      assert.deepEqual(first[0].result.added, ["docs"]);
      var second = await t.mcp({ action: "add", name: "badone", config: { type: "stdio", command: "nonexistent" } });
      var sets = t.q.calls.filter(function (x) { return x[0] === "set"; });
      assert.deepEqual(Object.keys(sets[0][1]), ["docs"]);
      assert.deepEqual(Object.keys(sets[1][1]).sort(), ["badone", "docs"], "the whole intended set, not just the new server");
      assert.deepEqual(second[0].result.errors, { badone: "spawn failed" });
      assert.equal(second[0].servers.filter(function (s) { return s.name === "docs"; })[0].sessionScoped, true);
      assert.equal(second[0].servers.filter(function (s) { return s.name === "files"; })[0].sessionScoped, false, "a configured server is not session-scoped");
      assert.equal(Object.keys(sets[1][1]).indexOf("files"), -1, "servers from settings are never in the set");
    },
  },
  {
    name: "AC3 remove sends the set without it; a server not added here is not removed",
    run: async function (t) {
      await t.mcp({ action: "add", name: "docs", config: { type: "http", url: "https://docs.example.com/mcp" } });
      var gone = await t.mcp({ action: "remove", name: "docs" });
      assert.deepEqual(gone[0].result.removed, ["docs"]);
      assert.deepEqual(names(gone[0]), ["files", "remote"]);
      var refused = await t.mcp({ action: "remove", name: "files" });
      assert.match(refused[0].error, /not added to this session here/);
      assert.equal(t.q.calls.filter(function (x) { return x[0] === "set"; }).length, 2, "the refused remove made no call");
    },
  },
  {
    name: "AC3 an add that is malformed, or names a configured server or one already added, is refused",
    run: async function (t) {
      var bad = [
        [{ name: "x y", config: { type: "stdio", command: "a" } }, /server name/],
        [{ name: "ok", config: { type: "stdio" } }, /needs a command/],
        [{ name: "ok", config: { type: "http", url: "ftp://x" } }, /http:\/\/ or https:\/\//],
        [{ name: "ok", config: { type: "sdk", instance: {} } }, /stdio, sse or http/],
        [{ name: "files", config: { type: "stdio", command: "a" } }, /already has a server named files/],
      ];
      for (var i = 0; i < bad.length; i++) {
        var out = await t.mcp(Object.assign({ action: "add" }, bad[i][0]));
        assert.match(out[0].error, bad[i][1]);
      }
      assert.deepEqual(controlCalls(t.q), [], "nothing was handed to the CLI");
      await t.mcp({ action: "add", name: "docs", config: { type: "stdio", command: "a" } });
      var dup = await t.mcp({ action: "add", name: "docs", config: { type: "stdio", command: "b" } });
      assert.match(dup[0].error, /already added/);
    },
  },
  {
    name: "a server named by a reserved word is added like any other or refused, and the others are unchanged",
    run: async function (t) {
      var config = { type: "stdio", command: "a" };
      var refused = await t.mcp({ action: "add", name: "__proto__", config: config });
      assert.match(refused[0].error, /server name/);
      await t.mcp({ action: "add", name: "plain", config: config });
      var added = await t.mcp({ action: "add", name: "constructor", config: config });
      assert.deepEqual(names(added[0]), ["files", "remote", "plain", "constructor"]);
      var removed = await t.mcp({ action: "remove", name: "constructor" });
      assert.deepEqual(names(removed[0]), ["files", "remote", "plain"]);
    },
  },
  {
    name: "AC2 a control during a running turn leaves the turn running",
    run: async function (t) {
      t.server.session.isProcessing = true;
      var handle = t.server.session.queryInstance;
      await t.mcp({ action: "reconnect", name: "remote" });
      await t.mcp({ action: "add", name: "docs", config: { type: "stdio", command: "a" } });
      assert.strictEqual(t.server.session.queryInstance, handle, "the query is still the session's");
      assert.equal(t.server.session.isProcessing, true);
      assert.equal(t.q.calls.filter(function (x) { return x[0] === "interrupt" || x[0] === "close"; }).length, 0, "no interrupt and no close");
    },
  },
  {
    name: "a change is sent to every client of the session, a read to its asker only",
    run: async function (t) {
      var other = viewer(t.server);
      other.inbox.length = 0;
      await t.mcp({ action: "status" });
      assert.equal(other.inbox.filter(function (m) { return m.type === "session_mcp_state"; }).length, 0);
      await t.mcp({ action: "toggle", name: "files", enabled: false });
      var told = other.inbox.filter(function (m) { return m.type === "session_mcp_state"; });
      assert.equal(told.length, 1);
      assert.equal(told[0].servers[0].status, "disabled");
    },
  },
];

PATHS.forEach(function (p) {
  mcpRows.forEach(function (row) {
    test(p.name + ": " + row.name, function () { return lane(p, row.run); });
  });
});

// --- Plugins, output styles and hooks -----------------------------------------

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function hookFixture(server) {
  var userDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-user-config-"));
  writeJson(path.join(userDir, "settings.json"), { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "audit-user.sh" }] }] } });
  writeJson(path.join(server.home, ".claude", "settings.json"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-project.sh" }] }] } });
  fs.writeFileSync(path.join(server.home, ".claude", "settings.local.json"), "{ not json");
  return userDir;
}

function initEvent(server) {
  server.sdk(flatten({
    type: "system", subtype: "init", uuid: "i1", session_id: "cli-1", model: "m", skills: [], slash_commands: [],
    output_style: "default",
    plugins: [{ name: "lint-tools", path: "/opt/plugins/lint-tools", version: "2.0.1" }],
    plugin_errors: [{ plugin: "broken@market", type: "generic-error", message: "failed to load" }],
  }));
}

var extRows = [
  {
    name: "AC4 state lists the plugins, output styles with the selected one, and hooks by scope",
    run: async function (t) {
      initEvent(t.server);
      var out = await t.ext({ action: "state" });
      var s = out[0];
      assert.equal(s.live, true);
      assert.deepEqual(s.plugins, [{ name: "lint-tools", version: "2.0.1", source: null }], "no plugin path reaches the client");
      assert.deepEqual(s.pluginErrors, [{ plugin: "broken@market", message: "failed to load" }]);
      assert.equal(s.outputStyle, "default");
      assert.deepEqual(s.styles, ["default", "concise"]);
      var scopes = s.hooks.scopes;
      assert.deepEqual(scopes.map(function (x) { return x.scope; }), ["user", "project", "local"]);
      assert.equal(scopes[0].hooks[0].configured, true);
      assert.equal(JSON.stringify(s.hooks).indexOf("audit-user.sh"), -1, "no hook command text reaches the client");
      assert.equal(scopes[0].hooks[0].matcher, "Bash");
      assert.equal(scopes[1].hooks[0].event, "Stop");
      assert.equal(scopes[2].error, "The settings file is not valid JSON.", "an unreadable file is said, not hidden");
      assert.deepEqual(controlCalls(t.q), [], "reading controls nothing");
    },
  },
  {
    name: "AC4 reload plugins calls reloadPlugins on the live session and tells the MCP panel too",
    run: async function (t) {
      initEvent(t.server);
      var other = viewer(t.server);
      other.inbox.length = 0;
      var out = await t.ext({ action: "reload_plugins" });
      assert.deepEqual(t.q.calls.filter(function (x) { return x[0] === "reloadPlugins"; }), [["reloadPlugins"]]);
      assert.match(out[0].notice, /Plugins reloaded\. 1 failed to load/);
      assert.deepEqual(out[0].plugins, [{ name: "lint-tools", version: "2.0.1", source: "marketplace" }]);
      assert.equal(other.inbox.filter(function (m) { return m.type === "session_mcp_state"; }).length, 1);
    },
  },
  {
    name: "AC4 reload output styles calls reloadOutputStyles and lists the refreshed names",
    run: async function (t) {
      var out = await t.ext({ action: "reload_output_styles" });
      assert.deepEqual(t.q.calls.filter(function (x) { return x[0] === "reloadOutputStyles"; }), [["reloadOutputStyles"]]);
      assert.deepEqual(out[0].styles, ["default", "concise", "custom"]);
    },
  },
  {
    name: "AC4 selecting an output style applies it to the session only, through the flag layer",
    run: async function (t) {
      var out = await t.ext({ action: "select_output_style", name: "concise" });
      assert.deepEqual(t.q.calls.filter(function (x) { return x[0] === "flag"; }), [["flag", { outputStyle: "concise" }]]);
      assert.equal(t.q.calls.filter(function (x) { return x[0] === "updateSettings"; }).length, 0, "no settings file is written");
      assert.equal(out[0].outputStyle, "concise");
      assert.equal(fs.existsSync(path.join(t.server.home, ".claude", "settings.local.json")), true, "the fixture's file is as it was");
      assert.equal(fs.readFileSync(path.join(t.server.home, ".claude", "settings.local.json"), "utf8"), "{ not json");
    },
  },
  {
    name: "AC4 a style the session does not list is refused before the CLI is asked",
    run: async function (t) {
      var out = await t.ext({ action: "select_output_style", name: "../../etc/passwd" });
      assert.match(out[0].error, /not available/);
      assert.equal(t.q.calls.filter(function (x) { return x[0] === "flag"; }).length, 0);
    },
  },
  {
    name: "AC4 a reload during a running turn leaves the turn running",
    run: async function (t) {
      t.server.session.isProcessing = true;
      await t.ext({ action: "reload_plugins" });
      await t.ext({ action: "select_output_style", name: "concise" });
      assert.equal(t.server.session.isProcessing, true);
      assert.equal(t.q.calls.filter(function (x) { return x[0] === "interrupt" || x[0] === "close"; }).length, 0);
    },
  },
];

PATHS.forEach(function (p) {
  extRows.forEach(function (row) {
    test(p.name + ": " + row.name, async function () {
      var priorConfig = process.env.CLAUDE_CONFIG_DIR;
      var userDir = null;
      try {
        await world.withServer(async function (server) {
          server.sm.defaultVendor = "claude";
          userDir = hookFixture(server);
          // The worker reads the user's settings from its own environment.
          process.env.CLAUDE_CONFIG_DIR = userDir;
          var q = fakeQuery();
          server.session.queryInstance = p.make(q, { CLAUDE_CONFIG_DIR: userDir });
          var c = viewer(server);
          function ext(body) {
            c.inbox.length = 0;
            server.handlers.handleSessionsMessage(c.ws, Object.assign({ type: "session_extensibility_request" }, body));
            return settle().then(function () { return c.inbox.filter(function (m) { return m.type === "session_extensibility_state"; }); });
          }
          await row.run({ server: server, q: q, c: c, ext: ext });
        });
      } finally {
        if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = priorConfig;
        if (userDir) fs.rmSync(userDir, { recursive: true, force: true });
      }
    });
  });
});

// --- Who may ask, and when there is nothing to ask ----------------------------

test("AC5 a Codex session: nothing is run, nothing is sent to the agent and nothing is logged", async function () {
  await world.withServer(async function (server) {
    assert.equal(server.sm.capabilitiesByVendor.codex.mcpRuntime, false, "precondition: codex declares neither");
    assert.equal(server.sm.capabilitiesByVendor.codex.extensibility, false);
    var q = fakeQuery();
    server.session.vendor = "codex";
    server.session.queryInstance = inProcess(q);
    var c = viewer(server);
    var logged = [];
    var originals = { error: console.error, warn: console.warn, log: console.log };
    ["error", "warn", "log"].forEach(function (k) { console[k] = function () { logged.push(Array.prototype.join.call(arguments, " ")); }; });
    try {
      c.inbox.length = 0;
      ["session_mcp_request", "session_extensibility_request"].forEach(function (type) {
        ["status", "state", "add", "reload_plugins"].forEach(function (action) {
          server.handlers.handleSessionsMessage(c.ws, { type: type, action: action, name: "x", config: { type: "stdio", command: "a" } });
        });
      });
      await settle();
    } finally {
      Object.assign(console, originals);
    }
    var answers = c.inbox.filter(function (m) { return /^session_(mcp|extensibility)_state$/.test(m.type); });
    assert.equal(answers.length, 8);
    answers.forEach(function (m) { assert.deepEqual(Object.keys(m).sort(), ["sessionId", "type", "unsupported"]); });
    assert.deepEqual(q.calls, [], "the agent was asked nothing");
    assert.deepEqual(logged, []);
  });
});

test("AC5 a user without access to the session gets an error and nothing is run; a reader may read but not change", async function () {
  await world.withServer(async function (server) {
    var q = fakeQuery();
    server.session.queryInstance = inProcess(q);
    server.session.ownerId = "u-owner";
    server.session.sessionVisibility = "private";
    var projectAccess = createProjectAccess({
      users: { canAccessSession: function (userId, session) { return session.ownerId === userId || userId === "u-reader"; } },
      isMultiUser: function () { return true; },
    });
    server.sm.defaultVendor = "claude";
    var runtime = attachSessionRuntime({
      sm: server.sm, sendTo: server.handlerContext.sendTo, projectAccess: projectAccess, adapter: server.adapter, cwd: server.home,
      getSessionForWs: function () { return server.session; },
    });
    function who(id) {
      var c = world.client();
      c.ws._clagenticUser = { id: id, role: "user" };
      c.ws._clagenticAuthenticated = true;
      return c;
    }
    var stranger = who("u-other");
    var reader = who("u-reader");
    var owner = who("u-owner");

    ["session_mcp_request", "session_extensibility_request"].forEach(function (type) {
      runtime.handleRuntimeMessage(stranger.ws, { type: type, action: type === "session_mcp_request" ? "status" : "state", sessionId: server.session.localId });
      runtime.handleRuntimeMessage(stranger.ws, { type: type, action: type === "session_mcp_request" ? "add" : "reload_plugins", name: "x", config: { type: "stdio", command: "a" }, sessionId: server.session.localId });
    });
    await settle();
    assert.equal(stranger.inbox.length, 4);
    stranger.inbox.forEach(function (m) {
      assert.equal(typeof m.error, "string");
      assert.equal(m.servers, undefined);
      assert.equal(m.plugins, undefined);
    });
    assert.deepEqual(q.calls, [], "nothing was run for the stranger");

    runtime.handleRuntimeMessage(reader.ws, { type: "session_mcp_request", action: "status", sessionId: server.session.localId });
    runtime.handleRuntimeMessage(reader.ws, { type: "session_mcp_request", action: "toggle", name: "files", enabled: false, sessionId: server.session.localId });
    await settle();
    var readerRead = reader.inbox.filter(function (m) { return m.servers; })[0];
    assert.equal(readerRead.servers.length, 2, "a reader sees the servers");
    assert.match(reader.inbox.filter(function (m) { return m.error; })[0].error, /owner or an administrator/);
    assert.equal(q.calls.filter(function (x) { return x[0] === "toggle"; }).length, 0);

    runtime.handleRuntimeMessage(owner.ws, { type: "session_mcp_request", action: "toggle", name: "files", enabled: false, sessionId: server.session.localId });
    await settle();
    assert.equal(q.calls.filter(function (x) { return x[0] === "toggle"; }).length, 1, "the owner may");
  });
});

test("AC6 a session with no live query is refused with a clear message, and reading what is known still works", async function () {
  await world.withServer(async function (server) {
    server.sm.defaultVendor = "claude";
    initEvent(server);
    server.session.queryInstance = null;
    var c = viewer(server);
    c.inbox.length = 0;
    ["status", "reconnect", "toggle", "add", "remove"].forEach(function (action) {
      server.handlers.handleSessionsMessage(c.ws, { type: "session_mcp_request", action: action, name: "files", enabled: true, config: { type: "stdio", command: "a" } });
    });
    ["reload_plugins", "reload_output_styles", "select_output_style"].forEach(function (action) {
      server.handlers.handleSessionsMessage(c.ws, { type: "session_extensibility_request", action: action, name: "default" });
    });
    server.handlers.handleSessionsMessage(c.ws, { type: "session_extensibility_request", action: "state", requestId: "off-1" });
    await settle();
    var refusals = c.inbox.filter(function (m) { return typeof m.error === "string"; });
    assert.equal(refusals.length, 8);
    refusals.forEach(function (m) { assert.match(m.error, /no live query/); });
    var known = c.inbox.filter(function (m) { return m.type === "session_extensibility_state" && m.live === false; })[0];
    assert.equal(known.plugins[0].name, "lint-tools", "what the session last reported is still readable");
    assert.equal(known.hooks, null);
    assert.equal(known.requestId, "off-1", "the offline answer echoes the request it answers");
  });
});

test("AC2 a query that ends before the worker answers rejects the request, and a later one is refused at once", async function () {
  var worker = { process: null, exitPromise: null, handler: null, send: function () {} };
  worker.onMessage = function (fn) { worker.handler = fn; };
  var handle = claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null);
  var pending = handle.mcpServerStatus();
  worker.handler({ type: "query_done" });
  await assert.rejects(pending, /ended before the request was answered/);
  await assert.rejects(handle.reconnectMcpServer("x"), /no live Claude query/);
});

test("the worker answers a control with no live query, and refuses an unknown one, without crashing", async function () {
  var sent = [];
  var handler = runtimeControl.createWorkerRuntimeHandler({ getQuery: function () { return null; }, sendToDaemon: function (m) { sent.push(m); } });
  await handler({ type: "runtime_control", requestId: "r1", method: "mcpServerStatus", args: {} });
  await handler({ type: "runtime_control", requestId: "r2", method: "constructor", args: {} });
  assert.match(sent[0].error, /no live Claude query/);
  assert.match(sent[1].error, /Unknown runtime control/);
});
