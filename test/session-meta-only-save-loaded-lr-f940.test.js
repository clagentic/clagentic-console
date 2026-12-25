"use strict";
// Regression test for lr-f940 (N1, top-3): saveSessionFile() re-serialized
// the ENTIRE in-memory history on every metadata-only mutation (title,
// bookmark, favorite reorder, owner, visibility, agent, vendor bind)
// whenever the session's history happened to be loaded (_historyLoaded) —
// which is the case for the active/processing session, since
// _lruEvictIfNeeded (lib/sessions.js) never evicts the active session or one
// currently processing. That made every metadata edit on a long-running
// active session an O(n) full-file rewrite.
//
// Fix: saveSessionFile() now also takes the existing meta-line-only rewrite
// path (previously reserved for !_historyLoaded sessions, lr-79c6) whenever
// the session is loaded AND its in-memory history still matches what was
// last durably written (historyMatchesDisk(), tracked via
// session._historyPersistedLength). Any direct mutation of session.history
// (push/pop/slice/splice/reassignment outside the normal doSendAndRecord +
// appendToSessionFile buffered path) changes session.history.length, which
// is detected automatically — no caller needs to opt in — so a full rewrite
// still runs whenever history actually changed. This preserves the
// pre-existing lr-79c6 regression test's contract ("saveSessionFile on a
// loaded session still does a full rewrite") without requiring that test (or
// any other existing caller) to change.
//
// Drives real production code from lib/sessions.js — no reimplementation.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-lrf940-"));
}

function makeSessionManager(tmpHome) {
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
    send: function () {},
    sendTo: function () {},
    sendEach: function () {},
  });
}

function findSessionFile(sessionsBase, cliSessionId) {
  var found = null;
  if (!fs.existsSync(sessionsBase)) return null;
  fs.readdirSync(sessionsBase).forEach(function (dir) {
    var candidate = path.join(sessionsBase, dir, cliSessionId + ".jsonl");
    if (fs.existsSync(candidate)) found = candidate;
  });
  return found;
}

test("lr-f940: a metadata-only save on a LOADED session takes the meta-only fast path (no full rewrite needed)", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    sess.cliSessionId = "sess-f940-loaded-meta";

    sm.sendAndRecord(sess, { type: "user_message", text: "hello" });
    sm.sendAndRecord(sess, { type: "delta", text: "world" });
    sm.saveSessionFile(sess);

    var sessionsBase = path.join(tmpHome, "console", "sessions");
    var sessionFile = findSessionFile(sessionsBase, "sess-f940-loaded-meta");
    assert.ok(sessionFile, "session file should exist");
    var beforeLines = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(beforeLines.length, 3, "meta + 2 history lines before rename");

    // Session remains LOADED (the common active-session case) — NOT evicted,
    // NOT restarted. Only a metadata field changes; history is untouched.
    assert.equal(sess._historyLoaded, true, "session must still be loaded in memory");
    sess.title = "Renamed While Loaded";
    sm.saveSessionFile(sess);

    var afterLines = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(afterLines.length, 3, "history lines must survive a metadata-only save on a LOADED session");
    var meta = JSON.parse(afterLines[0]);
    assert.equal(meta.type, "meta");
    assert.equal(meta.title, "Renamed While Loaded");
    var line2 = JSON.parse(afterLines[1]);
    var line3 = JSON.parse(afterLines[2]);
    assert.equal(line2.text, "hello");
    assert.equal(line3.text, "world");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("lr-f940: a direct session.history.push (outside appendToSessionFile) is detected automatically and forces a full rewrite", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    sess.cliSessionId = "sess-f940-direct-push";

    sm.sendAndRecord(sess, { type: "user_message", text: "first" });
    sm.saveSessionFile(sess);

    // Directly mutate history WITHOUT going through sendAndRecord/appendToSessionFile
    // (mirrors e.g. project-user-message.js's context_preview push, or a
    // fork's forked.history = forkHistory reassignment). No caller
    // cooperation (no dirty flag / opt-in call) should be required for this
    // to persist correctly.
    sess.history.push({ type: "delta", text: "directly pushed, not appended" });
    sm.saveSessionFile(sess);

    var sessionsBase = path.join(tmpHome, "console", "sessions");
    var sessionFile = findSessionFile(sessionsBase, "sess-f940-direct-push");
    var lines = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 3, "the length mismatch must be detected and force a full rewrite that persists the direct push");
    var line3 = JSON.parse(lines[2]);
    assert.equal(line3.text, "directly pushed, not appended");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("lr-f940: a direct history truncation (rewind-style slice) is detected automatically and forces a full rewrite", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    sess.cliSessionId = "sess-f940-truncate";

    sm.sendAndRecord(sess, { type: "user_message", text: "first" });
    sm.sendAndRecord(sess, { type: "delta", text: "second" });
    sm.sendAndRecord(sess, { type: "user_message", text: "third" });
    sm.saveSessionFile(sess);

    var sessionsBase = path.join(tmpHome, "console", "sessions");
    var sessionFile = findSessionFile(sessionsBase, "sess-f940-truncate");
    var beforeLines = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(beforeLines.length, 4, "meta + 3 history lines before truncation");

    // Simulate a rewind: truncate history directly (project-sessions.js's
    // rewind handler does session.history = session.history.slice(0, trimTo)).
    sess.history = sess.history.slice(0, 1);
    sm.saveSessionFile(sess);

    var afterLines = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(afterLines.length, 2, "the truncation must be persisted — stale lines must not survive a meta-only fast path");
    var line2 = JSON.parse(afterLines[1]);
    assert.equal(line2.text, "first");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("lr-f940: after a full rewrite forced by a length mismatch, the NEXT metadata-only save takes the fast path again", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    sess.cliSessionId = "sess-f940-clear-mismatch";

    sm.sendAndRecord(sess, { type: "user_message", text: "first" });
    sess.history.push({ type: "delta", text: "second" }); // direct push, mismatch
    sm.saveSessionFile(sess); // full rewrite; _historyPersistedLength now matches

    // A subsequent metadata-only change must not need any special handling,
    // and must still preserve both history lines from the prior full rewrite.
    sess.bookmarked = true;
    sm.saveSessionFile(sess);

    var sessionsBase = path.join(tmpHome, "console", "sessions");
    var sessionFile = findSessionFile(sessionsBase, "sess-f940-clear-mismatch");
    var lines = fs.readFileSync(sessionFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 3, "meta + 2 history lines must survive the follow-up metadata-only save");
    var meta = JSON.parse(lines[0]);
    assert.equal(meta.bookmarked, true);
    var line2 = JSON.parse(lines[1]);
    var line3 = JSON.parse(lines[2]);
    assert.equal(line2.text, "first");
    assert.equal(line3.text, "second");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// A save never replaces an existing file from a memory that holds only the end
// of the conversation: only the first line is written.

function failOnce(method, sessionId) {
  var real = fs[method];
  fs[method] = function (first, second) {
    var target = String(method === "renameSync" ? second : first);
    if (target.indexOf(sessionId) === -1) return real.apply(fs, arguments);
    fs[method] = real;
    throw Object.assign(new Error("injected " + method + " failure"), { code: "EACCES" });
  };
  return function () { fs[method] = real; };
}

function unload(sm, sess) {
  sm.loadSessionHistory(sess);
  sm.forceEvictToLimit(0);
  assert.equal(sess._historyLoaded, false);
}

// savedFirst: whether the file starts with a meta line. keeps: what the save
// must leave of the old file ("tail": all but its first line; "all": every byte
// with a meta line before it; "same": untouched).
var PARTIAL_MEMORY = [
  { name: "the counts differ", savedFirst: true, keeps: "tail", logs: /differ by 1 /,
    arrange: function (sm, sess) { sess.history.push({ type: "delta", text: "never appended" }); } },
  { name: "the file holds bytes that are no text", savedFirst: true, keeps: "tail",
    arrange: function (sm, sess, file) {
      fs.appendFileSync(file, Buffer.from([0xff, 0xfe, 0x0a]));
      sess.history.push({ type: "delta", text: "never appended" });
    } },
  { name: "the counts say the file holds more than memory", savedFirst: true, keeps: "tail", logs: /differ by -1 /,
    arrange: function (sm, sess) { sess.history.pop(); } },
  { name: "the first line is not a meta line", savedFirst: false, keeps: "all", arrange: function () {} },
  { name: "the first line is not a meta line and the history is not loaded", savedFirst: false, keeps: "all",
    arrange: function (sm, sess) { unload(sm, sess); } },
  { name: "the file cannot be read", savedFirst: true, keeps: "same", logs: /injected readFileSync/,
    arrange: function (sm, sess) { return failOnce("readFileSync", sess.cliSessionId); } },
  { name: "the write in place fails", savedFirst: true, keeps: "same", logs: /injected renameSync/,
    arrange: function (sm, sess) { return failOnce("renameSync", sess.cliSessionId); } },
];

function longSession(sm, id, savedFirst) {
  var sess = sm.createSessionRaw({});
  sess.cliSessionId = id;
  if (savedFirst) sm.saveSessionFile(sess);
  for (var i = 0; i < 1100; i++) sm.sendAndRecord(sess, { type: "delta", text: "entry-" + i });
  assert.ok(sess._historyBaseIndex > 0, "the head must be left out of memory");
  return sess;
}

PARTIAL_MEMORY.forEach(function (row, index) {
  test("saving with only the end in memory keeps the file: " + row.name, async function () {
    var tmpHome = makeTempHome();
    var realError = console.error;
    var logged = [];
    var restore;
    console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    try {
      var sm = makeSessionManager(tmpHome);
      var sess = longSession(sm, "sess-partial-" + index, row.savedFirst);
      await new Promise(function (resolve) { setTimeout(resolve, 150); });
      var file = findSessionFile(path.join(tmpHome, "console", "sessions"), sess.cliSessionId);
      var original = fs.readFileSync(file);
      restore = row.arrange(sm, sess, file);
      var before = restore ? null : fs.readFileSync(file);
      sess.title = "renamed";
      sm.saveSessionFile(sess);
      if (restore) restore();
      await new Promise(function (resolve) { setTimeout(resolve, 150); });

      var after = fs.readFileSync(file);
      var rest = after.subarray(after.indexOf(10) + 1);
      if (row.keeps === "same") {
        assert.ok(after.equals(original), "the file changed");
      } else {
        assert.equal(JSON.parse(after.subarray(0, after.indexOf(10)).toString("utf8")).title, "renamed");
        var kept = row.keeps === "all" ? before : before.subarray(before.indexOf(10) + 1);
        assert.ok(rest.equals(kept), "the entries in the file changed");
      }
      if (row.logs) {
        var line = logged.find(function (l) { return row.logs.test(l); });
        assert.ok(line && line.indexOf(sess.cliSessionId) !== -1, "logged with the session and the reason: " + logged.join("\n"));
      }
    } finally {
      console.error = realError;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("a session with no file yet and its head left out is written once, then only its first line", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    for (var i = 0; i < 1100; i++) sm.sendAndRecord(sess, { type: "delta", text: "entry-" + i });
    var held = sess.history.length;
    sess.cliSessionId = "sess-first-save";
    sm.saveSessionFile(sess);
    var file = findSessionFile(path.join(tmpHome, "console", "sessions"), sess.cliSessionId);
    assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, held + 1);
    for (var j = 0; j < 400; j++) sm.sendAndRecord(sess, { type: "delta", text: "more-" + j });
    sess.title = "renamed";
    sm.saveSessionFile(sess);
    var lines = fs.readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, held + 401);
    assert.equal(JSON.parse(lines[0]).title, "renamed");
    assert.equal(new Set(lines).size, lines.length, "nothing is written twice");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

function textsIn(file) {
  return fs.readFileSync(file, "utf8").trim().split("\n").slice(1).map(function (l) { return JSON.parse(l).text; });
}

function deltas(prefix, count) {
  return Array.from({ length: count }, function (_, i) { return { type: "delta", text: prefix + i }; });
}

test("a whole write that fails keeps the whole history in memory until a save writes it", function () {
  var tmpHome = makeTempHome();
  var realError = console.error;
  console.error = function () {};
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    sess.cliSessionId = "sess-failed-whole";
    sess.history = deltas("copied-", 1200);
    var restore = failOnce("renameSync", sess.cliSessionId);
    sm.saveSessionFile(sess);
    restore();
    sm.retrimHistory(sess);
    deltas("more-", 5).forEach(function (entry) { sm.sendAndRecord(sess, entry); });
    sm.saveSessionFile(sess);
    var file = findSessionFile(path.join(tmpHome, "console", "sessions"), sess.cliSessionId);
    var expected = deltas("copied-", 1200).concat(deltas("more-", 5)).map(function (e) { return e.text; });
    assert.deepEqual(textsIn(file), expected);
    sm.sendAndRecord(sess, { type: "delta", text: "after" });
    assert.ok(sess.history.length <= sm.HISTORY_INMEM_MAX, "memory is within the window again, was " + sess.history.length);
  } finally {
    console.error = realError;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("a changed conversation id leaves the buffered entry in the old file and writes memory's end to the new one", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var processor = require("../lib/sdk-message-processor").attachMessageProcessor({
      sm: sm, send: function () {}, slug: "test-slug", cwd: tmpHome,
      pushModule: null, getNotificationsModule: function () { return null; },
      adapter: { vendor: "claude" }, onProcessingChanged: function () {}, opts: {},
    });
    var sess = longSession(sm, "sess-old-id", true);
    sm.sendAndRecord(sess, { type: "delta", text: "just-recorded" });
    var held = sess.history.map(function (e) { return e.text; });
    processor.processSDKMessage(sess, { sessionId: "sess-new-id" });
    var base = path.join(tmpHome, "console", "sessions");
    assert.deepEqual(textsIn(findSessionFile(base, "sess-new-id")), held);
    var old = textsIn(findSessionFile(base, "sess-old-id"));
    assert.equal(old.length, 1101);
    assert.equal(old[1100], "just-recorded");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// The reply "Not logged in" takes the conversation id away; a later frame
// brings an id back. What was recorded in between reaches the file.

function wait() { return new Promise(function (resolve) { setTimeout(resolve, 150); }); }

function labelsOf(entries) { return entries.map(function (e) { return e.type === "auth_required" ? e.type : e.text || e.type; }); }

function labelsInFile(base, id) {
  var lines = fs.readFileSync(findSessionFile(base, id), "utf8").trim().split("\n").slice(1);
  return labelsOf(lines.map(function (l) { return JSON.parse(l); }));
}

var LOGIN_REPLY = "Not logged in \u00b7 Please run /login";

[
  { name: "a short session, the same id", entries: 3, nextId: "sess-login" },
  { name: "a long session, the same id", entries: 1100, nextId: "sess-login" },
  { name: "a short session, another id", entries: 3, nextId: "sess-after-login" },
  { name: "a long session, another id", entries: 1100, nextId: "sess-after-login" },
].forEach(function (row) {
  test("what is written while the conversation has no id reaches the file: " + row.name, async function () {
    var tmpHome = makeTempHome();
    var realError = console.error;
    var realLog = console.log;
    console.error = function () {};
    console.log = function () {};
    try {
      var sm = makeSessionManager(tmpHome);
      var processor = require("../lib/sdk-message-processor").attachMessageProcessor({
        sm: sm, send: function () {}, slug: "test-slug", cwd: tmpHome,
        pushModule: null, getNotificationsModule: function () { return null; },
        adapter: { vendor: "claude" }, onProcessingChanged: function () {}, opts: {},
      });
      var sess = sm.createSessionRaw({ vendor: "claude" });
      sess.cliSessionId = "sess-login";
      sess.responsePreview = ""; // a started query sets it; no query runs here
      sm.saveSessionFile(sess);
      var earlier = deltas("entry-", row.entries);
      earlier.forEach(function (entry) { sm.sendAndRecord(sess, entry); });
      await wait();

      processor.processSDKMessage(sess, { yokeType: "text_delta", text: LOGIN_REPLY });
      processor.processSDKMessage(sess, { yokeType: "result", cost: 0, sessionId: "sess-login" });
      assert.equal(sess.cliSessionId, null);
      await wait();
      var message = { type: "user_message", text: "the next message" };
      sm.recordHistoryEntry(sess, message);
      sm.appendToSessionFile(sess, message);
      processor.processSDKMessage(sess, { sessionId: row.nextId });
      await wait();

      var base = path.join(tmpHome, "console", "sessions");
      var until = labelsOf(earlier).concat(LOGIN_REPLY, "result", "auth_required", "done");
      if (row.nextId === "sess-login") {
        assert.deepEqual(labelsInFile(base, "sess-login"), until.concat("the next message", "session_id"));
      } else {
        assert.deepEqual(labelsInFile(base, row.nextId), labelsOf(sess.history));
        // "done" is recorded after the id is gone: the old file ends before it.
        assert.deepEqual(labelsInFile(base, "sess-login"), until.slice(0, -1));
      }
    } finally {
      console.error = realError;
      console.log = realLog;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("a session that never gets an id is trimmed as ever", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = sm.createSessionRaw({});
    deltas("entry-", 1100).forEach(function (entry) { sm.sendAndRecord(sess, entry); });
    assert.ok(sess.history.length <= sm.HISTORY_INMEM_MAX, "was " + sess.history.length);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// Opening a session that has no id marks its empty memory as loaded. When the
// id comes back, the file it names still holds everything it held.

function processorFor(sm, cwd) {
  return require("../lib/sdk-message-processor").attachMessageProcessor({
    sm: sm, send: function () {}, slug: "test-slug", cwd: cwd,
    pushModule: null, getNotificationsModule: function () { return null; },
    adapter: { vendor: "claude" }, onProcessingChanged: function () {}, opts: {},
  });
}

function signInFails(processor, sess) {
  sess.responsePreview = ""; // a started query sets it; no query runs here
  processor.processSDKMessage(sess, { yokeType: "text_delta", text: LOGIN_REPLY });
  processor.processSDKMessage(sess, { yokeType: "result", cost: 0, sessionId: sess.cliSessionId });
  assert.equal(sess.cliSessionId, null);
}

function say(sm, sess, text) {
  var message = { type: "user_message", text: text };
  sm.recordHistoryEntry(sess, message);
  sm.appendToSessionFile(sess, message);
}

[
  { name: "after a restart, with a message", restart: true, message: "the next message" },
  { name: "after a restart, without a message", restart: true },
  { name: "taken out of memory while the id is missing", message: "the next message" },
].forEach(function (row) {
  test("a stored conversation opened while it has no id keeps its file: " + row.name, async function () {
    var tmpHome = makeTempHome();
    var realLog = console.log;
    console.log = function () {};
    try {
      var sm = makeSessionManager(tmpHome);
      var sess = sm.createSessionRaw({ vendor: "claude" });
      sess.cliSessionId = "sess-reopened";
      sm.saveSessionFile(sess);
      var earlier = deltas("entry-", 50);
      earlier.forEach(function (entry) { sm.sendAndRecord(sess, entry); });
      await wait();
      if (row.restart) {
        sm = makeSessionManager(tmpHome);
        sess = Array.from(sm.sessions.values()).find(function (x) { return x.cliSessionId === "sess-reopened"; });
      } else {
        sm.loadSessionHistory(sess);
      }
      var processor = processorFor(sm, tmpHome);
      signInFails(processor, sess);
      await wait();
      if (!row.restart) {
        sm.forceEvictToLimit(0);
        assert.equal(sess._historyLoaded, false);
      }
      var base = path.join(tmpHome, "console", "sessions");
      var before = labelsInFile(base, "sess-reopened");
      assert.deepEqual(before.slice(0, 50), labelsOf(earlier));

      sm.loadSessionHistory(sess);
      if (row.message) say(sm, sess, row.message);
      processor.processSDKMessage(sess, { sessionId: "sess-reopened" });
      await wait();
      assert.deepEqual(labelsInFile(base, "sess-reopened"), before.concat(row.message ? [row.message] : [], "session_id"));
    } finally {
      console.log = realLog;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

[{ name: "a short session", entries: 3 }, { name: "a long session", entries: 1100 }].forEach(function (row) {
  test("a new id whose write fails once leaves nothing twice: " + row.name, async function () {
    var tmpHome = makeTempHome();
    var realError = console.error;
    var realLog = console.log;
    console.error = function () {};
    console.log = function () {};
    try {
      var sm = makeSessionManager(tmpHome);
      var sess = longSessionOf(sm, "sess-login", row.entries);
      await wait();
      var processor = processorFor(sm, tmpHome);
      signInFails(processor, sess);
      say(sm, sess, "the next message");
      var restore = failOnce("renameSync", "sess-after-login");
      processor.processSDKMessage(sess, { sessionId: "sess-after-login" });
      restore();
      sm.sendAndRecord(sess, { type: "delta", text: "one more" });
      sm.saveSessionFile(sess);
      await wait();
      var file = findSessionFile(path.join(tmpHome, "console", "sessions"), "sess-after-login");
      var texts = textsIn(file);
      assert.deepEqual(texts, sess.history.map(function (e) { return e.text; }), "the new file holds what memory holds");
      assert.equal(texts.filter(function (t) { return t === "the next message"; }).length, 1);
    } finally {
      console.error = realError;
      console.log = realLog;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("a resume with an empty history over an existing file keeps its entries", function () {
  var tmpHome = makeTempHome();
  try {
    var sm = makeSessionManager(tmpHome);
    var sess = longSessionOf(sm, "sess-resumed-empty", 3);
    sm.saveSessionFile(sess);
    var base = path.join(tmpHome, "console", "sessions");
    // A file no listed session names, so the resume makes the session anew.
    var stored = findSessionFile(base, "sess-resumed-empty");
    fs.copyFileSync(stored, path.join(path.dirname(stored), "sess-unlisted.jsonl"));
    sm.resumeSession("sess-unlisted", { history: [], activate: false });
    assert.deepEqual(labelsInFile(base, "sess-unlisted"), labelsOf(deltas("entry-", 3)));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

function longSessionOf(sm, id, count) {
  var sess = sm.createSessionRaw({ vendor: "claude" });
  sess.cliSessionId = id;
  sm.saveSessionFile(sess);
  deltas("entry-", count).forEach(function (entry) { sm.sendAndRecord(sess, entry); });
  return sess;
}

// A file whose first line is history, holding fewer entries than the window: it
// is kept when memory holds fewer entries than it does, or it cannot be read.

[
  { name: "the session is not loaded", keeps: [],
    arrange: function (sm, sess) { unload(sm, sess); } },
  { name: "the session was opened while it had no id", keeps: ["written without an id"],
    arrange: function (sm, sess) {
      var id = sess.cliSessionId;
      sess.cliSessionId = null;
      unload(sm, sess);
      sm.loadSessionHistory(sess);
      say(sm, sess, "written without an id");
      sess.cliSessionId = id;
    } },
  { name: "the file cannot be read", keeps: [],
    arrange: function (sm, sess) { return failOnce("readFileSync", sess.cliSessionId); } },
].forEach(function (row) {
  test("a short file without a meta line is kept: " + row.name, async function () {
    var tmpHome = makeTempHome();
    var realError = console.error;
    console.error = function () {};
    try {
      var sm = makeSessionManager(tmpHome);
      var sess = sm.createSessionRaw({});
      sess.cliSessionId = "sess-headless";
      deltas("entry-", 3).forEach(function (entry) { sm.sendAndRecord(sess, entry); });
      await wait();
      var file = findSessionFile(path.join(tmpHome, "console", "sessions"), "sess-headless");
      var original = fs.readFileSync(file);
      var restore = row.arrange(sm, sess);
      sess.title = "renamed";
      sm.saveSessionFile(sess);
      if (restore) restore();
      await wait();

      var after = fs.readFileSync(file);
      var kept = restore ? after : after.subarray(after.indexOf(10) + 1);
      assert.ok(kept.subarray(0, original.length).equals(original), "the entries in the file changed");
      assert.deepEqual(labelsOf(kept.subarray(original.length).toString("utf8").split("\n").filter(Boolean).map(function (l) { return JSON.parse(l); })), row.keeps);
      if (!restore) assert.equal(JSON.parse(after.toString("utf8").split("\n")[0]).title, "renamed");
    } finally {
      console.error = realError;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
