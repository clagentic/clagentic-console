// What a running session says about itself (a refused change, a warning about
// its size or the memory for it) is told to the pages that show that session.
// A real server, real sign-ins and sockets; the agent is a stand-in.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var harness = require("./access-harness");
var sessions = require("./helpers/session-browser");

var H = null;
var alice, bob, mine;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "alice", username: "alice" }, { key: "bob", username: "bob" }],
    projects: [{ slug: "pub", visibility: "public", ownerKey: "alice" }],
    beforeServer: sessions.standIns,
  });
  var sm = sessions.contextOf(H, "pub").sm;
  function open(key) {
    return sm.createSession({ vendor: "claude", ownerId: H.people[key].id, sessionVisibility: "private", activate: false });
  }
  mine = open("alice");
  var theirs = open("bob");
  alice = await H.connect("pub", "alice");
  bob = await H.connect("pub", "bob");
  alice.send({ type: "switch_session", id: mine.localId });
  bob.send({ type: "switch_session", id: theirs.localId });
  await harness.settle(150);
  await sessions.claudeTurn(H, "pub", mine);
});

test.after(async function () {
  if (H) await H.stop();
});

// How often each of the two pages was sent the words.
function told(words) {
  return [alice, bob].map(function (page) {
    return page.inbox.filter(function (m) { return String(m.text || m.message || "").indexOf(words) !== -1; }).length;
  });
}

var REFUSALS = [
  { name: "model", method: "setModel", send: { type: "set_model", model: "m" }, words: "Failed to switch model: not this one" },
  { name: "effort", method: "setEffort", send: { type: "set_effort", effort: "high" }, words: "Failed to change effort: not this one" },
  { name: "permission mode", method: "setPermissionMode", send: { type: "set_permission_mode", mode: "plan" }, words: "Failed to set permission mode: not this one" },
];

test("a change the running query refuses is told once, to the session it is about", async function (t) {
  for (var row of REFUSALS) {
    await t.test(row.name, async function () {
      // A refusal as the agent gives it: a switch of mode that only breaks off is not told at once.
      var refusal = Object.assign(new Error("not this one"), { errorClass: "control_request_failed" });
      mine.queryInstance[row.method] = function () { return Promise.reject(refusal); };
      alice.inbox.length = 0;
      bob.inbox.length = 0;
      alice.send(row.send);
      await harness.settle(200);
      assert.deepEqual(told(row.words), [1, 0]);
    });
  }
});

var MB = 1024 * 1024;
// The limits, each by the memory the machine reports and the size of the session.
var NOTICES = [
  { name: "no memory to start a query", fresh: true, availableKb: 1024, words: "Query blocked" },
  { name: "the context window nearly full", tokens: 180000, window: 200000, words: "Session context is 90% full" },
  { name: "a context too large for the memory", tokens: 30000, headroomMb: 100, words: "Session blocked" },
  { name: "a large context", tokens: 20000, headroomMb: 100, words: "Large session context" },
];

test("a limit on a session's size or memory is told to the pages that show it", async function (t) {
  var sdk = sessions.contextOf(H, "pub").sdk;
  var running = mine.queryInstance;
  var read = fs.readFileSync;
  for (var row of NOTICES) {
    await t.test(row.name, async function (t) {
      t.mock.method(fs, "readFileSync", function (file) {
        var name = String(file);
        if (name === "/proc/meminfo") return "MemAvailable: " + (row.availableKb || 64 * MB) + " kB\n";
        if (/memory\.current$/.test(name)) return String(900 * MB);
        if (/memory\.max$/.test(name)) return row.headroomMb ? String((900 + row.headroomMb) * MB) : "max";
        return read.apply(fs, arguments);
      });
      mine.queryInstance = row.fresh ? null : running;
      mine.lastStreamInputTokens = row.tokens || 0;
      mine.lastContextUsage = row.window ? { maxTokens: row.window } : undefined;
      alice.inbox.length = 0;
      bob.inbox.length = 0;
      await sdk.startQuery(mine, "go", undefined, null, "human");
      await harness.settle(150);
      var seen = told(row.words);
      assert.ok(seen[0] > 0, "the page of the session is told");
      assert.equal(seen[1], 0, "another session's page is not");
    });
  }
  mine.queryInstance = running;
});
