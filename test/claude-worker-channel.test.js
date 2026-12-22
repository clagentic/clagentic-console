"use strict";
// The daemon's channel to the Claude worker comes with the worker's start call:
// one more pipe in the child's stdio. These rows go through the real
// spawnWorker and the real worker script, as the test's own account, with the
// Claude Agent SDK swapped for the stand-in in test/fixtures/fake-agent-sdk.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var net = require("net");
var os = require("os");
var path = require("path");
var { pathToFileURL } = require("url");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "worker-channel-"));
var REGISTER = pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "register.mjs")).href;
var WORKER = path.join(__dirname, "..", "lib", "yoke", "adapters", "claude-worker.js");
var ACCOUNT = os.userInfo().username;
var HAVE_PROC = fs.existsSync("/proc/self/fd");

// Preparing file access widens modes on the install path: not this test's job.
require("../lib/yoke/adapters/worker-access").prepareWorkerAccess = function () {};

// Every worker start is recorded as the adapter asked for it, then run for real
// with the stand-in SDK preloaded and HOME inside the sandbox. A row may alter
// what is started through `alter`.
var starts = [];
var alter = null;
var realSpawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  if (!args || args[0] !== WORKER) return realSpawn.apply(childProcess, arguments);
  var asked = { command: command, args: args.slice(), options: options };
  var run = {
    args: ["--import", REGISTER].concat(args),
    options: Object.assign({}, options, { env: Object.assign({}, options.env, { HOME: SANDBOX }) }),
  };
  if (alter) alter(run);
  asked.child = realSpawn(command, run.args, run.options);
  starts.push(asked);
  return asked.child;
};
var claude = require("../lib/yoke/adapters/claude");
childProcess.spawn = realSpawn;

var adapter = claude.createClaudeAdapter({ cwd: SANDBOX });

test.after(function () {
  starts.forEach(function (s) {
    if (!s.child.pid) return;
    // The group: the worker and whatever it started.
    try { process.kill(-s.child.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
  });
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function within(promise, ms, label) {
  var timer;
  return Promise.race([
    promise,
    new Promise(function (_, reject) { timer = setTimeout(function () { reject(new Error("timed out: " + label)); }, ms); }),
  ]).finally(function () { clearTimeout(timer); });
}

function collect(worker) {
  var messages = [];
  var waiters = [];
  worker.onMessage(function (m) {
    messages.push(m);
    waiters = waiters.filter(function (w) {
      if (!w.match(m)) return true;
      w.resolve(m);
      return false;
    });
  });
  function next(match, label) {
    var seen = messages.find(match);
    if (seen) return Promise.resolve(seen);
    return within(new Promise(function (resolve) { waiters.push({ match: match, resolve: resolve }); }), 20000, label);
  }
  next.all = messages;
  return next;
}

function probe(call) {
  return function (m) { return m.type === "sdk_event" && m.event.type === "fake_probe" && m.event.call === call; };
}

async function query(extra, claudeExtra) {
  var handle = await adapter.createQuery(Object.assign({
    cwd: SANDBOX,
    adapterOptions: { CLAUDE: Object.assign({ linuxUser: ACCOUNT }, claudeExtra) },
  }, extra));
  var worker = handle._adapterState.worker;
  return { handle: handle, worker: worker, next: collect(worker) };
}

function textOf(message) {
  return message.event.message.message.content.map(function (c) { return c.text || ""; }).join("");
}

async function end(worker) {
  worker.kill();
  await within(worker.exitPromise, 10000, "the worker's exit");
}

test("a worker start makes no temp entry, listens on nothing and names no channel", { timeout: 30000 }, async function () {
  var tmp = fs.mkdtempSync(path.join(SANDBOX, "tmp-"));
  var savedTmp = process.env.TMPDIR;
  var realListen = net.Server.prototype.listen;
  var realLog = console.log;
  var realError = console.error;
  var listens = 0;
  var logged = [];
  var worker;
  var before = starts.length;
  process.env.TMPDIR = tmp;
  net.Server.prototype.listen = function () { listens++; return realListen.apply(this, arguments); };
  console.log = console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  try {
    worker = claude._test_spawnWorker(ACCOUNT, WORKER, SANDBOX);
    await within(worker.readyPromise, 20000, "ready");
    assert.deepEqual(fs.readdirSync(tmp), [], "no entry in the temp directory");
  } finally {
    net.Server.prototype.listen = realListen;
    console.log = realLog;
    console.error = realError;
    process.env.TMPDIR = savedTmp;
  }
  var asked = starts[before];
  assert.equal(listens, 0, "the daemon listens on no socket");
  assert.deepEqual(asked.args, [WORKER], "the script is the only argument");
  Object.keys(asked.options.env).forEach(function (key) {
    assert.equal(String(asked.options.env[key]).indexOf(tmp), -1, key + " carries no channel path");
  });
  logged.forEach(function (line) { assert.doesNotMatch(line, /\.sock\b|socket=|Connecting to socket/); });
  await end(worker);
});

test("warmup, first query, resumed query and a second query on one worker all work, large messages included", { timeout: 60000 }, async function () {
  var warm = await adapter.init({ cwd: SANDBOX, linuxUser: ACCOUNT });
  assert.ok(Array.isArray(warm.slashCommands), "the warmup answered");

  var big = "x".repeat(2 * 1024 * 1024);
  var first = await query();
  first.handle.pushMessage(big);
  assert.equal(textOf(await first.next(probe("message"), "the large message")), big);
  first.handle.pushMessage("done");
  await first.next(function (m) { return m.type === "query_done"; }, "the first query's end");

  var second = await query({}, { _workerState: { worker: first.worker } });
  assert.equal(second.worker, first.worker, "the worker was reused");
  second.handle.pushMessage(big);
  assert.equal(textOf(await second.next(probe("message"), "the second query's message")), big);
  await end(second.worker);

  var resumed = await query({ resumeSessionId: "earlier-session" });
  var env = await resumed.next(probe("env"), "the resumed query's start");
  assert.ok(env.event.optionKeys.indexOf("resume") !== -1, "the resume reached the SDK");
  await end(resumed.worker);
});

test("a process the worker starts does not hold the channel, and the daemon sees the worker's end at once", { timeout: 30000, skip: HAVE_PROC ? false : "needs /proc" }, async function () {
  var q = await query();
  q.handle.pushMessage("child");
  var childPid = (await q.next(probe("child"), "the child")).event.pid;
  var channel = fs.readlinkSync("/proc/" + q.worker.process.pid + "/fd/3");
  assert.match(channel, /^socket:/);
  var held = fs.readdirSync("/proc/" + childPid + "/fd").map(function (fd) {
    try { return fs.readlinkSync("/proc/" + childPid + "/fd/" + fd); } catch (e) {
      // A descriptor closed between the listing and the read.
      if (e.code !== "ENOENT") throw e;
      return null;
    }
  });
  assert.equal(held.indexOf(channel), -1, "the child did not inherit the channel");

  var closed = new Promise(function (resolve) { q.worker.connection.once("close", resolve); });
  process.kill(q.worker.process.pid, "SIGKILL");
  await within(closed, 3000, "the channel's end");
  process.kill(childPid, 0); // throws unless the child is still running
  process.kill(childPid, "SIGKILL");
});

// One row per way the other side of the channel can go away.
var ENDINGS = [
  { name: "the daemon closes the channel: the worker leaves cleanly", end: function (w) { w.connection.end(); }, code: 0, error: /exited before query completed/ },
  { name: "the daemon stops the worker: it leaves cleanly", end: function (w) { w.kill(); }, code: null, error: null },
  { name: "the worker is killed: the signal is reported", end: function (w) { process.kill(w.process.pid, "SIGKILL"); }, code: null, error: /Worker killed by SIGKILL/ },
];

ENDINGS.forEach(function (row) {
  test("when " + row.name, { timeout: 30000 }, async function () {
    var worker = claude._test_spawnWorker(ACCOUNT, WORKER, SANDBOX);
    var next = collect(worker);
    await within(worker.readyPromise, 20000, "ready");
    var exited = new Promise(function (resolve) { worker.process.once("exit", resolve); });
    row.end(worker);
    var code = await within(exited, 10000, "exit");
    if (row.code !== null) assert.equal(code, row.code);
    if (row.error) assert.match((await next(function (m) { return m.type === "query_error"; }, "the error")).error, row.error);
  });
});

// One row per way a start can fail. Each is asked for by a query and a warmup.
var FAILED_STARTS = [
  { name: "the spawn throws", alter: function () { throw new Error("spawn EPERM"); }, error: /Could not start the worker .*spawn EPERM/ },
  { name: "the spawn fails later", alter: function (run) { run.options.cwd = path.join(SANDBOX, "no-such-dir"); }, error: /Could not start the worker .*ENOENT/ },
  { name: "no channel is made", alter: function (run) { run.options.stdio = run.options.stdio.slice(0, 3); }, error: /Could not start the worker .*no channel/ },
  { name: "the worker exits before it is ready", alter: function (run) { run.args = ["-e", "process.exit(1)"]; }, error: /Worker exited before ready/ },
];

FAILED_STARTS.forEach(function (row) {
  test("a start where " + row.name + " is reported to the caller and leaves no process", { timeout: 30000 }, async function () {
    alter = row.alter;
    var before = starts.length;
    try {
      await assert.rejects(within(query(), 20000, "the query"), row.error);
      await assert.rejects(within(adapter.init({ cwd: SANDBOX, linuxUser: ACCOUNT }), 20000, "the warmup"), row.error);
    } finally {
      alter = null;
    }
    for (var s of starts.slice(before)) {
      if (s.child.pid && s.child.exitCode === null && s.child.signalCode === null) {
        await within(new Promise(function (resolve) { s.child.once("exit", resolve); }), 10000, "the failed worker's exit");
      }
    }
  });
});

test("a worker that never says ready is ended when the wait runs out", { timeout: 30000 }, async function (t) {
  alter = function (run) { run.args = ["-e", "setInterval(function () {}, 1000)"]; };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  var pending;
  try {
    pending = query();
    t.mock.timers.tick(30000);
    await assert.rejects(pending, /ready timeout/);
  } finally {
    t.mock.timers.reset();
    alter = null;
  }
  var child = starts[starts.length - 1].child;
  if (child.exitCode === null && child.signalCode === null) {
    await within(new Promise(function (resolve) { child.once("exit", resolve); }), 10000, "the stalled worker's exit");
  }
});

test("the worker script run without the channel says so and exits", { timeout: 30000 }, function () {
  var run = childProcess.spawnSync(process.execPath, ["--import", REGISTER, WORKER], {
    env: { PATH: process.env.PATH, HOME: SANDBOX }, cwd: SANDBOX, encoding: "utf8", timeout: 20000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Started without the daemon channel/);
});

function isType(type) {
  return function (m) { return m.type === type; };
}

// The content of every user message the query was handed, in order.
function received(next) {
  return next.all.filter(probe("message")).map(function (m) { return m.event.message.message.content; });
}

function textBlock(text) {
  return [{ type: "text", text: text }];
}

var IMAGE = { mediaType: "image/png", data: "aGVsbG8=" };
// Three-byte and four-byte characters behind one single byte, far longer than
// any one read, so reads end inside characters.
var LONG_TEXT = "a" + "\u20ac\ud83d\ude00".repeat(200000);

// One row per delivery, pushed the way the bridge does it: right behind
// createQuery, then the end of input. All run on one worker, the first on a
// fresh one and each later one as the next query on it.
var DELIVERIES = [
  {
    name: "several messages and one with an image reach a fresh worker",
    push: function (handle) {
      handle.pushMessage("one");
      handle.pushMessage("two");
      handle.pushMessage("look", [IMAGE]);
    },
    expect: [textBlock("one"), textBlock("two"), [{ type: "image", source: { type: "base64", media_type: IMAGE.mediaType, data: IMAGE.data } }].concat(textBlock("look"))],
  },
  { name: "one message reaches the next query on the worker", push: function (handle) { handle.pushMessage("again"); }, expect: [textBlock("again")] },
  { name: "a single-turn query answers its message and ends", claude: { singleTurn: true }, push: function (handle) { handle.pushMessage("only"); }, expect: [textBlock("only")] },
  // Waits for the query first, so this row is about the channel's decoding alone.
  { name: "a long text of multi-byte characters is unchanged both ways", waitForStart: true, push: function (handle) { handle.pushMessage(LONG_TEXT); }, expect: [textBlock(LONG_TEXT)] },
];

var deliveryWorker = null;

DELIVERIES.forEach(function (row) {
  test(row.name, { timeout: 30000 }, async function () {
    var claudeExtra = Object.assign({}, row.claude, deliveryWorker ? { _workerState: { worker: deliveryWorker } } : {});
    var q = await query({}, claudeExtra);
    deliveryWorker = q.worker;
    if (row.waitForStart) await q.next(probe("env"), "the query's start");
    row.push(q.handle);
    q.handle.endInput();
    await q.next(isType("query_done"), "the query's end");
    var got = received(q.next);
    assert.equal(got.length, row.expect.length, "each message arrived once");
    // Not deepEqual on the long text: its failure diff is unreadable.
    assert.ok(JSON.stringify(got) === JSON.stringify(row.expect), "the messages arrived unchanged and in order");
  });
});

test("a second query started while the first is ending gets its own message and end", { timeout: 30000 }, async function () {
  var first = await query();
  first.handle.pushMessage("first");
  first.handle.endInput();
  var second = await query({}, { _workerState: { worker: first.worker } });
  second.handle.pushMessage("second");
  await second.next(probe("message"), "the second query's message");
  // Time for anything left of the first query to show up.
  await new Promise(function (resolve) { setTimeout(resolve, 500); });
  assert.equal(second.next.all.filter(isType("query_done")).length, 0, "the first query's end is not the second's");
  second.handle.endInput();
  await second.next(isType("query_done"), "the second query's end");
  assert.deepEqual(received(second.next), [textBlock("second")]);
  await end(second.worker);
});

// Starts a worker whose SDK takes a while to load, so what a row sends right
// behind query_start is certain to arrive while there is no SDK query yet.
async function slowQuery(env) {
  alter = function (run) { Object.assign(run.options.env, { FAKE_AGENT_SDK_LOAD_MS: "500" }, env); };
  try {
    return await query();
  } finally {
    alter = null;
  }
}

test("a stop sent while the SDK loads runs no turn and is reported as an aborted query", { timeout: 30000 }, async function () {
  var q = await slowQuery();
  q.handle.pushMessage("never run");
  q.handle.abort();
  var error = await q.next(isType("query_error"), "the abort");
  assert.match(error.error, /aborted/);
  assert.deepEqual(q.next.all.filter(isType("sdk_event")), [], "no query was run");
  await end(q.worker);
});

// One row per control request that can arrive before the SDK query exists.
var EARLY_CONTROLS = [
  { send: { type: "set_model", requestId: "m", model: "other" }, reply: "worker_error" },
  { send: { type: "set_effort", requestId: "e", effort: "high" }, reply: "worker_error" },
  { send: { type: "set_permission_mode", requestId: "p", mode: "plan" }, reply: "worker_error" },
  { send: { type: "stop_task", taskId: "t" }, reply: "worker_error" },
  { send: { type: "cancel_message", requestId: "c", messageId: "x" }, reply: "cancel_message_response" },
  { send: { type: "interrupt_query", requestId: "i" }, reply: "interrupt_response" },
  { send: { type: "rewind_files", requestId: "r", uuid: "u" }, reply: "rewind_files_response" },
  { send: { type: "runtime_control", requestId: "n", method: "mcpServerStatus", args: {} }, reply: "runtime_control_response" },
];

test("every control request sent before the query exists is answered", { timeout: 30000 }, async function () {
  var q = await slowQuery();
  for (var row of EARLY_CONTROLS) {
    var seen = q.next.all.length;
    q.worker.send(row.send);
    var answer = await q.next(function (m) { return q.next.all.indexOf(m) >= seen && m.type === row.reply; }, row.send.type);
    assert.ok(answer.error, row.send.type + " says why");
    assert.equal(answer.requestId, row.send.requestId, row.send.type);
  }
  await end(q.worker);
});

// One row per way a message can be left without a query to take it.
var UNDELIVERABLE = [
  {
    name: "the SDK fails to load",
    start: function () {
      var flag = path.join(SANDBOX, "fail-one-load");
      fs.writeFileSync(flag, "");
      return slowQuery({ FAKE_AGENT_SDK_FAIL_ONCE: flag });
    },
    send: function (q) { q.handle.pushMessage("lost"); },
    reply: "query_error",
    error: /Failed to load SDK/,
  },
  {
    name: "it follows the end of input",
    start: function () { return query(); },
    send: function (q) { q.handle.endInput(); q.handle.pushMessage("late"); },
    reply: "worker_error",
    error: /not delivered/,
    stillEnding: true,
  },
  {
    name: "its query is over",
    start: async function () {
      var q = await query();
      q.handle.endInput();
      await q.next(isType("query_done"), "the query's end");
      return q;
    },
    send: function (q) { q.handle.pushMessage("late"); },
    reply: "worker_error",
    error: /not delivered/,
  },
];

UNDELIVERABLE.forEach(function (row) {
  test("a message is reported when " + row.name + ", and the next query works", { timeout: 30000 }, async function () {
    var q = await row.start();
    row.send(q);
    assert.match((await q.next(isType(row.reply), "the error")).error, row.error);
    if (row.stillEnding) await q.next(isType("query_done"), "the first query's end");
    var after = await query({}, { _workerState: { worker: q.worker } });
    after.handle.pushMessage("after");
    after.handle.endInput();
    await after.next(isType("query_done"), "the next query's end");
    assert.deepEqual(received(after.next), [textBlock("after")]);
    await end(after.worker);
  });
});
