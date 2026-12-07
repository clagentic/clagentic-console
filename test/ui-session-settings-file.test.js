"use strict";
// The web UI's new-session settings file: the UI twin of open-session --settings.
// The project WebSocket handler's new_session is driven for real against a real
// session manager, and the IPC openSession on the same manager is the
// comparison. Fixtures are per-test temp files; no path is named in the tree.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var { attachSessions } = require("../lib/project-sessions");
var { createSessionInput } = require("../lib/session-input");
var { resumeStoredSession } = require("../lib/session-resume");
var { claudeCapabilities } = require("../lib/yoke/adapters/claude-capabilities");
var { codexCapabilities } = require("../lib/yoke/adapters/codex-capabilities");
var dom = require("./fake-dom-prompt-cards");

test.before(function () { return require("../lib/prompt-kinds/codecs").load(); });

var ROOT = path.resolve(__dirname, "..");
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), "utf8"); }

var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-settings-file-"));
test.after(function () { fs.rmSync(tmp, { recursive: true, force: true }); });

var FILE = path.join(tmp, "extra.json");
fs.writeFileSync(FILE, JSON.stringify({ permissions: { allow: ["Read"] } }));

function freshSessions(home) {
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) { delete require.cache[require.resolve(m)]; });
  var orig = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = home;
  try { return require("../lib/sessions"); } finally {
    if (orig === undefined) delete process.env.CLAGENTIC_HOME; else process.env.CLAGENTIC_HOME = orig;
  }
}

function supportsSettingsFile(session) {
  var caps = (session.vendor || "claude") === "codex" ? codexCapabilities() : claudeCapabilities();
  return caps.additiveSettings === true;
}

// A project whose WS handler and IPC session-input share one real session
// manager. `sent` collects every frame the handler and the manager send.
function makeEnv(home) {
  var noop = function () {};
  var sent = [];
  var sm = freshSessions(home).createSessionManager({
    cwd: home,
    send: function (m) { sent.push(m); },
    sendTo: function (ws, m) { sent.push(m); },
    sendEach: function (fn) { sent.push({ type: "sendEach" }); },
  });
  var createdWith = [];
  var realCreate = sm.createSession;
  sm.createSession = function (opts) { createdWith.push(opts); return realCreate.apply(sm, arguments); };
  var ctx = {
    cwd: home, slug: "p", osUsers: false, currentVersion: "0.0.0",
    sm: sm,
    sdk: { supportsSettingsFile: supportsSettingsFile },
    tm: { list: function () { return []; } },
    clients: new Set(), send: noop,
    sendTo: function (ws, m) { sent.push(m); },
    sendToAdmins: noop, sendToSession: noop, sendToSessionOthers: noop, opts: {},
    usersModule: { getEffectivePermissions: function () { return {}; } },
    userPresence: { setPresence: noop }, pushModule: null,
    getSessionForWs: function () { return null; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: noop,
    getOsUserInfoForWs: function () { return null; },
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: noop, broadcastPresence: noop, adapter: null,
    getProjectList: function () { return []; }, getProjectCount: function () { return 0; },
    getScheduleCount: function () { return 0; },
    moveScheduleToProject: noop, moveAllSchedulesToProject: noop,
    getHubSchedules: function () { return []; },
    fetchVersion: noop, isNewer: function () { return false; },
    onCreateWorktree: null, IGNORED_DIRS: new Set(),
    scheduleMessage: noop, cancelScheduledMessage: noop,
    getProjectOwnerId: function () { return null; }, setProjectOwnerId: noop,
    getUpdateChannel: function () { return "stable"; }, setUpdateChannel: noop,
    getLatestVersion: function () { return "0.0.0"; }, setLatestVersion: noop,
  };
  var handlers = attachSessions(ctx);
  var project = {
    cwd: home, sm: sm, sdk: { startQuery: noop }, onProcessingChanged: noop,
    getLinuxUserForSession: function () { return null; },
    supportsSettingsFileFor: supportsSettingsFile,
  };
  var input = createSessionInput({
    getProject: function (slug) { return slug === "p" ? project : null; },
    getPermissionSettings: function () { return null; },
  });
  return {
    sm: sm, sent: sent, createdWith: createdWith, home: home,
    newSession: function (msg, user) {
      var ws = { readyState: 1, send: noop };
      if (user) ws._clagenticUser = user;
      handlers.handleSessionsMessage(ws, Object.assign({ type: "new_session" }, msg));
    },
    openSession: function (req) {
      return input.openSession(Object.assign({ projectSlug: "p", prompt: "go" }, req));
    },
  };
}

function withEnv(fn) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "ui-settings-home-"));
  try { return fn(makeEnv(home)); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

function toasts(env) { return env.sent.filter(function (m) { return m.type === "toast"; }); }

// Saves a session with a history so it is stored and can be resumed.
function store(env, session, id) {
  session.cliSessionId = id;
  env.sm.sendAndRecord(session, { type: "user_message", text: "hello" });
  env.sm.saveSessionFile(session);
}

function newestSession(env) {
  return Array.from(env.sm.sessions.values()).pop();
}

// --- AC1, AC2: the same record as open-session --settings, kept on resume ----

test("a UI session carries the file as an IPC open-session one does, and keeps it on resume (AC1, AC2)", async function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "ui-settings-home-"));
  try {
    var env = makeEnv(home);
    env.newSession({ settingsFile: FILE });
    var viaUi = newestSession(env);
    assert.equal(env.createdWith[0].settingsFile, FILE);
    assert.equal(viaUi.settingsFile, FILE);
    var opened = env.openSession({ settingsFile: FILE });
    assert.equal(opened.result, "opened");
    var viaIpc = newestSession(env);
    assert.notEqual(viaIpc.localId, viaUi.localId);
    assert.equal(viaIpc.settingsFile, viaUi.settingsFile);
    store(env, viaUi, "sess-ui");
    store(env, viaIpc, "sess-ipc");

    var reloaded = freshSessions(home).createSessionManager({ cwd: home, send: function () {}, sendTo: function () {}, sendEach: function () {} });
    var back = Array.from(reloaded.sessions.values());
    var uiBack = back.find(function (s) { return s.cliSessionId === "sess-ui"; });
    var ipcBack = back.find(function (s) { return s.cliSessionId === "sess-ipc"; });
    assert.equal(uiBack.settingsFile, FILE, "kept after a daemon restart");
    assert.equal(ipcBack.settingsFile, uiBack.settingsFile);

    var resumed = await resumeStoredSession({ sm: reloaded, cwd: home }, "sess-ui", { activate: false });
    assert.equal(resumed.settingsFile, FILE, "kept on a store resume");

    var seen = await launchOption(resumed);
    assert.equal(seen, FILE, "and still passed as the settings option");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function bridgeFor(session, onCreate) {
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  var sm = {
    sessions: new Map(), currentModel: null, currentPermissionMode: null, currentEffort: null, currentBetas: [],
    modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "claude",
    saveSessionFile: function () {}, broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function () {}, sendToSession: function () {},
  };
  var adapter = {
    vendor: "claude",
    createQuery: async function (opts) {
      onCreate(opts);
      return { _adapterState: null, [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ done: true }); } }; }, pushMessage: function () {}, close: function () {}, endInput: function () {}, abort: function () {} };
    },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var bridge = createSDKBridge({
    cwd: "/tmp/test-project", slug: "test-project", sessionManager: sm, send: function () {},
    adapter: adapter, adapters: { claude: adapter }, onProcessingChanged: function () {}, getConfig: null,
  });
  sm.sessions.set(session.localId, session);
  return bridge;
}

async function launchOption(session) {
  var seen = [];
  session.isProcessing = true;
  var bridge = bridgeFor(session, function (opts) { seen.push(opts.adapterOptions.CLAUDE); });
  await bridge.startQuery(session, "hello", null, null);
  if (session.streamPromise) await session.streamPromise;
  return seen.length ? seen[0].settings : undefined;
}

// --- AC3: nothing changes without a file ----------------------------------

var ROLES = [
  { name: "single user", user: null },
  { name: "admin", user: { id: "u-admin", role: "admin" } },
  { name: "non-admin", user: { id: "u-plain", role: "user" } },
];

test("no file, an empty field or a blank one leaves the create options and the session as today, for every role (AC3)", function () {
  ROLES.forEach(function (role) {
    [{}, { settingsFile: "" }, { settingsFile: "   " }, { settingsFile: null }].forEach(function (msg) {
      withEnv(function (env) {
        env.newSession(msg, role.user);
        var label = role.name + " " + JSON.stringify(msg);
        assert.equal(env.createdWith.length, 1, label);
        assert.equal("settingsFile" in env.createdWith[0], false, label);
        assert.deepEqual(env.createdWith[0], role.user ? { ownerId: role.user.id } : {}, label);
        assert.equal(newestSession(env).settingsFile, null, label);
      });
    });
  });
});

// --- AC4, AC5, AC6: one table of bad paths, a vendor and the roles ---------

function unreadablePath() {
  var locked = path.join(tmp, "locked.json");
  fs.writeFileSync(locked, "{}");
  fs.chmodSync(locked, 0);
  // Root reads a mode-0 file; the row counts only where the check can fail.
  try { fs.accessSync(locked, fs.constants.R_OK); return null; } catch (e) { return locked; }
}

test("a bad path is named to the requesting client and starts no session; the IPC path refuses the same text (AC4)", function () {
  var rows = [
    { why: "missing", file: path.join(tmp, "nope.json") },
    { why: "relative", file: "relative.json" },
    { why: "directory", file: tmp },
  ];
  var locked = unreadablePath();
  if (locked) rows.push({ why: "unreadable", file: locked });
  rows.forEach(function (row) {
    withEnv(function (env) {
      var before = env.sm.sessions.size;
      var framesBefore = env.sent.length;
      env.newSession({ settingsFile: row.file }, { id: "u-plain", role: "user" });
      assert.equal(env.sm.sessions.size, before, row.why);
      assert.equal(env.createdWith.length, 0, row.why);
      assert.equal(env.sent.slice(framesBefore).some(function (m) { return m.type === "session_switched"; }), false, row.why);
      var shown = toasts(env);
      assert.equal(shown.length, 1, row.why);
      assert.equal(shown[0].level, "warn");
      assert.ok(shown[0].message.indexOf(JSON.stringify(row.file)) !== -1, row.why + ": " + shown[0].message);
      var refused = env.openSession({ settingsFile: row.file });
      assert.equal(refused.result, "refused", row.why);
      assert.ok(shown[0].message.indexOf(refused.reason) !== -1, "same reason text as open-session: " + refused.reason);
    });
  });
});

test("a vendor without the capability is refused with open-session's reason and starts no session (AC5)", function () {
  withEnv(function (env) {
    var before = env.sm.sessions.size;
    env.newSession({ settingsFile: FILE, vendor: "codex" });
    assert.equal(env.createdWith.length, 0);
    assert.equal(env.sm.sessions.size, before);
    var refused = env.openSession({ settingsFile: FILE, vendor: "codex" });
    assert.equal(refused.result, "refused");
    var shown = toasts(env);
    assert.equal(shown.length, 1);
    assert.ok(shown[0].message.indexOf(refused.reason) !== -1, shown[0].message);
  });
});

test("any user who can start a session names a valid file the same way: no role-keyed check (AC6)", function () {
  ROLES.forEach(function (role) {
    withEnv(function (env) {
      env.newSession({ settingsFile: FILE }, role.user);
      assert.equal(env.createdWith.length, 1, role.name);
      assert.equal(env.createdWith[0].settingsFile, FILE, role.name);
      assert.equal(newestSession(env).settingsFile, FILE, role.name);
      assert.equal(toasts(env).length, 0, role.name);
    });
  });
  var src = read("lib/project-sessions.js");
  var block = src.slice(src.indexOf('msg.type === "new_session"'), src.indexOf('msg.type === "mark_cross_project_read"'));
  assert.ok(block.indexOf("settingsFile") !== -1);
  assert.doesNotMatch(block, /role|isServerAdmin|isAdmin|getEffectivePermissions/);
});

// --- the browser field and its senders -------------------------------------

test("the field is empty by default, sends its trimmed value only when filled, and is cleared by a send", async function () {
  dom.setupGlobals();
  var mod = await import(dom.moduleUrl("new-session-settings-file.js") + "?field=1");
  assert.deepEqual(mod.settingsFileFields(), {});
  var wrap = mod.createSettingsFileField();
  var input = wrap.querySelector("input");
  assert.equal(input.value, "");
  dom.typeInto(input, "   ");
  assert.deepEqual(mod.settingsFileFields(), {}, "whitespace sends no key");
  dom.typeInto(input, "  " + FILE + "  ");
  assert.deepEqual(mod.settingsFileFields(), { settingsFile: FILE });
  mod.clearSettingsFile();
  assert.equal(input.value, "");
  assert.deepEqual(mod.settingsFileFields(), {});
  assert.equal(global.localStorage.getItem("settingsFile"), null);
});

test("every new_session sender reads the one field and clears it, and names no path (AC3, AC8)", function () {
  ["lib/public/modules/sidebar-sessions.js", "lib/public/modules/agent-picker.js"].forEach(function (rel) {
    var src = read(rel);
    assert.match(src, /settingsFileFields\(\)/, rel);
    assert.match(src, /clearSettingsFile\(\)/, rel);
  });
  var sidebar = read("lib/public/modules/sidebar-sessions.js");
  assert.equal(sidebar.split("settingsFileFields()").length - 1, 2, "New Session and the preferred-agent quick start");
  assert.match(sidebar, /createSettingsFileField\(\)/);
  // No absolute path literal in the added code, the docs section or this file's fixtures.
  var literal = /["'`]\/[\w.-]+(?:\/[\w.-]+)*\.(?:json|ya?ml)["'`]/;
  var guide = read("docs/guides/AGENT-GUIDE.md");
  var section = guide.slice(guide.indexOf("#### In the web UI"), guide.indexOf("## send-input"));
  assert.ok(section.length > 0);
  [read("lib/public/modules/new-session-settings-file.js"), section, read("test/ui-session-settings-file.test.js")].forEach(function (text) {
    assert.doesNotMatch(text, literal);
  });
  assert.match(section, /permission mode, permission rules and hooks/);
  assert.match(section, /multi-user mode any user who can start a session can name one/);
});
