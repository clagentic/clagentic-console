"use strict";
// Who uses the host's tool servers: a real server (lib/server.js), real
// sockets, and stand-ins for the MCP servers in mcp.json.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var standIn = require("./helpers/mcp-stand-in");

var H = null;
var enabled = Object.create(null); // slug -> the project's switched-on servers
var writes = [];

test.before(async function () {
  H = await harness.start({
    users: [
      { key: "admin", username: "owner-admin", role: "admin" },
      { key: "member", username: "member" },
      { key: "setter", username: "setter", permissions: { projectSettings: true } },
    ],
    projects: [{ slug: "alpha", visibility: "public", ownerKey: "admin" }],
    serverOpts: {
      onGetProjectMcpServers: function (slug) { return (enabled[slug] || []).slice(); },
      onSetProjectMcpServers: function (slug, list) { writes.push(slug); enabled[slug] = list.slice(); },
    },
    beforeServer: function () { standIn.writeConfig(["stand"]); },
  });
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
