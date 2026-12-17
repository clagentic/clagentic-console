"use strict";
// The producers whose events a real server cannot be made to raise on demand:
// a scheduled input that fires (the real service on a manual clock), an
// external trigger file dropped in the triggers directory (the real watcher and
// session-input), and the bridge's promise that the push the core sent is the
// push it always sent. The feed here has no connections: what it holds is read
// back from its registry.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var activity = require("../lib/activity-feed");
var { createScheduledInputService } = require("../lib/scheduled-input/service");
var records = require("../lib/scheduled-input/records");
var { attachExternalTrigger } = require("../lib/project-external-trigger");
var { notifyFor } = require("../lib/notify");
var fakes = require("./scheduled-input-fakes");

var MIN = 60000;
var SLUG = "proj";

var VIEWER = { userId: "owner-s", proof: { authenticated: true } };

// sockets: the fake connections of the one viewer above.
function bareFeed(dir, sessionOf, sockets) {
  var feed = activity.createActivityFeed({
    forEachConnection: function (fn) { (sockets || []).forEach(function (ws) { fn(ws, VIEWER); }); },
    viewerOf: function () { return VIEWER; },
    projectAccess: { canAccess: function () { return true; } },
    isMultiUser: function () { return true; },
    itemsFile: path.join(dir, "items.json"),
    acksFile: path.join(dir, "acks.json"),
    scheduleSessionOf: sessionOf,
  });
  activity.install(feed);
  return feed;
}

// --- schedules --------------------------------------------------------------

function scheduleWorld() {
  var dir = fakes.tmpDir("activity-feed-");
  var clock = fakes.makeClock();
  var session = fakes.makeSession(3, "vendor-sched", { ownerId: "owner-s" });
  var project = fakes.makeProject("/work/proj", [session]);
  var sockets = [];
  var feed = bareFeed(dir, function (slug, record) { return records.liveSessionById(project.sm, record.sessionId); }, sockets);
  var service = createScheduledInputService({
    dir: dir,
    getProject: function (slug) { return slug === SLUG ? project : null; },
    sessionInput: fakes.makeSessionInput(project),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  service.attachProject(SLUG);
  function create(extra) {
    return service.create(SLUG, Object.assign({ target: records.targetOf(session), session: session, createdBy: "test", text: "wake" }, extra));
  }
  function item() {
    return feed.list(function (i) { return i.source === "schedule"; })[0] || null;
  }
  async function done() {
    service.stop();
    activity.uninstall(feed);
    await feed.flush();
    fakes.removeDir(dir);
  }
  // A connection of the viewer that records what it is sent.
  function connect() {
    var ws = { readyState: 1, inbox: [], send: function (data) { ws.inbox.push(JSON.parse(data)); } };
    sockets.push(ws);
    feed.connect(ws, function (socket, msg) { socket.send(JSON.stringify(msg)); });
    return ws;
  }
  return { clock: clock, session: session, service: service, create: create, item: item, done: done, feed: feed, connect: connect };
}

var SCHEDULE_ROWS = [
  {
    name: "armed raises a scheduled item for the session's owner, due at its time",
    run: async function (w) {
      w.create({ kind: "once", at: w.clock.now() + 10 * MIN });
      var item = w.item();
      assert.deepEqual([item.state, item.needsAttention, item.sessionId, item.audience.ownerId], ["scheduled", false, "3", "owner-s"]);
      assert.equal(item.dueAt, w.clock.now() + 10 * MIN);
    },
  },
  {
    name: "a once input that fires is done in Recent",
    run: async function (w) {
      w.create({ kind: "once", at: w.clock.now() + 10 * MIN });
      await w.clock.advance(10 * MIN);
      var item = w.item();
      assert.deepEqual([item.state, item.dueAt], ["done", null]);
    },
  },
  {
    name: "a recurring input that fires stays scheduled and says how often it has sent",
    run: async function (w) {
      w.create({ kind: "recurring", every: 10 * MIN, count: 3 });
      await w.clock.advance(10 * MIN);
      var item = w.item();
      assert.equal(item.state, "scheduled");
      assert.match(item.detail, /sent 1 time/);
      await w.clock.advance(10 * MIN);
      assert.match(w.item().detail, /sent 2 times/);
    },
  },
  {
    name: "cancelled removes the item",
    run: async function (w) {
      var made = w.create({ kind: "once", at: w.clock.now() + 10 * MIN });
      w.service.remove(SLUG, made.record.id, w.session);
      assert.equal(w.item(), null);
    },
  },
  {
    name: "a session that ends takes its schedule to Recent as information",
    run: async function (w) {
      w.create({ kind: "once", at: w.clock.now() + 10 * MIN });
      w.service.sessionEnded(SLUG, w.session);
      assert.equal(w.item().state, "info");
    },
  },
  {
    name: "a project that is removed takes its items with it and leaves the others",
    run: async function (w) {
      w.create({ kind: "once", at: w.clock.now() + 10 * MIN });
      w.feed.put({ id: "task:background:other:1:t", source: "task", kind: "background", slug: "other", sessionId: 1, state: "running", title: "t" });
      assert.equal(w.feed.list().length, 2);
      w.feed.projectClosed(SLUG);
      assert.deepEqual(w.feed.list().map(function (i) { return i.slug; }), ["other"]);
    },
  },
  {
    name: "an item that expires is withdrawn from a viewer who holds it with no other activity",
    run: async function (w) {
      var id = "task:background:proj:3:exp";
      w.feed.put({ id: id, source: "task", kind: "background", slug: SLUG, sessionId: 3, audience: { ownerId: "owner-s" }, state: "running", title: "t", expiresAt: Date.now() + 40 });
      var first = w.connect();
      assert.ok(first.inbox[0].items.some(function (i) { return i.id === id; }), "held at first");
      await new Promise(function (resolve) { setTimeout(resolve, 80); });
      w.connect();
      await fakes.flush();
      var told = first.inbox.filter(function (m) { return m.type === "activity_changed" && m.removed.length; });
      assert.equal(told.length, 1);
      assert.deepEqual(told[0].removed, [id]);
    },
  },
  {
    name: "a message that cannot be sent leaves what the connection holds as it was",
    run: async function (w) {
      var id = "task:background:proj:3:held";
      var broken = w.connect();
      w.feed.put({ id: id, source: "task", kind: "background", slug: SLUG, sessionId: 3, audience: { ownerId: "owner-s" }, state: "running", title: "t" });
      await fakes.flush();
      var sent = broken.inbox.length;
      assert.equal(broken.inbox[sent - 1].upserts[0].id, id);
      broken.send = function () { throw new Error("socket gone"); };
      var realError = process.stderr.write;
      process.stderr.write = function () { return true; };
      try {
        w.feed.drop(id);
        await fakes.flush();
      } finally { process.stderr.write = realError; }
      broken.send = function (data) { broken.inbox.push(JSON.parse(data)); };
      w.feed.put({ id: id, source: "task", kind: "background", slug: SLUG, sessionId: 3, audience: { ownerId: "owner-s" }, state: "running", title: "t" });
      w.feed.drop(id);
      await fakes.flush();
      assert.deepEqual(broken.inbox[broken.inbox.length - 1].removed, [id], "it is still held, so the withdrawal is sent");
    },
  },
];

SCHEDULE_ROWS.forEach(function (row) {
  test("AC3 schedule: " + row.name, async function () {
    var w = scheduleWorld();
    try { await row.run(w); } finally { await w.done(); }
  });
});

// --- an external trigger file -------------------------------------------------

test("AC3 trigger: a delivered trigger file is a quiet info item in the session's owner's Recent", async function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-feed-trigger-"));
  var feed = bareFeed(dir);
  var session = {
    localId: 7, cliSessionId: "cli-trig", ownerId: "owner-t", history: [], isProcessing: false, queryInstance: {}, sentToolResults: {},
  };
  var pushed = [];
  var project = {
    sm: {
      sessions: new Map([[7, session]]),
      recordHistoryEntry: function (s, e) { s.history.push(e); },
      appendToSessionFile: function () {},
      saveSessionFile: function () {},
      broadcastSessionList: function () {},
    },
    sdk: { pushMessage: function (s, text) { pushed.push(text); } },
    send: function () {},
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return null; },
  };
  var watcher = attachExternalTrigger({
    triggersDir: path.join(dir, "triggers"),
    getProject: function (slug) { return slug === SLUG ? project : null; },
  });
  fs.mkdirSync(path.join(dir, "triggers"), { recursive: true });
  fs.writeFileSync(path.join(dir, "triggers", "t-1.json"), JSON.stringify({
    version: 2, id: "t-1", projectSlug: SLUG, sessionId: "cli-trig", initialPrompt: "nightly report is ready",
    contextNote: "nightly cron", createdAt: new Date().toISOString(),
  }));
  try {
    watcher.startWatcher();
    await new Promise(function (resolve) { setTimeout(resolve, 400); });
    assert.deepEqual(pushed, ["nightly report is ready"], "the trigger was delivered");
    var item = feed.list(function (i) { return i.source === "trigger"; })[0];
    assert.ok(item, "the delivery raised an item");
    assert.deepEqual([item.kind, item.state, item.needsAttention, item.title, item.detail, item.sessionId],
      ["external_trigger", "info", false, "nightly cron", "nightly report is ready", "7"]);
    assert.equal(item.audience.ownerId, "owner-t");
  } finally {
    watcher.stopWatcher();
    activity.uninstall(feed);
    await feed.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- the bridge leaves the core's push as it was -------------------------------

test("AC4: through the bridge the core sends the same push, and a fault in the feed never reaches the emitter", async function () {
  var sent = [];
  var push = {
    sendPush: function (p) { sent.push({ to: "everyone", payload: p }); },
    sendPushToUser: function (u, p) { sent.push({ to: u, payload: p }); },
  };
  var args = [
    "response_done", { slug: "proj", sessionId: 4 },
    { push: { title: "T", body: "B" }, banner: null }, { ownerId: "u1", isMultiUser: function () { return true; } },
  ];
  // The whole push and who it went to; only the send time differs between calls.
  function seen(rows) {
    return rows.map(function (r) { return { to: r.to, payload: Object.assign({}, r.payload, { sentAt: 0 }) }; });
  }
  var plain = notifyFor(push, null).notify.apply(null, args);
  var before = seen(sent.splice(0));

  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-feed-bridge-"));
  var feed = bareFeed(dir);
  var viaFeed = notifyFor(push, null).notify.apply(null, args);
  var after = seen(sent.splice(0));
  var held = feed.list(function (i) { return i.kind === "response"; });
  assert.equal(held.length, 1, "the feed holds the turn");
  assert.deepEqual(Object.assign({}, viaFeed, { sentAt: 0 }), Object.assign({}, plain, { sentAt: 0 }), "the core's return value is returned whole");
  assert.equal(before.length, 1);
  assert.deepEqual(after, before, "one push, the same payload (type, target, content, tag, collapse, renotify) to the same audience");

  // A feed whose every call throws: the push still goes and the emitter is not told.
  activity.uninstall(feed);
  activity.install({ put: function () { throw new Error("feed down"); }, drop: function () { throw new Error("feed down"); }, dropPrompt: function () {} });
  var realError = process.stderr.write;
  var noise = [];
  process.stderr.write = function (chunk) { noise.push(String(chunk)); return true; };
  try {
    var third = notifyFor(push, null).notify.apply(null, args);
    notifyFor(push, null).resolve({ slug: "proj", sessionId: 4 }, { ownerId: "u1" });
    assert.equal(third.tag, plain.tag);
  } finally {
    process.stderr.write = realError;
    activity.install(null);
    await feed.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(noise.some(function (l) { return /feed down/.test(l); }), "the fault is logged");
  assert.ok(sent.length >= 1, "the push went out");
});
