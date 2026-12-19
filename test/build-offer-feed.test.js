"use strict";

// The build-update offer, from a confirmed stale assessment to what an admin is
// shown. The whole server side is real: the build monitor, the standing offer,
// the notification core and the activity feed. The offer is one Needs-you item
// for the admins; Decline is an explicit action that withdraws it everywhere and
// keeps it quiet for the cooldown; a reload or another device does not bring it
// back.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

process.env.CLAGENTIC_CONSOLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "build-offer-feed-"));

var buildNotify = require("../lib/build-update-notify");
var { createStandingOffer } = require("../lib/build-update-standing");
var { composeNotice } = require("../lib/build-update-offer");
var { createBuildMonitor } = require("../lib/build-monitor");
var { createPrefsStore } = require("../lib/notification-prefs");
var { attachSessions } = require("../lib/project-sessions");
var testFeed = require("./helpers/test-feed");

var ADMIN = "admin-1";
var MULTI = function () { return true; };
var LISTED = { available: true, commits: [{ sha: "1234567890ab", subject: "fix a thing" }], truncated: false, reason: null };
var seq = 0;

function stale(tag) {
  return { loadedBuildSha: (tag + "a".repeat(40)).slice(0, 40), installedBuildSha: (tag + "b".repeat(40)).slice(0, 40), installedContentHash: "h" + tag, reason: "sha" };
}

function spyPush() {
  var calls = [];
  return {
    calls: calls,
    sendPush: function (p) { calls.push({ to: "everyone", payload: p }); },
    sendPushToUser: function (u, p) { calls.push({ to: u, payload: p }); },
  };
}

// The daemon side: the real standing offer over a real build monitor and a real
// feed, and what the admin's connection was sent.
function daemonWorld(o) {
  o = o || {};
  var frames = [];
  var push = o.push || spyPush();
  var clock = { t: 1000000 };
  var verdict = { current: o.assessment || stale(String(++seq)) };
  // One open tab: the feed tells a connection about a withdrawal only if it
  // holds the item, so the tab is the same object on every pass.
  var tab = { readyState: 1, send: function (raw) { frames.push(JSON.parse(raw)); } };
  var feed = testFeed.installFeed({
    isMultiUser: MULTI,
    listAdmins: function () { return [ADMIN]; },
    forEachConnection: function (fn) {
      fn(tab, { userId: ADMIN, proof: { authenticated: true } });
    },
  });
  feed.connect(Object.assign(tab, { _clagenticUser: { id: ADMIN }, _clagenticAuthenticated: true }), function (ws, m) { frames.push(m); });
  var env = { push: push, isMultiUser: MULTI, listAdmins: function () { return [ADMIN]; } };
  var shows = [];
  var monitor = createBuildMonitor({
    assess: function () { return Object.assign({ state: "stale" }, verdict.current); },
    log: function () {},
    reminderEvery: 30,
  });
  var standing = createStandingOffer({
    listChanges: function () { return Promise.resolve(LISTED); },
    desired: function () { return monitor.confirmedStale(); },
    quietMs: 3600000,
    now: function () { return clock.t; },
    compose: composeNotice,
    show: function (m) { shows.push(m); buildNotify.showBuildOffer(env, m); },
    retract: function () { buildNotify.resolveBuildOffer(env); },
  });
  return {
    frames: frames, push: push, feed: feed, standing: standing, shows: shows, clock: clock, verdict: verdict, env: env,
    // Two consecutive checks confirm a stale verdict; the reconcile follows each.
    poll: function () { monitor.check(); standing.reconcile(monitor.confirmedStale()); },
    settle: function () { return new Promise(function (r) { setImmediate(r); }).then(function () { feed.flush(); }); },
    offers: function () { return feed.list(function (i) { return i.kind === "build_update_offer"; }); },
    // What the daemon sends an admin tab that connects now.
    snapshot: function () {
      var out = null;
      feed.connect({ _clagenticUser: { id: ADMIN }, _clagenticAuthenticated: true }, function (ws, m) { out = m; });
      return out;
    },
    // The daemon's decline hook (lib/daemon.js onDeclineBuildUpdate): by default
    // naming the offer that stands, as a page that saw it does.
    decline: function (identity) {
      var held = feed.list(function (i) { return i.kind === "build_update_offer"; })[0];
      return buildNotify.declineBuildOffer(standing, env, identity === undefined ? buildNotify.offerIdentity(held && held.meta.buildUpdate) : identity);
    },
    identityOfStanding: function () {
      var held = feed.list(function (i) { return i.kind === "build_update_offer"; })[0];
      return buildNotify.offerIdentity(held && held.meta.buildUpdate);
    },
    done: function () { return testFeed.removeFeed(feed); },
  };
}

test("AC4: a confirmed stale assessment is one Needs-you item for the admin, with Restart and Decline", async function () {
  var w = daemonWorld();
  try {
    w.poll();
    assert.equal(w.shows.length, 0, "one stale check is not confirmed");
    w.poll();
    await w.settle();
    assert.equal(w.offers().length, 1);
    var held = w.snapshot().items.filter(function (i) { return i.kind === "build_update_offer"; });
    assert.equal(held.length, 1, "the snapshot of a connecting admin holds it");
    assert.equal(held[0].needsAttention, true);
    assert.equal(held[0].state, "waiting");
    assert.deepEqual(held[0].actionable, ["restart", "decline"]);
    assert.equal(held[0].audience, "admins");
    assert.equal(held[0].meta.buildUpdate.changes.available, true, "the offer names what changed");
    var live = w.frames.filter(function (m) { return m.type === "activity_changed" && m.upserts.some(function (i) { return i.kind === "build_update_offer"; }); });
    assert.ok(live.length >= 1, "an open tab is sent it live");
  } finally {
    await w.done();
  }
});

test("AC4: a viewer who is not an admin is sent no offer, in the snapshot or live", async function () {
  var w = daemonWorld();
  try {
    w.poll(); w.poll();
    await w.settle();
    assert.equal(w.offers().length, 1);
    var other = null;
    w.feed.connect({ _clagenticUser: { id: "member-1" }, _clagenticAuthenticated: true }, function (ws, m) { other = m; });
    assert.ok(other, "the member's connect is answered with a snapshot");
    assert.deepEqual(other.items.filter(function (i) { return i.kind === "build_update_offer"; }), [], "the snapshot holds none");
    assert.ok(w.snapshot().items.some(function (i) { return i.kind === "build_update_offer"; }), "the admin's does");
  } finally {
    await w.done();
  }
});

test("AC4: the change list arriving later replaces the item in place: still one", async function () {
  var w = daemonWorld();
  try {
    w.poll(); w.poll();
    await w.settle();
    var before = w.offers()[0];
    w.poll();
    await w.settle();
    assert.equal(w.offers().length, 1);
    assert.equal(w.offers()[0].id, before.id, "the same item, not a second one");
  } finally {
    await w.done();
  }
});

test("AC4: after Decline the offer is gone from every device and a reload does not bring it back, until the cooldown ends", async function () {
  var w = daemonWorld();
  try {
    w.poll(); w.poll();
    await w.settle();
    assert.equal(w.offers().length, 1);
    var closes = w.push.calls.length;

    w.decline();
    await w.settle();
    assert.equal(w.offers().length, 0, "withdrawn from the feed");
    assert.deepEqual(w.snapshot().items.filter(function (i) { return i.kind === "build_update_offer"; }), [], "a reload or another device sees none");
    var withdrawn = w.frames.filter(function (m) { return m.type === "activity_changed" && m.removed.length; });
    assert.ok(withdrawn.length >= 1, "an open tab is told it is gone");
    assert.ok(w.push.calls.length > closes, "the phone's push is closed too");

    var from = w.frames.length;
    var shown = w.shows.length;
    w.clock.t += 60000;
    w.poll();
    await w.settle();
    assert.equal(w.shows.length, shown, "inside the cooldown nothing is raised");
    assert.equal(w.frames.length, from, "and nothing is sent to the page");

    w.clock.t += 3600000;
    w.poll();
    await w.settle();
    assert.ok(w.shows.length > shown, "after the cooldown the standing offer returns");
    assert.equal(w.offers().length, 1);
  } finally {
    await w.done();
  }
});

test("AC4: a decline names the offer it was pressed on: one for an older offer leaves the newer one standing, and a matching one withdraws", async function () {
  var w = daemonWorld();
  try {
    w.poll(); w.poll();
    await w.settle();
    var older = w.identityOfStanding();
    assert.ok(older, "the standing offer names its build pair");
    // A newer build is installed before the old decline arrives.
    w.verdict.current = stale(String(++seq));
    w.poll(); w.poll();
    await w.settle();
    var newer = w.identityOfStanding();
    assert.notEqual(older, newer);
    assert.equal(w.offers().length, 1);
    var closes = w.push.calls.length;

    assert.equal(w.decline(older), false, "a decline for the older offer is a no-op");
    assert.equal(w.decline(null), false, "and so is one that names nothing");
    await w.settle();
    assert.equal(w.offers().length, 1, "the newer offer still stands");
    assert.equal(w.push.calls.length, closes, "its push is not closed");
    assert.equal(w.identityOfStanding(), newer);

    assert.equal(w.decline(newer), true, "a decline naming what stands withdraws it");
    await w.settle();
    assert.equal(w.offers().length, 0);
  } finally {
    await w.done();
  }
});

test("AC4: an offer whose loaded build is unknown names itself the same way on both sides, and its decline withdraws it", async function () {
  var w = daemonWorld({ assessment: { loadedBuildSha: null, installedBuildSha: "b".repeat(40), installedContentHash: "h-null", reason: "sha" } });
  try {
    w.poll(); w.poll();
    await w.settle();
    assert.equal(w.offers().length, 1);
    assert.equal(w.identityOfStanding(), "null:" + "b".repeat(40));
    assert.equal(w.decline(), true, "the daemon's own identity for the offer matches what the page sends");
    await w.settle();
    assert.equal(w.offers().length, 0);
  } finally {
    await w.done();
  }
});

test("AC5: with the system push preference off, the offer is not pushed to the phone", async function () {
  // The real push module over a stubbed transport, for a subscribed admin whose
  // system push is off.
  var webpush = require("web-push");
  var sentToDevice = [];
  var realSend = webpush.sendNotification;
  webpush.sendNotification = function (sub, json) { sentToDevice.push(JSON.parse(json)); return Promise.resolve(); };
  var worlds = [];
  try {
    var { initPush } = require("../lib/push");
    var prefs = createPrefsStore({ file: path.join(process.env.CLAGENTIC_CONSOLE_HOME, "prefs-ac5.json"), persist: function () {} });
    prefs.set(ADMIN, { surfaces: { push: { system: false } } });
    var pushModule = initPush({ prefs: prefs, isMultiUser: MULTI });
    pushModule.addSubscription({ endpoint: "https://push.example.invalid/ac5" }, null, ADMIN);
    sentToDevice.length = 0;
    var w = daemonWorld({ push: pushModule });
    worlds.push(w);
    w.poll(); w.poll();
    await w.settle();
    assert.equal(w.offers().length, 1, "the offer is still in the admin's tray");
    assert.deepEqual(sentToDevice.filter(function (p) { return p.type !== "test"; }), [], "nothing reached the device");
    // And with the preference on, the same path does push, so the row proves the filter.
    prefs.set(ADMIN, { surfaces: { push: { system: true } } });
    var w2 = daemonWorld({ push: pushModule });
    worlds.push(w2);
    w2.poll(); w2.poll();
    await w2.settle();
    assert.ok(sentToDevice.some(function (p) { return p.type === "build_update_offer"; }), "push follows the preference");
  } finally {
    webpush.sendNotification = realSend;
    for (var world of worlds) await world.done();
  }
});

// The decline frame, through the real WS entry of the daemon settings.
function makeCtx(opts) {
  var noop = function () {};
  return {
    cwd: "/tmp/test-build-offer-feed", slug: "proj", osUsers: false, currentVersion: "0.0.0",
    sm: { sessions: new Map(), currentModel: null, saveSessionFile: noop },
    sdk: {}, tm: { list: function () { return []; } }, clients: new Set(),
    send: noop, sendTo: function (ws, msg) { ws._deliver(msg); },
    sendToAdmins: noop, sendToSession: noop, sendToSessionOthers: noop,
    opts: opts,
    usersModule: { getEffectivePermissions: function () { return {}; } },
    userPresence: { setPresence: noop }, pushModule: null,
    getSessionForWs: function () { return null; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: noop,
    getOsUserInfoForWs: function () { return null; },
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: noop, broadcastPresence: noop, adapter: null,
    getProjectList: function () { return []; }, getProjectCount: function () { return 0; },
    getScheduleCount: function () { return 0; },
    moveScheduleToProject: noop, moveAllSchedulesToProject: noop,
    getHubSchedules: function () { return []; }, fetchVersion: noop,
    isNewer: function () { return false; }, onCreateWorktree: null,
    IGNORED_DIRS: new Set(), scheduleMessage: noop, cancelScheduledMessage: noop,
    getProjectOwnerId: function () { return null; }, setProjectOwnerId: noop,
    getUpdateChannel: function () { return "stable"; }, setUpdateChannel: noop,
    getLatestVersion: function () { return "0.0.0"; }, setLatestVersion: noop,
  };
}

var DECLINE_ROWS = [
  { name: "an admin's Decline reaches the daemon's decline hook", role: "admin", called: 1, replies: [] },
  { name: "a non-admin's Decline is refused and declines nothing", role: "user", called: 0, replies: [{ type: "error", text: "Admin access required" }] },
];

DECLINE_ROWS.forEach(function (row) {
  test("build_update_decline: " + row.name, function () {
    var called = 0;
    var got = [];
    var named = [];
    var handler = attachSessions(makeCtx({ onDeclineBuildUpdate: function (identity) { called += 1; named.push(identity); } }));
    var ws = { readyState: 1, _clagenticUser: { role: row.role }, _deliver: function (m) { got.push(m); } };
    assert.equal(handler.handleSessionsMessage(ws, { type: "build_update_decline", build: "aaa:bbb" }), true);
    assert.equal(called, row.called);
    assert.deepEqual(named, row.called ? ["aaa:bbb"] : [], "the hook is told which offer was declined");
    assert.deepEqual(got, row.replies);
  });
});
