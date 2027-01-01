"use strict";
// The identity surface at a session start: the in-process path through the SDK
// bridge and the Claude adapter, the worker path (the adapter's message to the
// worker and a real worker process), and the plain-user guarantee that with no
// provider configured the launch options, the child environment and everything
// the session shows are exactly what they were without the surface. The Claude
// Agent SDK is a stand-in that records what it was handed.

var test = require("node:test");
var assert = require("node:assert/strict");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");
var { startWorkerProcess } = require("./helpers/worker-process");

nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

var claudeModule = require("../lib/yoke/adapters/claude");
var turnInitiator = require("../lib/turn-initiator");
var config = require("../lib/config");
var delivery = require("../lib/identity/delivery");
var verifier = require("./fixtures/identity-contract/verifier");
var { installFakeIssuer } = require("./fixtures/identity-contract/fake-issuer");
var { INITIATORS } = turnInitiator;

var APP_ID = "clagentic-console/" + require("../package.json").version;
var IDENTITY_ENV = "CLAGENTIC_IDENTITY_DIR";

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function scratch() { return fs.mkdtempSync(path.join(os.tmpdir(), "identity-wiring-")); }
function lastFakeQuery() {
  var all = globalThis.__fakeAgentSdkQueries || [];
  return all[all.length - 1];
}
// The environment a plain Claude process gets: the daemon's own, plus the two
// variables the console always adds and its reference to the session (project
// slug and session id, set whatever the provider). Written out, not computed by
// the code under test.
// Naming the variable keeps the agent features out of the environment (the
// console adds nothing where somebody decided), so these rows see only what the
// identity surface and the console's host declaration add.
process.env.CLAUDE_CODE_ARTIFACT = "0";

function plainEnv() {
  var env = {};
  Object.keys(process.env).forEach(function (k) { env[k] = process.env[k]; });
  env.CLAUDE_AGENT_SDK_CLIENT_APP = APP_ID;
  env.CLAUDE_CODE_HOST_SCHEDULED_RUN = "1";
  env.CLAGENTIC_CONSOLE_PROJECT = "identity-wiring";
  env.CLAGENTIC_CONSOLE_SESSION_ID = "9001";
  return env;
}

// What decides the CLI's argv: the SDK's options, without the live objects.
function launchOptions(query) {
  return JSON.parse(JSON.stringify(query.options, function (key, value) {
    if (typeof value === "function") return "[function]";
    return value;
  }));
}

// A project's SDK bridge over the real Claude adapter and the stand-in SDK.
function makeBridge(daemonConfig, vendorAdapter) {
  var realAdapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var adapter = vendorAdapter || {
    vendor: "claude",
    createQuery: realAdapter.createQuery,
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  var sent = [];
  var saves = [];
  var sm = {
    sessions: new Map(), currentModel: null, currentPermissionMode: null, currentEffort: null, currentBetas: [],
    modelsByVendor: { [adapter.vendor]: [] }, availableVendors: [], installedVendors: [], defaultVendor: adapter.vendor,
    saveSessionFile: function (s) { saves.push(JSON.stringify(s.identity || null)); },
    broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function (s, obj) { sent.push(obj); },
    sendToSession: function (s, obj) { sent.push(obj); },
  };
  var bridge = createSDKBridge({
    cwd: os.tmpdir(), slug: "identity-wiring", sessionManager: sm,
    send: function (msg) { sent.push(msg); },
    adapter: adapter, adapters: { [adapter.vendor]: adapter },
    onProcessingChanged: function () {},
    getConfig: daemonConfig === "none" ? null : function () { return daemonConfig; },
  });
  return { bridge: bridge, sm: sm, sent: sent, saves: saves };
}

function makeSession(extra) {
  return Object.assign({
    localId: 9001, vendor: "claude", queryInstance: null, messageQueue: null, abortController: null, isProcessing: false,
    cliSessionId: null, history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {}, pendingAskUser: {},
    pendingElicitations: {}, activeTaskToolIds: {}, singleTurn: false, lastActivityAt: Date.now(),
    _isCountedLive: false, _adapterWorkerState: null, _workerExitPromise: null,
  }, extra);
}

async function runSession(daemonConfig, sessionExtra, initiator, vendorAdapter) {
  var h = makeBridge(daemonConfig, vendorAdapter);
  var session = makeSession(sessionExtra);
  h.sm.sessions.set(session.localId, session);
  await h.bridge.startQuery(session, "hello", undefined, null, initiator === undefined ? INITIATORS.HUMAN : initiator);
  await sleep(40);
  h.session = session;
  h.query = lastFakeQuery();
  h.end = async function () {
    if (session.queryInstance) session.queryInstance.close();
    await sleep(60);
  };
  return h;
}

function writeKey(dir) {
  var keyPath = path.join(dir, "key.pem");
  fs.writeFileSync(keyPath, crypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  return keyPath;
}

function jwksSelfConfig(dir) {
  return { identity: { provider: "jwks-self", signing_key: writeKey(dir), jwks_path: path.join(dir, "jwks.json"), spawn_root: path.join(dir, "spawn"), roles: ["builder"] } };
}

function gatekeeperConfig(dir, issuer, socketName) {
  return { identity: { provider: "gatekeeper", gatekeeper: { socket: "/run/test/" + socketName, binary: issuer.binary }, spawn_root: path.join(dir, "spawn") } };
}

var CONSOLE_IDENTITY_DIR = path.join(config.CONFIG_DIR, "identity");

// --- Plain user: with no provider configured, nothing differs ---

test("with no provider configured, the launch options, the child environment and everything shown are identical, whichever way none is spelled", async function () {
  var before = process.env[IDENTITY_ENV];
  delete process.env[IDENTITY_ENV];
  try {
    var spellings = ["none", {}, { identity: { provider: "none" } }, { identity: null }];
    var runs = [];
    for (var i = 0; i < spellings.length; i++) {
      var h = await runSession(spellings[i], {}, INITIATORS.HUMAN);
      // The session start saves nothing by itself; saving the finished record is
      // what makes the saved-record check below able to fail.
      h.sm.saveSessionFile(h.session);
      runs.push({
        options: launchOptions(h.query),
        env: h.query.env,
        sent: JSON.stringify(h.sent),
        session: Object.keys(h.session).sort(),
        identityMember: "identity" in h.query.options,
        saves: h.saves,
      });
      await h.end();
    }
    runs.forEach(function (run, index) {
      assert.deepEqual(run.env, plainEnv(), "the child environment is the daemon's plus the console's two, spelling " + index);
      assert.equal(IDENTITY_ENV in run.env, false);
      assert.equal(run.identityMember, false, "the SDK is handed no identity member");
      assert.equal(run.session.indexOf("identity"), -1, "the session record carries no identity field");
      assert.equal(run.session.indexOf("_identityLease"), -1);
      assert.equal(/identity/i.test(run.sent), false, "no prompt, title, card or notice mentions identity, and no session_identity is sent");
      assert.deepEqual(run.options, runs[0].options, "the launch options do not depend on how none is spelled");
      assert.equal(run.sent, runs[0].sent);
      assert.deepEqual(run.session, runs[0].session);
      assert.ok(run.saves.length > 0, "a record was saved, so the check below is not vacuous");
      assert.equal(run.saves.some(function (s) { return s.indexOf('{"provider"') !== -1; }), false, "no saved session record carries an identity record");
    });
    assert.equal(fs.existsSync(CONSOLE_IDENTITY_DIR), false, "no identity directory, key or key set was created");
  } finally {
    if (before !== undefined) process.env[IDENTITY_ENV] = before;
  }
});

test("with no provider configured, an inherited identity variable is not passed on: only the console sets it", async function () {
  var before = process.env[IDENTITY_ENV];
  process.env[IDENTITY_ENV] = "/inherited/value";
  try {
    var h = await runSession("none", {}, INITIATORS.HUMAN);
    assert.equal(IDENTITY_ENV in h.query.env, false);
    await h.end();
  } finally {
    if (before === undefined) delete process.env[IDENTITY_ENV];
    else process.env[IDENTITY_ENV] = before;
  }
});

// --- Class 1 and class 2 through the bridge ---

test("class 1: a typed session, with and without a persona, is issued a driven workload assertion", async function () {
  var before = process.env[IDENTITY_ENV];
  delete process.env[IDENTITY_ENV];
  var issuer = installFakeIssuer();
  try {
    var personas = [{ agentName: "builder-agent" }, {}];
    for (var i = 0; i < personas.length; i++) {
      var h = await runSession(gatekeeperConfig(scratch(), issuer, "issuer.sock"), personas[i], INITIATORS.HUMAN);
      var args = issuer.invocations()[i];
      assert.equal(issuer.invocations().length, i + 1, "the client is run once per session");
      assert.equal(args[args.indexOf("--origin") + 1], "driven");

      var issuedDir = h.query.env[IDENTITY_ENV];
      assert.ok(issuer.issued().indexOf(issuedDir) !== -1, "the session's environment names the issuer's directory");
      var expected = plainEnv();
      expected[IDENTITY_ENV] = issuedDir;
      assert.deepEqual(h.query.env, expected, "only the identity variable is added to the plain environment");

      var claims = delivery.decodeClaims(fs.readFileSync(path.join(issuedDir, "identity.jwt"), "utf8"));
      assert.equal(claims.cia, 2);
      assert.equal(claims.origin, "driven");
      assert.equal(claims.grade, "workload");
      assert.match(claims.sub, /^(runtime|agent):/);
      assert.deepEqual(h.session.identity, { provider: "gatekeeper", grade: "workload", origin: "driven" });
      assert.equal(h.sent.some(function (m) { return m.source === "identity"; }), false, "no notice when an identity was issued");
      await h.end();
    }
  } finally {
    if (before !== undefined) process.env[IDENTITY_ENV] = before;
    issuer.cleanup();
  }
});

test("class 1: a session with a persona and a non-typed origin gets the issuer's directory in its environment and the record says gatekeeper", async function () {
  var dir = scratch();
  var issuer = installFakeIssuer();
  var before = process.env[IDENTITY_ENV];
  delete process.env[IDENTITY_ENV];
  try {
    var h = await runSession(gatekeeperConfig(dir, issuer, "issuer.sock"), { agentName: "builder-agent" }, INITIATORS.LOOP);
    var issued = issuer.issued();
    assert.equal(issued.length, 1);
    var expected = plainEnv();
    expected[IDENTITY_ENV] = issued[0];
    assert.deepEqual(h.query.env, expected, "only the identity variable is added to the plain environment");

    var claims = delivery.decodeClaims(fs.readFileSync(path.join(issued[0], "identity.jwt"), "utf8"));
    assert.equal(claims.act.sub, "agent:builder-agent");
    assert.equal(claims.origin, "loop");
    assert.equal(claims.rt.id, "claude-code");
    assert.deepEqual(h.session.identity, { provider: "gatekeeper", grade: "workload", origin: "loop" });
    assert.deepEqual(JSON.parse(h.saves[h.saves.length - 1]), h.session.identity, "the record was saved");
    assert.equal(h.sent.some(function (m) { return m.source === "identity"; }), false, "no notice when an identity was issued");

    await h.end();
    assert.deepEqual(issuer.issued(), issued, "the issuer's directory is the issuer's: the console leaves it for the issuer's reaper");
  } finally {
    if (before !== undefined) process.env[IDENTITY_ENV] = before;
    issuer.cleanup();
  }
});

test("class 1: a scheduled or loop session starts with that origin, never human", async function () {
  var dir = scratch();
  var issuer = installFakeIssuer();
  try {
    var initiators = [INITIATORS.SCHEDULED, INITIATORS.SCHEDULED_NOW, INITIATORS.LOOP, INITIATORS.TRIGGER];
    var origins = [];
    for (var i = 0; i < initiators.length; i++) {
      var h = await runSession(gatekeeperConfig(dir, issuer, "issuer.sock"), {}, initiators[i]);
      origins.push(h.session.identity.origin);
      await h.end();
    }
    assert.deepEqual(origins, ["scheduled", "scheduled", "loop", "trigger"]);
    assert.equal(issuer.invocations().some(function (a) { return a.indexOf("human") !== -1 || a.indexOf("driven") !== -1; }), false);
  } finally {
    issuer.cleanup();
  }
});

test("class 1: an issuer that cannot be reached still lets the session start, with no identity variable and one notice", async function () {
  var dir = scratch();
  var issuer = installFakeIssuer();
  var before = process.env[IDENTITY_ENV];
  process.env[IDENTITY_ENV] = "/inherited/value";
  try {
    var h = makeBridge(gatekeeperConfig(dir, issuer, "unreachable.sock"));
    var session = makeSession({ agentName: "builder-agent" });
    h.sm.sessions.set(session.localId, session);
    await h.bridge.startQuery(session, "hello", undefined, null, INITIATORS.LOOP);
    await sleep(40);

    var query = lastFakeQuery();
    assert.equal(query.messages.length, 1, "the turn was delivered: the session started");
    assert.equal(IDENTITY_ENV in query.env, false, "no directory, and not the inherited one either");
    assert.deepEqual(session.identity, { provider: "declared", grade: null, origin: "loop", unavailable: "issuer_unavailable" });
    var notices = h.sent.filter(function (m) { return m.source === "identity"; });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].type, "diagnostic");
    assert.equal(notices[0].severity, "warning");
    assert.match(notices[0].message, /^Clagentic: Console could not obtain an identity for this session/);

    // The same failure at the next start is not announced again.
    session.queryInstance.close();
    await sleep(60);
    await h.bridge.startQuery(session, "again", undefined, null, INITIATORS.LOOP);
    await sleep(40);
    assert.equal(h.sent.filter(function (m) { return m.source === "identity"; }).length, 1);
    assert.equal(IDENTITY_ENV in lastFakeQuery().env, false);
    session.queryInstance.close();
    await sleep(60);
  } finally {
    if (before === undefined) delete process.env[IDENTITY_ENV];
    else process.env[IDENTITY_ENV] = before;
    issuer.cleanup();
  }
});

test("class 2: with no issuer installed the console signs an assertion the contract's verifier accepts against its published key set", async function () {
  var dir = scratch();
  var cfg = jwksSelfConfig(dir);
  var h = await runSession(cfg, { agentName: "builder-agent" }, INITIATORS.LOOP);
  var sessionDir = h.query.env[IDENTITY_ENV];
  assert.ok(sessionDir, "the session's environment names its directory");
  assert.equal(path.dirname(sessionDir), path.join(dir, "spawn"));
  assert.deepEqual(h.session.identity, { provider: "jwks-self", grade: "harness", origin: "loop" });

  var issuerName = pathToFileURL(cfg.identity.jwks_path).href;
  var verified = await verifier.verifyToken(fs.readFileSync(path.join(sessionDir, "identity.jwt"), "utf8"), {
    trusted: { [issuerName]: JSON.parse(fs.readFileSync(cfg.identity.jwks_path, "utf8")) },
    mode: "local", now: Math.floor(Date.now() / 1000), observedDir: sessionDir,
  });
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.actor, "agent:builder-agent");
  assert.equal(verified.claims.origin, "loop");

  await h.end();
  assert.equal(fs.existsSync(sessionDir), false, "the directory is removed when the session ends");
});

test("a session that fails to start does not leave its identity directory behind", async function () {
  var dir = scratch();
  var cfg = jwksSelfConfig(dir);
  var failing = { vendor: "claude", createQuery: function () { return Promise.reject(new Error("no CLI")); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); }, supportedModels: function () { return Promise.resolve([]); } };
  var h = makeBridge(cfg, failing);
  var session = makeSession();
  h.sm.sessions.set(session.localId, session);
  await h.bridge.startQuery(session, "hello", undefined, null, INITIATORS.LOOP);
  assert.equal(session.queryInstance, null);
  assert.equal(session.identity.provider, "jwks-self", "an identity was issued, so there was a directory to leak");
  await sleep(60);
  var left = fs.existsSync(path.join(dir, "spawn")) ? fs.readdirSync(path.join(dir, "spawn")) : [];
  assert.deepEqual(left, []);
});

test("a Codex session is not given an assertion: its record says declared and nothing is shown", async function () {
  var dir = scratch();
  var seen = [];
  var codexLike = {
    vendor: "codex",
    createQuery: function (opts) {
      seen.push(opts);
      return Promise.resolve({ pushMessage: function () {}, close: function () {}, abort: function () {}, endInput: function () {},
        [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ done: true, value: undefined }); } }; } });
    },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var h = makeBridge(jwksSelfConfig(dir), codexLike);
  var session = makeSession({ vendor: "codex" });
  h.sm.sessions.set(session.localId, session);
  await h.bridge.startQuery(session, "hello", undefined, null, INITIATORS.HUMAN);
  await sleep(60);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].identity, { dir: null });
  assert.deepEqual(session.identity, { provider: "declared", grade: null, origin: "human", unavailable: "runtime_unsupported" });
  assert.equal(h.sent.some(function (m) { return m.source === "identity"; }), false);
  assert.equal(fs.existsSync(path.join(dir, "spawn")), false, "no directory was made for it");
});

// --- The child's environment ---

test("the identity variable is the console's alone: Settings cannot set it, the issued directory wins, and none removes it", function () {
  var base = { PATH: "/bin", [IDENTITY_ENV]: "/inherited" };
  var overlay = { [IDENTITY_ENV]: "/from/settings", KEEP: "1" };
  var withDir = turnInitiator.claudeProcessEnv(base, overlay, { dir: "/run/issued" });
  assert.equal(withDir[IDENTITY_ENV], "/run/issued");
  assert.equal(withDir.KEEP, "1");
  assert.equal(IDENTITY_ENV in turnInitiator.claudeProcessEnv(base, overlay, { dir: null }), false);
  assert.equal(IDENTITY_ENV in turnInitiator.claudeProcessEnv(base, overlay, { dir: "" }), false);
  assert.equal(IDENTITY_ENV in turnInitiator.claudeProcessEnv(base, overlay), false, "without a provider an inherited value is still not passed on");
  assert.equal(IDENTITY_ENV in turnInitiator.claudeProcessEnv(base, null, INITIATORS.HUMAN), false, "a non-object third argument is not an identity");
  assert.equal(turnInitiator.claudeProcessEnv(base, null, INITIATORS.HUMAN).PATH, "/bin", "the rest of the environment is untouched");
});

// --- Worker path ---

function fakeWorker() {
  var sent = [];
  return {
    sent: sent, ready: true, process: { killed: false, pid: 4242 }, messageHandlers: [], exitPromise: Promise.resolve(),
    send: function (msg) { sent.push(msg); },
    onMessage: function (handler) { this.messageHandlers.push(handler); },
  };
}

test("the adapter sends a worker the identity directory only when there is a provider", async function () {
  var adapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var withIdentity = fakeWorker();
  await adapter.createQuery({ cwd: os.tmpdir(), identity: { dir: "/run/issued" }, adapterOptions: { CLAUDE: { linuxUser: "alice", _workerState: { worker: withIdentity } } } });
  assert.deepEqual(withIdentity.sent.find(function (m) { return m.type === "query_start"; }).options.identity, { dir: "/run/issued" });

  var unavailable = fakeWorker();
  await adapter.createQuery({ cwd: os.tmpdir(), identity: { dir: null }, adapterOptions: { CLAUDE: { linuxUser: "alice", _workerState: { worker: unavailable } } } });
  assert.deepEqual(unavailable.sent.find(function (m) { return m.type === "query_start"; }).options.identity, { dir: null });

  var plain = fakeWorker();
  await adapter.createQuery({ cwd: os.tmpdir(), adapterOptions: { CLAUDE: { linuxUser: "alice", _workerState: { worker: plain } } } });
  assert.equal("identity" in plain.sent.find(function (m) { return m.type === "query_start"; }).options, false);
});

// A real worker process; resolves with the environment its Claude process was given.
async function workerEnvFor(workerEnv, queryOptions) {
  var worker = await startWorkerProcess({ prefix: "clagentic-worker-id-", env: workerEnv });
  try {
    worker.send({ type: "query_start", prompt: null, options: Object.assign({ cwd: os.tmpdir() }, queryOptions), singleTurn: false });
    var probe = await worker.next(function (m) { return m.type === "sdk_event" && m.event.call === "env"; }, "the env probe");
    return { env: probe.event.env, optionKeys: probe.event.optionKeys };
  } finally {
    await worker.stop();
  }
}

test("a real worker puts the identity directory in its Claude process's environment and removes an inherited one whether or not there is a provider", async function () {
  var withDir = await workerEnvFor({ [IDENTITY_ENV]: "/inherited" }, { identity: { dir: "/run/issued/cc-1" } });
  assert.equal(withDir.env[IDENTITY_ENV], "/run/issued/cc-1");
  assert.equal(withDir.optionKeys.indexOf("identity"), -1, "the SDK is not handed the identity member");

  var none = await workerEnvFor({ [IDENTITY_ENV]: "/inherited" }, { identity: { dir: null } });
  assert.equal(IDENTITY_ENV in none.env, false);

  var plain = await workerEnvFor({ [IDENTITY_ENV]: "/inherited" }, {});
  assert.equal(IDENTITY_ENV in plain.env, false);
  assert.equal(plain.env.CLAUDE_AGENT_SDK_CLIENT_APP, APP_ID);
});

// --- Who is acting, as the session's pages are told ---

// A provider module whose assertion carries `claims` over the ones the contract
// needs, read from the same file at every start.
function claimsModule(dir) {
  var claimsFile = path.join(dir, "claims.json");
  var modulePath = path.join(dir, "provider.js");
  fs.writeFileSync(modulePath, [
    "var fs = require('fs');",
    "module.exports = { name: 'sample-provider', obtainSession: function (definition, origin, rt, ctx) {",
    "  var out = ctx.allocateDir();",
    "  var claims = Object.assign({ cia: 1, dir: out, exp: Math.floor(Date.now() / 1000) + 600 }, JSON.parse(fs.readFileSync(" + JSON.stringify(claimsFile) + ", 'utf8')));",
    "  var part = function (o) { return Buffer.from(JSON.stringify(o)).toString('base64url'); };",
    "  return { dir: out, assertion: part({ alg: 'EdDSA' }) + '.' + part(claims) + '.c2lnbmF0dXJl' };",
    "} };",
  ].join("\n"));
  return {
    claims: function (c) { fs.writeFileSync(claimsFile, JSON.stringify(c)); },
    config: { identity: { provider_module: modulePath, spawn_root: path.join(dir, "spawn") } },
  };
}

function actChain(names) {
  return names.slice().reverse().reduce(function (inner, sub) { return inner ? { sub: sub, act: inner } : { sub: sub }; }, undefined);
}

var NINE = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (n) { return "agent:a" + n; });
var ACTOR_ROWS = [
  {
    name: "an agent acting for a person, through a runtime",
    claims: { sub: "human:sample-person", origin: "human", grade: "workload", act: actChain(["agent:lead-agent", "runtime:outer"]), jti: "SECRET-CLAIM" },
    actor: { actor: "agent:lead-agent", onBehalfOf: "human:sample-person", via: ["runtime:outer"], cut: false, origin: "human", provider: "sample-provider", grade: "workload" },
  },
  {
    name: "a runtime acting for itself",
    claims: { sub: "runtime:claude-code", origin: "human", grade: "harness" },
    actor: { actor: "runtime:claude-code", onBehalfOf: "", via: [], cut: false, origin: "human", provider: "sample-provider", grade: "harness" },
  },
  {
    name: "a chain longer than eight, and a subject that is no name",
    claims: { sub: "somebody <b>", origin: "human", grade: "harness", act: actChain(NINE) },
    actor: { actor: "agent:a1", onBehalfOf: "", via: NINE.slice(1, 8), cut: true, origin: "human", provider: "sample-provider", grade: "harness" },
  },
];

test("the session's pages are told the assertion's actor and chain, and nothing else of it; a start without one takes it back", async function () {
  var provider = claimsModule(scratch());
  var logged = [];
  var real = { log: console.log, warn: console.warn, error: console.error };
  var daemonConfig = { identity: provider.config.identity };
  var h = makeBridge(daemonConfig);
  var session = makeSession();
  h.sm.sessions.set(session.localId, session);
  async function start() {
    var before = h.sent.length;
    await h.bridge.startQuery(session, "hello", undefined, null, INITIATORS.HUMAN);
    await sleep(40);
    var told = h.sent.slice(before).filter(function (m) { return m.type === "session_identity"; });
    var dir = lastFakeQuery().env[IDENTITY_ENV];
    var token = dir ? fs.readFileSync(path.join(dir, "identity.jwt"), "utf8") : null;
    session.queryInstance.close();
    await sleep(60);
    session.queryInstance = null;
    return { told: told, dir: dir, token: token, all: JSON.stringify(h.sent.slice(before)) };
  }
  ["log", "warn", "error"].forEach(function (level) { console[level] = function () { logged.push(Array.from(arguments).join(" ")); }; });
  try {
    for (var row of ACTOR_ROWS) {
      provider.claims(row.claims);
      var shown = await start();
      assert.deepEqual(shown.told, [{ type: "session_identity", id: session.localId, actor: row.actor }], row.name);
      [shown.token, shown.dir, "SECRET-CLAIM"].forEach(function (secret) {
        assert.equal((shown.all + logged.join("\n")).indexOf(secret), -1, row.name + ": " + secret);
      });
      assert.equal(/verif|attest|trusted|authentic/i.test(JSON.stringify(shown.told)), false, row.name);
      assert.equal(logged.join("\n").indexOf("sample-person"), -1, row.name + ": no name is logged");
    }
    assert.deepEqual((await start()).told, [], "the same actor is not sent again");
    delete daemonConfig.identity;
    assert.deepEqual((await start()).told, [{ type: "session_identity", id: session.localId, actor: null }]);
    assert.equal("identityActor" in session && session.identityActor !== null, false);
    assert.deepEqual((await start()).told, [], "with none shown, none is taken back");
  } finally {
    Object.assign(console, real);
  }
});

// --- A later start without an identity ---

test("a session whose identity was recorded and is later disabled does not keep the stale record, in memory or on disk", async function () {
  var stale = { provider: "jwks-self", grade: "harness", origin: "loop" };
  var spellings = ["none", { identity: { provider: "none" } }];
  for (var i = 0; i < spellings.length; i++) {
    var h = makeBridge(spellings[i]);
    var session = makeSession({ identity: stale });
    h.sm.sessions.set(session.localId, session);
    await h.bridge.startQuery(session, "hello", undefined, null, INITIATORS.LOOP);
    await sleep(40);
    assert.equal("identity" in session, false, "the stale record is gone from the session");
    assert.deepEqual(h.saves, ["null"], "and the session was saved without it");
    session.queryInstance.close();
    await sleep(60);
  }
});
