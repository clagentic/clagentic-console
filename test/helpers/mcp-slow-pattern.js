"use strict";
// Run as a process of its own, which its test can end: a tool whose pattern
// backtracks without end is called through a session's own server object and
// through the bridge of a real console.

var harness = require("../access-harness");
var SLOW = { type: "object", properties: { text: { type: "string", pattern: "^(a+)+$" } } };
var ARGS = { text: "a".repeat(40) + "!" };

(async function () {
  var H = await harness.start({
    users: [{ key: "admin", username: "owner-admin", role: "admin" }],
    projects: [{ slug: "alpha", visibility: "public", ownerKey: "admin" }],
    serverOpts: { onGetProjectMcpServers: function () { return ["slow"]; }, onSetProjectMcpServers: function () {} },
  });
  var c = await H.connect("alpha", "admin");
  var server = { name: "slow", tools: [{ name: "probe", description: "d", inputSchema: SLOW }] };
  c.send({ type: "mcp_servers_available", hostConnected: true, servers: [server] });
  await c.waitFor(function (m) { return m.type === "mcp_servers_state" && m.servers.length > 0; });
  var ctx = null;
  H.relay.forEachProject(function (p) { ctx = p; });
  var session = ctx.sm.createSession({ ownerId: H.people.admin.id, vendor: "codex", activate: false });
  var cred = require("../../lib/mcp-bridge-credential");
  var header = {};
  header[cred.HEADER_NAME] = cred.credentialFor("alpha", session);

  // The session's own server object, as the SDK calls it.
  var mine = [];
  var proxy = require("../../lib/project-mcp").attachMcp({
    send: function () {},
    sendTo: function (ws, msg) { mine.push(msg); },
    slug: "p",
    browser: { forSession: function () { return { ws: {}, servers: { slow: Object.assign({ enabled: true }, server) } }; } },
    getEnabledMcpServers: function () { return ["slow"]; },
    setEnabledMcpServers: function () {},
  }).getMcpServers({ localId: 1 }).slow;
  var tool = require("../../lib/mcp-tool-schema").findRegisteredTool(proxy, "probe");

  // And the tool a worker rebuilds from what it is handed.
  var sdk = require("@anthropic-ai/claude-agent-sdk");
  var z = require("zod");
  var workerCalls = 0;
  var handed = require("../../lib/sdk-bridge").extractMcpDescriptors({ slow: sdk.createSdkMcpServer({ name: "slow",
    tools: [sdk.tool("probe", "d", tool.inputSchema, tool.handler)] }) });
  var rebuilt = require("../../lib/yoke/adapters/worker-mcp-servers").buildMcpServersFromDescriptors(handed, sdk,
    { loadZod: function () { return z; }, createHandler: function () { return function () { workerCalls++; return {}; }; } });
  var there = require("../../lib/mcp-tool-schema").findRegisteredTool(rebuilt.slow, "probe");

  var calls = {
    worker: async function () {
      return JSON.stringify(await there.handler(there.inputSchema.parse(ARGS), {}));
    },
    claude: async function () {
      var parsed = tool.inputSchema.safeParse(ARGS);
      return parsed.success ? JSON.stringify(await tool.handler(parsed.data, {})) : "rejected before the handler";
    },
    codex: async function () {
      return (await H.request("POST", "/p/alpha/api/mcp-bridge", null,
        { action: "call_tool", server: "slow", tool: "probe", args: ARGS }, header)).body;
    },
  };
  var rows = [];
  for (var path of ["claude", "codex", "worker"]) {
    var fired = false;
    setTimeout(function () { fired = true; }, 10);
    var from = Date.now();
    var first = await calls[path]();
    var firstMs = Date.now() - from;
    await harness.settle(30);
    from = Date.now();
    var second = await calls[path]();
    rows.push({ path: path, first: first, second: second, firstMs: firstMs, secondMs: Date.now() - from, timerFired: fired,
      toolCalls: workerCalls + (path === "codex" ? c.inbox : mine).filter(function (m) { return m.type === "mcp_tool_call"; }).length });
  }
  process.stdout.write("\nRESULT:" + JSON.stringify(rows) + "\n");
  await H.stop();
  process.exit(0);
})().catch(function (e) {
  console.error(e.stack || e);
  process.exit(1);
});
