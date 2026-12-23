"use strict";
// An MCP tool whose input schema cannot be converted is left out and reported,
// never published with an empty parameter list. Covers the in-process listing
// (Codex bridge), the descriptors sent to a worker process, and the worker's
// own rebuild of the schemas.

var test = require("node:test");
var assert = require("node:assert/strict");
var z = require("zod");
var { extractMcpDescriptors, callMcpToolHandler } = require("../lib/sdk-bridge");
var mcpToolSchema = require("../lib/mcp-tool-schema");
var workerMcp = require("../lib/yoke/adapters/worker-mcp-servers");

var sdk = require("@anthropic-ai/claude-agent-sdk");

// A real in-process server from the installed SDK, so the accessor is proved
// against what the SDK builds and not against a copy of its private shape.
// A tool given no schema is registered with an empty one.
function serverWith(tools, handlers) {
  return sdk.createSdkMcpServer({
    name: "test",
    tools: Object.keys(tools).map(function (name) {
      var handler = (handlers && handlers[name]) || function () { return Promise.resolve({ content: [] }); };
      return sdk.tool(name, name + " description", tools[name] ? tools[name].shape : {}, handler);
    }),
  });
}

// A date cannot be represented in JSON schema, so zod refuses to convert it.
var UNCONVERTIBLE = z.object({ when: z.date() });
var CONVERTIBLE = z.object({ query: z.string() });

function captureConsoleError(fn) {
  var real = console.error;
  var lines = [];
  console.error = function () { lines.push(Array.prototype.join.call(arguments, " ")); };
  try { fn(); } finally { console.error = real; }
  return lines;
}

test("the sanity premise: zod really cannot convert the schema used here", function () {
  assert.throws(function () { z.toJSONSchema(UNCONVERTIBLE); });
  assert.doesNotThrow(function () { z.toJSONSchema(CONVERTIBLE); });
});

test("worker descriptors: an unconvertible tool is left out, named, and never given an empty schema", function () {
  var servers = { files: serverWith({ search: CONVERTIBLE, schedule: UNCONVERTIBLE }) };
  var skipped = [];
  var descriptors;
  var logged = captureConsoleError(function () {
    descriptors = extractMcpDescriptors(servers, function (d) { skipped.push(d); });
  });

  assert.equal(descriptors.length, 1);
  assert.deepEqual(descriptors[0].tools.map(function (t) { return t.name; }), ["search"]);
  descriptors[0].tools.forEach(function (t) {
    assert.ok(Object.keys(t.inputSchema.properties || {}).length > 0, t.name + " keeps its parameters");
  });

  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].type, "diagnostic");
  assert.equal(skipped[0].severity, "warning");
  assert.equal(skipped[0].source, "mcp");
  assert.match(skipped[0].message, /files\/schedule/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /files\/schedule/);
});

test("worker descriptors: a server whose every tool is unconvertible contributes nothing", function () {
  var descriptors;
  captureConsoleError(function () {
    descriptors = extractMcpDescriptors({ only: serverWith({ schedule: UNCONVERTIBLE }) }, function () {});
  });
  assert.equal(descriptors, null);
});

test("worker descriptors: a tool declared without any schema takes no parameters and is not a failure", function () {
  var skipped = [];
  var descriptors = extractMcpDescriptors({ s: serverWith({ ping: undefined }) }, function (d) { skipped.push(d); });
  assert.equal(descriptors[0].tools[0].inputSchema.type, "object");
  assert.deepEqual(descriptors[0].tools[0].inputSchema.properties, {});
  assert.deepEqual(mcpToolSchema.convertToolInputSchema(z.toJSONSchema, { description: "d" }), { ok: true, schema: { type: "object", properties: {} } });
  assert.equal(skipped.length, 0);
});

test("worker descriptors: a missing schema converter is reported per tool, not hidden behind empty schemas", function () {
  var skipped = [];
  var descriptors;
  captureConsoleError(function () {
    descriptors = extractMcpDescriptors({ s: serverWith({ search: CONVERTIBLE }) }, function (d) { skipped.push(d); }, null);
  });
  assert.equal(descriptors, null);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].message, /converter is not available/);
});

test("in-process listing (Codex bridge): the same rule, through the shared lister", function () {
  var skipped = [];
  var tools;
  captureConsoleError(function () {
    tools = mcpToolSchema.listServerTools("files", serverWith({ search: CONVERTIBLE, schedule: UNCONVERTIBLE }), z.toJSONSchema, function (d) { skipped.push(d); });
  });
  assert.deepEqual(tools.map(function (t) { return t.name; }), ["search"]);
  assert.equal(skipped.length, 1);
  assert.deepEqual(mcpToolSchema.listServerTools("none", null, z.toJSONSchema, null), []);
});

test("tool table: a server whose SDK private table is gone or changed shape is reported, not silently emptied", function () {
  var field = mcpToolSchema.SDK_TOOL_TABLE_FIELD;
  [
    { instance: {} },
    { instance: { [field]: null } },
    { instance: { [field]: new Map() } },
    { instance: { [field]: [] } },
  ].forEach(function (server) {
    assert.equal(mcpToolSchema.readRegisteredTools(server).ok, false);
    var skipped = [];
    var tools;
    captureConsoleError(function () {
      tools = mcpToolSchema.listServerTools("files", server, z.toJSONSchema, function (d) { skipped.push(d); });
    });
    assert.deepEqual(tools, []);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].source, "mcp");
    assert.match(skipped[0].message, /files was left out because its tools could not be listed/);
  });
});

test("tool table: a plain config without an instance is not an SDK change", function () {
  var skipped = [];
  assert.deepEqual(mcpToolSchema.listServerTools("cfg", { type: "stdio" }, z.toJSONSchema, function (d) { skipped.push(d); }), []);
  assert.equal(skipped.length, 0);
  assert.equal(mcpToolSchema.readRegisteredTools(serverWith({ a: CONVERTIBLE })).ok, true);
});

// One table for the dispatch accessor, run through the real entry point that
// the daemon uses (callMcpToolHandler) against a real SDK server.
test("tool dispatch: the registered handler runs with the args; unknown server or tool rejects with the existing text", async function () {
  var seen = [];
  var servers = {
    files: serverWith({ search: CONVERTIBLE }, { search: function (args) { seen.push(args); return Promise.resolve({ content: [{ type: "text", text: "ran" }] }); } }),
    cfg: { type: "stdio" },
    broken: { instance: { [mcpToolSchema.SDK_TOOL_TABLE_FIELD]: null } },
  };
  var rows = [
    { server: "files", tool: "search", args: { query: "x" }, ok: "ran" },
    { server: "files", tool: "missing", error: /^MCP tool not found: files\/missing$/ },
    { server: "files", tool: "toString", error: /^MCP tool not found: files\/toString$/ },
    { server: "nope", tool: "search", error: /^MCP server not found: nope$/ },
    { server: "cfg", tool: "search", error: /^MCP tool not found: cfg\/search$/ },
    { server: "broken", tool: "search", error: /^MCP tool not found: broken\/search$/ },
  ];
  for (var row of rows) {
    var outcome = await callMcpToolHandler(servers, row.server, row.tool, row.args).then(
      function (r) { return { result: r }; },
      function (e) { return { error: e.message }; }
    );
    if (row.ok) {
      assert.equal(outcome.result.content[0].text, row.ok, row.tool);
      assert.deepEqual(seen, [row.args]);
    } else {
      assert.match(outcome.error, row.error, row.server + "/" + row.tool);
    }
  }
});

// The same accessor behind the Codex bridge's call path in project.js: the
// in-app server (local) and a server the extension offered (remote).
test("tool dispatch through the project: local and remote servers call the handler, an unknown tool rejects", async function (t) {
  var fs = require("fs");
  var os = require("os");
  var path = require("path");
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "ccon-mcpdisp-home-"));
  var cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ccon-mcpdisp-cwd-"));
  var prevHome = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  ["../lib/config", "../lib/sessions", "../lib/utils", "../lib/project"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  // The in-app clay-browser server exists only when the project has an adapter,
  // and the adapter exists only when its agent's CLI is installed on the host.
  // The project builds the same adapter it would on an installed host: the
  // install probe of the preferred agent answers yes, and nothing else is faked.
  var yoke = require("../lib/yoke");
  var vendor = yoke.registry.get(yoke.registry.ids()[0]);
  var realProbe = vendor.probeInstalled;
  vendor.probeInstalled = function () { return true; };
  yoke.invalidateAuthCache();
  var ctx = require("../lib/project").createProjectContext({
    cwd: cwd, slug: "mcp-dispatch", title: "mcp-dispatch", debug: false, currentVersion: "0.0.0",
    onGetProjectMcpServers: function () { return ["srv"]; },
    notificationsModule: { handleNotificationMessage: function () { return false; } },
  });
  t.after(function () {
    vendor.probeInstalled = realProbe;
    yoke.invalidateAuthCache();
    try { ctx.destroy({ reason: "test" }); } catch (e) { /* already destroyed */ }
    if (prevHome === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  var sentToExtension = [];
  var ext = { readyState: 1, send: function (raw) { sentToExtension.push(JSON.parse(raw)); }, on: function () {}, close: function () {} };
  var originalLog = console.log;
  console.log = function () {};
  try {
    ctx.handleMessage(ext, { type: "browser_tab_list", tabs: [{ id: 7, url: "https://example.test/" }] });
    ctx.handleMessage(ext, { type: "mcp_servers_available", hostConnected: true, servers: [{
      name: "srv",
      tools: [{ name: "echo", description: "d", inputSchema: { type: "object", properties: { a: { type: "string" } } } }],
    }] });
    var handler = ctx.getMcpBridgeHandler({ localId: 1 });

    var local = await handler.callTool("clay-browser", "browser_list_tabs", {});
    assert.match(local.content[0].text, /example\.test/, "the local in-app handler ran");
    await assert.rejects(handler.callTool("clay-browser", "no_such_tool", {}), /^Error: Tool not found: clay-browser\/no_such_tool$/);

    var pending = handler.callTool("srv", "echo", { a: "y" });
    await new Promise(function (resolve) { setImmediate(resolve); });
    var call = sentToExtension.find(function (m) { return m.type === "mcp_tool_call"; });
    assert.ok(call, "the remote handler forwarded the call to the extension");
    assert.deepEqual(call.params.arguments, { a: "y" });
    ctx.handleMessage(ext, { type: "mcp_tool_result", callId: call.callId, result: { content: [{ type: "text", text: "remote ok" }] } });
    assert.equal((await pending).content[0].text, "remote ok");
    await assert.rejects(handler.callTool("srv", "no_such_tool", {}), /^Error: Tool not found: srv\/no_such_tool$/);
    await assert.rejects(handler.callTool("nope", "echo", {}), /^Error: Tool not found: nope\/echo$/);
  } finally {
    console.log = originalLog;
  }
});

test("worker rebuild: a descriptor the worker cannot turn into a schema is skipped and reported over IPC, the rest are registered", function () {
  var registered = [];
  var sdk = {
    tool: function (name, description, shape) { registered.push(name); return { name: name, shape: shape }; },
    createSdkMcpServer: function (def) { return { name: def.name, tools: def.tools }; },
  };
  var reported = [];
  var descriptors = [{
    serverName: "files",
    tools: [
      { name: "search", description: "d", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
      // A property that is not a schema object: building its field throws.
      { name: "broken", description: "d", inputSchema: { type: "object", properties: { x: null } } },
    ],
  }];
  var servers;
  captureConsoleError(function () {
    servers = workerMcp.buildMcpServersFromDescriptors(descriptors, sdk, {
      loadZod: function () { return z; },
      createHandler: function () { return function () {}; },
      onSkipped: function (d) { reported.push(d); },
    });
  });
  assert.deepEqual(registered, ["search"]);
  assert.deepEqual(Object.keys(servers), ["files"]);
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /files\/broken/);
});

test("worker rebuild: zod missing in the worker reports every tool instead of silently dropping the server", function () {
  var sdk = { tool: function () { throw new Error("must not register"); }, createSdkMcpServer: function () { throw new Error("no server"); } };
  var reported = [];
  var servers;
  captureConsoleError(function () {
    servers = workerMcp.buildMcpServersFromDescriptors(
      [{ serverName: "s", tools: [{ name: "t", inputSchema: { type: "object", properties: {} } }] }],
      sdk,
      { loadZod: function () { return null; }, createHandler: function () {}, onSkipped: function (d) { reported.push(d); } }
    );
  });
  assert.equal(servers, null);
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /zod could not be loaded/);
});
