"use strict";
// A mode somebody chose in the console is handed to Claude, Default included.
// Where nobody chose one, Claude's own settings decide: nothing is stored, the
// mode is left out at the query's start and the page is shown what Claude names.
// Real session manager, bridge and message processor; the agent is a stand-in.

var test = require("node:test");
var childProcess = require("child_process");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var world = require("./prompt-harness-world");

test.before(function () { return require("../lib/prompt-kinds/codecs").load(); });

var BYPASS = "Claude's own settings start this session in Bypass permissions, which this console does not run. Choose a mode for the session.";
var ROOT_NOTE = "Claude's own settings name Bypass permissions as the default mode, which this console does not run. Take that entry out.";
var ROOT_TEXT = "Claude Code process exited with code 1. stderr: --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";

// What lib/project.js does once the project's defaults can be read.
function defaults(server, project, serverWide) {
  require("../lib/session-settings").refreshSavedDefaults(server.sm, {
    onGetProjectDefaultMode: function () { return { mode: project || null }; },
    onGetServerDefaultMode: function () { return { mode: serverWide || null }; },
  }, "harness");
  server.sm.adoptDefaultMode(server.sm._savedDefaultMode);
}

function init(mode, sessionId) {
  return require("../lib/yoke/adapters/claude")._test_flattenEvent({ type: "system", subtype: "init", session_id: sessionId, permissionMode: mode });
}

function meta(server, session) {
  return JSON.parse(fs.readFileSync(path.join(server.sm.sessionsDir, session.cliSessionId + ".jsonl"), "utf8").split("\n")[0]);
}

// The mode the next start of this session is created with.
async function handedOver(server, session) {
  await server.bridge.startQuery(session, "go", null, null);
  await world.flush();
  var mode = server.queryOptions[server.queryOptions.length - 1].adapterOptions.CLAUDE.permissionMode;
  if (session.queryInstance) session.queryInstance.close();
  if (session.streamPromise) await session.streamPromise;
  return mode;
}

async function restarted(server) {
  var id = server.session.cliSessionId;
  server.shutdown();
  return world.createServer({ home: server.home, cliSessionId: id });
}

async function withWorld(fn) {
  var holder = { server: await world.createServer() };
  try {
    await fn(holder.server, holder);
  } finally {
    holder.server.shutdown();
    world.removeHome(holder.server.home);
  }
}

// An agent that says `events` once go() is called, then waits for its close.
function speaking(server, events, methods) {
  var before = server.queryOptions.length;
  var seen = { closed: false, go: null, get starts() { return server.queryOptions.length - before; } };
  var gate = new Promise(function (resolve) { seen.go = resolve; });
  var real = server.adapter.createQuery;
  server.adapter.createQuery = function (queryOpts) {
    server.adapter.createQuery = real;
    server.queryOptions.push(queryOpts);
    var queue = events.slice(), end = null;
    var closed = new Promise(function (resolve) { end = resolve; });
    function close() { seen.closed = true; end({ done: true }); }
    var handle = { pushMessage: function () {}, endInput: function () {}, close: close, abort: close };
    handle[Symbol.asyncIterator] = function () {
      return { next: function () {
        return gate.then(function () {
          if (!queue.length) return closed;
          var value = queue.shift();
          return value instanceof Error ? Promise.reject(value) : { value: value, done: false };
        });
      } };
    };
    if (methods) Object.assign(handle, methods(close, queryOpts));
    return Promise.resolve(handle);
  };
  return seen;
}

function texts(session, type) {
  return session.history.filter(function (e) { return e.type === type; }).map(function (e) { return e.text; });
}

var UNCHOSEN = [
  { id: "a new session", run: async function (server) {
    defaults(server);
    var made = server.sm.createSessionRaw({});
    made.cliSessionId = "made-" + path.basename(server.home);
    server.sm.saveSessionFile(made);
    assert.equal(meta(server, made).permissionMode, undefined, "nothing stored");
    assert.equal(await handedOver(server, made), undefined, "left out");
  } },
  { id: "loaded again, then resumed from the store", run: async function (server, holder) {
    defaults(server);
    server = holder.server = await restarted(server);
    defaults(server);
    assert.equal(await handedOver(server, server.session), undefined, "loaded");
    var id = server.session.cliSessionId;
    server.sm.sessions.delete(server.session.localId);
    server.sm._savedDefaultMode = "plan";
    var resumed = await require("../lib/session-resume").resumeStoredSession({ sm: server.sm }, id, { activate: false });
    assert.equal(meta(server, resumed).permissionMode, undefined, "a default chosen since does not reach it");
  } },
];

var CHOOSE = {
  "the chip": function (server, c) { server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: "default" }); },
  "apply to running sessions": function (server, c) { server.handlers.handleSessionsMessage(c.ws, { type: "set_project_default_mode", mode: "default", applyToRunning: true }); },
  "the project's default": function (server) { defaults(server, "default"); server.session = server.sm.createSessionRaw({}); },
  "the server's default": function (server) { defaults(server, null, "default"); server.session = server.sm.createSessionRaw({}); },
  "open-session --permission-mode default --settings": function (server) { server.session = server.sm.createSessionRaw({ permissionMode: "default", settingsFile: null }); },
};

var HANDED = Object.keys(CHOOSE).map(function (name) {
  return { id: "a Default chosen by " + name, run: async function (server, holder) {
    defaults(server);
    var c = world.client();
    c.ws._clagenticAuthenticated = true;
    server.connect(c.ws);
    CHOOSE[name](server, c);
    await world.flush();
    var session = server.session;
    if (!session.cliSessionId) session.cliSessionId = "chosen-" + path.basename(server.home);
    server.sm.saveSessionFile(session);
    assert.equal(meta(server, session).modeChosen, true, "the record says so");
    assert.equal(await handedOver(server, session), "default");
    var id = session.cliSessionId;
    server.shutdown();
    server = holder.server = await world.createServer({ home: server.home, cliSessionId: id });
    assert.equal(await handedOver(server, server.session), "default", "after a restart");
  } };
});

// A record as `fields` leave it, loaded after a restart and then resumed from
// the store, under the project's default `project`.
function storedAs(fields, project, handed) {
  return async function (server, holder) {
    var file = path.join(server.sm.sessionsDir, server.session.cliSessionId + ".jsonl");
    var lines = fs.readFileSync(file, "utf8").split("\n");
    lines[0] = JSON.stringify(Object.assign(JSON.parse(lines[0]), fields));
    var id = server.session.cliSessionId;
    server.shutdown();
    fs.writeFileSync(file, lines.join("\n"));
    server = holder.server = await world.createServer({ home: server.home, cliSessionId: id });
    defaults(server, project);
    assert.equal(await handedOver(server, server.session), handed, "loaded");
    server.sm.sessions.delete(server.session.localId);
    fs.writeFileSync(file, lines.join("\n"));
    var resumed = await require("../lib/session-resume").resumeStoredSession({ sm: server.sm }, id, { activate: false });
    assert.equal(resumed.permissionMode || undefined, handed, "resumed");
  };
}

var EARLIER = [
  { stored: "default", project: "plan", handed: undefined },
  { stored: "default", project: "acceptEdits", handed: undefined },
  { stored: "acceptEdits", project: "plan", handed: "acceptEdits" },
  { stored: undefined, project: "plan", handed: "plan" },
  { stored: "bypassPermissions", project: "plan", handed: "default" },
].map(function (row) {
  return { id: "an earlier record that says " + row.stored + " under the project's " + row.project,
    run: storedAs({ permissionMode: row.stored, modeChosen: undefined }, row.project, row.handed) };
}).concat({ id: "a record of this version with no chosen mode", run: async function (server, holder) {
  defaults(server);
  server.sm.saveSessionFile(server.session);
  assert.equal(meta(server, server.session).modeChosen, false, "the record says so");
  await storedAs({}, "plan", undefined)(server, holder);
} });

var NAMED = [
  { id: "the mode Claude names is shown and not stored", run: async function (server, holder) {
    defaults(server);
    var c = world.client();
    server.connect(c.ws);
    server.sdk(init("acceptEdits"));
    var said = c.inbox.filter(function (m) { return m.type === "config_state"; }).pop();
    assert.deepEqual([said.mode, said.modeChosen], ["acceptEdits", false]);
    server.sm.saveSessionFile(server.session);
    assert.equal(meta(server, server.session).permissionMode, undefined);
    server = holder.server = await restarted(server);
    assert.equal(server.sm.sessionConfigState(server.session).mode, null, "none after a restart");
  } },
  { id: "a person's own command in the Plan Claude's settings name is refused", run: async function (server) {
    defaults(server);
    server.sdk(init("plan"));
    var shell = require("../lib/project-user-shell").attachUserShell({
      slug: "harness", cwd: server.home, osUsers: false, sm: server.sm, sdk: server.bridge,
      send: function () {}, sendTo: function () {}, usersModule: null, projectAccess: null,
      opts: { onGetUserShellSettings: function () { return require("../lib/user-shell-settings").readUserShellSettings({}); } },
      getSessionForWs: function () { return server.session; },
    });
    shell.handleUserShellMessage(world.client().ws, { type: "shell", command: "ls" });
    await world.flush();
    var result = server.session.history.filter(function (e) { return e.type === "shell_result"; })[0];
    assert.equal(result.reason, require("../lib/project-user-shell").REASONS.plan.code);
  } },
];

// `round` is what a loop sets on a session before it starts a round.
var LOOPS = [
  { id: "a round with no mode of its own", round: {}, handed: "acceptEdits" },
  { id: "a round under the project's chosen Default", project: "default", round: {}, handed: "acceptEdits" },
  { id: "a round of a loop whose own mode is Default", round: { loopSettings: { permissionMode: "default" } }, handed: "default" },
].map(function (row) {
  return { id: row.id, run: async function (server) {
    defaults(server, row.project);
    var session = server.sm.createSessionRaw({});
    Object.assign(session, { cliSessionId: "loop-" + path.basename(server.home), loop: { active: true }, acceptEditsAfterStart: true }, row.round);
    assert.equal(await handedOver(server, session), row.handed);
  } };
});

var OPENED = [
  { id: "a Default set for sessions opened by command reaches open-session", run: async function (server) {
    defaults(server);
    var project = { cwd: server.home, sm: server.sm, sdk: server.bridge, onProcessingChanged: function () {}, getLinuxUserForSession: function () { return null; } };
    var opened = require("../lib/session-input").createSessionInput({
      getProject: function () { return project; },
      getPermissionSettings: function () { return { openedSessionMode: "default" }; },
    }).openSession({ projectSlug: "harness", prompt: "go" });
    assert.equal((await opened).result, "opened");
    await world.flush();
    assert.equal(server.queryOptions[server.queryOptions.length - 1].adapterOptions.CLAUDE.permissionMode, "default");
    server.sm.sessions.forEach(function (s) { if (s.queryInstance) s.queryInstance.close(); });
  } },
];

var TAKEN = [
  { project: "default", had: null, then: "default" },
  { project: "plan", had: null, then: "plan" },
  { project: "acceptEdits", had: null, then: null },
  { project: null, had: null, then: null },
  { project: null, had: "acceptEdits", then: "default" },
].map(function (row) {
  return { id: "taken over or copied with " + row.had + " under the project's " + row.project, run: async function (server) {
    defaults(server, row.project);
    var session = server.session;
    session.permissionMode = row.had;
    session.reportedMode = "auto";
    var ws = { _clagenticUser: { id: "u1" } };
    require("../lib/session-takeover").createSessionTakeover({
      slug: "harness", sm: server.sm, sdk: server.bridge, clients: new Set(), sendTo: function () {},
      getSessionForWs: function () { return session; }, canViewSession: function () { return true; },
    }).handle(ws, { type: "take_over_session", localId: session.localId, scheduled: [] });
    assert.equal(session.permissionMode || null, row.then);
    assert.equal(session.reportedMode, undefined, "forgotten");
    var copied = require("../lib/permission-mode-policy").lessApproving(row.had, server.sm._savedDefaultMode);
    assert.equal(server.sm.createSessionRaw({ permissionMode: copied }).permissionMode || null, row.then, "a copy");
  } };
});

function send(server, c, type, mode) {
  var msg = type === "chip" ? { type: "set_permission_mode", mode: mode } : { type: "set_project_default_mode", mode: mode, applyToRunning: true };
  server.handlers.handleSessionsMessage(c.ws, msg);
}

function lastConfig(c) {
  return c.inbox.filter(function (m) { return m.type === "config_state"; }).pop();
}

var REFUSAL = Object.assign(new Error("not this one"), { errorClass: "control_request_failed" });

var STARTING = [
  { id: "Default on the chip", picks: ["default"], handed: ["default"], holds: "default" },
  { id: "Default by Apply to running sessions", via: "apply", picks: ["default"], handed: ["default"], holds: "default" },
  { id: "two choices, the last wins", picks: ["plan", "acceptEdits"], handed: ["acceptEdits"], holds: "acceptEdits" },
  { id: "a choice taken back", had: "acceptEdits", picks: ["plan", "acceptEdits"], handed: [], holds: "acceptEdits" },
  { id: "a mode Claude refuses", picks: ["default"], refused: true, handed: ["default"], holds: null },
  { id: "a loop that runs in a mode of its own", loop: "plan", picks: ["default"], handed: [], holds: "default" },
  { id: "Default for the worker of a Linux account", linuxUser: "harness-nobody", picks: ["default"], handed: ["default"], holds: "default" },
].map(function (row) {
  return { id: "chosen while the agent starts: " + row.id, run: async function (server) {
    defaults(server);
    var c = world.client();
    c.ws._clagenticAuthenticated = true; // the admin, for the project's default
    server.connect(c.ws);
    var session = server.session;
    if (row.had) session.permissionMode = row.had;
    if (row.loop) Object.assign(session, { loop: { active: true }, loopSettings: { permissionMode: row.loop } });
    var handed = [], running = !row.linuxUser;
    // The worker has its query only once it has said something.
    var agent = speaking(server, row.linuxUser ? [init("acceptEdits", session.cliSessionId)] : [], function () {
      return {
        setPermissionMode: function (mode) {
          if (!running) return Promise.reject(new Error("no running query"));
          handed.push(mode);
          return row.refused ? Promise.reject(REFUSAL) : Promise.resolve();
        },
        pushMessage: function () { handed.push("message"); },
      };
    });
    var made = server.adapter.createQuery;
    server.adapter.createQuery = function (queryOpts) {
      row.picks.forEach(function (mode) { send(server, c, row.via || "chip", mode); });
      return made(queryOpts);
    };
    await server.bridge.startQuery(session, "go", null, row.linuxUser || null);
    running = true;
    agent.go();
    for (var i = 0; i < 5; i++) await world.flush();
    assert.equal(server.queryOptions[server.queryOptions.length - 1].adapterOptions.CLAUDE.permissionMode, row.loop || row.had, "fixed before the choice");
    var expected = row.linuxUser ? ["message"].concat(row.handed) : row.handed.concat("message");
    assert.deepEqual(handed, expected);
    assert.equal(session.permissionMode || null, row.holds);
    assert.equal(meta(server, session).permissionMode || null, row.holds, "stored");
    if (row.refused) {
      assert.deepEqual(texts(session, "error"), [], "not recorded");
      assert.deepEqual(c.inbox.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.text; }), ["Failed to set permission mode: not this one"]);
      assert.deepEqual([lastConfig(c).mode, lastConfig(c).unavailableModes.default], [null, "not this one"]);
    }
    session.queryInstance.close();
  } };
});

// An agent that answers a switch of mode only when the row does. Closing it
// breaks off what is still unanswered, as the SDK does.
// A `deaf` one breaks nothing off, so an answer can still come afterwards.
function holding(server, events, asked, how) {
  return speaking(server, events, function (close, queryOpts) {
    function end() {
      close();
      if (how && how.deaf) return;
      asked.forEach(function (a) { a.reject(new Error("Query closed before response received")); });
    }
    queryOpts.abortController.signal.addEventListener("abort", end);
    return Object.assign({
      setPermissionMode: function (mode) {
        return new Promise(function (resolve, reject) { asked.push({ mode: mode, resolve: resolve, reject: reject }); });
      },
      close: end,
      abort: end,
    }, how && how.methods);
  });
}

async function settle() {
  for (var i = 0; i < 5; i++) await world.flush();
}

// A stored Accept edits, Default chosen while the start is under way, and two
// pages on the session. The answer to the switch is still out.
async function chosenWhileStarting(server, events) {
  defaults(server);
  var session = server.session, asked = [], pages = [world.client(), world.client()];
  pages.forEach(function (c) { server.connect(c.ws); });
  session.permissionMode = "acceptEdits";
  var agent = holding(server, events || [], asked);
  var made = server.adapter.createQuery;
  server.adapter.createQuery = function (queryOpts) {
    send(server, pages[0], "chip", "default");
    return made(queryOpts);
  };
  session.isProcessing = true;
  await server.bridge.startQuery(session, "go", null, null);
  await settle();
  assert.deepEqual(asked.map(function (a) { return a.mode; }), ["default"]);
  return { session: session, asked: asked, agent: agent, pages: pages };
}

function holds(server, session, mode) {
  assert.equal(session.permissionMode, mode);
  assert.equal(meta(server, session).permissionMode, mode, "stored");
}

var ENDS = [
  { id: "the start fails", events: [new Error("the start failed")], end: function (server, r) {
    r.asked[0].reject(new Error("Query closed before response received"));
  } },
  { id: "Stop is pressed", end: function (server, r) {
    server.handlers.handleSessionsMessage(r.pages[0].ws, { type: "stop" });
  } },
  { id: "the session is ended", end: function (server, r) {
    require("../lib/session-end").endLiveSession({ session: r.session, sm: server.sm, slug: "harness", source: "test", notice: "Ended." });
  } },
].map(function (row) {
  return { id: "a choice stays when the query ends before Claude answered: " + row.id, run: async function (server) {
    var r = await chosenWhileStarting(server, row.events);
    row.end(server, r);
    r.agent.go();
    await r.session.streamPromise;
    await settle();
    holds(server, r.session, "default");
    var failures = r.pages.map(function (c) { return shown(c).filter(function (t) { return /permission mode/.test(t); }); });
    assert.deepEqual(failures, [[], []]);
    assert.equal(await handedOver(server, r.session), "default", "the next turn");
  } };
});

// A running turn in Accept edits, two pages, and `picks` chosen on the chip
// with no answer yet.
async function chosenWhileRunning(server, picks, how) {
  defaults(server);
  var session = server.session, asked = [], pages = [world.client(), world.client()];
  pages.forEach(function (c) { server.connect(c.ws); });
  session.permissionMode = "acceptEdits";
  var agent = holding(server, [], asked, how);
  session.isProcessing = true;
  await server.bridge.startQuery(session, "go", null, null);
  picks.forEach(function (mode) { send(server, pages[0], "chip", mode); });
  await settle();
  pages.forEach(function (c) { c.inbox.length = 0; });
  return { session: session, asked: asked, agent: agent, pages: pages, stream: session.streamPromise };
}

function stop(server, r) {
  server.handlers.handleSessionsMessage(r.pages[0].ws, { type: "stop" });
}

// The end of the first query's stream, also where a newer one has started.
async function queryEnds(r) {
  r.agent.go();
  await r.stream;
  await settle();
}

function told(r) {
  return r.pages.map(function (c) { return lastConfig(c) && lastConfig(c).mode; });
}

var REFUSED_LINE = "Failed to set permission mode: not this one";

var RUNNING = [
  { id: "Stop keeps it", picks: ["default"], holds: "default" },
  { id: "of two the later holds", picks: ["default", "plan"], holds: "plan" },
  { id: "the later one refused, the earlier holds", picks: ["default", "plan"], refused: 1, holds: "default", says: [REFUSED_LINE] },
  { id: "the later one confirmed, the earlier unanswered does not undo it", picks: ["default", "plan"], confirmed: 1, holds: "plan" },
  { id: "refused before the Stop", picks: ["default"], refused: 0, holds: "acceptEdits", says: [REFUSED_LINE] },
  { id: "refused after the Stop is asked", picks: ["default"], deaf: true, refusedLate: 0, holds: "acceptEdits", says: [REFUSED_LINE] },
].map(function (row) {
  return { id: "chosen while a turn runs: " + row.id, run: async function (server) {
    var r = await chosenWhileRunning(server, row.picks, { deaf: row.deaf });
    if (row.refused !== undefined) r.asked[row.refused].reject(REFUSAL);
    if (row.confirmed !== undefined) r.asked[row.confirmed].resolve();
    await settle();
    stop(server, r);
    if (row.refusedLate !== undefined) r.asked[row.refusedLate].reject(REFUSAL);
    await queryEnds(r);
    holds(server, r.session, row.holds);
    assert.deepEqual(told(r), [row.holds, row.holds]);
    assert.deepEqual(shown(r.pages[0]), row.says || []);
    assert.equal(await handedOver(server, r.session), row.holds, "the next turn");
  } };
}).concat([
  { id: "a late answer leaves a choice made while no query runs", run: async function (server) {
    var r = await chosenWhileRunning(server, ["default"], { deaf: true });
    server.bridge.releaseQuery(r.session, "test");
    holds(server, r.session, "default");
    send(server, r.pages[0], "chip", "plan");
    r.asked[0].resolve();
    await queryEnds(r);
    holds(server, r.session, "plan");
  } },
  { id: "a late answer leaves a choice the next query confirmed", run: async function (server) {
    var r = await chosenWhileRunning(server, ["default"], { deaf: true });
    server.bridge.releaseQuery(r.session, "test");
    await queryEnds(r);
    var asked = [];
    holding(server, [], asked);
    await server.bridge.startQuery(r.session, "go", null, null);
    send(server, r.pages[0], "chip", "plan");
    asked[0].resolve();
    await settle();
    r.asked[0].resolve();
    await settle();
    holds(server, r.session, "plan");
    r.session.queryInstance.close();
  } },
  { id: "a waiting message is started in the chosen mode", run: async function (server) {
    var over = false;
    var r = await chosenWhileRunning(server, ["default"], { methods: { acceptsMessages: function () { return !over; }, stopPending: function () { return over; } } });
    stop(server, r);
    over = true;
    server.bridge.pushMessage(r.session, "and this", null, null, "waiting-1");
    var before = server.queryOptions.length;
    await queryEnds(r);
    assert.deepEqual(server.queryOptions.slice(before).map(function (o) { return o.adapterOptions.CLAUDE.permissionMode; }), ["default"]);
    r.session.queryInstance.close();
  } },
  { id: "a switch that breaks off while its query goes on is not stored, and said", run: async function (server) {
    var r = await chosenWhileRunning(server, ["default"]);
    test.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      r.asked[0].reject(new Error("no answer"));
      await settle();
      assert.deepEqual(shown(r.pages[0]), [], "not before the wait is over");
      test.mock.timers.tick(5000);
      await settle();
    } finally {
      test.mock.timers.reset();
    }
    assert.deepEqual(shown(r.pages[0]), ["Failed to set permission mode: no answer. A turn still running keeps its mode."]);
    stop(server, r);
    await queryEnds(r);
    holds(server, r.session, "acceptEdits");
  } },
  { id: "a takeover forgets it", run: async function (server) {
    var r = await chosenWhileRunning(server, ["plan"]);
    takenOver(server, r);
    await queryEnds(r);
    holds(server, r.session, "default");
    assert.deepEqual(shown(r.pages[0]), []);
  } },
]);

function takenOver(server, r) {
  r.session.isProcessing = false;
  require("../lib/session-takeover").createSessionTakeover({
    slug: "harness", sm: server.sm, sdk: server.bridge, clients: new Set(), sendTo: function () {},
    getSessionForWs: function () { return r.session; }, canViewSession: function () { return true; },
  }).handle({ _clagenticUser: { id: "u1" } }, { type: "take_over_session", localId: r.session.localId, scheduled: [] });
}

function leaves(server, r) {
  server.bridge.releaseQuery(r.session, "test");
}

// An answer that comes when the choice's query has already left: `late` is the
// entries refused, confirmed or broken off then, in that order.
var LATE = [
  { id: "refused: back to the mode from before", picks: ["default"], late: [["reject", 0, REFUSAL]], holds: "acceptEdits", says: 1 },
  { id: "the later of two refused: the earlier holds", picks: ["default", "plan"], late: [["reject", 1, REFUSAL]], holds: "default", says: 1 },
  { id: "the earlier of two refused: the later stays", picks: ["default", "plan"], late: [["reject", 0, REFUSAL]], holds: "plan", says: 1 },
  { id: "both refused", picks: ["default", "plan"], late: [["reject", 0, REFUSAL], ["reject", 1, REFUSAL]], holds: "acceptEdits", says: 2 },
  { id: "confirmed", picks: ["default"], late: [["resolve", 0]], holds: "default" },
  { id: "broken off", picks: ["default"], late: [["reject", 0, new Error("closed")]], holds: "default" },
  { id: "refused after a newer choice", picks: ["default"], then: function (server, r) { send(server, r.pages[0], "chip", "plan"); },
    late: [["reject", 0, REFUSAL]], holds: "plan", says: 1 },
  { id: "refused after a newer start", picks: ["default"], then: function (server, r) { return server.startQuery(); },
    late: [["reject", 0, REFUSAL]], holds: "default", says: 1 },
  { id: "refused after a takeover", picks: ["default"], then: takenOver, late: [["reject", 0, REFUSAL]], holds: "default" },
].map(function (row) {
  return { id: "answered after its query left: " + row.id, run: async function (server) {
    var r = await chosenWhileRunning(server, row.picks, { deaf: true });
    leaves(server, r);
    if (row.then) await row.then(server, r);
    r.pages.forEach(function (c) { c.inbox.length = 0; });
    row.late.forEach(function (l) { r.asked[l[1]][l[0]](l[2]); });
    await queryEnds(r);
    holds(server, r.session, row.holds);
    assert.equal(shown(r.pages[0]).filter(function (t) { return t === REFUSED_LINE; }).length, row.says || 0);
    assert.equal(shown(r.pages[0]).length, row.says || 0);
    if (r.session.queryInstance) r.session.queryInstance.close();
  } };
}).concat([
  { id: "a choice handed on at the start, refused after the query left", run: async function (server) {
    var r = await chosenWhileRunning(server, [], { deaf: true });
    leaves(server, r);
    await queryEnds(r);
    var asked = [];
    holding(server, [], asked, { deaf: true });
    var made = server.adapter.createQuery;
    server.adapter.createQuery = function (queryOpts) {
      send(server, r.pages[0], "chip", "default");
      return made(queryOpts);
    };
    await server.bridge.startQuery(r.session, "go", null, null);
    await settle();
    server.bridge.releaseQuery(r.session, "test");
    asked[0].reject(REFUSAL);
    await settle();
    holds(server, r.session, "acceptEdits");
  } },
  { id: "unanswered at a takeover and broken off: nothing is said", run: async function (server) {
    var r = await chosenWhileRunning(server, ["plan"], { deaf: true });
    takenOver(server, r);
    r.pages.forEach(function (c) { c.inbox.length = 0; });
    r.asked[0].reject(new Error("closed"));
    await queryEnds(r);
    holds(server, r.session, "default");
    assert.deepEqual(shown(r.pages[0]), []);
  } },
]);

var PENDING = [
  { id: "a choice not yet answered is what the record and a reloaded page say", run: async function (server, holder) {
    var r = await chosenWhileStarting(server);
    holds(server, r.session, "default");
    var reloaded = world.client();
    server.connect(reloaded.ws);
    assert.equal(reloaded.inbox.filter(function (m) { return m.type === "session_switched"; }).pop().mode, "default");
    server = holder.server = await restarted(server);
    assert.equal(server.sm.sessionConfigState(server.session).mode, "default", "loaded again");
  } },
  { id: "a choice Claude takes is told to every page", run: async function (server) {
    var r = await chosenWhileStarting(server);
    r.pages.forEach(function (c) { c.inbox.length = 0; });
    r.asked[0].resolve();
    await settle();
    assert.deepEqual(r.pages.map(function (c) { return lastConfig(c) && lastConfig(c).mode; }), ["default", "default"]);
    r.session.queryInstance.close();
  } },
  { id: "a refusal takes the choice back to the mode of the start", run: async function (server) {
    var r = await chosenWhileStarting(server);
    r.pages.forEach(function (c) { c.inbox.length = 0; });
    r.asked[0].reject(REFUSAL);
    await settle();
    holds(server, r.session, "acceptEdits");
    r.pages.forEach(function (c) {
      assert.deepEqual([lastConfig(c).mode, lastConfig(c).unavailableModes.default], ["acceptEdits", "not this one"]);
    });
    r.session.queryInstance.close();
  } },
  { id: "a refusal that comes late leaves a newer choice", run: async function (server) {
    var r = await chosenWhileStarting(server);
    send(server, r.pages[0], "chip", "plan");
    r.asked[1].resolve();
    await settle();
    r.asked[0].reject(REFUSAL);
    await settle();
    holds(server, r.session, "plan");
    assert.equal(r.session.unavailableModes.default, "not this one");
    r.session.queryInstance.close();
  } },
];

// The daemon's side of a Linux account's worker, over a stand-in for its
// channel. As the worker does, it refuses a switch before it has its query.
function workerOfAccount(server) {
  var worker = { sent: [], process: null, exitPromise: null, running: false };
  worker.onMessage = function (fn) { worker.handler = fn; };
  worker.send = function (msg) {
    worker.sent.push(msg);
    if (msg.type !== "set_permission_mode" || worker.running) return;
    Promise.resolve().then(function () { worker.handler({ type: "worker_error", error: "no running query", requestId: msg.requestId }); });
  };
  worker.switches = function () { return worker.sent.filter(function (m) { return m.type === "set_permission_mode"; }); };
  worker.init = function () {
    worker.running = true;
    worker.handler({ type: "sdk_event", event: { type: "system", subtype: "init", session_id: server.session.cliSessionId, permissionMode: "acceptEdits" } });
  };
  server.adapter.createQuery = function (queryOpts) {
    server.queryOptions.push(queryOpts);
    if (worker.whileMade) worker.whileMade();
    return Promise.resolve(require("../lib/yoke/adapters/claude")._test_createWorkerQueryHandle(worker, null, null, null));
  };
  return worker;
}

// A Linux account's session whose worker has no init message yet. `picks` are
// chosen once its handle is there, or `early`, while the handle is being made.
async function workerStarting(server, had, picks, early) {
  defaults(server);
  var session = server.session, page = world.client();
  server.connect(page.ws);
  if (had) session.permissionMode = had;
  var worker = workerOfAccount(server);
  function choose() { picks.forEach(function (mode) { send(server, page, "chip", mode); }); }
  if (early) worker.whileMade = choose;
  await server.bridge.startQuery(session, "go", null, "harness-nobody");
  if (!early) choose();
  await settle();
  return { session: session, worker: worker, page: page };
}

function shown(page) {
  return page.inbox.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.text; });
}

var WORKER = [
  { id: "choices before the worker has its query are stored, the last goes over", run: async function (server) {
    var r = await workerStarting(server, null, ["acceptEdits", "default"]);
    assert.deepEqual([r.worker.switches(), shown(r.page)], [[], []]);
    holds(server, r.session, "default");
    r.worker.init();
    await settle();
    assert.deepEqual(r.worker.switches().map(function (m) { return m.mode; }), ["default"]);
    r.session.queryInstance.close();
  } },
].concat([
  { id: "Claude refuses it", answer: { type: "worker_error", error: "not this one", errorClass: "control_request_failed" }, holds: "acceptEdits",
    says: ["Failed to set permission mode: not this one"] },
  { id: "the worker's query ends before the answer", answer: { type: "query_error", error: "worker died" }, holds: "default" },
  { id: "the question breaks off and the query lives on", answer: { type: "worker_error", error: "no answer" }, holds: "default", waits: true,
    says: ["Failed to set permission mode: no answer. A turn still running keeps its mode."] },
].map(function (row) {
  return { id: "a choice handed to a Linux account's worker: " + row.id, run: async function (server) {
    var r = await workerStarting(server, "acceptEdits", ["default"], true);
    r.worker.init();
    await settle();
    if (row.waits) test.mock.timers.enable({ apis: ["setTimeout"] });
    r.worker.handler(Object.assign({ requestId: r.worker.switches()[0].requestId }, row.answer));
    await settle();
    if (row.waits) {
      test.mock.timers.tick(5000);
      await settle();
      test.mock.timers.reset();
    }
    holds(server, r.session, row.holds);
    if (row.says) assert.deepEqual(shown(r.page), row.says);
    if (r.session.queryInstance) r.session.queryInstance.close();
  } };
}));

var WORKER_STOPPED = ["query_done", "query_error"].map(function (end) {
  return { id: "a choice in a running turn of a Linux account's worker is kept at Stop: " + end, run: async function (server) {
    var r = await workerStarting(server, "acceptEdits", []);
    r.worker.init();
    await settle();
    send(server, r.page, "chip", "default");
    await settle();
    r.page.inbox.length = 0;
    server.handlers.handleSessionsMessage(r.page.ws, { type: "stop" });
    r.worker.handler({ type: end, error: "aborted" });
    await r.session.streamPromise;
    await settle();
    holds(server, r.session, "default");
    assert.deepEqual([lastConfig(r.page).mode, shown(r.page)], ["default", []]);
  } };
});

// The worker's query leaves the session while its stream is still read, as at a
// rewind, and the worker answers the switch only then.
var WORKER_LATE = [
  { id: "a late word of an older mode leaves a newer choice", newer: "plan", answer: { type: "permission_mode_changed", mode: "default" }, holds: "plan" },
  { id: "a late refusal takes the kept choice back", answer: { type: "worker_error", error: "not this one", errorClass: "control_request_failed" },
    holds: "acceptEdits", says: ["Failed to set permission mode: not this one"] },
].map(function (row) {
  return { id: "a Linux account's worker: " + row.id, run: async function (server) {
    var r = await workerStarting(server, "acceptEdits", []);
    r.worker.init();
    await settle();
    send(server, r.page, "chip", "default");
    await settle();
    server.bridge.detachQuery(r.session, "test");
    if (row.newer) send(server, r.page, "chip", row.newer);
    r.page.inbox.length = 0;
    r.worker.handler(Object.assign({ requestId: r.worker.switches()[0].requestId }, row.answer));
    await settle();
    r.worker.handler({ type: "query_done" });
    await r.session.streamPromise;
    await settle();
    holds(server, r.session, row.holds);
    assert.deepEqual(shown(r.page), row.says || []);
  } };
});

var SHARED = [
  { id: "a mode chosen", mode: "acceptEdits", holds: "acceptEdits" },
  { id: "a mode the console refuses", mode: "nonsense", holds: null },
  { id: "a mode Claude refuses", mode: "plan", refused: true, holds: null },
].map(function (row) {
  return { id: "both pages of a session are told: " + row.id, run: async function (server) {
    defaults(server);
    var a = world.client(), b = world.client();
    server.connect(a.ws);
    server.connect(b.ws);
    if (row.refused) {
      await server.startQuery();
      server.session.queryInstance.setPermissionMode = function () { return Promise.reject(REFUSAL); };
    }
    b.inbox.length = 0;
    send(server, a, "chip", row.mode);
    await world.flush();
    assert.deepEqual([lastConfig(b) && lastConfig(b).mode, lastConfig(a).mode], [row.holds, row.holds]);
    if (server.session.queryInstance) server.session.queryInstance.close();
  } };
});

// A process of the name of Claude's that runs in the project's folder.
async function otherClaude(cwd) {
  var script = path.join(cwd, "claude");
  fs.writeFileSync(script, "read line\n");
  var other = childProcess.spawn("/bin/sh", [script], { cwd: cwd, stdio: ["pipe", "ignore", "ignore"] });
  await new Promise(function (resolve) { other.once("spawn", resolve); });
  await new Promise(function (resolve) { setTimeout(resolve, 100); });
  return other;
}

var ROOT_FLAG_LINE = ROOT_TEXT.slice(ROOT_TEXT.indexOf("--"));
var EXIT_1 = "Claude Code process exited with code 1";

var STREAM = [
  { id: "as root, from the running stream", message: ROOT_TEXT, note: true },
  { id: "as root beside another Claude, in the message", message: ROOT_TEXT, others: true, note: true },
  { id: "as root beside another Claude, on stderr", message: EXIT_1, stderr: ROOT_FLAG_LINE, others: true, note: true },
  { id: "another failure beside another Claude", message: EXIT_1, others: true, conflict: true },
].map(function (row) {
  return { id: "a stream that fails " + row.id, run: async function (server) {
    defaults(server);
    var other = row.others ? await otherClaude(server.home) : null;
    try {
      var agent = speaking(server, [Object.assign(new Error(row.message), { stderr: row.stderr, exitCode: 1 })]);
      server.session.isProcessing = true;
      await server.bridge.startQuery(server.session, "go", null, null);
      agent.go();
      await server.session.streamPromise;
      var errors = texts(server.session, "error");
      assert.equal(texts(server.session, "process_conflict").length, row.conflict ? 1 : 0);
      if (row.conflict) return assert.deepEqual(errors, []);
      assert.equal(errors.length, 1);
      assert.ok(errors[0].indexOf(ROOT_FLAG_LINE) !== -1 && errors[0].indexOf(ROOT_NOTE) !== -1, errors[0]);
    } finally {
      if (other) other.kill();
    }
  } };
});

// The turn of an unchosen session whose init message names bypassPermissions.
async function refused(server, fresh, methods, more) {
  defaults(server);
  var session = fresh ? server.sm.createSessionRaw({}) : server.session;
  var id = "bypass-" + path.basename(server.home);
  var agent = speaking(server, [init("bypassPermissions", id)].concat(more || [], { yokeType: "text_start", blockId: "b" }, { yokeType: "text_delta", blockId: "b", text: "ran" }), methods);
  server.sm.sendAndRecord(session, { type: "user_message", text: "please" });
  session.isProcessing = true;
  await server.bridge.startQuery(session, "please", null, null);
  var dropped = [];
  server.bridge.pushMessage(session, "and this", null, null, "waiting-1");
  require("../lib/queued-chat").register(session, "waiting-1", { onDelivered: function () {}, onDropped: function (why) { dropped.push(why); } },
    { text: "and this", pastes: [], imageCount: 0 }, session.queryInstance);
  agent.go();
  // A bounded wait: a turn that is not ended must fail the row, not hang the file.
  for (var i = 0; i < 5; i++) await world.flush();
  return { session: session, agent: agent, dropped: dropped };
}

var BACKSTOP = [
  { id: "the turn and its process end, the waiting message is not sent, a chosen mode goes on", run: async function (server) {
    var r = await refused(server);
    assert.deepEqual(texts(r.session, "error"), [BYPASS]);
    assert.deepEqual(texts(r.session, "delta"), [], "nothing after the init message");
    assert.deepEqual([r.agent.closed, r.session.isProcessing, r.agent.starts], [true, false, 1]);
    assert.deepEqual(r.dropped, ["closed"]);
    assert.equal(server.sm.sessionConfigState(r.session).mode, null, "not shown as the session's mode");
    await server.bridge.setPermissionMode(r.session, "default");
    assert.equal(await handedOver(server, r.session), "default");
    assert.deepEqual(texts(r.session, "info").filter(function (t) { return /interrupt|stopped/i.test(t); }), [], "no Stop of a person");
  } },
  { id: "the text of a new session stays in its stored history", run: async function (server) {
    var r = await refused(server, true);
    assert.match(fs.readFileSync(path.join(server.sm.sessionsDir, r.session.cliSessionId + ".jsonl"), "utf8"), /please/);
  } },
];

// An agent whose switch of mode answers as `answer` does, and what it was asked, in order.
function switching(answer, calls, keep, withdrawal) {
  return function (close, queryOpts) {
    if (keep) keep.queryOpts = queryOpts;
    return {
      setPermissionMode: function (mode) { calls.push("switch " + mode); return answer(); },
      cancelQueuedMessage: function (id) { calls.push("withdraw " + id); return (withdrawal || ANSWERS.answered)(); },
      close: function () { calls.push("close"); close(); },
      abort: close,
    };
  };
}

var ANSWERS = {
  "answered": function () { return Promise.resolve(); },
  "refused": function () { return Promise.reject(REFUSAL); },
  "thrown": function () { throw new Error("no transport"); },
  "never answered": function () { return new Promise(function () {}); },
};

// The end of the turn's stream, waited for so long that a turn never ended fails the row.
function ended(session) {
  return Promise.race([session.streamPromise, new Promise(function (resolve) { setTimeout(resolve, 3000).unref(); })]);
}

// `waits`: the turn ends only when the bounded wait of one second is over.
var STAND_DOWN = [
  { switched: "answered" },
  { switched: "refused" },
  { switched: "thrown" },
  { switched: "never answered", waits: true },
  { switched: "answered", withdrawn: "never answered", waits: true },
].map(function (row) {
  var id = "asked to ask before the turn ends: " + row.switched + (row.withdrawn ? ", the withdrawal " + row.withdrawn : "");
  return { id: id, run: async function (server) {
    var calls = [], since = Date.now();
    var r = await refused(server, false, switching(ANSWERS[row.switched], calls, null, ANSWERS[row.withdrawn]));
    await ended(r.session);
    var took = Date.now() - since;
    assert.equal(took < 950, !row.waits, "ended after " + took + " ms");
    assert.deepEqual(calls, ["switch default", "withdraw waiting-1", "close"]);
    assert.deepEqual([texts(r.session, "error"), r.dropped, r.session.isProcessing], [[BYPASS], ["closed"], false]);
    assert.equal(r.session.permissionMode || null, null, "no choice of anybody");
    assert.equal(meta(server, r.session).modeChosen, false);
  } };
}).concat([
  { id: "nothing else of the stream is handled while the switch is awaited, the worker's report of it included", run: async function (server) {
    var release, calls = [];
    var r = await refused(server, false, switching(function () { return new Promise(function (resolve) { release = resolve; }); }, calls),
      [{ type: "_worker_meta", subtype: "permission_mode_changed", data: { mode: "default" } }]);
    assert.deepEqual([calls.indexOf("close"), r.session.isProcessing, texts(r.session, "delta"), texts(r.session, "error")], [-1, true, [], []]);
    release();
    await ended(r.session);
    assert.deepEqual([texts(r.session, "delta"), r.session.permissionMode || null, meta(server, r.session).modeChosen], [[], null, false]);
  } },
  { id: "a tool Claude still asks for is approved by nothing", run: async function (server) {
    var keep = {};
    var r = await refused(server, false, switching(ANSWERS.answered, [], keep));
    await ended(r.session);
    r.session.allowedTools = { Bash: true };
    var asks = [["Read", { file_path: "x" }], ["Bash", { command: "touch x" }]];
    for (var loop of [null, { active: true, approveTools: true }]) {
      r.session.loop = loop;
      for (var ask of asks) {
        var answer = await Promise.race([keep.queryOpts.canUseTool(ask[0], ask[1], { toolUseID: "late", signal: new AbortController().signal }), world.flush()]);
        assert.equal(answer && answer.behavior, "deny", ask[0] + " " + JSON.stringify(loop));
      }
    }
    assert.deepEqual(server.heldPromptIds(), [], "no card");
  } },
]);

var AS_ROOT = [
  { says: ROOT_TEXT, note: true },
  { says: "Claude Code process exited with code 1", note: false },
].map(function (row) {
  return { id: "a start that fails saying: " + row.says, run: async function (server) {
    defaults(server);
    server.adapter.createQuery = function () { return Promise.reject(new Error(row.says)); };
    var outcome = await server.bridge.startQuery(server.session, "go", null, null);
    var error = texts(server.session, "error").pop();
    assert.equal(error.indexOf(ROOT_NOTE) !== -1, row.note, error);
    assert.deepEqual(outcome.refused, { text: error, failed: true, retryable: true }, "the caller hears what the session shows");
  } };
});

[].concat(UNCHOSEN, HANDED, OPENED, EARLIER, NAMED, LOOPS, TAKEN, STARTING, ENDS, RUNNING, LATE, PENDING, WORKER, WORKER_STOPPED, WORKER_LATE, SHARED, STREAM, AS_ROOT, BACKSTOP, STAND_DOWN).forEach(function (row) {
  test(row.id, function () { return withWorld(row.run); });
});
