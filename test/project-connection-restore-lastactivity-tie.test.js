"use strict";
// A client with no stored presence is restored into the most recently active
// session. lastActivity has millisecond resolution and the session manager
// creates a blank initial session at construction, so a session created right
// after it commonly ties on lastActivity. The newer session must win the tie;
// the blank one winning restored clients into the wrong session on fast hosts.
//
// The tie is forced explicitly here rather than hoped for from timing, so the
// test fails deterministically on the old strict-greater comparison.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");

var REQUIRE_CACHE_MODULES = [
  "../lib/config", "../lib/sessions", "../lib/users", "../lib/utils",
  "../lib/store", "../lib/users-auth", "../lib/users-permissions",
  "../lib/users-preferences", "../lib/user-presence", "../lib/lite-detect",
  "../lib/project-connection",
];

function bustRequireCache() {
  REQUIRE_CACHE_MODULES.forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
}

function loadModules(tmpHome) {
  var origHome = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = tmpHome;
  try {
    return {
      sessionsModule: require("../lib/sessions"),
      connModule: require("../lib/project-connection"),
    };
  } finally {
    if (origHome === undefined) delete process.env.CLAGENTIC_HOME;
    else process.env.CLAGENTIC_HOME = origHome;
  }
}

function makeCtx(cwd, sm, sendTo) {
  return {
    cwd: cwd, slug: "test-project", isMate: false, osUsers: false, debug: false,
    dangerouslySkipPermissionsConfigured: false, currentVersion: "0.0.0", lanHost: null,
    clients: new Set(), send: function () {}, sendTo: sendTo, opts: {},
    loopState: {}, loopRegistry: {},
    _loop: { loopState: {}, loopRegistry: {}, resumeLoop: function () {}, sendConnectionState: function () {} },
    _mcp: null, _notifications: null, sm: sm,
    tm: { list: function () { return []; } },
    nm: { list: function () { return []; } },
    hydrateImageRefs: function (o) { return o; },
    broadcastClientCount: function () {}, broadcastPresence: function () {},
    getProjectList: function () { return []; }, getHubSchedules: function () { return []; },
    loadContextSources: function () { return []; },
    stopFileWatch: function () {}, stopAllDirWatches: function () {},
    getProjectOwnerId: function () { return null; }, setProjectOwnerId: function () {},
    getLatestVersion: function () { return null; },
    getTitle: function () { return "Test Project"; }, getProject: function () { return "test-project"; },
    warmup: null,
  };
}

function connect(tmpHome, mutate) {
  bustRequireCache();
  var mods = loadModules(tmpHome);
  var sm = mods.sessionsModule.createSessionManager({
    cwd: tmpHome, send: function () {}, sendTo: function () {}, sendEach: null,
  });
  mutate(sm);
  var sent = [];
  var attachment = mods.connModule.attachConnection(makeCtx(tmpHome, sm, function (ws, msg) { sent.push(msg); }));
  attachment.handleConnection({ on: function () {}, readyState: 1, send: function () {} }, null, function () {}, function () {});
  return sent;
}

test("restore picks the newer session when two sessions tie on lastActivity", function () {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-restore-tie-"));
  try {
    var newer;
    var sent = connect(tmpHome, function (sm) {
      var blank = sm.sessions.values().next().value;
      newer = sm.createSessionRaw({});
      blank.lastActivity = 1000;
      newer.lastActivity = 1000;
    });
    var switched = sent.find(function (m) { return m.type === "session_switched"; });
    assert.ok(switched, "expected a session_switched message on connect");
    assert.equal(switched.id, newer.localId, "the newer session must win a lastActivity tie");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("restore still picks the strictly more recent session regardless of creation order", function () {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-restore-recent-"));
  try {
    var blank;
    var sent = connect(tmpHome, function (sm) {
      blank = sm.sessions.values().next().value;
      var newer = sm.createSessionRaw({});
      blank.lastActivity = 2000;
      newer.lastActivity = 1000;
    });
    var switched = sent.find(function (m) { return m.type === "session_switched"; });
    assert.ok(switched, "expected a session_switched message on connect");
    assert.equal(switched.id, blank.localId);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// The slash command palette list is per session: a switch and a connect send
// the list of the session the client views, not whichever session reported last.
// Sessions report through the real message processor, then the real
// switchSession / handleConnection send.
var SLASH_ROWS = [
  { name: "switch sends the viewed session's own list, not the last reporter's (AC1, AC4)", via: "switch", reportB: ["only-b"], expect: ["only-a"] },
  { name: "connect restores into a session and sends its own list (AC2)", via: "connect", reportB: ["only-b"], expect: ["only-a"] },
  { name: "switch to a session that reported nothing sends the vendor warmup list (AC3)", via: "switch", reportA: null, expect: ["warm"] },
  { name: "connect into a session that reported nothing sends the vendor warmup list (AC3)", via: "connect", reportA: null, expect: ["warm"] },
];

SLASH_ROWS.forEach(function (row) {
  test("slash palette: " + row.name, function () {
    var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-slash-"));
    try {
      bustRequireCache();
      delete require.cache[require.resolve("../lib/sdk-message-processor")];
      var mods = loadModules(tmpHome);
      var attachMessageProcessor = require("../lib/sdk-message-processor").attachMessageProcessor;
      var switchSent = [];
      var sm = mods.sessionsModule.createSessionManager({
        cwd: tmpHome, send: function (m) { switchSent.push(m); }, sendTo: function () {}, sendEach: null,
      });
      sm.setSlashCommandsForVendor("claude", [{ name: "warm", desc: "", type: "builtin" }]);
      var processor = attachMessageProcessor({
        sm: sm, send: function () {}, slug: "test-project", cwd: tmpHome,
        pushModule: null, getNotificationsModule: function () { return null; },
        adapter: { vendor: "claude" }, onProcessingChanged: function () {},
        onTurnDone: null, onAutoTitle: null, opts: {},
        discoverSkillDirs: function () { return []; }, mergeSkills: function () { return []; },
        discoverWorkflows: function () { return []; },
        discoverSkillsWithMeta: function () { return []; },
        mergeSkillsWithMeta: function () { return []; },
        getSDK: null,
      });
      var a = sm.sessions.values().next().value;
      var b = sm.createSessionRaw({});
      a.vendor = "claude";
      b.vendor = "claude";
      function init(session, names) {
        processor.processSDKMessage(session, {
          yokeType: "init", skills: [], slashCommands: names, model: null,
          fastModeState: null, sessionId: null, uuid: null,
        });
      }
      if (row.reportA !== null) init(a, ["only-a"]);
      init(b, row.reportB || ["only-b"]);
      // The warmup row reports nothing on A; B's list must not leak into it.
      a.lastActivity = 2000;
      b.lastActivity = 1000;

      var names;
      if (row.via === "switch") {
        sm.switchSession(b.localId);
        switchSent.length = 0;
        sm.switchSession(a.localId);
        var msg = switchSent.filter(function (m) { return m.type === "slash_commands"; }).pop();
        assert.ok(msg, "switch must send slash_commands");
        names = msg.commands.map(function (c) { return c.name; });
      } else {
        var sent = [];
        var attachment = mods.connModule.attachConnection(makeCtx(tmpHome, sm, function (ws, m) { sent.push(m); }));
        attachment.handleConnection({ on: function () {}, readyState: 1, send: function () {} }, null, function () {}, function () {});
        var restored = sent.find(function (m) { return m.type === "session_switched"; });
        assert.equal(restored.id, a.localId, "connect restores into the most recently active session");
        var cmsg = sent.find(function (m) { return m.type === "slash_commands"; });
        assert.ok(cmsg, "connect must send slash_commands");
        names = cmsg.commands.map(function (c) { return c.name; });
      }
      assert.deepEqual(names, row.expect);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
