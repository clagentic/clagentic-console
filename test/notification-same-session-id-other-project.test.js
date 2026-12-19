"use strict";

// Session local ids are unique only within a project, but a user's feed reaches
// every project socket the user has open. Viewing session N of project A must
// not take away project B's session N prompt banner: a prompt of the session on
// screen is answered on its own card, and nothing else is.

var test = require("node:test");
var assert = require("node:assert/strict");
var { setupToolsEnv, moduleUrl } = require("./fake-dom-prompt-cards");

async function setup(t) {
  await setupToolsEnv(t);
  var storeMod = await import(moduleUrl("store.js"));
  storeMod.store.set({ currentSlug: "proj-a", activeSessionId: 102 });
  var sent = [];
  var wsRef = await import(moduleUrl("ws-ref.js"));
  wsRef.setWs({ readyState: 1, send: function (raw) { sent.push(JSON.parse(raw)); } });
  var mod = await import(moduleUrl("app-notifications.js"));
  var feedStore = await import(moduleUrl("activity-feed-store.js"));
  feedStore.handleActivitySnapshot({ at: 1, items: [] });
  mod.initAppNotifications();
  var client = await import(moduleUrl("notify-client.js"));
  var container = global.document.body._children[global.document.body._children.length - 1];
  return {
    mod: mod, sent: sent, client: client, feedStore: feedStore,
    arrive: function (item) { feedStore.handleActivityChanged({ upserts: [item], removed: [] }); },
    leave: function (id) { feedStore.handleActivityChanged({ upserts: [], removed: [id] }); },
    snapshot: function (items) { feedStore.handleActivitySnapshot({ at: 2000, items: items }); },
    banner: function (id) { return container.querySelector('[data-notif-id="' + id + '"]'); },
    tap: function (id) { this.banner(id)._listeners.click[0]({ target: { closest: function () { return null; } } }); },
  };
}

// A permission prompt as the feed sends it to a viewer (lib/activity-feed/item.js toWire).
function prompt(over) {
  return Object.assign({
    id: "n-1", source: "prompt", kind: "permission", slug: "proj-b", sessionId: "102", requestId: "r-1", audience: "owner",
    state: "waiting", needsAttention: true, actionable: ["open"], title: "Run Bash", detail: "", dueAt: null,
    createdAt: 1000, updatedAt: 1000, expiresAt: null, notifyType: "permission_request", category: "approval",
    meta: { requestId: "r-1", kind: "permission", toolName: "Bash", toolInput: { command: "ls" } }, acked: false,
  }, over);
}

function switches(sent) { return sent.filter(function (m) { return m.type === "switch_session"; }); }

// Which prompts get a banner on a page showing session 102 of project proj-a.
var BANNER_ROWS = [
  { name: "another project's same-numbered session", over: { slug: "proj-b", sessionId: "102" }, banner: true },
  { name: "an item with no project slug is never taken for the viewed session by its number alone", over: { slug: null, sessionId: "102" }, banner: true },
  { name: "the viewed session of the viewed project is answered on its own card", over: { slug: "proj-a", sessionId: "102" }, banner: false },
  { name: "another session of the viewed project", over: { slug: "proj-a", sessionId: "7" }, banner: true },
];

BANNER_ROWS.forEach(function (row) {
  test("a prompt for " + row.name + (row.banner ? " has its banner" : " has none"), async function (t) {
    var c = await setup(t);
    c.arrive(prompt(row.over));
    assert.equal(!!c.banner("n-1"), row.banner);
    assert.deepEqual(c.sent, [], "nothing is sent to the server: a banner is local");
  });
});

// Only a prompt or a sign-in interrupts; every other kind of activity is quiet.
var QUIET_ROWS = [
  { name: "a finished turn", over: { id: "q1", source: "turn", kind: "response", state: "done", needsAttention: false, notifyType: "response_done", category: "turn_done", meta: null } },
  { name: "a loop's end", over: { id: "q2", source: "task", kind: "loop", state: "done", needsAttention: false, notifyType: "loop_complete", category: "loop", meta: null } },
  { name: "a direct message", over: { id: "q3", source: "message", kind: "dm", state: "info", needsAttention: false, notifyType: "mate_dm", category: "messages", meta: { peerId: "u2" } } },
  { name: "a mention", over: { id: "q4", source: "message", kind: "mention", state: "info", needsAttention: false, notifyType: "user_mention", category: "messages", meta: null } },
  { name: "an update notice", over: { id: "q5", source: "system", kind: "update_available", state: "waiting", needsAttention: false, notifyType: "update_available", category: "system", slug: null, sessionId: null, meta: { version: "9" } } },
  { name: "the build-update offer", over: { id: "q6", source: "system", kind: "build_update_offer", state: "waiting", needsAttention: true, notifyType: "build_update_offer", category: "system", slug: null, sessionId: null, meta: null } },
  { name: "a reclaim notice", over: { id: "q7", source: "system", kind: "reclaim", state: "info", needsAttention: false, notifyType: null, category: null, meta: null } },
];

QUIET_ROWS.forEach(function (row) {
  test("AC3: " + row.name + " raises no banner and no card in the stack", async function (t) {
    var c = await setup(t);
    c.arrive(prompt(row.over));
    assert.equal(c.banner(row.over.id), null);
    var container = global.document.body._children[global.document.body._children.length - 1];
    assert.equal(container.querySelectorAll(".overlay").length, 0, "nothing entered the overlay stack");
  });
});

test("a banner tap for the viewed project switches to its session through routeTo", async function (t) {
  var c = await setup(t);
  c.arrive(prompt({ slug: "proj-a", sessionId: "7" }));
  c.tap("n-1");
  assert.deepEqual(switches(c.sent), [{ type: "switch_session", id: 7 }]);
});

test("a banner tap for another project's same-numbered session does not switch this project's session (AC3)", async function (t) {
  var c = await setup(t);
  c.arrive(prompt({ slug: "proj-b", sessionId: "102" }));
  try {
    c.tap("n-1");
  } catch (e) {
    // The fake DOM does not model switchProject's page teardown; what routeTo
    // recorded before it is the behaviour under test.
    assert.match(String(e.message), /ws/);
  }
  assert.deepEqual(switches(c.sent), [], "the open project's own session 102 is not switched to");
  assert.equal(c.client.takePendingSession(), 102, "the route waits for proj-b's connection");
});

test("closing a banner is local: it leaves, the prompt stays in the feed, and the server is told nothing", async function (t) {
  var c = await setup(t);
  c.arrive(prompt({ slug: "proj-a", sessionId: "7" }));
  c.tap("n-1");
  assert.ok(c.banner("n-1").classList.contains("hide"));
  assert.deepEqual(c.sent.filter(function (m) { return m.type !== "switch_session"; }), []);
  assert.equal(c.feedStore.activityItems().length, 1, "the prompt is still waiting, in its tray row");
  c.arrive(prompt({ slug: "proj-a", sessionId: "7", updatedAt: 2000, title: "Run Bash again" }));
  assert.ok(c.banner("n-1").classList.contains("hide"), "a refresh of the same prompt does not bring the banner back");
});

test("a prompt banner stays until its prompt ends, and leaves with it", async function (t) {
  var c = await setup(t);
  c.arrive(prompt({ slug: "proj-b" }));
  t.mock.timers.tick(60000);
  assert.ok(!c.banner("n-1").classList.contains("hide"), "no timer takes a prompt's banner away");
  c.leave("n-1");
  assert.ok(c.banner("n-1").classList.contains("hide"), "answered anywhere: the banner goes");
});

test("after a restart the banners of prompts no longer live are removed by the snapshot (AC5)", async function (t) {
  var c = await setup(t);
  c.arrive(prompt({ id: "gone", requestId: "r-1" }));
  c.arrive(prompt({ id: "kept", requestId: "r-9", sessionId: "103", meta: { requestId: "r-9", kind: "permission", toolName: "Bash", toolInput: {} } }));
  c.snapshot([prompt({ id: "kept", requestId: "r-9", sessionId: "103", meta: { requestId: "r-9", kind: "permission", toolName: "Bash", toolInput: {} } })]);
  assert.ok(c.banner("gone").classList.contains("hide"), "its prompt is not live");
  assert.ok(!c.banner("kept").classList.contains("hide"), "its prompt still waits");
});

test("a snapshot raises no banner: a page coming back is not interrupted for what it held while away", async function (t) {
  var c = await setup(t);
  c.snapshot([prompt({ id: "while-away" })]);
  assert.equal(c.banner("while-away"), null, "the indicator's count says so, quietly");
});

// --- the deep link survives a sessionStorage failure (AC6) ---

function deepLinkEnv(storage) {
  var replaced = [];
  global.location = { pathname: "/p/proj-a/", search: "?session=7&request=r-1", hash: "" };
  global.history = { replaceState: function (a, b, url) { replaced.push(url); } };
  global.sessionStorage = storage;
  return replaced;
}

function throwingStorage() {
  return {
    setItem: function () { throw new Error("quota"); },
    getItem: function () { throw new Error("denied"); },
    removeItem: function () { throw new Error("denied"); },
  };
}

test("a deep link survives a sessionStorage failure: the query stays and the console lands on the session (AC6)", async function (t) {
  var c = await setup(t);
  var replaced = deepLinkEnv(throwingStorage());
  t.after(function () { delete global.sessionStorage; delete global.history; });
  c.client.initNotifyClient();
  assert.deepEqual(replaced, [], "the query is not stripped while it is the only copy");
  c.snapshot([]);
  assert.deepEqual(switches(c.sent), [{ type: "switch_session", id: 7 }]);
  assert.deepEqual(replaced, ["/p/proj-a/"], "stripped once the route was taken");
});

test("a deep link whose storage works is stripped at once and still routes", async function (t) {
  var c = await setup(t);
  var backing = {};
  var replaced = deepLinkEnv({
    setItem: function (k, v) { backing[k] = String(v); },
    getItem: function (k) { return backing[k] === undefined ? null : backing[k]; },
    removeItem: function (k) { delete backing[k]; },
  });
  t.after(function () { delete global.sessionStorage; delete global.history; });
  c.client.initNotifyClient();
  assert.deepEqual(replaced, ["/p/proj-a/"]);
  c.snapshot([]);
  assert.deepEqual(switches(c.sent), [{ type: "switch_session", id: 7 }]);
});

test("a route waits for an open connection and is not dropped by a snapshot before it", async function (t) {
  var c = await setup(t);
  var wsRef = await import(moduleUrl("ws-ref.js"));
  deepLinkEnv(throwingStorage());
  t.after(function () { delete global.sessionStorage; delete global.history; });
  c.client.initNotifyClient();
  wsRef.setWs({ readyState: 0, send: function () { throw new Error("not open"); } });
  c.snapshot([]);
  wsRef.setWs({ readyState: 1, send: function (raw) { c.sent.push(JSON.parse(raw)); } });
  c.snapshot([]);
  assert.deepEqual(switches(c.sent), [{ type: "switch_session", id: 7 }]);
});
