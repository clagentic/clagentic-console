"use strict";
// Every place where the console ends a start without a turn, over the real
// startQuery and a real session manager: what startQuery answers, what the
// session is told, and what send-input and open-session answer.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var { createSessionInput } = require("../lib/session-input");
var { createSessionManager } = require("../lib/sessions");
var sessionEnd = require("../lib/session-end");
var { exitCodeFor } = require("../lib/cli/session-subcommands");
var yoke = require("../lib/yoke");
var users = require("../lib/users");
var osUsers = require("../lib/os-users");
var newWorkGate = require("../lib/new-work-gate");
var yokeRegistry = require("../lib/yoke/registry");

test.before(function () { return require("../lib/prompt-kinds/codecs").load(); });

var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "start-refusal-"));
var GONE = path.join(tmp, "gone.json");
var RIGHTS = { text: "the owner has no access to this project" };

// The functions a row stands in for, put back after it.
var undo = [];
function standIn(object, name, value) {
  var had = object[name];
  object[name] = value;
  undo.push(function () { object[name] = had; });
}
function env(name, value) {
  var had = process.env[name];
  process.env[name] = value;
  undo.push(function () { if (had === undefined) delete process.env[name]; else process.env[name] = had; });
}
test.afterEach(function () {
  newWorkGate.setNewWorkGate(null);
  while (undo.length) undo.pop()();
});

function handle(extra) {
  var release = null;
  return Object.assign({
    _adapterState: null,
    [Symbol.asyncIterator]: function () {
      return { next: function () { return new Promise(function (resolve) { release = resolve; }); } };
    },
    pushMessage: function () {},
    endInput: function () {},
    close: function () { if (release) release({ done: true }); },
    abort: function () {},
  }, extra || {});
}

// The headroom the console reads for its own service, in MB.
function headroom(mb) {
  var read = fs.readFileSync;
  standIn(fs, "readFileSync", function (file) {
    if (/memory\.current$/.test(file)) return "0";
    if (/memory\.max$/.test(file)) return String(mb * 1024 * 1024);
    return read.apply(fs, arguments);
  });
}

// No agent is ready for the session, and the look for a sign-in answers `auth`.
function noAgent(w, auth) {
  w.noAdapter = true;
  standIn(yoke, "lazyCreateAdapter", function () { return Promise.resolve(null); });
  standIn(yoke, "checkAuth", function () { return auth; });
}

// The session's owner has a Linux account, without one being looked up.
function ownedOnLinux(w) {
  w.osUsers = true;
  w.linuxUser = "someone";
  standIn(users, "findUserById", function () { return { id: "u1", linuxUser: "someone" }; });
  standIn(osUsers, "resolveOwnerAccount", function () { return { linuxUser: "someone" }; });
}

// True from the first look after the `ahead` that are made before the start.
function after(ahead) {
  var looks = 0;
  return function () { return ++looks > ahead; };
}

// arrange(w, ahead): sets the world up, `ahead` being how often the caller
// looks before it asks for the start; prep(session):
// marks the session the start is for; during(w, session): happens while the
// agent is being made ready. want: what a caller is answered.
var PLACES = [
  { name: "1 the owner may take no turn", arrange: function (w, ahead) { var lost = after(ahead); w.rights = function () { return lost() ? RIGHTS : null; }; }, want: { result: "refused" }, reason: /no access/ },
  { name: "2 no recorded agent", arrange: function (w) { w.noDefault = true; }, prep: function (s) { s.vendor = null; }, flag: true, want: { result: "refused" }, reason: /no recorded agent/ },
  { name: "2 the stored record cannot be read", arrange: function (w) { w.unreadable = true; }, prep: function (s) { s.vendor = null; }, flag: true, want: { result: "refused", retryable: true }, reason: /could not be read/ },
  { name: "3 unknown agent", prep: function (s) { s.vendor = "nope"; }, flag: true, want: { result: "refused" }, reason: /Unknown agent/ },
  { name: "4 an agent os-users mode rules out", arrange: function (w) { ownedOnLinux(w); standIn(yokeRegistry, "disabledByOsUsers", function () { return true; }); standIn(yokeRegistry, "osUsersReasonFor", function () { return "Codex is off here."; }); }, prep: function (s) { s.vendor = "codex"; s.ownerId = "u1"; }, flag: true, noOpen: true, want: { result: "refused" }, reason: /Codex/ },
  { name: "5 the session ceiling", arrange: function (w) { w.max = 1; w.others = 1; }, want: { result: "refused", retryable: true }, reason: /Too many active sessions/ },
  { name: "6 no new work is taken", arrange: function (w, ahead) { newWorkGate.setNewWorkGate(after(ahead)); }, want: { result: "refused", retryable: true }, reason: /memory pressure/ },
  { name: "7 the settings file", prep: function (s) { s.settingsFile = GONE; }, want: { result: "refused" }, reason: /gone\.json/ },
  { name: "8 free host memory", arrange: function (w) { w.config = { memAvailableMinMB: 1e12 }; }, want: { result: "refused", retryable: true }, reason: /Not enough memory/ },
  { name: "9 a context too large, nothing else running", arrange: function () { headroom(1); }, prep: function (s) { s.lastStreamInputTokens = 1e9; }, want: { result: "refused" }, reason: /too large/ },
  { name: "9 a context too large while others run", arrange: function (w) { headroom(1); w.others = 1; }, prep: function (s) { s.lastStreamInputTokens = 1e9; }, want: { result: "refused", retryable: true }, reason: /too large/ },
  { name: "10 the agent cannot be made ready", arrange: function (w) { noAgent(w, { claude: true }); }, flag: true, want: { result: "refused" }, reason: /could not be initialized/ },
  { name: "11 incomplete provider settings", arrange: function (w) { noAgent(w, {}); env("CLAUDE_CODE_USE_BEDROCK", "1"); }, flag: true, want: { result: "refused" }, reason: /is configured for/ },
  { name: "12 a sign-in is needed", arrange: function (w) { noAgent(w, {}); }, flag: true, want: { result: "refused" }, reason: /./, told: "auth_required" },
  { name: "13 the agent's query cannot be made", during: function () { throw new Error("no worker"); }, want: { result: "error", retryable: true }, reason: /no worker/ },
  { name: "14 stopped while starting", during: function (w, s) { sessionEnd.stopTurn(s); }, stays: true, want: { result: "refused" }, kind: "stopped", stopped: true, reason: /stopped/, told: "info" },
  { name: "14 ended while starting", during: function (w, s) { sessionEnd.stopTurn(s); sessionEnd.recordEnd(w.sm, s, "user"); }, stays: true, want: { result: "refused" }, kind: "ended", stopped: true, reason: /ended/, told: "done" },
  { name: "14 removed while starting", during: function (w, s) { s.removed = true; }, stays: true, want: { result: "refused" }, kind: "removed", reason: /removed/, told: "done" },
  { name: "14 the rights are lost while starting", during: function (w, s) { s.accessEnded = true; w.rights = function () { return RIGHTS; }; }, stays: true, want: { result: "refused" }, kind: "rights", reason: /no access/, told: "done" },
  { name: "15 thrown before the message is handed over", arrange: function (w) { w.handle = { pushMessage: function () { throw new Error("pipe closed"); } }; }, want: { result: "error", retryable: true }, reason: /pipe closed/ },
  { name: "15 thrown after the message is handed over", arrange: function (w) { w.handle = { endInput: function () { throw new Error("pipe closed"); } }; }, prep: function (s) { s.singleTurn = true; }, want: { result: "error", retryable: false }, reason: /pipe closed/ },
];

function world(row, ahead) {
  var w = { max: 50, others: 0, rights: null, config: null, handle: null };
  if (row.arrange) row.arrange(w, ahead || 0);
  var cwd = fs.mkdtempSync(path.join(tmp, "project-"));
  var sm = createSessionManager({ cwd: cwd, send: function () {}, sendTo: function () {}, sendEach: function (each) { [w.watcher, w.viewer].forEach(function (page) { if (page) each(page); }); } });
  sm.defaultVendor = w.noDefault || w.unreadable ? null : "claude";
  if (w.unreadable) sm.lookupMetaVendor = function () { return { state: "error", vendor: null }; };
  w.sm = sm;
  w.sent = [];
  var during = false;
  var adapter = {
    vendor: "claude",
    createQuery: async function (opts) {
      if (row.during && during) row.during(w, w.started);
      return handle(during ? w.handle : null);
    },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  process.env.CLAGENTIC_CONSOLE_MAX_CONCURRENT_SESSIONS = String(w.max);
  delete require.cache[require.resolve("../lib/sdk-bridge")];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  delete process.env.CLAGENTIC_CONSOLE_MAX_CONCURRENT_SESSIONS;
  w.bridge = createSDKBridge({
    cwd: cwd, slug: "p", sessionManager: sm, send: function (m) { w.sent.push(m); },
    adapter: w.noDefault || w.unreadable || w.noAdapter ? undefined : adapter,
    adapters: w.noAdapter ? {} : { claude: adapter, codex: adapter },
    osUsers: !!w.osUsers,
    onProcessingChanged: function () {},
    getConfig: function () { return w.config; },
    getRightsRefusal: function () { return w.rights ? w.rights() : null; },
  });
  // Another session that already runs.
  w.ready = async function () {
    for (var i = 0; i < w.others; i++) {
      var other = sm.createSession({ vendor: "claude", activate: false });
      other.isProcessing = true;
      await w.bridge.startQuery(other, "busy", undefined, undefined, "trigger", "m-other");
    }
    during = true;
  };
  w.prepare = function (s) {
    s.vendor = s.vendor || "claude";
    if (row.prep) row.prep(s);
    w.started = s;
  };
  w.project = {
    cwd: cwd, sm: sm, sdk: w.bridge,
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return w.linuxUser || null; },
  };
  w.ledger = [];
  w.input = createSessionInput({
    outboundLedger: { record: function (entry) { w.ledger.push(entry); } },
    getProject: function (slug) { return slug === "p" ? w.project : null; },
    agentCatalog: function () { return []; },
  });
  return w;
}

function session(w) {
  var s = w.sm.createSession({ vendor: "claude", activate: false });
  w.prepare(s);
  return s;
}

function types(s) {
  return s.history.map(function (h) { return h.type; });
}

async function refusedStart(row) {
  var w = world(row);
  var s = session(w);
  await w.ready();
  s.isProcessing = true;
  var outcome = await w.bridge.startQuery(s, "go", undefined, w.linuxUser, "trigger", "m1");
  return { w: w, s: s, outcome: outcome };
}

PLACES.forEach(function (row) {
  test("startQuery answers why there is no turn: " + row.name, async function () {
    var r = await refusedStart(row);
    var refused = r.outcome && r.outcome.refused;
    assert.ok(refused, "an outcome");
    if (!refused.rights) assert.match(refused.text, row.reason);
    else assert.equal(refused.rights, RIGHTS);
    assert.equal(refused.retryable, !!row.want.retryable);
    assert.equal(!!refused.failed, row.want.result === "error");
    assert.equal(refused.kind, row.kind);
    if (!r.s.removed) assert.ok(types(r.s).indexOf(row.told || "error") !== -1, "the session is told: " + types(r.s).join(","));
  });

  test("a start without a turn leaves the session not working: " + row.name, async function () {
    var r = await refusedStart(row);
    assert.equal(!!r.s.isProcessing, false);
  });

  test("send-input answers the refusal and records nothing as delivered: " + row.name, async function () {
    var w = world(row, 1);
    var s = session(w);
    await w.ready();
    var out = await w.input.sendInput({ projectSlug: "p", sessionId: String(s.localId), prompt: "go" });
    assert.equal(out.ok, false);
    assert.equal(out.result, row.want.result);
    assert.match(out.reason, row.reason);
    assert.equal(!!out.retryable, !!row.want.retryable);
    assert.equal(!!out.stopped, !!row.stopped);
    assert.equal(types(s).indexOf("user_message"), -1);
  });

  if (row.noOpen) return;
  test("open-session answers the refusal and leaves no empty session: " + row.name, async function () {
    var w = world(row, 1);
    var create = w.sm.createSession;
    await w.ready();
    w.sm.createSession = function (options) {
      var s = create(options);
      w.prepare(s);
      return s;
    };
    var before = w.sm.sessions.size;
    var out = await w.input.openSession({ projectSlug: "p", prompt: "go" });
    assert.equal(out.ok, false);
    assert.equal(out.result, row.want.result);
    assert.match(out.reason, row.reason);
    assert.equal(!!out.retryable, !!row.want.retryable);
    assert.equal(w.sm.sessions.size, before + (row.stays ? 1 : 0));
  });
});

test("a refused open takes no session's name, and a session somebody wrote into stays", async function () {
  var row = { prep: function (s) { s.settingsFile = GONE; } };
  var w = world(row);
  var holder = w.sm.createSession({ vendor: "claude", sessionName: "worker", activate: false });
  var create = w.sm.createSession;
  await w.ready();
  var written = false;
  w.sm.createSession = function (options) {
    var s = create(options);
    w.prepare(s);
    if (written) s.pendingMessages = [{ text: "from a person", messageId: "m-person" }];
    return s;
  };
  var held = Array.from(w.sm.sessions.keys());
  var out = await w.input.openSession({ projectSlug: "p", prompt: "go", sessionName: "worker" });
  assert.equal(out.result, "refused");
  assert.equal(holder.sessionName, "worker");
  assert.deepEqual(Array.from(w.sm.sessions.keys()), held);
  written = true;
  await w.input.openSession({ projectSlug: "p", prompt: "go" });
  assert.equal(w.sm.sessions.size, held.length + 1);
});

test("a stored session whose settings file is gone is answered refused with the file's own words", async function () {
  var w = world({});
  var s = w.sm.createSession({ vendor: "claude", settingsFile: GONE, activate: false });
  s.cliSessionId = "stored-1";
  w.sm.sendAndRecord(s, { type: "delta", text: "earlier" });
  w.sm.saveSessionFile(s);
  w.sm.sessions.delete(s.localId);
  await w.ready();
  var out = await w.input.sendInput({ projectSlug: "p", sessionId: "stored-1", prompt: "go" });
  assert.equal(out.result, "refused");
  assert.match(out.reason, /gone\.json/);
  assert.equal(!!out.retryable, false);
  assert.equal(exitCodeFor(out), exitCodeFor({ ok: false, result: "refused" }));
  assert.deepEqual(w.ledger.map(function (e) { return e.result; }), ["refused"]);
  assert.equal(Array.from(w.sm.sessions.values()).some(function (x) {
    return x.history.some(function (h) { return h.type === "user_message"; });
  }), false);
});

test("a stop with a message waiting behind it refuses the first and leaves the second turn running", async function () {
  var w;
  w = world({ during: function (world, s) {
    if (s.stopCount) return;
    sessionEnd.stopTurn(s);
    s.pendingMessages = [{ text: "after the stop", messageId: "m2", initiator: "trigger" }];
  } });
  var s = session(w);
  await w.ready();
  var out = await w.input.sendInput({ projectSlug: "p", sessionId: String(s.localId), prompt: "go" });
  assert.equal(out.result, "refused");
  assert.equal(s.isProcessing, true);
});

// A page of somebody who looks at another session, which counts what is unread,
// and one that shows the session, which gets its notices.
function watched(w, s) {
  w.watcher = { readyState: 0 };
  var notices = 0;
  w.viewer = { readyState: 1, _clagenticActiveSession: s.localId, send: function (data) { if (JSON.parse(data).type === "toast") notices++; } };
  return function () {
    return {
      lines: types(s),
      unread: (w.watcher._clagenticUnread || {})[s.localId] || 0,
      notices: notices,
    };
  };
}

// One session, the steps in order. `speaks`: the lines of a refusal are added,
// the session counts as unread once more and its pages get the notice.
var MIN = 60000;
var WAIT = [
  { name: "the first try of a scheduled input", by: "scheduled", speaks: true },
  { name: "its second try", by: "scheduled", speaks: false },
  { name: "its third try", by: "scheduled", speaks: false },
  { name: "a trigger file that waits there", by: "trigger", speaks: false },
  { name: "a loop's turn", by: "loop", speaks: false },
  { name: "a scheduled input sent now", by: "scheduled-now", speaks: false },
  { name: "a person writes", by: "human", speaks: true },
  { name: "the next try", by: "scheduled", speaks: false },
  { name: "a refusal that stays", by: "scheduled", stays: true, speaks: true, noNotice: true },
  { name: "load after it", by: "scheduled", speaks: true },
  { name: "a failure in the middle of the wait", by: "scheduled", fails: true, speaks: true, noNotice: true },
  { name: "load after the failure", by: "scheduled", speaks: true },
  { name: "a turn starts", by: "scheduled", starts: true },
  { name: "load after a turn", by: "scheduled", speaks: true },
  { name: "19 minutes later", by: "trigger", later: 19 * MIN, speaks: false },
  { name: "19 minutes after that one", by: "trigger", later: 19 * MIN, speaks: false },
  { name: "20 minutes after the last refusal", by: "trigger", later: 20 * MIN, speaks: true },
];

test("a session that waits for room says so once", async function (t) {
  var clock = 1e12;
  t.mock.method(Date, "now", function () { return clock; });
  var failing = false;
  var w = world({ during: function () { if (failing) throw new Error("no worker"); } });
  var s = session(w);
  var seen = watched(w, s);
  await w.ready();
  for (var step of WAIT) {
    clock += step.later || 1000;
    w.config = { memAvailableMinMB: step.starts || step.fails ? 0 : 1e12 };
    s.settingsFile = step.stays ? GONE : undefined;
    failing = !!step.fails;
    var before = seen();
    s.isProcessing = true;
    var outcome = await w.bridge.startQuery(s, "go", undefined, undefined, step.by, "m1");
    var after = seen();
    if (step.starts) {
      assert.equal(outcome, undefined, step.name);
      s.queryInstance.close();
      await s.streamPromise;
      s.queryInstance = null;
      continue;
    }
    assert.ok(outcome.refused.text, step.name + ": the caller is told");
    assert.equal(outcome.refused.retryable, !step.stays, step.name);
    assert.equal(!!s.isProcessing, false, step.name);
    assert.deepEqual(after.lines.slice(before.lines.length), step.speaks ? ["error", "done"] : [], step.name);
    assert.equal(after.unread - before.unread, step.speaks ? 1 : 0, step.name + ": unread");
    assert.equal(after.notices - before.notices, step.speaks && !step.noNotice ? 1 : 0, step.name + ": notice");
  }
});

// A notice goes to the pages that show the session, so one session's wait does
// not silence another's. Each step tries a session of its own.
var NEW_SESSIONS = [
  { name: "a trigger file's first try", by: "trigger" },
  { name: "the next one, moments later", by: "trigger" },
  { name: "a person writes", by: "human" },
];

test("each session that finds no room has a notice of its own", async function (t) {
  var clock = 1e12;
  t.mock.method(Date, "now", function () { return clock; });
  var w = world({ arrange: function (w) { w.config = { memAvailableMinMB: 1e12 }; } });
  await w.ready();
  for (var step of NEW_SESSIONS) {
    clock += 1000;
    var s = session(w);
    var seen = watched(w, s);
    var before = seen().notices;
    s.isProcessing = true;
    var outcome = await w.bridge.startQuery(s, "go", undefined, undefined, step.by, "m1");
    assert.equal(outcome.refused.retryable, true, step.name);
    assert.deepEqual(seen().lines, ["error", "done"], step.name);
    assert.equal(seen().notices - before, 1, step.name + ": notice");
  }
});

PLACES.filter(function (row) { return !row.stays; }).forEach(function (row) {
  var silent = row.want.retryable && row.want.result === "refused";
  test("a second try " + (silent ? "adds nothing" : "is told again") + ": " + row.name, async function () {
    var r = await refusedStart(row);
    var seen = watched(r.w, r.s);
    var before = seen();
    var again = await r.w.bridge.startQuery(r.s, "go", undefined, r.w.linuxUser, "trigger", "m2");
    assert.equal(again.refused.retryable, !!row.want.retryable);
    var after = seen();
    assert.equal(after.lines.length > before.lines.length, !silent);
    if (silent) assert.deepEqual([after.unread, after.notices], [before.unread, before.notices]);
  });
});
