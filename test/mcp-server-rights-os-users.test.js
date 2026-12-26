"use strict";
// The host's tool servers where each person works under their own Linux
// account: a real server (lib/server.js) in that mode, real sockets, and
// stand-ins for the MCP servers in mcp.json and for Codex's app-server.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var harness = require("./access-harness");
var standIn = require("./helpers/mcp-stand-in");
var codex = require("./helpers/codex-app-server-stand-in");

var H = null;
var startedFile = null;
var writes = [];

test.before(async function () {
  H = await harness.start({
    osUsers: true,
    users: [{ key: "person", username: "person", role: "admin", linuxUser: os.userInfo().username }],
    projects: [{ slug: "alpha", visibility: "public", ownerKey: "person" }],
    serverOpts: {
      onGetProjectMcpServers: function () { return ["stand"]; },
      onSetProjectMcpServers: function (slug) { writes.push(slug); },
    },
    beforeServer: function () {
      startedFile = standIn.writeConfig(["stand"]);
      standIn.standInCodex();
      codex.install();
      // Nothing runs as anyone here, so no file's mode needs opening.
      require("../lib/yoke/adapters/worker-access").prepareWorkerAccess = function () {};
    },
  });
});

test.after(async function () {
  if (H) await H.stop();
});

test("no host server is offered or started for a session", async function () {
  var c = await H.connect("alpha", "person");
  assert.equal(c.ok, true);
  await c.waitFor(function (m) { return m.type === "mcp_servers_state"; });
  c.send({ type: "get_vendor_models", vendor: "codex" });
  await c.waitFor(function (m) { return m.type === "model_info" && m.vendor === "codex"; });
  await harness.settle(1000);

  assert.equal(fs.existsSync(startedFile), false, "none was started");
  assert.deepEqual(codex.hostServers(), [], "Codex is handed none");
  var states = c.inbox.filter(function (m) { return m.type === "mcp_servers_state"; });
  assert.deepEqual(states.flatMap(function (m) { return m.servers; }), [], "the panel lists none");
  assert.equal(states[states.length - 1].hostServersNotOffered, true, "and is told why");
  assert.deepEqual(writes, [], "nothing is switched by itself");

  // A browser's server of the same name is the person's own, and stays.
  var from = c.inbox.length;
  c.send({ type: "mcp_servers_available", hostConnected: true, servers: [{ name: "stand", tools: [{ name: "mine", inputSchema: { type: "object", properties: {} } }] }] });
  c.send({ type: "mcp_toggle_server", name: "stand", enabled: true });
  var after = await c.waitFor(function (m) { return c.inbox.indexOf(m) >= from && m.type === "mcp_servers_state" && m.servers.length > 0; });
  assert.deepEqual(after.servers.map(function (s) { return [s.name, s.source]; }), [["stand", "remote"]]);
});
