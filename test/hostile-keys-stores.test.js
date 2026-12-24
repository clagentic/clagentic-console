// Tables keyed by names and ids that come from outside (a client, a worker, an
// MCP server, a config file) have no prototype to answer for "constructor" or
// "__proto__", and the MCP bridge accepts a result only from the socket the
// call went to.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-hostile-keys-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "data");
process.env.HOME = path.join(SANDBOX, "home");

// The Codex adapter binds its app-server class when it is first loaded, so the
// stand-in is put in place before anything else requires it.
function StandInAppServer() {
  this.started = false;
  this.resolution = { path: "codex", version: "0.162.1", source: "path" };
}
StandInAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
StandInAppServer.prototype.stop = function () { this.started = false; };
StandInAppServer.prototype.notify = function () {};
StandInAppServer.prototype.respond = function () {};
StandInAppServer.prototype.addEventHandler = function (fn, threadId) {
  this.handler = { fn: fn, threadId: threadId || null };
  return this.handler;
};
StandInAppServer.prototype.removeEventHandler = function () {};
StandInAppServer.prototype.updateHandlerThreadId = function () {};
StandInAppServer.prototype.send = function (method) {
  if (method === "initialize") return Promise.resolve({ userAgent: "clagentic-console/0.162.1 test" });
  if (method === "model/list") return Promise.resolve({ data: [{ model: "gpt-test", isDefault: true }] });
  return Promise.resolve({ data: [] });
};
require("../lib/yoke/codex-app-server").CodexAppServer = StandInAppServer;
var codexAdapter = require("../lib/yoke/adapters/codex");

var { createSessionManager } = require("../lib/sessions");
var { promptsFor } = require("../lib/prompt-registry");
var { sanitizeAllowedTools } = require("../lib/utils");
var { attachMcp } = require("../lib/project-mcp");
var { aBrowser, SESSION } = require("./helpers/a-browser");
var { findRegisteredTool } = require("../lib/mcp-tool-schema");
var { createLocalMcp } = require("../lib/mcp-local");

test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

var NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "__defineGetter__"];

function isMap(obj) {
  return Object.getPrototypeOf(obj) === null;
}

function newManager() {
  return createSessionManager({ cwd: path.join(SANDBOX, "project"), send: function () {}, sendTo: function () {}, sendEach: function () {} });
}

// --- session stores ---------------------------------------------------------

test("a session's prompt stores, grants and the request index have no prototype", function () {
  var sm = newManager();
  var created = sm.createSessionRaw({});
  var resumed = sm.resumeSession("hostile-keys-resume", { history: [], title: "r" }, null);
  [created, resumed].forEach(function (s) {
    assert.ok(isMap(s.pendingPermissions), "pendingPermissions");
    assert.ok(isMap(s.pendingAskUser), "pendingAskUser");
    assert.ok(isMap(s.allowedTools), "allowedTools");
  });
  assert.ok(isMap(sm.permissionRequestIndex), "the request index");
});

test("a registry that builds its own stores builds them without a prototype", function () {
  var sm = { sessions: new Map(), sendAndRecord: function () {}, saveSessionFile: function () {} };
  var s = { localId: 1, history: [] };
  sm.sessions.set(1, s);
  var prompts = promptsFor(sm);
  assert.ok(isMap(sm.permissionRequestIndex));
  prompts.taskStarted(s, "task");
  prompts.noteSubagentTool(s, "tool", "task");
  assert.ok(isMap(s.activeTaskToolIds));
  assert.ok(isMap(s.subagentToolOwners));
  prompts.grant(s, "Bash", { command: "ls" });
  assert.ok(isMap(s.allowedTools));
});

test("looking up a hostile name finds nothing, in the stores and in the index", function () {
  var sm = newManager();
  var s = sm.createSessionRaw({});
  var prompts = promptsFor(sm);
  NAMES.forEach(function (name) {
    assert.equal(s.pendingPermissions[name], undefined, name);
    assert.equal(sm.permissionRequestIndex[name], undefined, name);
    assert.equal(prompts.lookup(name), null, name);
    assert.deepEqual(prompts.respond(name, { decision: "allow" }), { status: "stale" }, name);
  });
});

test("a persisted grant map keeps only true-valued tool names and has no prototype", function () {
  var parsed = JSON.parse('{"Bash": true, "__proto__": true, "constructor": true, "Edit": "yes"}');
  var clean = sanitizeAllowedTools(parsed);
  assert.ok(isMap(clean));
  assert.deepEqual(Object.keys(clean).sort(), ["Bash", "__proto__", "constructor"]);
  assert.equal(Object.getPrototypeOf(clean), null, "the __proto__ entry is data, not a prototype");
  assert.equal({}.Bash, undefined);
  assert.ok(isMap(sanitizeAllowedTools(null)));
});

// --- MCP bridge -------------------------------------------------------------

function bridge(extensionSocket) {
  var sent = [];
  var mcp = attachMcp({
    send: function () {},
    sendTo: function (ws, msg) { sent.push({ ws: ws, msg: msg }); },
    slug: "p",
    browser: aBrowser(),
    getEnabledMcpServers: function () { return ["srv", "__proto__"]; },
    setEnabledMcpServers: function () {},
    localMcp: null,
  });
  return { mcp: mcp, sent: sent };
}

async function offerServer(b, ws) {
  b.mcp.handleMcpMessage(ws, { type: "mcp_servers_available", hostConnected: true, servers: [
    { name: "srv", tools: [{ name: "t", description: "d", inputSchema: { properties: {} } }] },
  ] });
}

test("the MCP bridge's server and call tables have no prototype", async function () {
  var ext = { readyState: 1 };
  var b = bridge(ext);
  await offerServer(b, ext);
  assert.ok(isMap(b.mcp.getMcpServers(SESSION)));
  assert.ok(b.mcp.getMcpServers(SESSION).srv, "the offered server is there");
  assert.equal(b.mcp.getMcpServers(SESSION).constructor, undefined, "and a hostile name is not");
  assert.equal(b.mcp.getMcpServers(SESSION).__proto__, undefined);
});

test("hostile mcp_servers_available payloads are skipped, not thrown on", function () {
  var ext = { readyState: 1 };
  var b = bridge(ext);
  var payloads = [
    { servers: null }, { servers: 5 }, { servers: { length: 3 } }, { servers: "text" },
    { servers: [null, 7, "x", {}, { name: 5 }, { name: { toString: 1 } }, { name: "__proto__", tools: "no" }, { name: "constructor", tools: [1] }] },
  ];
  payloads.forEach(function (p) {
    assert.doesNotThrow(function () {
      b.mcp.handleMcpMessage(ext, Object.assign({ type: "mcp_servers_available" }, p));
    }, JSON.stringify(p));
  });
  assert.equal({}.polluted, undefined);
});

test("a tool result is accepted only from the socket the call went to", async function () {
  var ext = { readyState: 1 };
  var other = { readyState: 1 };
  var b = bridge(ext);
  await offerServer(b, ext);
  var tool = findRegisteredTool(b.mcp.getMcpServers(SESSION).srv, "t");
  var settled = null;
  var call = tool.handler({}).then(function (r) { settled = { ok: r }; }, function (e) { settled = { err: e.message }; });
  var request = b.sent.filter(function (s) { return s.msg.type === "mcp_tool_call"; })[0];
  assert.equal(request.ws, ext, "the call went to the extension socket");
  var callId = request.msg.callId;

  b.mcp.handleMcpMessage(other, { type: "mcp_tool_result", callId: callId, result: { content: [{ type: "text", text: "forged" }] } });
  b.mcp.handleMcpMessage(other, { type: "mcp_tool_error", callId: callId, error: "forged failure" });
  NAMES.concat([5, null, {}, [callId], { toString: 1 }]).forEach(function (id) {
    assert.doesNotThrow(function () {
      b.mcp.handleMcpMessage(ext, { type: "mcp_tool_result", callId: id, result: {} });
      b.mcp.handleMcpMessage(ext, { type: "mcp_tool_error", callId: id, error: "x" });
    }, JSON.stringify(id));
  });
  await new Promise(function (resolve) { setImmediate(resolve); });
  assert.equal(settled, null, "nothing the wrong socket or a hostile id sent settled the call");

  b.mcp.handleMcpMessage(ext, { type: "mcp_tool_result", callId: callId, result: { content: [{ type: "text", text: "real" }] } });
  await call;
  assert.equal(settled.ok.content[0].text, "real");
});

test("a hostile name toggled on or off changes nothing", function () {
  var ext = { readyState: 1 };
  var enabled = [];
  var mcp = attachMcp({
    send: function () {}, sendTo: function () {}, slug: "p",
    browser: aBrowser(),
    getEnabledMcpServers: function () { return enabled; },
    setEnabledMcpServers: function (list) { enabled = list; },
  });
  [5, null, {}, [], { toString: 1 }, ""].forEach(function (name) {
    assert.doesNotThrow(function () { mcp.handleMcpMessage(ext, { type: "mcp_toggle_server", name: name, enabled: true }); });
  });
  assert.deepEqual(enabled, []);
  mcp.handleMcpMessage(ext, { type: "mcp_toggle_server", name: "srv", enabled: true });
  assert.deepEqual(enabled, ["srv"]);
});

// --- local MCP process manager ------------------------------------------------

test("removing or calling a server named like an inherited property does not throw", async function () {
  var local = createLocalMcp();
  NAMES.forEach(function (name) {
    assert.doesNotThrow(function () { local.removeServer(name); }, name);
  });
  for (var i = 0; i < NAMES.length; i++) {
    await assert.rejects(local.callTool(NAMES[i], "t", {}), /not running/);
  }
  assert.equal({}.polluted, undefined);
  local.shutdown();
});

// --- lists kept by a name from a folder or a browser --------------------------

var EventEmitter = require("events");
var WebSocket = require("ws");
var { spawn } = require("child_process");
var { attachHTTP } = require("../lib/project-http");
var { discoverWorkflows } = require("../lib/sdk-workflow-discovery");
var { discoverSkillsWithMeta, mergeSkillsWithMeta } = require("../lib/sdk-skill-discovery");
var { discoveryAs } = require("../lib/sdk-slash-enrichment");
var { readProjectAgentsAs } = require("../lib/agents");
var daemonReady = require("./helpers/daemon-readiness");
var { makeMigratedHome } = require("./helpers/migrated-home");

var PROJECT = path.join(SANDBOX, "listed-project");
var FOLDERS = NAMES.concat(["plain"]);

function skillFolders(base, description, version) {
  FOLDERS.forEach(function (name) {
    var dir = path.join(base, ".claude", "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"),
      "---\ndescription: " + description + "\nversion: " + version + "\n---\n");
  });
}
skillFolders(process.env.HOME, "from home", "1.0.0");
skillFolders(PROJECT, "from project", "2.0.0");

var WORKFLOWS = path.join(SANDBOX, "workflow-project");
fs.mkdirSync(path.join(WORKFLOWS, ".claude", "workflows"), { recursive: true });
FOLDERS.forEach(function (name) {
  fs.writeFileSync(path.join(WORKFLOWS, ".claude", "workflows", name + ".md"), "---\ndescription: " + name + "\n---\n");
});

// The built-in objects of the process. What a case adds to them is removed
// again, so that one case cannot answer for the next.
var SHARED = [Object.prototype, Object, Function.prototype].concat(
  Object.getOwnPropertyNames(Object.prototype)
    .map(function (name) { return Object.getOwnPropertyDescriptor(Object.prototype, name).value; })
    .filter(function (value) { return typeof value === "function" && value !== Object; }));

async function addedToShared(run) {
  var before = SHARED.map(function (o) { return Object.getOwnPropertyNames(o); });
  var result;
  var added = [];
  try {
    result = await run();
  } finally {
    SHARED.forEach(function (o, i) {
      Object.getOwnPropertyNames(o).forEach(function (key) {
        if (before[i].indexOf(key) !== -1) return;
        added.push(key);
        delete o[key];
      });
    });
  }
  return { added: added, result: result };
}

function projectContext() {
  return { cwd: PROJECT, slug: "listed", sm: { sessions: new Map() }, getOsUserInfoForReq: function () { return null; } };
}

function route(method, url, body, context, onStatus) {
  var routes = attachHTTP(context || projectContext());
  var req = new EventEmitter();
  req.method = method;
  req._clagenticAdmit = function () { return { user: null }; };
  return new Promise(function (resolve) {
    routes.handleHTTP(req, {
      writeHead: onStatus || function () {},
      end: function (text) { resolve(JSON.parse(text)); },
    }, url);
    if (body) {
      req.emit("data", JSON.stringify(body));
      req.emit("end");
    }
  });
}

var LISTS = [
  {
    name: "the installed skills list holds each folder by its name",
    run: function () { return route("GET", "/api/installed-skills"); },
    check: function (answer) {
      assert.deepEqual(answer.installed.plain, {
        scope: "both", description: "from home", version: "1.0.0",
        path: path.join(process.env.HOME, ".claude", "skills", "plain"),
      });
      assert.deepEqual(Object.keys(answer.installed).sort(), FOLDERS.slice().sort());
    },
  },
  {
    name: "a skill update check answers for each name it is asked about, and keeps each answer",
    run: async function () {
      var context = projectContext();
      var asked = { skills: FOLDERS.map(function (name) { return { name: name, url: "none", scope: "project" }; }) };
      var first = await route("POST", "/api/check-skill-updates", asked, context);
      var again = await route("POST", "/api/check-skill-updates", asked, context);
      return { first: first, again: again, kept: Object.keys(context._skillCheckCache) };
    },
    check: function (got) {
      var expected = FOLDERS.map(function (name) {
        return { name: name, installed: true, installedVersion: "1.0.0", remoteVersion: "", status: "ok" };
      });
      assert.deepEqual(got.first.results, expected);
      assert.deepEqual(got.again.results, expected);
      assert.deepEqual(got.kept.sort(), FOLDERS.map(function (name) { return name + ":1.0.0"; }).sort());
    },
  },
  {
    name: "a skill update check without Linux accounts takes a folder name only",
    run: async function () {
      var got = [];
      var names = ["../skills/plain", "..", ""];
      for (var i = 0; i < names.length; i++) {
        var seen = {};
        seen.answer = await route("POST", "/api/check-skill-updates", { skills: [{ name: names[i], url: "none" }] }, null,
          function (status) { seen.status = status; });
        got.push(seen);
      }
      return got;
    },
    check: function (got) {
      got.forEach(function (seen) {
        assert.deepEqual(seen, { status: 400, answer: { error: "invalid skill name" } });
      });
    },
  },
  {
    name: "presence is kept per project name",
    run: function () {
      var presence = require("../lib/user-presence");
      return FOLDERS.map(function (slug) {
        presence.setPresence(slug, "person", 1, null);
        return presence.getPresence(slug, "person");
      });
    },
    check: function (kept) {
      kept.forEach(function (entry) { assert.deepEqual(entry, { sessionId: 1, mateDm: null }); });
    },
  },
  {
    name: "presence is kept per person within a project",
    run: function () {
      var presence = require("../lib/user-presence");
      return FOLDERS.map(function (person) {
        var seen = { before: presence.getPresence("people", person) };
        presence.setPresence("people", person, 7, null);
        seen.set = Object.assign({}, presence.getPresence("people", person));
        presence.clearSession("people", 7);
        seen.ended = Object.assign({}, presence.getPresence("people", person));
        presence.clearPresence("people", person);
        seen.after = presence.getPresence("people", person);
        return seen;
      });
    },
    check: function (got) {
      got.forEach(function (seen) {
        assert.deepEqual(seen, {
          before: null, set: { sessionId: 7, mateDm: null }, ended: { sessionId: null, mateDm: null }, after: null,
        });
      });
    },
  },
  {
    name: "presence read from disk is kept per person",
    run: function () {
      var config = require("../lib/config");
      config.ensureConfigDir();
      fs.writeFileSync(path.join(config.CONFIG_DIR, "user-presence.json"),
        JSON.stringify({ saved: { someone: { sessionId: 3, mateDm: null } } }));
      var modulePath = require.resolve("../lib/user-presence");
      delete require.cache[modulePath];
      var presence = require(modulePath);
      return { saved: presence.getPresence("saved", "someone"), others: NAMES.map(function (p) { return presence.getPresence("saved", p); }) };
    },
    check: function (got) {
      assert.deepEqual(Object.assign({}, got.saved), { sessionId: 3, mateDm: null });
      got.others.forEach(function (entry) { assert.equal(entry, null); });
    },
  },
  {
    name: "each workflow file is listed under its name",
    run: function () { return discoverWorkflows(WORKFLOWS, process.env.HOME); },
    check: function (list) {
      assert.deepEqual(list.map(function (w) { return w.name; }).sort(), FOLDERS.slice().sort());
    },
  },
  {
    name: "the lists read in an account's process hold each skill, workflow and agent under its name",
    run: async function () {
      var agents = path.join(WORKFLOWS, ".claude", "agents");
      fs.mkdirSync(agents, { recursive: true });
      FOLDERS.forEach(function (name) { fs.writeFileSync(path.join(agents, name + ".md"), "open\n"); });
      // The account that runs the suite, so the row needs no second one.
      var me = {
        uid: process.getuid(), gid: process.getgid(), user: "person",
        home: process.env.HOME, shell: "/bin/sh", groups: [],
      };
      var who = { info: me, home: me.home };
      var found = await discoveryAs(who, WORKFLOWS);
      return [found.discoverSkillsWithMeta(), found.discoverWorkflows(), await readProjectAgentsAs(who, WORKFLOWS)];
    },
    check: function (lists) {
      lists.forEach(function (list) {
        assert.deepEqual(list.map(function (entry) { return entry.name; }).sort(), FOLDERS.slice().sort());
      });
    },
  },
  {
    name: "each skill an agent reports or a folder holds is listed under its name",
    run: function () {
      return { reported: mergeSkillsWithMeta(FOLDERS, []), found: mergeSkillsWithMeta([], discoverSkillsWithMeta(PROJECT)) };
    },
    check: function (got) {
      [got.reported, got.found].forEach(function (list) {
        assert.deepEqual(list.map(function (s) { return s.name; }).sort(), FOLDERS.slice().sort());
      });
    },
  },
  {
    name: "a Codex adapter offers each skill folder as a command",
    run: async function () {
      var adapter = codexAdapter.createCodexAdapter({ cwd: PROJECT, slug: "listed", binaryProbe: {
        locate: function () { return null; }, fileId: function () { return null; },
      } });
      try {
        return await adapter.init({ runtimeEnv: null });
      } finally {
        await adapter.shutdown();
      }
    },
    check: function (ready) {
      var offered = ready.slashCommands.filter(function (c) { return c.type === "skill"; });
      assert.deepEqual(offered.map(function (c) { return c.name; }).sort(), FOLDERS.slice().sort());
    },
  },
  {
    name: "a Codex turn carries each skill it names",
    run: async function () {
      var server = new StandInAppServer();
      server.started = true;
      var input = null;
      server.send = function (method, params) {
        if (method === "thread/start") return Promise.resolve({ thread: { id: "t1" } });
        if (method === "turn/start") {
          input = params.input;
          setImmediate(function () { server.handler.fn({ method: "turn/completed", params: { threadId: "t1" } }); });
        }
        return Promise.resolve({});
      };
      var handle = codexAdapter._test_createCodexQueryHandle(server, {
        model: "gpt-test", cwd: PROJECT, homeOverride: process.env.HOME, toolPolicy: "allow-all",
      });
      handle.pushMessage(FOLDERS.map(function (name) { return "$" + name; }).join(" "));
      var deadline = Date.now() + 5000;
      while (!input && Date.now() < deadline) await new Promise(function (resolve) { setTimeout(resolve, 5); });
      handle.close();
      return input;
    },
    check: function (input) {
      var named = input.filter(function (i) { return i.type === "skill"; });
      assert.deepEqual(named.map(function (i) { return i.name; }).sort(), FOLDERS.slice().sort());
    },
  },
  {
    name: "a folder icon set from the page is saved under the folder's name",
    run: function () { return saveFolderIcons(FOLDERS); },
    check: function (saved) {
      FOLDERS.forEach(function (name) {
        assert.equal(Object.prototype.hasOwnProperty.call(saved, name), true, name);
        assert.deepEqual(saved[name], { icon: "x" }, name);
      });
    },
  },
  {
    name: "a sign-in code is looked up per address",
    run: function () {
      var smtp = require("../lib/smtp");
      return NAMES.map(function (email) { return smtp.verifyOtp(email, "000000"); });
    },
    check: function (answers) {
      answers.forEach(function (answer) { assert.deepEqual(answer, { valid: false, error: "No code requested" }); });
    },
  },
];

// A real daemon over a home of its own: an administrator signs in, sends
// set_folder_icon for each name, and the settings file is read back.
async function saveFolderIcons(names) {
  var home = makeMigratedHome("clagentic-folders-");
  var projectDir = path.join(home.home, "project");
  fs.mkdirSync(projectDir);
  fs.writeFileSync(path.join(home.consoleDir, "users.json"),
    JSON.stringify({ multiUser: true, setupCode: "FOLDERS1", users: [], invites: [], smtp: null }), { mode: 0o600 });
  var daemon = null;
  var port = null;
  var ws = null;
  try {
    port = await daemonReady.startOnFreePort(async function (p) {
      fs.writeFileSync(home.configFile, JSON.stringify({
        port: p, host: "127.0.0.1", tls: false,
        projects: [{ path: projectDir, slug: "folders", addedAt: Date.now(), visibility: "public" }],
      }), { mode: 0o600 });
      daemon = spawn(process.execPath, [path.join(__dirname, "..", "lib", "daemon.js")], { env: home.env, stdio: ["ignore", "pipe", "pipe"] });
      var log = daemonReady.captureLog(daemon);
      await daemonReady.waitForDaemonListening(daemon, log.getLog, 20000);
      await daemonReady.waitForServer(p, 10000);
      return p;
    }, function () { return daemon; }, 5);
    var body = JSON.stringify({ setupCode: "FOLDERS1", username: "folderadmin", pin: "123456" });
    var setup = await daemonReady.boundedRequest("setup", 10000, {
      hostname: "127.0.0.1", port: port, path: "/auth/setup", method: "POST",
      headers: { "Content-Type": "application/json" }, body: body,
    });
    assert.equal(setup.status, 200, setup.body);
    // The user file is written after the answer.
    await new Promise(function (resolve) { setTimeout(resolve, 200); });
    ws = new WebSocket("ws://127.0.0.1:" + port + "/p/folders/ws", { headers: { Cookie: setup.headers["set-cookie"][0].split(";")[0] } });
    await new Promise(function (resolve, reject) { ws.once("open", resolve); ws.once("error", reject); });
    var answers = 0;
    ws.on("message", function (data) {
      if (JSON.parse(String(data)).type === "set_folder_icon_result") answers++;
    });
    names.forEach(function (name) { ws.send(JSON.stringify({ type: "set_folder_icon", folderName: name, icon: "x" })); });
    var deadline = Date.now() + 10000;
    var saved = {};
    while (Date.now() < deadline) {
      saved = JSON.parse(fs.readFileSync(home.configFile, "utf8")).folderMeta || {};
      if (answers === names.length && Object.keys(saved).length === names.length) break;
      await new Promise(function (resolve) { setTimeout(resolve, 100); });
    }
    return saved;
  } finally {
    if (ws) ws.terminate();
    if (daemon) await daemonReady.killAndWait(daemon);
    fs.rmSync(home.home, { recursive: true, force: true });
  }
}

LISTS.forEach(function (row) {
  test(row.name, async function () {
    var got = await addedToShared(row.run);
    assert.deepEqual(got.added, [], "shared objects are unchanged");
    row.check(got.result);
  });
});
