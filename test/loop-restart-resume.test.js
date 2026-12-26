// A loop interrupted by a daemon restart, through a real server: the loop is
// started by its schedule, the project's own destroy() runs as at shutdown, a
// new project context loads the state file and a browser connects. Only the
// vendor query is replaced, and a turn is ended the way the bridge ends it, by
// calling the session's onQueryComplete.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { execFileSync } = require("child_process");
var harness = require("./access-harness");

var H = null;
var RESTART = null;
var SETTINGS = { compactHandoff: false, marker: "kept across a restart" };
var realSetTimeout = global.setTimeout;

test.before(async function () {
  H = await harness.start({
    multiUser: false,
    users: [],
    projects: [],
    serverOpts: { isMultiUser: function () { return false; } },
    beforeServer: function () {
      var serverAuth = require("../lib/server-auth");
      var attach = serverAuth.attachAuth;
      serverAuth.attachAuth = function (deps) {
        return Object.assign({}, attach(deps), {
          getMultiUserFromReq: function () { return null; },
          isRequestAuthed: function () { return true; },
        });
      };
    },
  });
  RESTART = { reason: require("../lib/session-reclaim").RESTART_REASON };
  // A turn that never completes leaves the loop's 10 minute watchdog armed, as
  // it would until the daemon exits: it must not hold this process open.
  global.setTimeout = function (fn, ms) {
    var timer = realSetTimeout.apply(null, arguments);
    if (ms === 10 * 60 * 1000) timer.unref();
    return timer;
  };
});

test.after(async function () {
  global.setTimeout = realSetTimeout;
  await H.stop();
});

async function until(check, what) {
  for (var i = 0; i < 300; i++) {
    var got = check();
    if (got) return got;
    await harness.settle(20);
  }
  throw new Error("timed out waiting for " + what);
}

function git(dir, args) {
  execFileSync("git", args, { cwd: dir, stdio: "ignore" });
}

// A project context over `dir`, its vendor queries held instead of run.
// `polls` are the 30 s intervals the context started, the schedule check among
// them.
function load(dir, slug) {
  var polls = [];
  var realSetInterval = global.setInterval;
  global.setInterval = function (fn, ms) {
    if (ms === 30 * 1000) polls.push(fn);
    return realSetInterval.apply(null, arguments);
  };
  try {
    H.relay.addProject(dir, slug, slug, null, null, null);
  } finally {
    global.setInterval = realSetInterval;
  }
  var ctx = null;
  H.relay.forEachProject(function (c, s) { if (s === slug) ctx = c; });
  var turns = [];
  ctx.sdk.startQuery = function (session) { turns.push(session); };
  return { ctx: ctx, turns: turns, polls: polls };
}

function makeLoop(name, mode, maxIterations) {
  var dir = path.join(H.home, "projects", name);
  var loopDir = path.join(dir, ".claude", "loops", "loop_" + name);
  fs.mkdirSync(loopDir, { recursive: true });
  fs.writeFileSync(path.join(loopDir, "PROMPT.md"), "do the work\n");
  if (mode === "judge") fs.writeFileSync(path.join(loopDir, "JUDGE.md"), "is it done\n");
  fs.writeFileSync(path.join(loopDir, "LOOP.json"), JSON.stringify({ loopMode: mode, settings: SETTINGS }));
  git(dir, ["init", "-q"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]);
  return { dir: dir, id: "loop_" + name, name: "Nightly " + name, maxIterations: maxIterations };
}

function statePath(dir) {
  var loops = path.join(require("../lib/config").CONFIG_DIR, "loops");
  return path.join(loops, require("../lib/utils").resolveEncodedFile(loops, dir, ".json") + ".json");
}

function savedState(dir) {
  return JSON.parse(fs.readFileSync(statePath(dir), "utf8"));
}

function lastRunResult(dir) {
  var file = path.join(path.dirname(statePath(dir)), require("../lib/utils").encodeCwd(dir) + ".jsonl");
  var records = fs.readFileSync(file, "utf8").trim().split("\n").map(function (l) { return JSON.parse(l); });
  var runs = records.filter(function (r) { return r.source === "schedule"; })[0].runs;
  return runs.length ? runs[runs.length - 1].result : null;
}

function endJudge(session, verdict) {
  session.history.push({ type: "delta", text: verdict });
  session.onQueryComplete(session);
}

// Adds a schedule for the loop's files, due at once, and returns its record id.
// The next call of the context's polls fires it.
async function addSchedule(browser, loop, name, skipIfRunning) {
  browser.send({
    type: "schedule_create",
    data: { name: name, taskId: loop.id, date: "2000-01-01", time: "00:00", maxIterations: loop.maxIterations, skipIfRunning: skipIfRunning, approveToolsAutomatically: loop.approveTools },
  });
  // The list spans every project, so wait for this record.
  var listed = await browser.waitFor(function (m) {
    return m.type === "loop_registry_updated" && m.records.some(function (r) { return r.name === name; });
  });
  return listed.records.filter(function (r) { return r.name === name; })[0].id;
}

// Starts the loop by its schedule and runs it up to the named turn of `stopAt`.
async function runUpTo(loop, slug, mode, stopAt, turnRole) {
  var first = load(loop.dir, slug);
  var browser = await H.connect(slug);
  assert.equal(browser.ok, true);
  var recordId = await addSchedule(browser, loop, loop.name);
  first.polls.forEach(function (poll) { poll(); });

  var seen = 0;
  async function nextTurn() {
    var turn = await until(function () { return first.turns[seen]; }, "turn " + (seen + 1));
    seen++;
    return turn;
  }
  var turn = await nextTurn();
  for (var i = 1; i < stopAt; i++) {
    turn.onQueryComplete(turn);
    if (mode === "judge") endJudge(await nextTurn(), "FAIL: more to do in " + i);
    turn = await nextTurn();
  }
  if (turnRole === "judge") {
    turn.onQueryComplete(turn);
    turn = await nextTurn();
  }
  assert.equal(turn.loop.role, turnRole);
  return { context: first, browser: browser, turn: turn, recordId: recordId };
}

// The browser opens the project in the new context.
async function reload(loop, slug) {
  var next = load(loop.dir, slug);
  var browser = await H.connect(slug);
  assert.equal(browser.ok, true);
  return { context: next, browser: browser };
}

var INTERRUPTED_ROWS = [
  { name: "judge mode, coder turn", slug: "jc", mode: "judge", turnRole: "coder", iteration: 3, maxIterations: 5 },
  { name: "judge mode, judge turn", slug: "jj", mode: "judge", turnRole: "judge", iteration: 3, maxIterations: 5 },
  { name: "simple mode, coder turn of the last iteration", slug: "sc", mode: "simple", turnRole: "coder", iteration: 2, maxIterations: 2 },
];

INTERRUPTED_ROWS.forEach(function (row) {
  test("a loop interrupted by a restart resumes where it was: " + row.name, async function () {
    var loop = makeLoop(row.slug, row.mode, row.maxIterations);
    var run = await runUpTo(loop, row.slug, row.mode, row.iteration, row.turnRole);
    var earlier = [];
    if (row.mode === "judge") {
      for (var i = 1; i < row.iteration; i++) earlier.push(i + " fail");
    }

    run.browser.ws.terminate();
    await run.context.ctx.destroy(RESTART);
    var turnsBefore = run.context.turns.length;
    run.turn.onQueryComplete(run.turn);
    await harness.settle(1300);

    assert.equal(run.context.turns.length, turnsBefore, "no judge or next iteration starts");
    var saved = savedState(loop.dir);
    assert.equal(saved.phase, "executing");
    assert.equal(saved.active, true);
    assert.equal(saved.iteration, row.iteration);
    assert.equal(saved.results.length, earlier.length);

    var next = await reload(loop, row.slug + "-again");
    var coder = await until(function () { return next.context.turns[0]; }, "the resumed iteration");
    assert.equal(coder.loop.role, "coder");
    assert.equal(coder.loop.iteration, row.iteration);
    assert.deepEqual(coder.loopSettings, SETTINGS);
    var started = await next.browser.waitFor(function (m) { return m.type === "loop_started"; });
    assert.equal(started.name, loop.name);
    assert.equal(started.maxIterations, row.maxIterations);

    coder.onQueryComplete(coder);
    if (row.mode === "judge") {
      endJudge(await until(function () { return next.context.turns[1]; }, "the judge"), "PASS: done");
    }
    var finished = await next.browser.waitFor(function (m) { return m.type === "loop_finished"; });
    assert.equal(finished.iterations, row.iteration);
    var results = finished.results.map(function (r) { return r.iteration + " " + r.verdict; });
    assert.deepEqual(results, row.mode === "judge" ? earlier.concat(row.iteration + " pass") : []);
    var scheduled = await next.browser.waitFor(function (m) { return m.type === "schedule_run_finished"; });
    assert.equal(scheduled.recordId, run.recordId);
    next.browser.ws.terminate();
  });
});

// A stop with the daemon up: the turn that then ends must not finish the loop
// any other way.
var STOP_ROWS = [
  { name: "the last simple-mode turn", slug: "up-simple", mode: "simple", turnRole: "coder", maxIterations: 1 },
  { name: "a turn with no judge", slug: "up-nojudge", mode: "judge", turnRole: "coder", maxIterations: 1 },
  { name: "a judge turn that then answers PASS", slug: "up-pass", mode: "judge", turnRole: "judge", maxIterations: 3 },
];

STOP_ROWS.forEach(function (row) {
  test("a loop stopped during " + row.name + " ends as stopped", async function () {
    var loop = makeLoop(row.slug, row.mode, row.maxIterations);
    var run = await runUpTo(loop, row.slug, row.mode, 1, row.turnRole);
    run.browser.send({ type: "loop_stop" });
    await run.browser.waitFor(function (m) { return m.type === "loop_stopping"; });

    if (row.turnRole === "judge") endJudge(run.turn, "PASS: done");
    else run.turn.onQueryComplete(run.turn);

    var finished = await run.browser.waitFor(function (m) { return m.type === "loop_finished"; });
    assert.equal(finished.reason, "stopped");
    assert.equal(lastRunResult(loop.dir), "stopped");
    run.browser.ws.terminate();
  });
});

test("a finished scheduled loop leaves no schedule behind for a later loop to report", async function () {
  var loop = makeLoop("done-then-hand", "simple", 1);
  var run = await runUpTo(loop, "done-then-hand", "simple", 1, "coder");
  run.turn.onQueryComplete(run.turn);
  var scheduled = await run.browser.waitFor(function (m) { return m.type === "schedule_run_finished"; });
  assert.equal(scheduled.recordId, run.recordId);
  run.browser.ws.terminate();
  await harness.settle(200);
  await run.context.ctx.destroy(RESTART);
  // Only a prepared loop is started by hand: the same one, prepared again.
  fs.writeFileSync(statePath(loop.dir), JSON.stringify(Object.assign(savedState(loop.dir), { phase: "approval" })));

  var next = await reload(loop, "done-then-hand-again");
  next.browser.send({ type: "loop_start", maxIterations: 1 });
  var turn = await until(function () { return next.context.turns[0]; }, "the loop started by hand");
  turn.onQueryComplete(turn);
  await next.browser.waitFor(function (m) { return m.type === "loop_finished"; });
  await harness.settle(200);
  assert.deepEqual(next.browser.inbox.filter(function (m) { return m.type === "schedule_run_finished"; }), []);
  next.browser.ws.terminate();
});

// Removing a project is not a restart: the loop ends, and adding the directory
// again resumes nothing. `between` removes it after a turn has completed and
// before the next iteration's delayed start.
var REMOVAL_ROWS = [
  { name: "during a coder turn, with a schedule queued", slug: "rm-coder", mode: "judge", turnRole: "coder", queued: true },
  { name: "during a judge turn", slug: "rm-judge", mode: "judge", turnRole: "judge" },
  { name: "between two iterations", slug: "rm-between", mode: "simple", turnRole: "coder", between: true },
];

REMOVAL_ROWS.forEach(function (row) {
  test("a loop whose project is removed ends as stopped: " + row.name, async function () {
    var loop = makeLoop(row.slug, row.mode, 3);
    var run = await runUpTo(loop, row.slug, row.mode, 1, row.turnRole);
    if (row.queued) {
      await addSchedule(run.browser, loop, "Queued " + row.slug, false);
      run.context.polls.forEach(function (poll) { poll(); });
    }
    if (row.between) run.turn.onQueryComplete(run.turn);
    var turnsBefore = run.context.turns.length;

    run.browser.ws.terminate();
    H.relay.removeProject(row.slug);
    if (!row.between) run.turn.onQueryComplete(run.turn);
    await harness.settle(1300);

    assert.equal(run.context.turns.length, turnsBefore, "no turn starts in the removed project");
    var saved = savedState(loop.dir);
    assert.equal(saved.phase, "done");
    assert.equal(saved.active, false);

    var next = await reload(loop, row.slug + "-again");
    await harness.settle(800);
    assert.equal(next.context.turns.length, 0, "nothing resumes");
    next.browser.ws.terminate();
  });
});

// Once the context is closing nothing starts, so nothing is saved over what a
// restart resumes from, or over a removed project's end.
var CLOSING_ROWS = [
  {
    name: "a daemon shutdown between two iterations", slug: "close-between", phase: "executing",
    close: async function (run) {
      run.turn.onQueryComplete(run.turn);
      run.browser.ws.terminate();
      await run.context.ctx.destroy(RESTART);
    },
  },
  {
    name: "a loop_start handled after the project was removed", slug: "close-start", phase: "done",
    close: async function (run) {
      H.relay.removeProject("close-start");
      run.browser.send({ type: "loop_start", maxIterations: 3 });
    },
  },
];

CLOSING_ROWS.forEach(function (row) {
  test("a closing project starts no loop run or turn: " + row.name, async function () {
    var loop = makeLoop(row.slug, "simple", 3);
    var run = await runUpTo(loop, row.slug, "simple", 1, "coder");
    var turnsBefore = run.context.turns.length;
    await row.close(run);
    await harness.settle(1300);

    assert.equal(run.context.turns.length, turnsBefore, "no turn starts");
    var saved = savedState(loop.dir);
    assert.equal(saved.phase, row.phase);
    assert.equal(saved.active, row.phase === "executing");
    assert.equal(saved.iteration, 1);
    run.browser.ws.terminate();
  });
});

test("a scheduled loop that fails to start leaves no schedule behind", async function () {
  var loop = makeLoop("no-start", "simple", 1);
  fs.rmSync(path.join(loop.dir, ".git"), { recursive: true, force: true });
  var context = load(loop.dir, "no-start");
  var browser = await H.connect("no-start");
  await addSchedule(browser, loop, loop.name);
  context.polls.forEach(function (poll) { poll(); });
  // The schedule's own start is refused, and that is told and recorded as its run.
  var refused = await browser.waitFor(function (m) { return m.type === "schedule_run_finished"; });
  assert.match(refused.reason, /^Failed to get git HEAD: /);

  git(loop.dir, ["init", "-q"]);
  git(loop.dir, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]);
  browser.send({ type: "loop_start", maxIterations: 1 });
  var turn = await until(function () { return context.turns[0]; }, "the loop started by hand");
  turn.onQueryComplete(turn);
  await browser.waitFor(function (m) { return m.type === "loop_finished"; });
  await harness.settle(200);
  assert.deepEqual(browser.inbox.filter(function (m) { return m.type === "schedule_run_finished"; }), [refused], "the run started by hand is not told as the schedule's");
  assert.equal(lastRunResult(loop.dir), refused.reason, "nor recorded as one");
  browser.ws.terminate();
});

// A queued start is taken up by a timer of its own, where an error ends the
// console: a stored schedule that would raise one there is set aside.
test("a queued start runs on beside a stored schedule with rounds of the wrong kind", async function (t) {
  var said = t.mock.method(console, "error", function () {});
  var loop = makeLoop("queued-kind", "simple", 1);
  var due = { source: "schedule", enabled: true, date: "2999-01-01", time: "00:00", linkedTaskId: loop.id, skipIfRunning: false, runs: [] };
  var lines = [
    Object.assign({ id: "loop_first", name: "first", maxIterations: 1 }, due),
    Object.assign({ id: "loop_odd", name: "odd", maxIterations: { toString: 1, valueOf: 1 } }, due),
  ].map(function (record) { return JSON.stringify(record); });
  var loops = path.join(require("../lib/config").CONFIG_DIR, "loops");
  var file = path.join(loops, require("../lib/utils").encodeCwd(loop.dir) + ".jsonl");
  fs.mkdirSync(loops, { recursive: true });
  fs.writeFileSync(file, lines.join("\n") + "\n");
  var context = load(loop.dir, "queued-kind");
  var browser = await H.connect("queued-kind");

  var clock = t.mock.method(Date, "now", function () { return new Date(2999, 0, 1, 0, 1).getTime(); });
  context.polls.forEach(function (poll) { poll(); });
  clock.mock.restore();
  var turn = await until(function () { return context.turns[0]; }, "the first schedule's turn");
  turn.onQueryComplete(turn);
  await browser.waitFor(function (m) { return m.type === "loop_finished"; });
  await harness.settle(1300);

  assert.equal(context.turns.length, 1, "nothing was queued behind it");
  assert.ok(fs.readFileSync(file, "utf8").split("\n").indexOf(lines[1]) !== -1, "kept as it stands");
  assert.ok(said.mock.calls.some(function (c) { return /loop_odd.*maxIterations/.test(c.arguments[0]); }), "named in the log");
  browser.ws.terminate();
});

var STOPPING_ROWS = [
  { name: "the aborted turn completes during the shutdown", slug: "stop-done", completes: true },
  { name: "the daemon exits before the turn completes", slug: "stop-gone", completes: false },
];

STOPPING_ROWS.forEach(function (row) {
  test("a loop the user asked to stop ends as stopped across a restart: " + row.name, async function () {
    var loop = makeLoop(row.slug, "simple", 1);
    var run = await runUpTo(loop, row.slug, "simple", 1, "coder");

    // The stop's 5 s fallback belongs to the process that is going away.
    var guarded = global.setTimeout;
    global.setTimeout = function (fn, ms) {
      if (ms === 5000) return 0;
      return guarded.apply(null, arguments);
    };
    try {
      run.browser.send({ type: "loop_stop" });
      await run.browser.waitFor(function (m) { return m.type === "loop_stopping"; });
    } finally {
      global.setTimeout = guarded;
    }
    run.browser.ws.terminate();
    await run.context.ctx.destroy(RESTART);
    if (row.completes) run.turn.onQueryComplete(run.turn);
    await harness.settle(200);

    var next = await reload(loop, row.slug + "-again");
    await until(function () { return savedState(loop.dir).active === false; }, "the loop to end");
    await harness.settle(700);
    assert.equal(next.context.turns.length, 0, "the stopped loop does not resume");
    assert.equal(savedState(loop.dir).phase, "done");
    assert.equal(lastRunResult(loop.dir), "stopped");
    next.browser.ws.terminate();
  });
});

function registryPath(dir) {
  return path.join(path.dirname(statePath(dir)), require("../lib/utils").encodeCwd(dir) + ".jsonl");
}

// What happens between the first session of a loop and its next one, and whether
// that next one still approves tools. `stored` changes the two files a restart
// reads; `running` acts on the running loop.
function setAside(dir) {
  var lines = fs.readFileSync(registryPath(dir), "utf8").trim().split("\n").map(JSON.parse);
  lines.forEach(function (r) { r.cron = "0 9 30 2 *"; });
  fs.writeFileSync(registryPath(dir), lines.map(JSON.stringify).join("\n") + "\n");
}
var APPROVE_ROWS = [
  { name: "off, its record set aside at a restart", slug: "ap-aside", on: false, stored: setAside, asks: true },
  { name: "off, the schedules unreadable at a restart", slug: "ap-unread", on: false, unreadable: true, asks: true },
  { name: "off, switched on before a restart", slug: "ap-there", on: false, change: true, stored: function () {}, asks: false },
  { name: "off, its record removed while it runs", slug: "ap-removed", on: false, remove: true, asks: true },
  { name: "switched off, its record removed before any next session", slug: "ap-rm-now", on: true, change: false, atOnce: true, remove: true, asks: true },
  { name: "switched off, its record set aside before any next session", slug: "ap-off-now", on: true, change: false, atOnce: true, stored: setAside, asks: true },
  { name: "switched off while it runs, its record set aside at a restart", slug: "ap-off", on: true, change: false, stored: setAside, asks: true },
  { name: "on, its record set aside at a restart", slug: "ap-on", on: true, stored: setAside, asks: false },
  {
    name: "saved without the answer, its record set aside", slug: "ap-old", on: true, asks: true,
    stored: function (dir) {
      var saved = savedState(dir);
      delete saved.approveTools;
      fs.writeFileSync(statePath(dir), JSON.stringify(saved));
      setAside(dir);
    },
  },
];

test("a loop set to ask goes on asking when its record is missing", async function (t) {
  t.mock.method(console, "error", function () {});
  for (var row of APPROVE_ROWS) {
    await t.test(row.name, async function (sub) {
      var loop = makeLoop(row.slug, "simple", 3);
      loop.approveTools = row.on;
      var run = await runUpTo(loop, row.slug, "simple", 1, "coder");
      assert.equal(run.turn.loop.approveTools, row.on, "the first session");
      if (row.change !== undefined) {
        run.browser.send({ type: "loop_registry_update", id: run.recordId, data: { approveToolsAutomatically: row.change } });
        // Not the answer to the schedule's own form, which came before it.
        await run.browser.waitFor(function (m) { return m.type === "loop_form_result" && m.request === "loop_registry_update"; });
      }
      var next;
      if (row.remove) {
        run.browser.send({ type: "loop_registry_remove", id: run.recordId });
        await harness.settle(150);
        run.turn.onQueryComplete(run.turn);
        next = await until(function () { return run.context.turns[1]; }, "the next iteration");
        run.browser.ws.terminate();
        await run.context.ctx.destroy(RESTART);
      } else {
        // A change while the loop runs counts for its next session, which saves it.
        if (row.change !== undefined && !row.atOnce) {
          run.turn.onQueryComplete(run.turn);
          await until(function () { return run.context.turns[1]; }, "the next iteration");
        }
        run.browser.ws.terminate();
        await run.context.ctx.destroy(RESTART);
        await harness.settle(200);
        row.stored && row.stored(loop.dir);
        var file = registryPath(loop.dir);
        var read = fs.readFileSync;
        if (row.unreadable) sub.mock.method(fs, "readFileSync", function (p) {
          if (p === file) throw Object.assign(new Error("denied"), { code: "EACCES" });
          return read.apply(fs, arguments);
        });
        var again = await reload(loop, row.slug + "-again");
        next = await until(function () { return again.context.turns[0]; }, "the resumed iteration");
        again.browser.ws.terminate();
      }
      assert.equal(next.loop.approveTools, !row.asks);
    });
  }
});

var NO_RECORD_ROWS = [
  { name: "approves tools when no choice comes with the start", slug: "ap-none", approves: true },
  { name: "goes by the choice that came with the start", slug: "ap-chosen", choice: false, approves: false },
];

test("a loop with no record, when it is started", async function (t) {
  for (var row of NO_RECORD_ROWS) {
    await t.test(row.name, async function () {
      var loop = makeLoop(row.slug, "simple", 1);
      var context = load(loop.dir, row.slug);
      var browser = await H.connect(row.slug);
      await browser.waitFor(function (m) { return m.type === "ralph_phase"; });
      browser.send({ type: "loop_start", maxIterations: 1, approveToolsAutomatically: row.choice });
      var turn = await until(function () { return context.turns[0]; }, "the loop started by hand");
      assert.equal(turn.loop.approveTools, row.approves);
      turn.onQueryComplete(turn);
      browser.ws.terminate();
    });
  }
});
