"use strict";

// The system notifications (a missing sign-in, the build-update offer, a newer
// release) go through the notification core: one registration each, collapse
// and close from the core, the audience a property of the type, and the tap
// routed by the shared router. Plus the direct-message deep link's durable
// fallback.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

// The feed persists under the console config directory: keep it off the host's
// own.
process.env.CLAGENTIC_CONSOLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "notify-system-"));

var notifyApi = require("../lib/notify");
var { SYSTEM_TYPES } = require("../lib/notify/types");
var payloads = require("../lib/notify/payload");
var sw = require("../lib/public/notify-sw-logic.js");
var NotifyTarget = require("../lib/public/notify-target.js");
var { notifyAuthRequired } = require("../lib/auth-required-notify");
var buildNotify = require("../lib/build-update-notify");
var { createStandingOffer } = require("../lib/build-update-standing");
var { composeNotice } = require("../lib/build-update-offer");
var { createAudience } = require("../lib/activity-feed/audience");
var { specOf } = require("../lib/activity-feed/producers/notify-items");
var testFeed = require("./helpers/test-feed");
var { setupToolsEnv, moduleUrl } = require("./fake-dom-prompt-cards");

function spyPush() {
  var calls = [];
  return {
    calls: calls,
    sendPush: function (p) { calls.push({ to: "everyone", payload: p }); },
    sendPushToUser: function (u, p) { calls.push({ to: u, payload: p }); },
  };
}

var MULTI = function () { return true; };
var SINGLE = function () { return false; };
var ADMINS = function () { return ["admin-1", "admin-2"]; };

// The activity feed every notice of this file is told to, and what each viewer
// of it may see.
var feed = null;
var viewing = null;
test.beforeEach(function () {
  feed = testFeed.installFeed({ isMultiUser: MULTI, listAdmins: ADMINS });
  viewing = createAudience({ projectAccess: { canAccess: function () { return true; } }, isMultiUser: MULTI, listAdmins: ADMINS });
});
test.afterEach(function () { return testFeed.removeFeed(feed); });

function itemsFor(viewer) {
  return feed.list(function (item) { return viewing.canSee(item, { userId: viewer, proof: { authenticated: true } }); });
}

function offersOf(list) { return list.filter(function (n) { return n.notifyType === "build_update_offer"; }); }

var ASSESSMENT = { loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), installedContentHash: "h", reason: "sha" };

// AC1: one registration per type, the declarations in it.
test("each system type is registered once, as category system, with its collapse and audience declared (AC1)", function () {
  var declared = {
    auth_required: { collapse: "session", audience: "target" },
    build_update_offer: { collapse: "session", audience: "admins" },
    update_available: { collapse: "session", audience: "admins" },
  };
  assert.deepEqual(Object.keys(SYSTEM_TYPES).sort(), Object.keys(declared).sort());
  Object.keys(declared).forEach(function (name) {
    assert.equal(SYSTEM_TYPES[name].audience, declared[name].audience, name + " declares its audience in its own row");
  });
  Object.keys(declared).forEach(function (name) {
    var type = notifyApi.getType(name);
    assert.ok(type, name + " is registered");
    assert.equal(type.category, "system");
    assert.equal(type.collapse, declared[name].collapse);
    assert.equal(type.audience, declared[name].audience);
    assert.ok(specOf(name), name + " has its row in the feed, the one in-app surface");
    assert.throws(function () { notifyApi.registerType(name, { collapse: "session" }); }, /already registered/, name + " cannot be registered a second time");
  });
  assert.throws(function () { notifyApi.createTypeRegistry().register("x", { collapse: "session", audience: "everyone" }); }, /audience/);
});

// AC2
test("two sign-in notices for one session show once per surface, to the owner alone, with a target (AC2)", function () {
  var push = spyPush();
  var fields = { slug: "proj", session: { localId: 4, ownerId: "alice" }, title: "Claude is not logged in", vendor: "claude", loginCommand: "claude", linuxUser: null, canAutoLogin: false };
  var first = notifyAuthRequired(push, fields);
  var second = notifyAuthRequired(push, Object.assign({}, fields, { title: "Claude is not logged in (again)" }));
  assert.equal(first.tag, "n:auth_required:proj:4");
  assert.equal(second.tag, first.tag, "the platform replaces the earlier push");
  assert.deepEqual(push.calls.map(function (c) { return c.to; }), ["alice", "alice"], "no other user is pushed");
  assert.deepEqual(first.target, { slug: "proj", sessionId: "4", requestId: null });
  var alice = itemsFor("alice");
  assert.equal(alice.length, 1, "the later item replaced the earlier one");
  assert.equal(alice[0].title, "Claude is not logged in (again)");
  assert.equal(alice[0].audience.ownerId, "alice");
  assert.equal(alice[0].slug, "proj");
  assert.equal(alice[0].sessionId, "4");
  assert.equal(alice[0].meta.loginCommand, "claude", "the row signs in with the agent's own command");
  assert.deepEqual(itemsFor("mallory"), [], "another user is never shown it");
  assert.equal(notifyApi.getType("auth_required").persistent, true);
});

test("a prompt resolving never closes a system notification", function () {
  var push = spyPush();
  var core = notifyApi.notifyFor(push);
  core.notify("auth_required", { slug: "proj", sessionId: 4 }, { push: { title: "T", body: "B" } }, { ownerId: "alice" });
  push.calls.length = 0;
  core.resolve({ slug: "proj", sessionId: 4 }, { ownerId: "alice" });
  core.resolve({ slug: "proj", sessionId: 4, requestId: "r1" }, { ownerId: "alice" });
  assert.deepEqual(push.calls.filter(function (c) { return c.payload.closes === "auth_required"; }), []);
});

// AC3
test("the offer raised by the offer path, the standing reconcile and a repeat is one offer per surface (AC3)", async function () {
  var push = spyPush();
  var env = { push: push, isMultiUser: MULTI, listAdmins: ADMINS };
  var message = composeNotice(ASSESSMENT, { available: false, commits: [], truncated: false, reason: "r" });
  var direct = buildNotify.showBuildOffer(env, message);
  var standing = createStandingOffer({
    listChanges: function () { return Promise.resolve({ available: true, commits: [], truncated: false, reason: null }); },
    desired: function () { return ASSESSMENT; },
    compose: composeNotice,
    show: function (m) { buildNotify.showBuildOffer(env, m); },
    retract: function () { buildNotify.resolveBuildOffer(env); },
  });
  standing.reconcile(ASSESSMENT);
  await new Promise(function (r) { setImmediate(r); });
  buildNotify.showBuildOffer(env, message);
  assert.equal(direct.tag, "n:build_update_offer::");
  assert.ok(push.calls.length >= 3);
  push.calls.forEach(function (c) { assert.equal(c.payload.tag, direct.tag, "every emit shares the core's tag"); });
  ["admin-1", "admin-2"].forEach(function (admin) {
    assert.equal(offersOf(itemsFor(admin)).length, 1, admin + " holds exactly one offer");
  });
  assert.equal(offersOf(itemsFor("alice")).length, 0, "a non-admin is not shown it");
  var held = offersOf(itemsFor("admin-1"))[0];
  assert.deepEqual(held.actionable, ["restart", "decline"], "the row offers the two actions the offer has");
  assert.equal(held.needsAttention, true);
  assert.equal(held.meta.buildUpdate.loadedBuildSha, ASSESSMENT.loadedBuildSha);
  assert.equal(held.meta.buildUpdate.token, undefined, "no restart token is broadcast");
});

test("the offer and the sign-in notice are raised only through the core: no tag, dedupe or route of their own (AC7)", function () {
  ["lib/auth-required-notify.js", "lib/build-update-notify.js"].forEach(function (file) {
    var src = fs.readFileSync(path.join(__dirname, "..", file), "utf8").replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(src, /\btag\b|\.url\b|sendPush|\.show\(|diagnostic|inApp/i, file);
  });
  var daemon = fs.readFileSync(path.join(__dirname, "..", "lib", "daemon.js"), "utf8");
  assert.doesNotMatch(daemon, /createStandingOffer\(\{[^]*?\bbroadcast:/, "the standing offer raises and withdraws through the core, not a broadcast");
  assert.ok(!fs.existsSync(path.join(__dirname, "..", "lib", "public", "modules", "build-notice-gate.js")), "the page-side gate is gone");
});

// AC4
test("resolving the offer closes it on push and in every page, for the admins (AC4)", function () {
  var push = spyPush();
  var env = { push: push, isMultiUser: MULTI, listAdmins: ADMINS };
  var sent = buildNotify.showBuildOffer(env, composeNotice(ASSESSMENT, null));
  push.calls.length = 0;
  buildNotify.resolveBuildOffer(env);
  assert.deepEqual(push.calls.map(function (c) { return c.to; }), ["admin-1", "admin-2"]);
  var close = push.calls[0].payload;
  assert.equal(close.type, payloads.CLOSE_TYPE);
  assert.deepEqual(close.tags, [sent.tag]);
  assert.equal(close.closes, "build_update_offer", "the close follows the type's own preference");
  assert.equal(offersOf(itemsFor("admin-1")).length, 0);
  assert.equal(offersOf(itemsFor("admin-2")).length, 0);
});

test("declining the offer closes it on the phone and in every page, and it stays gone for the cooldown (AC4)", async function () {
  var push = spyPush();
  var env = { push: push, isMultiUser: MULTI, listAdmins: ADMINS };
  var standing = createStandingOffer({
    listChanges: function () { return Promise.resolve({ available: true, commits: [], truncated: false, reason: null }); },
    desired: function () { return ASSESSMENT; },
    compose: composeNotice,
    quietMs: 60000,
    show: function (m) { buildNotify.showBuildOffer(env, m); },
    retract: function () { buildNotify.resolveBuildOffer(env); },
  });
  standing.reconcile(ASSESSMENT);
  await new Promise(function (r) { setImmediate(r); });
  assert.equal(offersOf(itemsFor("admin-1")).length, 1);
  push.calls.length = 0;
  // The daemon's decline hook (lib/daemon.js onDeclineBuildUpdate) is this call;
  // the message that reaches it is a row of build-offer-feed.test.js.
  buildNotify.declineBuildOffer(standing, env, buildNotify.offerIdentity(standing.current().buildUpdate));
  assert.deepEqual(push.calls.map(function (c) { return c.payload.type; }), [payloads.CLOSE_TYPE, payloads.CLOSE_TYPE]);
  assert.deepEqual(push.calls.map(function (c) { return c.to; }), ["admin-1", "admin-2"]);
  assert.equal(offersOf(itemsFor("admin-1")).length, 0, "gone from every admin's feed");
  assert.equal(offersOf(itemsFor("admin-2")).length, 0);
  standing.reconcile(ASSESSMENT);
  await new Promise(function (r) { setImmediate(r); });
  assert.equal(offersOf(itemsFor("admin-1")).length, 0, "a reload or a later poll does not bring it back inside the cooldown");
});

test("clearing a sign-in row is not a resolve: nothing is pushed", function () {
  var push = spyPush();
  notifyAuthRequired(push, { slug: "proj", session: { localId: 4, ownerId: "alice" }, title: "T", vendor: "claude", loginCommand: "claude", linuxUser: null, canAutoLogin: false });
  push.calls.length = 0;
  var item = itemsFor("alice")[0];
  var handled = feed.handleMessage({ readyState: 1, send: function () {}, _clagenticUser: { id: "alice" }, _clagenticAuthenticated: true }, { type: "activity_ack", ids: [item.id] });
  assert.equal(handled, true);
  assert.deepEqual(push.calls, []);
});

test("the offer and the update notice do not outlive a daemon restart: only what finished is kept", async function () {
  var file = path.join(os.tmpdir(), "notify-system-restart-" + process.pid + ".json");
  fs.rmSync(file, { force: true });
  var first = testFeed.installFeed({ itemsFile: file, persistItems: undefined, persistAcks: undefined, isMultiUser: SINGLE });
  try {
    var push = spyPush();
    buildNotify.showBuildOffer({ push: push, isMultiUser: SINGLE }, composeNotice(ASSESSMENT, null));
    notifyApi.notifyFor(push).notify("update_available", { slug: null, sessionId: null }, { push: { title: "T", body: "B" }, banner: { version: "9" } }, { isMultiUser: SINGLE });
    notifyAuthRequired(push, { slug: "proj", session: { localId: 4, ownerId: null }, title: "T", vendor: "claude", loginCommand: "claude", linuxUser: null, canAutoLogin: false });
    notifyApi.notifyFor(push).notify("response_done", { slug: "proj", sessionId: 4 }, { push: { title: "T", body: "B" }, banner: { title: "T", preview: "p" } }, { ownerId: null, isMultiUser: SINGLE });
    assert.equal(first.list().length, 4);
    await first.flush();
    var restarted = testFeed.installFeed({ itemsFile: file, persistItems: undefined, persistAcks: undefined, isMultiUser: SINGLE });
    assert.deepEqual(restarted.list().map(function (i) { return i.notifyType; }), ["response_done"]);
    await testFeed.removeFeed(restarted);
  } finally {
    await testFeed.removeFeed(first);
    fs.rmSync(file, { force: true });
  }
});

// AC5
test("update_available reaches only the admins in a multi-user install; the emitter cannot widen it (AC5)", function () {
  var push = spyPush();
  var core = notifyApi.notifyFor(push);
  core.notify("update_available", { slug: null, sessionId: null }, {
    push: { title: "Update available", body: "v9" },
    banner: { title: "Update available", version: "9", targetUserId: "mallory", targetUserIds: ["mallory"] },
  }, { ownerId: "mallory", isMultiUser: MULTI, listAdmins: ADMINS });
  assert.deepEqual(push.calls.map(function (c) { return c.to; }), ["admin-1", "admin-2"]);
  var item = feed.list()[0];
  assert.equal(item.audience.admins, true);
  assert.equal(item.audience.ownerId, null, "the owner the emitter names is ignored");
  assert.equal(itemsFor("mallory").length, 0);
  assert.equal(itemsFor("admin-1").length, 1);
  assert.equal(itemsFor("admin-2").length, 1);
  assert.equal(item.meta.version, "9");
});

test("a second update notice replaces the first: one item, carrying the newer version (AC1)", function () {
  var core = notifyApi.notifyFor(spyPush());
  [["9.9.9", "first"], ["9.9.10", "second"]].forEach(function (v) {
    core.notify("update_available", { slug: null, sessionId: null }, {
      push: { title: "Update available", body: v[1] }, banner: { title: "Update available", version: v[0] },
    }, { isMultiUser: MULTI, listAdmins: ADMINS });
  });
  var items = feed.list(function (i) { return i.kind === "update_available"; });
  assert.equal(items.length, 1, "never two");
  assert.equal(items[0].meta.version, "9.9.10");
});

test("update_available in a single-user install goes to the one person", function () {
  var push = spyPush();
  notifyApi.notifyFor(push).notify("update_available", { slug: null, sessionId: null }, { push: { title: "T", body: "B" } }, { isMultiUser: SINGLE });
  assert.deepEqual(push.calls.map(function (c) { return c.to; }), ["everyone"]);
});

// AC6
test("a tap on a system push hands the page the type, and the page's router opens the place registered for it (AC6)", async function () {
  var posted = [];
  var win = { url: "https://h.example/", visibilityState: "visible", focus: function () { return Promise.resolve(); }, postMessage: function (m) { posted.push(m); } };
  var p = payloads.buildPayload(notifyApi.getType("build_update_offer"), NotifyTarget.makeTarget({ slug: null, sessionId: null }), { title: "T", body: "B" });
  assert.equal(p.url, "/");
  await sw.handleClick({
    scope: "https://h.example/",
    clients: { matchAll: function () { return Promise.resolve([win]); }, openWindow: function () { throw new Error("a window exists"); } },
  }, { data: p });
  assert.deepEqual(posted, [{ type: "notify_route", target: { slug: null, sessionId: null, requestId: null }, notifyType: "build_update_offer" }]);
  var swSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "public", "sw.js"), "utf8") + fs.readFileSync(path.join(__dirname, "..", "lib", "public", "notify-sw-logic.js"), "utf8");
  assert.doesNotMatch(swSrc, /build_update_offer|update_available|auth_required/, "no per-type routing in the worker");
});

async function pageWith(t, slug) {
  await setupToolsEnv(t);
  var storeMod = await import(moduleUrl("store.js"));
  storeMod.store.set({ currentSlug: slug || "proj-a", activeSessionId: 1 });
  var sent = [];
  var wsRef = await import(moduleUrl("ws-ref.js"));
  wsRef.setWs({ readyState: 1, send: function (raw) { sent.push(JSON.parse(raw)); } });
  var mod = await import(moduleUrl("app-notifications.js") + "?sys=" + Math.random());
  mod.initAppNotifications();
  var client = await import(moduleUrl("notify-client.js"));
  var feedStore = await import(moduleUrl("activity-feed-store.js"));
  var container = global.document.body._children[global.document.body._children.length - 1];
  return {
    mod: mod, client: client, sent: sent,
    // The server's change message for one item: a new item or a changed one.
    arrive: function (item) { feedStore.handleActivityChanged({ upserts: [item], removed: [] }); },
    leave: function (id) { feedStore.handleActivityChanged({ upserts: [], removed: [id] }); },
    banner: function (id) { return container.querySelector('[data-notif-id="' + id + '"]'); },
    tap: function (id) { this.banner(id)._listeners.click[0]({ target: { closest: function () { return null; } } }); },
  };
}

// An item as the feed sends it to a viewer (lib/activity-feed/item.js toWire).
function feedItem(overrides) {
  return Object.assign({
    id: "x", source: "system", kind: "x", slug: null, sessionId: null, requestId: null, audience: "admins",
    state: "waiting", needsAttention: false, actionable: ["open"], title: "T", detail: "", dueAt: null,
    createdAt: 1, updatedAt: 1, expiresAt: null, notifyType: null, category: "system", meta: null, acked: false,
  }, overrides);
}

function offerItem(id) {
  return feedItem({
    id: id, kind: "build_update_offer", notifyType: "build_update_offer", needsAttention: true, actionable: ["restart", "decline"],
    title: "A newer build is installed", detail: "Running build a; installed build b.",
    meta: {
      message: "Running build a; installed build b.",
      buildUpdate: { loadedBuildSha: "a", installedBuildSha: "b", reason: "sha", changes: { available: false, commits: [], truncated: false, reason: "r" } },
    },
  });
}

test("the offer is a row of the tray, not a banner, and sends nothing (AC1)", async function (t) {
  var c = await pageWith(t);
  c.arrive(offerItem("o1"));
  assert.equal(c.banner("o1"), null, "the tray's row is its one alert");
  assert.deepEqual(c.sent.filter(function (m) { return m.type === "build_update_decline"; }), [], "nothing declined");
});

test("the offer's withdrawal leaves the page with no banner and no error (AC4)", async function (t) {
  var c = await pageWith(t);
  c.arrive(offerItem("o2"));
  assert.equal(c.banner("o2"), null);
  c.leave("o2");
  assert.equal(c.banner("o2"), null);
});

test("an update notice is a tray row for the admins it reached, never a banner (AC5, AC6)", async function (t) {
  var c = await pageWith(t);
  c.arrive(feedItem({ id: "u1", kind: "update_available", notifyType: "update_available", title: "Update available", meta: { version: "9.9.9", current: "1.0.0" } }));
  assert.equal(c.banner("u1"), null, "nothing interrupts for an update");
  var opened = 0;
  c.client.registerPlace("update_available", function () { opened++; });
  c.client.routeTo({ slug: null, sessionId: null }, "update_available");
  assert.equal(opened, 1, "a tap on its push opens the update UI");
});

test("a sign-in notice that targets a session routes to that session through the router (AC6)", async function (t) {
  var c = await pageWith(t, "proj-a");
  c.arrive(feedItem({
    id: "a1", source: "system", kind: "auth_required", notifyType: "auth_required", needsAttention: true, slug: "proj-a", sessionId: "7",
    audience: "owner", title: "Claude is not logged in", detail: "b", meta: { vendor: "claude", loginCommand: "claude" },
  }));
  assert.ok(c.banner("a1"), "a banner for a session the page is not on is shown: a sign-in still interrupts");
  // The tap on the sign-in push reaches the router with the notice's target
  // and type: the destination is that session, not a system place.
  var opened = 0;
  c.client.registerPlace("auth_required", function () { opened++; });
  c.client.routeTo({ slug: "proj-a", sessionId: 7 }, "auth_required");
  assert.deepEqual(c.sent.filter(function (m) { return m.type === "switch_session"; }), [{ type: "switch_session", id: 7 }]);
  assert.equal(opened, 0, "a session target is not routed as a system place");
});

// AC8: the direct-message deep link survives a reload before the connection.
function fakeSessionStorage(refuse) {
  var backing = {};
  return {
    backing: backing,
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(backing, k) ? backing[k] : null; },
    setItem: function (k, v) { if (refuse) throw new Error("quota"); backing[k] = String(v); },
    removeItem: function (k) { delete backing[k]; },
  };
}

var envReady = new WeakSet();

async function freshClient(t, search, storage) {
  if (!envReady.has(t)) {
    envReady.add(t);
    await setupToolsEnv(t);
  }
  var replaced = [];
  global.sessionStorage = storage;
  global.location = { pathname: "/", search: search, hash: "" };
  global.history = { replaceState: function (a, b, url) { replaced.push(url); } };
  var mod = await import(moduleUrl("notify-client.js") + "?dm=" + Math.random());
  return { mod: mod, replaced: replaced };
}

test("a ?dm= deep link keeps its destination across a reload before the connection (AC8)", async function (t) {
  var storage = fakeSessionStorage(false);
  var first = await freshClient(t, "?dm=u7", storage);
  first.mod.initNotifyClient();
  assert.deepEqual(first.replaced, ["/"], "the query is dropped once sessionStorage holds the target");
  // The page reloads (a new module instance, no query, the same sessionStorage).
  var second = await freshClient(t, "", storage);
  second.mod.initNotifyClient();
  assert.equal(second.mod.takePendingPeer(), "u7");
  assert.equal(second.mod.takePendingPeer(), null, "taking it ends the wait");
  assert.deepEqual(storage.backing, {}, "and clears the stored copy");
});

test("a ?dm= deep link keeps the query while sessionStorage refuses it, and drops it once taken (AC8)", async function (t) {
  var storage = fakeSessionStorage(true);
  var c = await freshClient(t, "?dm=u7", storage);
  c.mod.initNotifyClient();
  assert.deepEqual(c.replaced, [], "the query is the only durable copy, so it stays");
  assert.equal(c.mod.takePendingPeer(), "u7", "the in-memory copy still serves");
  assert.deepEqual(c.replaced, ["/"], "taken: the query goes");
});

test("a tap on a message before the connection is up waits in sessionStorage too (AC8)", async function (t) {
  var storage = fakeSessionStorage(false);
  var first = await freshClient(t, "", storage);
  (await import(moduleUrl("ws-ref.js"))).setWs(null);
  first.mod.routeTo({ peerId: "u3" });
  var second = await freshClient(t, "", storage);
  assert.equal(second.mod.takePendingPeer(), "u3");
});

test("the session deep link is unchanged: stored, query dropped, taken once (AC8)", async function (t) {
  var storage = fakeSessionStorage(false);
  var first = await freshClient(t, "?session=5&request=r", storage);
  first.mod.initNotifyClient();
  assert.deepEqual(first.replaced, ["/"]);
  var second = await freshClient(t, "", storage);
  assert.equal(second.mod.takePendingSession(), 5);
  assert.equal(second.mod.takePendingSession(), null);
});

test("the quiet period after a declined offer comes from the setting: set, default and invalid values", function () {
  var { noticeCooldownFrom, DEFAULT_NOTICE_COOLDOWN_MS } = require("../lib/build-update-offer");
  assert.equal(noticeCooldownFrom(undefined), DEFAULT_NOTICE_COOLDOWN_MS);
  assert.equal(noticeCooldownFrom(""), DEFAULT_NOTICE_COOLDOWN_MS);
  assert.equal(noticeCooldownFrom("abc"), DEFAULT_NOTICE_COOLDOWN_MS);
  assert.equal(noticeCooldownFrom("-5"), DEFAULT_NOTICE_COOLDOWN_MS);
  assert.equal(noticeCooldownFrom("0"), 0);
  assert.equal(noticeCooldownFrom("120000"), 120000);
  assert.equal(DEFAULT_NOTICE_COOLDOWN_MS, 3600000);
});

// A cold-start tap: no window exists, so the type must ride in the opened URL.
test("a tap on a system push with no open window opens the page naming the type; a session target needs none (AC6)", async function () {
  var opened = [];
  var env = {
    scope: "https://h.example/",
    clients: { matchAll: function () { return Promise.resolve([]); }, openWindow: function (u) { opened.push(u); return Promise.resolve(); } },
  };
  var offer = payloads.buildPayload(notifyApi.getType("build_update_offer"), NotifyTarget.makeTarget({ slug: null, sessionId: null }), { title: "T", body: "B" });
  await sw.handleClick(env, { data: offer });
  var auth = payloads.buildPayload(notifyApi.getType("auth_required"), NotifyTarget.makeTarget({ slug: "proj-a", sessionId: 7 }), { title: "T", body: "B" });
  await sw.handleClick(env, { data: auth });
  assert.equal(opened[0], "https://h.example/?notify=build_update_offer");
  assert.equal(opened[1].indexOf("notify="), -1);
  assert.equal(NotifyTarget.parsePlaceLink("?notify=build_update_offer"), "build_update_offer");
  assert.equal(NotifyTarget.parsePlaceLink("?notify=../x"), null);
});

test("a ?notify=<type> cold start opens that place once connected, and survives a reload before then (AC6)", async function (t) {
  var storage = fakeSessionStorage(false);
  var first = await freshClient(t, "?notify=update_available", storage);
  first.mod.initNotifyClient();
  assert.deepEqual(first.replaced, ["/"], "the query is dropped once sessionStorage holds the type");
  var second = await freshClient(t, "", storage);
  second.mod.initNotifyClient();
  assert.equal(second.mod.takePendingPlace(), "update_available");
  assert.equal(second.mod.takePendingPlace(), null, "taken once");
  var refused = await freshClient(t, "?notify=build_update_offer", fakeSessionStorage(true));
  refused.mod.initNotifyClient();
  assert.deepEqual(refused.replaced, [], "the query stays while it is the only copy");
  assert.equal(refused.mod.takePendingPlace(), "build_update_offer");
  assert.deepEqual(refused.replaced, ["/"]);
});

test("a system tap before its place registers is held and opens once on registration; an unregistered type routes nothing (AC1-AC3)", async function (t) {
  var storage = fakeSessionStorage(false);
  var c = await freshClient(t, "", storage);
  c.mod.initNotifyClient();
  var system = { slug: null, sessionId: null };
  c.mod.routeTo(system, "update_available");
  assert.equal(storage.backing["pending-notif-place"], "update_available", "held in the pending slot");
  c.mod.registerPlace("other_place", function () { assert.fail("an unrelated place must not open"); });
  var opened = [];
  c.mod.registerPlace("update_available", function (target) { opened.push(target); });
  assert.equal(opened.length, 1, "opens once on registration");
  assert.equal(opened[0].slug, null);
  assert.deepEqual(storage.backing, {}, "every pending copy is cleared");
  c.mod.registerPlace("update_available", function (target) { opened.push(target); });
  assert.equal(c.mod.takePendingPlace(), null, "nothing left to take");
  assert.equal(opened.length, 1, "a second registration does not open it again");
  c.mod.routeTo(system, "no_such_type");
  c.mod.registerPlace("never_seen", function () { assert.fail("held type must not open a different place"); });
});

// The offer's phone push closes before the install restart, not after it.
test("installing the offer sends the push close before the restart begins, and the flush covers it (AC4)", async function () {
  var { createBuildUpdateRestart } = require("../lib/build-update-restart");
  var inflight = [];
  var push = spyPush();
  var realSend = push.sendPushToUser;
  push.sendPushToUser = function (u, p) { realSend(u, p); inflight.push(p); };
  var env = { push: push, isMultiUser: MULTI, listAdmins: ADMINS };
  buildNotify.showBuildOffer(env, composeNotice(ASSESSMENT, null));
  push.calls.length = 0;
  inflight.length = 0;
  var closedAtRestart = null;
  var restart = createBuildUpdateRestart({
    assess: function () { return Object.assign({ state: "stale" }, ASSESSMENT); },
    getProjects: function () { return []; },
    listChanges: function () { return Promise.resolve({ available: false, commits: [], truncated: false, reason: "r" }); },
    restart: function () { closedAtRestart = push.calls.filter(function (c) { return c.payload.type === payloads.CLOSE_TYPE; }).map(function (c) { return c.to; }); },
    onScheduled: function () { buildNotify.resolveBuildOffer(env); },
  });
  var asked = await restart.request(null);
  var result = await restart.request(asked.offer.token);
  assert.equal(result.status, "restarting");
  assert.deepEqual(closedAtRestart, ["admin-1", "admin-2"], "both admins' phones were told before the restart ran");
  assert.equal(offersOf(itemsFor("admin-1")).length, 0);
  var daemonSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "daemon.js"), "utf8");
  var serverSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "server.js"), "utf8");
  assert.match(daemonSrc, /onScheduled: function \(\) \{[^}]*resolveBuildOffer/, "the daemon closes the offer when the restart is scheduled");
  assert.match(serverSrc, /pushModule\.flush\(\)/, "shutdown waits for pushes on the wire");
});
