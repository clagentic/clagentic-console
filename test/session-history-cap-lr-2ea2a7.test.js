"use strict";
/**
 * Grep-guard for lr-2ea2a7: exactly one call site in the entire lib/ tree may
 * call `session.history.push(` directly — the canonical implementation
 * inside recordHistoryEntry() in lib/sessions.js. Every other consumer
 * (project-user-message.js, project-loop.js, project-sessions.js,
 * project-external-trigger.js, project-user-mention.js, project.js, ...)
 * must route through sm.recordHistoryEntry() so the bounded in-heap tail cap
 * (HISTORY_INMEM_MAX / HISTORY_INMEM_TRIM_TO) applies uniformly, including to
 * long-running isProcessing sessions that are exempt from LRU eviction.
 *
 * This is a structural guard, not a behavioral one — it exists so a future
 * PR that adds a new "push a synthetic user_message into history" call site
 * (a common pattern in this codebase, see the ~9 sites this fix touched)
 * cannot silently reintroduce the unbounded-growth defect by bypassing the
 * cap helper.
 */

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var LIB_DIR = path.join(__dirname, "..", "lib");
var PUSH_PATTERN = /\.history\.push\(/g;

function walkJsFiles(dir) {
  var out = [];
  var entries = fs.readdirSync(dir, { withFileTypes: true });
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    var full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out = out.concat(walkJsFiles(full));
    } else if (e.isFile() && e.name.endsWith(".js")) {
      out.push(full);
    }
  }
  return out;
}

test("lr-2ea2a7: no .history.push( call sites outside lib/sessions.js's recordHistoryEntry()", function () {
  var files = walkJsFiles(LIB_DIR);
  var offenders = [];

  for (var i = 0; i < files.length; i++) {
    var file = files[i];
    var isSessionsJs = path.resolve(file) === path.resolve(LIB_DIR, "sessions.js");
    var content = fs.readFileSync(file, "utf8");
    var lines = content.split("\n");
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li];
      // Skip comment lines referencing the pattern in prose (e.g. this file's
      // own docstring, or explanatory comments in the fixed call sites) --
      // only flag lines where the match is not inside a // comment.
      var codePart = line.split("//")[0];
      if (PUSH_PATTERN.test(codePart)) {
        if (!isSessionsJs) {
          offenders.push(file.replace(LIB_DIR, "lib") + ":" + (li + 1) + ": " + line.trim());
        }
      }
      PUSH_PATTERN.lastIndex = 0;
    }
  }

  assert.deepEqual(offenders, [],
    "found .history.push( outside lib/sessions.js -- route through sm.recordHistoryEntry() instead:\n" + offenders.join("\n"));
});

test("lr-2ea2a7: lib/sessions.js itself contains exactly one real (non-comment) .history.push( call", function () {
  var content = fs.readFileSync(path.join(LIB_DIR, "sessions.js"), "utf8");
  var lines = content.split("\n");
  var realCallCount = 0;
  for (var li = 0; li < lines.length; li++) {
    var codePart = lines[li].split("//")[0];
    if (PUSH_PATTERN.test(codePart)) realCallCount++;
    PUSH_PATTERN.lastIndex = 0;
  }
  assert.equal(realCallCount, 1,
    "expected exactly one real session.history.push( call site inside lib/sessions.js (recordHistoryEntry), found " + realCallCount);
});

// The bounded window drops entries from memory only. A message with a browser
// tab attached, in a session longer than the window, leaves the file whole: a
// real server, a real socket and a stand-in for the extension.

var harness = require("./access-harness");
var { standIns, claudeQueries, contextOf, openSession, until } = require("./helpers/session-browser");

var PICTURE = Buffer.from("picture of a tab").toString("base64");
var TAB_PICTURES = [
  { name: "one picture", tabs: [7] },
  { name: "two pictures in one message", tabs: [7, 8] },
];
var H = null;
var realLog = console.log;

test.before(async function () {
  console.log = function () {};
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }],
    projects: [{ slug: "pub", visibility: "public", ownerKey: "alice" }],
    beforeServer: standIns,
  });
});

test.after(async function () {
  console.log = realLog;
  if (H) await H.stop();
});

function record(sm, session, prefix, count) {
  for (var i = 0; i < count; i++) sm.sendAndRecord(session, { type: "delta", text: prefix + i });
}

function numbered(prefix, count) {
  return Array.from({ length: count }, function (_, i) { return prefix + i; });
}

function labelOf(entry) {
  return entry.type === "delta" || entry.type === "user_message" ? entry.text : entry.type;
}

function labelsIn(file) {
  return fs.readFileSync(file, "utf8").trim().split("\n").slice(1).map(function (l) { return labelOf(JSON.parse(l)); });
}

function afterFirstLine(file) {
  var bytes = fs.readFileSync(file);
  return bytes.subarray(bytes.indexOf(10) + 1);
}

TAB_PICTURES.forEach(function (row) {
  test("a long session keeps its older part: " + row.name, async function (t) {
    var ctx = contextOf(H, "pub");
    var sm = ctx.sm;
    var page = await H.connect("pub", "alice");
    page.ws.on("message", function (raw) {
      var msg = JSON.parse(raw.toString());
      if (msg.type !== "extension_command") return;
      page.send({ type: "extension_result", requestId: msg.requestId, result: msg.command === "tab_screenshot" ? { image: PICTURE } : {} });
    });
    page.send({ type: "browser_tab_list", tabs: row.tabs.map(function (id) { return { id: id, url: "https://tab.example.test/" + id, title: "tab " + id }; }) });

    var session = openSession(H, "pub", "alice", "claude");
    session.cliSessionId = "long-with-" + row.tabs.length;
    session.title = "long";
    sm.saveSessionFile(session);
    record(sm, session, "old-", 1100);
    var file = path.join(sm.sessionsDir, session.cliSessionId + ".jsonl");
    page.send({ type: "switch_session", id: session.localId });
    page.send({ type: "context_sources_save", active: row.tabs.map(function (id) { return "tab:" + id; }) });
    var queries = claudeQueries.length;
    page.send({ type: "message", text: "look at this" });
    var query = await until(function () { return claudeQueries.length > queries && claudeQueries[queries].pushed.length && claudeQueries[queries]; });

    var cards = row.tabs.map(function () { return "context_preview"; });
    var recorded = numbered("old-", 1100).concat("look at this", cards);

    await t.test("the page is sent the card and the agent the message with its picture", async function () {
      await until(function () { return page.inbox.filter(function (m) { return m.type === "context_preview"; }).length >= row.tabs.length; });
      assert.equal(page.inbox.filter(function (m) { return m.type === "context_preview"; }).length, row.tabs.length);
      assert.match(query.pushed[0], /look at this$/);
      assert.equal(query.pictures.length, row.tabs.length);
    });

    await t.test("saving after the card leaves every entry in the file once, in order", function () {
      sm.saveSessionFile(session);
      assert.deepEqual(labelsIn(file), recorded);
    });

    record(sm, session, "new-", 400);
    await harness.settle(150);
    var before = afterFirstLine(file);
    session.title = "renamed";
    sm.saveSessionFile(session);
    recorded = recorded.concat(numbered("new-", 400));

    await t.test("saving a new title changes only the first line", function () {
      assert.ok(afterFirstLine(file).equals(before), "bytes after the first line changed");
    });

    await t.test("the file still holds every entry after 400 more", function () {
      assert.deepEqual(labelsIn(file), recorded);
    });

    await t.test("loaded anew, the cards stand where they were recorded and paging back reaches the first entry", async function () {
      var again = require("../lib/sessions").createSessionManager({ cwd: H.dirs.pub, send: function () {}, sendTo: function () {}, sendEach: function () {} });
      var loaded = Array.from(again.sessions.values()).find(function (s) { return s.cliSessionId === session.cliSessionId; });
      again.loadSessionHistory(loaded);
      var card = 1101 - loaded._historyBaseIndex;
      assert.deepEqual(loaded.history.slice(card, card + cards.length).map(labelOf), cards);
      page.send({ type: "load_more_history", before: session._historyBaseIndex, target: 0 });
      var older = await page.waitFor(function (m) { return m.type === "history_prepend"; });
      assert.equal(older.meta.from, 0);
      assert.equal(older.items[0].text, "old-0");
    });
  });
});
