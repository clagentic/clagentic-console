/**
 * The idle reaper never ends a session that is held processing by a tracked
 * background agent that has not sent its terminal task_notification, however
 * long the agent is silent: ending the query closes the stream that hosts it
 * and kills the work (a long test run emits nothing for tens of minutes).
 *
 * Drives the real message processor, the real activity registry and the real
 * bridge reaper over one session, so the held token that makes isProcessing
 * true is the one production creates.
 */

var test = require("node:test");
var assert = require("node:assert/strict");

var { attachMessageProcessor } = require("../lib/sdk-message-processor");
var { promptsFor } = require("../lib/prompt-registry");
var sessionActivity = require("../lib/session-activity");
var { _test_flattenEvent: flatten } = require("../lib/yoke/adapters/claude");

var TICK_MS = 60 * 1000;
var LONG_SILENCE_MS = 40 * 60 * 1000;
var AGENT = "toolu_bg_agent";
var AGENT_TASK = "task-one";

function freshSdkBridge() {
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  return require("../lib/sdk-bridge");
}

function makeSm() {
  return {
    sessions: new Map(),
    currentModel: null, currentPermissionMode: null, currentEffort: null, currentBetas: [],
    _savedDefaultModel: null, skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null,
    modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
    defaultVendor: "claude",
    saveSessionFile: function () {},
    broadcastSessionList: function () {},
    getActiveSession: function () { return null; },
    setSlashCommandsForVendor: function () {},
    sendAndRecord: function (session, obj) { (session.history = session.history || []).push(obj); },
    sendToSession: function () {},
  };
}

function makeSession() {
  var closed = { value: false };
  return {
    localId: 1, cliSessionId: null, vendor: "claude", history: [], messageUUIDs: [],
    blocks: {}, sentToolResults: {}, pendingPermissions: {}, pendingElicitations: {},
    pendingAskUser: {}, activeTaskToolIds: {}, taskIdMap: {}, streamedText: false,
    responsePreview: "", isProcessing: true, loop: null,
    queryInstance: { close: function () { closed.value = true; } },
    messageQueue: null, singleTurn: false, destroying: false,
    lastActivityAt: Date.now(), _closed: closed,
  };
}

function rig() {
  var sm = makeSm();
  var sent = [];
  var session = makeSession();
  sm.sessions.set(session.localId, session);
  var bridge = freshSdkBridge().createSDKBridge({
    cwd: "/tmp", slug: "proj", sessionManager: sm, send: function (o) { sent.push(o); },
    adapter: { vendor: "claude" }, adapters: {},
  });
  var processor = attachMessageProcessor({
    sm: sm, send: function () {}, slug: "proj", cwd: "/tmp", pushModule: null,
    getNotificationsModule: function () { return null; },
    adapter: { vendor: "claude" },
    onProcessingChanged: function () {}, onTurnDone: null, onAutoTitle: null, opts: {},
    discoverSkillDirs: function () { return []; }, mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; },
    discoverSkillsWithMeta: function () { return []; }, mergeSkillsWithMeta: function () { return []; },
    getSDK: null,
  });
  return { sm: sm, session: session, bridge: bridge, processor: processor, sent: sent };
}

function feed(r, msg) { r.processor.processSDKMessage(r.session, msg); }

function dispatch(r, toolId, taskId, background) {
  var input = { description: "agent " + taskId, subagent_type: "general-purpose" };
  if (background) input.run_in_background = true;
  feed(r, { yokeType: "tool_start", blockId: 0, toolId: toolId, toolName: "Agent" });
  feed(r, { yokeType: "tool_input_delta", blockId: 0, partialJson: JSON.stringify(input) });
  feed(r, { yokeType: "block_stop", blockId: 0 });
  feed(r, { yokeType: "task_started", parentToolId: toolId, taskId: taskId, description: input.description });
}

function toolResult(r, toolId, content, toolUseResult) {
  feed(r, flatten({
    type: "user", uuid: "u-" + toolId, parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: content, is_error: false }] },
    tool_use_result: toolUseResult,
  }));
}

function launchBackground(r, toolId, taskId) {
  dispatch(r, toolId, taskId, true);
  toolResult(r, toolId, "Async agent launched", { isAsync: true, status: "async_launched", agentId: taskId });
}

function endTurn(r) { feed(r, { yokeType: "result", cost: 0, duration: 1, sessionId: "cli-1" }); }

function notify(r, toolId, taskId, status) {
  feed(r, { yokeType: "task_notification", parentToolId: toolId, taskId: taskId, status: status, summary: "" });
}

// The lr-33cc81 state: the parent turn ended, the agent holds the session.
function backgroundHeld() {
  var r = rig();
  launchBackground(r, AGENT, AGENT_TASK);
  endTurn(r);
  assert.equal(r.session.isProcessing, true, "precondition: the agent's token holds the session");
  return r;
}

function silentFor(r, ms) { r.session.lastActivityAt = Date.now() - ms; }

function reap(t, r, ticks) {
  r.bridge.startIdleReaper();
  t.mock.timers.tick(TICK_MS * ticks);
  r.bridge.stopIdleReaper();
}

function withTimers(fn) {
  return function (t) {
    t.mock.timers.enable({ apis: ["setInterval"] });
    try { return fn(t); } finally { t.mock.timers.reset(); }
  };
}

test("AC1: a tracked background agent silent past IDLE_TIMEOUT_MS with no prompt open is not reaped", withTimers(function (t) {
  var r = backgroundHeld();
  silentFor(r, LONG_SILENCE_MS);
  assert.equal(promptsFor(r.sm).pendingCount(r.session), 0);

  reap(t, r, 90); // three times IDLE_TIMEOUT_MS of ticks

  assert.equal(r.session._closed.value, false, "the query that hosts the agent must stay open");
  assert.equal(r.sent.length, 0, "no reclaim notice is sent for a session that was not ended");
  assert.equal(r.session.pendingAutoResume, undefined);
}));

test("AC2: after the terminal notification (completed, failed or stopped) the session is reaped as an ordinary idle session", function (t) {
  ["completed", "failed", "stopped"].forEach(function (status) {
    withTimers(function (tt) {
      var r = backgroundHeld();
      notify(r, AGENT, AGENT_TASK, status);
      endTurn(r); // the turn that handles the notification
      assert.equal(r.session.isProcessing, false, status + ": nothing holds the session");
      silentFor(r, LONG_SILENCE_MS);

      reap(tt, r, 2);

      assert.equal(r.session._closed.value, true, status);
      assert.equal(r.session.pendingAutoResume, undefined, status + ": no agent left to name");
    })(t);
  });
});

test("several background agents: the session is held until the last one is terminal", withTimers(function (t) {
  var r = rig();
  launchBackground(r, AGENT, AGENT_TASK);
  launchBackground(r, "toolu_second", "task-two");
  endTurn(r);
  notify(r, AGENT, AGENT_TASK, "completed");
  endTurn(r);
  assert.equal(r.session.isProcessing, true, "the second agent still holds the session");
  silentFor(r, LONG_SILENCE_MS);

  r.bridge.startIdleReaper();
  t.mock.timers.tick(TICK_MS * 2);
  assert.equal(r.session._closed.value, false);

  notify(r, "toolu_second", "task-two", "failed");
  endTurn(r);
  silentFor(r, LONG_SILENCE_MS);
  t.mock.timers.tick(TICK_MS * 2);
  assert.equal(r.session._closed.value, true);
  r.bridge.stopIdleReaper();
}));

test("a foreground agent holds the session while it runs and the reaper skips it, as any processing session", withTimers(function (t) {
  var r = rig();
  dispatch(r, "toolu_fg", "task-fg", false);
  assert.equal(r.session.isProcessing, true);
  silentFor(r, LONG_SILENCE_MS);

  reap(t, r, 2);

  assert.equal(r.session._closed.value, false);
}));

test("the query ending releases a launched agent's token, so the session no longer reads as processing", function () {
  var r = backgroundHeld();
  promptsFor(r.sm).endQuery(r.session, {}, true);
  r.processor.releaseTurnActivity(r.session);
  assert.equal(sessionActivity.isSessionActive(r.session), false);
  assert.equal(r.session.activeTaskToolIds[AGENT], undefined);
});

test("AC3: a leaked token with no queryInstance is still recovered by the sweep backstop", function (t) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    var r = rig();
    r.session.queryInstance = null;
    r.session.isProcessing = true;
    sessionActivity.acquireToken(r.session, "toolu_leaked", { source: "task" });

    r.bridge.startIdleReaper();
    t.mock.timers.tick(TICK_MS * 6); // past the 5-minute backstop window
    r.bridge.stopIdleReaper();

    assert.equal(sessionActivity.isSessionActive(r.session), false);
    assert.equal(r.session.isProcessing, false);
  } finally {
    t.mock.timers.reset();
  }
});

test("AC4: a session with no background agent is reaped as before, silently", withTimers(function (t) {
  var r = rig();
  r.session.isProcessing = false;
  silentFor(r, LONG_SILENCE_MS);

  reap(t, r, 2);

  assert.equal(r.session._closed.value, true);
  assert.equal(r.sent.length, 0);
}));

// --- Any live background task (Bash, monitor, workflow...) holds the session ---

var BASH = "toolu_bg_bash";
var BASH_TASK = "bgbash01";

// A run_in_background Bash launch: its tool_result carries backgroundTaskId and
// no agent token holds the session once the turn ends.
function launchBackgroundBash(r) {
  toolResult(r, BASH, "Command running in background with ID: " + BASH_TASK, { backgroundTaskId: BASH_TASK });
  endTurn(r);
  r.session.isProcessing = false;
}

function changed(r, tasks) {
  feed(r, flatten({
    type: "system", subtype: "background_tasks_changed", uuid: "bt", session_id: "cli-1",
    tasks: tasks.map(function (x) { return { task_id: x[0], task_type: x[1], description: "d " + x[0] }; }),
  }));
}

function captureLog(fn) {
  var lines = [];
  var orig = console.log;
  console.log = function (s) { lines.push(String(s)); };
  try { fn(); } finally { console.log = orig; }
  return lines;
}

test("background Bash: not reaped while its notification is outstanding, skip logged, reaped after any terminal status", function (t) {
  withTimers(function (tt) {
    var r = rig();
    launchBackgroundBash(r);
    silentFor(r, LONG_SILENCE_MS);
    var lines = captureLog(function () { reap(tt, r, 90); });
    assert.equal(r.session._closed.value, false, "the waiting lane must stay loaded");
    assert.ok(lines.some(function (l) { return /skipped 1 session\(s\) with live background tasks/.test(l); }), "skip is logged");
  })(t);

  ["completed", "failed", "stopped"].forEach(function (status) {
    withTimers(function (tt) {
      var r = rig();
      launchBackgroundBash(r);
      feed(r, { yokeType: "task_notification", taskId: BASH_TASK, status: status, summary: "" });
      silentFor(r, LONG_SILENCE_MS);
      reap(tt, r, 2);
      assert.equal(r.session._closed.value, true, status);
    })(t);
  });

  withTimers(function (tt) {
    var r = rig();
    launchBackgroundBash(r);
    feed(r, { yokeType: "task_notification", taskId: "some-other-task", status: "completed", summary: "" });
    silentFor(r, LONG_SILENCE_MS);
    reap(tt, r, 2);
    assert.equal(r.session._closed.value, false, "a notification for another task id does not release it");
  })(t);
});

test("background_tasks_changed: a live task of any type holds the session; an empty list releases it", function (t) {
  [["local_bash"], ["local_workflow"], ["monitor_mcp"]].forEach(function (row) {
    withTimers(function (tt) {
      var r = rig();
      r.session.isProcessing = false;
      changed(r, [["t1", row[0]]]);
      silentFor(r, LONG_SILENCE_MS);
      reap(tt, r, 2);
      assert.equal(r.session._closed.value, false, row[0]);

      changed(r, []);
      silentFor(r, LONG_SILENCE_MS);
      reap(tt, r, 2);
      assert.equal(r.session._closed.value, true, row[0] + ": empty list is reapable");
    })(t);
  });
});

test("the query ending clears the live background task set", async function () {
  var resolveNext;
  var handle = {
    _adapterState: null,
    [Symbol.asyncIterator]: function () {
      return { next: function () { return new Promise(function (res) { resolveNext = function () { res({ value: undefined, done: true }); }; }); } };
    },
    pushMessage: function () {}, close: function () { if (resolveNext) resolveNext(); },
    endInput: function () {}, abort: function () { if (resolveNext) resolveNext(); },
  };
  var sm = makeSm();
  var adapter = {
    vendor: "claude", createQuery: function () { return Promise.resolve(handle); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    generateTitle: null, renameSession: null, forkSession: null,
  };
  var bridge = freshSdkBridge().createSDKBridge({
    cwd: "/tmp", slug: "proj", sessionManager: sm, send: function () {},
    adapter: adapter, adapters: { claude: adapter }, onProcessingChanged: function () {}, getConfig: null,
  });
  var session = makeSession();
  session.queryInstance = null;
  session.history = [];
  sm.sessions.set(session.localId, session);

  await bridge.startQuery(session, "hello", null, null);
  session.liveBackgroundTasks = { stale: { type: "local_bash", label: "x" } };
  handle.close();
  if (session.streamPromise) { await session.streamPromise; }
  await new Promise(function (r) { setImmediate(r); });

  assert.deepEqual(Object.keys(session.liveBackgroundTasks || {}), [], "no stale entry pins the session");
});

test("memory pressure still ends the session and the notice names a live background task", function () {
  var r = rig();
  r.session.isProcessing = false;
  changed(r, [["t1", "local_bash"]]);
  var recorded = [];
  var out = require("../lib/session-reclaim").announceLiveAgentReclaim({
    session: r.session,
    sm: { saveSessionFile: function () {}, sendAndRecord: function (s, o) { recorded.push(o); } },
    send: null, slug: "proj", reason: "memory_shed", source: "memory-shed", cause: "Memory is low.",
  });
  assert.equal(recorded.length, 1);
  assert.deepEqual(out, { labels: [], persisted: true, tasks: ["d t1"] });
  assert.match(recorded[0].text, /background task "d t1"/);
});

test("AC4: the open-prompt and keep-alive skips still hold for an idle session", withTimers(function (t) {
  var kept = rig();
  kept.session.isProcessing = false;
  kept.session.keepAlive = true;
  silentFor(kept, LONG_SILENCE_MS);
  reap(t, kept, 2);
  assert.equal(kept.session._closed.value, false, "keep-alive");

  var prompted = rig();
  prompted.session.isProcessing = false;
  promptsFor(prompted.sm).open(prompted.session, "permission", {
    toolName: "Bash", toolInput: { command: "make" }, vendor: "claude",
  }, { toolUseId: "toolu_top" });
  silentFor(prompted, LONG_SILENCE_MS);
  reap(t, prompted, 2);
  assert.equal(prompted.session._closed.value, false, "open prompt");
}));

// --- An open top-level stream turn is never reaped; a task's end is activity ---

var WINDOW_MS = 2 * TICK_MS;

function idleLane() {
  var r = rig();
  r.session.isProcessing = false;
  return r;
}

function withDebug(fn) {
  var prior = process.env.CLAGENTIC_CONSOLE_DEBUG;
  process.env.CLAGENTIC_CONSOLE_DEBUG = "1";
  try { return fn(); } finally {
    if (prior === undefined) delete process.env.CLAGENTIC_CONSOLE_DEBUG;
    else process.env.CLAGENTIC_CONSOLE_DEBUG = prior;
  }
}

test("a background task's end moves the clock: the lane is not reaped before its wake turn opens", function (t) {
  var rows = [
    { name: "task_notification, fallback-added Bash", run: function (r) {
      toolResult(r, BASH, "running", { backgroundTaskId: BASH_TASK });
      assert.equal(r.session.liveBackgroundTasks[BASH_TASK].type, "local_bash");
      feed(r, { yokeType: "task_notification", taskId: BASH_TASK, status: "completed", summary: "" });
    } },
    { name: "task_notification, task from background_tasks_changed", run: function (r) {
      changed(r, [["t1", "local_bash"]]);
      feed(r, { yokeType: "task_notification", taskId: "t1", status: "completed", summary: "" });
    } },
    { name: "background_tasks_changed dropping the id", run: function (r) {
      changed(r, [["t1", "local_bash"]]);
      changed(r, []);
    } },
  ];
  rows.forEach(function (row) {
    withTimers(function (tt) {
      var r = idleLane();
      silentFor(r, LONG_SILENCE_MS);
      var lines = withDebug(function () {
        return captureLog(function () { row.run(r); });
      });
      assert.ok(lines.some(function (l) { return /source=background-task-ended/.test(l); }), row.name + ": names the source");
      assert.ok(Date.now() - r.session.lastActivityAt < WINDOW_MS, row.name + ": clock moved");
      reap(tt, r, 2);
      assert.equal(r.session._closed.value, false, row.name);
    })(t);
  });
});

test("background_tasks_changed that only adds or repeats the set does not move the clock", function () {
  var r = idleLane();
  changed(r, [["t1", "local_bash"]]);
  silentFor(r, LONG_SILENCE_MS);
  var stale = r.session.lastActivityAt;
  changed(r, [["t1", "local_bash"]]);
  assert.equal(r.session.lastActivityAt, stale, "repeat");
  changed(r, [["t1", "local_bash"], ["t2", "local_bash"]]);
  assert.equal(r.session.lastActivityAt, stale, "add");
  changed(r, [["t2", "local_bash"]]);
  assert.ok(r.session.lastActivityAt > stale, "a dropped id bumps");
});

test("an open top-level turn is not reaped, however it started or how quiet it is; its result ends the hold", function (t) {
  withTimers(function (tt) {
    var r = idleLane();
    silentFor(r, LONG_SILENCE_MS);
    feed(r, { yokeType: "turn_start" }); // a CLI-started turn: no startQuery, no push
    assert.equal(r.session.isProcessing, false, "precondition: nothing raw marks it processing");
    var lines = captureLog(function () { reap(tt, r, 2); });
    assert.equal(r.session._closed.value, false, "turn open");
    assert.ok(lines.some(function (l) { return /skipped 1 session\(s\) with an open stream turn/.test(l); }), "skip is logged");

    var before = r.session.lastActivityAt;
    endTurn(r);
    assert.equal(r.session.streamTurnOpen, false);
    assert.ok(r.session.lastActivityAt > before, "the result bumps the clock");
    reap(tt, r, 2);
    assert.equal(r.session._closed.value, false, "fresh clock after the result");
    silentFor(r, LONG_SILENCE_MS);
    reap(tt, r, 2);
    assert.equal(r.session._closed.value, true, "reaped by the existing rule once the turn is over");
  })(t);

  // A turn with no tool blocks gives no token and no bump; 31 minutes still holds.
  withTimers(function (tt) {
    var r = idleLane();
    feed(r, { yokeType: "turn_start" });
    silentFor(r, 31 * 60 * 1000);
    reap(tt, r, 2);
    assert.equal(r.session._closed.value, false, "31 minutes into a quiet turn");
  })(t);
});

test("a subagent's message_start does not open the session's turn", withTimers(function (t) {
  var r = idleLane();
  feed(r, { yokeType: "turn_start", parentToolUseId: "toolu_sub" });
  assert.notEqual(r.session.streamTurnOpen, true);
  silentFor(r, LONG_SILENCE_MS);
  reap(t, r, 2);
  assert.equal(r.session._closed.value, true, "decided by the existing rules");
}));

test("the open-turn flag is cleared by detachQuery, query end and a new query", async function () {
  var detached = idleLane();
  feed(detached, { yokeType: "turn_start" });
  detached.bridge.detachQuery(detached.session, "test");
  assert.equal(detached.session.streamTurnOpen, false, "detachQuery");

  var resolveNext;
  var handle = {
    _adapterState: null,
    [Symbol.asyncIterator]: function () {
      return { next: function () { return new Promise(function (res) { resolveNext = function () { res({ value: undefined, done: true }); }; }); } };
    },
    pushMessage: function () {}, close: function () { if (resolveNext) resolveNext(); },
    endInput: function () {}, abort: function () { if (resolveNext) resolveNext(); },
  };
  var sm = makeSm();
  var adapter = {
    vendor: "claude", createQuery: function () { return Promise.resolve(handle); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    generateTitle: null, renameSession: null, forkSession: null,
  };
  var bridge = freshSdkBridge().createSDKBridge({
    cwd: "/tmp", slug: "proj", sessionManager: sm, send: function () {},
    adapter: adapter, adapters: { claude: adapter }, onProcessingChanged: function () {}, getConfig: null,
  });
  var session = makeSession();
  session.queryInstance = null;
  sm.sessions.set(session.localId, session);

  session.streamTurnOpen = true; // left over from a previous query
  await bridge.startQuery(session, "hello", null, null);
  assert.equal(session.streamTurnOpen, false, "a new query");

  session.streamTurnOpen = true;
  handle.close();
  if (session.streamPromise) { await session.streamPromise; }
  await new Promise(function (r) { setImmediate(r); });
  assert.equal(session.streamTurnOpen, false, "query end");
});
