"use strict";
// A page comes back on the session it was on: after a reload, a reconnect or a
// restart of the console. Each row drives a real session manager through real
// connections and the real session handlers; a restart loads the modules anew
// on the same folder.

require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var LIB = path.join(__dirname, "..", "lib");
var PERSON = "user-a";
var OTHER = "user-b";

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
// Longer than the delay before the memory is written.
function written() { return sleep(350); }
async function settle() { for (var i = 0; i < 8; i++) await new Promise(function (resolve) { setImmediate(resolve); }); }

function forgetModules() {
  Object.keys(require.cache).forEach(function (file) {
    if (file.indexOf(LIB + path.sep) === 0) delete require.cache[file];
  });
}

function account(id, role) {
  return { id: id, username: id, displayName: id, pinHash: "unused", role: role, createdAt: 1, linuxUser: null, profile: {} };
}

// One run of the console over a folder that outlives it.
function start(home) {
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  forgetModules();
  var config = require("../lib/config");
  var clients = new Set();
  var noop = function () {};
  function sendTo(ws, obj) { ws.got.push(obj); }
  var sm = require("../lib/sessions").createSessionManager({
    cwd: home, send: noop, sendTo: sendTo,
    sendEach: function (fn) { clients.forEach(function (ws) { fn(ws, null); }); },
    getProjectSlug: function () { return "p"; },
  });
  var queries = [];
  var sdk = {
    keepsOwnThreads: function () { return false; },
    forkSession: function () { return Promise.resolve({ sessionId: "forked-id", useLocalHistory: true }); },
  };
  var connection = require("../lib/project-connection").attachConnection({
    cwd: home, slug: "p", osUsers: false, debug: false, currentVersion: "0.0.0", sm: sm,
    tm: { list: function () { return []; }, detachAll: noop }, nm: { list: function () { return []; } },
    clients: clients, send: noop, sendTo: sendTo, opts: {},
    _loop: { loopState: {}, loopRegistry: {}, resumeLoop: noop, sendConnectionState: noop },
    hydrateImageRefs: function (x) { return x; }, broadcastClientCount: noop, broadcastPresence: noop,
    getProjectList: function () { return []; }, getHubSchedules: function () { return []; },
    loadContextSources: function () { return []; }, stopFileWatch: noop, stopAllDirWatches: noop,
    getProjectOwnerId: function () { return null; }, setProjectOwnerId: noop,
    getLatestVersion: function () { return null; }, getTitle: function () { return "T"; },
    getProject: function () { return "p"; }, warmup: null,
  });
  var handlers = require("../lib/project-sessions").attachSessions({
    cwd: home, slug: "p", osUsers: false, currentVersion: "0.0.0", sm: sm, sdk: sdk,
    tm: { list: function () { return []; } }, clients: clients,
    send: noop, sendTo: sendTo, sendToAdmins: noop, sendToSession: noop, sendToSessionOthers: noop, opts: {},
    usersModule: require("../lib/users"), userPresence: require("../lib/user-presence"), pushModule: null,
    getSessionForWs: function (ws) { return sm.sessions.get(ws._clagenticActiveSession) || null; },
    ensureProjectAccessForSession: noop, hydrateImageRefs: function (x) { return x; },
    onProcessingChanged: noop, broadcastPresence: noop, adapter: null,
    projectAccess: require("../lib/project-access").createProjectAccess({
      users: require("../lib/users"), onGetProjectAccess: null, isMultiUser: function () { return true; },
    }),
  });

  var world = {
    home: home, config: config, sm: sm, clients: clients, handlers: handlers, queries: queries,
    presenceFile: path.join(config.CONFIG_DIR, "user-presence.json"),
    // A page connects; `on` is the title of the session it is shown.
    connect: function (user) {
      var ws = { readyState: 1, got: [], on: function () {}, send: function (raw) { this.got.push(JSON.parse(raw)); }, _clagenticAuthenticated: true };
      connection.handleConnection(ws, user === null ? null : account(user || PERSON, user === OTHER ? "user" : "admin"), noop, noop);
      return ws;
    },
    disconnect: function (ws) { ws.readyState = 3; connection.handleDisconnection(ws); },
    shown: function (ws) { return sm.sessions.get(ws._clagenticActiveSession).title; },
    named: function (title) {
      var found = null;
      sm.sessions.forEach(function (s) { if (s.title === title) found = s; });
      return found;
    },
    ask: function (ws, msg) { handlers.handleSessionsMessage(ws, msg); },
    switchTo: function (ws, title) { this.ask(ws, { type: "switch_session", id: this.named(title).localId }); },
    stored: function (who) {
      var entry = JSON.parse(fs.readFileSync(this.presenceFile, "utf8")).p[who || PERSON];
      return entry && entry.sessionId;
    },
    end: function () { sm.destroy(); },
  };
  return world;
}

// A folder with the accounts and the stored sessions a, b, c and "newest": a
// page without memory lands on the last of them.
function makeHome(seed) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "return-to-session-"));
  var first = start(home);
  first.config.ensureConfigDir();
  fs.writeFileSync(path.join(first.config.CONFIG_DIR, "users.json"),
    JSON.stringify({ multiUser: true, users: [account(PERSON, "admin"), account(OTHER, "user")], invites: [] }));
  ["a", "b", "c", "newest"].forEach(function (title, i) {
    var s = first.sm.createSessionRaw({ ownerId: PERSON });
    s.cliSessionId = title + "-id";
    s.title = title;
    s.createdAt = 1000 + i;
    first.sm.saveSessionFile(s);
    var later = new Date(Date.now() + (title === "newest" ? 3600000 : i * 1000));
    fs.utimesSync(path.join(first.sm.sessionsDir, s.cliSessionId + ".jsonl"), later, later);
  });
  first.end();
  if (seed !== undefined) fs.writeFileSync(path.join(first.config.CONFIG_DIR, "user-presence.json"), seed);
  return home;
}

// The ordinary restart: what is due has been written by the time it ends.
async function restart(world) {
  await written();
  world.end();
  return start(world.home);
}

async function withWorld(seed, run) {
  var home = makeHome(seed);
  var world = start(home);
  try { await run(world); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

// A page on a session that has had no turn yet.
function newSession(world, ws) {
  world.ask(ws, { type: "new_session" });
  var s = world.sm.sessions.get(ws._clagenticActiveSession);
  s.title = "fresh";
  return s;
}

// The agent's frames for a turn of this session, through the real bridge.
async function bridge(world, session) {
  var inbox = [];
  var waiting = null;
  var query = {
    [Symbol.asyncIterator]: function () {
      return { next: function () {
        if (inbox.length) return Promise.resolve(inbox.shift());
        return new Promise(function (resolve) { waiting = resolve; });
      } };
    },
    pushMessage: function () {}, endInput: function () {}, close: function () {}, abort: function () {},
  };
  var adapter = {
    vendor: "claude",
    createQuery: function () { return Promise.resolve(query); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    generateTitle: null, renameSession: null, forkSession: null,
  };
  var sdkBridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: world.home, slug: "p", sessionManager: world.sm, send: function () {},
    adapter: adapter, adapters: { claude: adapter }, onProcessingChanged: function () {}, getConfig: null,
  });
  session.vendor = "claude";
  await sdkBridge.startQuery(session, "hello", null, null);
  return async function (frame) {
    var item = { value: frame, done: false };
    if (waiting) { var resolve = waiting; waiting = null; resolve(item); } else inbox.push(item);
    await settle();
  };
}

var TEXT = { yokeType: "text_delta", text: "working" };

var ROWS = [
  ["AC1 an older session deleted before the restart: the page opens the one it was on", undefined, async function (w) {
    var ws = w.connect();
    w.switchTo(ws, "b");
    w.sm.deleteSession(w.named("a").localId, null);
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "b");
  }],
  ["AC2 a stored number names no session; the lasting id is stored from then on",
    JSON.stringify({ p: { "user-a": { sessionId: 2, mateDm: null } } }), async function (w) {
      assert.equal(w.shown(w.connect()), "newest");
      await written();
      assert.equal(w.stored(), "newest-id");
    }],
  ["AC2 a file that is not JSON does no harm", "not json", async function (w) {
    assert.equal(w.shown(w.connect()), "newest");
  }],
  ["AC2 malformed values do no harm",
    JSON.stringify({ p: { "user-a": { sessionId: { odd: 1 } }, "user-b": null }, q: null }), async function (w) {
      assert.equal(w.shown(w.connect()), "newest");
    }],
  ["AC3 a session without a lasting id comes back on a reload and its number is not stored", undefined, async function (w) {
    var ws = w.connect();
    newSession(w, ws);
    w.disconnect(ws);
    assert.equal(w.shown(w.connect()), "fresh");
    await written();
    assert.equal(w.stored(), null);
  }],
  ["AC4 the id that comes with the first turn, and a later one, are stored while the page stays", undefined, async function (w) {
    var session = newSession(w, w.connect());
    var emit = await bridge(w, session);
    await emit(Object.assign({ sessionId: "first-turn-id" }, TEXT));
    await written();
    assert.equal(w.stored(), "first-turn-id");
    await emit(Object.assign({ sessionId: "later-id" }, TEXT));
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "fresh");
    assert.equal(w.stored(), "later-id");
  }],
  ["AC4 a login prompt takes the id: the page returns to the record kept under it", undefined, async function (w) {
    var session = newSession(w, w.connect());
    var emit = await bridge(w, session);
    await emit(Object.assign({ sessionId: "signed-out-id" }, TEXT));
    w.sm.saveSessionFile(session);
    session.responsePreview = "Not logged in. Please run /login";
    await emit({ yokeType: "result", subtype: "success", cost: 0 });
    assert.equal(session.cliSessionId, null);
    w = await restart(w);
    assert.equal(w.connect().got.filter(function (m) { return m.type === "session_switched"; })[0].cliSessionId, "signed-out-id");
  }],
  ["AC4 a rewind to another thread is followed", undefined, async function (w) {
    var ws = w.connect();
    w.switchTo(ws, "b");
    var b = w.named("b");
    w.sm.loadFullSessionHistory(b);
    w.sm.rekeySession(b, "rewound-id");
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "b");
    assert.equal(w.stored(), "rewound-id");
  }],
  ["AC4 a rewind to before the first message leaves nothing to return to", undefined, async function (w) {
    var ws = w.connect();
    w.switchTo(ws, "b");
    var b = w.named("b");
    w.sm.loadFullSessionHistory(b);
    w.sm.rekeySession(b, null);
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "newest");
  }],
  ["AC5 after a resume", undefined, async function (w) {
    var ws = w.connect();
    w.sm.resumeSession("imported-id", { history: [], title: "imported" }, ws);
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "imported");
  }],
  ["AC5 after a fork", undefined, async function (w) {
    var ws = w.connect();
    w.switchTo(ws, "b");
    w.ask(ws, { type: "fork_session", uuid: "any" });
    await settle();
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "b (fork)");
  }],
  ["AC5 after the session on screen was deleted", undefined, async function (w) {
    var ws = w.connect();
    w.switchTo(ws, "b");
    w.ask(ws, { type: "delete_session", id: w.named("b").localId });
    var moved = w.shown(ws);
    w = await restart(w);
    assert.equal(w.shown(w.connect()), moved);
  }],
  ["AC5 a page closed after another one switched does not change where the person comes back", undefined, async function (w) {
    var first = w.connect();
    w.switchTo(first, "b");
    var second = w.connect();
    assert.equal(w.shown(second), "b");
    w.switchTo(first, "c");
    w.disconnect(second);
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "c");
  }],
  ["AC7 a session made private to somebody else is not opened and nothing of it is sent", undefined, async function (w) {
    var ws = w.connect(OTHER);
    w.switchTo(ws, "b");
    var b = w.named("b");
    b.sessionVisibility = "private";
    w.sm.saveSessionFile(b);
    w = await restart(w);
    var back = w.connect(OTHER);
    assert.notEqual(w.shown(back), "b");
    assert.deepEqual(back.got.filter(function (m) { return m.id === w.named("b").localId; }), []);
  }],
  ["AC7 a deleted session is not opened", undefined, async function (w) {
    var ws = w.connect();
    w.switchTo(ws, "b");
    await written();
    w.sm.deleteSessionQuiet(w.named("b").localId);
    w = await restart(w);
    assert.equal(w.shown(w.connect()), "newest");
  }],
  ["a connect says who the page is and marks the run, before it names the session", undefined, async function (w) {
    var said = function (ws) { return ws.got.filter(function (m) { return m.type === "info"; })[0]; };
    var ws = w.connect();
    var first = said(ws);
    assert.equal(first.userId, "user-a");
    assert.ok(ws.got.indexOf(first) < ws.got.findIndex(function (m) { return m.type === "session_switched"; }));
    // Also for a session nobody wrote in, the history is said to be complete.
    newSession(w, ws);
    var blank = w.connect();
    var types = blank.got.map(function (m) { return m.type; });
    assert.ok(types.indexOf("history_done", types.indexOf("session_switched")) !== -1);
    assert.equal(said(w.connect()).draftMark, first.draftMark);
    assert.equal(said(w.connect(null)).userId, "");
    w = await restart(w);
    assert.ok(first.draftMark && said(w.connect()).draftMark !== first.draftMark);
  }],
];

ROWS.forEach(function (row) {
  test(row[0], async function () { await withWorld(row[1], row[2]); });
});

test("AC6 a change just before an ordinary shutdown is in the file", function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "return-to-session-exit-"));
  var script = "require(" + JSON.stringify(path.join(LIB, "user-presence.js")) + ")" +
    ".setPresence('p', 'someone', { cliSessionId: 'last-id' }); process.exit(0);";
  var env = Object.assign({}, process.env, { HOME: home, USERPROFILE: home, CLAGENTIC_CONSOLE_HOME: home });
  delete env.SUDO_USER;
  childProcess.execFileSync(process.execPath, ["-e", script], { env: env });
  var file = path.join(home, "console", "user-presence.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).p.someone.sessionId, "last-id");
});
