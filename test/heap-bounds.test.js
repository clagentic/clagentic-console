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

// The banner store persists under the console config directory: keep it off
// the host's own.
var HOME = fs.mkdtempSync(path.join(os.tmpdir(), "heap-bounds-"));
process.env.CLAGENTIC_CONSOLE_HOME = HOME;

var notifications = require("../lib/project-notifications");
var skills = require("../lib/server-skills");
var { createMessageQueue } = require("../lib/sdk-message-queue");
var { logSwallowed } = require("../lib/log-swallowed");

var ROOT = path.join(__dirname, "..");

function store() {
  var sent = [];
  var api = notifications.attachNotifications({
    broadcastAll: function (m) { sent.push(m); },
  });
  api.stateOf = function () {
    var out = null;
    api.sendConnectionState({}, function (ws, m) { out = m; }, null);
    return out.notifications;
  };
  return api;
}

test("notifications: the list stops at the cap and drops the oldest (AC1)", function () {
  var api = store();
  var over = notifications.MAX_NOTIFICATIONS + 25;
  for (var i = 0; i < over; i++) api.notify("update_available", { version: "v" + i });
  var list = api.stateOf();
  assert.equal(list.length, notifications.MAX_NOTIFICATIONS);
  assert.equal(list[0].meta.version, "v" + (over - 1), "newest first");
  assert.equal(list[list.length - 1].meta.version, "v" + (over - notifications.MAX_NOTIFICATIONS), "oldest dropped");
  var onDisk = JSON.parse(fs.readFileSync(notifications.NOTIF_FILE, "utf8"));
  assert.equal(onDisk.length, notifications.MAX_NOTIFICATIONS);
});

test("notifications: a large toolInput is stored truncated and keeps its fields (AC1)", function () {
  var api = store();
  var n = api.notify("permission_request", {
    requestId: "r1",
    toolName: "Write",
    toolInput: { file_path: "/a/b", content: "x".repeat(200000), nested: { big: "y".repeat(50000) } },
  });
  assert.equal(n.meta.toolInput.file_path, "/a/b");
  assert.ok(n.meta.toolInput.content.length < 1000);
  assert.ok(JSON.stringify(n.meta.toolInput).length < 4000);
  var small = api.notify("permission_request", { requestId: "r2", toolName: "Bash", toolInput: { command: "ls" } });
  assert.deepEqual(small.meta.toolInput, { command: "ls" }, "an input within budget is untouched");
});

test("notifications: a reload caps the list and drops what is past the age limit (AC1)", function () {
  var now = Date.now();
  var rows = [];
  for (var i = 0; i < notifications.MAX_NOTIFICATIONS + 30; i++) {
    rows.push({ id: "n" + i, type: "response_done", createdAt: now - i, meta: {} });
  }
  rows.push({ id: "old", type: "response_done",createdAt: now - 40 * 24 * 60 * 60 * 1000, meta: {} });
  fs.writeFileSync(notifications.NOTIF_FILE, JSON.stringify(rows));
  var list = store().stateOf();
  assert.equal(list.length, notifications.MAX_NOTIFICATIONS);
  assert.ok(!list.some(function (n) { return n.id === "old"; }));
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

test("claude-worker: every abort listener is once-only and removable (AC5)", function () {
  var worker = fs.readFileSync(path.join(ROOT, "lib/yoke/adapters/claude-worker.js"), "utf8");
  var raw = worker.match(/\.addEventListener\("abort"/g) || [];
  assert.equal(raw.length, 1, "the one raw registration is inside onAbortOnce");
  assert.match(worker, /addEventListener\("abort", handler, \{ once: true \}\)/);
  var uses = worker.match(/= onAbortOnce\(/g) || [];
  assert.equal(uses.length, 3, "permission, elicitation and ask-user each register through it");
  var removals = worker.match(/if \(removeAbort\) removeAbort\(\);/g) || [];
  assert.equal(removals.length, 3, "each resolves by removing its listener");
});

test("catch sites: none of the named files keeps an empty catch body (AC6)", function () {
  var files = [
    "lib/sessions.js", "lib/project.js", "lib/project-loop.js", "lib/project-sessions.js",
    "lib/project-sessions-agents.js",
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

test("logSwallowed: records a failure with its scope, skips a missing file (AC6)", function () {
  var lines = [];
  var orig = console.error;
  console.error = function () { lines.push(Array.prototype.join.call(arguments, " ")); };
  try {
    logSwallowed("scope", "step", new Error("boom"));
    logSwallowed("scope", "probe", Object.assign(new Error("gone"), { code: "ENOENT" }));
  } finally {
    console.error = orig;
  }
  assert.deepEqual(lines, ["[scope] step failed: boom"]);
});
