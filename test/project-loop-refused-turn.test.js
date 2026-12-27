"use strict";
// A loop's round or judge whose start gave no turn, through the real loop with a
// scripted startQuery and the test clock.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var execFileSync = require("child_process").execFileSync;

var { attachLoop } = require("../lib/project-loop");
var everyRight = require("./helpers/every-right");

var LOAD = { text: "no room", retryable: true };
var UNCHECKED = { text: "access not checked", retryable: false, rights: { unknown: true } };

// answers(n, role): the refusal of the nth start, or nothing when it starts. A
// start that runs ends only when the row says so.
function world(answers, opts) {
  opts = opts || {};
  var cwd = fs.mkdtempSync(path.join(os.tmpdir(), "loop-refused-"));
  var env = Object.assign({}, process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });
  execFileSync("git", ["init", "-q"], { cwd: cwd, env: env });
  execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "init"], { cwd: cwd, env: env });
  var dir = path.join(cwd, ".claude", "loops", "loop_refused");
  fs.mkdirSync(dir, { recursive: true });
  var mode = opts.judge ? "judged" : "simple";
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "Do the task.");
  if (opts.judge) fs.writeFileSync(path.join(dir, "JUDGE.md"), "Is it done?");
  fs.writeFileSync(path.join(dir, "LOOP.json"), JSON.stringify({ loopMode: mode, maxIterations: 3 }));

  var w = { starts: [], sent: [], working: [], sessions: new Map(), at: 0, unread: false };
  var noop = function () {};
  var next = 1;
  var sm = {
    sessions: w.sessions, setResolveLoopInfo: noop, saveSessionFile: noop, appendToSessionFile: noop, broadcastSessionList: noop,
    createSession: function () {
      var s = { localId: next++, history: [], loop: {}, isProcessing: false };
      w.sessions.set(s.localId, s);
      return s;
    },
    recordHistoryEntry: function (s, entry) { s.history.push(entry); },
  };
  var engine = attachLoop({
    cwd: cwd, slug: "p", sm: sm,
    sdk: {
      startQuery: function (session, text, images, user, initiator, messageId, leads) {
        var n = w.starts.push({ at: w.at, session: session, text: text, leads: leads });
        var refused = answers(n, session.loop.role);
        if (refused) {
          session.isProcessing = false;
          // opts.once: only the first try writes, as the console does for load.
          if (!opts.once || n === opts.first) session.history.push({ type: "error", text: refused.text }, { type: "done", code: 1 });
          return Promise.resolve({ refused: refused });
        }
        return Promise.resolve();
      },
      stopTurn: noop, removeResume: noop,
    },
    send: function (m) { w.sent.push(m); }, sendTo: noop, sendToSession: function (id, m) { if (m.status === "processing") w.working.push(id); }, pushModule: null, notificationsModule: null,
    getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; }, getStatus: noop,
    getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop, hydrateImageRefs: noop,
    rights: Object.assign({}, everyRight, {
      ask: function () { return w.unread ? { may: "unknown" } : everyRight.ask.apply(everyRight, arguments); },
    }),
  });
  engine.stopTimer();
  w.engine = engine;
  engine.loopState.loopId = "loop_refused";
  engine.loopState.loopFilesId = "loop_refused";
  engine.loopState.wizardData = { loopMode: mode };
  w.start = function () { engine.startLoop({ maxIterations: 3, personId: opts.person }); };
  // Moves the clock a second at a time, so each start's answer is read.
  w.run = async function (t, seconds) {
    for (var i = 0; i < seconds; i++) {
      w.at++;
      t.mock.timers.tick(1000);
      await new Promise(function (resolve) { setImmediate(resolve); });
    }
  };
  w.read = function () { return new Promise(function (resolve) { setImmediate(resolve); }); };
  w.finished = function () { return w.sent.filter(function (m) { return m.type === "loop_finished"; })[0]; };
  w.clean = async function (t) {
    engine.stopLoop();
    await w.run(t, 6);
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return w;
}

// One row, with its own world and the test clock.
function row(name, answers, opts, body) {
  test(name, async function (t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    var w = world(answers, opts);
    try {
      await body(w, t);
    } finally {
      await w.clean(t);
    }
  });
}

function turnEnds(session) {
  session.history.push({ type: "done", code: 0 });
  session.onQueryComplete(session);
}

function verdicts(w) {
  return w.engine.loopState.results.map(function (r) { return [r.verdict, r.summary]; });
}

var ROUND = { name: "a round", role: "coder", judge: false, first: 1 };
var JUDGE = { name: "a judge", role: "judge", judge: true, first: 2 };

var WAITED_OUT = [
  { name: "refused for load", refusal: LOAD },
  { name: "whose rights could not be checked", refusal: UNCHECKED },
];

[ROUND, JUDGE].forEach(function (kind) {
  WAITED_OUT.forEach(function (waited) {
    var refusedSix = function (n) { return n >= kind.first && n < kind.first + 6 ? waited.refusal : undefined; };
    row("a loop starts " + kind.name + " " + waited.name + " again in the same session, with growing pauses", refusedSix, kind, async function (w, t) {
      w.start();
      if (kind.judge) turnEnds(w.starts[0].session);
      // The first answer is read before the clock moves.
      await w.read();
      var session = w.starts[kind.first - 1].session;
      // Past the watchdog's ten minutes, which is off while the start waits.
      await w.run(t, 30 + 60 + 120 + 240 + 480 + 600 + 5);
      var tries = w.starts.slice(kind.first - 1);
      assert.equal(tries.length, 7);
      assert.ok(tries.every(function (s) { return s.session === session && s.text === tries[0].text && s.leads === tries[0].leads; }));
      assert.deepEqual(tries.slice(1).map(function (s, i) { return s.at - tries[i].at; }), [30, 60, 120, 240, 480, 600]);
      assert.equal(w.engine.loopState.iteration, 1, "no round used up");
      assert.equal(w.engine.loopState.results.length, 0, "no verdict");
      if (kind.judge) session.history.push({ type: "delta", text: "PASS: done" });
      turnEnds(session);
      assert.equal(w.engine.loopState.results.length, kind.judge ? 1 : 0);
    });
  });

  row("a start that fails once is an error of " + kind.name + " at once, and the loop goes on",
    function (n) { return n === kind.first ? { text: "no query", retryable: true, failed: true } : undefined; }, kind, async function (w, t) {
      w.start();
      if (kind.judge) turnEnds(w.starts[0].session);
      await w.read();
      assert.deepEqual(verdicts(w), [["error", "no query"]]);
      assert.ok(w.sent.some(function (m) { return m.type === "loop_verdict" && m.verdict === "error" && m.summary === "no query"; }));
      await w.run(t, 1);
      assert.equal(w.starts.length, kind.first, "not before the two seconds");
      await w.run(t, 1);
      assert.equal(w.starts.length, kind.first + 1);
      assert.notEqual(w.starts[kind.first].session, w.starts[kind.first - 1].session);
      assert.equal(w.engine.loopState.iteration, 2);
      turnEnds(w.starts[kind.first].session);
      assert.equal(w.engine.loopState.results.length, 1);
    });

  // A failure that says it may be tried again, and one that says it may not.
  var failed = { text: "no query", retryable: !kind.judge, failed: true };
  row("a start that always fails for " + kind.name + " ends the loop after its rounds, each with the reason",
    function (n, role) { return role === kind.role ? failed : undefined; }, kind, async function (w, t) {
      w.start();
      for (var i = 0; i < 3; i++) {
        if (kind.judge) turnEnds(w.starts[w.starts.length - 1].session);
        await w.run(t, 3);
      }
      assert.equal(w.finished() && w.finished().reason, "max_iterations");
      assert.deepEqual(verdicts(w), [["error", "no query"], ["error", "no query"], ["error", "no query"]]);
      assert.equal(w.starts.filter(function (s) { return s.session.loop.role === kind.role; }).length, 3);
    });

  row(kind.name + " that gives no turn for ten minutes is an error of the round", function () {}, kind, async function (w, t) {
    w.start();
    if (kind.judge) turnEnds(w.starts[0].session);
    await w.run(t, 600);
    var who = kind.judge ? "Judge" : "Coder";
    assert.deepEqual(verdicts(w), [["error", who + " session timed out (no completion signal)"]]);
    await w.run(t, 2);
    assert.equal(w.starts.length, kind.first + 1);
  });
});

[ROUND, JUDGE].forEach(function (kind) {
  var refusedThree = function (n) { return n >= kind.first && n < kind.first + 3 ? LOAD : undefined; };
  row("after tries that write nothing, " + kind.name + " is not shown working until one started, and is not taken for failed",
    refusedThree, Object.assign({ once: true }, kind), async function (w, t) {
      w.start();
      if (kind.judge) turnEnds(w.starts[0].session);
      await w.read();
      var session = w.starts[kind.first - 1].session;
      var shown = function () { return w.working.filter(function (id) { return id === session.localId; }).length; };
      // A round is announced when it is made, a judge is not.
      var made = kind.judge ? 0 : 1;
      await w.run(t, 30 + 60);
      assert.equal(shown(), made);
      await w.run(t, 120);
      assert.equal(shown(), made + 1);
      if (kind.judge) session.history.push({ type: "delta", text: "PASS: done" });
      turnEnds(session);
      assert.ok(verdicts(w).every(function (v) { return v[0] !== "error"; }));
    });
});

row("a round that ran after a refused try is not taken for failed", function (n) { return n === 1 ? LOAD : undefined; }, {}, async function (w, t) {
  w.start();
  await w.read();
  await w.run(t, 30);
  assert.equal(w.starts.length, 2);
  turnEnds(w.starts[1].session);
  assert.deepEqual(verdicts(w), []);
  await w.run(t, 1);
  assert.equal(w.starts.length, 3, "the next round follows as after any good one");
});

row("a queued message goes with the second try too and is recorded once", function (n) { return n === 2 ? LOAD : undefined; }, {}, async function (w, t) {
  w.start();
  w.engine.handleLoopMessage(null, { type: "loop_message", text: "also this" });
  turnEnds(w.starts[0].session);
  await w.run(t, 1 + 30);
  assert.equal(w.starts.length, 3);
  var first = w.starts[1], second = w.starts[2];
  assert.equal(second.session, first.session);
  assert.deepEqual(second.leads.map(function (m) { return m.text; }), ["also this"]);
  assert.ok(second.leads[0].messageId);
  assert.equal(second.leads[0].messageId, first.leads[0].messageId);
  assert.equal(second.session.history.filter(function (e) { return e.type === "user_message" && e.text === "also this"; }).length, 1);
});

[
  { name: "refused for good", refusal: { text: "no settings", retryable: false } },
  { name: "refused by a check of the rights that says no", refusal: { text: "no access", retryable: false, rights: { unknown: false } } },
].forEach(function (good) {
  row("a loop whose start is " + good.name + " ends at once with the reason",
    function () { return good.refusal; }, {}, async function (w, t) {
      w.start();
      await w.read();
      assert.equal(w.finished() && w.finished().reason, "error");
      assert.ok(w.sent.some(function (m) { return m.type === "loop_error" && m.text === good.refusal.text; }));
      await w.run(t, 700);
      assert.equal(w.starts.length, 1);
    });
});

[
  { name: "a waiting loop that is stopped is finished within seconds and starts nothing more", end: function (engine) { engine.stopLoop(); }, reason: "stopped" },
  { name: "a waiting loop starts nothing once the console is shutting down", end: function (engine) { engine.destroy({ daemonShutdown: true }); } },
].forEach(function (end) {
  row(end.name, function () { return LOAD; }, {}, async function (w, t) {
    w.start();
    await w.run(t, 40);
    assert.equal(w.starts.length, 2, "it is waiting for its third try");
    end.end(w.engine);
    await w.run(t, 6);
    if (end.reason) assert.equal(w.finished() && w.finished().reason, end.reason);
    await w.run(t, 700);
    assert.equal(w.starts.length, 2);
  });
});

row("a waiting loop goes on waiting while its person's rights cannot be read",
  function (n) { return n === 1 ? LOAD : undefined; }, { person: "u1" }, async function (w, t) {
    w.start();
    await w.read();
    w.unread = true;
    await w.run(t, 60);
    assert.equal(w.starts.length, 1);
    assert.equal(w.finished(), undefined);
    w.unread = false;
    await w.run(t, 5);
    assert.equal(w.starts.length, 2);
  });
