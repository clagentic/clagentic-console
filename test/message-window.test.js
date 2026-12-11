"use strict";
// The message window bounds how many message nodes #messages keeps: it evicts
// the oldest from the top while the user is at the bottom and lowers the page
// boundary (historyFrom) to the first node kept, so scroll-up pagination pages
// the evicted ones back in with no gap and no duplicate.
//
// Part one drives the planner (lib/public/modules/message-window.js) over a
// table of node layouts. Part two drives the real lib/sessions.js and the real
// lib/public ESM graph under Node with the shared fake browser globals.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { pathToFileURL } = require("url");
var { installBrowserGlobals } = require("./helpers/fake-browser-globals.js");
var { makeMessagesEl } = require("./helpers/fake-messages-list.js");

var MODULES = path.join(__dirname, "..", "lib", "public", "modules");
function modUrl(name) { return pathToFileURL(path.join(MODULES, name)).href; }
var APP_JS_URL = pathToFileURL(path.join(__dirname, "..", "lib", "public", "app.js")).href;

// ---------------------------------------------------------------------------
// Part one: planEviction
// ---------------------------------------------------------------------------

function fakeNode(hidx, cls) {
  var classes = String(cls || "msg-user").split(/\s+/);
  return {
    classList: { contains: function (c) { return classes.indexOf(c) !== -1; } },
    dataset: hidx === null ? {} : { hidx: String(hidx) },
  };
}

function range(from, to) {
  var out = [];
  for (var i = from; i < to; i++) out.push(fakeNode(i));
  return out;
}

// cap 10, batch 4: a count over 10 drops down to 6, cut at the first node that
// paging can resume from.
var PLAN_ROWS = [
  { name: "at the cap, nothing goes", nodes: range(0, 10), expect: null },
  { name: "over the cap, down to cap minus batch", nodes: range(0, 14), expect: { removed: 8, boundary: 8 } },
  {
    name: "a node without an index cannot be the cut",
    nodes: range(0, 8).concat([fakeNode(null)], range(9, 14)),
    expect: { removed: 9, boundary: 9 },
  },
  {
    name: "one entry that made two nodes is not split",
    nodes: range(0, 7).concat([fakeNode(7), fakeNode(7)], range(9, 14)),
    expect: { removed: 9, boundary: 9 },
  },
  {
    name: "a kept node older than the cut forbids it",
    nodes: range(0, 13).concat([fakeNode(5)]),
    expect: null,
  },
  {
    name: "the sentinel and cursor overlays are not messages",
    nodes: [fakeNode(null, "history-sentinel")].concat(range(0, 10), [fakeNode(null, "remote-cursor"), fakeNode(null, "remote-selection")]),
    expect: null,
  },
  {
    name: "a pinned node in the dropped range stops the eviction",
    nodes: range(0, 14),
    pinned: [2],
    expect: null,
  },
];

PLAN_ROWS.forEach(function (row) {
  test("planEviction: " + row.name, async function () {
    var win = await import(modUrl("message-window.js"));
    var pinned = (row.pinned || []).map(function (i) { return row.nodes[i]; });
    var plan = win.planEviction({ children: row.nodes }, function (el) { return pinned.indexOf(el) !== -1; }, 10, 4);
    if (row.expect === null) {
      assert.equal(plan, null);
      return;
    }
    assert.equal(plan.remove.length, row.expect.removed);
    assert.equal(plan.boundary, row.expect.boundary);
    assert.equal(plan.keep, row.nodes[row.expect.removed]);
  });
});

// ---------------------------------------------------------------------------
// Part two: the pane through the real server history and client
// ---------------------------------------------------------------------------

var TOTAL = 1500;
var sockets = [];
var messagesEl;
var mods;

function makeSessionManager(tmpHome, live) {
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  var origHome = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = tmpHome;
  var sessions;
  try {
    sessions = require("../lib/sessions");
  } finally {
    if (origHome === undefined) delete process.env.CLAGENTIC_HOME;
    else process.env.CLAGENTIC_HOME = origHome;
  }
  return sessions.createSessionManager({
    cwd: tmpHome,
    send: function (obj) { live.push(obj); },
    sendTo: function (ws, obj) { live.push(obj); },
    // One connected client viewing the session: the live broadcast reaches it.
    sendEach: function (fn) {
      fn({ readyState: 1, _clagenticActiveSession: live.localId, send: function (data) { live.push(JSON.parse(data)); } }, null);
    },
  });
}

test.before(async function () {
  installBrowserGlobals({ sockets: sockets, requestAnimationFrame: function () { return 1; } });
  var realCreate = global.document.createElement;
  global.document.createElement = function (tag) {
    var el = realCreate(tag);
    el.classList.contains = function (c) { return String(el.className || "").split(/\s+/).indexOf(c) !== -1; };
    return el;
  };
  var realGetById = global.document.getElementById;
  messagesEl = makeMessagesEl(realGetById("messages"));
  global.document.getElementById = function (id) { return id === "messages" ? messagesEl : realGetById(id); };
  await import(APP_JS_URL);
  mods = {
    handlers: await import(modUrl("app-messages.js")),
    projects: await import(modUrl("app-projects.js")),
    replay: await import(modUrl("app-history-replay.js")),
    rendering: await import(modUrl("app-rendering.js")),
    win: await import(modUrl("message-window.js")),
    store: await import(modUrl("store.js")),
  };
});

// What the load_more_history handler (lib/project-sessions.js) serves for a
// page ending at `before`, stamped as it stamps it.
function olderPage(sm, sess, before) {
  var base = sess._historyBaseIndex || 0;
  var target = Math.max(0, before - sm.HISTORY_PAGE_SIZE);
  var from;
  var source;
  var offset;
  if (target >= base) {
    // Inside the in-memory tail.
    offset = base;
    source = sess.history;
    from = base + sm.extendWindowForVisibility(source, sm.findTurnBoundary(source, target - base), before - base);
  } else {
    // Below the trimmed head: the full on-disk history, absolute indices as is.
    offset = 0;
    source = sm.readSessionHistoryFromDisk(sess);
    from = sm.extendWindowForVisibility(source, sm.findTurnBoundary(source, target), before);
  }
  var items = source.slice(from - offset, before - offset).map(function (it, k) { return sm.stampHistoryIndex(it, from + k); });
  return { type: "history_prepend", items: items, meta: { from: from, to: before, hasMore: from > 0 } };
}

function messageNodes() {
  return messagesEl.children.filter(function (el) { return el.className !== "history-sentinel"; });
}

function nodeIndices() {
  return messageNodes().map(function (el) { return parseInt(el.dataset.hidx, 10); });
}

function pageUp(sm, sess, pages) {
  for (var i = 0; i < pages; i++) {
    var from = mods.store.store.get("historyFrom");
    if (from <= 0) return;
    mods.handlers.processMessage(olderPage(sm, sess, from));
  }
}

// A session of TOTAL user messages whose newest page the client has replayed
// into a clean pane. `done` removes its scratch directory.
function openSession() {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-msgwin-"));
  var live = [];
  var sm = makeSessionManager(tmpHome, live);
  var sess = sm.createSessionRaw({});
  live.localId = sess.localId;
  sess.cliSessionId = "sess-message-window";
  sm.saveSessionFile(sess);
  for (var i = 0; i < TOTAL; i++) sm.sendAndRecord(sess, { type: "user_message", text: "m" + i });
  live.length = 0;

  mods.projects.resetClientState();
  mods.store.store.set({ dmMode: false, loadingMore: false });
  mods.rendering.setIsUserScrolledUp(false);

  // Initial replay of the newest page, as the server sends it.
  sm.replayHistory(sess, undefined, {});
  // replayHistory answers the asking connection through the manager's `sendTo`.
  var replayed = live.splice(0);
  assert.ok(replayed.length > 2, "the replay sent the page, got " + replayed.length);
  assert.ok(replayed.every(function (m) { return m.type === "history_meta" || m.type === "history_done" || typeof m._hidx === "number"; }), "every replayed entry carries its history index");
  replayed.forEach(function (m) { mods.handlers.processMessage(m); });
  return { sm: sm, sess: sess, live: live, done: function () { fs.rmSync(tmpHome, { recursive: true, force: true }); } };
}

test("pane: evicts from the top at the bottom, pages evicted messages back in with no gap or duplicate", function () {
  var s = openSession();
  var sm = s.sm;
  var sess = s.sess;
  var live = s.live;
  var cap = mods.win.MESSAGE_NODE_CAP;
  try {

    // The user reads upward: pages accumulate past the cap, nothing is evicted.
    mods.rendering.setIsUserScrolledUp(true);
    pageUp(sm, sess, 7);
    assert.ok(messageNodes().length > cap, "paging up keeps every node while the user is reading, got " + messageNodes().length + " from " + mods.store.store.get("historyFrom"));

    // Back at the bottom: trimmed to the cap, the boundary is the first node kept.
    mods.rendering.setIsUserScrolledUp(false);
    mods.win.requestTrim();
    var kept = nodeIndices();
    assert.ok(kept.length <= cap, "trimmed to the cap, got " + kept.length);
    assert.equal(kept[0], mods.store.store.get("historyFrom"), "paging resumes at the first node kept");
    assert.ok(messagesEl.children[0].className === "history-sentinel", "the sentinel stands above the kept nodes");
    var topLooksLikeAReply = { classList: { contains: function () { return true; } } };
    assert.equal(mods.replay.canStitchDeltaRun(topLooksLikeAReply), false, "the page before an eviction boundary is not stitched into the top message");

    // Live arrivals never push the pane past the cap.
    for (var n = 0; n < 150; n++) sm.sendAndRecord(sess, { type: "user_message", text: "live" + n });
    live.splice(0).filter(function (m) { return m.type === "user_message"; }).forEach(function (m) {
      mods.handlers.processMessage(m);
      assert.ok(messageNodes().length <= cap, "live arrival kept the pane within the cap");
    });
    assert.ok(mods.store.store.get("historyFrom") > kept[0], "arrivals past the cap evicted from the top");

    // Reading up again pages every evicted message back, in order, once.
    mods.rendering.setIsUserScrolledUp(true);
    pageUp(sm, sess, 40);
    assert.equal(mods.store.store.get("historyFrom"), 0);
    var all = nodeIndices();
    var expected = [];
    for (var e = 0; e < TOTAL + 150; e++) expected.push(e);
    assert.deepEqual(all, expected, "every message once, oldest first");
  } finally {
    s.done();
  }
});

test("pane: an empty page keeps the eviction boundary, so a delta-ending page is not stitched onto it", function () {
  var s = openSession();
  try {
    mods.rendering.setIsUserScrolledUp(true);
    pageUp(s.sm, s.sess, 7);
    mods.rendering.setIsUserScrolledUp(false);
    mods.win.requestTrim();
    assert.equal(mods.store.store.get("historyFromEvicted"), true);

    // The node at the boundary reads as a reply: a stitch candidate if the
    // boundary were forgotten.
    var top = messageNodes()[0];
    top.className = "msg-assistant";
    var boundary = mods.store.store.get("historyFrom");

    mods.handlers.processMessage({ type: "history_prepend", items: [], meta: { from: boundary - 5, to: boundary, hasMore: true } });
    assert.equal(mods.store.store.get("historyFromEvicted"), true, "a page that rendered nothing leaves the boundary in place");

    mods.handlers.processMessage({
      type: "history_prepend",
      items: [{ type: "delta", text: "older reply", _hidx: boundary - 6 }],
      meta: { from: boundary - 6, to: boundary - 5, hasMore: true },
    });
    assert.notEqual(top.previousSibling.className, "history-sentinel", "the older reply rendered as its own message above the boundary node");
    assert.equal(mods.rendering.getFinalizedText(top), "", "nothing was stitched into the boundary node");
    assert.equal(mods.store.store.get("historyFromEvicted"), false, "a page that rendered a node clears the boundary");
  } finally {
    s.done();
  }
});

// Where nothing should be evicted: each row sets a state, asks for a trim and
// expects the pane untouched.
var NO_EVICTION_ROWS = [
  { name: "a session shorter than the cap", pages: 0, state: {} },
  { name: "DM mode", pages: 7, state: { dmMode: true } },
  { name: "a page request in flight", pages: 7, state: { loadingMore: true } },
];

NO_EVICTION_ROWS.forEach(function (row) {
  test("pane: nothing is evicted for " + row.name, function () {
    var s = openSession();
    try {
      mods.rendering.setIsUserScrolledUp(true);
      pageUp(s.sm, s.sess, row.pages);
      mods.rendering.setIsUserScrolledUp(false);
      mods.store.store.set(row.state);
      var before = messageNodes().length;
      var from = mods.store.store.get("historyFrom");
      mods.win.requestTrim();
      assert.equal(messageNodes().length, before);
      assert.equal(mods.store.store.get("historyFrom"), from);
      assert.equal(mods.store.store.get("historyFromEvicted"), false);
      if (row.pages) assert.ok(before > mods.win.MESSAGE_NODE_CAP, "the pane was over the cap, so only the state held the trim back");
    } finally {
      mods.store.store.set({ dmMode: false, loadingMore: false });
      s.done();
    }
  });
});

test("pane: a session switch clears the eviction state and the prepend anchor", function () {
  var s = openSession();
  try {
    mods.rendering.setIsUserScrolledUp(true);
    pageUp(s.sm, s.sess, 7);
    mods.rendering.setIsUserScrolledUp(false);
    mods.win.requestTrim();
    assert.equal(mods.store.store.get("historyFromEvicted"), true);
    mods.rendering.setPrependAnchor(messageNodes()[0]);

    mods.projects.resetClientState();
    assert.equal(messagesEl.children.length, 0, "the pane is emptied");
    assert.equal(mods.store.store.get("historyFromEvicted"), false);
    assert.equal(mods.store.store.get("historyFrom"), 0);
    assert.equal(mods.rendering.getPrependAnchor(), null);
  } finally {
    s.done();
  }
});
