var test = require("node:test");
var assert = require("node:assert");
var fs = require("fs");
var path = require("path");
var os = require("os");

var { attachExternalTrigger } = require("../lib/project-external-trigger");

// ============================================================
// Helpers
// ============================================================

function makeTrigger(overrides) {
  return Object.assign({
    version: 1,
    id: "trigger-test-" + Date.now(),
    projectSlug: "test-project",
    initialPrompt: "Hello from external trigger",
    contextNote: "Test",
    createdAt: new Date().toISOString(),
  }, overrides || {});
}

function makeFakeProject(spawnLog) {
  var history = [];
  var files = [];
  var sm = {
    sessions: new Map(),
    createSession: function () {
      return {
        localId: "sess-" + Date.now(),
        history: history,
        title: null,
        cwd: null,
        isProcessing: false,
        sentToolResults: {},
        acceptEditsAfterStart: false,
      };
    },
    saveSessionFile: function () {},
    broadcastSessionList: function () {},
    appendToSessionFile: function (sess, msg) { files.push(msg); },
    // lr-2ea2a7: spawnSession() routes its history.push through
    // sm.recordHistoryEntry() (single choke point for the bounded in-heap
    // history cap) instead of calling sess.history.push() directly -- mirror
    // just enough of the real behavior (push onto the session's history
    // array) for this fake session manager to stay a drop-in stand-in.
    recordHistoryEntry: function (sess, obj) { sess.history.push(obj); },
  };
  var sdk = {
    startQuery: function (sess, text, images, linuxUser) {
      spawnLog.push({ sessionId: sess.localId, text: text });
    },
    pushMessage: function (sess, text, images) {
      spawnLog.push({ sessionId: sess.localId, text: text, pushed: true });
    },
  };
  return {
    sm: sm,
    sdk: sdk,
    send: function () {},
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return null; },
  };
}

// Makes a fake project that already has a live session with the given cliSessionId.
function makeFakeProjectWithSession(spawnLog, cliSessionId) {
  var project = makeFakeProject(spawnLog);
  var liveSession = {
    localId: "live-sess-001",
    cliSessionId: cliSessionId,
    history: [],
    title: "live session",
    cwd: null,
    isProcessing: false,
    // A live session holds a running query; without one input starts a turn
    // instead of joining it (see test/session-input.test.js).
    queryInstance: {},
    sentToolResults: {},
    acceptEditsAfterStart: true,
  };
  project.sm.sessions.set(liveSession.localId, liveSession);
  return project;
}

// ============================================================
// 1. Trigger JSON validation
// ============================================================

test("validateTrigger: valid trigger passes", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  var trigger = makeTrigger();
  var filePath = path.join(tmpDir, trigger.id + ".json");
  fs.writeFileSync(filePath, JSON.stringify(trigger));
  et.startWatcher();

  // Force handleFile by reading and processing synchronously via internal method.
  // Since handleFile is not exported, we drop the file and use the public API
  // but test via side effects (spawnLog).
  // Allow the debounced watcher to fire.
  // We verify via the archive side effect: file should move to processed/.
  var processedDir = path.join(tmpDir, "processed");

  // Give watcher debounce time
  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 1, "Session should have been spawned once");
      assert.strictEqual(spawnLog[0].text, trigger.initialPrompt, "Initial prompt should match");
      // File should be archived
      assert.ok(fs.existsSync(path.join(processedDir, trigger.id + ".json")), "Trigger should be archived");
      assert.ok(!fs.existsSync(filePath), "Original trigger file should be removed");
      // Cleanup
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("validateTrigger: missing version rejects trigger", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  var trigger = makeTrigger({ version: undefined });
  var filePath = path.join(tmpDir, trigger.id + ".json");
  fs.writeFileSync(filePath, JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "No session should spawn for invalid trigger");
      // File should remain (not archived — invalid triggers are dropped silently)
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("validateTrigger: wrong version rejects trigger", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  var trigger = makeTrigger({ version: 99 });
  var filePath = path.join(tmpDir, trigger.id + ".json");
  fs.writeFileSync(filePath, JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "No session should spawn for unsupported version");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("validateTrigger: missing initialPrompt rejects trigger", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  var trigger = makeTrigger({ initialPrompt: undefined });
  var filePath = path.join(tmpDir, trigger.id + ".json");
  fs.writeFileSync(filePath, JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "No session should spawn when initialPrompt is missing");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

// ============================================================
// 2. Project routing
// ============================================================

test("handleFile: routes to registered project", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function (slug) {
      if (slug === "test-project") return makeFakeProject(spawnLog);
      return null;
    },
  });

  var trigger = makeTrigger({ projectSlug: "test-project" });
  fs.writeFileSync(path.join(tmpDir, trigger.id + ".json"), JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 1, "Session should spawn for registered project");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("handleFile: delivers nothing for an unregistered project", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return null; }, // nothing registered
  });

  var trigger = makeTrigger({ projectSlug: "nonexistent-project" });
  fs.writeFileSync(path.join(tmpDir, trigger.id + ".json"), JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "No session should spawn for unregistered project");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

// A project the console does not have yet. Each row drives the 30 s poll by
// hand: `appearsAt` is the scan before which the project is added, and
// `attempts` counts what reached the session.
var LATE_PROJECT_ROWS = [
  { name: "never added: one warning, the file stays", appearsAt: null, pushThrows: false, attempts: 0, fileStays: true },
  { name: "added later: delivered once and archived", appearsAt: 2, pushThrows: false, attempts: 1, fileStays: false },
  { name: "added later, delivery fails: held without a rapid retry", appearsAt: 2, pushThrows: true, attempts: 1, fileStays: true },
];

LATE_PROJECT_ROWS.forEach(function (row) {
  test("trigger for a project that is not there, " + row.name, function (t) {
    var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
    var trigger = makeTrigger({ version: 2, id: "trigger-late-001", projectSlug: "late", sessionId: "cli-late" });
    var filePath = path.join(tmpDir, trigger.id + ".json");
    fs.writeFileSync(filePath, JSON.stringify(trigger));

    var attempts = 0;
    var late = makeFakeProjectWithSession([], "cli-late");
    late.sdk.pushMessage = function () {
      attempts++;
      if (row.pushThrows) throw new Error("push failed");
    };
    var projects = {};

    var warnings = [];
    t.mock.method(console, "warn", function (line) { warnings.push(String(line)); });
    var poll = null;
    var realSetInterval = global.setInterval;
    t.mock.method(global, "setInterval", function (fn, ms) {
      if (ms === 30 * 1000) poll = fn;
      return realSetInterval(fn, ms);
    });

    var et = attachExternalTrigger({
      triggersDir: tmpDir,
      getProject: function (slug) { return projects[slug] || null; },
    });
    et.startWatcher();
    for (var scan = 1; scan <= 4; scan++) {
      if (scan === row.appearsAt) projects.late = late;
      poll();
    }
    et.stopWatcher();

    assert.strictEqual(attempts, row.attempts);
    assert.strictEqual(fs.existsSync(filePath), row.fileStays);
    assert.strictEqual(warnings.filter(function (w) { return w.indexOf("Unknown projectSlug") !== -1; }).length, 1);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

// The id comes from the file: it keys the watcher's bookkeeping and names the
// archived file.
var ID_ROWS = [
  { id: "constructor", accepted: true },
  { id: "__proto__", accepted: true },
  { id: "2026-01-01T00:00:00Z my trigger.v2..final", accepted: true },
  { id: "../escaped", accepted: false },
  { id: "a/b", accepted: false },
  { id: ".", accepted: false },
  { id: "..", accepted: false },
  { id: "nul\u0000byte", accepted: false },
  // The archive name, ".json" included, is limited to 255 bytes.
  { id: "a".repeat(250), label: "of 255 archive-name bytes", accepted: true },
  { id: "\u00e9".repeat(126), label: "of 257 archive-name bytes in 131 characters", accepted: false },
];

ID_ROWS.forEach(function (row) {
  test("trigger id " + (row.label || JSON.stringify(row.id)) + (row.accepted ? " is delivered" : " is refused"), function () {
    var root = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
    var tmpDir = path.join(root, "triggers");
    fs.mkdirSync(tmpDir);
    var filePath = path.join(tmpDir, "t.json");
    fs.writeFileSync(filePath, JSON.stringify(makeTrigger({ id: row.id })));

    var spawnLog = [];
    var et = attachExternalTrigger({
      triggersDir: tmpDir,
      getProject: function () { return makeFakeProject(spawnLog); },
    });
    et.startWatcher();
    et.stopWatcher();

    assert.strictEqual(spawnLog.length, row.accepted ? 1 : 0);
    assert.strictEqual(fs.existsSync(filePath), !row.accepted);
    // Nothing is written beside processed/ or above the triggers dir.
    assert.deepStrictEqual(fs.readdirSync(root), ["triggers"]);
    assert.deepStrictEqual(fs.readdirSync(tmpDir).sort(), row.accepted ? ["expired", "processed"] : ["expired", "processed", "t.json"]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

// A field whose value cannot be turned into a string must not end the scan:
// the file behind it is still handled. Nor may a value from a file break or
// flood a log line. `raw` replaces the field with JSON text too deep to build
// with JSON.stringify; `says` is what exactly one log line reads.
var UNPRINTABLE = { toString: 1, valueOf: 1 };
var LONG_PAST = "2000-01-01T00:00:00Z";
var BREAKS = "\r\n\u001b\u0085\u2028\u2029";
function nested(depth) { return "[".repeat(depth) + "]".repeat(depth); }
var UNPRINTABLE_ROWS = [
  { name: "unprintable id, past its time limit", fields: { id: UNPRINTABLE, createdAt: LONG_PAST }, expired: true, says: "a-bad.json" },
  { name: "unprintable version", fields: { version: UNPRINTABLE }, says: "a-bad.json: unsupported version: [object]" },
  { name: "version nested 5,000 deep", fields: {}, raw: { version: nested(5000) }, says: "a-bad.json: unsupported version: [array]" },
  { name: "version nested 50,000 deep, past its time limit", fields: { createdAt: LONG_PAST }, raw: { version: nested(50000) }, expired: true, says: "a-bad.json" },
  { name: "project lookup that throws", fields: { projectSlug: "throws" }, says: "Failed to handle a-bad.json: lookup failed" },
  { name: "number for a version", fields: { version: 99 }, says: "Invalid trigger a-bad.json: unsupported version: 99" },
  { name: "string for a version", fields: { version: "1" }, says: "Invalid trigger a-bad.json: unsupported version: \"1\"" },
  { name: "unknown project", fields: { id: "plain-id", projectSlug: "nope" }, says: "[external-trigger] Unknown projectSlug 'nope' in trigger plain-id \u2014 held until the project exists or the trigger expires" },
  { name: "long version with line breaks", fields: { version: BREAKS + "v".repeat(5000) }, says: "unsupported version:" },
  { name: "id and projectSlug with line breaks", fields: { id: "forged" + BREAKS + "i".repeat(200), projectSlug: BREAKS + "s".repeat(5000) }, says: "Unknown projectSlug '\\u000d\\u000a\\u001b\\u0085\\u2028\\u2029sss" },
  { name: "file name with a line break", file: "a\nbad.json", fields: { version: 99 }, says: "Invalid trigger a\\u000abad.json" },
];

UNPRINTABLE_ROWS.forEach(function (row) {
  test("a trigger with: " + row.name + " does not stop the scan or break a log line", function (t) {
    var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
    var file = row.file || "a-bad.json";
    var raw = row.raw || {};
    var text = JSON.stringify(makeTrigger(Object.assign({}, row.fields, raw)));
    Object.keys(raw).forEach(function (key) { text = text.replace(JSON.stringify(raw[key]), raw[key]); });
    fs.writeFileSync(path.join(tmpDir, file), text);
    fs.writeFileSync(path.join(tmpDir, "b-good.json"), JSON.stringify(makeTrigger({ id: "behind-it" })));

    var lines = [];
    ["log", "warn", "error"].forEach(function (method) {
      t.mock.method(console, method, function () { lines.push(Array.prototype.join.call(arguments, " ")); });
    });
    var spawnLog = [];
    var et = attachExternalTrigger({
      triggersDir: tmpDir,
      getProject: function (slug) {
        if (slug === "throws") throw new Error("lookup failed");
        return slug === "test-project" ? makeFakeProject(spawnLog) : null;
      },
    });
    et.startWatcher();
    et.stopWatcher();

    assert.strictEqual(spawnLog.length, 1);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, "expired", file)), !!row.expired);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, file)), !row.expired);
    assert.strictEqual(lines.filter(function (l) { return l.indexOf(row.says) !== -1; }).length, 1);
    lines.forEach(function (l) {
      assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(l), JSON.stringify(l.slice(0, 200)));
      assert.ok(l.length <= 1200, "line of " + l.length + " characters");
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

// ============================================================
// 3. De-duplication
// ============================================================

test("duplicate trigger ID is processed only once", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  // Write two files with the same ID (simulates watcher double-fire)
  var trigger = makeTrigger({ id: "trigger-dedup-001" });
  var filePath1 = path.join(tmpDir, "trigger-dedup-001.json");
  // The second file has a different filename but same id in content
  var filePath2 = path.join(tmpDir, "trigger-dedup-001-copy.json");
  fs.writeFileSync(filePath1, JSON.stringify(trigger));
  fs.writeFileSync(filePath2, JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 1, "Same trigger ID should spawn session at most once");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

// ============================================================
// 4. Malformed JSON is silently dropped
// ============================================================

test("malformed JSON trigger is silently dropped", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  fs.writeFileSync(path.join(tmpDir, "bad-trigger.json"), "{ not valid json <<<");
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "Malformed JSON should not spawn a session");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

// ============================================================
// 5. Daemon-down recovery (scanExisting)
// ============================================================

test("scanExisting picks up pre-existing trigger files on startWatcher", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];

  // Drop file BEFORE startWatcher is called (simulates file arriving while daemon was down)
  var trigger = makeTrigger({ id: "trigger-recovery-001" });
  fs.writeFileSync(path.join(tmpDir, trigger.id + ".json"), JSON.stringify(trigger));

  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 1, "Pre-existing trigger should be picked up on start");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

// ============================================================
// 6. Schema v2: mid-session inject
// ============================================================

test("v2 trigger with sessionId calls pushMessage on matching session", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var CLI_SESSION_ID = "abc-123-cli-session";
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function (slug) {
      if (slug === "test-project") return makeFakeProjectWithSession(spawnLog, CLI_SESSION_ID);
      return null;
    },
  });

  var trigger = makeTrigger({
    version: 2,
    id: "trigger-inject-001",
    sessionId: CLI_SESSION_ID,
    initialPrompt: "Inject this message",
  });
  var filePath = path.join(tmpDir, trigger.id + ".json");
  fs.writeFileSync(filePath, JSON.stringify(trigger));
  et.startWatcher();

  var processedDir = path.join(tmpDir, "processed");
  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      // pushMessage was called, not startQuery
      assert.strictEqual(spawnLog.length, 1, "pushMessage should be called once");
      assert.strictEqual(spawnLog[0].pushed, true, "Should use pushMessage path");
      assert.strictEqual(spawnLog[0].text, "Inject this message", "Text should match initialPrompt");
      // Trigger should be archived on success
      assert.ok(fs.existsSync(path.join(processedDir, trigger.id + ".json")), "Trigger should be archived");
      assert.ok(!fs.existsSync(filePath), "Original trigger file should be removed");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("v2 trigger with sessionId not found: archived once with a not-found result, never retried", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function (slug) {
      if (slug === "test-project") return makeFakeProjectWithSession(spawnLog, "different-session-id");
      return null;
    },
  });

  var trigger = makeTrigger({
    version: 2,
    id: "trigger-inject-002",
    sessionId: "nonexistent-session-id",
    initialPrompt: "This should not land",
  });
  var filePath = path.join(tmpDir, trigger.id + ".json");
  fs.writeFileSync(filePath, JSON.stringify(trigger));
  et.startWatcher();

  var processedDir = path.join(tmpDir, "processed");
  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "No push should occur if session not found");
      // A session that exists nowhere is a final answer, not something to wait for
      assert.ok(!fs.existsSync(filePath), "Trigger should leave the triggers dir");
      var record = JSON.parse(fs.readFileSync(path.join(processedDir, trigger.id + ".json"), "utf8"));
      assert.strictEqual(record.result.result, "not-found");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("v2 trigger without sessionId falls back to spawnSession", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProject(spawnLog); },
  });

  var trigger = makeTrigger({ version: 2, id: "trigger-v2-spawn-001" });
  // No sessionId — should behave like v1
  delete trigger.sessionId;
  fs.writeFileSync(path.join(tmpDir, trigger.id + ".json"), JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 1, "v2 without sessionId should spawn a session");
      assert.ok(!spawnLog[0].pushed, "Should use startQuery, not pushMessage");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

test("v2 trigger with invalid sessionId (empty string) is rejected by validator", function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
  var spawnLog = [];
  var et = attachExternalTrigger({
    triggersDir: tmpDir,
    getProject: function () { return makeFakeProjectWithSession(spawnLog, "any-session"); },
  });

  var trigger = makeTrigger({ version: 2, id: "trigger-inject-bad-sid", sessionId: "" });
  fs.writeFileSync(path.join(tmpDir, trigger.id + ".json"), JSON.stringify(trigger));
  et.startWatcher();

  return new Promise(function (resolve) {
    setTimeout(function () {
      et.stopWatcher();
      assert.strictEqual(spawnLog.length, 0, "Empty sessionId should fail validation");
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve();
    }, 600);
  });
});

// A turn the console refused: the file waits while trying again can help, and is
// archived with the refusal when it cannot.
[
  { name: "send, retryable", sessionId: "cli-1", retryable: true },
  { name: "send, not retryable", sessionId: "cli-1", retryable: false },
  { name: "open, retryable", retryable: true },
  { name: "open, not retryable", retryable: false },
].forEach(function (row) {
  test("a refused turn and its trigger file: " + row.name, async function () {
    var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-test-"));
    var spawnLog = [];
    var project = makeFakeProject(spawnLog);
    project.sm.deleteSession = function () {};
    project.sm.sessions.set(1, { localId: 1, cliSessionId: "cli-1", history: [], sentToolResults: {} });
    project.sdk.startQuery = function (session) {
      spawnLog.push({});
      // As the real one leaves a refused start.
      session.isProcessing = false;
      return Promise.resolve({ refused: { text: "no room", retryable: row.retryable } });
    };
    var et = attachExternalTrigger({ triggersDir: tmpDir, getProject: function () { return project; } });
    var trigger = makeTrigger(row.sessionId ? { version: 2, sessionId: row.sessionId } : {});
    var filePath = path.join(tmpDir, trigger.id + ".json");
    var archived = path.join(tmpDir, "processed", trigger.id + ".json");
    fs.writeFileSync(filePath, JSON.stringify(trigger));
    async function scan() {
      et.startWatcher();
      await new Promise(function (resolve) { setTimeout(resolve, 600); });
      et.stopWatcher();
    }
    try {
      await scan();
      await scan();
      assert.strictEqual(fs.existsSync(filePath), row.retryable);
      assert.strictEqual(spawnLog.length, row.retryable ? 2 : 1);
      if (!row.retryable) assert.strictEqual(JSON.parse(fs.readFileSync(archived, "utf8")).result.result, "refused");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
