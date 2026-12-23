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
var { attachHTTP } = require("../lib/project-http");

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

function route(method, url, body) {
  var routes = attachHTTP({
    cwd: PROJECT, slug: "listed", sm: { sessions: new Map() },
    getOsUserInfoForReq: function () { return null; },
  });
  var req = new EventEmitter();
  req.method = method;
  req._clagenticAdmit = function () { return { user: null }; };
  return new Promise(function (resolve) {
    routes.handleHTTP(req, {
      writeHead: function () {},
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
    name: "a skill update check answers for each name it is asked about",
    run: function () {
      return route("POST", "/api/check-skill-updates", {
        skills: FOLDERS.map(function (name) { return { name: name, url: "none", scope: "project" }; }),
      });
    },
    check: function (answer) {
      assert.deepEqual(answer.results, FOLDERS.map(function (name) {
        return { name: name, installed: true, installedVersion: "1.0.0", remoteVersion: "", status: "ok" };
      }));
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

LISTS.forEach(function (row) {
  test(row.name, async function () {
    var got = await addedToShared(row.run);
    assert.deepEqual(got.added, [], "shared objects are unchanged");
    row.check(got.result);
  });
});
