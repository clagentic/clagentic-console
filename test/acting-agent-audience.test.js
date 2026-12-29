// Who a session's actor and chain are sent to: the pages that have it open and
// may open it, and nobody else. A real server, two people of one project, real
// sockets, a real session start with a provider module; the agent is a stand-in.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var harness = require("./access-harness");
var { standIns, contextOf, openSession, until, claudeTurn } = require("./helpers/session-browser");

var scratch = fs.mkdtempSync(path.join(os.tmpdir(), "actor-audience-"));
var modulePath = path.join(scratch, "provider.js");
fs.writeFileSync(modulePath, [
  "module.exports = { name: 'sample-provider', obtainSession: function (definition, origin, rt, ctx) {",
  "  var out = ctx.allocateDir();",
  "  var claims = { cia: 1, dir: out, exp: Math.floor(Date.now() / 1000) + 600, grade: 'workload', origin: 'human', sub: 'human:sample-person', act: { sub: 'agent:lead-agent' } };",
  "  var part = function (o) { return Buffer.from(JSON.stringify(o)).toString('base64url'); };",
  "  return { dir: out, assertion: part({ alg: 'EdDSA' }) + '.' + part(claims) + '.c2lnbmF0dXJl' };",
  "} };",
].join("\n"));

var H = null;
var realLog = console.log;

test.before(async function () {
  console.log = function () {};
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }, { key: "bob", username: "bob" }],
    projects: [{ slug: "pub", visibility: "public", ownerKey: "alice" }],
    beforeServer: standIns,
    serverOpts: { onGetDaemonConfig: function () { return { identity: { provider_module: modulePath, spawn_root: path.join(scratch, "spawn") } }; } },
  });
});

test.after(async function () {
  console.log = realLog;
  if (H) await H.stop();
});

function names(inbox) {
  return inbox.filter(function (m) { return /sample-person|lead-agent/.test(JSON.stringify(m)); });
}

test("the actor and chain reach the pages that may open the session, however it is shown, and no other", async function () {
  var sm = contextOf(H, "pub").sm;
  var mine = openSession(H, "pub", "alice", "claude");
  sm.setSessionVisibility(mine.localId, "private");
  var alice = await H.connect("pub", "alice");
  var bob = await H.connect("pub", "bob");
  alice.send({ type: "switch_session", id: mine.localId });
  await alice.waitFor(function (m) { return m.type === "session_switched" && m.id === mine.localId; });
  bob.send({ type: "switch_session", id: mine.localId });
  await harness.settle(120);

  function told(page) { return page.inbox.filter(function (m) { return m.type === "session_identity" && m.actor; }); }
  // Already open when the query starts.
  await claudeTurn(H, "pub", mine);
  await until(function () { return told(alice).length === 1; });
  assert.equal(told(alice)[0].id, mine.localId);
  assert.equal(told(alice)[0].actor.actor, "agent:lead-agent");
  assert.equal(told(alice)[0].actor.onBehalfOf, "human:sample-person");

  // Opened again, reconnected, and switched by the server with no target page.
  alice.send({ type: "switch_session", id: mine.localId });
  await until(function () { return told(alice).length === 2; });
  var again = await H.connect("pub", "alice");
  await until(function () { return told(again).length === 1; });
  var bobBefore = bob.inbox.length;
  sm.switchSession(mine.localId, null);
  await until(function () { return told(alice).length === 3; });
  await harness.settle(120);
  assert.ok(bob.inbox.slice(bobBefore).some(function (m) { return m.type === "session_switched"; }), "the server's switch did reach the other person's page");

  assert.deepEqual(names(bob.inbox), [], "no message to the person who may not open it holds a name of the chain");
  [alice, bob, again].forEach(function (page) {
    var listed = page.inbox.filter(function (m) { return m.type === "session_list" || m.type === "session_switched"; });
    assert.ok(listed.length > 0);
    assert.deepEqual(names(listed), [], "session_list and session_switched hold none for anybody");
  });
});
