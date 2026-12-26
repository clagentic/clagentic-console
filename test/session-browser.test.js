// A session reaches the browser of its own person, and the tool bridge of Codex
// knows which session asks. A real server, real sockets and real sessions: the
// agents are stand-ins that record what they are started with, and the browser
// extension is a stand-in that answers each command with its own name.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var values = require("./helpers/outside-values");
var { createProjectBrowser } = require("../lib/project-browser");
var {
  standIns, toolLibrary, codexServers, contextOf, browser, openSession, until, claudeTurn,
  credentialOf, threadCalls, codexTurn, bridge, bridgeNames, callTool,
} = require("./helpers/session-browser");

var H = null;
var logged = [];
var ANY_NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "plain"];
function text(result) { return result.content[0].text; }
function message(error) { return error.message; }
var realLog = console.log;

test.before(async function () {
  console.log = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  // Every row below runs on projects set up while the agent library was still
  // loading: the browser tools are made when a session asks, not then.
  toolLibrary.loading = true;
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }, { key: "bob", username: "bob" }, { key: "carol", username: "carol" }],
    projects: [
      { slug: "pub", visibility: "public", ownerKey: "alice" },
      { slug: "priv", visibility: "private", ownerKey: "alice", allowedKeys: ["bob"] },
      { slug: "other", visibility: "public", ownerKey: "alice" },
    ],
    beforeServer: standIns,
    serverOpts: {
      onGetProjectMcpServers: function () { return ["srv"].concat(ANY_NAMES); },
    },
  });
  toolLibrary.loading = false;
});

test.after(async function () {
  console.log = realLog;
  if (H) await H.stop();
});

var SERVERS = [
  { server: "clay-browser", tool: "browser_read_page", args: { tabId: 7 } },
  { server: "srv", tool: "echo", args: {} },
];

test("a session is offered no browser of another person, for Claude in process, through a worker and for Codex", async function () {
  var alice = await browser(H, "pub", "alice", "alice");
  var queryOpts = await claudeTurn(H, "pub", openSession(H, "pub", "bob", "claude"));
  var codex = await codexTurn(H, "pub", openSession(H, "pub", "bob", "codex"));
  assert.deepEqual(Object.keys(queryOpts.toolServers || {}), [], "Claude is offered nothing");
  assert.deepEqual(await bridgeNames(H, "pub", codex.credential), [], "Codex is listed nothing");
  for (var row of SERVERS) {
    var outcome = await callTool(queryOpts, row.server, row.tool, row.args);
    assert.equal(outcome.direct, "not offered", row.server);
    assert.match(outcome.relayed, /not found/, row.server);
    var answer = await bridge(H, "pub", codex.credential, { action: "call_tool", server: row.server, tool: row.tool, args: row.args });
    assert.match(String(answer.body.error), /No browser is connected|Browser extension not connected/, row.server);
  }
  var enabled = { mcpServer: { source: "sdk", name: "srv" } };
  var own = await claudeTurn(H, "pub", openSession(H, "pub", "alice", "claude"));
  assert.equal((await own.canUseTool("mcp__srv__echo", {}, enabled)).behavior, "allow", "approved by itself for its own person");
  var asked = queryOpts.canUseTool("mcp__srv__echo", {}, enabled).then(function () { return "answered"; });
  assert.equal(await Promise.race([asked, harness.settle(150).then(function () { return "asks"; })]), "asks", "and asked about for anyone else");
  assert.deepEqual(alice.commands, [], "nothing was sent to the other person's browser");
  alice.ws.close();
  await harness.settle(100);
});

test("two people with a browser each reach their own only, at the same time", async function () {
  var alice = await browser(H, "pub", "alice", "alice");
  var bob = await browser(H, "pub", "bob", "bob");
  var rows = [{ key: "alice", own: alice }, { key: "bob", own: bob }];
  for (var person of rows) {
    person.query = await claudeTurn(H, "pub", openSession(H, "pub", person.key, "claude"));
    person.codex = await codexTurn(H, "pub", openSession(H, "pub", person.key, "codex"));
  }
  await Promise.all(rows.map(async function (p) {
    var read = await callTool(p.query, "clay-browser", "browser_read_page", { tabId: 7 });
    assert.deepEqual(read, { direct: "page of " + p.key, relayed: "page of " + p.key });
    var tabs = await callTool(p.query, "clay-browser", "browser_list_tabs", {});
    assert.match(tabs.direct, new RegExp(p.key + "\\.example"));
    assert.equal((await callTool(p.query, "srv", "echo", {})).relayed, "tool of " + p.key);
    var viaBridge = await bridge(H, "pub", p.codex.credential, { action: "call_tool", server: "clay-browser", tool: "browser_read_page", args: { tabId: 7 } });
    assert.equal(viaBridge.body.result && viaBridge.body.result.content[0].text, "page of " + p.key);
  }));
  alice.ws.close();
  bob.ws.close();
  await harness.settle(100);
});

test("watch and unwatch change the session that asked, and a tab goes with a message only from the sender's own browser", async function () {
  var alice = await browser(H, "pub", "alice", "alice");
  var bob = await browser(H, "pub", "bob", "bob");
  var session = openSession(H, "pub", "alice", "claude");
  var others = openSession(H, "pub", "bob", "claude");
  bob.send({ type: "switch_session", id: others.localId });
  await harness.settle(100);
  var query = await claudeTurn(H, "pub", session);
  var file = function (s) { return path.join(H.home, "console", "context-sources", "pub--" + s.localId + ".json"); };
  var active = function (s) { try { return JSON.parse(fs.readFileSync(file(s), "utf8")).active; } catch (e) { return []; } };
  await callTool(query, "clay-browser", "browser_watch_tab", { tabId: 7 });
  assert.deepEqual(active(session), ["tab:7"]);
  assert.deepEqual(active(others), [], "another person's session is untouched");

  async function send(from) {
    var alicesBefore = alice.commands.length;
    var bobsBefore = bob.commands.length;
    from.send({ type: "switch_session", id: session.localId });
    await harness.settle(80);
    session.isProcessing = false;
    from.send({ type: "message", text: "look" });
    await harness.settle(250);
    return { alice: alice.commands.length > alicesBefore, bob: bob.commands.length > bobsBefore };
  }
  var byAlice = await send(alice);
  assert.deepEqual([byAlice.alice, byAlice.bob], [true, false], "the sender who added it");
  var byBob = await send(bob);
  assert.deepEqual([byBob.alice, byBob.bob], [false, false], "a sender who did not add it, though the number is open there too");
  await callTool(query, "clay-browser", "browser_unwatch_tab", { tabId: 7 });
  assert.deepEqual(active(session), []);
  fs.writeFileSync(file(session), JSON.stringify({ active: ["tab:7"] }));
  var unrecorded = await send(alice);
  assert.deepEqual([unrecorded.alice, unrecorded.bob], [false, false], "an entry that does not say who added it");
  bob.send({ type: "switch_session", id: session.localId });
  await harness.settle(80);
  bob.send({ type: "context_sources_save", active: ["tab:7"] });
  await harness.settle(80);
  var keptByBob = await send(alice);
  assert.equal(keptByBob.alice, false, "saving a list again does not take over an entry");
  alice.send({ type: "switch_session", id: session.localId });
  await harness.settle(80);
  alice.send({ type: "context_sources_save", active: [] });
  alice.send({ type: "context_sources_save", active: ["tab:7"] });
  await harness.settle(80);
  assert.equal((await send(alice)).alice, true, "one the sender added on the page");
  alice.ws.close();
  bob.ws.close();
  await harness.settle(100);
});

test("a session without an owner has no browser on a console with several people", async function () {
  var alice = await browser(H, "pub", "alice", "alice");
  var queryOpts = await claudeTurn(H, "pub", openSession(H, "pub", null, "claude"));
  var codex = await codexTurn(H, "pub", openSession(H, "pub", null, "codex"));
  assert.deepEqual(Object.keys(queryOpts.toolServers || {}), []);
  assert.deepEqual(await bridgeNames(H, "pub", codex.credential), []);
  assert.deepEqual(alice.commands, []);
  alice.ws.close();
  await harness.settle(100);
});

test("what a connection reports changes nothing for another person", async function () {
  var alice = await browser(H, "pub", "alice", "alice");
  var session = openSession(H, "pub", "alice", "claude");
  var bob = await browser(H, "pub", "bob", "bob");
  var states = alice.inbox.filter(function (m) { return m.type === "mcp_servers_state"; });
  var bobsId = "abcdefghijklmnopabcdefghijklmnop";
  bob.send({ type: "browser_tab_list", extensionId: bobsId, tabs: [{ id: 9, url: "https://bob.example.test/", title: "bob" }] });
  bob.send({ type: "mcp_servers_available", hostConnected: true, servers: [{ name: "bobs-own", tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] }] });
  await harness.settle(200);
  var later = alice.inbox.filter(function (m) { return m.type === "mcp_servers_state"; }).slice(states.length);
  later.forEach(function (m) {
    assert.equal(m.servers.filter(function (s) { return s.name === "bobs-own"; }).length, 0);
    assert.notEqual(m.extensionId, bobsId);
  });
  var query = await claudeTurn(H, "pub", session);
  assert.equal((await callTool(query, "clay-browser", "browser_read_page", { tabId: 7 })).direct, "page of alice");
  assert.match((await callTool(query, "clay-browser", "browser_list_tabs", {})).direct, /alice\.example/);
  assert.doesNotMatch((await callTool(query, "clay-browser", "browser_list_tabs", {})).direct, /bob\.example/);
  assert.equal((await callTool(query, "srv", "echo", {})).direct, "tool of alice");
  assert.deepEqual(bob.commands, []);
  alice.ws.close();
  bob.ws.close();
  await harness.settle(100);
});

test("an extension id is kept when it has the form Chrome gives, and the tabs are kept either way", async function () {
  var carol = await browser(H, "pub", "carol", "carol");
  var query = await claudeTurn(H, "pub", openSession(H, "pub", "carol", "claude"));
  var good = "ponmlkjihgfedcbaponmlkjihgfedcba";
  var rows = [
    { name: "too short", sent: "abcdefgh", kept: null },
    { name: "a letter past p", sent: "q".repeat(32), kept: null },
    { name: "more behind it", sent: good + values.QUOTE + values.IMAGE, kept: null },
    { name: "not a string", sent: [good], kept: null },
    { name: "the form Chrome gives", sent: good, kept: good },
    { name: "another form after a good one", sent: "abcdefgh", kept: good },
  ];
  var n = 0;
  for (var row of rows) {
    var seen = carol.inbox.filter(function (m) { return m.type === "mcp_servers_state"; }).length;
    var title = "tab " + (n++);
    carol.send({ type: "browser_tab_list", extensionId: row.sent, tabs: [{ id: 7, url: "https://carol.example.test/", title: title }] });
    carol.send({ type: "mcp_servers_available", hostConnected: true, servers: [] });
    await harness.settle(120);
    var states = carol.inbox.filter(function (m) { return m.type === "mcp_servers_state"; }).slice(seen);
    assert.ok(states.length, row.name);
    states.forEach(function (m) { assert.equal(m.extensionId, row.kept, row.name); });
    assert.match((await callTool(query, "clay-browser", "browser_list_tabs", {})).direct, new RegExp(title), row.name);
  }
  carol.ws.close();
  await harness.settle(100);
});

test("the last of a person's browsers is used, then the other one, then none", async function () {
  var first = await browser(H, "pub", "alice", "first");
  var second = await browser(H, "pub", "alice", "second");
  var query = await claudeTurn(H, "pub", openSession(H, "pub", "alice", "claude"));
  var rows = [
    { close: null, expect: "page of second" },
    { close: second, expect: "page of first" },
    { close: first, expect: "Browser extension not connected" },
  ];
  for (var row of rows) {
    if (row.close) { row.close.ws.close(); await harness.settle(150); }
    var read = await callTool(query, "clay-browser", "browser_read_page", { tabId: 7 });
    assert.deepEqual(read, { direct: row.expect, relayed: row.expect });
  }
});

test("a connection asked about while it closes is still announced when its close arrives", async function () {
  var ctx = contextOf(H, "pub");
  async function offering(name) {
    var c = await H.connect("pub", "alice");
    c.send({ type: "browser_tab_list", tabs: [{ id: 7, url: "https://" + name + ".example.test/" }] });
    c.send({ type: "mcp_servers_available", hostConnected: true, servers: [{ name: name, tools: [] }] });
    await harness.settle(120);
    return c;
  }
  var first = await offering("of-first");
  var second = await offering("of-second");
  var closing = Array.from(ctx.clients).pop();
  Object.defineProperty(closing, "readyState", { configurable: true, get: function () { return 2; } });
  await claudeTurn(H, "pub", openSession(H, "pub", "alice", "claude"));
  delete closing.readyState;
  var seen = first.inbox.length;
  second.ws.close();
  await harness.settle(200);
  var states = first.inbox.slice(seen).filter(function (m) { return m.type === "mcp_servers_state"; });
  assert.ok(states.length > 0, "the other connection is told");
  assert.deepEqual(states.pop().servers.map(function (s) { return s.name; }), ["of-first"]);
  first.ws.close();
  await harness.settle(100);
});

test("a report of a closed connection is gone after the next connection reports, that of a closing one is not", function () {
  var announced = 0;
  var browsers = createProjectBrowser({
    isMultiUser: function () { return false; },
    getAllUsers: function () { return []; },
    onChange: function () { announced++; },
  });
  var closed = { readyState: 1 };
  var closing = { readyState: 1 };
  browsers.reportTabs(closed, []);
  browsers.reportTabs(closing, []);
  closed.readyState = 3;
  closing.readyState = 2;
  browsers.reportTabs({ readyState: 1 }, []);
  var before = announced;
  browsers.drop(closed);
  assert.equal(announced, before, "the closed one is gone already");
  browsers.drop(closing);
  assert.equal(announced, before + 1, "the closing one waits for its close");
});

test("closing a connection rejects the calls that wait on it, and only those", async function () {
  async function silent(userKey) {
    var c = await H.connect("pub", userKey);
    c.send({ type: "browser_tab_list", tabs: [{ id: 7, url: "https://" + userKey + ".example.test/" }] });
    await harness.settle(100);
    return c;
  }
  var alice = await silent("alice");
  var bob = await silent("bob");
  var settled = {};
  for (var key of ["alice", "bob"]) {
    var query = await claudeTurn(H, "pub", openSession(H, "pub", key, "claude"));
    query.callMcpTool("clay-browser", "browser_read_page", { tabId: 7 }).then(text, message).then(function (k, outcome) {
      settled[k] = outcome;
    }.bind(null, key));
    await (key === "alice" ? alice : bob).waitFor(function (m) { return m.type === "extension_command"; });
  }
  alice.ws.close();
  await harness.settle(200);
  assert.deepEqual(settled, { alice: "Browser extension disconnected" });
  bob.ws.close();
  await harness.settle(200);
});

test("a Codex conversation is given the credential of its session at start, resume and fork, and nowhere else", async function () {
  var alice = await browser(H, "pub", "alice", "alice");
  var ctx = contextOf(H, "pub");
  var session = openSession(H, "pub", "alice", "codex");
  var started = await codexTurn(H, "pub", session);
  assert.ok(credentialOf(started.call), "thread/start names it");
  var process_ = started.server.opts;
  assert.equal(process_.secretEnv, undefined);
  assert.equal(((process_.config || {}).mcp_servers || {})["clay-tools"], undefined, "the process-wide config names no bridge");

  session.cliSessionId = "thread-kept";
  session.queryInstance.abort();
  await harness.settle(100);
  session.queryInstance = null;
  var resumed = await codexTurn(H, "pub", session);
  assert.equal(credentialOf(resumed.call), credentialOf(started.call), "the same for as long as the session lives");

  var owner = await H.connect("pub", "alice");
  session.messageUUIDs = [{ uuid: "u1", type: "user", turnId: "turn-1", historyIndex: 0 }];
  session.history = [{ type: "message_uuid", uuid: "u1", messageType: "user", turnId: "turn-1" }];
  owner.send({ type: "switch_session", id: session.localId });
  await harness.settle(100);
  var before = threadCalls("thread/fork").length;
  owner.send({ type: "fork_session", uuid: "u1" });
  var fork = await until(function () { return threadCalls("thread/fork")[before]; });
  var copy = await until(function () {
    var found = null;
    ctx.sm.sessions.forEach(function (s) { if (s !== session && /\(fork\)$/.test(s.title || "")) found = s; });
    return found;
  });
  assert.ok(credentialOf(fork), "thread/fork names it");
  assert.notEqual(credentialOf(fork), credentialOf(started.call), "a credential of its own");
  assert.deepEqual(await bridgeNames(H, "pub", credentialOf(fork)).then(function (n) { return n.indexOf("clay-browser/browser_list_tabs") !== -1; }), true);
  var again = await codexTurn(H, "pub", copy);
  assert.equal(credentialOf(again.call), credentialOf(fork), "the copy keeps it");

  var all = logged.join("\n") + JSON.stringify(codexServers.map(function (s) { return s.opts; }));
  [started.call, fork].forEach(function (call) {
    assert.equal(all.indexOf(credentialOf(call)), -1, "in no log and no process option");
  });
  alice.ws.close();
  owner.ws.close();
  await harness.settle(100);
});

test("a credential is refused when its session is gone, its person may not open the project, or it is of another project", async function () {
  var ctx = contextOf(H, "priv");
  var session = openSession(H, "priv", "bob", "codex");
  var own = (await codexTurn(H, "priv", session)).credential;
  // No turn starts for a person without access, so this one is given directly.
  var carols = require("../lib/mcp-bridge-credential").credentialFor("priv", openSession(H, "priv", "carol", "codex"));
  var gone = openSession(H, "priv", "alice", "codex");
  var goneCredential = (await codexTurn(H, "priv", gone)).credential;
  ctx.sm.deleteSessionQuiet(gone.localId);
  var rows = [
    { name: "the session's own", slug: "priv", credential: own, status: 200 },
    { name: "a person who may not open the project", slug: "priv", credential: carols, status: 401 },
    { name: "a session that is gone", slug: "priv", credential: goneCredential, status: 401 },
    { name: "another project", slug: "other", credential: own, status: 401 },
    { name: "made up", slug: "priv", credential: "0".repeat(64), status: 401 },
  ];
  for (var row of rows) {
    var res = await bridge(H, row.slug, row.credential, { action: "list_tools" });
    assert.equal(res.status, row.status, row.name);
  }
});

test("the Codex bridge leaves to Codex only the tool servers this machine runs itself", async function () {
  var config = require("../lib/config");
  var file = path.join(config.CONFIG_DIR, "mcp.json");
  fs.mkdirSync(config.CONFIG_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { constructor: { command: process.execPath, args: ["-e", ""] } } }));
  var alice = await browser(H, "pub", "alice", "alice");
  try {
    alice.send({ type: "mcp_servers_available", hostConnected: true, servers: ANY_NAMES.map(function (name) {
      return { name: name, tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] };
    }) });
    await harness.settle(120);
    var credential = (await codexTurn(H, "pub", openSession(H, "pub", "alice", "codex"))).credential;
    var offered = (await bridgeNames(H, "pub", credential)).filter(function (n) { return n.indexOf("clay-browser/") !== 0; });
    assert.deepEqual(offered.sort(), ANY_NAMES.filter(function (n) { return n !== "constructor"; })
      .map(function (n) { return n + "/echo"; }).sort());
  } finally {
    fs.rmSync(file);
    alice.ws.close();
    await harness.settle(100);
  }
});

var UNFIT = [
  { name: "a field missing", args: {} },
  { name: "a field of a wrong kind", args: { tabId: "seven" } },
  { name: "no arguments at all", args: undefined },
  { name: "a required field that is null", args: { tabId: null } },
];

var NULLED = [
  { tool: "browser_read_page", args: { tabId: 7, selector: null }, sends: "tab_page_text" },
  { tool: "browser_dom", args: { tabId: 7, selector: null, depth: null }, sends: "tab_evaluate" },
];

test("a call of a browser tool that does not fit its parameters ends in an error and sends nothing", async function (t) {
  var alice = await browser(H, "pub", "alice", "alice");
  var credential = (await codexTurn(H, "pub", openSession(H, "pub", "alice", "codex"))).credential;
  function call(args) {
    return bridge(H, "pub", credential, { action: "call_tool", server: "clay-browser", tool: "browser_read_page", args: args });
  }
  for (var row of UNFIT) {
    await t.test(row.name, async function () {
      var before = alice.commands.length;
      var result = (await call(row.args)).body.result;
      assert.equal(result && result.isError, true);
      assert.match(text(result), /tabId/);
      assert.equal(alice.commands.length, before, "nothing reached the browser");
    });
  }
  assert.equal(text((await call({ tabId: 7 })).body.result), "page of alice");
  for (var fit of NULLED) {
    await t.test("an optional field that is null, " + fit.tool, async function () {
      var before = alice.commands.length;
      var res = await bridge(H, "pub", credential, { action: "call_tool", server: "clay-browser", tool: fit.tool, args: fit.args });
      assert.equal(res.body.result && res.body.result.isError, undefined);
      assert.deepEqual(alice.commands.slice(before), [fit.sends]);
    });
  }
  alice.ws.close();
  await harness.settle(100);
});

test("the schema of a reported tool is compiled once, however often it is listed and called", async function (t) {
  var alice = await browser(H, "pub", "alice", "alice");
  var compiled = t.mock.method(require("ajv/dist/2020").prototype, "compile");
  var tools = [];
  for (var i = 0; i < 50; i++) {
    tools.push({ name: "small" + i, inputSchema: { type: "object", properties: { ["f" + i]: { type: "string" } } } });
  }
  alice.send({ type: "mcp_servers_available", hostConnected: true, servers: [{ name: "srv", tools: tools }] });
  await harness.settle(120);
  var credential = (await codexTurn(H, "pub", openSession(H, "pub", "alice", "codex"))).credential;
  for (var list = 0; list < 3; list++) await bridgeNames(H, "pub", credential);
  var res = await bridge(H, "pub", credential, { action: "call_tool", server: "srv", tool: "small0", args: {} });
  assert.equal(text(res.body.result), "tool of alice");
  assert.equal(compiled.mock.callCount(), 50);
  alice.ws.close();
  await harness.settle(100);
});
