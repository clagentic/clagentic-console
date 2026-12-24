"use strict";
// Codex sessions through the real server, project context and SDK bridge, and
// the real Codex adapter over a recording stand-in for the app-server process:
//   - the model list the project shows everyone is read in the environment no
//     session adds to, never in a session's own;
//   - a rewind of a Codex session forks its thread before the target and moves
//     the session to the fork: the source thread is never changed, so no turn
//     another writer appends is lost (the same stand-in stores threads, shared by
//     every server as Codex's own store is, so a second environment's server and
//     an outside writer can append to the thread a session rewinds).

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

// The Codex adapter takes its app-server class when it is loaded: swap in a
// recording one before anything loads it.
var codexAppServerModule = require("../lib/yoke/codex-app-server");
var RealCodexAppServer = codexAppServerModule.CodexAppServer;
var appServers = [];

// Codex's thread store as the app-server protocol exposes it: threads of turn
// ids, shared by every server. thread/revert is modelled as the schema states
// it: it replaces the history with the prefix before one turn and takes no
// expected state, so a later turn goes with the rest.
var threadStore = { threads: {}, nextFork: 1, forkMode: "keep", pageSize: 2, refuseLifecycle: false };
function seedThread(id, turnIds, name) {
  threadStore.threads[id] = { turns: turnIds.slice(), name: name || null };
}
function turnsOf(id) { return threadStore.threads[id].turns.slice(); }
function appendTurn(id, turnId) { threadStore.threads[id].turns.push(turnId); }
// A thread as the app-server's thread/list and thread/read describe it, times in seconds.
function describedThread(id) {
  var thread = threadStore.threads[id];
  return Object.assign({ id: id, name: thread.name }, thread.described || {});
}
// The server's answer to a call it refuses: a JSON-RPC error carries a code.
function refusal(message) {
  return Object.assign(new Error(message), { rpcCode: -32600 });
}
function storeAnswer(method, params) {
  var thread = threadStore.threads[params.threadId];
  if (method === "thread/read") {
    if (!thread) return Promise.reject(refusal("thread not found"));
    var shown = describedThread(params.threadId);
    if (!thread.hidesTurns) shown.turns = thread.turns.map(function (id) { return { id: id }; });
    return Promise.resolve({ thread: shown });
  }
  // The store pages by threadStore.pageSize whatever limit is asked, as a server may.
  if (method === "thread/list") {
    var ids = Object.keys(threadStore.threads).filter(function (id) {
      var t = threadStore.threads[id];
      return !t.archived && !t.deleted && (!params.cwd || (t.described && t.described.cwd === params.cwd));
    });
    var start = params.cursor ? Number(params.cursor) : 0;
    var page = ids.slice(start, start + threadStore.pageSize);
    return Promise.resolve({ data: page.map(describedThread), nextCursor: start + page.length < ids.length ? String(start + page.length) : null });
  }
  if (method === "thread/archive" || method === "thread/unarchive" || method === "thread/delete") {
    if (!thread) return Promise.reject(refusal("thread not found"));
    if (threadStore.refuseLifecycle) return Promise.reject(refusal("the store refused " + method));
    if (method === "thread/delete") thread.deleted = true;
    else thread.archived = method === "thread/archive";
    return Promise.resolve({});
  }
  if (method === "thread/fork") {
    if (!thread) return Promise.reject(new Error("thread not found"));
    var through = thread.turns.length;
    if (params.lastTurnId) {
      var at = thread.turns.indexOf(params.lastTurnId);
      if (at < 0) return Promise.reject(new Error("turn not found"));
      through = at + 1;
    }
    // The answer waits for what the row lets happen meanwhile.
    var meanwhile = threadStore.onFork ? threadStore.onFork() : null;
    var id = threadStore.forkId || "fork-" + threadStore.nextFork++;
    var copied = thread.turns.slice(0, through);
    // How a server may number a fork's turns, and where it says so.
    var mode = threadStore.forkMode;
    if (mode !== "keep") copied = copied.map(function (_, i) { return id + "-turn-" + i; });
    seedThread(id, copied, null);
    threadStore.threads[id].hidesTurns = mode === "renumber-none";
    var inResponse = mode === "keep" || mode === "renumber";
    return Promise.resolve(meanwhile).then(function () {
      return { thread: inResponse ? { id: id, turns: copied.map(function (t) { return { id: t }; }) } : { id: id } };
    });
  }
  if (method === "thread/resume") return Promise.resolve({ thread: { id: params.threadId } });
  if (method === "thread/revert") {
    thread.turns = thread.turns.slice(0, thread.turns.indexOf(params.beforeTurnId));
    return Promise.resolve({ thread: { id: params.threadId } });
  }
  if (method === "thread/name/set") {
    thread.name = params.name;
    return Promise.resolve({});
  }
  // Not a protocol method: another writer of the thread, through this server.
  if (method === "test/append") {
    appendTurn(params.threadId, params.turnId);
    return Promise.resolve({});
  }
  return null;
}

function FakeAppServer(executablePath, opts) {
  this.opts = opts || {};
  this.started = false;
  this.proc = null;
  this.calls = [];
  this._eventHandlers = [];
  this.eventHandler = null;
  this.serverLevelListener = null;
  appServers.push(this);
}
// What the app-server says on its own reaches the adapter the way the client
// routes it.
FakeAppServer.prototype.says = function (method, params) {
  RealCodexAppServer.prototype._dispatchEvent.call(this, { method: method, params: params });
};
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () { this.started = false; };
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.send = function (method, params) {
  this.calls.push({ method: method, params: params });
  if (method === "model/list") {
    var tag = this.opts.env && this.opts.env.MODEL_TAG;
    var model = tag ? "gpt-" + tag : "gpt-test";
    return Promise.resolve({ data: [{ model: model, displayName: model, isDefault: true }] });
  }
  if (method === "skills/list") return Promise.resolve({ data: [] });
  var answered = storeAnswer(method, params || {});
  if (answered) return answered;
  return Promise.resolve({});
};
["addEventHandler", "removeEventHandler", "updateHandlerThreadId"].forEach(function (name) {
  FakeAppServer.prototype[name] = RealCodexAppServer.prototype[name];
});
codexAppServerModule.CodexAppServer = FakeAppServer;

var harness = require("./access-harness");
var { createEnvSettings } = require("../lib/daemon-env-settings");

var config = { sharedEnv: "", projects: [{ slug: "alpha" }] };
var envSettings = createEnvSettings({
  getConfig: function () { return config; },
  saveConfig: function () {},
});

var server = null;
var alpha = null;
var ownerWs = null;
var codexAdapter = null;
var adaptersOfProject = null;

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function until(predicate, label) {
  for (var i = 0; i < 100; i++) {
    if (predicate()) return;
    await sleep(50);
  }
  throw new Error("timed out waiting for " + label);
}

function callsOf(appServer, method) {
  return appServer.calls.filter(function (c) { return c.method === method; });
}

function modelValues(models) {
  return (models || []).map(function (m) { return typeof m === "string" ? m : m.value; });
}

// A Codex session of the project's owner with two turns of local history and a
// thread of those two turns (t1, t2) behind it. Each turn has a user message and
// a reply, both naming the turn; `named: false` is a session recorded before turn
// ids were kept.
// `filler` lengthens the first reply by that many entries.
function sessionWithTwoTurns(threadId, named, filler) {
  var session = alpha.sm.createSessionRaw({ ownerId: server.people.owner.id });
  session.vendor = "codex";
  session.cliSessionId = threadId;
  var turn = function (id) { return named === false ? {} : { turnId: id }; };
  session.history = [
    { type: "user_message", text: "first" },
    Object.assign({ type: "message_uuid", uuid: "u1", messageType: "user" }, turn("t1")),
    { type: "delta", text: "answer one" },
    Object.assign({ type: "message_uuid", uuid: "a1", messageType: "assistant" }, turn("t1")),
    { type: "user_message", text: "second" },
    Object.assign({ type: "message_uuid", uuid: "u2", messageType: "user" }, turn("t2")),
    { type: "delta", text: "answer two" },
    Object.assign({ type: "message_uuid", uuid: "a2", messageType: "assistant" }, turn("t2")),
  ];
  var more = filler || 0;
  for (var i = 0; i < more; i++) session.history.splice(3, 0, { type: "delta", text: "and on" });
  session.messageUUIDs = [
    Object.assign({ uuid: "u1", type: "user", historyIndex: 1 }, turn("t1")),
    Object.assign({ uuid: "a1", type: "assistant", historyIndex: 3 + more }, turn("t1")),
    Object.assign({ uuid: "u2", type: "user", historyIndex: 5 + more }, turn("t2")),
    Object.assign({ uuid: "a2", type: "assistant", historyIndex: 7 + more }, turn("t2")),
  ];
  seedThread(threadId, ["t1", "t2"]);
  // A rewind reads the full history back from the session's file.
  alpha.sm.saveSessionFile(session);
  return session;
}

function sentSince(before) {
  var sent = [];
  appServers.forEach(function (s, i) {
    s.calls.slice(before[i] || 0).forEach(function (c) { sent.push(c.method); });
  });
  return sent;
}
function callCounts() { return appServers.map(function (s) { return s.calls.length; }); }

// A rewind records its own completion in the history it leaves.
function conversationOf(entries) {
  return entries.filter(function (e) { return e.type !== "rewind_complete"; });
}

// The files of the session manager's directory that hold one local session.
function sessionFilesOf(localId) {
  alpha.sm.flushSessionBuffer(alpha.sm.sessions.get(localId));
  return fs.readdirSync(alpha.sm.sessionsDir).filter(function (f) { return f.endsWith(".jsonl"); }).map(function (f) {
    var lines = fs.readFileSync(path.join(alpha.sm.sessionsDir, f), "utf8").trim().split("\n");
    return { file: f, meta: JSON.parse(lines[0]), entries: lines.slice(1).map(function (l) { return JSON.parse(l); }) };
  }).filter(function (f) { return f.meta.localId === localId; });
}

async function rewind(session, uuid) {
  ownerWs.inbox.length = 0;
  ownerWs.send({ type: "switch_session", id: session.localId });
  await ownerWs.waitFor(function (m) { return m.type === "session_switched"; });
  ownerWs.inbox.length = 0;
  ownerWs.send({ type: "rewind_execute", uuid: uuid, mode: "chat" });
  return ownerWs.waitFor(function (m) { return m.type === "rewind_complete" || m.type === "rewind_error"; });
}

// Leaves the session idle with its query still listening, as after a turn that
// has just ended, and answers with the app-server it listens to.
async function listening(session) {
  var threadId = session.cliSessionId;
  var agent = null;
  await alpha.sdk.startQuery(session, "go", null, null);
  await until(function () {
    agent = appServers.find(function (s) {
      return s.calls.some(function (c) { return c.method === "turn/start" && c.params.threadId === threadId; });
    });
    return agent;
  }, "the turn to be sent");
  agent.says("turn/completed", { threadId: threadId, turn: { id: "t3", status: "completed" } });
  await until(function () {
    return !session.isProcessing && !session.streamTurnOpen && session.history.some(function (e) { return e.type === "done"; });
  }, "the turn to end");
  return agent;
}

// Has the app-server send the notices and waits until the session recorded them.
async function notify(agent, session, notices) {
  var recorded = 0;
  var send = alpha.sm.sendAndRecord;
  alpha.sm.sendAndRecord = function (target, entry) {
    if (target === session && entry.type === "diagnostic") recorded++;
    return send.apply(this, arguments);
  };
  try {
    notices.forEach(function (notice) { agent.says(notice[0], notice[1]); });
    await until(function () { return recorded === notices.length; }, "the notices to be recorded");
  } finally {
    alpha.sm.sendAndRecord = send;
  }
}

function runTurnMeanwhile(session, threadId) {
  alpha.sdk.processSDKMessage(session, { yokeType: "turn_start", uuid: "u-mid", messageType: "user", turnId: "t-mid" });
  alpha.sdk.processSDKMessage(session, { yokeType: "result", uuid: "a-mid", messageType: "assistant", turnId: "t-mid", cost: null, duration: null, usage: null, sessionId: threadId });
}

var DEPRECATION = ["deprecationNotice", { summary: "Full-history hydration is deprecated for paginated threads" }];
var WARNING = ["warning", { message: "a warning of the agent" }];
var CONFIG_WARNING = ["configWarning", { summary: "a configuration warning", details: "its details" }];

test.before(async function () {
  server = await harness.start({
    users: [{ key: "owner", username: "owner", role: "admin" }, { key: "member", username: "member" }],
    projects: [{ slug: "alpha", ownerKey: "owner", allowedKeys: ["member"] }],
    serverOpts: envSettings,
    beforeServer: function () {
      var yoke = require("../lib/yoke");
      yoke.createAdapters = function (opts) {
        codexAdapter = yoke.createAdapter({ vendor: "codex", cwd: opts.cwd, slug: opts.slug });
        adaptersOfProject = { codex: codexAdapter };
        return { adapters: adaptersOfProject, auth: { codex: true } };
      };
    },
  });
  server.relay.forEachProject(function (ctx, slug) {
    if (slug === "alpha") alpha = ctx;
  });
  ownerWs = await server.connect("alpha", "owner");
  assert.equal(ownerWs.ok, true);
  // The first connection warms the adapters up, in the environment no session adds to.
  await until(function () { return appServers.length > 0 && alpha.sm.modelsByVendor && alpha.sm.modelsByVendor.codex; }, "the warmup");

  ownerWs.send({ type: "set_project_env", envrc: "export MODEL_TAG=owner" });
  var saved = await ownerWs.waitFor(function (m) { return m.type === "set_project_env_result"; });
  assert.equal(saved.ok, true, saved.error);
});

// Which thread a fork names and where it is cut; the config a fork also carries
// is the subject of the session-browser tests.
function cutOf(call) {
  var params = Object.assign({}, call.params);
  delete params.config;
  return params;
}

test.after(async function () {
  if (server) await server.stop();
});

test("a session's own environment does not decide the model list the project shows everyone", async function () {
  assert.deepEqual(modelValues(alpha.sm.modelsByVendor.codex), ["gpt-test"], "the warmup list is the no-session environment's");
  // As when the list was never filled: the next session to start fills it.
  delete alpha.sm.modelsByVendor.codex;

  var session = sessionWithTwoTurns("thread-models");
  await alpha.sdk.startQuery(session, "go", null, null);

  var ownersServer = appServers.filter(function (s) { return s.opts.env && s.opts.env.MODEL_TAG === "owner"; })[0];
  assert.ok(ownersServer, "the owner's session runs on a server with the owner's variables");
  assert.deepEqual(modelValues(alpha.sm.modelsByVendor.codex), ["gpt-test"],
    "the shared list was filled from the no-session environment, not from the owner's endpoint");

  if (session.queryInstance) session.queryInstance.close();
  if (session.streamPromise) await session.streamPromise;
});

function serverOutsideEnvironment() {
  return appServers.filter(function (s) { return !(s.opts.env && s.opts.env.MODEL_TAG === "owner"); })[0];
}

// The demonstrated failure: the way a rewind used to be done, which read the
// turn list and then reverted before the target. The app-server's revert takes
// no expected state, so a turn another writer appends between the two calls goes
// with the turns the user chose to drop.
test("the old revert approach loses a turn another writer appended between its read and its revert", async function () {
  seedThread("thread-old-approach", ["t1", "t2"]);
  var appServer = serverOutsideEnvironment();

  var read = await appServer.send("thread/read", { threadId: "thread-old-approach" });
  var turns = read.thread.turns.map(function (t) { return t.id; });
  await appServer.send("test/append", { threadId: "thread-old-approach", turnId: "t3-by-another-writer" });
  await appServer.send("thread/revert", { threadId: "thread-old-approach", beforeTurnId: turns[1] });

  assert.deepEqual(turnsOf("thread-old-approach"), ["t1"], "t2 was asked for; t3-by-another-writer was lost with it");
});

// Rewind to the second message (u2, turn t2) of a session with turns t1 and t2,
// through the real rewind_execute handler, whoever else writes to the thread.
[
  { name: "A: one server, one session", appendBefore: null, appendAfter: null, expectSource: ["t1", "t2"] },
  { name: "B: a second session on the same thread appended before", appendBefore: function (id) {
    var other = alpha.sm.createSessionRaw({ ownerId: server.people.owner.id });
    other.vendor = "codex";
    other.cliSessionId = id;
    appendTurn(id, "t3-second-session");
  }, appendAfter: null, expectSource: ["t1", "t2", "t3-second-session"] },
  { name: "C: a server of another environment appended before", appendBefore: function (id) {
    return serverOutsideEnvironment().send("test/append", { threadId: id, turnId: "t3-other-environment" });
  }, appendAfter: null, expectSource: ["t1", "t2", "t3-other-environment"] },
  { name: "E: an outside writer (the Codex CLI) appends after the fork", appendBefore: null, appendAfter: function (id) {
    return serverOutsideEnvironment().send("test/append", { threadId: id, turnId: "t3-outside-writer" });
  }, expectSource: ["t1", "t2", "t3-outside-writer"] },
  { name: "D: a turn is running", appendBefore: function (id, session) { session.isProcessing = true; },
    refused: /A turn is running/, noServerCall: true, expectSource: ["t1", "t2"] },
  { name: "D: a turn runs and completes while the fork runs, and is not lost from the session", appendBefore: function (id, session) {
    threadStore.onFork = function () { runTurnMeanwhile(session, id); };
  }, refused: /ran in this session while the thread was being rewound/, midFork: true, expectSource: ["t1", "t2"] },
  { name: "a message whose turn is not named", named: false, refused: /cannot be cut there/, noServerCall: true, expectSource: ["t1", "t2"] },
  { name: "the first message: a new thread, nothing resumed", target: "u1", firstMessage: true, expectSource: ["t1", "t2"] },
  { name: "a deprecation notice arrives while the fork runs", notices: [DEPRECATION], expectSource: ["t1", "t2"] },
  { name: "a warning arrives while the fork runs", notices: [WARNING], expectSource: ["t1", "t2"] },
  { name: "a configuration warning arrives while the fork runs", notices: [CONFIG_WARNING], expectSource: ["t1", "t2"] },
  { name: "several notices arrive while the fork runs", notices: [DEPRECATION, WARNING, CONFIG_WARNING], expectSource: ["t1", "t2"] },
  { name: "a notice in a session longer than the history kept in memory", filler: 1200, notices: [DEPRECATION], expectSource: ["t1", "t2"] },
  { name: "D: a notice, and a turn that runs and completes while the fork runs", notices: [DEPRECATION], turnMeanwhile: true,
    refused: /ran in this session while the thread was being rewound/, midFork: true, expectSource: ["t1", "t2"] },
  { name: "D: more notices than the history kept in memory holds, so what ran cannot be looked at", notices: new Array(1001).fill(DEPRECATION),
    refused: /ran in this session while the thread was being rewound/, headTrimmed: true, expectSource: ["t1", "t2"] },
  { name: "D: a turn is still open when the fork comes back", appendBefore: function (id, session) {
    threadStore.onFork = function () { session.isProcessing = true; };
  }, refused: /ran in this session while the thread was being rewound/, expectSource: ["t1", "t2"] },
].forEach(function (row, n) {
  test("a rewind forks before the target and leaves the source thread whole: " + row.name, async function () {
    var threadId = "thread-rewind-" + n;
    var session = sessionWithTwoTurns(threadId, row.named, row.filler);
    // A second page on the session, another person's.
    var watcher = await server.connect("alpha", "member");
    // Past what a new connection is sent by itself.
    await harness.settle(150);
    watcher.inbox.length = 0;
    watcher.send({ type: "switch_session", id: session.localId });
    await watcher.waitFor(function (m) { return m.type === "history_done"; });
    watcher.inbox.length = 0;
    var before = callCounts();
    if (row.appendBefore) await row.appendBefore(threadId, session);
    if (row.notices) {
      var agent = await listening(session);
      threadStore.onFork = async function () {
        await notify(agent, session, row.notices);
        if (row.turnMeanwhile) runTurnMeanwhile(session, threadId);
      };
    }

    var outcome = await rewind(session, row.target || "u2");
    session.isProcessing = false;
    threadStore.onFork = null;
    await harness.settle(150);
    var redrawn = watcher.inbox.filter(function (m) { return m.type === "session_switched"; });
    assert.deepEqual(redrawn.map(function (m) { return m.redraw; }), row.refused ? [] : [true], "only a rewind that happened redraws the other page");
    if (!row.refused) {
      var replayed = function (page) {
        // The last replay: the switch before the rewind may still be arriving.
        var types = page.inbox.map(function (m) { return m.type; });
        return page.inbox.slice(types.lastIndexOf("history_meta") + 1, types.lastIndexOf("history_done"));
      };
      assert.deepEqual(replayed(watcher), replayed(ownerWs), "the same shortened history");
      assert.equal(watcher.inbox.filter(function (m) { return m.type === "rewind_complete"; }).length, 1);
    }
    watcher.ws.close();

    if (row.refused) {
      assert.equal(outcome.type, "rewind_error");
      assert.match(outcome.text, row.refused);
      if (row.noServerCall) assert.deepEqual(sentSince(before), [], "the server was sent nothing");
      assert.equal(session.cliSessionId, threadId, "the session stays on its thread");
      assert.deepEqual(turnsOf(threadId), row.expectSource, "the source thread is untouched");
      // The turn that left a row's query listening has an entry of its own.
      var kept = session.messageUUIDs.map(function (m) { return m.uuid; }).filter(function (uuid) { return !/^codex-/.test(uuid); });
      if (row.midFork) assert.deepEqual(kept, ["u1", "a1", "u2", "a2", "u-mid", "a-mid"], "the turn that ran meanwhile is still in the session");
      else if (row.headTrimmed) assert.equal(sessionFilesOf(session.localId)[0].entries[0].text, "first", "the history is whole");
      else assert.equal(session.history.length, 8, "no entry was dropped");
      return;
    }
    assert.equal(outcome.type, "rewind_complete", outcome.text);
    if (row.firstMessage) {
      assert.equal(session.cliSessionId, null, "no thread: the old one is not resumed");
      assert.equal(conversationOf(session.history).length, 0);
      assert.deepEqual(sentSince(before).filter(function (m) { return /^thread\//.test(m); }), [], "no thread call for the rewind itself");
      assert.deepEqual(turnsOf(threadId), row.expectSource, "the old thread is left as it was");
      assert.deepEqual(sessionFilesOf(session.localId), [], "no file names the old thread any more");

      await alpha.sdk.startQuery(session, "again", null, null);
      await until(function () { return sentSince(before).indexOf("thread/start") !== -1; }, "the new thread to be started");
      assert.equal(sentSince(before).indexOf("thread/resume"), -1, "never a resume of the old thread");
      if (session.queryInstance) session.queryInstance.close();
      if (session.streamPromise) await session.streamPromise;
      return;
    }
    if (row.appendAfter) await row.appendAfter(threadId);

    var sent = sentSince(before);
    assert.deepEqual(sent.filter(function (m) { return /^thread\/(rollback|revert)$/.test(m); }), [], "neither thread/rollback nor thread/revert is sent");
    var forks = [];
    appServers.forEach(function (s, i) { forks = forks.concat(s.calls.slice(before[i] || 0).filter(function (c) { return c.method === "thread/fork"; })); });
    assert.deepEqual(forks.map(cutOf), [{ threadId: threadId, lastTurnId: "t1" }], "forked through the last turn before the target, named by id");

    assert.deepEqual(turnsOf(threadId), row.expectSource, "every turn of the source thread is still there");
    assert.match(session.cliSessionId, /^fork-/, "the session moved to the fork");
    assert.deepEqual(turnsOf(session.cliSessionId), ["t1"], "the fork holds the turns before the target");
    // A long history is held whole by the file only.
    var cut = conversationOf(row.filler ? sessionFilesOf(session.localId)[0].entries : session.history);
    assert.equal(cut.length, 4 + (row.filler || 0), "the local history is cut before the target's message");
    assert.equal(cut[0].text, "first", "from its first entry");
    assert.deepEqual(session.messageUUIDs.map(function (m) { return m.uuid; }), ["u1", "a1"]);
    assert.equal(session.lastRewindUuid, null, "no Claude resume point is kept");
  });
});

test("a rewound session is one session on the new thread after a reload, with the trimmed history", async function () {
  var session = sessionWithTwoTurns("thread-reload");
  session.title = "reload-probe";
  alpha.sm.saveSessionFile(session);
  assert.equal(sessionFilesOf(session.localId).length, 1);

  var outcome = await rewind(session, "u2");
  assert.equal(outcome.type, "rewind_complete", outcome.text);

  var files = sessionFilesOf(session.localId);
  assert.equal(files.length, 1, "one file for the session, not the old one beside the new one");
  assert.equal(files[0].meta.cliSessionId, session.cliSessionId);
  assert.equal(files[0].file, session.cliSessionId + ".jsonl");
  assert.equal(conversationOf(files[0].entries).length, 4, "the trimmed history");

  var reloaded = require("../lib/sessions").createSessionManager({
    cwd: alpha.cwd, send: function () {}, sendTo: function () {}, sendEach: function () {},
  });
  var matching = [];
  reloaded.sessions.forEach(function (s) { if (s.title === "reload-probe") matching.push(s); });
  assert.equal(matching.length, 1, "the reload finds the session once");
  assert.equal(matching[0].cliSessionId, session.cliSessionId, "on the new thread");
  reloaded.loadSessionHistory(matching[0]);
  assert.equal(conversationOf(matching[0].history).length, 4, "with the trimmed history");
});

// A fork at a message copies the thread through that message's turn, the
// history it shows is the same, and the copy is seen by whom the session is.
[
  { name: "the reply of the first turn", uuid: "a1", lastTurnId: "t1", shown: 4 },
  { name: "the second message", uuid: "u2", lastTurnId: "t2", shown: 8 },
  { name: "a private session", uuid: "u2", lastTurnId: "t2", shown: 8, visibility: "private" },
  // A legacy entry without a turn id says nothing about where the turn ends.
  { name: "an entry after the target names no turn: refused, nothing forked", uuid: "u2", unnamedEntry: "a2", refused: /cannot be cut there/ },
].forEach(function (row, n) {
  test("a fork at a message is cut at that message's turn: " + row.name, async function () {
    var session = sessionWithTwoTurns("thread-fork-" + n);
    seedThread("thread-fork-" + n, ["t1", "t2"], "the source name");
    if (row.visibility) {
      session.sessionVisibility = row.visibility;
      alpha.sm.saveSessionFile(session);
    }
    if (row.unnamedEntry) {
      session.history.forEach(function (r) { if (r.uuid === row.unnamedEntry) delete r.turnId; });
      session.messageUUIDs.forEach(function (m) { if (m.uuid === row.unnamedEntry) delete m.turnId; });
      session._historyPersistedLength = 0; // the edit is in place: have the save write the history
      alpha.sm.saveSessionFile(session);
    }
    ownerWs.inbox.length = 0;
    ownerWs.send({ type: "switch_session", id: session.localId });
    await ownerWs.waitFor(function (m) { return m.type === "session_switched"; });
    ownerWs.inbox.length = 0;
    var before = callCounts();
    ownerWs.send({ type: "fork_session", uuid: row.uuid });
    var done = await ownerWs.waitFor(function (m) { return m.type === "fork_complete" || m.type === "error"; });
    if (row.refused) {
      assert.equal(done.type, "error");
      assert.match(done.text, row.refused);
      assert.deepEqual(sentSince(before), [], "no thread was forked");
      return;
    }
    assert.equal(done.type, "fork_complete", done.text);

    var forks = [];
    appServers.forEach(function (s, i) { forks = forks.concat(s.calls.slice(before[i] || 0).filter(function (c) { return c.method === "thread/fork"; })); });
    assert.deepEqual(forks.map(cutOf), [{ threadId: "thread-fork-" + n, lastTurnId: row.lastTurnId }]);
    var forked = alpha.sm.sessions.get(done.sessionId);
    assert.equal(forked.history.length, row.shown, "the copied history ends where the thread was cut");
    assert.equal(forked.sessionVisibility, row.visibility || "shared");
    var againWs = await server.connect("alpha", "owner");
    againWs.send({ type: "switch_session", id: forked.localId });
    await againWs.waitFor(function (m) { return m.type === "session_switched" && m.id === forked.localId; });
    againWs.ws.close();
    var memberWs = await server.connect("alpha", "member");
    var list = await memberWs.waitFor(function (m) { return m.type === "session_list"; });
    var listed = list.sessions.some(function (s) { return s.id === forked.localId; });
    assert.equal(listed, row.visibility !== "private", "what another member is shown");
    memberWs.ws.close();
    assert.deepEqual(turnsOf(forked.cliSessionId), ["t1", "t2"].slice(0, row.lastTurnId === "t1" ? 1 : 2));
    assert.equal(threadStore.threads[forked.cliSessionId].name, "the source name", "the fork carries the source thread's name");
    assert.deepEqual(turnsOf("thread-fork-" + n), ["t1", "t2"], "the source thread is whole");
    assert.deepEqual(forked.messageUUIDs.map(function (m) { return m.turnId; }), row.lastTurnId === "t1" ? ["t1", "t1"] : ["t1", "t1", "t2", "t2"], "the turn ids survive the copy");
  });
});

// An agent names a fork with an id the shared check refuses. A Claude fork is
// made by a stand-in; the Codex rows go through the thread store.
[
  { name: "a Codex fork is refused and makes no session", vendor: "codex", ask: "fork" },
  { name: "a Claude fork is refused and makes no session", vendor: "claude", ask: "fork" },
  { name: "a Codex rewind fails and the session stays on its thread", vendor: "codex", ask: "rewind" },
  { name: "a Codex rewind onto another session's thread fails the same way", vendor: "codex", ask: "rewind", held: "thread-of-another" },
].forEach(function (row, n) {
  test("a new thread's id that does not pass is not used: " + row.name, async function () {
    var threadId = "thread-unsafe-" + n;
    var session = sessionWithTwoTurns(threadId);
    session.vendor = row.vendor;
    alpha.sm.saveSessionFile(session);
    if (row.held) {
      var other = sessionWithTwoTurns(row.held);
      other.vendor = row.vendor;
      alpha.sm.saveSessionFile(other);
    }
    var history = session.history.length;
    var sessions = alpha.sm.sessions.size;
    var done;
    threadStore.forkId = row.held || "../outside";
    if (row.vendor === "claude") adaptersOfProject.claude = { vendor: "claude", forkSession: function () { return Promise.resolve({ sessionId: "../outside" }); } };
    try {
      if (row.ask === "rewind") {
        done = await rewind(session, "u2");
      } else {
        ownerWs.inbox.length = 0;
        ownerWs.send({ type: "switch_session", id: session.localId });
        await ownerWs.waitFor(function (m) { return m.type === "session_switched"; });
        ownerWs.inbox.length = 0;
        ownerWs.send({ type: "fork_session", uuid: "u2" });
        done = await ownerWs.waitFor(function (m) { return m.type === "fork_complete" || m.type === "error"; });
      }
    } finally {
      delete threadStore.forkId;
      delete adaptersOfProject.claude;
    }
    var refused = row.held ? /^Rewind failed: Another session of this project uses that conversation/
      : row.ask === "rewind" ? /^Rewind failed: unsafe session id/ : /^Fork failed: unsafe session id/;
    assert.match(done.text, refused);
    assert.equal(alpha.sm.sessions.size, sessions, "no session was made");
    assert.equal(session.cliSessionId, threadId);
    assert.equal(session.history.length, history, "the conversation is whole");
    var files = sessionFilesOf(session.localId);
    assert.deepEqual(files.map(function (f) { return f.file; }), [threadId + ".jsonl"]);
  });
});

// A session's history is bounded in the heap but whole on disk. A rewind or a
// fork that leaves more entries than the heap cap must still write all of them:
// a reload from disk yields every kept entry, not the heap's tail.
function longHistorySession(vendor, threadId) {
  var filler = alpha.sm.HISTORY_INMEM_MAX + 200;
  var session = alpha.sm.createSessionRaw({ ownerId: server.people.owner.id });
  session.vendor = vendor;
  session.cliSessionId = threadId;
  // A thread that numbers its turns names them on the messages.
  var turn = function (id) { return vendor === "codex" ? { turnId: id } : {}; };
  session.history = [{ type: "user_message", text: "first" }, Object.assign({ type: "message_uuid", uuid: "u1", messageType: "user" }, turn("t1"))];
  for (var i = 0; i < filler; i++) session.history.push({ type: "delta", text: "d" + i });
  session.history.push({ type: "user_message", text: "second" }, Object.assign({ type: "message_uuid", uuid: "u2", messageType: "user" }, turn("t2")), { type: "delta", text: "tail" });
  session.messageUUIDs = [
    Object.assign({ uuid: "u1", type: "user", historyIndex: 1 }, turn("t1")),
    Object.assign({ uuid: "u2", type: "user", historyIndex: filler + 3 }, turn("t2")),
  ];
  if (vendor === "codex") seedThread(threadId, ["t1", "t2"]);
  alpha.sm.saveSessionFile(session);
  return { session: session, kept: filler + 2 };
}

test("a Claude rewind to a point over the heap cap leaves every kept entry on disk", async function () {
  // Claude is a stand-in the rewind never calls: a chat rewind restores no files.
  adaptersOfProject.claude = { vendor: "claude" };
  var built = longHistorySession("claude", "claude-long-rewind");
  assert.ok(built.kept > alpha.sm.HISTORY_INMEM_MAX, "the kept history is longer than the heap holds");

  var outcome;
  try {
    outcome = await rewind(built.session, "u2");
  } finally {
    delete adaptersOfProject.claude;
  }
  assert.equal(outcome.type, "rewind_complete", outcome.text);

  var files = sessionFilesOf(built.session.localId);
  assert.equal(files.length, 1);
  assert.equal(conversationOf(files[0].entries).length, built.kept, "the file holds the whole kept history, not the heap tail");
});

test("a fork at a point over the heap cap writes the whole copied history to the new session's file", async function () {
  var built = longHistorySession("codex", "thread-long-fork");
  var total = built.session.history.length;
  ownerWs.inbox.length = 0;
  ownerWs.send({ type: "switch_session", id: built.session.localId });
  await ownerWs.waitFor(function (m) { return m.type === "session_switched"; });
  ownerWs.inbox.length = 0;
  ownerWs.send({ type: "fork_session", uuid: "u2" });
  var done = await ownerWs.waitFor(function (m) { return m.type === "fork_complete" || m.type === "error"; });
  assert.equal(done.type, "fork_complete", done.text);

  var files = sessionFilesOf(done.sessionId);
  assert.equal(files.length, 1);
  assert.equal(files[0].entries.length, total, "the file holds every copied entry, not the heap tail");
  assert.ok(files[0].entries.length > alpha.sm.HISTORY_INMEM_MAX);
});

// A fork may number its turns afresh. The kept messages are re-mapped onto the
// new thread's ids (from the fork response, else a read of the new thread), so a
// second rewind cuts the right turn; with no ids anywhere the stored ones stay
// and the app-server refuses the unknown turn, changing nothing.
function addThirdTurn(session) {
  var base = session.history.length;
  session.history.push(
    { type: "user_message", text: "third" },
    { type: "message_uuid", uuid: "u3", messageType: "user", turnId: "t3" },
    { type: "delta", text: "answer three" },
    { type: "message_uuid", uuid: "a3", messageType: "assistant", turnId: "t3" });
  session.messageUUIDs.push(
    { uuid: "u3", type: "user", historyIndex: base + 1, turnId: "t3" },
    { uuid: "a3", type: "assistant", historyIndex: base + 3, turnId: "t3" });
  appendTurn(session.cliSessionId, "t3");
  alpha.sm.saveSessionFile(session);
  return session;
}

[
  { name: "the fork response names its turns", mode: "renumber", second: "cut" },
  { name: "only a read of the new thread names its turns", mode: "renumber-read", second: "cut" },
  { name: "nothing names the new turns: the second rewind is refused", mode: "renumber-none", second: "refused" },
].forEach(function (row, n) {
  test("a fork that renumbers turns: " + row.name, async function () {
    threadStore.forkMode = row.mode;
    try {
      var session = addThirdTurn(sessionWithTwoTurns("thread-renumber-" + n));
      session.title = "renumber-probe-" + n;
      alpha.sm.saveSessionFile(session);

      var first = await rewind(session, "u3");
      assert.equal(first.type, "rewind_complete", first.text);
      var fork1 = session.cliSessionId;
      var before = callCounts();
      var turnIdsOfKept = function (s) { return s.messageUUIDs.map(function (m) { return m.turnId; }); };

      if (row.second === "cut") {
        assert.deepEqual(turnIdsOfKept(session), [fork1 + "-turn-0", fork1 + "-turn-0", fork1 + "-turn-1", fork1 + "-turn-1"], "the kept messages name the fork's turns");

        var reloaded = require("../lib/sessions").createSessionManager({
          cwd: alpha.cwd, send: function () {}, sendTo: function () {}, sendEach: function () {},
        });
        var found = [];
        reloaded.sessions.forEach(function (s) { if (s.title === "renumber-probe-" + n) found.push(s); });
        assert.equal(found.length, 1);
        reloaded.loadSessionHistory(found[0]);
        assert.deepEqual(turnIdsOfKept(found[0]), turnIdsOfKept(session), "the re-mapped ids survive a reload");

        var second = await rewind(session, "u2");
        assert.equal(second.type, "rewind_complete", second.text);
        var forks = [];
        appServers.forEach(function (s, i) { forks = forks.concat(s.calls.slice(before[i] || 0).filter(function (c) { return c.method === "thread/fork"; })); });
        assert.deepEqual(forks.map(cutOf), [{ threadId: fork1, lastTurnId: fork1 + "-turn-0" }], "cut at the first turn of the thread it was made on");
        assert.equal(turnsOf(session.cliSessionId).length, 1);
        assert.deepEqual(session.messageUUIDs.map(function (m) { return m.uuid; }), ["u1", "a1"]);
      } else {
        assert.deepEqual(turnIdsOfKept(session), ["t1", "t1", "t2", "t2"], "nothing to re-map onto: the stored ids are kept");
        var refused = await rewind(session, "u2");
        assert.equal(refused.type, "rewind_error");
        assert.match(refused.text, /turn not found/);
        assert.equal(session.cliSessionId, fork1, "nothing changed");
        assert.equal(conversationOf(session.history).length, 8);
      }
    } finally {
      threadStore.forkMode = "keep";
    }
  });
});

// --- Listing, info, rename, archive and delete of Codex threads ---

var LISTING_DIR = "/listing-project";
function seedListed(id, described) {
  seedThread(id, [], described.name || null);
  threadStore.threads[id].described = Object.assign({ cwd: LISTING_DIR }, described);
}
// What a caller states: its directory and its environment (null: none).
function callerOpts() { return { dir: LISTING_DIR, runtimeEnv: null }; }
function callsSince(method, before) {
  var found = [];
  appServers.forEach(function (s, i) { found = found.concat(s.calls.slice(before[i] || 0).filter(function (c) { return c.method === method; })); });
  return found;
}

test("listSessions follows the cursor over every page and maps each thread to the row the other agents list", async function () {
  for (var n = 1; n <= 5; n++) {
    seedListed("list-" + n, {
      preview: "first prompt " + n, createdAt: 1000 + n, updatedAt: 2000 + n,
      gitInfo: n === 1 ? { branch: "main" } : null, name: n === 2 ? "named two" : null, source: "appServer",
    });
  }
  var before = callCounts();
  var rows = await codexAdapter.listSessions(callerOpts());

  assert.deepEqual(rows.map(function (r) { return r.sessionId; }), ["list-1", "list-2", "list-3", "list-4", "list-5"], "every page, in order");
  assert.deepEqual(rows[0], { sessionId: "list-1", summary: "first prompt 1", firstPrompt: "first prompt 1", createdAt: 1001000, lastModified: 2001000, gitBranch: "main" });
  assert.deepEqual(rows[1], { sessionId: "list-2", summary: "named two", firstPrompt: "first prompt 2", createdAt: 1002000, lastModified: 2002000, gitBranch: null, customTitle: "named two" });

  var asked = callsSince("thread/list", before).map(function (c) { return c.params; });
  assert.deepEqual(asked.map(function (p) { return p.cursor || null; }), [null, "2", "4"], "the cursor is followed until the server sends none");
  assert.ok(asked.every(function (p) { return p.cwd === LISTING_DIR; }), "only this project's directory");
  assert.ok(asked.every(function (p) { return p.sourceKinds.indexOf("appServer") !== -1; }), "the threads the console's own app-server starts are listed");
});

test("getSessionInfo reads the thread without its turns, answers null for an unknown thread, and refuses a caller with no environment", async function () {
  var before = callCounts();
  var info = await codexAdapter.getSessionInfo("list-2", callerOpts());
  assert.equal(info.summary, "named two");
  assert.equal(info.customTitle, "named two");
  assert.deepEqual(callsSince("thread/read", before).map(function (c) { return c.params; }), [{ threadId: "list-2", includeTurns: false }]);
  assert.equal(await codexAdapter.getSessionInfo("no-such-thread", callerOpts()), null);
  await assert.rejects(codexAdapter.getSessionInfo("list-2", { dir: LISTING_DIR }), /needs runtimeEnv/);
  await assert.rejects(codexAdapter.listSessions({ dir: LISTING_DIR }), /needs runtimeEnv/);
});

test("rename, archive, unarchive and delete reach the thread, and a refusal rejects with the thread unchanged", async function () {
  await codexAdapter.renameSession("list-1", "Renamed here", callerOpts());
  assert.equal(threadStore.threads["list-1"].name, "Renamed here");

  await codexAdapter.archiveSession("list-3", callerOpts());
  assert.equal(threadStore.threads["list-3"].archived, true);
  var listed = (await codexAdapter.listSessions(callerOpts())).map(function (r) { return r.sessionId; });
  assert.equal(listed.indexOf("list-3"), -1, "an archived thread is not listed");
  await codexAdapter.unarchiveSession("list-3", callerOpts());
  assert.equal(threadStore.threads["list-3"].archived, false);

  threadStore.refuseLifecycle = true;
  try {
    await assert.rejects(codexAdapter.archiveSession("list-3", callerOpts()), /refused thread\/archive/);
    await assert.rejects(codexAdapter.deleteSession("list-3", callerOpts()), /refused thread\/delete/);
  } finally {
    threadStore.refuseLifecycle = false;
  }
  assert.equal(threadStore.threads["list-3"].archived, false);
  assert.notEqual(threadStore.threads["list-3"].deleted, true);
  await codexAdapter.deleteSession("list-3", callerOpts());
  assert.equal(threadStore.threads["list-3"].deleted, true);
});

// The operator's actions through the real handler: the agent's own call runs on
// the server of the session's own environment, and the console follows it.
function sessionListEntry(msg, id) {
  return msg.sessions.filter(function (s) { return s.id === id; })[0];
}

test("a rename in the sidebar sets the thread's name through the session's own environment, and the console title changes", async function () {
  var session = sessionWithTwoTurns("thread-ui-rename");
  ownerWs.inbox.length = 0;
  var before = callCounts();
  ownerWs.send({ type: "rename_session", id: session.localId, title: "Operator name" });
  await until(function () { return callsSince("thread/name/set", before).length > 0; }, "the thread to be renamed");

  assert.equal(session.title, "Operator name");
  assert.equal(session.titleManuallySet, true);
  assert.equal(threadStore.threads["thread-ui-rename"].name, "Operator name");
  var sent = [];
  appServers.forEach(function (s, i) { s.calls.slice(before[i] || 0).forEach(function (c) { if (c.method === "thread/name/set") sent.push(s); }); });
  assert.ok(sent[0].opts.env && sent[0].opts.env.MODEL_TAG === "owner", "sent on the server of the session's own environment");
});

test("archiving a Codex session archives the thread first, keeps the session file and flags the session; unarchiving restores it", async function () {
  var session = sessionWithTwoTurns("thread-ui-archive");
  ownerWs.inbox.length = 0;
  ownerWs.send({ type: "archive_session", id: session.localId });
  var archivedList = await ownerWs.waitFor(function (m) { return m.type === "session_list" && sessionListEntry(m, session.localId) && sessionListEntry(m, session.localId).archived === true; });
  assert.equal(sessionListEntry(archivedList, session.localId).archived, true);
  assert.equal(threadStore.threads["thread-ui-archive"].archived, true, "the vendor call ran");
  assert.equal(sessionFilesOf(session.localId)[0].meta.archived, true, "the session file is kept and carries the flag");

  ownerWs.inbox.length = 0;
  ownerWs.send({ type: "unarchive_session", id: session.localId });
  await ownerWs.waitFor(function (m) { return m.type === "session_list" && sessionListEntry(m, session.localId) && sessionListEntry(m, session.localId).archived === false; });
  assert.equal(threadStore.threads["thread-ui-archive"].archived, false);
  assert.equal(sessionFilesOf(session.localId)[0].meta.archived, undefined);
});

test("when the thread cannot be archived the client is told and the console's state is unchanged", async function () {
  var session = sessionWithTwoTurns("thread-ui-archive-refused");
  threadStore.refuseLifecycle = true;
  try {
    ownerWs.inbox.length = 0;
    ownerWs.send({ type: "archive_session", id: session.localId });
    var failure = await ownerWs.waitFor(function (m) { return m.type === "error"; });
    assert.match(failure.text, /Could not archive this session.*refused thread\/archive/);
    assert.equal(!!session.archived, false);
    assert.equal(sessionFilesOf(session.localId)[0].meta.archived, undefined);
  } finally {
    threadStore.refuseLifecycle = false;
  }
});

test("a rewind of an archived Codex session archives the thread it moves to; when that is refused nothing changes", async function () {
  var refused = sessionWithTwoTurns("thread-archived-rewind-refused");
  refused.archived = true;
  alpha.sm.saveSessionFile(refused);
  threadStore.refuseLifecycle = true;
  try {
    var failure = await rewind(refused, "u2");
    assert.equal(failure.type, "rewind_error");
    assert.match(failure.text, /refused thread\/archive/);
    assert.equal(refused.cliSessionId, "thread-archived-rewind-refused", "the session stays on its thread");
  } finally {
    threadStore.refuseLifecycle = false;
  }

  var session = sessionWithTwoTurns("thread-archived-rewind");
  session.archived = true;
  alpha.sm.saveSessionFile(session);
  var before = callCounts();
  var done = await rewind(session, "u2");
  assert.equal(done.type, "rewind_complete", done.text);
  assert.notEqual(session.cliSessionId, "thread-archived-rewind");
  assert.deepEqual(callsSince("thread/archive", before).map(function (c) { return c.params.threadId; }), [session.cliSessionId], "the new thread is archived, not the old one");
  assert.equal(threadStore.threads[session.cliSessionId].archived, true);
  assert.equal(!!threadStore.threads["thread-archived-rewind"].archived, false);
  assert.equal(session.archived, true);
});

test("deleting with the agent's own session as well deletes the thread first; a refusal keeps the session; plain delete keeps the thread", async function () {
  var refused = sessionWithTwoTurns("thread-ui-delete-refused");
  threadStore.refuseLifecycle = true;
  try {
    ownerWs.inbox.length = 0;
    ownerWs.send({ type: "delete_session", id: refused.localId, deleteVendorSession: true });
    var failure = await ownerWs.waitFor(function (m) { return m.type === "error"; });
    assert.match(failure.text, /Could not delete this session in its agent, so nothing was deleted/);
    assert.ok(alpha.sm.sessions.has(refused.localId), "the console session is kept");
  } finally {
    threadStore.refuseLifecycle = false;
  }

  var both = sessionWithTwoTurns("thread-ui-delete-both");
  ownerWs.send({ type: "delete_session", id: both.localId, deleteVendorSession: true });
  await until(function () { return !alpha.sm.sessions.has(both.localId); }, "the console session to be deleted");
  assert.equal(threadStore.threads["thread-ui-delete-both"].deleted, true);

  var plain = sessionWithTwoTurns("thread-ui-delete-plain");
  ownerWs.send({ type: "delete_session", id: plain.localId });
  await until(function () { return !alpha.sm.sessions.has(plain.localId); }, "the console session to be deleted");
  assert.notEqual(threadStore.threads["thread-ui-delete-plain"].deleted, true, "the vendor thread is kept unless the operator opts in");
});
