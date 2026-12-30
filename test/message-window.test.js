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
var created = [];

// The shared fake list answers `.class` lookups only. The readers under test
// look children up by attribute and by :not(), so give this list a small
// matcher for the selector shapes they use: `.a`, `[data-x]`, `[data-x="v"]`,
// joined (`.a[data-x]`), comma lists, and a trailing `:not(...)`.
function installSelectors(list) {
  function dataKey(attr) { return attr.replace(/^data-/, "").replace(/-([a-z])/g, function (m, c) { return c.toUpperCase(); }); }
  function matchesSimple(el, sel) {
    var re = /\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
    var m;
    var any = false;
    while ((m = re.exec(sel))) {
      any = true;
      if (m[1]) {
        if (String(el.className || "").split(/\s+/).indexOf(m[1]) === -1) return false;
      } else {
        var v = el.dataset ? el.dataset[dataKey(m[2])] : undefined;
        if (v === undefined || (m[3] !== undefined && String(v) !== m[3])) return false;
      }
    }
    return any;
  }
  function matches(el, sel) {
    var nots = [];
    var base = sel.replace(/:not\(([^)]*)\)/g, function (all, inner) { nots.push(inner); return ""; });
    return matchesSimple(el, base) && !nots.some(function (n) { return matchesSimple(el, n); });
  }
  function all(sel) {
    var parts = sel.split(",");
    return list.children.filter(function (el) { return parts.some(function (p) { return matches(el, p.trim()); }); });
  }
  list.querySelectorAll = all;
  list.querySelector = function (sel) { return all(sel)[0] || null; };
}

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
    // Keep the handlers so a test can fire a click, and the elements so it can find them.
    el._on = {};
    el.addEventListener = function (type, fn) { el._on[type] = fn; };
    created.push(el);
    return el;
  };
  global.document.createTreeWalker = function () { return { nextNode: function () { return null; } }; };
  global.document.createElementNS = function (ns, tag) { return global.document.createElement(tag); };
  global.history.back = function () {};
  global.NodeFilter = { SHOW_TEXT: 4 };
  var realGetById = global.document.getElementById;
  messagesEl = makeMessagesEl(realGetById("messages"));
  installSelectors(messagesEl);
  global.document.getElementById = function (id) {
    if (id === "messages") return messagesEl;
    var el = realGetById(id);
    el.select = function () {};
    // A form field has a value: the composer is read when a turn starts or ends.
    el.value = "";
    return el;
  };
  await import(APP_JS_URL);
  mods = {
    tools: await import(modUrl("tools.js")),
    rewind: await import(modUrl("rewind.js")),
    mention: await import(modUrl("mention.js")),
    search: await import(modUrl("session-search.js")),
    cursors: await import(modUrl("app-cursors.js")),
    wsref: await import(modUrl("ws-ref.js")),
    nav: await import(modUrl("pending-navigate.js")),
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

function toolGroupNodes() {
  return messagesEl.children.filter(function (el) { return String(el.className).indexOf("tool-group") !== -1; });
}

// A pane whose oldest node is a tool group, followed by live arrivals past the
// cap, through the real client path. `finish` ends the group's tool first.
function paneWithToolGroup(finish) {
  mods.projects.resetClientState();
  mods.store.store.set({ dmMode: false, loadingMore: false, replayingHistory: false });
  mods.rendering.setIsUserScrolledUp(false);
  var h = mods.handlers;
  h.processMessage({ type: "tool_start", id: "the-tool", name: "Bash", _hidx: 0 });
  h.processMessage({ type: "tool_executing", id: "the-tool", name: "Bash", input: { command: "ls" }, _hidx: 1 });
  if (finish) h.processMessage({ type: "tool_result", id: "the-tool", content: "ok", is_error: false, _hidx: 2 });
  // The fake DOM does not nest the tool cards in their group; give the group the
  // cards a browser would find inside it.
  toolGroupNodes()[0].querySelectorAll = function (sel) {
    return sel === "[data-tool-id]" ? created.filter(function (el) { return el.dataset && el.dataset.toolId; }) : [];
  };
  for (var i = 0; i < mods.win.MESSAGE_NODE_CAP + 50; i++) h.processMessage({ type: "user_message", text: "u" + i, _hidx: 4 + i });
}

// The pane the readers run against: the tool group (its tool finished) evicted.
function paneWithEvictedTools() {
  paneWithToolGroup(true);
  assert.equal(toolGroupNodes().length, 0, "the oldest node, the tool group, was evicted");
  assert.equal(mods.store.store.get("historyFromEvicted"), true);
}

// One row per distinct reader path that looks up an element after its target
// was evicted. Each drives the real reader: it must not throw, and it behaves
// as for a message that was never paged in.
var READER_ROWS = [
  {
    name: "tool records: a result for an evicted tool",
    run: function () {
      var before = messagesEl.children.length;
      assert.equal(mods.tools.getTools()["the-tool"], undefined, "the finished tool's record was released with its card");
      assert.doesNotThrow(function () {
        mods.handlers.processMessage({ type: "tool_result", id: "the-tool", content: "late" });
      });
      assert.equal(messagesEl.children.length, before, "a result for an evicted card draws nothing new");
    },
  },
  {
    name: "running tool: its node is not evicted, its result renders into the attached card, then it can go",
    build: function () { paneWithToolGroup(false); },
    run: function () {
      var group = toolGroupNodes()[0];
      assert.ok(group, "the group holding a running tool survived eviction");
      assert.ok(messageNodes().length > mods.win.MESSAGE_NODE_CAP, "eviction waited rather than dropping it");
      var card = mods.tools.getTools()["the-tool"].el;
      var shown = card.children.length;
      mods.handlers.processMessage({ type: "tool_result", id: "the-tool", content: "finished", is_error: false, _hidx: 2 });
      assert.ok(card.children.length > shown, "the result was drawn into the card");
      assert.ok(card.parentNode !== null || toolGroupNodes()[0] === group, "the card is still in the pane");
      mods.handlers.processMessage({ type: "user_message", text: "after", _hidx: 9999 });
      assert.equal(toolGroupNodes().length, 0, "once its tool finished the node is evictable");
      assert.ok(messageNodes().length <= mods.win.MESSAGE_NODE_CAP);
    },
  },
  {
    name: "uuid readers: rewind timeline, message_uuid assignment",
    run: function () {
      var users = messageNodes().filter(function (el) { return el.className.indexOf("msg-user") !== -1; });
      users.slice(-3).forEach(function (el, i) { el.dataset.uuid = "kept-" + i; });
      var markersBefore = created.filter(function (el) { return el.className === "rewind-timeline-marker"; }).length;
      assert.doesNotThrow(function () { mods.rewind.setRewindMode(true); });
      var markers = created.filter(function (el) { return el.className === "rewind-timeline-marker"; }).length - markersBefore;
      assert.equal(markers, 3, "the timeline lists the retained messages only");
      mods.rewind.setRewindMode(false);
      assert.doesNotThrow(function () {
        mods.handlers.processMessage({ type: "message_uuid", uuid: "a-1", messageType: "assistant" });
        mods.handlers.processMessage({ type: "message_uuid", uuid: "u-1", messageType: "user" });
      });
      assert.equal(users[users.length - 4].dataset.uuid, "u-1", "the uuid went to the newest message without one");
    },
  },
  {
    name: "mention: a stream delta for an evicted mention block",
    run: function () {
      mods.mention.handleMentionStart({ mateId: "m1", mateName: "Mate" });
      var block = messagesEl.children[messagesEl.children.length - 1];
      block.remove();
      assert.doesNotThrow(function () { mods.mention.handleMentionStream({ delta: "hi" }); });
      var last = messagesEl.children[messagesEl.children.length - 1];
      assert.ok(last !== block && last.className.indexOf("msg-mention-dm") !== -1, "the block is drawn again at the bottom");
    },
  },
  {
    name: "search: jumping to a hit in evicted history pages from the eviction boundary",
    run: function () {
      var sent = [];
      mods.wsref.setWs({ readyState: 1, send: function (data) { sent.push(JSON.parse(data)); } });
      try {
        // The fake classList does not edit className, so open the bar by hand.
        created.filter(function (el) { return el.id === "session-search-bar"; }).forEach(function (el) { el.className = "session-search-bar"; });
        mods.search.openSearch("u1");
        mods.search.handleFindInSessionResults({ query: "u1", hits: [{ historyIndex: 5, snippet: "u1", ts: 0 }], total: 700 });
        var marker = created.filter(function (el) { return String(el.className).indexOf("search-hit-marker") !== -1; }).pop();
        assert.doesNotThrow(function () { marker._on.click(); });
        assert.deepEqual(sent.pop(), { type: "load_more_history", before: mods.store.store.get("historyFrom"), target: 5 });
      } finally {
        mods.search.closeSearch();
        mods.wsref.setWs(null);
      }
    },
  },
  {
    name: "data-turn: renumbering after a page is read in above the eviction boundary",
    run: function () {
      var from = mods.store.store.get("historyFrom");
      assert.doesNotThrow(function () {
        mods.handlers.processMessage({
          type: "history_prepend",
          items: [{ type: "user_message", text: "older", _hidx: from - 1 }],
          meta: { from: from - 1, to: from, hasMore: true },
        });
      });
      var turns = messageNodes().filter(function (el) { return el.dataset.turn !== undefined; }).map(function (el) { return Number(el.dataset.turn); });
      assert.deepEqual(turns, turns.map(function (t, i) { return i + 1; }), "turns run 1..n in DOM order");
    },
  },
  {
    name: "data-turn: remote cursor and selection anchored to an evicted turn",
    run: function () {
      assert.equal(messagesEl.querySelector('[data-turn="1"]'), null, "turn 1 was evicted");
      assert.doesNotThrow(function () {
        mods.cursors.handleRemoteCursorMove({ userId: "u9", displayName: "U", turn: 1, rx: 0.5, ry: 0.5 });
        mods.cursors.handleRemoteSelection({ userId: "u9", ranges: [{ startTurn: 1, endTurn: 1, startCh: 0, endCh: 1 }] });
      });
      mods.cursors.clearRemoteCursors();
    },
  },
  {
    name: "navigation target: a tool or message uuid that was evicted",
    run: function () {
      var realRaf = global.requestAnimationFrame;
      global.requestAnimationFrame = function (fn) { fn(); return 1; };
      try {
        mods.nav.setPendingNavigate({ toolId: "the-tool", assistantUuid: "gone-uuid" });
        assert.doesNotThrow(function () { mods.handlers.processMessage({ type: "history_done" }); });
      } finally {
        global.requestAnimationFrame = realRaf;
        mods.nav.clearPendingNavigate();
      }
    },
  },
];

READER_ROWS.forEach(function (row) {
  test("reader after eviction: " + row.name, function () {
    (row.build || paneWithEvictedTools)();
    row.run();
  });
});

// What stands at the end of the pane while a turn runs. `dots` raises the
// working dots as the page does, from `processing`.
function paneNode(cls) {
  var el = global.document.createElement("div");
  el.className = cls;
  return el;
}
function dots() { mods.store.store.set({ processing: true }); }
function said(text) { mods.handlers.processMessage({ type: "user_message", text: text }); }
function paneClasses() { return messagesEl.children.map(function (el) { return el.className.split(" ")[0]; }); }

var PANE_END_ROWS = [
  { name: "a user message goes above dots already there",
    act: function () { dots(); said("a"); },
    pane: ["msg-user", "activity-inline"] },
  { name: "a message that waits stays below the dots",
    act: function () {
      dots();
      var waiting = paneNode("shell-queued");
      mods.rendering.keepAtBottom(waiting);
      mods.rendering.addToMessages(waiting);
      said("a");
    },
    pane: ["msg-user", "activity-inline", "shell-queued"] },
  { name: "a reply leaves the dots where they are",
    act: function () { dots(); mods.rendering.addToMessages(paneNode("msg-assistant")); },
    pane: ["activity-inline", "msg-assistant"] },
  { name: "older history paged in leaves the dots where they are",
    act: function () {
      dots();
      mods.rendering.setPrependAnchor(messagesEl.children[0]);
      said("older");
      mods.rendering.setPrependAnchor(null);
    },
    pane: ["msg-user", "activity-inline"] },
  { name: "dots a replay left above the history go below it when it is done",
    act: function () {
      dots();
      mods.store.store.set({ sessionIsProcessing: true });
      mods.rendering.addToMessages(paneNode("msg-assistant"));
      mods.handlers.processMessage({ type: "history_done" });
    },
    pane: ["msg-assistant", "activity-inline"] },
  { name: "a replayed scheduled_message_sent leaves an idle session idle",
    act: function () {
      mods.store.store.set({ replayingHistory: true });
      mods.handlers.processMessage({ type: "scheduled_message_sent" });
    },
    pane: [] },
];

PANE_END_ROWS.forEach(function (row) {
  test("pane end: " + row.name, function () {
    mods.projects.resetClientState();
    mods.store.store.set({ dmMode: false, replayingHistory: false, processing: false, sessionIsProcessing: false, activeSessionId: null });
    try {
      row.act();
      assert.deepEqual(paneClasses(), row.pane);
      assert.equal(mods.store.store.get("processing"), row.pane.indexOf("activity-inline") !== -1);
    } finally {
      mods.store.store.set({ replayingHistory: false, processing: false, sessionIsProcessing: false });
      mods.projects.resetClientState();
    }
  });
});
