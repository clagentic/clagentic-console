"use strict";

// The activity notifications (finished turn, loop end, direct message, mention)
// go through the notification core: each carries a full target, reaches its
// audience alone, collapses per session, and is categorised by the registry. The
// page is shown each as a quiet row of the activity feed, never as a banner.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var execFileSync = require("child_process").execFileSync;
var world = require("./prompt-harness-world");
var { removeTempHome } = require("./helpers/remove-temp-home");
var testFeed = require("./helpers/test-feed");

// The feed persists under the console config directory: keep it off the host's
// own.
var ownHome = fs.mkdtempSync(path.join(os.tmpdir(), "notify-activity-"));
process.env.CLAGENTIC_CONSOLE_HOME = ownHome;

var notifyApi = require("../lib/notify");
var payloads = require("../lib/notify/payload");
var prefs = require("../lib/notification-prefs");
var NotifyTarget = require("../lib/public/notify-target.js");
var sw = require("../lib/public/notify-sw-logic.js");
var { attachUserMention } = require("../lib/project-user-mention");
var { attachDm } = require("../lib/server-dm");

function spyPush() {
  var calls = [];
  return {
    calls: calls,
    sendPush: function (p) { calls.push({ to: "everyone", payload: p }); },
    sendPushToUser: function (u, p) { calls.push({ to: u, payload: p }); },
  };
}

// The activity feed every notice of this file is told to.
var feed = null;
test.beforeEach(function () { feed = testFeed.installFeed(); });
test.afterEach(function () { return testFeed.removeFeed(feed); });

var MULTI = function () { return true; };

// AC6, AC8: one registration per type, with the category the prefs filter reads.
var ACTIVITY = {
  response_done: { category: "turn_done", target: { slug: "p", sessionId: 3 }, tag: "n:response_done:p:3", source: "turn" },
  loop_complete: { category: "loop", target: { slug: "p", sessionId: 3 }, tag: "n:loop_complete:p:3", source: "task" },
  loop_error: { category: "loop", target: { slug: "p", sessionId: 3 }, tag: "n:loop_error:p:3", source: "task" },
  mate_dm: { category: "messages", target: { peerId: "u9" }, tag: "n:mate_dm:dm:u9", source: "message" },
  user_mention: { category: "messages", target: { slug: "p", sessionId: 3 }, tag: "n:user_mention:p:3", source: "message" },
};

Object.keys(ACTIVITY).forEach(function (type) {
  var row = ACTIVITY[type];

  test(type + ": registered, tagged from its target, categorised by the registry (AC3, AC6)", function () {
    var push = spyPush();
    var sent = notifyApi.notifyFor(push).notify(type, row.target, {
      push: { title: "T", body: "B" },
      banner: { title: "T", preview: "B" },
    }, { ownerId: "alice" });
    assert.equal(sent.tag, row.tag);
    assert.equal(sent.type, type);
    assert.equal(sent.collapse, "session");
    assert.equal(sent.core, 1);
    assert.equal(push.calls.length, 1);
    assert.equal(push.calls[0].to, "alice");
    assert.equal(push.calls[0].payload.tag, row.tag);
    var items = feed.list();
    assert.equal(items.length, 1, "the same call is one row in the feed");
    assert.equal(items[0].notifyType, type);
    assert.equal(items[0].source, row.source);
    assert.equal(items[0].category, row.category);
    assert.equal(items[0].needsAttention, false, "an activity never needs the person");
    assert.equal(prefs.categoryOfPush({ type: type }), row.category);
    assert.equal(prefs.categoryOfNotification(type), row.category);
  });

  test(type + ": content naming a target user or owner does not change the audience (AC8)", function () {
    var push = spyPush();
    notifyApi.notifyFor(push).notify(type, row.target, {
      push: { title: "T", body: "B", targetUserId: "mallory", ownerId: "mallory" },
      banner: { title: "T", targetUserId: "mallory", targetUserIds: ["mallory"], ownerId: "mallory" },
    }, { ownerId: "alice" });
    assert.deepEqual(push.calls.map(function (c) { return c.to; }), ["alice"]);
    assert.equal(feed.list()[0].audience.ownerId, "alice");
    assert.equal(feed.list()[0].audience.admins, false);
  });

  test(type + ": an ownerless session goes to the admins in multi-user mode, to everyone in single-user", function () {
    var multi = spyPush();
    notifyApi.notifyFor(multi).notify(type, row.target, { push: { title: "T", body: "B" } }, {
      ownerId: null, isMultiUser: MULTI, listAdmins: function () { return ["admin-1"]; },
    });
    assert.deepEqual(multi.calls.map(function (c) { return c.to; }), ["admin-1"]);
    var single = spyPush();
    notifyApi.notifyFor(single).notify(type, row.target, { push: { title: "T", body: "B" } }, {
      ownerId: null, isMultiUser: function () { return false; },
    });
    assert.deepEqual(single.calls.map(function (c) { return c.to; }), ["everyone"]);
  });

  test(type + ": no activity type is closed when a prompt resolves", function () {
    var push = spyPush();
    var core = notifyApi.notifyFor(push);
    core.notify(type, row.target, { push: { title: "T", body: "B" } }, { ownerId: "alice" });
    push.calls.length = 0;
    core.resolve({ slug: "p", sessionId: 3 }, { ownerId: "alice" });
    assert.deepEqual(push.calls.filter(function (c) { return c.payload.closes === type; }), []);
    assert.equal(feed.list().length, 1, "nor is its feed row withdrawn");
  });
});

// AC1, AC2: the finished turn, on the real message processor.
async function finishTurns(opts, steps) {
  var push = spyPush();
  var server = await world.createServer({ pushModule: push, multiUser: opts.multiUser, users: opts.users });
  try {
    await server.startQuery();
    if (opts.ownerId) server.session.ownerId = opts.ownerId;
    server.session.responsePreview = "all done";
    server.session.title = "Fix the build";
    steps(server);
    await new Promise(function (r) { setImmediate(r); });
    return { push: push.calls, items: server.feed.list(), server: server };
  } finally {
    server.shutdown();
    world.removeHome(server.home);
  }
}

function finish(server) {
  server.sdk({ yokeType: "result", cost: 0.01, duration: 10, sessionId: "cli" });
}

test("a finished turn pushes and is a feed row carrying the project and session, to the owner alone (AC1)", async function () {
  var r = await finishTurns({ multiUser: true, ownerId: "alice" }, finish);
  var done = r.push.filter(function (c) { return c.payload.type === "response_done"; });
  assert.equal(done.length, 1);
  assert.equal(done[0].to, "alice");
  var sid = String(r.server.session.localId);
  assert.deepEqual(done[0].payload.target, { slug: "harness", sessionId: sid, requestId: null });
  assert.equal(done[0].payload.url, "/p/harness/?session=" + sid);
  assert.equal(done[0].payload.title, "Fix the build");
  assert.equal(done[0].payload.body, "all done");
  var rows = r.items.filter(function (i) { return i.notifyType === "response_done"; });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].slug, "harness");
  assert.equal(rows[0].sessionId, sid);
  assert.equal(rows[0].audience.ownerId, "alice");
  assert.equal(rows[0].state, "done");
  assert.equal(rows[0].needsAttention, false);
});

test("two turns in one session collapse to one tag and one row; another session gets its own (AC2)", async function () {
  var r = await finishTurns({ multiUser: false }, function (server) {
    finish(server);
    server.session.responsePreview = "second";
    finish(server);
    var other = server.sm.createSessionRaw({});
    other.cliSessionId = "other-" + other.localId;
    other.responsePreview = "elsewhere";
    server.bridge.processSDKMessage(other, { yokeType: "result", cost: 0.01, duration: 10, sessionId: "cli2" });
  });
  var tags = r.push.filter(function (c) { return c.payload.type === "response_done"; }).map(function (c) { return c.payload.tag; });
  var first = "n:response_done:harness:" + r.server.session.localId;
  assert.equal(tags.length, 3);
  assert.equal(tags[0], first);
  assert.equal(tags[1], first);
  assert.notEqual(tags[2], first);
  var rows = r.items.filter(function (i) { return i.notifyType === "response_done"; });
  assert.equal(rows.length, 2, "one row per session");
});

test("a turn of a loop's own session pushes and raises no banner: it is a quiet row at most", async function () {
  var r = await finishTurns({ multiUser: false }, function (server) {
    server.session.loop = { active: true };
    finish(server);
  });
  assert.equal(r.push.filter(function (c) { return c.payload.type === "response_done"; }).length, 1);
  assert.ok(r.items.length > 0, "the turn is in the feed, or the check below proves nothing");
  r.items.forEach(function (i) { assert.equal(i.needsAttention, false, "nothing in the feed interrupts for it"); });
});

// AC3: the loop's end, on the real loop engine.
function loopHarness(push) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-loop-notify-"));
  var cwd = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-loop-notify-cwd-"));
  var env = Object.assign({}, process.env, {
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  });
  execFileSync("git", ["init", "-q"], { cwd: cwd, env: env });
  execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "init"], { cwd: cwd, env: env });
  var sessions = new Map();
  var nextId = 1;
  var noop = function () {};
  var ctx = {
    cwd: cwd,
    slug: "loop-project",
    sm: {
      sessions: sessions,
      setResolveLoopInfo: noop,
      createSession: function () {
        var s = { localId: nextId++, history: [], loop: {}, isProcessing: false, ownerId: "alice" };
        sessions.set(s.localId, s);
        return s;
      },
      switchSession: noop, saveSessionFile: noop, appendToSessionFile: noop, broadcastSessionList: noop,
      recordHistoryEntry: function (sess, obj) { sess.history.push(obj); },
    },
    sdk: { startQuery: noop },
    send: noop, sendTo: noop, sendToSession: noop,
    pushModule: push,
    getHubSchedules: function () { return []; },
    getAllProjectSessions: function () { return []; },
    getStatus: noop,
    getLinuxUserForSession: function () { return null; },
    onProcessingChanged: noop,
    hydrateImageRefs: noop,
  };
  ["../lib/config", "../lib/utils", "../lib/store", "../lib/scheduler", "../lib/project-loop", "../lib/loop-handoff"]
    .forEach(function (m) { delete require.cache[require.resolve(m)]; });
  var orig = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = home;
  var engine;
  try {
    engine = require("../lib/project-loop").attachLoop(ctx);
  } finally {
    if (orig === undefined) delete process.env.CLAGENTIC_HOME; else process.env.CLAGENTIC_HOME = orig;
  }
  engine.stopTimer();
  var dir = path.join(cwd, ".claude", "loops", "loop_notify");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "Do the task.");
  fs.writeFileSync(path.join(dir, "JUDGE.md"), "Judge it.");
  fs.writeFileSync(path.join(dir, "LOOP.json"), JSON.stringify({ maxIterations: 3 }));
  engine.loopState.loopId = "loop_notify";
  engine.loopState.loopFilesId = "loop_notify";
  engine.loopState.wizardData = { loopMode: "judge" };
  return {
    engine: engine,
    ctx: ctx,
    cleanup: async function () {
      engine.stopClaudeDirWatch();
      await removeTempHome(home);
      await removeTempHome(cwd);
    },
  };
}

test("a loop that stops carries its project, its last session and its owner; a tap lands on the project (AC3)", async function () {
  var origSetTimeout = global.setTimeout;
  var armed = [];
  global.setTimeout = function (f, d) { var t = origSetTimeout(f, d); armed.push(t); return t; };
  var push = spyPush();
  var h;
  var loopFeed = null;
  var feedModule = null;
  try {
    h = loopHarness(push);
    // The harness world purges lib/ from the module cache, so the engine just
    // loaded holds the feed module that is cached now, not the one this file
    // imported first: the loop's feed is installed there.
    feedModule = require("../lib/activity-feed");
    loopFeed = feedModule.createActivityFeed({
      forEachConnection: function () {}, projectAccess: { canAccess: function () { return true; } }, isMultiUser: function () { return false; },
      itemsFile: path.join(ownHome, "loop-feed.json"), acksFile: path.join(ownHome, "loop-acks.json"),
      persistItems: function () { return Promise.resolve(); }, persistAcks: function () { return Promise.resolve(); },
    });
    feedModule.install(loopFeed);
    h.engine.startLoop({ maxIterations: 3, name: "nightly" });
    var sid = h.engine.loopState.currentSessionId;
    h.engine.stopLoop();
    h.ctx.sm.sessions.get(sid).onQueryComplete(h.ctx.sm.sessions.get(sid));
  } finally {
    global.setTimeout = origSetTimeout;
    armed.forEach(function (t) { clearTimeout(t); });
    if (loopFeed) feedModule.uninstall(loopFeed);
    if (h) await h.cleanup();
  }
  assert.equal(push.calls.length, 1);
  assert.equal(push.calls[0].to, "alice");
  var p = push.calls[0].payload;
  assert.equal(p.type, "loop_complete");
  assert.equal(p.tag, "n:loop_complete:loop-project:1");
  assert.deepEqual(p.target, { slug: "loop-project", sessionId: "1", requestId: null });
  assert.equal(p.url, "/p/loop-project/?session=1");
  assert.equal(p.body, "Stopped by user");
  var rows = loopFeed.list(function (i) { return i.notifyType === "loop_complete"; });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].slug, "loop-project");
  assert.equal(rows[0].audience.ownerId, "alice");
  assert.equal(rows[0].state, "done");
});

// AC4: a direct message.
function dmWorld() {
  var push = spyPush();
  var sent = [];
  var ctx = {
    users: {},
    dm: { sendMessage: function () { return { text: "hi" }; } },
    projects: new Map([["p", { forEachClient: function () {} }]]),
    pushModule: push,
  };
  var ws = { _clagenticUser: { id: "u1", displayName: "Una" }, send: function (m) { sent.push(JSON.parse(m)); } };
  return { push: push, ws: ws, dm: attachDm(ctx) };
}

test("a direct message pushes and is a feed row for the recipient alone, with a target that opens the conversation (AC4)", function () {
  var w = dmWorld();
  w.dm.handleMessage(w.ws, { type: "dm_send", dmKey: "u1:u2", text: "lunch?" });
  assert.equal(w.push.calls.length, 1);
  assert.equal(w.push.calls[0].to, "u2");
  var p = w.push.calls[0].payload;
  assert.equal(p.tag, "n:mate_dm:dm:u1");
  assert.deepEqual(p.target, { slug: null, sessionId: null, requestId: null, peerId: "u1" });
  assert.equal(p.url, "/?dm=u1");
  assert.equal(p.title, "Una");
  assert.equal(p.body, "lunch?");
  var rows = feed.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].notifyType, "mate_dm");
  assert.equal(rows[0].audience.ownerId, "u2");
  assert.equal(rows[0].title, "Una");
  assert.equal(rows[0].meta.peerId, "u1", "the row opens the conversation with the sender");
  assert.equal(NotifyTarget.parsePeerLink("?dm=u1"), "u1");
  assert.equal(NotifyTarget.parsePeerLink("?dm=../x"), null);
});

test("a second message from the same person replaces the first; another sender does not", function () {
  var w = dmWorld();
  w.dm.handleMessage(w.ws, { type: "dm_send", dmKey: "u1:u2", text: "one" });
  w.dm.handleMessage(w.ws, { type: "dm_send", dmKey: "u1:u2", text: "two" });
  var other = { _clagenticUser: { id: "u3", username: "tom" }, send: function () {} };
  w.dm.handleMessage(other, { type: "dm_send", dmKey: "u3:u2", text: "three" });
  assert.deepEqual(w.push.calls.map(function (c) { return c.payload.tag; }), ["n:mate_dm:dm:u1", "n:mate_dm:dm:u1", "n:mate_dm:dm:u3"]);
  assert.equal(feed.list().length, 2, "one row per sender");
});

test("a tap on a message notification hands the page the conversation to open (AC4)", async function () {
  var posted = [];
  var win = { url: "https://h.example/", visibilityState: "visible", focus: function () { return Promise.resolve(); }, postMessage: function (m) { posted.push(m); } };
  var p = payloads.buildPayload(notifyApi.getType("mate_dm"), NotifyTarget.makeTarget({ peerId: "u1" }), { title: "Una", body: "hi" });
  await sw.handleClick({
    scope: "https://h.example/",
    clients: { matchAll: function () { return Promise.resolve([win]); }, openWindow: function () { throw new Error("a window exists"); } },
  }, { data: p });
  assert.deepEqual(posted, [{ type: "notify_route", target: { slug: null, sessionId: null, requestId: null, peerId: "u1" }, notifyType: "mate_dm" }]);
});

// AC5: a mention.
function mentionWorld(online) {
  var push = spyPush();
  var sessionOwner = "owner-1";
  var attached = attachUserMention({
    slug: "proj",
    sm: { recordHistoryEntry: function () {}, appendToSessionFile: function () {} },
    send: function () {}, sendTo: function () {}, sendToSession: function () {},
    sendToSessionOthers: function () {},
    getSessionForWs: function () { return { localId: 7, ownerId: sessionOwner }; },
    getLinuxUserForSession: function () { return null; },
    saveImageFile: function () { return null; },
    usersModule: { findUserById: function (id) { return { id: id, username: "bea", displayName: "Bea" }; } },
    pushModule: push,
    isUserOnline: function () { return online; },
  });
  var ws = { _clagenticUser: { id: "u1", username: "una" } };
  return { push: push, run: function () { attached.handleUserMention(ws, { targetUserId: "u2", text: "look at this" }); } };
}

test("a mention pushes to the mentioned user with a target that opens the project's session (AC5)", function () {
  var w = mentionWorld(false);
  w.run();
  assert.equal(w.push.calls.length, 1);
  assert.equal(w.push.calls[0].to, "u2");
  var p = w.push.calls[0].payload;
  assert.deepEqual(p.target, { slug: "proj", sessionId: "7", requestId: null });
  assert.equal(p.url, "/p/proj/?session=7");
  assert.equal(p.title, "@una mentioned you");
  var rows = feed.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].slug, "proj");
  assert.equal(rows[0].sessionId, "7");
  assert.equal(rows[0].audience.ownerId, "u2");
});

test("a mention of a user who is online is a feed row only: the push waits for them to be away", function () {
  var w = mentionWorld(true);
  w.run();
  assert.deepEqual(w.push.calls, []);
  assert.equal(feed.list().length, 1);
  assert.equal(feed.list()[0].audience.ownerId, "u2");
});

test("a presence reader that fails counts as offline", function () {
  var push = spyPush();
  notifyApi.notifyFor(push).notify("user_mention", { slug: "p", sessionId: 1 }, { push: { title: "T", body: "B" } }, {
    ownerId: "u2", isOnline: function () { throw new Error("no presence"); },
  });
  assert.equal(push.calls.length, 1);
});

// The page's own done notification and the push for the same turn share a tag.
test("the page and the core derive the same tag for a finished turn", function () {
  var target = { slug: "p", sessionId: 3 };
  var core = payloads.buildPayload(notifyApi.getType("response_done"), NotifyTarget.makeTarget(target), { title: "T", body: "B" });
  assert.equal(NotifyTarget.tagFor("response_done", "session", target), core.tag);
});

// AC6: the legacy tags and the legacy payload branch are gone from the tree.
test("no emitter or reader in lib/ keeps a legacy tag or the legacy payload branch (AC6)", function () {
  var lib = path.join(__dirname, "..", "lib");
  var hits = [];
  (function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      var p = path.join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      if (!/\.js$/.test(e.name)) return;
      var text = fs.readFileSync(p, "utf8");
      ["claude-done", "claude-ask", "ralph-loop-done", "showLegacy", "clay-user-mention"].forEach(function (needle) {
        if (text.indexOf(needle) !== -1) hits.push(path.relative(lib, p) + ": " + needle);
      });
    });
  })(lib);
  assert.deepEqual(hits, []);
});

test("every sender goes through the core: no sendPush call outside it", function () {
  var lib = path.join(__dirname, "..", "lib");
  var senders = [];
  fs.readdirSync(lib).forEach(function (name) {
    if (!/\.js$/.test(name) || name === "push.js" || name === "push-audience.js") return;
    var text = fs.readFileSync(path.join(lib, name), "utf8");
    if (/\bsendPush(ToUser)?\s*\(/.test(text) || /\bpushForSession\s*\(/.test(text)) senders.push(name);
  });
  assert.deepEqual(senders, []);
});

// AC7: no item for a sessionless prompt, and nothing for a close to retire.
test("a sessionless prompt raises no feed item and its close retires nothing (AC7)", function () {
  var push = spyPush();
  var { createPromptRegistry } = require("../lib/prompt-registry");
  var reg = createPromptRegistry({
    index: {},
    saveSessionFile: function () {},
    getSession: function () { return null; },
    getProjectSlug: function () { return "p"; },
    getPushModule: function () { return push; },
    sendAndRecord: function () {},
    onProcessingChanged: function () {},
  });
  var opened = reg.open(null, "extension", { command: "tab_list", args: {} }, { notification: { title: "t", body: "b" }, timeoutMs: 0 });
  assert.equal(opened.pending, true);
  assert.deepEqual(feed.list(), []);
  assert.deepEqual(push.calls, []);
});

// An item aimed at a user is handed, on connect, to that user alone, whatever
// its type.
test("a targeted activity item is withheld from other viewers on connect and on the live send", function () {
  var live = [];
  var held = testFeed.installFeed({
    forEachConnection: function (fn) {
      [["u2", "ws-u2"], ["u3", "ws-u3"]].forEach(function (c) {
        fn({ readyState: 1, send: function (m) { live.push({ to: c[0], msg: JSON.parse(m) }); } }, { userId: c[0], proof: { authenticated: true } });
      });
    },
    isMultiUser: function () { return true; },
  });
  try {
    notifyApi.notifyFor(null).notify("mate_dm", { peerId: "u1" }, { banner: { senderName: "Una", preview: "hi" } }, { ownerId: "u2" });
    held.flush();
    var audience = require("../lib/activity-feed/audience").createAudience({
      projectAccess: { canAccess: function () { return true; } }, isMultiUser: function () { return true; },
    });
    var item = held.list()[0];
    assert.equal(audience.canSee(item, { userId: "u2", proof: { authenticated: true } }), true);
    assert.equal(audience.canSee(item, { userId: "u3", proof: { authenticated: true } }), false);
    assert.deepEqual(live.map(function (l) { return l.to; }), ["u2"]);
    // The connect path: the snapshot each user is handed holds it for u2 alone.
    var snapshotOf = function (id) {
      var out = null;
      held.connect({ _clagenticUser: { id: id }, _clagenticAuthenticated: true }, function (ws, m) { out = m; });
      return out.items.length;
    };
    assert.equal(snapshotOf("u2"), 1);
    assert.equal(snapshotOf("u3"), 0);
  } finally {
    testFeed.removeFeed(held);
  }
});
