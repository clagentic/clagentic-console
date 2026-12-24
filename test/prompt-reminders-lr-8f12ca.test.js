"use strict";

// Reminders for unanswered operator prompts (lib/prompt-reminders.js) over the
// real prompt registry and the activity feed. A reminder is a push: the prompts
// it names are the feed's own Needs-you rows, and the page shows no card for it.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var home = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-reminders-"));
process.env.CLAGENTIC_CONSOLE_HOME = home;

var { createPromptRegistry } = require("../lib/prompt-registry");
var reminders = require("../lib/prompt-reminders");
var sessionReclaim = require("../lib/session-reclaim");
var activityFeed = require("../lib/activity-feed");
var testFeed = require("./helpers/test-feed");

var MIN = 60000;

function world(opts) {
  opts = opts || {};
  var clock = { t: 1000000 };
  var sessions = new Map();
  var pushes = [];
  var feed = testFeed.installFeed();
  var registry = createPromptRegistry({
    index: Object.create(null),
    getSession: function (id) { return sessions.get(id); },
    sendAndRecord: function () {},
    saveSessionFile: function () {},
    getProjectSlug: function () { return "p"; },
    getProjectName: function () { return "proj"; },
  });
  var realNow = Date.now;
  Date.now = function () { return clock.t; };
  var rem = reminders.createPromptReminders({
    push: { sendPush: function (p) { pushes.push(p); }, sendPushToUser: function (u, p) { pushes.push(Object.assign({ toUser: u }, p)); } },
    isMultiUser: opts.isMultiUser,
    listAdmins: opts.listAdmins,
    getConfig: function () { return opts.config || null; },
    now: function () { return clock.t; },
    listSessions: function () {
      var out = [];
      sessions.forEach(function (s) { out.push({ slug: "p", project: "Proj", session: s, prompts: registry }); });
      return out;
    },
  });
  rem.start();
  return {
    clock: clock, sessions: sessions, pushes: pushes, registry: registry, rem: rem, feed: feed,
    addSession: function (id, extra) {
      var s = Object.assign({ localId: id, title: "Session " + id }, extra || {});
      sessions.set(id, s);
      return s;
    },
    open: function (session, tool, toolUseId) {
      return registry.open(session, "permission", { toolName: tool || "Bash", toolInput: { command: "ls" } },
        { toolUseId: toolUseId, notification: { title: "t", slug: "p", sessionId: session.localId } });
    },
    // The reminders a device would be showing: pushed and not closed.
    live: function () { return world.liveOf(pushes); },
    closes: function () { return pushes.filter(function (p) { return p.type === "notify_close"; }); },
    done: function () { rem.stop(); Date.now = realNow; return testFeed.removeFeed(feed); },
  };
}

world.liveOf = function (pushes) {
  var byTag = new Map();
  pushes.forEach(function (p) {
    if (p.type === "permission_reminder") byTag.set(p.tag, p);
    if (p.type === "notify_close") (p.tags || []).forEach(function (tag) { byTag.delete(tag); });
  });
  return Array.from(byTag.values());
};

test("schedule: 5, 15 and 30 minutes, then hourly", function () {
  var s = reminders.resolveSchedule(null);
  assert.equal(reminders.dueCount(4 * MIN, s), 0);
  assert.equal(reminders.dueCount(5 * MIN, s), 1);
  assert.equal(reminders.dueCount(15 * MIN, s), 2);
  assert.equal(reminders.dueCount(30 * MIN, s), 3);
  assert.equal(reminders.dueCount(89 * MIN, s), 3);
  assert.equal(reminders.dueCount(90 * MIN, s), 4);
  assert.equal(reminders.dueCount(150 * MIN, s), 5);
});

test("configuration: custom steps, off, and malformed values fall back to the defaults", function () {
  var c = reminders.resolveSchedule({ scheduleMinutes: [1, 1.5], repeatMinutes: 2 });
  assert.deepEqual(c.offsetsMs, [60000, 90000]);
  assert.equal(c.repeatMs, 120000);
  assert.equal(reminders.resolveSchedule({ enabled: false }).enabled, false);
  assert.deepEqual(reminders.resolveSchedule({ scheduleMinutes: ["x", -1] }).offsetsMs, [5 * MIN, 15 * MIN, 30 * MIN]);
  assert.deepEqual(reminders.resolveSchedule({ scheduleMinutes: [] }).offsetsMs, [5 * MIN, 15 * MIN, 30 * MIN]);
});

test("configured intervals below one whole minute fall back to the default with one warning naming the key", function () {
  var warnings = [];
  var realWarn = console.warn;
  console.warn = function (m) { warnings.push(String(m)); };
  try {
    [1e-6, 0.001, 0, -5, "5", null, NaN].forEach(function (bad) {
      var r = reminders.resolveSchedule({ repeatMinutes: bad });
      assert.equal(r.repeatMs, 60 * MIN, "repeat falls back for " + String(bad));
      assert.ok(isFinite(reminders.dueCount(200 * MIN, r)), "count stays finite for " + String(bad));
      var o = reminders.resolveSchedule({ scheduleMinutes: [bad, 10] });
      assert.deepEqual(o.offsetsMs, [5 * MIN, 15 * MIN, 30 * MIN], "offsets fall back for " + String(bad));
    });
    assert.equal(reminders.dueCount(200 * MIN, reminders.resolveSchedule({ repeatMinutes: 1e-6 })), 5);
    assert.ok(warnings.some(function (w) { return /repeatMinutes/.test(w); }));
    assert.ok(warnings.some(function (w) { return /scheduleMinutes/.test(w); }));
    var before = warnings.length;
    reminders.resolveSchedule({ repeatMinutes: 1e-6 });
    reminders.resolveSchedule({ repeatMinutes: 1e-6 });
    assert.equal(warnings.length, before, "the same bad value warns once, not per sweep");
    var good = reminders.resolveSchedule({ scheduleMinutes: [1, 2], repeatMinutes: 1 });
    assert.deepEqual(good.offsetsMs, [MIN, 2 * MIN]);
    assert.equal(good.repeatMs, MIN);
    assert.equal(warnings.length, before, "a valid value warns nothing");
  } finally { console.warn = realWarn; }
});

test("a background agent's prompt left unanswered gets reminders at the schedule, one replacing the last", async function () {
  var w = world();
  try {
    var session = w.addSession(1);
    session.activeTaskToolIds = { task1: true };
    sessionReclaim.noteTaskLabel(session, "task1", { description: "Reviewer" });
    w.registry.noteSubagentTool(session, "tool1", "task1");
    w.open(session, "Edit", "tool1");

    w.clock.t += 4 * MIN; w.rem.sweep(true);
    assert.equal(w.live().length, 0, "nothing before the first step");
    assert.equal(w.pushes.length, 0);

    w.clock.t += 1 * MIN; w.rem.sweep(true);
    var first = w.live();
    assert.equal(first.length, 1);
    assert.match(first[0].title, /^1 prompt waiting, oldest 5 min$/);
    assert.match(first[0].body, /Agent: background agent \| Task: "Reviewer"/);
    assert.match(first[0].body, /Tool: Edit/);
    assert.equal(w.pushes.length, 1);
    assert.equal(w.pushes[0].type, "permission_reminder");
    assert.equal(w.pushes[0].tag, "n:permission_reminder:p:1");
    assert.deepEqual(w.pushes[0].target, { slug: "p", sessionId: "1", requestId: w.pushes[0].target.requestId });
    assert.ok(w.pushes[0].target.requestId, "the push names the prompt it is about");
    assert.equal(w.feed.list(function (i) { return i.notifyType === "permission_reminder"; }).length, 0, "the feed holds the prompt, not a row for its reminder");

    w.clock.t += 20 * MIN; w.rem.sweep(true);
    var second = w.live();
    assert.equal(second.length, 1, "replaced, never stacked");
    assert.match(second[0].title, /oldest 25 min/);
    assert.equal(w.pushes.length, 2);
    assert.equal(w.pushes[1].tag, w.pushes[0].tag, "the device replaces by tag");

    w.rem.sweep(true);
    w.rem.sweep(true);
    assert.equal(w.pushes.length, 2, "sweeping again before the next step sends nothing");
  } finally { await w.done(); }
});

test("the reminder carries a count and the oldest age, and names every waiting agent and tool", async function () {
  var w = world();
  try {
    var session = w.addSession(1);
    session.activeTaskToolIds = { t1: true, t2: true };
    sessionReclaim.noteTaskLabel(session, "t1", { description: "Alpha" });
    sessionReclaim.noteTaskLabel(session, "t2", { description: "Beta" });
    w.registry.noteSubagentTool(session, "u1", "t1");
    w.registry.noteSubagentTool(session, "u2", "t2");
    w.open(session, "Bash", "u1");
    w.clock.t += 10 * MIN;
    w.open(session, "Write", "u2");
    w.open(session, "Bash");
    w.clock.t += 37 * MIN; w.rem.sweep(true);
    var n = w.live();
    assert.equal(n.length, 1);
    assert.equal(n[0].title, "3 prompts waiting, oldest 47 min");
    assert.match(n[0].body, /Agent: background agent \| Task: "Alpha" \| Agent: background agent \| Task: "Beta"/);
    assert.match(n[0].body, /Tool: Bash, Write/);
  } finally { await w.done(); }
});

// A reminder is a push alone now: answering one of two prompts raises no new push
// (nothing late re-alerts) and leaves the shown reminder, and the last answer
// closes it on every device.
test("answering one prompt of two sends no new push and keeps the reminder, and the last answer closes it", async function () {
  var w = world();
  try {
    var session = w.addSession(1);
    var a = w.open(session, "Bash");
    var b = w.open(session, "Edit");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.match(w.live()[0].title, /^2 prompts waiting/);
    w.registry.respond(a.requestId, { decision: "allow" });
    assert.equal(w.pushes.length, 1, "a recount is not a new push");
    assert.equal(w.closes().length, 0, "a prompt still waits: the reminder stays");
    w.registry.respond(b.requestId, { decision: "deny" });
    assert.equal(w.live().length, 0, "gone as the last prompt is answered");
    assert.equal(w.closes().length, 1, "the push is closed on every device");
  } finally { await w.done(); }
});

test("cancelling (turn end, session end) closes it too", async function () {
  var w = world();
  try {
    var session = w.addSession(1);
    w.open(session, "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.equal(w.live().length, 1);
    w.registry.cancelSession(session, "context_clear");
    assert.equal(w.live().length, 0);
  } finally { await w.done(); }
});

test("a session with reminders switched off gets none, and switching off closes a live one", async function () {
  var w = world();
  try {
    var off = w.addSession(1, { promptRemindersOff: true });
    var on = w.addSession(2);
    w.open(off, "Bash");
    w.open(on, "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    var live = w.live();
    assert.equal(live.length, 1);
    assert.equal(live[0].target.sessionId, "2");
    on.promptRemindersOff = true;
    // The flags handler tells the feed's prompt state changed (lib/project-sessions-flags.js).
    activityFeed.promptStateChanged();
    assert.equal(w.live().length, 0);
  } finally { await w.done(); }
});

test("reminders disabled in configuration send none", async function () {
  var w = world({ config: { enabled: false } });
  try {
    w.open(w.addSession(1), "Bash");
    w.clock.t += 60 * MIN; w.rem.sweep(true);
    assert.equal(w.live().length, 0);
    assert.equal(w.pushes.length, 0);
  } finally { await w.done(); }
});

test("each session has its own one reminder", async function () {
  var w = world();
  try {
    w.open(w.addSession(1), "Bash");
    w.open(w.addSession(2), "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.deepEqual(w.live().map(function (n) { return n.target.sessionId; }).sort(), ["1", "2"]);
    w.clock.t += 10 * MIN; w.rem.sweep(true);
    assert.equal(w.live().length, 2);
  } finally { await w.done(); }
});

test("a reminder targets the session owner, and a push goes to the owner only", async function () {
  var w = world();
  try {
    w.open(w.addSession(1, { ownerId: "alice" }), "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.equal(w.pushes[0].toUser, "alice");
  } finally { await w.done(); }
});

test("a restart: a new sweep over a prompt that is pending again starts from that prompt's own opening", async function () {
  var w = world();
  try {
    var session = w.addSession(1);
    w.open(session, "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.equal(w.live().length, 1);
    // The process restarts: the reminder module is new, the prompt is asked again.
    w.rem.stop();
    var again = w.open(w.addSession(2), "Bash");
    assert.ok(again.pending);
    var fresh = reminders.createPromptReminders({
      push: { sendPush: function (p) { w.pushes.push(p); }, sendPushToUser: function () {} },
      now: function () { return w.clock.t; },
      listSessions: function () { return [{ slug: "p", project: "Proj", session: w.sessions.get(2), prompts: w.registry }]; },
    });
    fresh.sweep(true);
    assert.equal(w.live().filter(function (n) { return n.target.sessionId === "2"; }).length, 0, "not yet due");
    w.clock.t += 5 * MIN; fresh.sweep(true);
    assert.equal(w.live().filter(function (n) { return n.target.sessionId === "2"; }).length, 1, "resumes at its schedule point");
  } finally { await w.done(); }
});

test("a reminder is never kept across a restart and never touches the prompt", async function () {
  var w = world();
  try {
    var session = w.addSession(1);
    var p = w.open(session, "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.equal(w.registry.pendingCount(session), 1);
    assert.equal(fs.existsSync(path.join(home, "console", "notifications.json")), false, "nothing is written for a reminder");
    assert.ok(p.pending);
  } finally { await w.done(); }
});

test("multi-user: a reminder for a session with no owner goes to the admins only", async function () {
  var w = world({ isMultiUser: function () { return true; }, listAdmins: function () { return ["admin-1"]; } });
  try {
    w.open(w.addSession(1), "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.deepEqual(w.pushes.map(function (p) { return p.toUser; }), ["admin-1"]);
  } finally { await w.done(); }
});

test("multi-user: a reminder for a session with no owner and no admin reaches no one", async function () {
  var w = world({ isMultiUser: function () { return true; }, listAdmins: function () { return []; } });
  try {
    w.open(w.addSession(1), "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.deepEqual(w.pushes, []);
  } finally { await w.done(); }
});

test("multi-user: an unreadable mode reads as multi-user, and an owned session still pushes to its owner", async function () {
  var w = world({ isMultiUser: function () { throw new Error("users file unreadable"); }, listAdmins: function () { return ["admin-1"]; } });
  try {
    w.open(w.addSession(1), "Bash");
    w.open(w.addSession(2, { ownerId: "alice" }), "Bash");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    assert.deepEqual(w.pushes.map(function (p) { return p.toUser; }).sort(), ["admin-1", "alice"]);
  } finally { await w.done(); }
});

test("single-user: a reminder for a session with no owner still pushes to every subscriber", async function () {
  for (var mode of [undefined, function () { return false; }]) {
    var w = world({ isMultiUser: mode });
    try {
      w.open(w.addSession(1), "Bash");
      w.clock.t += 6 * MIN; w.rem.sweep(true);
      assert.equal(w.pushes.length, 1);
      assert.equal(w.pushes[0].toUser, undefined, "a broadcast, not a push to one user");
    } finally { await w.done(); }
  }
});

test("the sweep tick is a constant: tickSeconds in config has no effect and no other numeric key exists", function () {
  var delays = [];
  var realSetInterval = global.setInterval;
  global.setInterval = function (fn, ms) { delays.push(ms); return realSetInterval(fn, 1e9); };
  var r = reminders.createPromptReminders({
    listSessions: function () { return []; },
    getConfig: function () { return { tickSeconds: 0.001 }; },
  });
  try {
    r.start();
  } finally {
    r.stop();
    global.setInterval = realSetInterval;
  }
  assert.deepEqual(delays, [reminders.SWEEP_TICK_MS]);
  assert.equal(reminders.SWEEP_TICK_MS, 30000);
  var keys = Object.keys(reminders.resolveSchedule({ tickSeconds: 0.001 })).sort();
  assert.deepEqual(keys, ["enabled", "offsetsMs", "repeatMs"]);
});

test("stopping the reminders (daemon shutdown) closes the push of every live reminder", async function () {
  var w = world();
  try {
    var session = w.addSession(1, { ownerId: "u1" });
    w.open(session, "Edit", "tool1");
    w.clock.t += 6 * MIN; w.rem.sweep(true);
    var shown = w.pushes.filter(function (p) { return p.type === "permission_reminder"; });
    assert.equal(shown.length, 1);
    w.pushes.length = 0;
    w.rem.stop();
    assert.equal(w.pushes.length, 1);
    assert.equal(w.pushes[0].type, "notify_close");
    assert.deepEqual(w.pushes[0].tags, [shown[0].tag]);
  } finally { await w.done(); }
});
