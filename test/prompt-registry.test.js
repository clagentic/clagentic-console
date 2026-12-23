"use strict";
// Unit coverage for lib/prompt-registry.js, the single owner of every
// operator-prompt lifecycle, its kind adapters (lib/prompt-kinds/), and the
// server paths that delegate to it (paged history replay, the HTTP
// push-response endpoint, the WS response handler).

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { EventEmitter } = require("events");

var { createPromptRegistry, promptsFor } = require("../lib/prompt-registry");
var activityFeed = require("../lib/activity-feed");

// What a page is shown for a prompt is the activity feed's item (the notify
// bridge mirrors the registry's one notify() and its one resolve()): a real feed
// is installed, and its prompt items are what "notified" means here.
function makeFeed() {
  var feed = activityFeed.createActivityFeed({
    forEachConnection: function () {},
    projectAccess: { canAccess: function () { return true; } },
    isMultiUser: function () { return false; },
    itemsFile: path.join(os.tmpdir(), "prompt-registry-feed-" + process.pid + ".json"),
    acksFile: path.join(os.tmpdir(), "prompt-registry-acks-" + process.pid + ".json"),
    persistItems: function () { return Promise.resolve(); },
    persistAcks: function () { return Promise.resolve(); },
  });
  activityFeed.install(feed);
  return feed;
}

test.afterEach(function () {
  activityFeed.uninstall(activityFeed.installed());
});

function makeRegistry() {
  var recorded = [];
  var saved = [];
  var badgeRefreshes = 0;
  var sessions = new Map();
  var index = {};
  var feed = makeFeed();
  var pushes = [];
  var push = {
    sendPush: function (p) { pushes.push(p); },
    sendPushToUser: function (u, p) { pushes.push(p); },
  };
  var registry = createPromptRegistry({
    index: index,
    getPushModule: function () { return push; },
    getSession: function (id) { return sessions.get(id) || null; },
    sendAndRecord: function (session, msg) { recorded.push(msg); },
    saveSessionFile: function (session) { saved.push(session.localId); },
    onProcessingChanged: function () { badgeRefreshes++; },
  });
  function addSession(localId) {
    // Owned, so the push audience is the owner and never read from the host's
    // users store (an ownerless session reads it, and an absent file counts as
    // multi-user, which pushes to no one).
    var s = { localId: localId, queryInstance: null, ownerId: "u-registry-test" };
    sessions.set(localId, s);
    return s;
  }
  return {
    registry: registry, recorded: recorded, saved: saved, index: index,
    // The request ids the feed holds a prompt item for.
    notified: function () {
      return feed.list(function (item) { return item.source === "prompt"; }).map(function (item) { return item.requestId; });
    },
    // The pushes that closed a shown notification on the person's devices.
    pushCloses: function () { return pushes.filter(function (p) { return p.type === "notify_close"; }); },
    addSession: addSession, badgeRefreshes: function () { return badgeRefreshes; },
  };
}

function openBash(h, session, toolUseId, opts) {
  return h.registry.open(session, "permission", { toolName: "Bash", toolInput: { command: "make" }, vendor: "claude" },
    Object.assign({ toolUseId: toolUseId }, opts || {}));
}

var ASK_INPUT = { questions: [{ question: "Which target?" }, { question: "Notify?" }] };

// One opener per session-scoped kind, for the scope tests that hold for all.
var KIND_OPENERS = {
  permission: function (h, s, toolUseId) { return openBash(h, s, toolUseId); },
  plan: function (h, s, toolUseId) {
    return h.registry.open(s, "plan", { toolName: "ExitPlanMode", toolInput: { plan: "p" } }, { toolUseId: toolUseId });
  },
  ask_user: function (h, s, toolUseId) { return h.registry.open(s, "ask_user", { input: ASK_INPUT }, { toolUseId: toolUseId }); },
  elicitation: function (h, s, toolUseId) {
    return h.registry.open(s, "elicitation", { serverName: "srv", message: "?" }, { toolUseId: toolUseId });
  },
};

// A table keyed by ids from outside has no prototype and no entries left.
function assertEmptyTable(table) {
  assert.equal(Object.getPrototypeOf(table), null, "the table has no prototype");
  assert.deepEqual(Object.getOwnPropertyNames(table), []);
}

function eventsOf(h, type) {
  return h.recorded.filter(function (m) { return m.type === type; });
}

function isPending(h, requestId) {
  return !!h.registry.lookup(requestId);
}

test("open records the prompt, indexes it, notifies when asked, and refreshes the badge", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var opened = openBash(h, s, "tu-1", { notification: { title: "t" } });

  assert.ok(s.pendingPermissions[opened.requestId]);
  assert.equal(h.index[opened.requestId], 1);
  assert.deepEqual(eventsOf(h, "prompt_request"), [{
    type: "prompt_request", requestId: opened.requestId, kind: "permission", toolUseId: "tu-1",
    toolName: "Bash", toolInput: { command: "make" }, decisionReason: "", vendor: "claude",
    grantCover: "Every Bash call, whatever it does (whole-tool grant)",
    label: { project: "", session: "(untitled session)", agent: "" },
  }]);
  assert.deepEqual(h.notified(), [opened.requestId]);
  assert.equal(h.badgeRefreshes(), 1);
});

test("each kind keeps its prompts in its own store and the ask prompt takes its tool-use id", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var perm = KIND_OPENERS.permission(h, s, "tu-p");
  var plan = KIND_OPENERS.plan(h, s, "tu-plan");
  var ask = KIND_OPENERS.ask_user(h, s, "tu-ask");
  var el = KIND_OPENERS.elicitation(h, s);

  assert.ok(s.pendingPermissions[perm.requestId]);
  assert.ok(s.pendingPermissions[plan.requestId]);
  assert.equal(ask.requestId, "tu-ask");
  assert.ok(s.pendingAskUser["tu-ask"]);
  assert.ok(s.pendingElicitations[el.requestId]);
  assert.equal(h.registry.pendingCount(s), 4);
  assert.deepEqual(h.registry.pendingMessages(s).map(function (m) { return [m.type, m.kind]; }).sort(), [
    ["prompt_pending", "ask_user"], ["prompt_pending", "elicitation"], ["prompt_pending", "permission"], ["prompt_pending", "plan"],
  ]);
});

test("an answer settles exactly once; a second answer is stale and still retires the banner", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var opened = openBash(h, s, "tu-1", { notification: { title: "t", body: "b", slug: "p", push: { title: "t", body: "b" } } });
  assert.equal(h.pushCloses().length, 0);

  var first = h.registry.respond(opened.requestId, { decision: "allow" });
  var closedByFirst = h.pushCloses().length;
  assert.equal(closedByFirst, 1, "the answer closes the shown notification on the person's devices, once");
  var second = h.registry.respond(opened.requestId, { decision: "deny" });
  assert.equal(second.status, "stale");
  assert.equal(h.pushCloses().length, 1, "the stale second answer finds nothing left to close, and closes nothing twice");

  assert.equal(first.status, "resolved");
  assert.equal(second.status, "stale");
  assert.deepEqual(await opened.answer, { behavior: "allow", updatedInput: { command: "make" } });
  assert.deepEqual(eventsOf(h, "prompt_resolved"), [{ type: "prompt_resolved", requestId: opened.requestId, kind: "permission", decision: "allow" }]);
  assertEmptyTable(s.pendingPermissions);
  assert.equal(h.index[opened.requestId], undefined);
  // The prompt's feed item went with its answer: the stale second answer
  // retires nothing more and leaves no item behind.
  assert.deepEqual(h.notified(), []);
});

test("permission decisions map to the vendor outcome and anything unknown fails closed", async function () {
  var cases = [
    ["allow", { behavior: "allow", updatedInput: { command: "make" } }, "allow"],
    ["deny", { behavior: "deny", message: "User denied permission" }, "deny"],
    ["allow_accept_edits", { behavior: "deny", message: "User denied permission" }, "deny"],
    ["something-new", { behavior: "deny", message: "User denied permission" }, "deny"],
  ];
  for (var i = 0; i < cases.length; i++) {
    var h = makeRegistry();
    var opened = openBash(h, h.addSession(1), "tu");
    h.registry.respond(opened.requestId, { decision: cases[i][0] });
    assert.deepEqual(await opened.answer, cases[i][1], cases[i][0]);
    assert.equal(eventsOf(h, "prompt_resolved")[0].decision, cases[i][2], "the recorded decision is the applied one");
  }
});

test("plan decisions map to the vendor outcome and never grant anything", async function () {
  var cases = [
    [{ decision: "allow" }, { behavior: "allow", updatedInput: { plan: "p" } }],
    [{ decision: "allow_accept_edits" }, { behavior: "allow", updatedInput: { plan: "p" } }],
    [{ decision: "allow_clear_context", planContent: "x" }, { behavior: "deny", message: "User chose to clear context and restart" }],
    [{ decision: "deny_with_feedback", feedback: "use make test" }, { behavior: "deny", message: "use make test" }],
    [{ decision: "deny" }, { behavior: "deny", message: "User denied permission" }],
    // An older page's "Allow for session" banner button approves a plan.
    [{ decision: "allow_always" }, { behavior: "allow", updatedInput: { plan: "p" } }],
    [{ decision: "something-new" }, { behavior: "deny", message: "User denied permission" }],
  ];
  for (var i = 0; i < cases.length; i++) {
    var h = makeRegistry();
    var s = h.addSession(1);
    var opened = KIND_OPENERS.plan(h, s, "tu");
    var outcome = h.registry.respond(opened.requestId, cases[i][0]);
    assert.deepEqual(await opened.answer, cases[i][1], cases[i][0].decision);
    assert.equal(outcome.kind, "plan");
    assert.equal(s.allowedTools, undefined, "a plan answer grants nothing");
  }
});

test("an AskUserQuestion answer becomes the tool's input, keyed by question text; skip denies", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var ask = KIND_OPENERS.ask_user(h, s, "tu-ask");
  h.registry.respond("tu-ask", { answers: { 0: "prod", 1: "yes" } });
  var expected = Object.assign({}, ASK_INPUT, { answers: { "Which target?": "prod", "Notify?": "yes" } });
  assert.deepEqual(await ask.answer, { behavior: "allow", updatedInput: expected, updated_input: expected });
  assert.deepEqual(eventsOf(h, "prompt_resolved")[0], { type: "prompt_resolved", requestId: "tu-ask", kind: "ask_user", answers: { 0: "prod", 1: "yes" } });

  var skipped = KIND_OPENERS.ask_user(h, s, "tu-skip");
  h.registry.respond("tu-skip", { decision: "skip" });
  assert.deepEqual(await skipped.answer, { behavior: "deny", message: "The user skipped the question." });
  assert.equal(eventsOf(h, "prompt_resolved")[1].skipped, true);
});

test("an elicitation answer passes the content on but never records it", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var el = h.registry.open(s, "elicitation", {
    serverName: "srv", message: "?", requestedSchema: { type: "object", properties: { token: { type: "string" } } },
  });
  h.registry.respond(el.requestId, { action: "accept", content: { token: "secret" } });
  assert.deepEqual(await el.answer, { action: "accept", content: { token: "secret" } });
  assert.deepEqual(eventsOf(h, "prompt_resolved")[0], { type: "prompt_resolved", requestId: el.requestId, kind: "elicitation", action: "accept" });

  var rejected = KIND_OPENERS.elicitation(h, s);
  h.registry.respond(rejected.requestId, { action: "decline" });
  assert.deepEqual(await rejected.answer, { action: "reject" });
});

test("an answer is applied only to the kinds it names", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var ask = KIND_OPENERS.ask_user(h, s, "tu-ask");

  var outcome = h.registry.respond(ask.requestId, { decision: "allow" }, { kinds: ["permission", "plan"] });

  assert.equal(outcome.status, "stale");
  assert.ok(isPending(h, ask.requestId), "a response for another kind leaves the prompt pending");
});

test("allow_always writes the grant through the registry and flushes it", function () {
  var h = makeRegistry();
  var s = h.addSession(7);
  var opened = h.registry.open(s, "permission", { toolName: "Skill", toolInput: { skill: "deploy" } }, { toolUseId: "tu" });

  h.registry.respond(opened.requestId, { decision: "allow_always" });

  assert.equal(h.registry.isGranted(s, "Skill", { skill: "deploy" }), true);
  assert.equal(h.registry.isGranted(s, "Skill", { skill: "other" }), false, "a grant is scoped to its discriminator");
  assert.deepEqual(h.saved, [7]);
});

test("an answer finds its session by index, or falls back to the given session", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var opened = openBash(h, s, "tu");
  delete h.index[opened.requestId];

  assert.equal(h.registry.lookup(opened.requestId), null);
  assert.equal(h.registry.lookup(opened.requestId, s).session, s);
});

test("an abort cancels with reason aborted; a relayed expiry cancels with reason expired", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var ac = new AbortController();
  var aborted = openBash(h, s, "tu-a", { signal: ac.signal });
  var ex = new AbortController();
  var expired = openBash(h, s, "tu-e", { signal: ex.signal });

  ac.abort();
  ex.abort("expired");

  assert.deepEqual(await aborted.answer, { behavior: "deny", message: "Request cancelled" });
  assert.deepEqual(await expired.answer, { behavior: "deny", message: "Permission request timed out" });
  assert.deepEqual(eventsOf(h, "prompt_cancel").map(function (m) { return m.reason; }), ["aborted", "expired"]);
});

test("a signal that is already aborted is answered as cancelled and never becomes a prompt, for every kind", async function () {
  var { KINDS } = require("../lib/prompt-kinds");
  var names = Object.keys(KIND_OPENERS);
  for (var i = 0; i < names.length; i++) {
    var h = makeRegistry();
    var s = h.addSession(1);
    var ac = new AbortController();
    ac.abort();
    var req = names[i] === "permission" || names[i] === "plan"
      ? { toolName: names[i] === "plan" ? "ExitPlanMode" : "Bash", toolInput: {} }
      : names[i] === "ask_user" ? { input: ASK_INPUT } : { serverName: "srv" };
    var opened = h.registry.open(s, names[i], req, { toolUseId: "tu", signal: ac.signal, notification: { title: "t" } });

    assert.equal(opened.pending, false, names[i]);
    assert.equal(isPending(h, opened.requestId), false, names[i]);
    assert.deepEqual(h.recorded, [], names[i] + ": nothing is broadcast or recorded, so no client history holds a phantom prompt");
    assert.deepEqual(h.notified(), [], names[i] + ": no feed item for a prompt that never waited");
    assert.deepEqual(Object.keys(h.index), [], names[i] + ": nothing is indexed");
    assert.equal(h.badgeRefreshes(), 0, names[i]);
    assert.deepEqual(await opened.answer, KINDS[names[i]].cancelled("aborted"), names[i] + ": the callback gets the kind's cancelled answer");
  }
});

test("a settled prompt detaches its abort listener", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var ac = new AbortController();
  var opened = openBash(h, s, "tu", { signal: ac.signal });
  h.registry.respond(opened.requestId, { decision: "allow" });

  ac.abort();

  assert.equal(eventsOf(h, "prompt_cancel").length, 0);
  assert.equal((await opened.answer).behavior, "allow");
});

test("a project-scope extension command resolves with its result, or null once it times out", async function (t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  var h = makeRegistry();
  var answered = h.registry.open(null, "extension", { command: "tab_console", args: {} });
  var unanswered = h.registry.open(null, "extension", { command: "tab_page_text", args: {} }, { timeoutMs: 500 });

  assert.equal(h.registry.respond(answered.requestId, { result: { lines: 3 } }, { kinds: ["extension"] }).status, "resolved");
  t.mock.timers.tick(500);

  assert.deepEqual(await answered.answer, { lines: 3 });
  assert.equal(await unanswered.answer, null);
  assert.deepEqual(h.recorded, [], "extension commands are never recorded");
  assert.equal(h.registry.respond(unanswered.requestId, { result: 1 }, { kinds: ["extension"] }).status, "stale");
});

test("the turn boundary ends top-level prompts of every kind and keeps a tracked sub-agent's", async function () {
  var names = Object.keys(KIND_OPENERS).filter(function (k) { return k !== "elicitation"; });
  for (var i = 0; i < names.length; i++) {
    var h = makeRegistry();
    var s = h.addSession(1);
    h.registry.taskStarted(s, "task-1");
    h.registry.noteSubagentTool(s, "tu-sub", "task-1");
    var sub = KIND_OPENERS[names[i]](h, s, "tu-sub");
    var top = KIND_OPENERS[names[i]](h, s, "tu-top");

    h.registry.endTurn(s);

    assert.ok(isPending(h, sub.requestId), names[i] + ": the sub-agent's prompt survives the parent turn");
    assert.equal(isPending(h, top.requestId), false, names[i]);
    assert.deepEqual(eventsOf(h, "prompt_cancel").map(function (m) { return [m.requestId, m.kind, m.reason]; }), [[top.requestId, names[i], "turn_ended"]]);
  }
  var he = makeRegistry();
  var el = KIND_OPENERS.elicitation(he, he.addSession(1));
  he.registry.endTurn(he.registry.lookup(el.requestId).session);
  assert.deepEqual(await el.answer, { action: "reject" }, "an elicitation, which has no owner, ends with its turn and rejects");
});

test("a sub-agent prompt made after an earlier turn boundary is still the sub-agent's", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  h.registry.taskStarted(s, "task-1");
  h.registry.endTurn(s);
  h.registry.noteSubagentTool(s, "tu-late", "task-1");
  var late = openBash(h, s, "tu-late");

  h.registry.endTurn(s);

  assert.ok(isPending(h, late.requestId), "Task tracking is not trimmed by a turn that had nothing to keep");
});

test("a prompt owned by a Task that is not tracked is treated as top-level", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  h.registry.noteSubagentTool(s, "tu-sub", "task-unknown");
  var sub = openBash(h, s, "tu-sub");

  h.registry.endTurn(s);

  assert.equal(isPending(h, sub.requestId), false);
});

test("a Task that ends while its prompt is pending stays tracked until the prompt settles", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  h.registry.taskStarted(s, "task-1");
  h.registry.noteSubagentTool(s, "tu-sub", "task-1");
  h.registry.noteSubagentTool(s, "tu-done", "task-1");
  var sub = openBash(h, s, "tu-sub");

  h.registry.taskEnded(s, "task-1");
  assert.equal(s.activeTaskToolIds["task-1"], "ending");
  assert.equal(s.subagentToolOwners["tu-sub"], "task-1");
  assert.equal(s.subagentToolOwners["tu-done"], undefined, "unreferenced ownership is pruned at once");

  h.registry.endTurn(s);
  h.registry.endQuery(s, null, true);
  assert.ok(isPending(h, sub.requestId), "an ending Task still keeps its prompt across the turn and the query");

  h.registry.respond(sub.requestId, { decision: "allow" });
  assert.equal(s.activeTaskToolIds["task-1"], undefined);
  assert.equal(s.subagentToolOwners["tu-sub"], undefined);
});

test("query end keeps a tracked sub-agent's prompt answerable and its Task tracked", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var query = {};
  s.queryInstance = query;
  h.registry.taskStarted(s, "task-1");
  h.registry.taskStarted(s, "task-idle");
  h.registry.noteSubagentTool(s, "tu-sub", "task-1");
  var sub = KIND_OPENERS.ask_user(h, s, "tu-sub");
  var top = openBash(h, s, "tu-top");

  h.registry.endTurn(s);
  h.registry.endQuery(s, query, true);

  assert.ok(isPending(h, sub.requestId));
  assert.equal(isPending(h, top.requestId), false);
  assert.deepEqual(Object.keys(s.activeTaskToolIds), ["task-1"], "a Task that owns nothing is forgotten with its query");
  assert.equal(h.registry.respond(sub.requestId, { answers: { 0: "prod" } }).status, "resolved");
  assert.equal((await sub.answer).behavior, "allow");
});

test("query end ends only that query's prompts; an owner also ends unstamped ones", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var oldQuery = {};
  var newQuery = {};
  s.queryInstance = oldQuery;
  openBash(h, s, "tu-old");
  s.queryInstance = newQuery;
  var fromNew = openBash(h, s, "tu-new");
  s.queryInstance = null;
  var unstamped = openBash(h, s, "tu-none");
  h.registry.taskStarted(s, "task-1");

  h.registry.endQuery(s, oldQuery, false);
  assert.deepEqual(Object.keys(s.pendingPermissions).sort(), [fromNew.requestId, unstamped.requestId].sort());
  assert.equal(s.activeTaskToolIds["task-1"], true, "a superseded query does not touch the session's Task tracking");

  h.registry.endQuery(s, newQuery, true);
  assertEmptyTable(s.pendingPermissions);
  assertEmptyTable(s.activeTaskToolIds);
  assert.ok(eventsOf(h, "prompt_cancel").every(function (m) { return m.reason === "query_ended"; }));
});

test("a new query forgets Tasks that own nothing and keeps one whose prompt is still open", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  h.registry.taskStarted(s, "task-owner");
  h.registry.taskStarted(s, "task-idle");
  h.registry.noteSubagentTool(s, "tu-sub", "task-owner");
  openBash(h, s, "tu-sub");

  h.registry.beginQuery(s);

  assert.deepEqual(Object.keys(s.activeTaskToolIds), ["task-owner"]);
});

test("cancelSession without recording settles every resolver and emits no event", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var a = openBash(h, s, "tu-a");
  var ask = KIND_OPENERS.ask_user(h, s, "tu-ask");

  h.registry.cancelSession(s, "session_deleted", { record: false });

  assert.deepEqual(await a.answer, { behavior: "deny", message: "Session deleted" });
  assert.deepEqual(await ask.answer, { behavior: "deny", message: "Cancelled" });
  assert.equal(eventsOf(h, "prompt_cancel").length, 0);
  assert.deepEqual(h.notified(), [], "every prompt's feed item is withdrawn");
});

test("shutdown ends every pending prompt, recorded, sub-agent ones included", async function () {
  var h = makeRegistry();
  var s1 = h.addSession(1);
  var s2 = h.addSession(2);
  h.registry.taskStarted(s1, "task-1");
  h.registry.noteSubagentTool(s1, "tu-sub", "task-1");
  var sub = openBash(h, s1, "tu-sub");
  var el = KIND_OPENERS.elicitation(h, s2);
  var ext = h.registry.open(null, "extension", { command: "tab_console" }, { timeoutMs: 60000 });

  h.registry.shutdown();

  assert.deepEqual(await sub.answer, { behavior: "deny", message: "Daemon shut down" });
  assert.deepEqual(await el.answer, { action: "reject" });
  assert.equal(await ext.answer, null);
  assert.deepEqual(eventsOf(h, "prompt_cancel").map(function (m) { return m.reason; }), ["shutdown", "shutdown"]);
  assert.equal(h.registry.pendingCount(s1) + h.registry.pendingCount(s2), 0);
});

test("a hand-built record in a session store is classified by its store", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var got = null;
  s.pendingPermissions = { legacy: { resolve: function (v) { got = v; }, requestId: "legacy", toolName: "Bash", toolInput: {} } };
  h.index.legacy = 1;

  assert.equal(h.registry.respond("legacy", { decision: "deny" }).kind, "permission");
  assert.deepEqual(got, { behavior: "deny", message: "User denied permission" });
});

test("replayAnnotator stamps the authoritative state on every prompt opener, from any recorded shape", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var live = openBash(h, s, "tu-live");
  var liveAsk = KIND_OPENERS.ask_user(h, s, "tu-ask-live");
  var history = [
    { type: "prompt_request", requestId: "r-allowed", kind: "permission" },
    { type: "permission_request", requestId: "r-cancelled" },
    { type: "permission_request", requestId: "r-lost" },
    { type: "prompt_request", requestId: live.requestId, kind: "permission" },
    { type: "elicitation_request", requestId: "r-el" },
    { type: "tool_executing", id: "tu-ask-old", name: "AskUserQuestion", input: ASK_INPUT },
    { type: "tool_executing", id: "tu-ask-live", name: "AskUserQuestion", input: ASK_INPUT },
    { type: "tool_executing", id: "tu-bash", name: "Bash", input: {} },
    { type: "prompt_resolved", requestId: "r-allowed", kind: "permission", decision: "allow_always" },
    { type: "permission_cancel", requestId: "r-cancelled", reason: "turn_ended" },
    { type: "elicitation_resolved", requestId: "r-el", action: "accept" },
    { type: "ask_user_answered", toolId: "tu-ask-old", answers: { 0: "prod" } },
    { type: "delta", text: "x" },
  ];

  history.push({ type: "done", code: 0 });
  var annotate = h.registry.replayAnnotator(s, history, 0);
  var states = history.slice(0, 7).map(function (it) { return annotate(it).promptState; });

  assert.deepEqual(states, [
    { state: "resolved", decision: "allow_always" },
    { state: "cancelled", reason: "turn_ended", source: "unspecified" },
    { state: "cancelled", reason: "stale", source: "unspecified" },
    { state: "pending" },
    { state: "resolved", action: "accept" },
    { state: "resolved", answers: { 0: "prod" } },
    { state: "pending" },
  ]);
  assert.equal(annotate(history[7]), history[7], "an ordinary tool call is untouched");
  assert.equal(history[0].promptState, undefined, "stored history is not mutated");
  assert.equal(annotate(history[12]), history[12]);
  assert.ok(liveAsk);
});

test("an AskUserQuestion card whose prompt has not opened yet is called stale only once its turn has ended", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var opening = { type: "tool_executing", id: "tu-opening", name: "AskUserQuestion", input: ASK_INPUT };
  var abandoned = { type: "tool_executing", id: "tu-abandoned", name: "AskUserQuestion", input: ASK_INPUT };

  var midTurn = h.registry.replayAnnotator(s, [abandoned, { type: "delta", text: "x" }, opening], 0);
  assert.equal(midTurn(opening).promptState, undefined, "the vendor may still open it: no state is claimed");

  var afterTurn = h.registry.replayAnnotator(s, [abandoned, { type: "result" }, opening], 0);
  assert.deepEqual(afterTurn(abandoned).promptState, { state: "cancelled", reason: "stale", source: "unspecified" });
  assert.equal(afterTurn(opening).promptState, undefined);
});

test("a WS answer is applied only to a session the answering user can see", function () {
  withHome(function (tmpHome, sessionsModule) {
    var sent = [];
    var sendTo = function (ws, msg) { sent.push(msg); };
    var sm = sessionsModule.createSessionManager({ cwd: tmpHome, send: function () {}, sendTo: sendTo, sendEach: function () {} });
    var handlers = attachSessionsFor(tmpHome, sm, sendTo);
    var session = sm.createSessionRaw({ ownerId: "u-owner", sessionVisibility: "private" });
    var opened = sm.prompts.open(session, "permission", { toolName: "Bash", toolInput: { command: "make" } });

    handlers.handleSessionsMessage({ _clagenticUser: { id: "u-other" } }, { type: "prompt_response", requestId: opened.requestId, kind: "permission", decision: "allow" });
    assert.ok(sm.prompts.lookup(opened.requestId), "another user's answer does not reach a private session");
    assert.equal(sent[sent.length - 1].reason, "stale");

    handlers.handleSessionsMessage({ _clagenticUser: { id: "u-owner" } }, { type: "prompt_response", requestId: opened.requestId, kind: "permission", decision: "deny" });
    assert.equal(sm.prompts.lookup(opened.requestId), null, "the owner's answer does");
    sm.destroy();
    return opened.answer;
  });
});

test("promptsFor attaches one registry to a lightweight session manager", function () {
  var recorded = [];
  var sm = {
    sessions: new Map(),
    sendAndRecord: function (s, m) { recorded.push(m); },
    saveSessionFile: function () {},
  };
  var reg = promptsFor(sm);
  assert.equal(promptsFor(sm), reg);
  var s = { localId: 3 };
  sm.sessions.set(3, s);
  var opened = reg.open(s, "permission", { toolName: "Bash", toolInput: {} });
  assert.equal(sm.permissionRequestIndex[opened.requestId], 3);
  assert.equal(reg.respond(opened.requestId, { decision: "deny" }).status, "resolved");
});

// --- Server paths that delegate to the registry -------------------------

function withHome(fn) {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-prompt-registry-"));
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  var origHome = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = tmpHome;
  var sessionsModule;
  try {
    sessionsModule = require("../lib/sessions");
  } finally {
    if (origHome === undefined) delete process.env.CLAGENTIC_HOME;
    else process.env.CLAGENTIC_HOME = origHome;
  }
  try {
    return fn(tmpHome, sessionsModule);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function attachSessionsFor(tmpHome, sm, sendTo, sdk) {
  var { attachSessions } = require("../lib/project-sessions");
  return attachSessions({
    cwd: tmpHome, slug: "test-prompt-registry", osUsers: false, currentVersion: "0.0.0",
    sm: sm, sdk: sdk || null, tm: null, clients: [], opts: {},
    send: function () {}, sendTo: sendTo, sendToAdmins: function () {},
    sendToSession: function () {}, sendToSessionOthers: function () {},
    usersModule: { isMultiUser: function () { return false; } },
    userPresence: null, pushModule: null,
    getSessionForWs: function (ws) { return ws._session || null; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: function () { return true; },
    getOsUserInfoForWs: function () { return null; },
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: function () {}, broadcastPresence: function () {},
    adapter: null, getProjectList: function () { return []; },
    getProjectCount: function () { return 0; }, getScheduleCount: function () { return 0; },
  });
}

// 120 filler entries, then request, user message, resolution: the last-turn
// start lands on the user message, so the first page carries the resolution
// and an older page carries the request.
test("an older history page carries the prompt's authoritative state", function () {
  withHome(function (tmpHome, sessionsModule) {
    var sent = [];
    var sendTo = function (ws, msg) { sent.push(msg); };
    var sm = sessionsModule.createSessionManager({ cwd: tmpHome, send: function () {}, sendTo: sendTo, sendEach: function () {} });
    var handlers = attachSessionsFor(tmpHome, sm, sendTo);
    var session = sm.createSessionRaw({});
    var history = [];
    for (var i = 0; i < 120; i++) history.push({ type: "delta", text: "x" + i });
    history.push({ type: "prompt_request", requestId: "req-1", kind: "permission", toolName: "Write", toolInput: { file_path: "/tmp/x" } });
    history.push({ type: "user_message", text: "typed while the card was open" });
    history.push({ type: "prompt_resolved", requestId: "req-1", kind: "permission", decision: "allow" });
    session.history = history;
    session._historyLoaded = true;
    session._historyBaseIndex = 0;
    sm.sessions.set(session.localId, session);

    sm.replayHistory(session, undefined, {});
    var meta = sent.filter(function (m) { return m.type === "history_meta"; })[0];
    handlers.handleSessionsMessage({ _session: session }, { type: "load_more_history", before: meta.from });

    var page = sent.filter(function (m) { return m.type === "history_prepend"; })[0];
    var req = page.items.filter(function (it) { return it.type === "prompt_request"; })[0];
    assert.deepEqual(req.promptState, { state: "resolved", decision: "allow" });
    assert.equal(history[120].promptState, undefined, "stored history is not mutated");
    sm.destroy();
  });
});

test("a WS prompt_response must name the prompt's kind; a mismatch is answered stale", function () {
  withHome(function (tmpHome, sessionsModule) {
    var sent = [];
    var sendTo = function (ws, msg) { sent.push(msg); };
    var sm = sessionsModule.createSessionManager({ cwd: tmpHome, send: function () {}, sendTo: sendTo, sendEach: function () {} });
    var handlers = attachSessionsFor(tmpHome, sm, sendTo);
    var session = sm.createSessionRaw({});
    sm.sessions.set(session.localId, session);
    var ask = sm.prompts.open(session, "ask_user", { input: ASK_INPUT }, { toolUseId: "tu-ask" });
    var ws = { _session: session };

    handlers.handleSessionsMessage(ws, { type: "prompt_response", requestId: "tu-ask", kind: "permission", decision: "allow" });
    handlers.handleSessionsMessage(ws, { type: "prompt_response", requestId: "tu-ask", decision: "allow" });
    assert.ok(sm.prompts.lookup("tu-ask"), "neither a wrong nor a missing kind answers the prompt");
    assert.deepEqual(sent.filter(function (m) { return m.reason === "stale"; }).map(function (m) { return m.type; }), ["prompt_cancel", "prompt_cancel"]);

    handlers.handleSessionsMessage(ws, { type: "ask_user_response", toolId: "tu-ask", answers: { 0: "prod" } });
    assert.equal(sm.prompts.lookup("tu-ask"), null, "the older ask_user_response alias still answers");
    sm.destroy();
    return ask.answer;
  });
});

test("a WS acceptance missing a required field settles nothing and re-offers the prompt to the responder", async function () {
  var answer = withHome(function (tmpHome, sessionsModule) {
    var sent = [];
    var sendTo = function (ws, msg) { sent.push(msg); };
    var sm = sessionsModule.createSessionManager({ cwd: tmpHome, send: function () {}, sendTo: sendTo, sendEach: function () {} });
    var handlers = attachSessionsFor(tmpHome, sm, sendTo);
    var session = sm.createSessionRaw({});
    sm.sessions.set(session.localId, session);
    var schema = { type: "object", properties: { token: { type: "string" }, note: { type: "string" } }, required: ["token"] };
    var el = sm.prompts.open(session, "elicitation", { serverName: "srv", message: "?", requestedSchema: schema });
    var ws = { _session: session };

    handlers.handleSessionsMessage(ws, { type: "prompt_response", requestId: el.requestId, kind: "elicitation", action: "accept", content: { note: "n" } });
    assert.ok(sm.prompts.lookup(el.requestId), "an incomplete form is not passed on");
    var reoffer = sent.filter(function (m) { return m.requestId === el.requestId; });
    assert.deepEqual(reoffer.map(function (m) { return m.type; }), ["prompt_pending"], "the responder's card is told the prompt is still open");

    handlers.handleSessionsMessage(ws, { type: "prompt_response", requestId: el.requestId, kind: "elicitation", action: "accept", content: { token: "t" } });
    assert.equal(sm.prompts.lookup(el.requestId), null);
    sm.destroy();
    return el.answer;
  });
  assert.deepEqual(await answer, { action: "accept", content: { token: "t" } });
});

function postJson(handleHTTP, urlPath, body, user) {
  var req = new EventEmitter();
  req.method = "POST";
  req._clagenticUser = user || null;
  req._clagenticAdmit = function () { return { user: user || null }; };
  var res = {
    status: null, body: null,
    writeHead: function (code) { this.status = code; },
    end: function (b) { this.body = b; this.done(); },
  };
  var finished = new Promise(function (resolve) { res.done = resolve; });
  handleHTTP(req, res, urlPath);
  req.emit("data", JSON.stringify(body));
  req.emit("end");
  return finished.then(function () { return res; });
}

test("the HTTP push response answers tool approvals with allow or deny only, and 404s anything else", async function () {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-prompt-http-"));
  try {
    var saved = [];
    var sm = {
      sessions: new Map(),
      sendAndRecord: function () {},
      saveSessionFile: function (s) { saved.push(s.localId); },
    };
    var session = { localId: 5 };
    sm.sessions.set(5, session);
    var bash = promptsFor(sm).open(session, "permission", { toolName: "Bash", toolInput: { command: "make" } });
    var ask = promptsFor(sm).open(session, "ask_user", { input: ASK_INPUT }, { toolUseId: "tu-ask" });
    var { attachHTTP } = require("../lib/project-http");
    var http = attachHTTP({ cwd: tmpHome, slug: "s", sm: sm, send: function () {} });

    var grant = await postJson(http.handleHTTP, "/api/permission-response", { requestId: bash.requestId, decision: "allow_always" });
    assert.equal(grant.status, 400, "no session grant over HTTP");
    assert.ok(promptsFor(sm).lookup(bash.requestId), "a refused decision leaves the request pending");

    var wrongKind = await postJson(http.handleHTTP, "/api/permission-response", { requestId: ask.requestId, decision: "allow" });
    assert.equal(wrongKind.status, 404, "HTTP answers tool approvals only");
    assert.ok(promptsFor(sm).lookup(ask.requestId));

    var ok = await postJson(http.handleHTTP, "/api/permission-response", { requestId: bash.requestId, decision: "allow" });
    var stale = await postJson(http.handleHTTP, "/api/permission-response", { requestId: bash.requestId, decision: "deny" });
    assert.equal(ok.status, 200);
    assert.equal(stale.status, 404);
    assert.deepEqual(await bash.answer, { behavior: "allow", updatedInput: { command: "make" } });
    assert.equal(promptsFor(sm).isGranted(session, "Bash", {}), false);
    assert.deepEqual(saved, []);

    var denied = promptsFor(sm).open(session, "permission", { toolName: "Bash", toolInput: { command: "rm" } });
    await postJson(http.handleHTTP, "/api/permission-response", { requestId: denied.requestId, decision: "deny" });
    assert.deepEqual(await denied.answer, { behavior: "deny", message: "Denied via push notification" });
    promptsFor(sm).cancelSession(session, "session_deleted", { record: false });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// --- one answer path: effects, access, exposure ----------------------------

async function withHomeAsync(fn) {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-prompt-paths-"));
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) {
    delete require.cache[require.resolve(m)];
  });
  var origHome = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = tmpHome;
  var sessionsModule;
  try {
    sessionsModule = require("../lib/sessions");
  } finally {
    if (origHome === undefined) delete process.env.CLAGENTIC_HOME;
    else process.env.CLAGENTIC_HOME = origHome;
  }
  try {
    return await fn(tmpHome, sessionsModule);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

test("every answer path runs the registry's resolution effects: a plan answered over HTTP gets them too", async function () {
  await withHomeAsync(async function (tmpHome, sessionsModule) {
    var sm = sessionsModule.createSessionManager({ cwd: tmpHome, send: function () {}, sendTo: function () {}, sendEach: function () {} });
    var modes = [];
    attachSessionsFor(tmpHome, sm, function () {}, { setPermissionMode: function (s, mode) { modes.push(mode); } });
    var { attachHTTP } = require("../lib/project-http");
    var http = attachHTTP({ cwd: tmpHome, slug: "s", sm: sm, send: function () {} });
    var session = sm.createSessionRaw({});
    sm.sessions.set(session.localId, session);

    var viaCard = sm.prompts.open(session, "plan", { toolName: "ExitPlanMode", toolInput: { plan: "p" } });
    sm.prompts.respond(viaCard.requestId, { decision: "allow_accept_edits" }, { responder: null });
    assert.deepEqual(modes, ["acceptEdits"], "a plan decision's side effect runs inside respond(), not in one caller");
    assert.equal(session.permissionMode, "acceptEdits", "the answering session's own mode changes");
    assert.notEqual(sm.currentPermissionMode, "acceptEdits", "the project default does not");

    var seen = [];
    sm.prompts.onResolved(function (outcome, responder) { seen.push([outcome.kind, outcome.response.decision, responder]); });
    var viaPush = sm.prompts.open(session, "plan", { toolName: "ExitPlanMode", toolInput: { plan: "q" } });
    var res = await postJson(http.handleHTTP, "/api/permission-response", { requestId: viaPush.requestId, decision: "allow" });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [["plan", "allow", null]], "the HTTP route reaches the same effects as the card");
    assert.deepEqual(await viaPush.answer, { behavior: "allow", updatedInput: { plan: "q" } });
    sm.destroy();
    await viaCard.answer;
  });
});

test("the HTTP push route refuses a user who cannot see the prompt's session, without touching it", async function () {
  await withHomeAsync(async function (tmpHome, sessionsModule) {
    var sm = sessionsModule.createSessionManager({ cwd: tmpHome, send: function () {}, sendTo: function () {}, sendEach: function () {} });
    var { attachHTTP } = require("../lib/project-http");
    var http = attachHTTP({ cwd: tmpHome, slug: "s", sm: sm, send: function () {} });
    var session = sm.createSessionRaw({ ownerId: "u-owner", sessionVisibility: "private" });
    sm.sessions.set(session.localId, session);
    var opened = sm.prompts.open(session, "permission", { toolName: "Bash", toolInput: { command: "make" } });

    var other = await postJson(http.handleHTTP, "/api/permission-response", { requestId: opened.requestId, decision: "allow" }, { id: "u-other" });
    assert.equal(other.status, 404, "answered as not found, the same as the WS path's stale reply");
    assert.ok(sm.prompts.lookup(opened.requestId), "the prompt is untouched");

    var owner = await postJson(http.handleHTTP, "/api/permission-response", { requestId: opened.requestId, decision: "deny" }, { id: "u-owner" });
    assert.equal(owner.status, 200);
    assert.deepEqual(await opened.answer, { behavior: "deny", message: "Denied via push notification" });
    sm.destroy();
  });
});

test("lookup and respond expose a deep-frozen copy of the request, never the record or its resolver", async function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var opened = openBash(h, s, "tu-1");

  var found = h.registry.lookup(opened.requestId);
  assert.equal(found.session, s);
  assert.equal(found.prompt.kind, "permission");
  assert.equal(found.prompt.toolUseId, "tu-1");
  assert.deepEqual(found.prompt.request, {
    toolName: "Bash", toolInput: { command: "make" }, decisionReason: "", vendor: "claude",
    grantCover: "Every Bash call, whatever it does (whole-tool grant)",
  });
  assert.equal(found.record, undefined);
  assert.equal(found.prompt.resolve, undefined);
  assert.throws(function () { found.prompt.request.toolInput.command = "rm -rf"; }, TypeError);
  assert.throws(function () { found.prompt.request = {}; }, TypeError);

  var outcome = h.registry.respond(opened.requestId, { decision: "allow" });
  assert.equal(outcome.record, undefined);
  assert.ok(Object.isFrozen(outcome.prompt));
  assert.deepEqual(await opened.answer, { behavior: "allow", updatedInput: { command: "make" } }, "the vendor gets the input as requested");
});

test("open reports whether the prompt is still pending, so nothing announces one that ended at once", function () {
  var h = makeRegistry();
  var s = h.addSession(1);
  var ac = new AbortController();
  ac.abort();
  assert.equal(openBash(h, s, "tu-dead", { signal: ac.signal }).pending, false);
  assert.equal(openBash(h, s, "tu-live").pending, true);
  assert.equal(h.registry.open(null, "extension", { command: "x" }, { timeoutMs: 10 }).pending, true);
  h.registry.shutdown();
});

var MULTI_INPUT = {
  questions: [
    { question: "Which targets?", multiSelect: true, options: [{ label: "staging, eu" }, { label: "prod" }, { label: "qa" }] },
    { question: "Notify?", options: [{ label: "yes" }, { label: "no" }] },
  ],
};

test("an AskUserQuestion answer is held to the questions asked: chosen labels, bounded text, nothing else", async function () {
  var limits = require("../lib/prompt-kinds/answer-limits");
  var h = makeRegistry();
  var s = h.addSession(1);

  var ask = h.registry.open(s, "ask_user", { input: MULTI_INPUT }, { toolUseId: "tu-multi" });
  h.registry.respond("tu-multi", { answers: { 0: ["prod", "staging, eu", "not-an-option", "prod"], 1: "  yes  ", 7: "stray" } });
  var expected = Object.assign({}, MULTI_INPUT, { answers: { "Which targets?": "prod, staging, eu", "Notify?": "yes" } });
  assert.deepEqual(await ask.answer, { behavior: "allow", updatedInput: expected, updated_input: expected },
    "the CLI gets one joined string per question; unknown labels, duplicates and unasked questions are dropped");
  assert.deepEqual(eventsOf(h, "prompt_resolved")[0].answers, { 0: ["prod", "staging, eu"], 1: "yes" },
    "the recorded answer keeps the chosen labels as a list, so a replay can show them exactly");

  var cases = [
    [{ 1: ["yes"] }, "a list for a single-choice question"],
    [{ 1: "x".repeat(limits.MAX_ANSWER_CHARS + 1) }, "text over the bound"],
    [{ 1: "   " }, "blank text"],
    [{ 1: { text: "yes" } }, "a non-string answer"],
    [{ 0: [] }, "an empty choice"],
  ];
  for (var i = 0; i < cases.length; i++) {
    var p = h.registry.open(s, "ask_user", { input: MULTI_INPUT }, { toolUseId: "tu-bad-" + i });
    h.registry.respond("tu-bad-" + i, { answers: cases[i][0] });
    assert.deepEqual(await p.answer, { behavior: "deny", message: "The user skipped the question." },
      cases[i][1] + " is no answer, and no answer at all is a skip");
  }
  var older = h.registry.open(s, "ask_user", { input: MULTI_INPUT }, { toolUseId: "tu-older" });
  h.registry.respond("tu-older", { answers: { 0: "prod, qa" } });
  assert.equal((await older.answer).updatedInput.answers["Which targets?"], "prod, qa", "an older page's joined string is still accepted");
});

test("elicitation content is held to the requested schema: declared fields of the declared type only", async function () {
  var limits = require("../lib/prompt-kinds/answer-limits");
  var h = makeRegistry();
  var s = h.addSession(1);
  var schema = {
    type: "object",
    properties: {
      name: { type: "string", maxLength: 5 },
      count: { type: "integer" },
      ratio: { type: "number" },
      enabled: { type: "boolean" },
      region: { type: "string", enum: ["eu", "us"] },
      note: { type: "string" },
    },
  };
  function submit(content) {
    var el = h.registry.open(s, "elicitation", { serverName: "srv", requestedSchema: schema });
    h.registry.respond(el.requestId, { action: "accept", content: content });
    return el.answer;
  }

  assert.deepEqual(await submit({ name: "abc", count: 3, ratio: 1.5, enabled: false, region: "eu" }),
    { action: "accept", content: { name: "abc", count: 3, ratio: 1.5, enabled: false, region: "eu" } });
  assert.deepEqual(await submit({ name: "toolong", count: 1.5, ratio: "2", enabled: "true", region: "apac", extra: 1 }),
    { action: "accept", content: {} }, "every field that does not fit its schema is dropped, never coerced");
  assert.deepEqual(await submit({ ratio: Infinity, note: "y".repeat(limits.MAX_ANSWER_CHARS + 1) }), { action: "accept", content: {} });
  assert.deepEqual(await submit({}), { action: "accept", content: {} }, "fields the operator left empty stay absent");

  var urlMode = h.registry.open(s, "elicitation", { serverName: "srv", mode: "url", url: "https://example.test/auth" });
  h.registry.respond(urlMode.requestId, { action: "accept", content: { injected: true } });
  assert.deepEqual(await urlMode.answer, { action: "accept", content: {} }, "a URL approval carries no content");
});
