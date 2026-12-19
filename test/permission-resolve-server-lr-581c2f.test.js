"use strict";
// Server-side coverage for the permission resolve path: a grant still lands
// after a long-open request, an unknown/stale response is answered explicitly,
// and every path that ends a request withdraws its activity feed item.

var nodeTest = require("node:test");
var test = nodeTest.test;
var describe = nodeTest.describe;
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");

var { createSDKBridge } = require("../lib/sdk-bridge");
var { attachSessions } = require("../lib/project-sessions");
var activityFeed = require("../lib/activity-feed");

var IDLE_TIMEOUT_MS = 30 * 60 * 1000;

// A real feed over a file in the given directory: what a page is shown for a
// request is its feed item, mirrored by the notify bridge.
function makeFeed(dir) {
  var feed = activityFeed.createActivityFeed({
    forEachConnection: function () {},
    projectAccess: { canAccess: function () { return true; } },
    isMultiUser: function () { return false; },
    itemsFile: path.join(dir, "activity-feed.json"),
    acksFile: path.join(dir, "activity-acks.json"),
  });
  activityFeed.install(feed);
  return feed;
}

function promptIds(feed) {
  return feed.list(function (item) { return item.source === "prompt"; }).map(function (item) { return item.requestId; }).sort();
}

test.afterEach(function () {
  activityFeed.uninstall(activityFeed.installed());
});

function makeSessionManager(tmpHome) {
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  var origHome = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = tmpHome;
  var sessionsModule;
  try {
    sessionsModule = require("../lib/sessions");
  } finally {
    if (origHome === undefined) delete process.env.CLAGENTIC_HOME;
    else process.env.CLAGENTIC_HOME = origHome;
  }
  return sessionsModule.createSessionManager({
    cwd: tmpHome,
    send: function () {},
    sendTo: function () {},
    sendEach: function () {},
  });
}

function makeHarness() {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-perm-resolve-"));
  var feed = makeFeed(tmpHome);
  var sm = makeSessionManager(tmpHome);
  var adapter = {
    vendor: "claude",
    createQuery: function () { throw new Error("not used"); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
  };
  var bridge = createSDKBridge({
    cwd: tmpHome,
    slug: "test-perm-resolve",
    sessionManager: sm,
    send: function () {},
    adapter: adapter,
    adapters: { claude: adapter },
    onProcessingChanged: function () {},
  });
  var sent = [];
  var handlers = attachSessions({
    cwd: tmpHome, slug: "test-perm-resolve", osUsers: false, currentVersion: "0.0.0",
    sm: sm, sdk: bridge, tm: null, clients: [], opts: {},
    send: function () {},
    sendTo: function (ws, msg) { sent.push(msg); },
    sendToAdmins: function () {},
    sendToSession: function () {},
    sendToSessionOthers: function () {},
    usersModule: { isMultiUser: function () { return false; } },
    userPresence: null, pushModule: null,
    getSessionForWs: function (ws) { return ws._session || null; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: function () { return true; },
    getOsUserInfoForWs: function () { return null; },
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: function () {},
    broadcastPresence: function () {},
    adapter: null,
    getProjectList: function () { return []; },
    getProjectCount: function () { return 0; },
    getScheduleCount: function () { return 0; },
  });
  return { tmpHome: tmpHome, sm: sm, bridge: bridge, handlers: handlers, feed: feed, sent: sent };
}

function cleanup(h) {
  fs.rmSync(h.tmpHome, { recursive: true, force: true });
}

// Characterization / guard, not a regression test: this passes on main before
// the fix. The server path already held for a long-open card (MILLER lr-b75006,
// comment seq 3); the defect was client-side. Kept to guard that path.
describe("characterization: long-open permission request (existing behaviour)", function () {
test("survives the idle reaper and allow_always still resolves and persists the grant", async function (t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  var h = makeHarness();
  try {
    var session = h.sm.createSessionRaw({});
    session.cliSessionId = "sess-perm-resolve-idle";
    var closed = false;
    session.queryInstance = { close: function () { closed = true; } };
    session.isProcessing = true;
    // Already past the idle window, so only the isProcessing guard can save it.
    session.lastActivityAt = Date.now() - IDLE_TIMEOUT_MS - 60 * 1000;
    session.pendingPermissions = {};
    h.sm.sessions.set(session.localId, session);

    var grantKey = "Bash";
    var decision = h.bridge.handleCanUseTool(session, "Bash", { command: "find . -name x" }, { toolUseID: "tu-1", signal: null });
    var requestId = Object.keys(session.pendingPermissions)[0];
    assert.ok(requestId, "a pending permission must be registered");

    h.bridge.startIdleReaper();
    t.mock.timers.tick(IDLE_TIMEOUT_MS + 5 * 60 * 1000);
    h.bridge.stopIdleReaper();

    assert.equal(closed, false, "the reaper must not close a session that is still processing");
    assert.ok(session.pendingPermissions[requestId], "the request must still be pending after the idle window");

    h.handlers.handleSessionsMessage({ _session: session }, { type: "permission_response", requestId: requestId, decision: "allow_always" });

    var result = await decision;
    assert.equal(result.behavior, "allow");
    assert.equal(session.allowedTools[grantKey], true, "the grant is the whole tool");
    var sm2 = makeSessionManager(h.tmpHome);
    var rebuilt = null;
    sm2.sessions.forEach(function (s) { if (s.cliSessionId === "sess-perm-resolve-idle") rebuilt = s; });
    assert.ok(rebuilt, "session must be rehydrated from disk");
    assert.equal(rebuilt.allowedTools[grantKey], session.allowedTools[grantKey], "the grant must persist across rehydration");
  } finally {
    t.mock.timers.reset();
    cleanup(h);
  }
});
});

test("resolving a request withdraws its feed item", function () {
  var h = makeHarness();
  try {
    var session = h.sm.createSessionRaw({});
    session.pendingPermissions = {};
    h.sm.sessions.set(session.localId, session);
    var decision = h.bridge.handleCanUseTool(session, "Write", { file_path: "/tmp/x" }, { toolUseID: "tu-2", signal: null });
    var requestId = Object.keys(session.pendingPermissions)[0];
    assert.ok(requestId, "a pending permission must be registered");
    assert.deepEqual(promptIds(h.feed), [requestId], "the request is a prompt item while it waits");

    h.handlers.handleSessionsMessage({ _session: session }, { type: "permission_response", requestId: requestId, decision: "allow" });

    assert.deepEqual(promptIds(h.feed), []);
    return decision;
  } finally {
    cleanup(h);
  }
});

test("a response for an unknown request gets an explicit stale reply and leaves another prompt's item alone", function () {
  var h = makeHarness();
  try {
    var session = h.sm.createSessionRaw({});
    session.pendingPermissions = {};
    h.sm.sessions.set(session.localId, session);
    h.bridge.handleCanUseTool(session, "Write", { file_path: "/tmp/x" }, { toolUseID: "tu-4", signal: null });
    var held = promptIds(h.feed);
    assert.equal(held.length, 1);
    // A page still shows an item for a request the registry no longer knows.
    var real = h.feed.list(function (item) { return item.source === "prompt"; })[0];
    require("../lib/notify").notifyFor(null).notify("permission_request",
      { slug: real.slug || "", sessionId: session.localId, requestId: "does-not-exist" }, { banner: { toolName: "Bash" } }, { ownerId: null });
    assert.deepEqual(promptIds(h.feed), held.concat(["does-not-exist"]).sort(), "the stale request has its item");

    h.handlers.handleSessionsMessage({ _session: session }, { type: "permission_response", requestId: "does-not-exist", decision: "allow_always" });

    assert.deepEqual(h.sent, [{ type: "permission_cancel", requestId: "does-not-exist", reason: "stale" }]);
    assert.deepEqual(promptIds(h.feed), held, "the stale request's item is withdrawn, and only that one");
  } finally {
    cleanup(h);
  }
});

test("a response with no resolvable session still gets a stale reply", function () {
  var h = makeHarness();
  try {
    h.handlers.handleSessionsMessage({}, { type: "permission_response", requestId: "orphan", decision: "allow" });
    assert.deepEqual(h.sent, [{ type: "permission_cancel", requestId: "orphan", reason: "stale" }]);
  } finally {
    cleanup(h);
  }
});

test("aborting a pending request withdraws its feed item", function () {
  var h = makeHarness();
  try {
    var session = h.sm.createSessionRaw({});
    session.pendingPermissions = {};
    var ac = new AbortController();
    var decision = h.bridge.handleCanUseTool(session, "Write", { file_path: "/tmp/x" }, { toolUseID: "tu-3", signal: ac.signal });
    var requestId = Object.keys(session.pendingPermissions)[0];
    assert.ok(requestId, "a pending permission must be registered");
    assert.deepEqual(promptIds(h.feed), [requestId]);

    ac.abort();

    assert.deepEqual(promptIds(h.feed), []);
    return decision;
  } finally {
    cleanup(h);
  }
});

test("a core resolve removes only the matching permission item from the feed", function () {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-perm-notif-"));
  try {
    var feed = makeFeed(tmpHome);
    var core = require("../lib/notify").notifyFor(null);
    function raise(requestId) {
      core.notify("permission_request", { slug: "p", sessionId: 1, requestId: requestId },
        { push: { title: "t", body: "b" }, banner: { toolName: "Bash" } }, { ownerId: null });
    }
    raise("r1");
    raise("r2");
    assert.deepEqual(promptIds(feed), ["r1", "r2"]);

    core.resolve({ slug: "p", sessionId: 1, requestId: "r1" }, { ownerId: null });
    assert.deepEqual(promptIds(feed), ["r2"]);
    core.resolve({ slug: "p", sessionId: 1, requestId: "unknown" }, { ownerId: null });
    assert.deepEqual(promptIds(feed), ["r2"]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// No permission resolver survives a restart, so a persisted permission item
// would offer buttons nothing can answer: only what finished is kept.
test("a restarted feed drops permission items and keeps what finished", async function () {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-perm-notif-restart-"));
  try {
    var first = makeFeed(tmpHome);
    var core = require("../lib/notify").notifyFor(null);
    core.notify("permission_request", { slug: "p", sessionId: 1, requestId: "r1" },
      { push: { title: "t", body: "b" }, banner: { toolName: "Bash" } }, { ownerId: null });
    core.notify("response_done", { slug: "p", sessionId: 1 }, { push: { title: "Done", body: "" } }, { ownerId: null });
    assert.equal(first.list().length, 2);
    await first.flush();

    var restarted = makeFeed(tmpHome);
    assert.deepEqual(restarted.list().map(function (item) { return item.notifyType; }), ["response_done"]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
