// Stand-ins and steps for the tests of which browser a session reaches. The
// agents record what they are started with; the browser extension answers each
// command with its own name. Require access-harness first.

"use strict";

var harness = require("../access-harness");

var claudeQueries = [];
var codexServers = [];
var threadLog = [];     // every thread call of every app-server, as they come
var threadSeq = 0;
function fakeClaudeQuery(queryOpts) {
  var done = null;
  var finished = new Promise(function (resolve) { done = resolve; });
  var pushed = [];
  var pictures = [];
  claudeQueries.push({ opts: queryOpts, pushed: pushed, pictures: pictures });
  return {
    pushMessage: function (text, images) { pushed.push(text); (images || []).forEach(function (i) { pictures.push(i); }); },
    endInput: function () {},
    abort: function () { done(); },
    close: function () { done(); },
    [Symbol.asyncIterator]: function () {
      return { next: function () { return finished.then(function () { return { done: true }; }); } };
    },
  };
}

function FakeAppServer(executablePath, opts) {
  this.opts = opts || {};
  this.resolution = { path: "/opt/stand-in/codex", version: "0.162.1", source: "path" };
  this.started = false;
  codexServers.push(this);
}
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () { this.started = false; };
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.respond = function () {};
FakeAppServer.prototype.send = function (method, params) {
  if (method.indexOf("thread/") === 0) threadLog.push({ method: method, params: params, server: this });
  if (method === "initialize") return Promise.resolve({ userAgent: "clagentic-console/0.162.1 (test) test" });
  if (method === "model/list") return Promise.resolve({ data: [{ model: "m", displayName: "M", isDefault: true }] });
  if (method === "skills/list") return Promise.resolve({ data: [] });
  if (method === "thread/start" || method === "thread/fork") return Promise.resolve({ thread: { id: "thread-" + (++threadSeq), turns: [{ id: "turn-1" }] } });
  if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId } });
  return Promise.resolve({});
};
FakeAppServer.prototype.addEventHandler = function () { return {}; };
FakeAppServer.prototype.removeEventHandler = function () {};
FakeAppServer.prototype.updateHandlerThreadId = function () {};

// While `loading`, the adapter cannot make a tool server yet, as when the
// agent library has not finished loading.
var toolLibrary = { loading: false };

function standIns() {
  var yoke = require("../../lib/yoke");
  yoke.registry.ids().forEach(function (id) {
    yoke.registry.get(id).probeInstalled = function () { return true; };
  });
  yoke.invalidateAuthCache();
  var claude = require("../../lib/yoke/adapters/claude");
  var realCreate = claude.createClaudeAdapter;
  claude.createClaudeAdapter = function (opts) {
    var adapter = realCreate(opts);
    var createToolServer = adapter.createToolServer;
    adapter.createToolServer = function (def) { return toolLibrary.loading ? null : createToolServer.call(adapter, def); };
    adapter.init = function () { return Promise.resolve({ models: [], skills: [], slashCommands: [], capabilities: {} }); };
    adapter.supportedModels = function () { return Promise.resolve([]); };
    adapter.createQuery = function (queryOpts) { return Promise.resolve(fakeClaudeQuery(queryOpts)); };
    return adapter;
  };
  require("../../lib/yoke/codex-app-server").CodexAppServer = FakeAppServer;
}

function contextOf(server, slug) {
  var found = null;
  server.relay.forEachProject(function (ctx, s) { if (s === slug) found = ctx; });
  return found;
}

// A connection that reports a browser: one tab, and one tool server of the same name in every browser.
async function browser(server, slug, userKey, name, tabId) {
  var c = await server.connect(slug, userKey);
  c.commands = [];
  c.ws.on("message", function (raw) {
    var msg = JSON.parse(raw.toString());
    if (msg.type === "extension_command") {
      c.commands.push(msg.command);
      c.send({ type: "extension_result", requestId: msg.requestId, result: { id: name, text: "page of " + name, value: name } });
    }
    if (msg.type === "mcp_tool_call") {
      c.commands.push("tool:" + msg.server);
      c.send({ type: "mcp_tool_result", callId: msg.callId, result: { content: [{ type: "text", text: "tool of " + name }] } });
    }
  });
  c.send({ type: "browser_tab_list", tabs: [{ id: tabId || 7, url: "https://" + name + ".example.test/", title: name }] });
  c.send({ type: "mcp_servers_available", hostConnected: true, servers: [
    { name: "srv", tools: [{ name: "echo", description: name, inputSchema: { type: "object", properties: {} } }] },
  ] });
  await harness.settle(120);
  return c;
}

function openSession(server, slug, ownerKey, vendor) {
  var ctx = contextOf(server, slug);
  return ctx.sm.createSession({ vendor: vendor, ownerId: ownerKey ? server.people[ownerKey].id : null, activate: false });
}

// `limit` is how long to wait, in milliseconds.
async function until(read, limit) {
  for (var i = 0; i < (limit || 2000) / 20; i++) {
    var value = read();
    if (value) return value;
    await harness.settle(20);
  }
  throw new Error("the awaited state never came");
}

async function claudeTurn(server, slug, session) {
  var before = claudeQueries.length;
  await contextOf(server, slug).sdk.startQuery(session, "go", undefined, null, "human");
  return (await until(function () { return claudeQueries.length > before && claudeQueries[before]; })).opts;
}

// The config a thread call named for the conversation, and the credential in it.
function credentialOf(call) {
  var config = (call && call.params && call.params.config) || {};
  var entry = config["mcp_servers.clay-tools"];
  return (entry && entry.env && entry.env.CLAGENTIC_CONSOLE_MCP_BRIDGE_TOKEN) || null;
}

function threadCalls(method) {
  return threadLog.filter(function (c) { return c.method === method; });
}

async function codexTurn(server, slug, session) {
  var method = session.cliSessionId ? "thread/resume" : "thread/start";
  var before = threadCalls(method).length;
  var startedId = session.cliSessionId;
  await contextOf(server, slug).sdk.startQuery(session, "go", undefined, null, "human");
  var call = await until(function () { return threadCalls(method)[before]; });
  return { call: call, threadId: startedId, credential: credentialOf(call), server: call.server };
}

async function bridge(server, slug, credential, body) {
  var res = await server.request("POST", "/p/" + slug + "/api/mcp-bridge", null, body,
    { "x-clagentic-console-mcp-bridge-token": credential || "none" });
  var parsed = {};
  try { parsed = JSON.parse(res.body); } catch (e) { parsed = { raw: res.body }; }
  return { status: res.status, body: parsed };
}

async function bridgeNames(server, slug, credential) {
  var res = await bridge(server, slug, credential, { action: "list_tools" });
  return (res.body.tools || []).map(function (t) { return t.server + "/" + t.name; });
}

async function callTool(queryOpts, server, tool, args) {
  var registry = require("../../lib/mcp-tool-schema");
  var entry = queryOpts.toolServers && queryOpts.toolServers[server] && registry.findRegisteredTool(queryOpts.toolServers[server], tool);
  var direct = entry ? await entry.handler(args || {}, {}).then(text, message) : "not offered";
  var relayed = await queryOpts.callMcpTool(server, tool, args || {}).then(text, message);
  return { direct: direct, relayed: relayed };
}
function text(result) { return result.content[0].text; }
function message(error) { return error.message; }

module.exports = {
  standIns: standIns,
  toolLibrary: toolLibrary,
  claudeQueries: claudeQueries,
  codexServers: codexServers,
  contextOf: contextOf,
  browser: browser,
  openSession: openSession,
  until: until,
  claudeTurn: claudeTurn,
  credentialOf: credentialOf,
  threadCalls: threadCalls,
  codexTurn: codexTurn,
  bridge: bridge,
  bridgeNames: bridgeNames,
  callTool: callTool,
};
