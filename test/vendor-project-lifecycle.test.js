"use strict";
// The project context, end to end over a real WebSocket: what a non-default
// agent's live session advertises is recorded and re-sent to the clients, and
// a project shuts down the runtimes that belong to it and only those. Both
// agents here are fakes whose ids are neither of the shipped agents', so the
// outcome can only come from what they declare.

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var { pathToFileURL } = require("url");
var harness = require("./access-harness");
var browsers = require("./helpers/session-browser");

var PER_PROJECT = "acme-project";
var SHARED = "acme-shared";

var H = null;
// What the stand-in Claude adapter's warm-up waits for.
var warmupGate = Promise.resolve();
var shutdownCalls = [];

function fakeDescriptor(id, perProjectRuntime) {
  return {
    id: id,
    displayName: id,
    priority: 99,
    binaryNames: [id],
    probeInstalled: function () { return true; },
    checkAuth: function () { return true; },
    installHint: "Install " + id + ".",
    loginCommand: id + " signin",
    osUsersSupported: false,
    needsRuntimeEnv: false,
    perProjectRuntime: perProjectRuntime,
    ownedEnvNames: [],
    nativeInstructionFiles: [],
    interruptMessage: "Stopped.",
    capabilities: { agentInjection: true, permissionModes: ["default", "auto"] },
    createAdapter: function () {
      return {
        vendor: id,
        // The live session withdraws agent injection and one permission mode.
        init: function () {
          return Promise.resolve({ models: [], skills: [], capabilities: { agentInjection: false, permissionModes: ["default"] } });
        },
        supportedModels: function () { return Promise.resolve([]); },
        createToolServer: function () { return {}; },
        createQuery: function () { return Promise.resolve({}); },
        shutdown: function () { shutdownCalls.push(id); return Promise.resolve(true); },
      };
    },
  };
}

test.before(async function () {
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }],
    projects: ["life", "late", "nobody"].map(function (slug) { return { slug: slug, visibility: "public", ownerKey: "alice" }; }),
    beforeServer: function () {
      var registry = require("../lib/yoke").registry;
      registry.register(fakeDescriptor(PER_PROJECT, true));
      registry.register(fakeDescriptor(SHARED, false));
      browsers.standIns();
      var claude = require("../lib/yoke/adapters/claude");
      var create = claude.createClaudeAdapter;
      claude.createClaudeAdapter = function (opts) {
        var adapter = create(opts);
        var init = adapter.init;
        adapter.init = function (o) { return warmupGate.then(function () { return init(o); }); };
        return adapter;
      };
    },
  });
});

test.after(async function () {
  if (H) await H.stop();
});

function entryFor(message, id) {
  return message.vendors.filter(function (v) { return v.id === id; })[0];
}

test("get_vendor_models records a non-default agent's live capabilities and re-sends the registry to the clients", async function () {
  var c = await H.connect("life", "alice");
  var observer = await H.connect("life", "alice");
  c.send({ type: "get_vendor_models", vendor: PER_PROJECT });
  function narrowed(m) {
    return m.type === "vendor_registry" && entryFor(m, PER_PROJECT).capabilities.agentInjection === false;
  }
  var mine = await c.waitFor(narrowed);
  assert.deepEqual(entryFor(mine, PER_PROJECT).capabilities.permissionModes, ["default"], "the live session's list narrows the declaration");
  var theirs = await observer.waitFor(narrowed);
  assert.equal(entryFor(theirs, PER_PROJECT).capabilities.agentInjection, false, "every client of the project is told");
});

// The page's own handler, fed what one page was sent.
var page = null;
async function shownModel(client, vendor, sessionId) {
  if (!page) {
    require("./helpers/fake-browser-globals.js").installBrowserGlobals({ sockets: [] });
    var url = function (name) { return pathToFileURL(path.join(__dirname, "..", "lib", "public", "modules", name)).href; };
    var stores = await import(url("store.js"));
    stores.createStore({});
    page = { handlers: await import(url("app-messages.js")), store: stores.store };
  }
  page.store.set({ currentVendor: vendor, activeSessionId: sessionId, vendorSelectionLocked: false, currentModel: "before" });
  client.inbox.filter(function (m) { return m.type === "model_info"; }).forEach(function (m) { page.handlers.processMessage(m); });
  return page.store.get("currentModel");
}

async function newPage(vendor, model, slug) {
  var client = await H.connect(slug || "life", "alice");
  await harness.settle();
  client.inbox.length = 0;
  client.send({ type: "new_session", vendor: vendor });
  client.sessionId = (await client.waitFor(function (m) { return m.type === "session_switched"; })).id;
  await harness.settle();
  client.inbox.length = 0;
  if (model) {
    client.send({ type: "set_model", model: model });
    await client.waitFor(function (m) { return m.type === "model_info" && m.model === model; });
  }
  return client;
}

function setModels(slug) {
  var sm = browsers.contextOf(H, slug).sm;
  sm.modelsByVendor = { claude: ["project-model", "own-model"] };
  sm.modelsByVendor[SHARED] = ["other-model"];
  sm.currentModel = "project-model";
  return sm;
}

// The first page of a project starts its warm-up; it ends when this is called.
function holdWarmup() {
  var release;
  warmupGate = new Promise(function (resolve) { release = resolve; });
  return release;
}

// Each row sends a model_info after the session's own one has arrived.
[
  {
    name: "the end of the warm-up",
    send: async function () {
      var release = holdWarmup();
      setModels("late");
      var mine = await newPage("claude", "own-model", "late");
      var other = await newPage("claude", null, "late");
      var foreign = await newPage(SHARED, "other-model", "late");
      other.inbox.length = 0;
      release();
      await other.waitFor(function (m) { return m.type === "model_info"; });
      await harness.settle(200);
      assert.equal(await shownModel(mine, "claude", mine.sessionId), "own-model");
      assert.equal(await shownModel(other, "claude", other.sessionId), "project-model", "a session with no model of its own");
      assert.equal(await shownModel(foreign, SHARED, foreign.sessionId), "before", "a session of another agent keeps what it has");

      release = holdWarmup();
      setModels("nobody");
      (await newPage("claude", "own-model", "nobody")).ws.close();
      await harness.settle();
      release();
      await harness.settle(200);
    },
  },
  {
    name: "the answer to get_vendor_models",
    send: async function () {
      var sm = setModels("life");
      var mine = await newPage("claude", "own-model");
      mine.send({ type: "get_vendor_models", vendor: "claude" });
      await browsers.until(function () { return mine.inbox.filter(function (m) { return m.type === "model_info"; }).length === 2; });
      assert.equal(await shownModel(mine, "claude", mine.sessionId), "own-model");
      mine.inbox.length = 0;
      mine.send({ type: "get_vendor_models", vendor: SHARED });
      await mine.waitFor(function (m) { return m.type === "model_info"; });
      assert.equal(await shownModel(mine, SHARED, mine.sessionId), "other-model", "another agent's default, never the model of the agent before");
      var seeded = await newPage(SHARED);
      sm.sessions.get(seeded.sessionId).model = "project-model";
      seeded.send({ type: "get_vendor_models", vendor: SHARED });
      await seeded.waitFor(function (m) { return m.type === "model_info"; });
      assert.equal(await shownModel(seeded, SHARED, seeded.sessionId), "other-model", "a new session given a model its agent does not list");
    },
  },
].forEach(function (row) {
  test("a page keeps showing its session's model after " + row.name, row.send);
});

test("removing a project shuts down the runtimes that belong to it and leaves a shared one running", async function () {
  assert.equal(shutdownCalls.indexOf(SHARED), -1);
  H.relay.removeProject("life");
  await harness.settle(200);
  assert.deepEqual(shutdownCalls.filter(function (id) { return id === PER_PROJECT; }), [PER_PROJECT], "the per-project runtime is shut down once");
  assert.equal(shutdownCalls.indexOf(SHARED), -1, "the shared runtime keeps running");
});
