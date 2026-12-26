"use strict";
// Lifecycle, activity, login and agent-identity behaviour is driven by an
// agent's registered capabilities and descriptor, never by its name: a vendor
// registered here behaves by what it declares, and the shipped agents behave
// as before.

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var world = require("./prompt-harness-world");

function lib(name) { return require(path.join(world.LIB_ROOT, name)); }

function fakeAdapter(vendor) {
  return {
    vendor: vendor,
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    createToolServer: function () { return {}; },
    createQuery: function () { return Promise.resolve({}); },
  };
}

function fakeDescriptor(overrides) {
  return Object.assign({
    id: "fake",
    displayName: "Fake Agent",
    icon: "/fake-avatar.png",
    priority: 99,
    binaryNames: ["fake-agent"],
    probeInstalled: function () { return true; },
    checkAuth: function () { return true; },
    installHint: "Install fake-agent.",
    loginCommand: "fake-agent signin",
    osUsersSupported: false,
    needsRuntimeEnv: false,
    ownedEnvNames: [],
    nativeInstructionFiles: [],
    interruptMessage: "Stopped the fake agent.",
    activityTokens: true,
    capabilities: { agentInjection: true },
    createAdapter: function () { return fakeAdapter("fake"); },
  }, overrides || {});
}

async function withHarness(fn) {
  var server = await world.createServer();
  try {
    await fn(server);
  } finally {
    server.shutdown();
    world.removeHome(server.home);
  }
}

function historyOf(session, type) {
  return session.history.filter(function (m) { return m.type === type; });
}

test("an agent declaring activityTokens holds a token per tool block, released at tool_result; one that does not, holds none", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    var activity = lib("session-activity");
    registry.register(fakeDescriptor());
    try {
      var session = server.sm.createSessionRaw({});
      session.vendor = "fake";
      server.bridge.processSDKMessage(session, { yokeType: "tool_start", blockId: "blk_1", toolId: "tool-1", toolName: "Bash" });
      assert.equal(activity.isSessionActive(session), true, "the fake agent's tool block is activity");
      server.bridge.processSDKMessage(session, { yokeType: "tool_result", toolId: "tool-1", content: "ok", isError: false });
      assert.equal(activity.isSessionActive(session), false, "released at its result");

      server.bridge.processSDKMessage(session, { yokeType: "thinking_start", blockId: "blk_2" });
      assert.equal(activity.isSessionActive(session), true, "a thinking block too");
      server.bridge.processSDKMessage(session, { yokeType: "result", cost: 0.01, duration: 1, usage: null, sessionId: "s" });
      assert.equal(activity.isSessionActive(session), false, "the turn's result releases whatever is still held");

      var claude = server.sm.createSessionRaw({});
      claude.vendor = "claude";
      server.bridge.processSDKMessage(claude, { yokeType: "tool_start", blockId: "blk_1", toolId: "tool-2", toolName: "Bash" });
      assert.equal(activity.isSessionActive(claude), false, "Claude does not declare activityTokens");
    } finally {
      registry.unregister("fake");
    }
  });
});

test("the trait, not the name, decides: switching Codex's activityTokens trait off turns its tokens off", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    var activity = lib("session-activity");
    var codex = registry.get("codex");
    var session = server.sm.createSessionRaw({});
    session.vendor = "codex";
    server.bridge.processSDKMessage(session, { yokeType: "tool_start", blockId: "blk_1", toolId: "tool-1", toolName: "Bash" });
    assert.equal(activity.isSessionActive(session), true, "Codex declares activityTokens");

    codex.activityTokens = false;
    try {
      var other = server.sm.createSessionRaw({});
      other.vendor = "codex";
      server.bridge.processSDKMessage(other, { yokeType: "tool_start", blockId: "blk_1", toolId: "tool-9", toolName: "Bash" });
      assert.equal(activity.isSessionActive(other), false);
    } finally {
      codex.activityTokens = true;
    }
  });
});

test("a not-logged-in reply names the agent and its login command from the registry, for a registered fake agent", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    registry.register(fakeDescriptor());
    try {
      var session = server.sm.createSessionRaw({});
      session.vendor = "fake";
      session.responsePreview = "Not logged in · Please run /login";
      server.bridge.processSDKMessage(session, { yokeType: "result", cost: 0, duration: 1, usage: null, sessionId: "s" });
      var auth = historyOf(session, "auth_required");
      assert.equal(auth.length, 1);
      assert.equal(auth[0].text, "Fake Agent is not logged in.");
      assert.equal(auth[0].loginCommand, "fake-agent signin");
      assert.equal(auth[0].vendor, "fake");
    } finally {
      registry.unregister("fake");
    }
  });
});

test("the shipped agents keep their titles and login commands", async function () {
  await withHarness(async function (server) {
    ["claude", "codex"].forEach(function (vendor) {
      var session = server.sm.createSessionRaw({});
      session.vendor = vendor;
      session.responsePreview = "Not logged in · Please run /login";
      server.bridge.processSDKMessage(session, { yokeType: "result", cost: 0, duration: 1, usage: null, sessionId: "s" });
      var auth = historyOf(session, "auth_required")[0];
      assert.equal(auth.text, vendor === "claude" ? "Claude Code is not logged in." : "Codex is not logged in.");
      assert.equal(auth.loginCommand, vendor === "claude" ? "claude auth login" : "codex login --device-auth");
    });
  });
});

test("a notification for a registered fake agent is titled from the registry", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    registry.register(fakeDescriptor());
    try {
      // The sign-in notice as a session raises it: the facts are the registry's.
      var facts = lib("vendor-auth").authRequiredFacts("fake");
      // The registry composes the title and command from the descriptor alone: the
      // literals are the check, not what the notice is built from.
      assert.equal(facts.title, "Fake Agent is not logged in.");
      assert.equal(facts.loginCommand, "fake-agent signin");
      assert.equal(facts.vendor, "fake");
      lib("auth-required-notify").notifyAuthRequired(null, {
        slug: "harness",
        session: server.session,
        title: facts.title,
        vendor: facts.vendor,
        loginCommand: facts.loginCommand,
        linuxUser: null,
        canAutoLogin: false,
      });
      var created = server.feed.list(function (item) { return item.notifyType === "auth_required"; });
      assert.equal(created[0].title, "Fake Agent is not logged in.");
      assert.equal(created[0].meta.loginCommand, "fake-agent signin");
    } finally {
      registry.unregister("fake");
    }
  });
});

test("a session bound to an agent that is not registered is stopped with a named error, not started on a default", async function () {
  await withHarness(async function (server) {
    var session = server.sm.createSessionRaw({});
    session.vendor = "ghost";
    await server.bridge.startQuery(session, "hello", null, null);
    var errors = historyOf(session, "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].text, /Unknown agent: ghost/);
    assert.equal(historyOf(session, "done")[0].code, 1);
    assert.equal(server.queryOptions.length, 0, "no query was created");
  });
});

function boundNotices(session) {
  return historyOf(session, "info").filter(function (m) { return /no recorded agent/.test(m.text); });
}

// A query with no vendor in memory never runs on an unrecorded vendor: the
// vendor comes back from the stored meta; else the session is bound once to the
// project default, recorded in its meta, with one notice; else it is refused.
[
  { name: "the meta's vendor is put back, with no notice", stored: "fake", hasDefault: true, bound: null, refused: false },
  { name: "no meta vendor: bound once to the project default, written to the meta, one notice naming it", stored: null, hasDefault: true, bound: "claude", refused: false },
  { name: "no meta vendor and no default: refused with a visible error, no adapter called", stored: null, hasDefault: false, bound: null, refused: true },
  { name: "the meta cannot be read: refused, nothing bound and the recorded vendor is not overwritten", stored: "fake", hasDefault: true, bound: null, refused: true, metaError: true },
  { name: "restored default emits no second notice", stored: null, hasDefault: true, bound: "claude", refused: false, resumed: true },
].forEach(function (row) {
  test("an empty session vendor at query start: " + row.name, async function () {
    await withHarness(async function (server) {
      var registry = lib("yoke").registry;
      registry.register(fakeDescriptor());
      try {
        var session = server.sm.createSessionRaw({});
        session.cliSessionId = "cli-vendor-restore";
        if (row.stored) session.vendor = row.stored;
        server.sm.saveSessionFile(session);
        session.vendor = undefined;
        if (!row.hasDefault) {
          server.adapter.vendor = "";
          server.sm.defaultVendor = null;
        }
        var realLookup = server.sm.lookupMetaVendor;
        if (row.metaError) {
          server.sm.lookupMetaVendor = function () { return { state: "error", vendor: null }; };
        }
        try {
          await server.bridge.startQuery(session, "hello", null, null);
        } finally {
          server.sm.lookupMetaVendor = realLookup;
        }
        if (row.resumed) {
          // The in-memory vendor is lost again (a reload of the stored session)
          // and the default is gone: the recorded vendor is what is used.
          session.vendor = undefined;
          server.adapter.vendor = "";
          server.sm.defaultVendor = null;
          await server.bridge.startQuery(session, "second", null, null);
        }
        var refusals = historyOf(session, "error").filter(function (m) { return /no recorded agent|could not be read/.test(m.text); });
        if (row.refused) {
          assert.equal(refusals.length, 1);
          assert.match(refusals[0].text, row.metaError ? /could not be read/ : /vendor/);
          assert.equal(historyOf(session, "done")[0].code, 1);
          assert.equal(server.queryOptions.length, 0, "no adapter was called");
          assert.equal(session.vendor, undefined, "nothing was bound");
          assert.equal(server.sm.readMetaVendor(session), row.metaError ? "fake" : null, "nothing was written to the meta");
          assert.equal(boundNotices(session).length, 0);
        } else if (row.bound) {
          assert.equal(refusals.length, 0);
          assert.equal(session.vendor, row.bound, "bound to the project default");
          assert.equal(server.sm.readMetaVendor(session), row.bound, "the bind is written to the meta");
          var notices = boundNotices(session);
          assert.equal(notices.length, 1, "one notice");
          assert.ok(notices[0].text.indexOf(registry.displayNameFor(row.bound)) !== -1, "the notice names the vendor");
        } else {
          assert.equal(refusals.length, 0);
          assert.equal(session.vendor, row.stored, "the vendor was restored from the meta");
          assert.equal(boundNotices(session).length, 0, "restoring from the meta is not a bind");
        }
      } finally {
        registry.unregister("fake");
      }
    });
  });
});

// Fork and rewind choose their adapter by the same resolution as the query.
[
  { name: "the meta's vendor picks the adapter", stored: "fake", hasDefault: true, expectRollback: true },
  { name: "no vendor anywhere and no default: refused, no adapter picked", stored: null, hasDefault: false, expectRollback: false },
].forEach(function (row) {
  test("rewind fork of a session with an empty vendor: " + row.name, async function () {
    await withHarness(async function (server) {
      var registry = lib("yoke").registry;
      registry.register(fakeDescriptor({ capabilities: { fork: true, rewind: true } }));
      lib("session-capabilities").recordCapabilities(server.sm, "fake", null);
      var rolledBack = [];
      server.adapters.fake = Object.assign(fakeAdapter("fake"), {
        forkSession: function (id, opts) { rolledBack.push([id, opts.lastTurnId]); return Promise.resolve({ sessionId: "fork-1" }); },
      });
      try {
        var session = server.sm.createSessionRaw({});
        session.cliSessionId = "cli-vendor-rollback";
        if (row.stored) session.vendor = row.stored;
        server.sm.saveSessionFile(session);
        session.vendor = undefined;
        if (!row.hasDefault) {
          server.adapter.vendor = "";
          server.sm.defaultVendor = null;
        }
        if (row.expectRollback) {
          var forked = await server.bridge.forkSession(session, null, { lastTurnId: "turn-1" });
          assert.deepEqual(forked, { sessionId: "fork-1", useLocalHistory: true, turnIds: null });
          assert.deepEqual(rolledBack, [["cli-vendor-rollback", "turn-1"]]);
        } else {
          await assert.rejects(server.bridge.forkSession(session, null, { lastTurnId: "turn-1" }), /no recorded agent/);
          assert.equal(rolledBack.length, 0);
        }
      } finally {
        delete server.adapters.fake;
        registry.unregister("fake");
      }
    });
  });
});

test("a message of an agent that numbers its turns keeps the turn id on its rewind-index entry and its history record", async function () {
  await withHarness(async function (server) {
    var session = server.sm.createSessionRaw({});
    session.vendor = "claude";
    server.bridge.processSDKMessage(session, { yokeType: "turn_start", uuid: "u-turn", messageType: "user", turnId: "turn-7" });
    server.bridge.processSDKMessage(session, { yokeType: "turn_start", uuid: "u-plain", messageType: "user" });
    assert.deepEqual(session.messageUUIDs.map(function (m) { return m.turnId; }), ["turn-7", undefined], "an agent that names no turn adds no field");
    assert.deepEqual(historyOf(session, "message_uuid").map(function (m) { return m.turnId; }), ["turn-7", undefined]);
  });
});

test("agent identity follows the RESOLVED agentInjection of the default agent: declared true, live false sends no agent option", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    var caps = lib("session-capabilities");

    var withAgent = server.sm.createSessionRaw({});
    withAgent.vendor = "claude";
    withAgent.agentName = "Helper";
    await server.bridge.startQuery(withAgent, "hi", null, null);
    assert.equal(server.queryOptions[0].adapterOptions.CLAUDE.agent, "Helper", "declared and live agree: injected");

    // The live session withdraws the capability; the declaration is untouched.
    caps.recordCapabilities(server.sm, "claude", { agentInjection: false });
    assert.equal(registry.declaredCapabilities("claude").agentInjection, true, "still declared");
    var without = server.sm.createSessionRaw({});
    without.vendor = "claude";
    without.agentName = "Helper";
    await server.bridge.startQuery(without, "hi", null, null);
    assert.equal(server.queryOptions[1].adapterOptions.CLAUDE.agent, undefined, "the guard reads the resolved set");
  });
});

async function fakeSessionAgentOption(advertised) {
  var option;
  var registryMsg;
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    registry.register(fakeDescriptor());
    try {
      assert.equal(registry.declaredCapabilities("fake").agentInjection, true, "declared");
      var served = world.serveVendor(server, "fake", advertised);
      var session = server.sm.createSessionRaw({});
      session.vendor = "fake";
      session.agentName = "Helper";
      await served.bridge.startQuery(session, "hi", null, null);
      assert.equal(served.created.length, 1, "the query started on the fake agent");
      option = served.created[0].adapterOptions.CLAUDE.agent;
      registryMsg = served.sent.filter(function (m) { return m.type === "vendor_registry"; }).pop();
    } finally {
      registry.unregister("fake");
    }
  });
  return { agent: option, registry: registryMsg };
}

test("agent identity follows the RESOLVED agentInjection of a NON-default agent: declared true, live false sends no agent option", async function () {
  var withdrawn = await fakeSessionAgentOption({ agentInjection: false });
  assert.equal(withdrawn.agent, undefined, "its live session withdrew injection: no agent option");
  assert.ok(withdrawn.registry, "recording the live capabilities re-sends the registry");
  assert.equal(withdrawn.registry.vendors.filter(function (v) { return v.id === "fake"; })[0].capabilities.agentInjection, false);

  var silent = await fakeSessionAgentOption({});
  assert.equal(silent.agent, "Helper", "a live session that says nothing leaves the declaration");
});

test("binding a session to an agent decides agent identity on the same resolved set as the query guard", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    var caps = lib("session-capabilities");
    registry.register(fakeDescriptor());
    try {
      var c = world.client();
      server.connect(c.ws);
      server.session.cliSessionId = null; // not yet bound to a CLI

      server.session.agentName = "Helper";
      server.handlers.handleSessionsMessage(c.ws, { type: "set_vendor", vendor: "codex" });
      assert.equal(server.session.vendor, "codex");
      assert.equal(server.session.agentName, null, "Codex has no agentInjection");

      caps.seedCapabilities(server.sm);
      server.session.vendor = null;
      server.session.agentName = "Helper";
      server.handlers.handleSessionsMessage(c.ws, { type: "set_vendor", vendor: "fake" });
      assert.equal(server.session.vendor, "fake");
      assert.equal(server.session.agentName, "Helper", "resolved: the fake agent injects");

      // Declared true, live false: set_vendor clears, exactly where the guard would skip.
      caps.recordCapabilities(server.sm, "fake", { agentInjection: false });
      server.session.vendor = null;
      server.session.agentName = "Helper";
      server.handlers.handleSessionsMessage(c.ws, { type: "set_vendor", vendor: "fake" });
      assert.equal(server.session.agentName, null, "resolved: the fake agent no longer injects");

      server.handlers.handleSessionsMessage(c.ws, { type: "set_vendor", vendor: "ghost" });
      assert.equal(server.session.vendor, "fake", "an unregistered agent is never bound");
    } finally {
      registry.unregister("fake");
    }
  });
});

test("lazy adapter creation hands the init result to the caller, which records the live capabilities", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    registry.register(fakeDescriptor({
      createAdapter: function () {
        var adapter = fakeAdapter("fake");
        adapter.init = function () { return Promise.resolve({ models: [], skills: [], capabilities: { agentInjection: false } }); };
        return adapter;
      },
    }));
    try {
      var yoke = lib("yoke");
      var adapters = {};
      var recorded = null;
      await yoke.lazyCreateAdapter(adapters, "fake", { cwd: server.home }, function (initResult) { recorded = initResult; });
      assert.deepEqual(recorded.capabilities, { agentInjection: false }, "lazy creation hands the init result to the caller");
      assert.ok(adapters.fake, "the adapter is kept");
    } finally {
      registry.unregister("fake");
    }
  });
});

test("warmup records every registered agent's capabilities, so a Claude session in a Codex-default project keeps Auto and Don't ask", async function () {
  await withHarness(async function (server) {
    var yoke = lib("yoke");
    var codexCaps = yoke.registry.declaredCapabilities("codex");
    var codexDefault = {
      vendor: "codex",
      init: function () { return Promise.resolve({ models: [], skills: [], capabilities: codexCaps }); },
      supportedModels: function () { return Promise.resolve([]); },
    };
    var sent = [];
    var bridge = lib("sdk-bridge").createSDKBridge({
      cwd: server.home,
      slug: "codex-default",
      sessionManager: server.sm,
      send: function (m) { sent.push(m); },
      adapter: codexDefault,
      adapters: { codex: codexDefault },
      onProcessingChanged: function () {},
    });
    await bridge.warmup();

    var byVendor = server.sm.capabilitiesByVendor;
    assert.deepEqual(byVendor.claude.permissionModes, ["default", "plan", "acceptEdits", "dontAsk", "auto"], "Claude is not the default, and still declares its modes");
    assert.deepEqual(byVendor.codex.permissionModes, []);

    var c = world.client();
    server.connect(c.ws);
    server.session.vendor = "claude";
    server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: "auto" });
    await world.flush();
    assert.equal(c.inbox.filter(function (m) { return m.type === "error"; }).length, 0, "Auto is not refused for the Claude session");

    var registryMsg = sent.filter(function (m) { return m.type === "vendor_registry"; })[0];
    assert.ok(registryMsg, "the browser is sent the registry");
    assert.deepEqual(registryMsg.vendors.map(function (v) { return v.id; }), ["claude", "codex"]);
  });
});

test("the default agent's recorded capabilities are what its live session advertises, narrowed from the declaration", async function () {
  await withHarness(async function (server) {
    var advertising = {
      vendor: "claude",
      init: function () { return Promise.resolve({ models: [], skills: [], capabilities: { effort: false, steering: true, permissionModes: ["default", "auto"] } }); },
      supportedModels: function () { return Promise.resolve([]); },
    };
    var bridge = lib("sdk-bridge").createSDKBridge({
      cwd: server.home,
      slug: "narrow",
      sessionManager: server.sm,
      send: function () {},
      adapter: advertising,
      adapters: { claude: advertising },
      onProcessingChanged: function () {},
    });
    await bridge.warmup();
    var caps = server.sm.capabilitiesByVendor.claude;
    assert.equal(caps.effort, false, "narrowed by the session");
    assert.deepEqual(caps.permissionModes, ["default", "auto"], "intersected with the session's list");
    assert.equal(caps.rewind, true, "left as declared where the session says nothing");
  });
});

// --- Session management goes to the session's OWN agent ---

// Both shipped agents, answering the session calls and recording each call and the
// options it was made with. Claude's adapter is the harness's own (its methods are
// restored); Codex's is added for the test.
async function withSessionAgents(fn, behaviour) {
  behaviour = behaviour || {};
  await withHarness(async function (server) {
    var calls = [];
    function answer(vendor, method) {
      return function () {
        var args = Array.prototype.slice.call(arguments);
        calls.push({ vendor: vendor, method: method, args: args });
        if (behaviour.refuse && behaviour.refuse[vendor] === method) return Promise.reject(new Error(vendor + " refused " + method));
        if (method === "listSessions") return Promise.resolve((behaviour.rows && behaviour.rows[vendor]) || []);
        if (method === "getSessionInfo") return Promise.resolve((behaviour.info && behaviour.info[vendor]) || null);
        return Promise.resolve();
      };
    }
    var methods = ["getSessionInfo", "listSessions", "renameSession", "archiveSession", "unarchiveSession", "deleteSession"];
    methods.forEach(function (m) { server.adapter[m] = answer("claude", m); });
    server.adapters.codex = Object.assign(fakeAdapter("codex"), {});
    methods.forEach(function (m) { server.adapters.codex[m] = answer("codex", m); });
    try {
      await fn(server, calls);
    } finally {
      methods.forEach(function (m) { delete server.adapter[m]; });
      delete server.adapters.codex;
    }
  });
}

function sessionOf(server, vendor, threadId, fields) {
  var session = server.sm.createSessionRaw({});
  session.vendor = vendor;
  session.cliSessionId = threadId;
  session.title = "Old title";
  Object.assign(session, fields || {});
  server.sm.saveSessionFile(session);
  return session;
}

// A connection of the single-user operator: the implicit owner of every session.
function operator() {
  var c = world.client();
  c.ws._clagenticAuthenticated = true;
  return c;
}

function settle() { return new Promise(function (resolve) { setTimeout(resolve, 30); }); }
function callsOn(calls, vendor, method) {
  return calls.filter(function (c) { return c.vendor === vendor && (!method || c.method === method); });
}

[
  { sessionVendor: "claude", defaultVendor: "codex" },
  { sessionVendor: "codex", defaultVendor: "claude" },
].forEach(function (row) {
  test("a " + row.sessionVendor + " session renamed in a " + row.defaultVendor + "-default project reaches only its own agent, in its own environment", async function () {
    await withSessionAgents(async function (server, calls) {
      server.sm.defaultVendor = row.defaultVendor;
      var session = sessionOf(server, row.sessionVendor, "cli-routed-" + row.sessionVendor);
      var c = operator();
      server.connect(c.ws);
      server.handlers.handleSessionsMessage(c.ws, { type: "rename_session", id: session.localId, title: "Operator title" });
      await settle();

      var other = row.sessionVendor === "claude" ? "codex" : "claude";
      assert.equal(callsOn(calls, other).length, 0, "no call reaches the other agent");
      var own = callsOn(calls, row.sessionVendor, "renameSession");
      assert.equal(own.length, 1);
      assert.deepEqual(own[0].args.slice(0, 2), ["cli-routed-" + row.sessionVendor, "Operator title"]);
      assert.equal("runtimeEnv" in own[0].args[2], row.sessionVendor === "codex", "only an agent that keeps its own servers is told the environment");
      assert.equal(c.inbox.filter(function (m) { return m.type === "error"; }).length, 0, "no runtimeEnv rejection");
    });
  });
});

test("a rename the agent refuses keeps the console title and tells the client, visibly", async function () {
  await withSessionAgents(async function (server, calls) {
    var session = sessionOf(server, "codex", "cli-rename-refused");
    var c = operator();
    server.connect(c.ws);
    c.inbox.length = 0;
    server.handlers.handleSessionsMessage(c.ws, { type: "rename_session", id: session.localId, title: "Kept here" });
    await settle();
    assert.equal(callsOn(calls, "codex", "renameSession").length, 1);
    assert.equal(session.title, "Kept here", "the console title stands");
    var shown = c.inbox.filter(function (m) { return m.type === "error"; });
    assert.equal(shown.length, 1);
    assert.match(shown[0].text, /Renamed here, but the session's agent could not take the new name: codex refused renameSession/);
  }, { refuse: { codex: "renameSession" } });
});

// Every vendor session call builds its options through the one primitive, so in
// os-users mode every agent is told the account, whichever method it is, and only
// an agent that keeps its own servers is told the environment.
[
  { shape: "list", call: function (b) { return b.listVendorSessions("codex", { linuxUser: "root" }); }, method: "listSessions" },
  { shape: "info", call: function (b) { return b.findVendorSessionInfo("cli-os-x", { linuxUser: "root" }); }, method: "getSessionInfo" },
  { shape: "rename", call: function (b, s) { return b.renameVendorSession(s, "t"); }, method: "renameSession" },
  { shape: "archive", call: function (b, s) { return b.setVendorSessionArchived(s, true); }, method: "archiveSession" },
  { shape: "unarchive", call: function (b, s) { return b.setVendorSessionArchived(s, false); }, method: "unarchiveSession" },
  { shape: "delete", call: function (b, s) { return b.deleteVendorSession(s); }, method: "deleteSession" },
  { shape: "fork", call: function (b, s) { return b.forkSession(s, null, { lastTurnId: "t1" }); }, method: "forkSession" },
].forEach(function (row) {
  test("os-users mode, " + row.shape + ": the options name the account for every agent, the environment for a server-keeping one", async function () {
    var server = await world.createServer({ users: [{ id: "u-os", username: "osuser", role: "user", linuxUser: "root" }] });
    try {
      var calls = [];
      function spy(vendor) {
        var a = fakeAdapter(vendor);
        ["listSessions", "getSessionInfo", "renameSession", "archiveSession", "unarchiveSession", "deleteSession", "forkSession"].forEach(function (m) {
          a[m] = function () { calls.push({ vendor: vendor, method: m, opts: arguments[arguments.length - 1] }); return Promise.resolve(m === "forkSession" ? { sessionId: "f" } : (m === "listSessions" ? [] : null)); };
        });
        return a;
      }
      var adapters = { claude: spy("claude"), codex: spy("codex") };
      var bridge = lib("sdk-bridge").createSDKBridge({
        cwd: server.home, slug: "os", sessionManager: server.sm, send: function () {},
        adapter: adapters.claude, adapters: adapters, osUsers: true, onProcessingChanged: function () {},
      });
      var results = {};
      for (var vendor of ["claude", "codex"]) {
        var session = sessionOf(server, vendor, "cli-os-" + vendor, { ownerId: "u-os" });
        await row.call(bridge, session).catch(function (e) { results[vendor] = e; });
      }
      var own = calls.filter(function (c) { return c.method === row.method; });
      var codexCall = own.filter(function (c) { return c.vendor === "codex"; })[0];
      assert.ok(codexCall, row.shape + ": reached Codex (" + (results.codex && results.codex.message) + ")");
      assert.equal(codexCall.opts.runtimeEnv, null);
      assert.equal(codexCall.opts.linuxUser, "root", "the account is named");
      var claudeCall = own.filter(function (c) { return c.vendor === "claude"; })[0];
      if (claudeCall) {
        assert.equal("runtimeEnv" in claudeCall.opts, false);
        assert.equal(claudeCall.opts.linuxUser, "root", "the account is named");
      }
    } finally {
      server.shutdown();
      world.removeHome(server.home);
    }
  });
});

test("two archive requests in flight for one session ask the agent once and report no error", async function () {
  await withSessionAgents(async function (server, calls) {
    var c = operator();
    server.connect(c.ws);
    var session = sessionOf(server, "codex", "cli-arch-twice");
    c.inbox.length = 0;
    server.handlers.handleSessionsMessage(c.ws, { type: "archive_session", id: session.localId });
    server.handlers.handleSessionsMessage(c.ws, { type: "archive_session", id: session.localId });
    await settle();
    assert.equal(callsOn(calls, "codex", "archiveSession").length, 1, "the second finds the session archived");
    assert.equal(session.archived, true);
    assert.equal(c.inbox.filter(function (m) { return m.type === "error"; }).length, 0);
  });
});

// The resume path asks an agent about a session the console has no record of: any
// loaded agent that lists sessions, each in its own environment, never the
// project default adapter alone.
test("looking up an unrecorded session asks every listing agent in its own environment", async function () {
  await withSessionAgents(async function (server, calls) {
    var info = await server.bridge.findVendorSessionInfo("cli-unrecorded");
    assert.equal(info.summary, "a codex thread");
    var asked = calls.filter(function (x) { return x.method === "getSessionInfo"; });
    assert.deepEqual(asked.map(function (x) { return x.vendor; }), ["claude", "codex"]);
    assert.equal("runtimeEnv" in asked[0].args[1], false);
    assert.equal(asked[1].args[1].runtimeEnv, null, "an agent that keeps its own servers is told the environment");
  }, { info: { codex: { sessionId: "cli-unrecorded", summary: "a codex thread" } } });
});

test("the console's first-line title is sent only to an agent that takes it as its own title", async function () {
  await withSessionAgents(async function (server, calls) {
    var claude = sessionOf(server, "claude", "cli-prov-claude");
    var codex = sessionOf(server, "codex", "cli-prov-codex");
    await server.bridge.renameVendorSession(claude, "first line", { provisional: true });
    await server.bridge.renameVendorSession(codex, "first line", { provisional: true });
    assert.equal(callsOn(calls, "claude", "renameSession").filter(function (c) { return c.args[0] === "cli-prov-claude"; }).length, 1);
    assert.equal(callsOn(calls, "codex", "renameSession").filter(function (c) { return c.args[0] === "cli-prov-codex"; }).length, 0);
  });
});

test("migrating titles asks each session's own agent, and never one that cannot list and rename", async function () {
  var registry = null;
  try {
    await withSessionAgents(async function (server, calls) {
      registry = lib("yoke").registry;
      registry.register(fakeDescriptor({ capabilities: { sessionList: true, sessionRename: false } }));
      lib("session-capabilities").recordCapabilities(server.sm, "fake", null);
      server.adapters.fake = Object.assign(fakeAdapter("fake"), {
        listSessions: function () { calls.push({ vendor: "fake", method: "listSessions" }); return Promise.resolve([]); },
        renameSession: function () { calls.push({ vendor: "fake", method: "renameSession" }); return Promise.resolve(); },
      });
      try {
        sessionOf(server, "claude", "cli-mig-claude", { title: "Claude title", titleProvisional: true });
        sessionOf(server, "codex", "cli-mig-codex-manual", { title: "Codex manual", titleManuallySet: true });
        sessionOf(server, "codex", "cli-mig-codex-first-line", { title: "Codex first line", titleProvisional: true });
        sessionOf(server, "fake", "cli-mig-fake", { title: "Fake title", titleManuallySet: true });
        server.sm.migrateSessionTitles(server.bridge);
        await settle();

        assert.equal(callsOn(calls, "fake").length, 0, "an agent without sessionRename is never asked or told");
        assert.deepEqual(callsOn(calls, "claude", "renameSession").map(function (c) { return c.args[0]; }), ["cli-mig-claude"]);
        assert.deepEqual(callsOn(calls, "codex", "renameSession").map(function (c) { return c.args[0]; }), ["cli-mig-codex-manual"], "only the operator's own title reaches Codex");
        assert.equal(callsOn(calls, "claude", "listSessions").length, 1);
        assert.equal(callsOn(calls, "codex", "listSessions").length, 1);
        assert.equal(callsOn(calls, "codex", "listSessions")[0].args[0].runtimeEnv, null, "listed in the environment no session adds to");
      } finally {
        delete server.adapters.fake;
      }
    });
  } finally {
    if (registry) registry.unregister("fake");
  }
});

function archiveRequest(server, c, type, session) {
  c.inbox.length = 0;
  server.handlers.handleSessionsMessage(c.ws, { type: type, id: session.localId });
}

test("archive: the agent's own call must succeed first; a failure is reported and changes nothing; an agent that cannot archive is refused with the ledger reason", async function () {
  await withSessionAgents(async function (server, calls) {
    var c = operator();
    server.connect(c.ws);

    var codex = sessionOf(server, "codex", "cli-arch-codex");
    archiveRequest(server, c, "archive_session", codex);
    await settle();
    assert.deepEqual(callsOn(calls, "codex", "archiveSession").map(function (x) { return x.args[0]; }), ["cli-arch-codex"]);
    assert.equal(codex.archived, true);
    assert.equal(server.sm.readMetaVendor(codex), "codex", "the session file is kept");
    var listed = c.inbox.filter(function (m) { return m.type === "session_list"; }).pop();
    assert.equal(listed.sessions.filter(function (s) { return s.id === codex.localId; })[0].archived, true);

    archiveRequest(server, c, "unarchive_session", codex);
    await settle();
    assert.equal(callsOn(calls, "codex", "unarchiveSession").length, 1);
    assert.equal(codex.archived, false);

    var claude = sessionOf(server, "claude", "cli-arch-claude");
    archiveRequest(server, c, "archive_session", claude);
    await settle();
    assert.equal(callsOn(calls, "claude", "archiveSession").length, 0, "Claude does not declare sessionArchive: not called");
    assert.equal(!!claude.archived, false);
    var refused = c.inbox.filter(function (m) { return m.type === "error"; });
    assert.equal(refused.length, 1);
    assert.match(refused[0].text, /This agent cannot archive its own sessions\./);
  });

  await withSessionAgents(async function (server, calls) {
    var c = operator();
    server.connect(c.ws);
    var codex = sessionOf(server, "codex", "cli-arch-refused");
    archiveRequest(server, c, "archive_session", codex);
    await settle();
    assert.equal(!!codex.archived, false, "the console's state is unchanged");
    var failed = c.inbox.filter(function (m) { return m.type === "error"; });
    assert.equal(failed.length, 1);
    assert.match(failed[0].text, /Could not archive this session: codex refused archiveSession/);
  }, { refuse: { codex: "archiveSession" } });
});

test("delete with the agent's own session: opt-in, the agent's call first, and a failure or an agent without sessionDelete deletes nothing", async function () {
  await withSessionAgents(async function (server, calls) {
    var c = operator();
    server.connect(c.ws);

    var plain = sessionOf(server, "codex", "cli-del-plain");
    server.handlers.handleSessionsMessage(c.ws, { type: "delete_session", id: plain.localId });
    await settle();
    assert.equal(server.sm.sessions.has(plain.localId), false);
    assert.equal(callsOn(calls, "codex", "deleteSession").length, 0, "default off: the agent's thread is kept");

    var both = sessionOf(server, "codex", "cli-del-both");
    server.handlers.handleSessionsMessage(c.ws, { type: "delete_session", id: both.localId, deleteVendorSession: true });
    await settle();
    assert.deepEqual(callsOn(calls, "codex", "deleteSession").map(function (x) { return x.args[0]; }), ["cli-del-both"]);
    assert.equal(server.sm.sessions.has(both.localId), false);

    var claude = sessionOf(server, "claude", "cli-del-claude");
    c.inbox.length = 0;
    server.handlers.handleSessionsMessage(c.ws, { type: "delete_session", id: claude.localId, deleteVendorSession: true });
    await settle();
    assert.equal(server.sm.sessions.has(claude.localId), true, "nothing was deleted");
    assert.equal(callsOn(calls, "claude", "deleteSession").length, 0);
    assert.match(c.inbox.filter(function (m) { return m.type === "error"; })[0].text, /This agent cannot delete its own sessions\./);
  });

  await withSessionAgents(async function (server) {
    var c = operator();
    server.connect(c.ws);
    var kept = sessionOf(server, "codex", "cli-del-refused");
    server.handlers.handleSessionsMessage(c.ws, { type: "delete_session", id: kept.localId, deleteVendorSession: true });
    await settle();
    assert.equal(server.sm.sessions.has(kept.localId), true);
    assert.match(c.inbox.filter(function (m) { return m.type === "error"; })[0].text, /nothing was deleted: codex refused deleteSession/);
  }, { refuse: { codex: "deleteSession" } });
});

test("the import picker asks every agent that lists its sessions, tags each row with its agent, and one agent failing hides no other", async function () {
  var rows = {
    claude: [{ sessionId: "c-1", summary: "a claude session", createdAt: 1000, lastModified: 2000 }, { sessionId: "known-1", summary: "already here", createdAt: 1, lastModified: 2 }],
    codex: [{ sessionId: "x-1", summary: "a codex thread", createdAt: 3000, lastModified: 4000, gitBranch: "main" }],
  };
  await withSessionAgents(async function (server, calls) {
    sessionOf(server, "claude", "known-1");
    var c = operator();
    server.connect(c.ws);
    c.inbox.length = 0;
    server.handlers.handleSessionsMessage(c.ws, { type: "list_cli_sessions" });
    await settle();
    var list = c.inbox.filter(function (m) { return m.type === "cli_session_list"; })[0];
    assert.deepEqual(list.sessions.map(function (s) { return [s.sessionId, s.vendor]; }).sort(), [["c-1", "claude"], ["x-1", "codex"]], "rows are tagged by agent; sessions the console already has are left out");
    assert.equal(list.sessions.filter(function (s) { return s.sessionId === "x-1"; })[0].gitBranch, "main");
  }, { rows: rows });

  await withSessionAgents(async function (server) {
    var c = operator();
    server.connect(c.ws);
    c.inbox.length = 0;
    server.handlers.handleSessionsMessage(c.ws, { type: "list_cli_sessions" });
    await settle();
    var list = c.inbox.filter(function (m) { return m.type === "cli_session_list"; })[0];
    assert.deepEqual(list.sessions.map(function (s) { return s.sessionId; }), ["c-1", "known-1"], "Claude's rows are listed though Codex failed");
  }, { rows: rows, refuse: { codex: "listSessions" } });
});

test("recheck_vendors looks again and tells every client which agents are installed now", async function () {
  await withHarness(async function (server) {
    var registry = lib("yoke").registry;
    var present = false;
    registry.register(fakeDescriptor({ probeInstalled: function () { return present; } }));
    try {
      var c = world.client();
      server.connect(c.ws);
      await server.bridge.warmup();
      var first = c.inbox.filter(function (m) { return m.type === "vendor_registry"; }).pop();
      assert.equal(first.vendors.filter(function (v) { return v.id === "fake"; })[0].installed, false);

      present = true;
      c.inbox.length = 0;
      server.handlers.handleSessionsMessage(c.ws, { type: "recheck_vendors" });
      var after = c.inbox.filter(function (m) { return m.type === "vendor_registry"; }).pop();
      assert.ok(after, "the registry is re-sent");
      var fake = after.vendors.filter(function (v) { return v.id === "fake"; })[0];
      assert.equal(fake.installed, true, "the newly installed agent is no longer disabled");
      assert.equal(fake.installHint, "Install fake-agent.");
    } finally {
      registry.unregister("fake");
    }
  });
});
