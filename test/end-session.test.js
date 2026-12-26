"use strict";
// end-session stands one live session down: pending prompts settle as cancelled
// (reason ended, with who ended it), the turn is aborted, the query closed,
// history kept. A table over the acceptance cases, then the CLI arguments.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var { createSessionInput } = require("../lib/session-input");
var { createOutboundLedger } = require("../lib/outbound-ledger");
var { promptsFor } = require("../lib/prompt-registry");
var { handleSessionCommand } = require("../lib/session-input-ipc");
var { parseSessionArgs, exitCodeFor, SESSION_VERBS } = require("../lib/cli/session-subcommands");
var { createScheduledInputService } = require("../lib/scheduled-input/service");
var { createRateLimitResume } = require("../lib/scheduled-input/rate-limit-resume");
var fakes = require("./scheduled-input-fakes");
var liveness = require("../lib/session-liveness");
var { attachPromptResponses } = require("../lib/project-prompt-responses");
var { attachLoop } = require("../lib/project-loop");
var sessionEnd = require("../lib/session-end");
var testFeed = require("./helpers/test-feed");

// The activity feed every end's notice is told to.
var feed = null;
test.beforeEach(function () { feed = testFeed.installFeed(); });
test.afterEach(function () { testFeed.removeFeed(feed); });

var NOW = Date.now();
var BASH = { toolName: "Bash", toolInput: { command: "make" }, vendor: "claude" };

function liveSession(id, extra) {
  var s = {
    localId: id,
    cliSessionId: "cli-" + id,
    history: [{ type: "user_message", text: "earlier work" }],
    isProcessing: true,
    queryInstance: { closed: 0, close: function () { s.queryInstance.closed++; } },
    abortController: { aborted: 0, abort: function () { s.abortController.aborted++; } },
    agentName: null,
  };
  return Object.assign(s, extra || {});
}

function makeWorld(sessions, opts) {
  opts = opts || {};
  var sent = [];
  var broadcasts = [];
  var sm = opts.sm || {
    sessions: new Map(),
    sessionsDir: opts.sessionsDir,
    defaultVendor: "claude",
    sendAndRecord: function (s, m) { sent.push(m); s.history.push(m); },
    saveSessionFile: function () {},
    broadcastSessionList: function () {},
  };
  sessions.forEach(function (s) { sm.sessions.set(s.localId, s); });
  var project = {
    cwd: "/unused",
    sm: sm,
    sdk: opts.sdk || {},
    send: function (m) { broadcasts.push(m); },
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return null; },
  };
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "end-session-"));
  var ledger = createOutboundLedger({
    getBaseDir: function () { return dir; },
    now: function () { return NOW; },
    log: { error: function () {}, warn: function () {}, log: function () {} },
  });
  var input = createSessionInput({
    getProject: function (slug) { return slug === "p" ? project : null; },
    outboundLedger: ledger,
    now: function () { return NOW; },
    cancelResume: opts.cancelResume,
  });
  return { input: input, sm: sm, sent: sent, broadcasts: broadcasts, ledger: ledger, project: project };
}

function openPrompt(w, session, toolUseId) {
  return promptsFor(w.sm).open(session, "permission", BASH, { toolUseId: toolUseId });
}

function cancelEvents(w) {
  return w.sent.filter(function (m) { return m.type === "prompt_cancel" || m.type === "permission_cancel"; });
}

test("AC1: a session blocked on a prompt is ended; the prompt settles once as cancelled ended by the caller", async function () {
  var s = liveSession(1);
  var w = makeWorld([s]);
  var opened = openPrompt(w, s, "tu-1");
  var r = w.input.endSession({ projectSlug: "p", sessionId: "1", from: "coordinator" });
  assert.equal(r.ok, true);
  assert.equal(r.result, "ended");
  assert.equal(r.endedBy, "caller:coordinator");
  assert.equal(r.consoleSessionId, "1");
  assert.equal(r.sessionId, "cli-1");
  var events = cancelEvents(w);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "ended");
  assert.equal(events[0].source, "caller:coordinator");
  await opened.answer;
  assert.equal(promptsFor(w.sm).lookup(opened.requestId), null);
  assert.equal(s.abortController.aborted, 1);
  assert.equal(s.queryInstance.closed, 1);
});

test("AC1: once the runtime unwinds, the session is reaped for list-sessions", function () {
  var s = liveSession(1);
  var w = makeWorld([s]);
  openPrompt(w, s, "tu-1");
  assert.equal(liveness.activityOf(s), liveness.ACTIVITY.WAITING);
  w.input.endSession({ projectSlug: "p", sessionId: "1" });
  // What processQueryStream's cleanup does when the query ends.
  s.queryInstance = null;
  s.isProcessing = false;
  assert.equal(liveness.activityOf(s), liveness.ACTIVITY.REAPED);
  assert.equal(w.input.listSessions({ projectSlug: "p" }).ok, true);
});

test("AC2: an idle session without --from ends with source user", function () {
  var s = liveSession(2, { isProcessing: false });
  var w = makeWorld([s]);
  var opened = openPrompt(w, s, "tu-2");
  var r = w.input.endSession({ projectSlug: "p", sessionId: "cli-2" });
  assert.equal(r.result, "ended");
  assert.equal(r.endedBy, "user");
  assert.equal(cancelEvents(w)[0].source, "user");
  assert.ok(opened.requestId);
});

test("AC3: an address matching several live sessions ends none and lists candidates", function () {
  var a = liveSession(1);
  var b = liveSession(2);
  var w = makeWorld([a, b]);
  var r = w.input.endSession({ to: "@p" });
  assert.equal(r.ok, false);
  assert.equal(r.result, "ambiguous");
  assert.equal(r.candidates.length, 2);
  assert.equal(a.queryInstance.closed + b.queryInstance.closed, 0);
  assert.equal(a.abortController.aborted + b.abortController.aborted, 0);
});

test("AC3: an address matching one live session ends it", function () {
  var a = liveSession(1);
  var w = makeWorld([a]);
  var r = w.input.endSession({ to: "@p", from: "x" });
  assert.equal(r.result, "ended");
  assert.equal(a.queryInstance.closed, 1);
});

test("AC4: an unknown session id is not-found and nothing changes", async function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "end-store-"));
  var s = liveSession(1);
  var w = makeWorld([s], { sessionsDir: dir });
  var r = await w.input.endSession({ projectSlug: "p", sessionId: "nope" });
  assert.equal(r.ok, false);
  assert.equal(r.result, "not-found");
  assert.equal(s.queryInstance.closed, 0);
  assert.equal(s.abortController.aborted, 0);
});

test("AC5: a session in memory without a runtime is already-ended and untouched", function () {
  var s = liveSession(3, { isProcessing: false, queryInstance: null });
  var w = makeWorld([s]);
  var r = w.input.endSession({ projectSlug: "p", sessionId: "3", from: "x" });
  assert.equal(r.ok, true);
  assert.equal(r.result, "already-ended");
  assert.equal(r.endedBy, "caller:x");
  assert.equal(s.abortController.aborted, 0);
  assert.equal(w.sent.length, 0);
});

test("AC5: a session only in the store is already-ended and is not resumed", async function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "end-store-"));
  fs.writeFileSync(path.join(dir, "cli-old.jsonl"), JSON.stringify({ type: "meta", cliSessionId: "cli-old", title: "old" }) + "\n");
  var w = makeWorld([], { sessionsDir: dir });
  var r = await w.input.endSession({ projectSlug: "p", sessionId: "cli-old" });
  assert.equal(r.ok, true);
  assert.equal(r.result, "already-ended");
  assert.equal(r.sessionId, "cli-old");
  assert.equal(w.sm.sessions.size, 0);
});

test("AC5: ending twice is idempotent once the runtime is gone", function () {
  var s = liveSession(4);
  var w = makeWorld([s]);
  assert.equal(w.input.endSession({ projectSlug: "p", sessionId: "4" }).result, "ended");
  s.queryInstance = null;
  s.isProcessing = false;
  assert.equal(w.input.endSession({ projectSlug: "p", sessionId: "4" }).result, "already-ended");
});

test("AC6: the announcement names the background agents, as the idle reaper does", function () {
  var s = liveSession(5, { activeTaskToolIds: { t1: true, t2: true }, taskLabels: { t1: "lint sweep", t2: "type check" } });
  var w = makeWorld([s]);
  var r = w.input.endSession({ projectSlug: "p", sessionId: "5", from: "coordinator", reason: "replaced by a newer lane" });
  assert.equal(r.result, "ended");
  assert.deepEqual(r.agents.slice().sort(), ["lint sweep", "type check"]);
  var notice = w.sent.filter(function (m) { return m.type === "error"; })[0];
  assert.match(notice.text, /lint sweep/);
  assert.match(notice.text, /type check/);
  assert.match(notice.text, /coordinator/);
  assert.match(notice.text, /replaced by a newer lane/);
  // The feed carries the one notice, for everyone who may see the session.
  assert.deepEqual(w.broadcasts, []);
  var items = feed.list(function (item) { return item.kind === "reclaim"; });
  assert.equal(items.length, 1);
  assert.equal(items[0].slug, "p");
  assert.equal(items[0].sessionId, "5");
  assert.match(items[0].detail, /lint sweep/);
  assert.match(items[0].detail, /type check/);
  assert.equal(items[0].audience.sessionAccess, true);
  assert.equal(s.pendingAutoResumeReason, "ended_by_request");
});

test("AC7: history is intact and the session stays in the store for resume by id", function () {
  var s = liveSession(6);
  var w = makeWorld([s]);
  var before = s.history[0];
  w.input.endSession({ projectSlug: "p", sessionId: "6" });
  assert.equal(s.history[0], before);
  assert.ok(w.sm.sessions.has(6));
  assert.equal(s.cliSessionId, "cli-6");
});

test("the call is recorded in the outbound ledger, ended or not", function () {
  var s = liveSession(7);
  var w = makeWorld([s]);
  w.input.endSession({ projectSlug: "p", sessionId: "7", from: "coordinator" });
  w.input.endSession({ to: "@p/missing" });
  var entries = w.ledger.readAttributed().concat(w.ledger.readUnattributed());
  assert.deepEqual(entries.map(function (e) { return e.verb; }), ["end_session", "end_session"]);
  assert.deepEqual(entries.map(function (e) { return e.result; }).sort(), ["ended", "not-found"]);
});

test("a --from that cannot name a cancel source is refused and nothing ends", function () {
  var s = liveSession(8);
  var w = makeWorld([s]);
  var r = w.input.endSession({ projectSlug: "p", sessionId: "8", from: "has space" });
  assert.equal(r.result, "refused");
  assert.equal(s.queryInstance.closed, 0);
});

test("target rules: both ways, an unsafe id and an unknown project are refused", function () {
  var w = makeWorld([liveSession(9)]);
  assert.equal(w.input.endSession({ projectSlug: "p", sessionId: "9", to: "@p" }).result, "refused");
  assert.equal(w.input.endSession({ projectSlug: "p", sessionId: "../x" }).result, "refused");
  assert.equal(w.input.endSession({ projectSlug: "zzz", sessionId: "9" }).result, "refused");
});

test("a failing abort does not leave the query open or the prompts pending", function () {
  var s = liveSession(10);
  s.abortController.abort = function () { throw new Error("boom"); };
  var w = makeWorld([s]);
  var opened = openPrompt(w, s, "tu-10");
  var errors = [];
  var original = console.error;
  console.error = function () { errors.push(Array.prototype.join.call(arguments, " ")); };
  var r;
  try { r = w.input.endSession({ projectSlug: "p", sessionId: "10" }); }
  finally { console.error = original; }
  assert.equal(r.result, "ended");
  assert.equal(s.queryInstance.closed, 1);
  assert.equal(promptsFor(w.sm).lookup(opened.requestId), null);
  assert.ok(errors.some(function (l) { return l.indexOf("could not abort") !== -1; }));
});

test("a failing prompt settle is reported: ok false, failures names prompts, result stays ended", function () {
  var s = liveSession(11);
  var w = makeWorld([s]);
  var registry = promptsFor(w.sm);
  registry.cancelSession = function () { throw new Error("settle broke"); };
  var original = console.error;
  console.error = function () {};
  var r;
  try { r = w.input.endSession({ projectSlug: "p", sessionId: "11" }); }
  finally { console.error = original; }
  assert.equal(r.ok, false);
  assert.equal(r.result, "ended");
  assert.deepEqual(r.failures, [{ step: "prompts", error: "settle broke" }]);
  assert.equal(s.abortController.aborted, 1);
  assert.equal(s.queryInstance.closed, 1);
  var entries = w.ledger.readAttributed().concat(w.ledger.readUnattributed());
  assert.deepEqual(entries[0].failures, r.failures);
});

test("a throwing announcement is reported and the later steps still run", function () {
  var s = liveSession(12);
  var w = makeWorld([s]);
  var opened = openPrompt(w, s, "tu-12");
  var sessionReclaim = require("../lib/session-reclaim");
  var originalAnnounce = sessionReclaim.announceLiveAgentReclaim;
  sessionReclaim.announceLiveAgentReclaim = function () { throw new Error("announce broke"); };
  var original = console.error;
  console.error = function () {};
  var r;
  try { r = w.input.endSession({ projectSlug: "p", sessionId: "12" }); }
  finally {
    console.error = original;
    sessionReclaim.announceLiveAgentReclaim = originalAnnounce;
  }
  assert.equal(r.ok, false);
  assert.equal(r.result, "ended");
  assert.deepEqual(r.failures, [{ step: "announce", error: "announce broke" }]);
  assert.equal(promptsFor(w.sm).lookup(opened.requestId), null);
  assert.equal(s.abortController.aborted, 1);
  assert.equal(s.queryInstance.closed, 1);
});

// ---- the end record: written on the meta line, restored at load, cleared by input ----

var { createSDKBridge } = require("../lib/sdk-bridge");

// A real session store under a scratch home, and a bridge on it. A session of an
// unregistered vendor lets startQuery stop at its first refusal, with no runtime.
function storeWorld(home, adapters, extra) {
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  var previous = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  var sm;
  try {
    sm = require("../lib/sessions").createSessionManager({ cwd: home, send: function () {}, sendTo: function () {}, sendEach: function () {} });
  } finally {
    if (previous === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = previous;
  }
  var bridge = createSDKBridge({ cwd: home, slug: "p", sessionManager: sm, send: function () {}, adapter: (adapters && adapters.claude) || { vendor: "claude" }, adapters: adapters || {}, ...(extra && extra.bridge) });
  return Object.assign(makeWorld([], { sm: sm, sdk: bridge, cancelResume: extra && extra.cancelResume }), { store: sm, bridge: bridge });
}

function storedSession(sm, cliSessionId) {
  var s = sm.createSessionRaw({});
  s.cliSessionId = cliSessionId;
  s.agentName = "agent-a";
  s.vendor = "no-such-vendor";
  sm.sendAndRecord(s, { type: "user_message", text: "hello" });
  sm.saveSessionFile(s);
  return s;
}

function metaOf(sm, cliSessionId) {
  return JSON.parse(fs.readFileSync(path.join(sm.sessionsDir, cliSessionId + ".jsonl"), "utf8").split("\n")[0]);
}

function reloaded(home) {
  var w = storeWorld(home);
  return Array.from(w.store.sessions.values());
}

test("end record: ending a live session records who and when, on the meta line, and a reload restores it", function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "end-record-"));
  try {
    var w = storeWorld(home);
    var s = storedSession(w.store, "sess-live");
    s.queryInstance = { close: function () {} };
    var r = w.input.endSession({ projectSlug: "p", sessionId: String(s.localId), from: "x" });
    assert.equal(r.result, "ended");
    assert.equal(s.endedBy, "caller:x");
    assert.ok(!isNaN(Date.parse(s.endedAt)));
    var meta = metaOf(w.store, "sess-live");
    assert.equal(meta.endedBy, "caller:x");
    assert.equal(meta.endedAt, s.endedAt);
    var back = reloaded(home).find(function (x) { return x.cliSessionId === "sess-live"; });
    assert.equal(back.endedBy, "caller:x");
    assert.equal(back.endedAt, s.endedAt);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("end record: an in-memory session with no runtime is already-ended and now carries the record", function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "end-record-"));
  try {
    var w = storeWorld(home);
    var s = storedSession(w.store, "sess-unloaded");
    assert.equal(w.input.endSession({ projectSlug: "p", sessionId: String(s.localId) }).result, "already-ended");
    assert.equal(s.endedBy, "user");
    assert.equal(metaOf(w.store, "sess-unloaded").endedBy, "user");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("end record: send-input to an ended session resumes it and clears the record on the meta line", async function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "end-record-"));
  try {
    var w = storeWorld(home);
    var s = storedSession(w.store, "sess-resume");
    w.input.endSession({ projectSlug: "p", sessionId: String(s.localId) });
    assert.equal(metaOf(w.store, "sess-resume").endedBy, "user");
    await w.input.sendInput({ projectSlug: "p", sessionId: String(s.localId), prompt: "back to work" });
    assert.equal(s.endedBy, undefined);
    assert.equal(s.endedAt, undefined);
    assert.equal("endedBy" in metaOf(w.store, "sess-resume"), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- a session ended or deleted while a turn of it is being started ----

// An adapter whose createQuery the row answers: each call is kept until the row
// releases or fails it, and every query says what it was given and if it was
// closed. With holdInit, the first start is also kept while the agent is made
// ready, until init.release().
function heldAdapter(holdInit) {
  var starts = [];
  var init = {};
  var ready = new Promise(function (resolve) { init.release = resolve; });
  return {
    starts: starts,
    held: init,
    init: holdInit ? function () { return ready; } : undefined,
    vendor: "claude",
    createQuery: function () {
      var start = { texts: [], closed: false };
      var queued = [];
      var waiting = null;
      var done = false;
      function next() {
        if (queued.length) return Promise.resolve({ value: queued.shift(), done: false });
        if (done) return Promise.resolve({ done: true });
        return new Promise(function (resolve) { waiting = resolve; });
      }
      function wake() {
        if (!waiting) return;
        var resolve = waiting;
        waiting = null;
        next().then(resolve);
      }
      start.emit = function (event) { queued.push(event); wake(); };
      start.finish = function () { done = true; wake(); };
      var handle = {
        _adapterState: { worker: (start.worker = { kill: function () { start.killed = true; } }), exitPromise: Promise.resolve() },
        pushMessage: function (text) { start.texts.push(text); },
        // A lingering query still says what it has to until the row finishes it.
        close: function () { start.closed = true; if (!start.lingers) start.finish(); },
        endInput: function () {},
        [Symbol.asyncIterator]: function () { return { next: next }; },
      };
      starts.push(start);
      return new Promise(function (resolve, reject) {
        start.release = function () { resolve(handle); };
        start.fail = function () { reject(new Error("no agent")); };
      });
    },
  };
}

function settle() { return new Promise(function (resolve) { setTimeout(resolve, 50); }); }

function sent(w, s, prompt) { return w.input.sendInput({ projectSlug: "p", sessionId: String(s.localId), prompt: prompt }); }
function endIt(w, s) { return w.input.endSession({ projectSlug: "p", sessionId: String(s.localId) }); }
function textsRun(adapter) {
  return adapter.starts.filter(function (x) { return !x.closed; }).reduce(function (all, x) { return all.concat(x.texts); }, []);
}

// Each row begins with a first message whose start is being held.
var heldRows = [
  { name: "deleted: the query is closed, no turn runs and nothing is saved", run: async function (w, s, adapter, first) {
    w.store.deleteSession(s.localId);
    adapter.starts[0].release();
    await first;
    assert.equal(adapter.starts[0].closed, true);
    assert.equal(adapter.starts[0].killed, true, "no worker is left");
    assert.deepEqual(textsRun(adapter), []);
    assert.equal(s.queryInstance || null, null);
    assert.equal(s.isProcessing, false);
    assert.equal(fs.existsSync(path.join(w.store.sessionsDir, "sess-held.jsonl")), false);
  } },
  { name: "ended: the turn does not run, the session is not running, history and end record stay", run: async function (w, s, adapter, first) {
    await sent(w, s, "behind it");
    assert.equal(endIt(w, s).result, "ended");
    // A worker reused from an earlier turn is the session's while the start runs.
    s.worker = adapter.starts[0].worker;
    adapter.starts[0].release();
    await first;
    await settle();
    assert.equal(adapter.starts.length, 1);
    assert.equal(adapter.starts[0].closed, true);
    assert.deepEqual(textsRun(adapter), []);
    assert.equal(s.isProcessing, false);
    assert.equal(s.queryInstance || null, null);
    assert.equal(s.worker || null, null, "the session does not keep the worker");
    assert.equal(metaOf(w.store, "sess-held").endedBy, "user");
    assert.equal(s.history[0].text, "hello");
  } },
  ...["release", "fail"].map(function (how) {
    return { name: "ended, then a message before the old start returns (" + how + "): it alone runs, once", run: async function (w, s, adapter, first) {
      endIt(w, s);
      await sent(w, s, "afterwards");
      adapter.starts[0][how]();
      await first;
      await settle();
      assert.equal(adapter.starts.length, 2);
      adapter.starts[1].release();
      await settle();
      assert.deepEqual(textsRun(adapter), ["afterwards"]);
      assert.equal(s.isProcessing, true);
    } };
  }),
  { name: "ended again while the waiting message is being started: that one does not run either", run: async function (w, s, adapter, first) {
    endIt(w, s);
    await sent(w, s, "afterwards");
    adapter.starts[0].release();
    await first;
    await settle();
    endIt(w, s);
    adapter.starts[1].release();
    await settle();
    assert.deepEqual(textsRun(adapter), []);
    assert.equal(s.isProcessing, false);
  } },
  { name: "ended, a message waiting, then the session is torn down: nothing runs", run: async function (w, s, adapter, first) {
    endIt(w, s);
    await sent(w, s, "afterwards");
    s.destroying = true;
    adapter.starts[0].release();
    await first;
    await settle();
    assert.equal(adapter.starts.length, 1);
    assert.deepEqual(textsRun(adapter), []);
    assert.equal(s.isProcessing, false);
  } },
  { name: "ended: whoever waits for the turn's end is told once", run: async function (w, s, adapter, first) {
    var told = 0;
    s.onQueryComplete = function () { told++; };
    endIt(w, s);
    adapter.starts[0].release();
    await first;
    await settle();
    assert.equal(told, 1);
  } },
];

// The same while the agent is still being made ready, before any query is asked for.
var readyRows = [
  { name: "deleted: no turn runs and nothing is saved", run: async function (w, s, adapter, first) {
    w.store.deleteSession(s.localId);
    adapter.held.release();
    await settle();
    if (adapter.starts[0]) adapter.starts[0].release();
    await first;
    assert.deepEqual(textsRun(adapter), []);
    assert.equal(s.isProcessing, false);
    assert.equal(fs.existsSync(path.join(w.store.sessionsDir, "sess-held.jsonl")), false);
  } },
  { name: "ended: the turn does not run", run: async function (w, s, adapter, first) {
    endIt(w, s);
    adapter.held.release();
    await settle();
    if (adapter.starts[0]) adapter.starts[0].release();
    await first;
    assert.deepEqual(textsRun(adapter), []);
    assert.equal(s.isProcessing, false);
    assert.equal(metaOf(w.store, "sess-held").endedBy, "user");
  } },
];

readyRows.concat(heldRows).forEach(function (row) {
  var early = readyRows.indexOf(row) !== -1;
  test("a first message " + (early ? "with its agent being made ready, " : "being started, ") + row.name, async function () {
    var home = fs.mkdtempSync(path.join(os.tmpdir(), "end-held-"));
    var adapter = heldAdapter(early);
    try {
      var w = storeWorld(home, { claude: adapter });
      var s = storedSession(w.store, "sess-held");
      s.vendor = "claude";
      s.agentName = null;
      var first = sent(w, s, "held");
      await settle();
      assert.equal(adapter.starts.length, early ? 0 : 1);
      await row.run(w, s, adapter, first);
    } finally {
      adapter.held.release();
      adapter.starts.forEach(function (x) { if (x.release) x.release(); });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---- the automatic resume after a rate limit, and an ended session ----

var HOUR = 3600000;

// The real bridge, session input and scheduling service of one project, with a
// stand-in agent; the service's clock is the row's.
async function limitWorld(home) {
  var clock = fakes.makeClock(Date.now() + 5000);
  var adapter = heldAdapter();
  var service;
  var resume;
  var w = storeWorld(home, { claude: adapter }, {
    bridge: {
      scheduleRateLimitResume: function (session, at) { return resume.schedule(session, at); },
      hasRateLimitResume: function (session) { return resume.has(session); },
      getAutoContinueSetting: function () { return true; },
      cancelRateLimitResume: function (session, reason) { return resume.cancel(session, reason); },
    },
    cancelResume: function (slug, session, reason) { service.cancelResume(slug, session, reason); },
  });
  service = createScheduledInputService({
    dir: path.join(home, "scheduled"),
    getProject: function (slug) { return slug === "p" ? { cwd: home, sm: w.store } : null; },
    sessionInput: w.input,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  service.attachProject("p");
  resume = createRateLimitResume({ service: service, slug: "p", now: clock.now });
  var s = storedSession(w.store, "sess-limit");
  s.vendor = "claude";
  s.agentName = null;

  // A message, and its turn under way.
  async function turn(prompt) {
    var count = adapter.starts.length;
    var delivered = sent(w, s, prompt);
    await settle();
    if (adapter.starts.length > count) adapter.starts[count].release();
    await delivered;
    await settle();
    return adapter.starts[adapter.starts.length - 1];
  }
  async function notice(start) {
    start.emit({ yokeType: "rate_limit", rateLimitInfo: { status: "rejected", resetsAt: Math.floor((clock.now() + HOUR) / 1000), rateLimitType: "five_hour" } });
    await settle();
  }
  // Everything that is due in the next two hours, with any start it asks for.
  async function twoHours() {
    var count = adapter.starts.length;
    await clock.advance(2 * HOUR);
    await settle();
    if (adapter.starts.length > count) adapter.starts[count].release();
    await settle();
  }
  function list(state) { return service.list("p", { state: state }).inputs; }
  return { home: home, w: w, s: s, adapter: adapter, service: service, clock: clock, turn: turn, notice: notice, twoHours: twoHours, list: list, stop: function () { service.stop(); } };
}

function assertStaysEnded(t) {
  assert.deepEqual(textsRun(t.adapter).filter(function (x) { return x === "continue"; }), []);
  assert.equal(t.s.endedBy, "user", "the end record stays");
}

function cancelledLines(s) {
  return s.history.filter(function (m) { return /automatic resume after rate limit was cancelled/.test(m.text || ""); }).length;
}

// A loop that is running, stopped without the fallback that finishes it later.
function stopLoopOf(t, currentSession) {
  var loop = attachLoop({ cwd: t.home, slug: "p", sm: t.w.store, sdk: t.w.bridge, send: function () {}, sendTo: function () {},
    sendToSession: function () {}, pushModule: null, notificationsModule: null,
    getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; },
    getStatus: function () {}, getLinuxUserForSession: function () { return null; },
    onProcessingChanged: function () {}, hydrateImageRefs: function () {} });
  loop.stopTimer();
  Object.assign(loop.loopState, { active: true, loopId: "loop-a", startedAt: 1, currentSessionId: currentSession.localId });
  var real = global.setTimeout;
  global.setTimeout = function (fn, delay) { return delay === 5000 ? 0 : real.apply(null, arguments); };
  try { loop.stopLoop(); } finally { global.setTimeout = real; }
}

var limitRows = [
  ...[
    { name: "the Stop button", stop: function (t) { t.w.bridge.stopTurn(t.s, true); } },
    { name: "Stop all", stop: function (t) { t.w.bridge.stopAllTasks(t.s); } },
    { name: "the stop of its loop", stop: function (t) { stopLoopOf(t, t.s); } },
  ].map(function (how) {
    return { name: how.name + " after a notice of the limit: the resume leaves the list, the session says so once and nothing is sent", run: async function (t) {
      var start = await t.turn("work");
      await t.notice(start);
      how.stop(t);
      await settle();
      assert.equal(t.list("armed").length, 0);
      assert.equal(t.list("ended")[0].endReason, "the turn was stopped");
      assert.equal(cancelledLines(t.s), 1);
      await t.twoHours();
      assert.equal(textsRun(t.adapter).indexOf("continue"), -1);
    } };
  }),
  { name: "stopped after a second notice, and another after the Stop: none is armed again", run: async function (t) {
    var start = await t.turn("work");
    start.lingers = true;
    await t.notice(start);
    await t.notice(start);
    t.w.bridge.stopTurn(t.s, true);
    await t.notice(start);
    start.finish();
    await settle();
    assert.equal(t.list("armed").length, 0);
  } },
  { name: "stopped, and a message sent afterwards: its turn starts and resumes by itself after a limit", run: async function (t) {
    var start = await t.turn("work");
    await t.notice(start);
    t.w.bridge.stopTurn(t.s, true);
    await settle();
    start = await t.turn("on we go");
    assert.ok(textsRun(t.adapter).indexOf("on we go") !== -1 || start.texts.indexOf("on we go") !== -1);
    await t.notice(start);
    start.finish();
    await settle();
    assert.equal(t.list("armed").length, 1);
    await t.twoHours();
    assert.ok(textsRun(t.adapter).indexOf("continue") !== -1);
  } },
  { name: "the stop of a loop removes the resume of an earlier iteration too", run: async function (t) {
    var start = await t.turn("work");
    await t.notice(start);
    start.finish();
    await settle();
    t.s.loop = { loopId: "loop-a", startedAt: 1 };
    stopLoopOf(t, t.w.store.createSessionRaw({}));
    assert.equal(t.list("armed").length, 0);
    await t.twoHours();
    assert.equal(textsRun(t.adapter).indexOf("continue"), -1);
  } },
  { name: "the stop of one background task leaves the resume", run: async function (t) {
    var start = await t.turn("work");
    await t.notice(start);
    await t.w.bridge.stopTask("task-1", t.s);
    assert.equal(t.list("armed").length, 1);
  } },
  { name: "a resume found armed for an ended session when it is due is ended, not sent", run: async function (t) {
    t.service.armResume("p", t.s, { at: t.clock.now() + HOUR, text: "continue", note: "n" });
    sessionEnd.recordEnd(t.w.store, t.s, "user");
    await t.twoHours();
    assert.equal(t.adapter.starts.length, 0);
    assert.equal(t.list("armed").length, 0);
    assert.equal(t.list("ended")[0].endReason, "the session was ended");
  } },
  { name: "ending a session that is only in the store removes its resume", run: async function (t) {
    fs.writeFileSync(path.join(t.w.store.sessionsDir, "sess-stored.jsonl"), JSON.stringify({ type: "meta", cliSessionId: "sess-stored" }) + "\n");
    t.service.armResume("p", { cliSessionId: "sess-stored" }, { at: t.clock.now() + HOUR, text: "continue", note: "n" });
    assert.equal((await t.w.input.endSession({ projectSlug: "p", sessionId: "sess-stored" })).result, "already-ended");
    assert.equal(t.list("armed").length, 0);
  } },
  ...[true, false].map(function (running) {
    return { name: "ended " + (running ? "while its turn runs" : "without a runtime") + ": the resume leaves the list with a reason and nothing is sent", run: async function (t) {
      var start = await t.turn("work");
      await t.notice(start);
      if (!running) { start.finish(); await settle(); }
      assert.equal(t.list("armed").length, 1);
      assert.equal(endIt(t.w, t.s).result, running ? "ended" : "already-ended");
      await settle();
      assert.equal(t.list("armed").length, 0);
      assert.match(t.list("ended")[0].endReason, /session was ended/);
      await t.twoHours();
      assertStaysEnded(t);
    } };
  }),
  { name: "ended while a turn has hit its limit: no resume is armed and whoever waits for the turn's end is told", run: async function (t) {
    var told = 0;
    var start = await t.turn("work");
    t.s.onQueryComplete = function () { told++; };
    await t.notice(start);
    await t.notice(start);
    endIt(t.w, t.s);
    await settle();
    assert.equal(t.list("armed").length, 0);
    assert.equal(told, 1);
    await t.twoHours();
    assertStaysEnded(t);
  } },
  { name: "ended with one notice of the limit: whoever waits for the turn's end is told", run: async function (t) {
    var told = 0;
    var start = await t.turn("work");
    t.s.onQueryComplete = function () { told++; };
    await t.notice(start);
    endIt(t.w, t.s);
    await settle();
    assert.equal(told, 1);
  } },
  { name: "a notice of the limit that comes after the end arms nothing", run: async function (t) {
    var start = await t.turn("work");
    start.lingers = true;
    endIt(t.w, t.s);
    await t.notice(start);
    start.finish();
    await settle();
    assert.equal(t.list("armed").length, 0);
    await t.twoHours();
    assertStaysEnded(t);
  } },
  { name: "a text a person scheduled stays and is sent", run: async function (t) {
    var start = await t.turn("work");
    await t.notice(start);
    start.finish();
    await settle();
    t.service.create("p", { target: { sessionId: "sess-limit", sessionIdKind: "vendor" }, session: t.s, kind: "once", text: "mine", createdBy: "browser", at: t.clock.now() + HOUR });
    endIt(t.w, t.s);
    assert.deepEqual(t.list("armed").map(function (r) { return r.preview; }), ["mine"]);
    await t.twoHours();
    assert.ok(textsRun(t.adapter).some(function (x) { return x === "mine"; }));
    assert.equal(textsRun(t.adapter).indexOf("continue"), -1);
  } },
  { name: "a message sent after the end that hits a limit resumes by itself", run: async function (t) {
    var start = await t.turn("work");
    endIt(t.w, t.s);
    await settle();
    start = await t.turn("back to work");
    await t.notice(start);
    start.finish();
    await settle();
    assert.equal(t.list("armed").length, 1);
    await t.twoHours();
    assert.ok(textsRun(t.adapter).indexOf("continue") !== -1);
  } },
];

limitRows.forEach(function (row) {
  test("an ended session and the automatic resume, " + row.name, async function () {
    var home = fs.mkdtempSync(path.join(os.tmpdir(), "end-limit-"));
    var t;
    try {
      t = await limitWorld(home);
      await row.run(t);
    } finally {
      if (t) {
        t.stop();
        t.adapter.starts.forEach(function (x) { x.release(); x.finish(); });
      }
      await settle();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---- a plan approved with a cleared context ----

// What a session holds of its own, and saved defaults that differ from each.
var OWN = {
  vendor: "claude", agentName: "agent-a", model: "model-own", effort: "high", betas: [], thinking: "enabled",
  thinkingBudget: 4321, promptExpiryMinutes: 0, codexApproval: "never", codexSandbox: "read-only", codexWebSearch: "disabled",
};
var DEFAULTS = {
  _savedDefaultEffort: "low", _savedDefaultBetas: ["beta-default"], _savedDefaultThinking: "disabled",
  _savedDefaultThinkingBudget: 1111, _savedDefaultCodexApproval: "on-request", _savedDefaultCodexSandbox: "danger-full-access",
  _savedDefaultCodexWebSearch: "live",
};

function ownOf(session) {
  return Object.fromEntries(Object.keys(OWN).concat("settingsFile").map(function (k) { return [k, session[k]]; }));
}

function refusal(reason) {
  return function (t) {
    var errors = fs.readFileSync(path.join(t.w.store.sessionsDir, "sess-plan.jsonl"), "utf8").split("\n")
      .filter(Boolean).map(JSON.parse).filter(function (m) { return m.type === "error"; });
    assert.equal(errors.length, 1, "one error, kept with the session");
    assert.match(errors[0].text, reason);
    assert.equal(t.w.store.sessions.size, t.before, "no session is made");
    assert.equal(t.s.permissionMode, undefined, "the session is left as it is");
    assert.equal(t.s.isProcessing, true);
  };
}

[
  { name: "ended", close: endIt, opened: 0 },
  { name: "deleted", close: function (w, s) { w.store.deleteSession(s.localId); }, opened: 0 },
  { name: "left as it is", opened: 1 },
  {
    name: "with settings of its own",
    opened: 1,
    prepare: function (s, home) {
      var file = path.join(home, "session-settings.json");
      fs.writeFileSync(file, "{}");
      Object.assign(s, OWN, { settingsFile: file });
    },
    check: function (t) {
      var next = t.started[0];
      var expected = ownOf(t.s);
      assert.deepEqual(ownOf(next), expected, "the new session, as its turn is started");
      var meta = metaOf(t.w.store, "sess-plan-new");
      assert.deepEqual(ownOf(meta), expected, "its meta line");
      assert.deepEqual(ownOf(reloaded(t.home).find(function (x) { return x.cliSessionId === "sess-plan-new"; })), expected, "after a restart");
      var told = t.pushed.filter(function (p) { return p.id === next.localId; }).map(function (p) { return p.msg; });
      var config = told.find(function (m) { return m.type === "config_state"; });
      assert.deepEqual([config.model, config.effort, config.betas, config.thinking, config.thinkingBudget], ["model-own", "high", [], "enabled", 4321]);
      var codex = told.find(function (m) { return m.type === "codex_config"; });
      assert.deepEqual([codex.approval, codex.sandbox, codex.webSearch], ["never", "read-only", "disabled"]);
    },
  },
  {
    name: "with none of its own",
    opened: 1,
    prepare: function (s) { s.agentName = null; s.vendor = null; },
    check: function (t) {
      var next = t.started[0];
      assert.deepEqual([next.vendor, next.agentName, next.settingsFile, next.model], [null, null, null, undefined]);
      assert.deepEqual([next.effort, next.betas, next.thinking, next.codexSandbox], ["low", ["beta-default"], "disabled", "danger-full-access"]);
    },
  },
  {
    name: "naming a settings file that is gone",
    opened: 0,
    refused: true,
    prepare: function (s, home) { s.settingsFile = path.join(home, "gone.json"); },
    check: refusal(/plan was not started: settings file .*gone\.json.* does not exist/),
  },
  {
    name: "naming a directory as its settings file",
    opened: 0,
    refused: true,
    prepare: function (s, home) { s.settingsFile = home; },
    check: refusal(/plan was not started: settings file .* is not a regular file/),
  },
].forEach(function (row) {
  test("a plan approved with a cleared context, its session " + row.name + " before the new one is opened", async function () {
    var home = fs.mkdtempSync(path.join(os.tmpdir(), "end-plan-"));
    try {
      var w = storeWorld(home);
      Object.assign(w.store, DEFAULTS);
      var s = storedSession(w.store, "sess-plan");
      if (row.prepare) row.prepare(s, home);
      s.isProcessing = true;
      var before = w.store.sessions.size;
      var release;
      s.streamPromise = new Promise(function (resolve) { release = resolve; });
      var started = [];
      var told = [];
      var pushed = [];
      var ws = {};
      var responses = attachPromptResponses({
        // Stands in for the runtime, which names the new session and saves it.
        sm: w.store, sdk: { startQuery: function (x) { started.push(x); x.cliSessionId = "sess-plan-new"; w.store.saveSessionFile(x); } },
        send: function () {}, sendTo: function (to, m) { told.push(m); },
        sendToSession: function (id, msg) { pushed.push({ id: id, msg: msg }); },
        getSessionForWs: function () { return s; }, ensureProjectAccessForSession: function () { return null; },
      });
      var prompt = promptsFor(w.store).open(s, "plan", { toolName: "ExitPlanMode", toolInput: { plan: "p" } }, { toolUseId: "tu-plan" });
      responses.handlePromptMessage(ws, { type: "prompt_response", kind: "plan", requestId: prompt.requestId, decision: "allow_clear_context", planContent: "step one" });
      if (row.close) row.close(w, s);
      release();
      await settle();
      assert.equal(started.length, row.opened);
      var why = told.filter(function (m) { return m.type === "error" && /plan was not started/.test(m.text); });
      assert.equal(why.length, row.opened || row.refused ? 0 : 1);
      if (row.check) row.check({ w: w, s: s, before: before, home: home, started: started, pushed: pushed });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test("the IPC handler passes the end_session fields through", function () {
  var seen;
  var fake = { endSession: function (req) { seen = req; return { ok: true }; } };
  handleSessionCommand(fake, { cmd: "end_session", projectSlug: "p", sessionId: "1", to: "t", reason: "r", from: "f", fromSession: "fs" });
  assert.deepEqual({ p: seen.projectSlug, s: seen.sessionId, t: seen.to, r: seen.reason, f: seen.from, fs: seen.fromSession }, { p: "p", s: "1", t: "t", r: "r", f: "f", fs: "fs" });
});

// ---- CLI arguments ----

test("cli: end-session is a session verb with the usage of the brief", function () {
  assert.ok(SESSION_VERBS.indexOf("end-session") !== -1);
});

test("cli: by id and by address parse; reason and sender flags are kept", function () {
  var byId = parseSessionArgs("end-session", ["--project", "p", "--session", "3", "--from", "coord", "--from-session", "abc", "--reason", "stale"]);
  assert.deepEqual(byId.request, { projectSlug: "p", sessionId: "3", from: "coord", fromSession: "abc", reason: "stale" });
  assert.deepEqual(parseSessionArgs("end-session", ["--to", "a@p"]).request, { to: "a@p" });
  assert.deepEqual(parseSessionArgs("end-session", ["--to", "a@p", "--project", "p"]).request, { to: "a@p", projectSlug: "p" });
});

test("cli: the target rules match send-input", function () {
  assert.match(parseSessionArgs("end-session", []).error, /Missing the target/);
  assert.match(parseSessionArgs("end-session", ["--project", "p"]).error, /--session/);
  assert.match(parseSessionArgs("end-session", ["--session", "3"]).error, /--project/);
  assert.match(parseSessionArgs("end-session", ["--to", "a@p", "--session", "3"]).error, /one way only/);
});

test("cli: options that belong to other verbs are unknown", function () {
  assert.match(parseSessionArgs("end-session", ["--project", "p", "--session", "1", "--prompt", "x"]).error, /Unknown option/);
  assert.match(parseSessionArgs("end-session", ["--reply"]).error, /Unknown option/);
  assert.match(parseSessionArgs("end-session", ["--project"]).error, /Missing value/);
});

test("cli: exit codes follow send-input (ambiguous 3, not found by address 4, by id 1)", function () {
  assert.equal(exitCodeFor({ ok: true, result: "ended" }, { sessionId: "1" }), 0);
  assert.equal(exitCodeFor({ ok: true, result: "already-ended" }, { sessionId: "1" }), 0);
  assert.equal(exitCodeFor({ ok: false, result: "ambiguous" }, { to: "@p" }), 3);
  assert.equal(exitCodeFor({ ok: false, result: "not-found" }, { to: "@p" }), 4);
  assert.equal(exitCodeFor({ ok: false, result: "not-found" }, { sessionId: "1" }), 1);
});
