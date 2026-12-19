"use strict";

// The notification core (lib/notify/): target model, tags, payloads, close on
// resolve, and the prompt registry's resolve wiring. What a page shows for the
// same call is the activity feed's item, mirrored by the bridge around the core.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

process.env.CLAGENTIC_CONSOLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "notify-core-"));

var notify = require("../lib/notify");
var target = require("../lib/notify/target");
var { createTypeRegistry } = require("../lib/notify/type-registry");
var { registerBuiltins, PROMPT_TYPES } = require("../lib/notify/types");
var { categoryOfPush } = require("../lib/notification-prefs");
var { createPromptRegistry } = require("../lib/prompt-registry");
var testFeed = require("./helpers/test-feed");

function fakePush() {
  var sent = [];
  return {
    sent: sent,
    sendPush: function (p) { sent.push({ to: "*", payload: p }); },
    sendPushToUser: function (u, p) { sent.push({ to: u, payload: p }); },
  };
}

function core(push) {
  var registry = registerBuiltins(createTypeRegistry());
  return notify.createNotifyCore({ registry: registry, push: push });
}

var SINGLE = { isMultiUser: function () { return false; } };
function aud(extra) { return Object.assign({}, SINGLE, extra || {}); }

test("targetKey is slug:sessionId[:requestId] and refuses a slug that is not a slug", function () {
  assert.equal(target.targetKey({ slug: "p", sessionId: 3 }), "p:3");
  assert.equal(target.targetKey({ slug: "p", sessionId: 3, requestId: "r1" }), "p:3:r1");
  assert.equal(target.makeTarget({ slug: "../x", sessionId: 1 }), null);
  assert.equal(target.makeTarget({ slug: "A b" }), null);
  assert.equal(target.targetKey(null), "");
});

test("the same session number in two projects is two targets", function () {
  assert.notEqual(target.targetKey({ slug: "p", sessionId: 7 }), target.targetKey({ slug: "q", sessionId: 7 }));
});

test("urlForTarget builds /p/<slug>/?session=<id>[&request=<id>] and parseDeepLink reads it back", function () {
  assert.equal(target.urlForTarget({ slug: "p", sessionId: 3, requestId: "r 1" }), "/p/p/?session=3&request=r%201");
  assert.equal(target.urlForTarget({ slug: "p", sessionId: 3 }, "https://h/app"), "https://h/app/p/p/?session=3");
  assert.equal(target.urlForTarget({ slug: "p" }), "/p/p/");
  assert.equal(target.urlForTarget({ slug: null }), "/");
  assert.deepEqual(target.parseDeepLink("?session=3&request=r%201"), { sessionId: "3", requestId: "r 1" });
  assert.deepEqual(target.parseDeepLink("?session=12"), { sessionId: "12", requestId: null });
  assert.equal(target.parseDeepLink("?session=abc"), null);
  assert.equal(target.parseDeepLink("?playbook=x"), null);
  assert.equal(target.parseDeepLink(""), null);
});

test("each prompt type carries slug, sessionId and requestId in a core payload", function () {
  var push = fakePush();
  var c = core(push);
  ["permission_request", "ask_user", "elicitation", "permission_reminder"].forEach(function (type) {
    var p = c.notify(type, { slug: "p", sessionId: 3, requestId: "r1" }, { title: "T", body: "B" }, aud());
    assert.equal(p.core, 1);
    assert.equal(p.type, type);
    assert.deepEqual(p.target, { slug: "p", sessionId: "3", requestId: "r1" });
    assert.equal(p.title, "T");
    assert.equal(p.body, "B");
    assert.equal(p.url, "/p/p/?session=3&request=r1");
    assert.equal(p.requireInteraction, true);
  });
  assert.equal(push.sent.length, 4);
});

test("payload tags: a repeat for one target collapses, different targets do not", function () {
  var c = core(fakePush());
  var a = c.notify("permission_reminder", { slug: "p", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud());
  var b = c.notify("permission_reminder", { slug: "p", sessionId: 3, requestId: "r2" }, { title: "t", body: "b" }, aud());
  assert.equal(a.tag, b.tag, "two reminders for one session share a tag");
  assert.equal(a.renotify, true);
  var other = c.notify("permission_reminder", { slug: "q", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud());
  assert.notEqual(a.tag, other.tag, "same session number, other project");
  var p1 = c.notify("permission_request", { slug: "p", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud());
  var p2 = c.notify("permission_request", { slug: "p", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud());
  assert.equal(p1.tag, p2.tag, "two pushes for one prompt share a tag");
});

test("ask_user prompts in two sessions get different tags", function () {
  var c = core(fakePush());
  var a = c.notify("ask_user", { slug: "p", sessionId: 1, requestId: "toolu_a" }, { title: "t", body: "b" }, aud());
  var b = c.notify("ask_user", { slug: "p", sessionId: 2, requestId: "toolu_b" }, { title: "t", body: "b" }, aud());
  assert.notEqual(a.tag, b.tag);
});

test("a request-level type without a requestId, an unknown type and a bad target are refused", function () {
  var c = core(fakePush());
  assert.throws(function () { c.notify("ask_user", { slug: "p", sessionId: 1 }, { title: "t", body: "b" }, aud()); }, /requestId/);
  assert.throws(function () { c.notify("nope", { slug: "p", sessionId: 1 }, {}, aud()); }, /unregistered/);
  assert.throws(function () { c.notify("ask_user", { slug: "../", sessionId: 1, requestId: "r" }, {}, aud()); }, /invalid/);
});

test("resolve(target) sends a close push with the tag derived from the target, to the audience", function () {
  var push = fakePush();
  var c = core(push);
  var p = c.notify("permission_request", { slug: "p", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud({ ownerId: "u1" }));
  push.sent.length = 0;
  assert.equal(c.resolve({ slug: "p", sessionId: 3, requestId: "r1" }, aud({ ownerId: "u1" })), 1);
  assert.equal(push.sent.length, 1);
  assert.equal(push.sent[0].to, "u1");
  assert.equal(push.sent[0].payload.type, "notify_close");
  assert.equal(push.sent[0].payload.closes, "permission_request");
  assert.ok(push.sent[0].payload.tags.indexOf(p.tag) !== -1);
});

test("a close needs no live memory: a fresh core closes what an earlier one showed, for every request-level type", function () {
  var push = fakePush();
  var shown = core(push);
  var t = { slug: "p", sessionId: 3, requestId: "r1" };
  var tags = ["permission_request", "ask_user", "elicitation"].map(function (type) {
    return shown.notify(type, t, { title: "t", body: "b" }, aud({ ownerId: "u1" })).tag;
  });
  push.sent.length = 0;
  var afterRestart = core(push);
  assert.equal(afterRestart.resolve(t, aud({ ownerId: "u1" })), 1, "one push per category");
  assert.deepEqual(push.sent[0].payload.tags.slice().sort(), tags.slice().sort());
  assert.equal(push.sent[0].to, "u1");
});

test("a close for another project's target names other tags", function () {
  var push = fakePush();
  var c = core(push);
  var mine = c.notify("permission_request", { slug: "p", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud());
  push.sent.length = 0;
  c.resolve({ slug: "q", sessionId: 3, requestId: "r1" }, aud());
  assert.equal(push.sent[0].payload.tags.indexOf(mine.tag), -1);
  assert.equal(c.resolve({ requestId: "r1" }, aud()), 0, "a request id alone names no target");
});

test("resolve for a session closes its reminder and not its prompts' pushes", function () {
  var push = fakePush();
  var c = core(push);
  var reminder = c.notify("permission_reminder", { slug: "p", sessionId: 3, requestId: "r1" }, { title: "t", body: "b" }, aud());
  push.sent.length = 0;
  assert.equal(c.resolve({ slug: "p", sessionId: 3 }, aud()), 1);
  assert.equal(push.sent[0].payload.closes, "permission_reminder");
  assert.deepEqual(push.sent[0].payload.tags, [reminder.tag]);
});

test("registered categories match the push filter's categories, and a close follows its type's category", function () {
  Object.keys(PROMPT_TYPES).forEach(function (name) {
    assert.equal(categoryOfPush({ type: name }), PROMPT_TYPES[name].category, name);
  });
  assert.equal(categoryOfPush({ type: "notify_close", closes: "ask_user" }), "approval");
  assert.equal(categoryOfPush({ type: "notify_close", closes: "permission_reminder" }), "approval_reminder");
});

test("a new type is one register() call", function () {
  var registry = registerBuiltins(createTypeRegistry());
  registry.register("build_ready", {
    category: "system", collapse: "session", persistent: false,
    format: function (c) { return { title: "Build " + c.name, body: "ready" }; },
  });
  var push = fakePush();
  var c = notify.createNotifyCore({ registry: registry, push: push });
  var p = c.notify("build_ready", { slug: "p", sessionId: 1 }, { name: "x" }, aud());
  assert.equal(p.title, "Build x");
  assert.equal(p.tag, "n:build_ready:p:1");
  assert.equal(p.requireInteraction, false);
  assert.throws(function () { registry.register("build_ready", { collapse: "session" }); }, /already registered/);
  assert.throws(function () { registry.register("bad", { collapse: "x" }); }, /collapse/);
});

test("the migrated emitters hold no tag literal, route or dedupe logic", function () {
  var root = path.join(__dirname, "..", "lib");
  var files = ["sdk-bridge.js", "sdk-message-processor.js", "prompt-reminders.js"];
  files.forEach(function (f) {
    var src = fs.readFileSync(path.join(root, f), "utf8");
    assert.doesNotMatch(src, /claude-ask|claude-elicitation|"perm-"|prompt-reminder-/, f + " has a tag literal");
  });
  var bridge = fs.readFileSync(path.join(root, "sdk-bridge.js"), "utf8");
  assert.doesNotMatch(bridge, /pushForSession/, "sdk-bridge sends through the core");
});

test("prompt registry closes the push when a prompt settles, however it ends", function () {
  var push = fakePush();
  var sessions = new Map();
  var session = { localId: 4, title: "S", ownerId: "u1" };
  sessions.set(4, session);
  var registry = createPromptRegistry({
    index: Object.create(null),
    getSession: function (id) { return sessions.get(id); },
    sendAndRecord: function () {},
    saveSessionFile: function () {},
    getProjectSlug: function () { return "p"; },
    getPushModule: function () { return push; },
  });
  var core = notify.notifyFor(push);

  var one = registry.open(session, "permission", { toolName: "Bash", toolInput: { command: "ls" } }, { toolUseId: "t1" });
  core.notify("permission_request", { slug: "p", sessionId: 4, requestId: one.requestId }, { title: "t", body: "b" }, aud({ ownerId: "u1" }));
  push.sent.length = 0;
  registry.respond(one.requestId, { behavior: "allow" }, { session: session });
  var closes = push.sent.filter(function (s) { return s.payload.type === "notify_close"; });
  assert.equal(closes.length, 1, "answered");
  assert.equal(closes[0].to, "u1");

  var two = registry.open(session, "permission", { toolName: "Bash", toolInput: { command: "ls" } }, { toolUseId: "t2" });
  core.notify("permission_request", { slug: "p", sessionId: 4, requestId: two.requestId }, { title: "t", body: "b" }, aud({ ownerId: "u1" }));
  push.sent.length = 0;
  registry.cancelSession(session, "session_ended");
  assert.equal(push.sent.filter(function (s) { return s.payload.type === "notify_close"; }).length, 1, "ended with the session");
});

test("a daemon shutdown settles every pending prompt and closes its push, with no live memory", function () {
  var push = fakePush();
  var sessions = new Map();
  var session = { localId: 5, title: "S", ownerId: "u1" };
  sessions.set(5, session);
  var index = Object.create(null);
  var registry = createPromptRegistry({
    index: index,
    getSession: function (id) { return sessions.get(id); },
    sendAndRecord: function () {},
    saveSessionFile: function () {},
    getProjectSlug: function () { return "p"; },
    getPushModule: function () { return push; },
  });
  var ask = registry.open(session, "permission", { toolName: "Bash", toolInput: { command: "ls" } }, { toolUseId: "t9" });
  var expected = notify.notifyFor(fakePush()).notify("permission_request", { slug: "p", sessionId: 5, requestId: ask.requestId }, { title: "t", body: "b" }, aud({ ownerId: "u1" })).tag;
  push.sent.length = 0;
  registry.shutdown();
  var closes = push.sent.filter(function (s) { return s.payload.type === "notify_close"; });
  assert.ok(closes.length >= 1);
  assert.equal(closes[0].to, "u1");
  assert.ok(closes[0].payload.tags.indexOf(expected) !== -1);
});

// --- What the page is shown for the same calls: the activity feed's items ------

var feed = null;
test.beforeEach(function () { feed = testFeed.installFeed(); });
test.afterEach(function () { return testFeed.removeFeed(feed); });

function items(filter) {
  return feed.list(filter);
}
var BANNER = { title: "T", toolName: "Bash", toolInput: {} };
function raiseVia(c, type, t, content) {
  return c.notify(type, t, content || { push: { title: "T", body: "B" }, banner: BANNER }, aud({ ownerId: "u1" }));
}

test("one resolve() closes the feed item and the push of a prompt together (AC1)", function () {
  var push = fakePush();
  var c = notify.notifyFor(push);
  var t = { slug: "p", sessionId: 4, requestId: "r1" };
  raiseVia(c, "permission_request", t);
  assert.equal(items().length, 1);
  assert.equal(push.sent.length, 1);
  push.sent.length = 0;
  c.resolve(t, aud({ ownerId: "u1" }));
  assert.equal(items().length, 0, "the item is gone");
  assert.equal(push.sent.filter(function (s) { return s.payload.type === "notify_close"; }).length, 1, "the push is closed");
});

test("a prompt settled through the registry closes its feed item and its push (AC1)", function () {
  var push = fakePush();
  var session = { localId: 6, title: "S", ownerId: "u1" };
  var registry = createPromptRegistry({
    index: Object.create(null),
    getSession: function () { return session; },
    sendAndRecord: function () {},
    saveSessionFile: function () {},
    getProjectSlug: function () { return "p"; },
    getPushModule: function () { return push; },
  });
  var opened = registry.open(session, "permission", { toolName: "Bash", toolInput: { command: "ls" } },
    { toolUseId: "t1", notification: { title: "Run", body: "ls", push: { title: "Run", body: "ls" }, slug: "p", sessionId: 6, ownerId: "u1", toolName: "Bash", toolInput: {} } });
  assert.equal(items().length, 1, "the registry's item and the push share one request");
  assert.equal(push.sent.length, 1, "the prompt is pushed once");
  push.sent.length = 0;
  registry.respond(opened.requestId, { behavior: "allow" }, { session: session });
  assert.equal(items().length, 0);
  assert.equal(push.sent.filter(function (s) { return s.payload.type === "notify_close"; }).length, 1, "and the push is closed");
});

test("repeats for one target show one item, through the registry's collapse rule (AC2)", function () {
  var c = notify.notifyFor(null);
  // A reminder is a push alone: the prompts it names are already items.
  raiseVia(c, "permission_reminder", { slug: "p", sessionId: 4, requestId: "a" });
  assert.equal(items().length, 0, "a reminder raises no item");
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r1" });
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r1" });
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r2" });
  assert.equal(items().filter(function (n) { return n.notifyType === "permission_request"; }).length, 2, "request-level: one per prompt");
  raiseVia(c, "response_done", { slug: "p", sessionId: 4 }, { push: { title: "T", body: "B" }, banner: { title: "T", preview: "x" } });
  raiseVia(c, "response_done", { slug: "p", sessionId: 4 }, { push: { title: "T", body: "B" }, banner: { title: "T", preview: "y" } });
  assert.equal(items().filter(function (n) { return n.notifyType === "response_done"; }).length, 1, "session-level: a later turn replaces the earlier");
  raiseVia(c, "response_done", { slug: "p", sessionId: 5 }, { push: { title: "T", body: "B" }, banner: { title: "T", preview: "z" } });
  raiseVia(c, "response_done", { slug: "q", sessionId: 4 }, { push: { title: "T", body: "B" }, banner: { title: "T", preview: "w" } });
  assert.equal(items().filter(function (n) { return n.notifyType === "response_done"; }).length, 3, "another session, and another project's same session number, do not collapse");
});

test("a close is derived from the target alone and scoped to its project (AC1)", function () {
  var c = notify.notifyFor(null);
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r1" });
  raiseVia(c, "permission_request", { slug: "q", sessionId: 4, requestId: "r1" });
  c.resolve({ slug: "q", sessionId: 4, requestId: "r1" });
  var left = items();
  assert.equal(left.length, 1);
  assert.equal(left[0].slug, "p");
});

test("a prompt item carries the type, its category and what its card is drawn from (AC4)", function () {
  var c = notify.notifyFor(null);
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r1" });
  var n = items()[0];
  assert.equal(n.notifyType, "permission_request");
  assert.equal(n.category, "approval");
  assert.equal(n.requestId, "r1");
  assert.equal(n.state, "waiting");
  assert.equal(n.needsAttention, true);
  assert.equal(n.meta.requestId, "r1");
  assert.equal(n.meta.toolName, "Bash");
  assert.equal(n.meta.kind, "permission");
  // What a type means for the page is its registration's and its feed spec's, not the emitter's.
  raiseVia(c, "response_done", { slug: "p", sessionId: 9 }, { push: { title: "T", body: "B" }, banner: { title: "T", preview: "x", needsAttention: true, state: "waiting" } });
  var done = items(function (i) { return i.notifyType === "response_done"; })[0];
  assert.equal(done.category, "turn_done");
  assert.equal(done.state, "done", "the emitter cannot make a finished turn wait");
  assert.equal(done.needsAttention, false);
});

test("a type the feed has no item for shows none, whatever the emitter passes", function () {
  var registry = notify.createTypeRegistry();
  registry.register("quiet", { category: "approval", collapse: "request", persistent: true });
  var pushed = fakePush();
  var core = notify.createNotifyCore({ registry: registry, push: pushed });
  var bridged = require("../lib/activity-feed/notify-bridge").bridgeCore(core, registry, function () { return feed; });
  bridged.notify("quiet", { slug: "p", sessionId: 4, requestId: "r1" }, { push: { title: "T", body: "B" }, banner: BANNER }, aud({ ownerId: "u1" }));
  assert.equal(pushed.sent.length, 1, "the push still goes");
  assert.deepEqual(items(), [], "the page is shown nothing");
});

test("the in-app path keeps no second core and no store: the module, the replace and dismiss helpers are gone (AC2, AC4)", function () {
  var root = path.join(__dirname, "..", "lib");
  assert.equal(fs.existsSync(path.join(root, "project-notifications.js")), false, "the in-app store is retired");
  var reminders = fs.readFileSync(path.join(root, "prompt-reminders.js"), "utf8");
  assert.doesNotMatch(reminders, /replaceReminder|dismissReminder|audienceFor/);
  var client = fs.readFileSync(path.join(root, "public", "modules", "app-notifications.js"), "utf8");
  assert.doesNotMatch(client, /switchProject/, "the banner click goes to the one router");
});

test("an id that is not a string or number names nothing", function () {
  assert.equal(target.makeTarget({ slug: "p", sessionId: 1, requestId: { toString: null } }).requestId, null);
  assert.equal(target.makeTarget({ slug: "p", sessionId: {} }).sessionId, null);
  assert.equal(target.makeTarget({ slug: "p", sessionId: 0 }).sessionId, "0");
});

test("a stale answer naming only a request retires that request's item, in its own project", function () {
  var c = notify.notifyFor(null);
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r1" });
  raiseVia(c, "permission_request", { slug: "q", sessionId: 4, requestId: "r1" });
  c.resolve({ slug: "p", requestId: "r1" });
  var left = items();
  assert.equal(left.length, 1);
  assert.equal(left[0].slug, "q");
});

test("emitter content cannot override the audience the core computes (item audience)", function () {
  var c = notify.notifyFor(null);
  c.notify("permission_request", { slug: "p", sessionId: 4, requestId: "r1" }, {
    push: { title: "T", body: "B" },
    banner: Object.assign({ targetUserId: "intruder", targetUserIds: ["intruder"], ownerId: "intruder", slug: "other", sessionId: 99 }, BANNER),
  }, aud({ ownerId: "u1" }));
  var n = items()[0];
  assert.equal(n.audience.ownerId, "u1");
  assert.equal(n.audience.admins, false);
  assert.equal(n.slug, "p");
  assert.equal(n.sessionId, "4");
});

test("a request-only withdrawal with no concrete slug withdraws nothing", function () {
  var c = notify.notifyFor(null);
  raiseVia(c, "permission_request", { slug: "p", sessionId: 4, requestId: "r1" });
  feed.dropPrompt(null, "r1");
  feed.dropPrompt(undefined, "r1");
  feed.dropPrompt("", "r1");
  assert.equal(items().length, 1);
  feed.dropPrompt("q", "r1");
  assert.equal(items().length, 1, "another project's slug does not reach it");
  feed.dropPrompt("p", "r1");
  assert.equal(items().length, 0);
});

test("one notify() reaches the surfaces the content names: the push only with push text, the item always", function () {
  var push = fakePush();
  var c = notify.notifyFor(push);
  var t = { slug: "p", sessionId: 4, requestId: "r1" };
  c.notify("permission_request", t, { banner: BANNER }, aud({ ownerId: "u1" }));
  assert.equal(push.sent.length, 0, "no push content, no push");
  assert.equal(items().length, 1);
  c.notify("permission_request", t, { push: { title: "T", body: "B" }, banner: BANNER }, aud({ ownerId: "u1" }));
  assert.equal(push.sent.length, 1);
  assert.equal(items().length, 1, "the repeat collapses");
  c.notify("ask_user", { slug: "p", sessionId: 4, requestId: "toolu_x" }, { push: { title: "T", body: "B" }, banner: BANNER }, aud({ ownerId: "u1" }));
  assert.equal(items().length, 2, "a question is its own item beside the permission one");
});
