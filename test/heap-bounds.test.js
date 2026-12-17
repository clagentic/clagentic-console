"use strict";

// The long-lived structures a weeks-long daemon holds are bounded, the shared
// message queue drops a push after end(), the worker's abort listeners are
// once-only, and the best-effort catches in the session and loop modules log
// instead of swallowing. Each row drives the real module.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

// The feed persists under the console config directory: keep it off the host's
// own.
var HOME = fs.mkdtempSync(path.join(os.tmpdir(), "heap-bounds-"));
process.env.CLAGENTIC_CONSOLE_HOME = HOME;

var skills = require("../lib/server-skills");
var { createMessageQueue } = require("../lib/sdk-message-queue");
var { logSwallowed } = require("../lib/log-swallowed");
var { onAbortOnce } = require("../lib/yoke/adapters/abort-listener");
var { notifyFor } = require("../lib/notify");
var { MAX_RECENT, createStore } = require("../lib/activity-feed/store");
var testFeed = require("./helpers/test-feed");

var ROOT = path.join(__dirname, "..");

// What a page is held of a prompt or a finished turn is the feed's item.
function withFeed(fn) {
  var feed = testFeed.installFeed();
  try {
    return fn(feed);
  } finally {
    testFeed.removeFeed(feed);
  }
}

function notifyInput(feed, toolInput) {
  notifyFor(null).notify("permission_request", { slug: "p", sessionId: 1, requestId: "r" },
    { banner: { title: "T", toolName: "T", toolInput: toolInput } }, { ownerId: null });
  return feed.list(function (item) { return item.requestId === "r"; })[0];
}

var BUDGET = 2000;

// Each row is one variant; a failing row is named by its subtest.
var NOTIFICATION_ROWS = [
  { name: "the list stops at the cap and drops the oldest", run: function () {
    // A clock that moves on every call, so "oldest" is never a tie.
    var clock = Date.now();
    var feed = testFeed.installFeed({ now: function () { return ++clock; } });
    try {
      var over = MAX_RECENT + 25;
      var core = notifyFor(null);
      for (var i = 0; i < over; i++) {
        core.notify("response_done", { slug: "p", sessionId: i }, { banner: { title: "T", preview: "v" + i } }, { ownerId: null });
      }
      var list = feed.list();
      assert.equal(list.length, MAX_RECENT);
      var ids = list.map(function (item) { return Number(item.sessionId); }).sort(function (a, b) { return a - b; });
      assert.equal(ids[ids.length - 1], over - 1, "newest kept");
      assert.equal(ids[0], over - MAX_RECENT, "oldest dropped");
    } finally {
      testFeed.removeFeed(feed);
    }
  } },
  { name: "a large value is clipped, a nested object keeps its shape as a marker, an input within budget is untouched", run: function () {
    withFeed(function (feed) {
      var n = notifyInput(feed, { file_path: "/a/b", content: "x".repeat(200000), nested: { big: "y".repeat(50000) }, list: ["z".repeat(9000)] });
      var input = n.meta.toolInput;
      assert.equal(input.file_path, "/a/b");
      assert.ok(input.content.length < 1000);
      assert.equal(typeof input.nested, "object", "a nested object stays an object");
      assert.equal(input.nested._truncated, true);
      assert.equal(typeof input.nested.preview, "string");
      assert.equal(typeof input.list, "object");
      assert.ok(JSON.stringify(input).length <= BUDGET);
      assert.deepEqual(notifyInput(feed, { command: "ls" }).meta.toolInput, { command: "ls" });
    });
  } },
  { name: "many short keys are held to the total and marked truncated, in one pass", run: function () {
    withFeed(function (feed) {
      var input = {};
      for (var i = 0; i < 100000; i++) input["key" + i] = "v" + i;
      // Work is counted, not timed: a pass that re-serialized the whole object
      // per dropped key would make tens of thousands of calls.
      var realStringify = JSON.stringify;
      var calls = 0;
      var out;
      try {
        JSON.stringify = function () { calls++; return realStringify.apply(JSON, arguments); };
        out = notifyInput(feed, input).meta.toolInput;
      } finally {
        JSON.stringify = realStringify;
      }
      var kept = Object.keys(out).length;
      assert.ok(calls <= 2 * (kept + 1) + 10, calls + " stringify calls for " + kept + " kept keys");
      assert.ok(JSON.stringify(out).length <= BUDGET, "was " + JSON.stringify(out).length);
      assert.equal(out._truncated, true);
      assert.equal(out.key0, "v0", "leading keys kept");
    });
  } },
  { name: "a reload clips a persisted item's large meta", run: function () {
    var doc = persistedDoc();
    doc.items[0].meta = { toolInput: { content: "z".repeat(300000) } };
    var list = reloadedFrom(doc);
    assert.equal(list.length, 1);
    assert.equal(list[0].meta._truncated, true, "an item never carries more than the page can be sent whole");
    assert.ok(JSON.stringify(list[0].meta).length < 1000);
  } },
  { name: "a reload caps the list and drops what is past the age limit", run: function () {
    var doc = persistedDoc();
    var proto = doc.items[0];
    var now = Date.now();
    doc.items = [];
    for (var i = 0; i < MAX_RECENT + 30; i++) {
      doc.items.push(Object.assign({}, proto, { id: "task:n" + i, sessionId: String(i), updatedAt: now - i, createdAt: now - i }));
    }
    doc.items.push(Object.assign({}, proto, { id: "task:old", updatedAt: now - 40 * 24 * 60 * 60 * 1000, createdAt: now - 40 * 24 * 60 * 60 * 1000 }));
    var list = reloadedFrom(doc);
    assert.equal(list.length, MAX_RECENT);
    assert.ok(!list.some(function (item) { return item.id === "task:old"; }), "the aged row is gone");
  } },
];

// What the feed writes for one finished turn, as a document a daemon would reload.
function persistedDoc() {
  var captured = null;
  var feed = testFeed.installFeed({ persistItems: function (doc) { captured = JSON.parse(JSON.stringify(doc)); return Promise.resolve(); } });
  try {
    notifyFor(null).notify("response_done", { slug: "p", sessionId: 1 }, { banner: { title: "T", preview: "v" } }, { ownerId: null });
    feed.flush();
  } finally {
    testFeed.removeFeed(feed);
  }
  assert.ok(captured && captured.items && captured.items.length === 1, "one persisted item to start from");
  return captured;
}

// A store started over a document on disk: what a restarted daemon holds.
function reloadedFrom(doc) {
  var file = path.join(HOME, "reload-" + (++reloadSeq) + ".json");
  fs.writeFileSync(file, JSON.stringify(doc));
  return createStore({ file: file, persist: function () { return Promise.resolve(); } }).list();
}
var reloadSeq = 0;

test("what the feed holds of notifications is bounded (AC1)", async function (t) {
  for (var row of NOTIFICATION_ROWS) await t.test(row.name, row.run);
});

test("skills cache: entry count stays bounded and expired entries are swept (AC2)", function () {
  skills.dropSkillsCache();
  for (var i = 0; i < skills.SKILLS_CACHE_MAX_ENTRIES * 3; i++) skills.putSkillsCache("search_" + i, "{}");
  assert.equal(skills.skillsCacheSize(), skills.SKILLS_CACHE_MAX_ENTRIES);

  skills.dropSkillsCache();
  var realNow = Date.now;
  try {
    var t = realNow();
    Date.now = function () { return t; };
    skills.putSkillsCache("old_a", "{}");
    skills.putSkillsCache("old_b", "{}");
    Date.now = function () { return t + 301000; };
    skills.putSkillsCache("fresh", "{}");
  } finally {
    Date.now = realNow;
  }
  assert.equal(skills.skillsCacheSize(), 1, "expired entries do not accumulate");
});

test("messageUUIDs: capped on record, rewind still resolves an old uuid from disk, eviction clears it (AC3)", function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "heap-bounds-sessions-"));
  try {
    ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
      delete require.cache[require.resolve(m)];
    });
    process.env.CLAGENTIC_CONSOLE_HOME = home;
    var sm = require("../lib/sessions").createSessionManager({
      cwd: home, send: function () {}, sendTo: function () {}, sendEach: function () {},
    });
    var sess = sm.createSessionRaw({});
    sess.cliSessionId = "sess-heap-bounds";
    // Line 0 of a session file is its meta record; the history lines follow.
    sm.saveSessionFile(sess);

    var total = 2100;
    for (var i = 0; i < total; i++) {
      // The processor's own pair: the index entry, then the recorded line.
      sess.messageUUIDs.push({ uuid: "u" + i, type: "user", historyIndex: i });
      sm.sendAndRecord(sess, { type: "message_uuid", uuid: "u" + i, messageType: "user" });
    }
    assert.ok(sess.messageUUIDs.length <= 2000, "capped, was " + sess.messageUUIDs.length);
    assert.equal(sess.messageUUIDs[sess.messageUUIDs.length - 1].uuid, "u" + (total - 1), "newest kept");
    assert.ok(!sess.messageUUIDs.some(function (m) { return m.uuid === "u0"; }), "oldest dropped");

    // Rewind loads the whole history first, so the dropped uuid is found.
    sm.loadFullSessionHistory(sess);
    assert.ok(sess.messageUUIDs.some(function (m) { return m.uuid === "u0"; }));
    assert.equal(sess.messageUUIDs.length, total);
    sm.retrimHistory(sess);
    assert.ok(sess.messageUUIDs.length <= 2000, "re-capped after the operation");

    sm.loadSessionHistory(sess);
    sm.forceEvictToLimit(0);
    assert.deepEqual(sess.messageUUIDs, [], "eviction clears it");
  } finally {
    process.env.CLAGENTIC_CONSOLE_HOME = HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("message queue: a push after end() is dropped and the worker uses the same module (AC4)", async function () {
  var q = createMessageQueue();
  q.push("a");
  q.end();
  q.push("b");
  var seen = [];
  for await (var m of q) seen.push(m);
  assert.deepEqual(seen, ["a"]);

  var waiting = createMessageQueue();
  var pending = waiting[Symbol.asyncIterator]().next();
  waiting.end();
  assert.deepEqual(await pending, { value: undefined, done: true });

  var worker = fs.readFileSync(path.join(ROOT, "lib/yoke/adapters/claude-worker.js"), "utf8");
  assert.match(worker, /require\("\.\.\/\.\.\/sdk-message-queue"\)/);
  assert.doesNotMatch(worker, /function createMessageQueue\(/);
  var bridge = fs.readFileSync(path.join(ROOT, "lib/sdk-bridge.js"), "utf8");
  assert.match(bridge, /require\("\.\/sdk-message-queue"\)/);
});

test("abort listener: fires once and leaves no listener; resolving removes it (AC5)", function () {
  var listenerCount = require("node:events").getEventListeners;

  var fired = new AbortController();
  var calls = 0;
  onAbortOnce(fired.signal, function () { calls++; });
  assert.equal(listenerCount(fired.signal, "abort").length, 1);
  fired.abort();
  assert.equal(calls, 1);
  assert.equal(listenerCount(fired.signal, "abort").length, 0, "a fired listener is gone");

  var settled = new AbortController();
  var removed = onAbortOnce(settled.signal, function () { calls++; });
  assert.equal(listenerCount(settled.signal, "abort").length, 1);
  removed();
  assert.equal(listenerCount(settled.signal, "abort").length, 0, "a resolved request leaves none");
  settled.abort();
  assert.equal(calls, 1, "a removed listener never fires");

  // The worker registers all three request kinds through this helper.
  var worker = fs.readFileSync(path.join(ROOT, "lib/yoke/adapters/claude-worker.js"), "utf8");
  assert.equal((worker.match(/\.addEventListener\("abort"/g) || []).length, 0);
  assert.equal((worker.match(/= onAbortOnce\(/g) || []).length, 3);
});

test("abort listener: an already-aborted signal runs the handler once and registers nothing", function () {
  var listenerCount = require("node:events").getEventListeners;
  var ac = new AbortController();
  ac.abort();
  var calls = 0;
  var removed = onAbortOnce(ac.signal, function () { calls++; });
  assert.equal(calls, 1, "handler ran synchronously, once");
  assert.equal(listenerCount(ac.signal, "abort").length, 0, "no listener left on the signal");
  removed();
  assert.equal(calls, 1, "the remover is a safe no-op");
});

test("catch sites: none of the named files keeps an empty catch body (AC6)", function () {
  var files = [
    "lib/sessions.js", "lib/project.js", "lib/project-loop.js", "lib/project-sessions.js",
    "lib/project-sessions-agents.js", "lib/memory-limits.js", "lib/drain.js",
    "lib/yoke/adapters/claude-worker.js",
  ];
  files.forEach(function (f) {
    var src = fs.readFileSync(path.join(ROOT, f), "utf8");
    var empty = src.match(/catch\s*(\([^)]*\))?\s*\{\s*\}/g) || [];
    assert.deepEqual(empty, [], f + " has an empty catch");
    assert.doesNotMatch(src, /\.catch\(function\s*\(\)\s*\{\s*\}\)/, f + " has an empty promise catch");
  });
  // The recovery and pressure callbacks keep their control flow and log.
  var limits = fs.readFileSync(path.join(ROOT, "lib/memory-limits.js"), "utf8");
  assert.match(limits, /onCrossing\(event\); \} catch \(cbErr\) \{ _logCallbackFailure\(/);
  assert.match(limits, /onRecovery\(event\); \} catch \(cbErr\) \{ _logCallbackFailure\(/);
  var drain = fs.readFileSync(path.join(ROOT, "lib/drain.js"), "utf8");
  assert.match(drain, /pressure_callback_failed/);
});

test("logSwallowed: records a failure with its scope, skips a missing file only when told (AC6)", function () {
  var lines = [];
  var orig = console.error;
  console.error = function () { lines.push(Array.prototype.join.call(arguments, " ")); };
  try {
    logSwallowed("scope", "step", new Error("boom"));
    var gone = Object.assign(new Error("gone"), { code: "ENOENT" });
    logSwallowed("scope", "probe", gone, { missingOk: true });
    logSwallowed("scope", "strict", gone);
  } finally {
    console.error = orig;
  }
  assert.deepEqual(lines, ["[scope] step failed: boom", "[scope] strict failed: gone"]);
});

// The session list: any number of requests in a tick send one list per client,
// built once per session. Rows count sends and builds; none times anything.
function listWorld(multiUser) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "heap-bounds-list-"));
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  var clients = [];
  var plain = [];
  var mgrOpts = {
    cwd: home,
    send: function (m) { plain.push(m); },
    sendTo: function (ws, m) { ws.send(JSON.stringify(m)); },
  };
  if (multiUser) mgrOpts.sendEach = function (fn) { clients.forEach(function (c) { fn(c); }); };
  var sm = require("../lib/sessions").createSessionManager(mgrOpts);
  function client() {
    var c = { readyState: 1, frames: [], _clagenticActiveSession: null };
    c.send = function (data) { c.frames.push(JSON.parse(data)); };
    clients.push(c);
    return c;
  }
  function lists(c) { return c.frames.filter(function (f) { return f.type === "session_list"; }); }
  function tick() { return new Promise(function (r) { setImmediate(r); }); }
  return {
    sm: sm, plain: plain, client: client, lists: lists, tick: tick,
    done: function () {
      process.env.CLAGENTIC_CONSOLE_HOME = HOME;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

var LIST_ROWS = [
  {
    name: "a burst of requests sends one list per client holding the last state (AC1)",
    run: async function (w) {
      var a = w.client();
      var b = w.client();
      var s = w.sm.createSessionRaw({});
      await w.tick();
      a.frames.length = 0; b.frames.length = 0;
      for (var i = 0; i < 6; i++) { s.title = "t" + i; w.sm.broadcastSessionList(); }
      assert.equal(a.frames.length, 0, "nothing sent inside the tick");
      await w.tick();
      [a, b].forEach(function (c) {
        assert.equal(w.lists(c).length, 1);
        assert.equal(w.lists(c)[0].sessions.filter(function (e) { return e.id === s.localId; })[0].title, "t5");
      });
    },
  },
  {
    name: "without per-client delivery a burst sends one payload (AC1)",
    plain: true,
    run: async function (w) {
      w.sm.createSessionRaw({});
      await w.tick();
      w.plain.length = 0;
      for (var i = 0; i < 4; i++) w.sm.broadcastSessionList();
      await w.tick();
      assert.equal(w.plain.filter(function (m) { return m.type === "session_list"; }).length, 1);
    },
  },
  {
    name: "client-independent fields are built once per session, not once per client; active and unread stay per client (AC2)",
    run: async function (w) {
      var a = w.client();
      var b = w.client();
      w.sm.createSessionRaw({});
      w.sm.createSessionRaw({});
      var built = 0;
      w.sm.sessions.forEach(function (s) { s.loop = { loopId: "l" + s.localId }; });
      w.sm.setResolveLoopInfo(function () { built++; return null; });
      var ids = Array.from(w.sm.sessions.keys());
      a._clagenticActiveSession = ids[0];
      b._clagenticActiveSession = ids[1];
      b._clagenticUnread = {}; b._clagenticUnread[ids[0]] = 3;
      await w.tick();
      built = 0; a.frames.length = 0; b.frames.length = 0;
      w.sm.broadcastSessionList();
      await w.tick();
      assert.equal(built, ids.length, "one build per session for two clients");
      var entry = function (c, id) { return w.lists(c)[0].sessions.filter(function (e) { return e.id === id; })[0]; };
      assert.equal(entry(a, ids[0]).active, true);
      assert.equal(entry(b, ids[0]).active, false);
      assert.equal(entry(b, ids[1]).active, true);
      assert.equal(entry(a, ids[0]).unread, 0);
      assert.equal(entry(b, ids[0]).unread, 3);
    },
  },
  {
    name: "a manager destroyed with a list queued sends nothing (AC4)",
    run: async function (w) {
      var a = w.client();
      await w.tick();
      a.frames.length = 0;
      w.sm.broadcastSessionList();
      w.sm.destroy();
      await w.tick();
      assert.equal(a.frames.length, 0);
    },
  },
  {
    name: "switchSession sends session_switched, then the list, then the history, as before (AC3)",
    run: async function (w) {
      var a = w.client();
      var s = w.sm.createSessionRaw({});
      a.frames.length = 0;
      w.sm.switchSession(s.localId, a);
      var types = a.frames.map(function (f) { return f.type; });
      var switched = types.indexOf("session_switched");
      var list = types.indexOf("session_list");
      assert.ok(switched >= 0 && list > switched, "list follows the switch in the same tick: " + types.join(","));
      var replay = types.indexOf("history_meta");
      if (replay >= 0) assert.ok(list < replay, "list precedes the history replay");
    },
  },
];

LIST_ROWS.forEach(function (row) {
  test("session list: " + row.name, async function () {
    var w = listWorld(!row.plain);
    try { await row.run(w); } finally { w.done(); }
  });
});
