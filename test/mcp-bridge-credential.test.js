"use strict";
// The MCP bridge is admitted by a per-project credential, never by the peer
// address. Covers the helper, the server request path (a loopback socket with a
// proxy header and no credential is refused, as is a credential for another
// project), and the Codex adapter's hand-over of the credential in the
// app-server environment rather than in its argv-bound config.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var cred = require("../lib/mcp-bridge-credential");
var codexAppServerModule = require("../lib/yoke/codex-app-server");
var RealCodexAppServer = codexAppServerModule.CodexAppServer;
var EventEmitter = require("events");
var PassThrough = require("stream").PassThrough;
// Patched before anything loads the adapter, which binds the class on require.
var servers = [];
var sent = [];
function FakeAppServer(executablePath, opts) {
  this.opts = opts || {};
  this.resolution = { path: "/usr/local/bin/codex", version: "0.162.1", source: "path" };
  servers.push(this);
}
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () {};
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.respond = function () {};
FakeAppServer.prototype.send = function (method, params) {
  sent.push({ method: method, params: params });
  if (method === "thread/fork") return Promise.resolve({ thread: { id: "forked", turns: [{ id: "turn-1" }] } });
  if (method === "thread/start") return Promise.resolve({ thread: { id: "started" } });
  if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId } });
  if (method === "initialize") return Promise.resolve({ userAgent: "clagentic-console/0.162.1 (Ubuntu 24.4.0; x86_64) test", codexHome: "/h/.codex", platformFamily: "unix", platformOs: "linux" });
  if (method === "model/list") return Promise.resolve({ data: [{ model: "m", displayName: "M", isDefault: true }] });
  if (method === "skills/list") return Promise.resolve({ data: [] });
  if (method === "turn/start") return Promise.resolve({ turn: { id: "turn-2" } });
  return Promise.resolve({});
};
FakeAppServer.prototype.addEventHandler = function () { return {}; };
FakeAppServer.prototype.removeEventHandler = function () {};
FakeAppServer.prototype.updateHandlerThreadId = function () {};
codexAppServerModule.CodexAppServer = FakeAppServer;

var harness = require("./access-harness");
var { browser, credentialOf, bridgeNames } = require("./helpers/session-browser");
var standIn = require("./helpers/mcp-stand-in");

// --- helper ---

test("a credential stands for its own session in its own project only", function () {
  var session = { localId: 1 };
  var a = cred.credentialFor("alpha", session);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(cred.credentialFor("alpha", session), a, "a session keeps its credential");
  assert.equal(cred.sessionFor("alpha", a), session);
  assert.equal(cred.sessionFor("beta", a), null);
  assert.notEqual(a, cred.credentialFor("alpha", { localId: 2 }));
  cred.forget(session);
  assert.equal(cred.sessionFor("alpha", a), null);
});

test("a credential reserved for a session to come is refused until it is bound", function () {
  var reserved = cred.reserve("alpha");
  assert.equal(cred.sessionFor("alpha", reserved.token), null);
  var session = { localId: 3 };
  reserved.bind(session);
  assert.equal(cred.sessionFor("alpha", reserved.token), session);
  assert.equal(cred.credentialFor("alpha", session), reserved.token);
  cred.forget(session);
});

test("a wrong value is refused without throwing", function () {
  var session = { localId: 4 };
  var good = cred.credentialFor("alpha", session);
  var inputs = [undefined, null, "", "x", "x".repeat(10000), 42, {}, ["a"], good + "0"];
  inputs.forEach(function (v) {
    assert.doesNotThrow(function () { assert.equal(cred.sessionFor("alpha", v), null); });
  });
  cred.forget(session);
});

// --- server request path ---

var H = null;
var ACTION = { action: "no-such-action" };

test.before(async function () {
  // The projects load the Codex adapter, over the stand-in, on a host without
  // Codex too. Claude is found as well, so it is the default agent.
  var codex = null;
  var realProbe = null;
  H = await harness.start({
    beforeServer: function () {
      standIn.standInClaude();
      var yoke = require("../lib/yoke");
      codex = yoke.registry.get("codex");
      realProbe = codex.probeInstalled;
      codex.probeInstalled = function () { return true; };
      yoke.invalidateAuthCache();
    },
    users: [{ key: "admin", username: "owner-admin", role: "admin" }],
    projects: [
      { slug: "alpha", visibility: "public", ownerKey: "admin" },
      { slug: "beta", visibility: "public", ownerKey: "admin" },
    ],
  });
  codex.probeInstalled = realProbe;
  require("../lib/yoke").invalidateAuthCache();
});

test.after(async function () {
  if (H) await H.stop();
});

// The credential of a new session of one of the harness's projects.
function credentialOfSession(slug) {
  var ctx = null;
  H.relay.forEachProject(function (c, s) { if (s === slug) ctx = c; });
  var session = ctx.sm.createSession({ ownerId: H.people.admin.id, activate: false });
  return cred.credentialFor(slug, session);
}

test("the credential of a session is admitted to the bridge handler", async function () {
  var res = await H.request("POST", "/p/alpha/api/mcp-bridge", null, ACTION, { [cred.HEADER_NAME]: credentialOfSession("alpha") });
  assert.equal(res.status, 400, "reached the handler, which rejects the unknown action");
});

test("a request without the credential of a session of the project is refused", async function () {
  var rows = [
    { name: "none, behind a proxy header", slug: "alpha", user: null, credential: undefined, status: 401, headers: { "X-Forwarded-For": "203.0.113.7" } },
    { name: "none", slug: "alpha", user: null, credential: undefined, status: 401 },
    { name: "an empty one", slug: "alpha", user: null, credential: "", status: 401 },
    { name: "a wrong one", slug: "alpha", user: null, credential: "nope", status: 401 },
    { name: "one of another project", slug: "beta", user: null, credential: credentialOfSession("alpha"), status: 401 },
    { name: "a login and none", slug: "alpha", user: "admin", credential: undefined, status: 401 },
  ];
  for (var row of rows) {
    var headers = Object.assign({}, row.headers || {});
    if (row.credential !== undefined) headers[cred.HEADER_NAME] = row.credential;
    var res = await H.request("POST", "/p/" + row.slug + "/api/mcp-bridge", row.user, ACTION, headers);
    assert.equal(res.status, row.status, row.name);
  }
});

// --- Codex adapter hand-over ---

test("the codex adapter puts no credential in the app-server's config or environment", async function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cred-"));
  var adapter;
  try {
    var codexModule = require("../lib/yoke/adapters/codex");
    adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "alpha" });
    await adapter.init({ runtimeEnv: null });
    var server = servers[servers.length - 1];
    assert.equal(server.opts.env, undefined);
    assert.equal(server.opts.secretEnv, undefined);
    assert.equal(((server.opts.config || {}).mcp_servers || {})["clay-tools"], undefined);
  } finally {
    if (adapter) await adapter.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a server auth token never reaches the app-server argv or the bridge env", async function () {
  var secret = "server-auth-token-value-0123456789";
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cred-"));
  var adapter;
  try {
    var codexModule = require("../lib/yoke/adapters/codex");
    adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "alpha" });
    await adapter.init({ runtimeEnv: null, clayAuthToken: secret });
    var server = servers[servers.length - 1];
    var argv = codexAppServerModule.serializeConfig(server.opts.config, "").join(" ");
    assert.equal(argv.includes(secret), false);
    assert.equal(argv.includes("CLAY_AUTH_TOKEN"), false);
    assert.equal(JSON.stringify(server.opts).includes(secret), false);
  } finally {
    if (adapter) await adapter.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the bridge is admitted on its credential alone, with no cookie", async function () {
  var res = await H.request("POST", "/p/alpha/api/mcp-bridge", null, { action: "list_tools" }, { [cred.HEADER_NAME]: credentialOfSession("alpha") });
  assert.equal(res.status, 200);
});

test("a rewound session keeps its credential, and the tools answer to it for the new conversation", async function () {
  var ctx = null;
  H.relay.forEachProject(function (c, slug) { if (slug === "alpha") ctx = c; });
  // A connection with a browser, so the session has tools to be offered.
  var ws = await browser(H, "alpha", "admin", "desk");
  try {
    var session = ctx.sm.createSessionRaw({ ownerId: H.people.admin.id });
    session.vendor = "codex";
    session.cliSessionId = "thread-before-rewind";
    session.history = [
      { type: "user_message", text: "first" },
      { type: "message_uuid", uuid: "u1", messageType: "user", turnId: "t1" },
      { type: "user_message", text: "second" },
      { type: "message_uuid", uuid: "u2", messageType: "user", turnId: "t2" },
    ];
    session.messageUUIDs = [
      { uuid: "u1", type: "user", historyIndex: 1, turnId: "t1" },
      { uuid: "u2", type: "user", historyIndex: 3, turnId: "t2" },
    ];
    ctx.sm.saveSessionFile(session);
    var token = cred.credentialFor("alpha", session);
    var offered = await bridgeNames(H, "alpha", token);
    assert.ok(offered.length > 0, "the session is offered tools");

    ws.send({ type: "switch_session", id: session.localId });
    await ws.waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
    var before = sent.length;
    ws.send({ type: "rewind_execute", uuid: "u2", mode: "chat" });
    var outcome = await ws.waitFor(function (m) { return m.type === "rewind_complete" || m.type === "rewind_error"; });
    assert.equal(outcome.type, "rewind_complete", outcome.text);

    var fork = sent.slice(before).filter(function (c) { return c.method === "thread/fork"; })[0];
    assert.equal(credentialOf(fork), token, "thread/fork names the credential the session has");
    assert.equal(session.cliSessionId, "forked");
    assert.deepEqual(await bridgeNames(H, "alpha", token), offered);
  } finally {
    ws.ws.close();
  }
});

test("with no slug a conversation is given no bridge", async function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cred-"));
  var adapter;
  try {
    var codexModule = require("../lib/yoke/adapters/codex");
    adapter = codexModule.createCodexAdapter({ cwd: dir });
    await adapter.init({ runtimeEnv: null });
    var before = sent.length;
    await adapter.forkSession("thread-1", { runtimeEnv: null, toolBridgeCredential: "unused-value" });
    var fork = sent.slice(before).filter(function (c) { return c.method === "thread/fork"; })[0];
    assert.equal(fork.params.config, undefined);
  } finally {
    if (adapter) await adapter.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the real app-server start keeps a server token and a session's credential out of argv and the log", async function () {
  var secret = "server-auth-token-value-0123456789";
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cred-"));
  var adapter;
  var spawned = null;
  var logged = [];
  var realLog = console.log;
  try {
    var codexModule = require("../lib/yoke/adapters/codex");
    adapter = codexModule.createCodexAdapter({ cwd: dir, slug: "alpha", clayPort: 4100 });
    await adapter.init({ runtimeEnv: null, clayAuthToken: secret });
    var appServerOpts = servers[servers.length - 1].opts;
    // The thread/start the adapter makes for a session, to be sent below
    // through the real client.
    var token = cred.credentialFor("alpha", { localId: 5 });
    var before = sent.length;
    console.log = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    var handle = await adapter.createQuery({ cwd: dir, runtimeEnv: null, toolBridgeCredential: token });
    handle.pushMessage("go");
    var start = null;
    for (var i = 0; i < 100 && !start; i++) {
      start = sent.slice(before).filter(function (c) { return c.method === "thread/start"; })[0];
      if (!start) await harness.settle(20);
    }
    handle.abort();
    console.log = realLog;
    var written = "";
    var opts = Object.assign({}, appServerOpts, {
      commandDeps: {
        spawn: function (file, args, options) {
          spawned = { file: file, args: args, env: options.env };
          var proc = new EventEmitter();
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.stdin = new PassThrough();
          proc.stdin.on("data", function (chunk) {
            written += chunk;
            proc.stdout.write(JSON.stringify({ id: JSON.parse(chunk).id, result: {} }) + "\n");
          });
          proc.kill = function () {};
          return proc;
        },
      },
    });
    var real = new RealCodexAppServer("/usr/local/bin/codex", opts);
    console.log = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    try {
      await real.start();
      await real.send("thread/start", start.params, 2000);
    } finally { console.log = realLog; }
    assert.ok(written.indexOf(token) !== -1, "the thread call carries the credential on stdin");
    assert.equal((spawned.args.join(" ") + "\n" + logged.join("\n")).indexOf(token), -1);
    var text = spawned.args.join(" ") + "\n" + logged.join("\n");
    assert.equal(text.includes(secret), false);
    assert.equal(text.includes("CLAY_AUTH_TOKEN"), false);
    assert.equal(spawned.env[cred.ENV_NAME], process.env[cred.ENV_NAME], "the console adds no credential to the app-server's environment");
    real.proc.stdout.end();
  } finally {
    console.log = realLog;
    if (adapter) await adapter.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every app-server the adapter starts gives the bridge the console's own port and TLS", async function () {
  var yoke = require("../lib/yoke");
  var codex = yoke.registry.get("codex");
  var realProbe = codex.probeInstalled;
  codex.probeInstalled = function () { return true; };
  yoke.invalidateAuthCache();
  var rows = [{ port: 4100, tls: false }, { port: 4101, tls: true }];
  try {
    for (var row of rows) {
      var dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-address-"));
      var ctx = require("../lib/project").createProjectContext({
        cwd: dir, slug: "address-" + row.port, port: row.port, tls: row.tls, currentVersion: "0.0.0",
        notificationsModule: { handleNotificationMessage: function () { return false; } },
      });
      try {
        var session = ctx.sm.createSession({ vendor: "codex", activate: false });
        var expected = ["--port", String(row.port), "--slug", "address-" + row.port].concat(row.tls ? ["--tls"] : []);
        for (var method of ["thread/start", "thread/resume", "thread/fork"]) {
          var serversBefore = servers.length;
          var sentBefore = sent.length;
          if (method === "thread/fork") {
            await ctx.sdk.forkSession(session, null, { lastTurnId: "turn-1" }, { sameSession: true });
          } else {
            await ctx.sdk.startQuery(session, "go", undefined, null, "human");
          }
          var call = null;
          for (var i = 0; i < 100 && !call; i++) {
            call = sent.slice(sentBefore).filter(function (c) { return c.method === method; })[0];
            if (!call) await harness.settle(20);
          }
          assert.equal(servers.length, serversBefore + 1, method + " on port " + row.port + " started an app-server of its own");
          assert.deepEqual(call.params.config["mcp_servers.clay-tools"].args.slice(1), expected, method);
          session.cliSessionId = "started";
          if (session.queryInstance) session.queryInstance.abort();
          await harness.settle(150);
          await ctx.reclaimIdleAdapters(0);
        }
      } finally {
        await ctx.destroy({ reason: "test" });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    codex.probeInstalled = realProbe;
    yoke.invalidateAuthCache();
  }
});

test("the bridge counts the tools of each server under the server's name", async function () {
  var names = ["__proto__", "constructor", "toString", "plain"];
  var server = require("http").createServer(function (req, res) {
    req.resume();
    res.end(JSON.stringify({ tools: names.map(function (name) { return { server: name, name: "echo" }; }) }));
  });
  await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve); });
  var bridge = require("child_process").spawn(process.execPath,
    [path.join(__dirname, "..", "lib", "yoke", "mcp-bridge-server.js"), "--port", String(server.address().port), "--slug", "p"],
    { stdio: ["pipe", "ignore", "pipe"] });
  try {
    var line = await new Promise(function (resolve, reject) {
      var log = "";
      var timer = setTimeout(function () { reject(new Error("no tool count was logged: " + log)); }, 10000);
      bridge.stderr.on("data", function (chunk) {
        log += chunk;
        var found = log.match(/Fetched .*\n/);
        if (found) { clearTimeout(timer); resolve(found[0].trim()); }
      });
      bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    });
    assert.equal(line, "Fetched 4 tools: " + names.map(function (name) { return name + "(1)"; }).join(", "));
  } finally {
    bridge.kill();
    server.close();
  }
});
