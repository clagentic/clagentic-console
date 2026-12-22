// The activity feed on a real server: real users, real project access, real
// WebSocket clients. Nothing under lib/ is stubbed; only the project-access
// lookup is a table the test controls (the access harness's, widened here so a
// project can be closed to a user while they are connected).
//
//   AC1  a snapshot follows notifications_state and holds only what the viewer may see
//   AC2  an ack reaches the user's every device and no one else, and survives a restart
//   AC3  each producer raises, updates or removes its item (the table below)
//   AC6  the restart notice reaches every person who may see it; each ack is their own
//   AC7  many changes in one tick are one message per viewer
//   AC8  an item that left a viewer's audience sends them nothing further
//
// The idle-reap audience (AC5) is a row of private-session-isolation.test.js.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");

var H = null;
var SM = null;
var feed = null;
var vaultMembers = ["alice", "bob"];

function accessOf(slug) {
  if (!H) return { slug: slug, visibility: "public", allowedUsers: [], ownerId: null };
  if (slug === "vault") {
    return { slug: slug, allowedUsers: vaultMembers.map(function (k) { return H.people[k].id; }), ownerId: null };
  }
  if (slug === "team") return { slug: slug, visibility: "public", allowedUsers: [], ownerId: null };
  return { error: "Project not found" };
}

test.before(async function () {
  H = await harness.start({
    users: [
      { key: "alice", username: "alice" },
      { key: "bob", username: "bob" },
      { key: "carol", username: "carol", role: "admin" },
      { key: "dave", username: "dave", role: "admin" },
    ],
    projects: [{ slug: "team", visibility: "public" }, { slug: "vault" }],
    serverOpts: { onGetProjectAccess: accessOf },
  });
  H.relay.forEachProject(function (ctx, slug) { if (slug === "team") SM = ctx.sm; });
  feed = H.relay.activityFeed;
});

test.after(async function () {
  if (H) await H.stop();
});

// --- helpers ---------------------------------------------------------------

function id(key) { return H.people[key].id; }

function session(ownerKey, extra) {
  return SM.createSessionRaw(Object.assign({ ownerId: ownerKey ? id(ownerKey) : null }, extra || {}));
}

function notifier() { return require("../lib/notify").notifyFor(null, null); }

// What the daemon's emitters do: one core call. The bridge mirrors it.
function raise(typeName, target, banner, ownerKey) {
  return notifier().notify(typeName, target, { banner: banner }, { ownerId: ownerKey ? id(ownerKey) : null });
}

function openPrompt(s, requestId, title) {
  raise("permission_request", { slug: "team", sessionId: s.localId, requestId: requestId }, { title: title || "Allow it?", body: "Run a tool" }, ownerKeyOf(s));
}

function ownerKeyOf(s) {
  return Object.keys(H.people).filter(function (k) { return id(k) === s.ownerId; })[0] || null;
}

async function connect(slug, userKey) {
  var c = await H.connect(slug || "team", userKey);
  assert.ok(c.ok, "connect " + userKey + ": " + JSON.stringify(c));
  c.snapshot = await c.waitFor(function (m) { return m.type === "activity_snapshot"; });
  return c;
}

function changes(c) {
  return c.inbox.filter(function (m) { return m.type === "activity_changed"; });
}

function heldBy(c, pred) {
  return c.snapshot.items.filter(pred);
}

function byRequest(requestId) {
  return function (item) { return item.requestId === requestId; };
}

function itemOf(pred) {
  return feed.list(pred)[0] || null;
}

function clear() {
  Array.prototype.slice.call(arguments).forEach(function (c) { c.inbox.length = 0; });
}

// --- AC1 -------------------------------------------------------------------

test("AC1: the snapshot replaces notifications_state on connect and holds only what the viewer may see", async function () {
  var mine = session("alice", { sessionVisibility: "private" });
  var theirs = session("bob");
  openPrompt(mine, "r-ac1-mine");
  openPrompt(theirs, "r-ac1-theirs");
  raise("build_update_offer", { slug: null, sessionId: null }, { title: "A newer build is installed", body: "Restart to adopt it" }, null);
  raise("update_available", { slug: null, sessionId: null }, { title: "Update available", body: "v9" }, null);

  var views = {};
  for (var key of ["alice", "bob", "carol"]) views[key] = await connect("team", key);

  var order = views.alice.inbox.map(function (m) { return m.type; });
  assert.ok(order.indexOf("activity_snapshot") !== -1, "the feed's snapshot is sent on connect");
  assert.equal(order.indexOf("notifications_state"), -1, "and no notification list is, on any connection");
  assert.ok(order.indexOf("notification_prefs") !== -1, "the preferences are sent");
  assert.ok(order.indexOf("notification_prefs") < order.indexOf("activity_snapshot"),"the preferences come first: the page decides on a banner from them");
  assert.equal(typeof views.alice.snapshot.at, "number", "the snapshot says when it was taken");

  function seen(key) {
    return views[key].snapshot.items.map(function (i) { return i.requestId || i.kind; });
  }
  assert.ok(seen("alice").includes("r-ac1-mine"), "the owner holds her private session's prompt");
  assert.ok(!seen("alice").includes("r-ac1-theirs"));
  assert.ok(!seen("bob").includes("r-ac1-mine"), "no item of a private session reaches another member");
  assert.ok(seen("bob").includes("r-ac1-theirs"));
  assert.ok(!seen("carol").includes("r-ac1-mine"), "nor an admin who does not own it");
  ["alice", "bob"].forEach(function (key) {
    assert.ok(!seen(key).includes("build_update_offer") && !seen(key).includes("update_available"), key + " is no admin");
  });
  assert.ok(seen("carol").includes("build_update_offer") && seen("carol").includes("update_available"), "an admin holds the offer and the update");
  var wire = views.alice.snapshot.items.filter(byRequest("r-ac1-mine"))[0];
  assert.equal(wire.audience, "owner", "the audience is said as a kind, never as people");
  assert.ok(!JSON.stringify(wire).includes(id("alice")), "no user id is sent in an item");
});

// --- AC2 -------------------------------------------------------------------

test("AC2: an ack reaches the user's every device and no one else, and survives a restart", async function () {
  var mine = session("alice");
  var theirs = session("bob");
  openPrompt(mine, "r-ac2-mine");
  openPrompt(theirs, "r-ac2-theirs");
  notifier().notify("response_done", { slug: "team", sessionId: mine.localId }, { push: { title: "T", body: "done" } }, { ownerId: id("alice") });

  var a1 = await connect("team", "alice");
  var a2 = await connect("team", "alice");
  var carol = await connect("team", "carol");
  var bob = await connect("team", "bob");
  var mineId = heldBy(a1, byRequest("r-ac2-mine"))[0].id;
  var theirId = heldBy(bob, byRequest("r-ac2-theirs"))[0].id;
  var doneId = heldBy(a1, function (i) { return i.kind === "response" && i.sessionId === String(mine.localId); })[0].id;
  clear(a1, a2, carol, bob);

  a1.send({ type: "activity_ack", ids: [mineId, theirId, doneId] });
  var acked = function (want) {
    return function (m) {
      return m.type === "activity_changed" && want.every(function (w) {
        return m.upserts.some(function (i) { return i.id === w && i.acked === true; });
      });
    };
  };
  await a1.waitFor(acked([mineId, doneId]));
  await a2.waitFor(acked([mineId, doneId]));
  await harness.settle(200);
  assert.deepEqual(changes(carol), [], "another user is told nothing");
  assert.deepEqual(changes(bob), [], "not even the owner of the item that was named but not visible");
  [a1, a2].forEach(function (c) {
    changes(c).forEach(function (m) {
      assert.ok(!m.upserts.some(function (i) { return i.id === theirId; }), "an id the user cannot see changes nothing");
    });
  });

  var later = await connect("team", "alice");
  assert.equal(heldBy(later, byRequest("r-ac2-mine"))[0].acked, true, "a new connection holds the ack");
  var bobLater = await connect("team", "bob");
  assert.equal(heldBy(bobLater, byRequest("r-ac2-theirs"))[0].acked, false, "the other user's item stays unacknowledged");

  // A restart: a second feed over the same two files.
  await feed.flush();
  var consoleDir = path.join(H.home, "console");
  var ackDoc = JSON.parse(fs.readFileSync(path.join(consoleDir, "activity-acks.json"), "utf8"));
  assert.ok(!(theirId in ackDoc.users[id("alice")]), "the refused id was never stored");
  var restarted = require("../lib/activity-feed").createActivityFeed({
    forEachConnection: function () {},
    projectAccess: { canAccess: function () { return true; } },
    isMultiUser: function () { return true; },
    itemsFile: path.join(consoleDir, "activity-feed.json"),
    acksFile: path.join(consoleDir, "activity-acks.json"),
  });
  var sent = [];
  restarted.connect({ _clagenticUser: { id: id("alice") }, _clagenticAuthenticated: true }, function (ws, msg) { sent.push(msg); });
  var kept = sent[0].items.filter(function (i) { return i.id === doneId; })[0];
  assert.ok(kept, "a finished item outlives the restart");
  assert.equal(kept.acked, true, "and so does its ack");
  assert.ok(!sent[0].items.some(function (i) { return i.id === mineId; }), "a live prompt is not kept: its session rebuilds it");
});

test("AC3, AC13: the ids Clear all sends are recorded for that person alone, an ack is cut at 50 ids, and the removed message is dropped unanswered", async function () {
  var s = session("alice");
  openPrompt(s, "r-ack-all");
  notifier().notify("response_done", { slug: "team", sessionId: s.localId }, { push: { title: "T2", body: "done" } }, { ownerId: id("alice") });
  var a = await connect("team", "alice");
  var promptId = heldBy(a, byRequest("r-ack-all"))[0].id;
  var doneId = heldBy(a, function (i) { return i.kind === "response" && i.sessionId === String(s.localId); })[0].id;
  clear(a);

  a.send({ type: "activity_ack", ids: new Array(50).fill("not-an-item").concat([promptId]) });
  await harness.settle(150);
  assert.deepEqual(changes(a), [], "an id past the 50th is not read");

  // What a page from before the removal still sends: no answer, nothing cleared,
  // the connection stays.
  clear(a);
  a.send({ type: "activity_ack_all", section: "recent" });
  await harness.settle(200);
  assert.deepEqual(a.inbox.filter(function (m) { return /^(activity_|error)/.test(m.type); }), [], "no answer and no error");
  var untouched = await connect("team", "alice");
  assert.equal(heldBy(untouched, function (i) { return i.id === doneId; })[0].acked, false, "nothing was cleared");

  a.send({ type: "activity_ack", ids: [doneId] });
  await a.waitFor(function (m) { return m.type === "activity_changed" && m.upserts.some(function (i) { return i.id === doneId && i.acked; }); });
  var later = await connect("team", "alice");
  assert.equal(heldBy(later, byRequest("r-ack-all"))[0].acked, false, "what was not named stays");
  assert.equal(heldBy(later, function (i) { return i.id === doneId; })[0].acked, true, "and what was is recorded");
  // A finished item two people hold: what one clears, the other still has.
  var shared = session(null);
  notifier().notify("response_done", { slug: "team", sessionId: shared.localId }, { push: { title: "T3", body: "done" } }, { ownerId: null });
  var carol = await connect("team", "carol");
  var sharedId = heldBy(carol, function (i) { return i.kind === "response" && i.sessionId === String(shared.localId); })[0].id;
  carol.send({ type: "activity_ack", ids: [sharedId] });
  await carol.waitFor(function (m) { return m.type === "activity_changed" && m.upserts.some(function (i) { return i.id === sharedId && i.acked; }); });
  var dave = await connect("team", "dave");
  assert.equal(heldBy(dave, function (i) { return i.id === sharedId; })[0].acked, false, "another person's list is unchanged");
});

// --- AC3: each producer, one row each -----------------------------------------

function target(s, extra) {
  return Object.assign({ slug: "team", sessionId: s.localId }, extra || {});
}

var NOTIFY_ROWS = [
  { type: "permission_request", extra: { requestId: "rq-1" }, want: { source: "prompt", kind: "permission", state: "waiting", needsAttention: true } },
  { type: "ask_user", extra: { requestId: "rq-2" }, want: { source: "prompt", kind: "question", state: "waiting", needsAttention: true } },
  { type: "elicitation", extra: { requestId: "rq-3" }, want: { source: "prompt", kind: "input", state: "waiting", needsAttention: true } },
  { type: "response_done", want: { source: "turn", kind: "response", state: "done", needsAttention: false } },
  { type: "loop_complete", want: { source: "task", kind: "loop", state: "done", needsAttention: false } },
  { type: "loop_error", want: { source: "task", kind: "loop", state: "failed", needsAttention: false } },
  { type: "auth_required", want: { source: "system", kind: "auth_required", state: "waiting", needsAttention: true } },
  // The console itself: no project, no session; closed by its own resolve.
  { type: "build_update_offer", system: true, want: { source: "system", kind: "build_update_offer", state: "waiting", needsAttention: true } },
  { type: "update_available", system: true, want: { source: "system", kind: "update_available", state: "waiting", needsAttention: false } },
];

test("AC3: each notify type raises its item, and its settle takes it away", async function () {
  for (var row of NOTIFY_ROWS) {
    var s = session("alice");
    var where = row.system ? { slug: null, sessionId: null } : target(s, row.extra);
    raise(row.type, where, { title: "Title " + row.type, body: "Body" }, row.system ? null : "alice");
    var item = itemOf(function (i) { return i.kind === row.want.kind && (row.system || i.sessionId === String(s.localId)); });
    assert.ok(item, row.type + ": the item is raised");
    Object.keys(row.want).forEach(function (k) { assert.equal(item[k], row.want[k], row.type + " " + k); });
    assert.equal(item.slug, row.system ? null : "team", row.type);
    assert.match(item.title, /Title|Loop/, row.type);
    if (row.want.source === "prompt") {
      notifier().resolve(where, { ownerId: id("alice") });
      assert.equal(feed.get(item.id), null, row.type + ": an answered prompt is gone");
    }
    if (row.system) {
      notifier().resolve(where, {}, { type: row.type });
      assert.equal(feed.get(item.id), null, row.type + ": a resolved system notice is gone");
    }
  }
});

test("AC3: a direct message and a mention are items for the one person they are addressed to", async function () {
  var s = session("alice");
  raise("mate_dm", { peerId: id("bob") }, { senderName: "Bob", preview: "hello" }, "carol");
  raise("user_mention", target(s), { title: "@Bob mentioned you", preview: "look" }, "carol");
  var dm = itemOf(function (i) { return i.kind === "dm"; });
  var mention = itemOf(function (i) { return i.kind === "mention"; });
  assert.deepEqual([dm.source, dm.state, dm.title, dm.detail], ["message", "info", "Bob", "hello"]);
  assert.deepEqual([mention.source, mention.state], ["message", "info"]);
  var carol = await connect("team", "carol");
  var alice = await connect("team", "alice");
  assert.ok(carol.snapshot.items.some(function (i) { return i.id === dm.id; }), "the recipient holds the message");
  assert.ok(!alice.snapshot.items.some(function (i) { return i.id === dm.id || i.id === mention.id; }), "the session's owner does not");
});

test("AC3: a scheduled input is scheduled while armed and gone when cancelled", async function () {
  var s = session("alice");
  s.cliSessionId = "cli-ac3-schedule";
  var records = require("../lib/scheduled-input/records");
  var made = H.relay.scheduledInput.create("team", {
    target: records.targetOf(s), session: s, kind: "once", text: "wake up", createdBy: "test", at: Date.now() + 3600 * 1000,
  });
  assert.equal(made.ok, true, JSON.stringify(made));
  var item = itemOf(function (i) { return i.source === "schedule" && i.slug === "team" && i.sessionId === String(s.localId); });
  assert.ok(item, "armed raises the item");
  assert.deepEqual([item.state, item.needsAttention, item.kind], ["scheduled", false, "scheduled_input"]);
  assert.match(item.title, /wake up/);
  assert.equal(typeof item.dueAt, "number");
  assert.equal(H.relay.scheduledInput.remove("team", made.record.id, s).ok, true);
  assert.equal(feed.get(item.id), null, "cancelled removes it");
});

test("AC3 and AC7: background tasks start and end as items, and many changes in a tick are one message", async function () {
  var s = session("alice", {});
  s.vendor = "claude";
  require("../lib/session-capabilities").recordCapabilities(SM, "claude", null);
  var tasks = require("../lib/session-background-tasks");
  var panel = require("../lib/session-task-panel");
  var a = await connect("team", "alice");
  var b = await connect("team", "bob");
  await feed.flush();
  clear(a, b);

  var N = 12;
  for (var n = 1; n <= N; n++) {
    tasks.replaceAll(s, [{ id: "t" + n, type: "local_bash", description: "task " + n }]);
    panel.publish(SM, s, "claude", "team");
  }
  await a.waitFor(function (m) { return m.type === "activity_changed"; });
  await harness.settle(150);
  assert.equal(changes(a).length, 1, "the owner is told once for " + N + " changes");
  assert.deepEqual(changes(b), [], "another member is told nothing");
  var running = feed.list(function (i) { return i.source === "task" && i.sessionId === String(s.localId) && i.state === "running"; });
  assert.equal(running.length, 1, "only the task still in the list is running");
  assert.equal(running[0].title, "task " + N);
  var ended = feed.list(function (i) { return i.source === "task" && i.sessionId === String(s.localId) && i.state === "done"; });
  assert.equal(ended.length, N - 1, "each task that left the list is done");
  assert.deepEqual(changes(a)[0].removed, []);

  tasks.clear(s);
  panel.publish(SM, s, "claude", "team");
  assert.equal(feed.list(function (i) { return i.source === "task" && i.sessionId === String(s.localId) && i.state === "running"; }).length, 0);
});

test("AC3: the end of a turn is a Recent item, quiet when nobody started it", async function () {
  var { INITIATORS, noteTurnInitiator } = require("../lib/turn-initiator");
  var ctx = null;
  H.relay.forEachProject(function (c, slug) { if (slug === "team") ctx = c; });
  async function endTurn(initiator) {
    var s = session("alice");
    s.vendor = "claude";
    s.title = "Turn session";
    if (initiator) noteTurnInitiator(s, initiator);
    ctx.sdk.processSDKMessage(s, { yokeType: "result" });
    return itemOf(function (i) { return i.source === "turn" && i.sessionId === String(s.localId); });
  }
  var automated = await endTurn(INITIATORS.TRIGGER);
  assert.deepEqual([automated.kind, automated.state, automated.needsAttention], ["automated_response", "done", false]);
  var typed = await endTurn(INITIATORS.HUMAN);
  assert.deepEqual([typed.kind, typed.state, typed.needsAttention], ["response", "done", false]);
});

// --- AC6 -------------------------------------------------------------------

test("AC6: the restart notice reaches each person who may see the session, and each ack is their own", async function () {
  var s = session(null);
  s.hidden = true;
  s.cliSessionId = "cli-ac6-restart";
  s.pendingAutoResume = true;
  s.pendingAutoResumeReason = "daemon_restart";
  s.pendingAutoResumeAgents = ["Watcher"];
  require("../lib/session-reclaim").surfaceRestartReclaims({ sm: SM, slug: "team" });

  var isNotice = function (m) { return m.type === "diagnostic" && m.source === "daemon-restart"; };
  var restartItem = function (c) { return heldBy(c, function (i) { return i.kind === "restart" && i.sessionId === String(s.localId); })[0]; };
  var carol = await connect("team", "carol");
  assert.ok(restartItem(carol), "the first to connect holds it");
  assert.match(restartItem(carol).detail, /Watcher/);
  var dave = await connect("team", "dave");
  assert.ok(restartItem(dave), "the second holds it too");
  var carolAgain = await connect("team", "carol");
  assert.ok(restartItem(carolAgain), "a reconnect holds it again until the person clears it");
  [carol, dave, carolAgain].forEach(function (c) { assert.equal(c.inbox.filter(isNotice).length, 0, "no diagnostic carries it"); });
  clear(carol, dave);
  carol.send({ type: "activity_ack", ids: [restartItem(carol).id] });
  await carol.waitFor(function (m) { return m.type === "activity_changed"; });
  await harness.settle(150);
  assert.deepEqual(changes(dave), [], "the other person's feed is untouched");
  var daveLater = await connect("team", "dave");
  assert.equal(restartItem(daveLater).acked, false, "their ack is their own");
  var carolLater = await connect("team", "carol");
  assert.equal(restartItem(carolLater).acked, true);
});

// A project member who is not the session's owner: the notice follows the session's
// own visibility (canAccessSession), through the real wire.
var VISIBILITY_ROWS = [
  { name: "a private session's restart notice does not reach a project member who is not its owner", visibility: "private", reaches: false },
  { name: "a shared session's restart notice does reach the same member", visibility: "shared", reaches: true },
];

VISIBILITY_ROWS.forEach(function (row) {
  test("AC6: " + row.name, async function () {
    var s = session("alice", { sessionVisibility: row.visibility });
    s.hidden = true;
    s.cliSessionId = "cli-ac6-" + row.visibility;
    s.pendingAutoResume = true;
    s.pendingAutoResumeReason = "daemon_restart";
    s.pendingAutoResumeAgents = ["Watcher"];
    require("../lib/session-reclaim").surfaceRestartReclaims({ sm: SM, slug: "team" });
    var isRestart = function (i) { return i.kind === "restart" && i.sessionId === String(s.localId); };
    var owner = await connect("team", "alice");
    assert.equal(heldBy(owner, isRestart).length, 1, "the owner holds it either way");
    var member = await connect("team", "bob");
    assert.equal(heldBy(member, isRestart).length, row.reaches ? 1 : 0);
  });
});

// --- AC8 -------------------------------------------------------------------

test("AC8: after the session changes owner the old owner is sent nothing about it", async function () {
  var s = session("alice");
  openPrompt(s, "r-ac8-owner", "First title");
  var alice = await connect("team", "alice");
  var bob = await connect("team", "bob");
  assert.equal(heldBy(alice, byRequest("r-ac8-owner")).length, 1);
  assert.equal(heldBy(bob, byRequest("r-ac8-owner")).length, 0);
  clear(alice, bob);

  SM.setSessionOwner(s.localId, id("bob"));
  raise("permission_request", { slug: "team", sessionId: s.localId, requestId: "r-ac8-owner" }, { title: "Second title", body: "Run a tool" }, "bob");
  await bob.waitFor(function (m) { return m.type === "activity_changed" && m.upserts.some(function (i) { return i.title === "Second title"; }); });
  await harness.settle(150);
  var withdrawn = changes(alice);
  assert.equal(withdrawn.length, 1, "the old owner is told once that it is gone");
  assert.deepEqual(withdrawn[0].upserts, [], "with none of its content");
  assert.equal(withdrawn[0].removed.length, 1);
  assert.ok(!JSON.stringify(alice.inbox).includes("Second title"));

  clear(alice, bob);
  raise("permission_request", { slug: "team", sessionId: s.localId, requestId: "r-ac8-owner" }, { title: "Third title", body: "Run a tool" }, "bob");
  await bob.waitFor(function (m) { return m.type === "activity_changed"; });
  await harness.settle(150);
  assert.deepEqual(changes(alice), [], "and nothing after that");
});

test("AC8: after project access is revoked the viewer is sent nothing further about its items", async function () {
  var vault = null;
  H.relay.forEachProject(function (c, slug) { if (slug === "vault") vault = c; });
  var s = vault.sm.createSessionRaw({ ownerId: id("bob") });
  raise("permission_request", { slug: "vault", sessionId: s.localId, requestId: "r-ac8-vault" }, { title: "Vault one", body: "x" }, "bob");
  var bob = await connect("vault", "bob");
  assert.equal(heldBy(bob, byRequest("r-ac8-vault")).length, 1);
  clear(bob);

  vaultMembers = ["alice"];
  try {
    raise("permission_request", { slug: "vault", sessionId: s.localId, requestId: "r-ac8-vault" }, { title: "Vault two", body: "x" }, "bob");
    await feed.flush();
    await harness.settle(150);
    var told = changes(bob);
    told.forEach(function (m) { assert.deepEqual(m.upserts, [], "no content after the revocation"); });
    assert.ok(!JSON.stringify(bob.inbox).includes("Vault two"));
  } finally {
    vaultMembers = ["alice", "bob"];
  }
});

// --- AC9 -------------------------------------------------------------------

test("AC9: every file of the feed is under 300 lines", function () {
  var root = path.join(__dirname, "..", "lib", "activity-feed");
  var files = [];
  (function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else files.push(path.join(dir, e.name));
    });
  })(root);
  assert.ok(files.length >= 10);
  files.forEach(function (f) {
    assert.ok(fs.readFileSync(f, "utf8").split("\n").length < 300, path.relative(root, f) + " is under 300 lines");
  });
});
