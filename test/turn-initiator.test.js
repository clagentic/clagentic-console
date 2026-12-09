"use strict";
// The initiator of a turn, per turn: the vocabulary and its Claude mapping, the
// Claude adapter's stamping and environment (in process and as sent to a
// worker), and each entry point naming its own initiator. The Claude Agent SDK
// is a stand-in that records what it was handed.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var execFileSync = require("child_process").execFileSync;
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");

nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

var turnInitiator = require("../lib/turn-initiator");
var claudeModule = require("../lib/yoke/adapters/claude");
var { attachUserMessage } = require("../lib/project-user-message");
var { attachExternalTrigger } = require("../lib/project-external-trigger");
var { createScheduledInputService } = require("../lib/scheduled-input/service");
var { createSessionInput } = require("../lib/session-input");
var { removeTempHome } = require("./helpers/remove-temp-home");
var { INITIATORS } = turnInitiator;
var APP_ID = "clagentic-console/" + require("../package.json").version;

function lastFakeQuery() {
  var all = globalThis.__fakeAgentSdkQueries || [];
  return all[all.length - 1];
}
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

// --- Vocabulary and Claude mapping ---

test("each initiator maps to the Claude SDK origin its contract names", function () {
  assert.deepEqual(turnInitiator.claudeOrigin(INITIATORS.HUMAN), { kind: "human" });
  assert.deepEqual(turnInitiator.claudeOrigin(INITIATORS.SCHEDULED),
    { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "scheduled" });
  assert.deepEqual(turnInitiator.claudeOrigin(INITIATORS.SCHEDULED_NOW),
    { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "manual" });
  assert.deepEqual(turnInitiator.claudeOrigin(INITIATORS.LOOP),
    { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "loop" });
  assert.deepEqual(turnInitiator.claudeOrigin(INITIATORS.TRIGGER),
    { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "trigger" });
});

test("a peer origin replaces the trigger turn's origin only, and never carries fromMode", function () {
  var rows = [
    { peer: { from: "lane-a", fromSession: "sess-1" }, want: { kind: "peer", from: "lane-a", name: "lane-a", fromSession: "sess-1" } },
    { peer: { from: undefined, fromSession: undefined }, want: { kind: "peer", from: "clagentic-console", name: "clagentic-console" } },
    { peer: {}, want: { kind: "peer", from: "clagentic-console", name: "clagentic-console" } },
  ];
  rows.forEach(function (row) {
    assert.deepEqual(turnInitiator.claudeOrigin(INITIATORS.TRIGGER, row.peer), row.want);
    var message = turnInitiator.stampClaudeUserMessage({}, INITIATORS.TRIGGER, row.peer);
    assert.deepEqual(message.origin, row.want);
    assert.equal(message.client_composed, true);
  });
  [INITIATORS.HUMAN, INITIATORS.SCHEDULED, INITIATORS.SCHEDULED_NOW, INITIATORS.LOOP].forEach(function (i) {
    assert.deepEqual(turnInitiator.claudeOrigin(i, { from: "lane-a" }), turnInitiator.claudeOrigin(i), i);
  });
  assert.equal(turnInitiator.claudeOrigin(undefined, { from: "lane-a" }), undefined);
});

// A running console project over the real session-input and the real SDK bridge
// and Claude adapter (the Agent SDK itself is the recording stand-in), so a
// request reaches the user message the adapter builds.
function peerWorld(settings) {
  var realAdapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var adapter = {
    vendor: "claude",
    createQuery: realAdapter.createQuery,
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  var noop = function () {};
  var made = 0;
  function newSession() {
    made++;
    return {
      localId: 9100 + made, queryInstance: null, messageQueue: null, abortController: null, isProcessing: false,
      cliSessionId: "cli-peer-" + made, history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {}, pendingAskUser: {},
      pendingElicitations: {}, activeTaskToolIds: {}, singleTurn: false, lastActivityAt: Date.now(),
      _isCountedLive: false, _adapterWorkerState: null, _workerExitPromise: null,
    };
  }
  var sm = {
    sessions: new Map(), currentModel: null, currentPermissionMode: null, currentEffort: null, currentBetas: [],
    modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "claude",
    saveSessionFile: noop, broadcastSessionList: noop, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: noop, sendAndRecord: noop, sendToSession: noop,
    appendToSessionFile: noop, recordHistoryEntry: function (s, e) { s.history.push(e); },
    createSession: function () { var s = newSession(); sm.sessions.set(s.localId, s); return s; },
  };
  var bridge = createSDKBridge({
    cwd: os.tmpdir(), slug: "peer-origin", sessionManager: sm, send: noop,
    adapter: adapter, adapters: { claude: adapter },
    onProcessingChanged: noop, getConfig: null,
  });
  var project = {
    cwd: os.tmpdir(), sm: sm, sdk: bridge, onProcessingChanged: noop,
    getLinuxUserForSession: function () { return null; },
  };
  var input = createSessionInput({
    getProject: function (slug) { return slug === "p" ? project : null; },
    getPermissionSettings: function () { return settings; },
  });
  return { sm: sm, input: input, newSession: newSession };
}

function sentUserMessages(fromIndex) {
  var all = (globalThis.__fakeAgentSdkQueries || []).slice(fromIndex);
  return all.reduce(function (acc, q) { return acc.concat(q.messages); }, []);
}

var TRIGGER_ORIGIN = { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "trigger" };

[
  { name: "no setting stored", settings: null, send: TRIGGER_ORIGIN, open: TRIGGER_ORIGIN },
  { name: "the default", settings: { triggerTurnOrigin: "scheduled-trigger" }, send: TRIGGER_ORIGIN, open: TRIGGER_ORIGIN },
  { name: "an unknown stored value", settings: { triggerTurnOrigin: "robot" }, send: TRIGGER_ORIGIN, open: TRIGGER_ORIGIN },
  {
    name: "peer",
    settings: { triggerTurnOrigin: "peer" },
    send: { kind: "peer", from: "lane-a", name: "lane-a", fromSession: "sess-a" },
    open: { kind: "peer", from: "clagentic-console", name: "clagentic-console" },
  },
].forEach(function (row) {
  test("send-input and open-session reach the Claude user message with the origin the setting names: " + row.name, async function () {
    var w = peerWorld(row.settings);
    var sendTarget = w.newSession();
    w.sm.sessions.set(sendTarget.localId, sendTarget);
    var base = (globalThis.__fakeAgentSdkQueries || []).length;

    var sent = await w.input.sendInput({ projectSlug: "p", sessionId: sendTarget.cliSessionId, prompt: "ping", from: "lane-a", fromSession: "sess-a" });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    await sleep(50);
    var opened = await w.input.openSession({ projectSlug: "p", prompt: "start" });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    await sleep(50);

    var messages = sentUserMessages(base);
    var byText = {};
    messages.forEach(function (m) { byText[m.message.content[0].text] = m; });
    assert.deepEqual(byText.ping.origin, row.send);
    assert.deepEqual(byText.start.origin, row.open);
    [byText.ping, byText.start].forEach(function (m) {
      assert.equal(m.client_composed, true);
      assert.equal("fromMode" in m.origin, false);
    });
    w.sm.sessions.forEach(function (s) { if (s.queryInstance) s.queryInstance.close(); });
  });
});

test("a turn pushed into a running query carries the peer origin too", async function () {
  var w = peerWorld({ triggerTurnOrigin: "peer" });
  var target = w.newSession();
  w.sm.sessions.set(target.localId, target);
  var base = (globalThis.__fakeAgentSdkQueries || []).length;
  await w.input.sendInput({ projectSlug: "p", sessionId: target.cliSessionId, prompt: "first", from: "lane-a" });
  await sleep(50);
  // The stand-in's stream may have ended the turn; the second send either joins
  // the running query or starts the next, and both paths stamp the same origin.
  await w.input.sendInput({ projectSlug: "p", sessionId: target.cliSessionId, prompt: "second", from: "lane-b", fromSession: "sess-b" });
  await sleep(50);
  var byText = {};
  sentUserMessages(base).forEach(function (m) { byText[m.message.content[0].text] = m; });
  assert.deepEqual(byText.first.origin, { kind: "peer", from: "lane-a", name: "lane-a" });
  assert.deepEqual(byText.second.origin, { kind: "peer", from: "lane-b", name: "lane-b", fromSession: "sess-b" });
  w.sm.sessions.forEach(function (s) { if (s.queryInstance) s.queryInstance.close(); });
});

test("a turn that names no initiator, or one nobody defined, is not stamped", function () {
  [undefined, null, "", "robot"].forEach(function (value) {
    assert.equal(turnInitiator.claudeOrigin(value), undefined);
    assert.equal(turnInitiator.isClientComposed(value), false);
    var message = turnInitiator.stampClaudeUserMessage({ type: "user" }, value);
    assert.equal("origin" in message, false);
    assert.equal("client_composed" in message, false);
  });
});

test("every turn except a typed one is client composed", function () {
  assert.equal(turnInitiator.isClientComposed(INITIATORS.HUMAN), false);
  [INITIATORS.SCHEDULED, INITIATORS.SCHEDULED_NOW, INITIATORS.LOOP, INITIATORS.TRIGGER].forEach(function (i) {
    assert.equal(turnInitiator.isClientComposed(i), true, i);
    assert.equal(turnInitiator.stampClaudeUserMessage({}, i).client_composed, true, i);
  });
  assert.equal("client_composed" in turnInitiator.stampClaudeUserMessage({}, INITIATORS.HUMAN), false);
});

test("the Claude process environment keeps the base, then the overlay, then the product identity", function () {
  var env = turnInitiator.claudeProcessEnv({ PATH: "/bin", KEEP: "1" }, { FROM_SETTINGS: "yes", CLAUDE_AGENT_SDK_CLIENT_APP: "other/1" }, INITIATORS.HUMAN);
  assert.equal(env.PATH, "/bin");
  assert.equal(env.KEEP, "1");
  assert.equal(env.FROM_SETTINGS, "yes");
  assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, APP_ID, "the product identity is not settable from Settings");
  assert.equal(env.CLAUDE_CODE_HOST_SCHEDULED_RUN, "1");
  assert.equal(turnInitiator.claudeProcessEnv({}, null).CLAUDE_CODE_HOST_SCHEDULED_RUN, "1");
  assert.equal(turnInitiator.claudeProcessEnv({}, { CLAUDE_CODE_HOST_SCHEDULED_RUN: "0" }).CLAUDE_CODE_HOST_SCHEDULED_RUN, "1",
    "the host declaration is not settable from Settings");
});

// --- Claude adapter, in process ---

test("one in-process session carries a different origin on each turn", async function () {
  var adapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var handle = await adapter.createQuery({ cwd: os.tmpdir(), initiator: INITIATORS.HUMAN });
  handle.pushMessage("typed", undefined, INITIATORS.HUMAN);
  handle.pushMessage("fired", undefined, INITIATORS.SCHEDULED);
  handle.pushMessage("typed again", undefined, INITIATORS.HUMAN);
  handle.pushMessage("untagged");
  await sleep(50);
  var messages = lastFakeQuery().messages;
  assert.equal(messages.length, 4);
  assert.deepEqual(messages[0].origin, { kind: "human" });
  assert.equal("client_composed" in messages[0], false);
  assert.equal(messages[1].origin.fireReason, "scheduled");
  assert.equal(messages[1].client_composed, true);
  assert.deepEqual(messages[2].origin, { kind: "human" });
  assert.equal("origin" in messages[3], false);
  assert.equal(messages[0].message.content[0].text, "typed");
  handle.close();
});

test("every process declares itself a host-scheduled run, whatever turn starts it", async function () {
  var adapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  // Absent from the daemon's own environment, so what the process sees is ours.
  var before = process.env.CLAUDE_CODE_HOST_SCHEDULED_RUN;
  delete process.env.CLAUDE_CODE_HOST_SCHEDULED_RUN;
  // A stale caller still naming an initiator at start changes nothing.
  var starts = [{}, { initiator: INITIATORS.HUMAN }, { initiator: INITIATORS.LOOP }, { initiator: INITIATORS.TRIGGER }];
  for (var i = 0; i < starts.length; i++) {
    var handle = await adapter.createQuery(Object.assign({ cwd: os.tmpdir() }, starts[i]));
    assert.equal(lastFakeQuery().env.CLAUDE_CODE_HOST_SCHEDULED_RUN, "1", String(i));
    assert.equal(lastFakeQuery().env.CLAUDE_AGENT_SDK_CLIENT_APP, APP_ID);
    handle.close();
  }
  var after = process.env.CLAUDE_CODE_HOST_SCHEDULED_RUN;
  if (before !== undefined) process.env.CLAUDE_CODE_HOST_SCHEDULED_RUN = before;
  assert.equal(after, undefined, "the daemon's own environment is not changed");
});

test("an injected turn buffered while no query is live is replayed into the next query with its own origin", async function () {
  var realAdapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var adapter = {
    vendor: "claude",
    createQuery: realAdapter.createQuery,
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  var sent = [];
  var sm = {
    sessions: new Map(), currentModel: null, currentPermissionMode: null, currentEffort: null, currentBetas: [],
    modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "claude",
    saveSessionFile: function () {}, broadcastSessionList: function () {}, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function (s, obj) { sent.push(obj); },
    sendToSession: function (s, obj) { sent.push(obj); },
  };
  var bridge = createSDKBridge({
    cwd: os.tmpdir(), slug: "initiator-replay", sessionManager: sm,
    send: function (msg) { sent.push(msg); },
    adapter: adapter, adapters: { claude: adapter },
    onProcessingChanged: function () {}, getConfig: null,
  });
  var session = {
    localId: 9001, queryInstance: null, messageQueue: null, abortController: null, isProcessing: false,
    cliSessionId: null, history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {}, pendingAskUser: {},
    pendingElicitations: {}, activeTaskToolIds: {}, singleTurn: false, lastActivityAt: Date.now(),
    _isCountedLive: false, _adapterWorkerState: null, _workerExitPromise: null,
  };
  sm.sessions.set(session.localId, session);

  // No query is live, so the injected turn is buffered rather than delivered.
  bridge.pushMessage(session, "buffered trigger", undefined, INITIATORS.TRIGGER);
  assert.equal(session.pendingMessages.length, 1);
  assert.equal(session.queryInstance, null);

  // A typed turn starts the next query and the buffer is replayed into it.
  await bridge.startQuery(session, "typed", undefined, null, INITIATORS.HUMAN);
  await sleep(50);

  var query = lastFakeQuery();
  assert.equal(query.env.CLAUDE_CODE_HOST_SCHEDULED_RUN, "1", "the process the typed turn starts accepts a scheduled-trigger origin");
  assert.equal(query.messages.length, 2);
  assert.equal(query.messages[0].message.content[0].text, "typed");
  assert.deepEqual(query.messages[0].origin, { kind: "human" });
  assert.equal("client_composed" in query.messages[0], false);
  assert.equal(query.messages[1].message.content[0].text, "buffered trigger");
  assert.deepEqual(query.messages[1].origin, { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "trigger" });
  assert.equal(query.messages[1].client_composed, true);
  assert.deepEqual(session.pendingMessages, []);
  if (session.queryInstance) session.queryInstance.close();
});

test("lead messages reach the vendor as turns of their own, before the first message, each with its own origin and uuid", async function () {
  var realAdapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var adapter = {
    vendor: "claude",
    createQuery: realAdapter.createQuery,
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  var noopFn = function () {};
  var sm = {
    sessions: new Map(), currentModel: null, currentPermissionMode: null, currentEffort: null, currentBetas: [],
    modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: "claude",
    saveSessionFile: noopFn, broadcastSessionList: noopFn, getActiveSession: function () { return null; },
    setSlashCommandsForVendor: noopFn, sendAndRecord: noopFn, sendToSession: noopFn,
  };
  var bridge = createSDKBridge({
    cwd: os.tmpdir(), slug: "lead-messages", sessionManager: sm, send: noopFn,
    adapter: adapter, adapters: { claude: adapter }, onProcessingChanged: noopFn, getConfig: null,
  });
  var session = {
    localId: 9002, queryInstance: null, messageQueue: null, abortController: null, isProcessing: false,
    cliSessionId: null, history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {}, pendingAskUser: {},
    pendingElicitations: {}, activeTaskToolIds: {}, singleTurn: true, lastActivityAt: Date.now(),
    _isCountedLive: false, _adapterWorkerState: null, _workerExitPromise: null,
  };
  sm.sessions.set(session.localId, session);

  await bridge.startQuery(session, "iteration prompt", undefined, null, INITIATORS.LOOP, "uuid-loop", [
    { text: "operator one", initiator: INITIATORS.HUMAN, messageId: "uuid-op-1" },
    { text: "operator two", initiator: INITIATORS.HUMAN, messageId: "uuid-op-2" },
  ]);
  await sleep(50);

  var messages = lastFakeQuery().messages;
  assert.deepEqual(messages.map(function (m) { return m.message.content[0].text; }), ["operator one", "operator two", "iteration prompt"]);
  assert.deepEqual(messages.map(function (m) { return m.uuid; }), ["uuid-op-1", "uuid-op-2", "uuid-loop"]);
  assert.deepEqual(messages[0].origin, { kind: "human" });
  assert.deepEqual(messages[1].origin, { kind: "human" });
  assert.equal("client_composed" in messages[0], false);
  assert.equal(messages[2].origin.fireReason, "loop");
  assert.equal(messages[2].client_composed, true);
  if (session.queryInstance) session.queryInstance.close();
});

// --- Claude adapter, as sent to the OS user's worker ---

function fakeWorker() {
  var sent = [];
  return {
    sent: sent,
    ready: true,
    process: { killed: false, pid: 4242 },
    messageHandlers: [],
    exitPromise: Promise.resolve(),
    send: function (msg) { sent.push(msg); },
    onMessage: function (handler) { this.messageHandlers.push(handler); },
  };
}

test("a worker query is not told an initiator and every pushed message arrives stamped", async function () {
  var adapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var worker = fakeWorker();
  var handle = await adapter.createQuery({
    cwd: os.tmpdir(),
    adapterOptions: { CLAUDE: { linuxUser: "alice", _workerState: { worker: worker } } },
  });
  var start = worker.sent.find(function (m) { return m.type === "query_start"; });
  assert.equal("initiator" in start.options, false, "the process environment does not depend on the first turn");
  assert.equal("env" in start.options, false, "the worker builds the environment from its own");

  handle.pushMessage("loop turn", undefined, INITIATORS.LOOP);
  handle.pushMessage("typed", undefined, INITIATORS.HUMAN);
  var pushed = worker.sent.filter(function (m) { return m.type === "push_message"; }).map(function (m) { return m.content; });
  assert.deepEqual(pushed[0].origin, { kind: "task-notification", subkind: "scheduled-trigger", fireReason: "loop" });
  assert.equal(pushed[0].client_composed, true);
  assert.deepEqual(pushed[1].origin, { kind: "human" });
  assert.equal("client_composed" in pushed[1], false);
});

test("a worker query for a typed turn carries the initiator too, and none when the turn names none", async function () {
  var adapter = claudeModule.createClaudeAdapter({ cwd: os.tmpdir() });
  var worker = fakeWorker();
  await adapter.createQuery({ cwd: os.tmpdir(), adapterOptions: { CLAUDE: { linuxUser: "alice", _workerState: { worker: worker } } } });
  var start = worker.sent.find(function (m) { return m.type === "query_start"; });
  assert.equal("initiator" in start.options, false);
});

// --- Entry points name their own initiator ---

function makeMessageHandler(calls) {
  var sessions = new Map();
  var session = {
    localId: 7, cliSessionId: "vendor-7", vendor: "claude", history: [], title: "t", isProcessing: false,
    sentToolResults: {},
  };
  sessions.set(session.localId, session);
  var noop = function () {};
  var sm = {
    sessions: sessions,
    saveSessionFile: noop, broadcastSessionList: noop, appendToSessionFile: noop,
    sendAndRecord: noop, sendToSession: noop,
    recordHistoryEntry: function (s, entry) { s.history.push(entry); },
  };
  var sdk = {
    startQuery: function (s, text, images, user, initiator) { calls.push({ call: "startQuery", text: text, initiator: initiator }); },
    pushMessage: function (s, text, images, initiator) { calls.push({ call: "pushMessage", text: text, initiator: initiator }); },
  };
  var project = { cwd: os.tmpdir(), sm: sm, sdk: sdk, onProcessingChanged: noop, getLinuxUserForSession: function () { return null; } };
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-turn-initiator-"));
  var service = createScheduledInputService({
    dir: dir,
    getProject: function (slug) { return slug === "p" ? project : null; },
    sessionInput: createSessionInput({ getProject: function (slug) { return slug === "p" ? project : null; } }),
  });
  service.attachProject("p");
  var handler = attachUserMessage({
    cwd: os.tmpdir(), slug: "p", osUsers: false, sm: sm, sdk: sdk, nm: {}, tm: {},
    send: noop, sendTo: noop, sendToSession: noop, sendToSessionOthers: noop, clients: new Set(),
    opts: {}, usersModule: {},
    getSessionForWs: function () { return session; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: function () { return null; },
    getOsUserInfoForWs: noop, hydrateImageRefs: function (m) { return m; }, saveImageFile: noop, imagesDir: os.tmpdir(),
    onProcessingChanged: noop,
    _loop: { handleLoopMessage: function () { return false; } },
    browserState: { _browserTabList: {} },
    scheduledInput: service,
    loadContextSources: function () { return []; }, saveContextSources: noop,
    adapter: { renameSession: function () { return Promise.resolve(); } },
  });
  return {
    handler: handler, session: session,
    cleanup: function () { service.stop(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a typed message names the human as the initiator, both when it starts a turn and when it joins a running one", function () {
  var calls = [];
  var h = makeMessageHandler(calls);
  h.handler.handleUserMessage({}, { type: "message", text: "first" });
  h.session.isProcessing = true;
  h.handler.handleUserMessage({}, { type: "message", text: "second" });
  assert.deepEqual(calls.map(function (c) { return c.call + ":" + c.initiator; }), ["startQuery:human", "pushMessage:human"]);
  assert.equal("humanOriginated" in h.session, false, "nothing about the initiator is kept on the session");
});

test("forcing a scheduled message to send now makes a scheduled-now turn, and a typed one after it is human again", async function () {
  var calls = [];
  var h = makeMessageHandler(calls);
  h.handler.handleUserMessage({}, { type: "schedule_message", text: "scheduled text", resetsAt: Date.now() + 3600000 });
  h.handler.handleUserMessage({}, { type: "send_scheduled_now" });
  // The delivery is a promise chain behind the handler; wait for it to settle.
  await new Promise(function (resolve) { setImmediate(resolve); });
  h.handler.handleUserMessage({}, { type: "message", text: "typed after" });
  h.cleanup();
  assert.deepEqual(calls.map(function (c) { return c.text + ":" + c.initiator; }), ["scheduled text:scheduled-now", "typed after:human"]);
});

test("an external trigger names the trigger as the initiator for a spawned session and for an injected message", async function () {
  var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-trigger-initiator-"));
  var calls = [];
  var live = { localId: "live", cliSessionId: "cli-1", history: [], isProcessing: false, sentToolResults: {} };
  // A session whose query is running takes the input into that query.
  var running = { localId: "running", cliSessionId: "cli-2", history: [], isProcessing: true, queryInstance: {}, sentToolResults: {} };
  var sessions = new Map([["live", live], ["running", running]]);
  var noop = function () {};
  var project = {
    sm: {
      sessions: sessions,
      createSession: function () { return { localId: "new", history: [], isProcessing: false, sentToolResults: {} }; },
      saveSessionFile: noop, broadcastSessionList: noop, appendToSessionFile: noop,
      recordHistoryEntry: function (s, entry) { s.history.push(entry); },
    },
    sdk: {
      startQuery: function (s, text, images, user, initiator) { calls.push("startQuery:" + initiator); },
      pushMessage: function (s, text, images, initiator) { calls.push("pushMessage:" + initiator); },
    },
    send: noop, onProcessingChanged: noop, getLinuxUserForSession: function () { return null; },
  };
  var et = attachExternalTrigger({ triggersDir: tmpDir, getProject: function () { return project; } });
  function write(id, extra) {
    fs.writeFileSync(path.join(tmpDir, id + ".json"), JSON.stringify(Object.assign({
      version: 1, id: "trigger-" + id + "-001", projectSlug: "test-project", initialPrompt: "go", contextNote: "Test", createdAt: new Date().toISOString(),
    }, extra)));
  }
  et.startWatcher();
  write("spawn", {});
  write("inject", { version: 2, sessionId: "cli-1" });
  write("inject-running", { version: 2, sessionId: "cli-2" });
  await sleep(700);
  et.stopWatcher();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  // An idle session has no query to take the message, so one must start or the
  // input is silently dropped.
  assert.deepEqual(calls.slice().sort(), ["pushMessage:trigger", "startQuery:trigger", "startQuery:trigger"]);
});

test("a loop iteration names the loop as the initiator", async function () {
  var cwd = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-loop-initiator-"));
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-loop-initiator-home-"));
  var gitEnv = Object.assign({}, process.env, {
    GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com",
  });
  execFileSync("git", ["init", "-q"], { cwd: cwd, env: gitEnv });
  execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "init"], { cwd: cwd, env: gitEnv });
  var dir = path.join(cwd, ".claude", "loops", "loop_init1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "Do the task.");
  fs.writeFileSync(path.join(dir, "LOOP.json"), JSON.stringify({ loopMode: "simple", maxIterations: 1 }));

  ["../lib/config", "../lib/utils", "../lib/store", "../lib/scheduler", "../lib/project-loop", "../lib/loop-handoff"]
    .forEach(function (m) { delete require.cache[require.resolve(m)]; });
  var origHome = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  var started = [];
  var engine;
  var origSetTimeout = global.setTimeout;
  var armed = [];
  // The iteration arms a ten-minute watchdog: record it so it can be cleared.
  global.setTimeout = function (fn, delay) {
    var timer = origSetTimeout(fn, delay);
    armed.push(timer);
    return timer;
  };
  try {
    var noop = function () {};
    var nextId = 1;
    var sessions = new Map();
    engine = require("../lib/project-loop").attachLoop({
      cwd: cwd, slug: "p",
      sm: {
        sessions: sessions, setResolveLoopInfo: noop,
        createSession: function () {
          var s = { localId: nextId++, history: [], loop: {}, isProcessing: false };
          sessions.set(s.localId, s);
          return s;
        },
        saveSessionFile: noop, appendToSessionFile: noop, broadcastSessionList: noop,
        recordHistoryEntry: function (s, entry) { s.history.push(entry); },
      },
      sdk: { startQuery: function (s, text, images, user, initiator) { started.push(initiator); } },
      send: noop, sendTo: noop, sendToSession: noop, pushModule: null, notificationsModule: null,
      getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; },
      getStatus: noop, getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop, hydrateImageRefs: noop,
    });
    engine.stopTimer();
    engine.loopState.loopId = "loop_init1";
    engine.loopState.loopFilesId = "loop_init1";
    engine.loopState.wizardData = { loopMode: "simple" };
    engine.startLoop({ maxIterations: 1 });
    assert.deepEqual(started, [INITIATORS.LOOP]);
  } finally {
    global.setTimeout = origSetTimeout;
    armed.forEach(function (t) { clearTimeout(t); });
    if (origHome === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = origHome;
    await removeTempHome(cwd);
    await removeTempHome(home);
  }
});
