"use strict";
// The two surfaces of scheduled input over the one service: the browser's
// messages (the clock button, the bubble and the panel) and the CLI's
// `schedule-input create | list | delete` through the daemon's IPC handler. A
// record made through either is in the other's list.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var cli = require("../lib/cli/schedule-input-subcommands");
var sessionCli = require("../lib/cli/session-subcommands");
var { handleScheduledInputCommand } = require("../lib/scheduled-input/ipc");
var { createScheduledInputService } = require("../lib/scheduled-input/service");
var { createWsHandlers } = require("../lib/scheduled-input/ws");
var records = require("../lib/scheduled-input/records");
var senderRef = require("../lib/sender-ref");
var fakes = require("./scheduled-input-fakes");

var MIN = 60000;

// --- the browser ---

var SLUG = "p";

function setup(extraSessions) {
  var dir = fakes.tmpDir();
  var clock = fakes.makeClock();
  var onScreen = fakes.makeSession(1, "vendor-1");
  var project = fakes.makeProject("/work/p", [onScreen].concat(extraSessions || []));
  var sessionInput = fakes.makeSessionInput(project);
  var service = createScheduledInputService({
    dir: dir, getProject: function (slug) { return slug === SLUG ? project : null; }, sessionInput: sessionInput, rights: require("./helpers/every-right"),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  service.attachProject(SLUG);
  var sentToWs = [];
  var ws = { _clagenticUser: { id: "u1", username: "andy" } };
  var handlers = createWsHandlers({
    slug: SLUG, service: service,
    getSessionForWs: function () { return onScreen; },
    sendTo: function (target, obj) { sentToWs.push(obj); },
  });
  return {
    dir: dir, clock: clock, session: onScreen, project: project, service: service, sessionInput: sessionInput,
    sent: sentToWs, ws: ws, handlers: handlers,
    handle: function (msg) { return handlers.handle(ws, msg); },
    armed: function () { return service.list(SLUG, {}).inputs; },
    cleanup: function () { service.stop(); fakes.removeDir(dir); },
  };
}

test("only the scheduled-input messages are taken; others fall through", function () {
  var t = setup();
  try {
    assert.equal(t.handle({ type: "message", text: "hi" }), false);
    assert.equal(t.handle({ type: "schedule_message", text: "hi", resetsAt: t.clock.now() + MIN }), true);
  } finally { t.cleanup(); }
});

test("a message type that is a property of Object.prototype is not ours and sends nothing early", async function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "hi", resetsAt: t.clock.now() + 60 * MIN });
    t.sent.length = 0;
    ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf"].forEach(function (type) {
      assert.equal(t.handle({ type: type }), false, type + " falls through");
      assert.equal(t.handle({ type: type, id: t.armed()[0].id }), false, type + " with an id falls through");
    });
    assert.equal(t.sessionInput.calls.length, 0, "the earliest armed input was not sent");
    assert.equal(t.armed().length, 1, "and was not cancelled");
    assert.deepEqual(t.sent, []);
  } finally { t.cleanup(); }
});

test("the CLI verb tables and the daemon's command switch do not take Object.prototype names", async function () {
  ["toString", "constructor", "__proto__", "hasOwnProperty"].forEach(function (name) {
    assert.match(cli.parseScheduleArgs(name, [], Date.now(), {}).error, /Unknown schedule-input command/);
    assert.match(cli.parseScheduleArgs("list", ["--" + name], Date.now(), {}).error, /Unknown option/);
    assert.equal(handleScheduledInputCommand({ service: null, getProject: function () { return null; } }, { cmd: name }), undefined);
  });
  assert.match(cli.parseScheduleArgs("list", ["__proto__", "x"], Date.now(), {}).error, /Unknown option/);
});

test("schedule_message in its original shape arms a once input that fires at exactly its time", async function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "in ten", resetsAt: t.clock.now() + 10 * MIN });
    var rec = t.armed()[0];
    assert.equal(rec.kind, "once");
    assert.equal(rec.nextAt, t.clock.now() + 10 * MIN, "no buffer is added to a person's time");
    assert.equal(rec.createdBy, "browser:andy");
    await t.clock.advance(10 * MIN);
    var call = t.sessionInput.calls[0];
    assert.equal(call.prompt, "in ten");
    assert.equal(call.note, "scheduled message");
    assert.equal(call.initiator, "scheduled");
    assert.equal(t.sent.length, 0, "no error was sent");
  } finally { t.cleanup(); }
});

test("schedule_message with kind recurring arms a repeat with its end, labelled as a repeat", async function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "wake", kind: "recurring", every: 10 * MIN, count: 2 });
    var rec = t.armed()[0];
    assert.equal(rec.kind, "recurring");
    assert.equal(rec.count, 2);
    await t.clock.advance(10 * MIN);
    assert.equal(t.sessionInput.calls[0].note, "scheduled repeat");
    t.handle({ type: "schedule_message", text: "until", kind: "recurring", every: 10 * MIN, until: t.clock.now() + 60 * MIN });
    assert.equal(t.armed().length, 2);
  } finally { t.cleanup(); }
});

test("a bad request is answered to that browser with a plain error and arms nothing", function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "x", kind: "recurring", every: 10 * MIN });
    t.handle({ type: "schedule_message", text: "x", kind: "recurring", every: 30 * 1000, count: 2 });
    t.handle({ type: "schedule_message", text: "x", kind: "weekly", resetsAt: t.clock.now() + MIN });
    t.handle({ type: "schedule_message", text: "", resetsAt: t.clock.now() + MIN });
    t.handle({ type: "schedule_message", text: "x", resetsAt: "tomorrow" });
    assert.equal(t.armed().length, 0);
    assert.equal(t.sent.length, 5);
    t.sent.forEach(function (m) {
      assert.equal(m.type, "error");
      assert.match(m.text, /^Clagentic: Console could not schedule that: /);
    });
  } finally { t.cleanup(); }
});

test("the sixth input on the session on screen is refused with the limit named", function () {
  var t = setup();
  try {
    for (var i = 0; i < 5; i++) t.handle({ type: "schedule_message", text: "m" + i, resetsAt: t.clock.now() + (i + 1) * MIN });
    assert.equal(t.sent.length, 0);
    t.handle({ type: "schedule_message", text: "m5", resetsAt: t.clock.now() + 9 * MIN });
    assert.equal(t.armed().length, 5);
    assert.match(t.sent[0].text, /limit/);
  } finally { t.cleanup(); }
});

test("cancel by id deletes that input only; without an id (an older browser) the one that fires first", function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "late", resetsAt: t.clock.now() + 30 * MIN });
    t.handle({ type: "schedule_message", text: "soon", resetsAt: t.clock.now() + 5 * MIN });
    t.handle({ type: "schedule_message", text: "mid", resetsAt: t.clock.now() + 15 * MIN });
    var mid = t.armed().filter(function (r) { return r.preview === "mid"; })[0];
    t.handle({ type: "cancel_scheduled_message", id: mid.id });
    assert.deepEqual(t.armed().map(function (r) { return r.preview; }).sort(), ["late", "soon"]);
    t.handle({ type: "cancel_scheduled_message" });
    assert.deepEqual(t.armed().map(function (r) { return r.preview; }), ["late"]);
  } finally { t.cleanup(); }
});

test("a cancel or a CLI delete of an input being sent is refused as busy, with the reason shown", async function () {
  var dir = fakes.tmpDir();
  var clock = fakes.makeClock();
  var session = fakes.makeSession(1, "vendor-1");
  var project = fakes.makeProject("/work/p", [session]);
  var release = null;
  var sessionInput = fakes.makeSessionInput(project, function () { return new Promise(function (resolve) { release = resolve; }); });
  var service = createScheduledInputService({
    dir: dir, getProject: function (slug) { return slug === SLUG ? project : null; }, sessionInput: sessionInput, rights: require("./helpers/every-right"),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  service.attachProject(SLUG);
  var sent = [];
  var handlers = createWsHandlers({
    slug: SLUG, service: service,
    getSessionForWs: function () { return session; },
    sendTo: function (target, obj) { sent.push(obj); },
  });
  try {
    var made = service.create(SLUG, { target: records.targetOf(session), session: session, kind: "once", text: "x", createdBy: "t", at: clock.now() + MIN });
    await clock.advance(MIN);
    assert.equal(sessionInput.calls.length, 1);
    handlers.handle({}, { type: "cancel_scheduled_message", id: made.record.id });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "error");
    assert.match(sent[0].text, /could not cancel that: that scheduled input is being sent; try again in a moment/);
    var out = handleScheduledInputCommand({ service: service, getProject: function () { return project; } }, { cmd: "schedule_input_delete", id: made.record.id });
    assert.equal(out.ok, false);
    assert.equal(out.result, "busy");
    release({ ok: true, result: "delivered" });
    await fakes.flush();
  } finally { service.stop(); fakes.removeDir(dir); }
});

test("send now by id, and without an id, delivers as scheduled-now even into a running turn", async function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "a", resetsAt: t.clock.now() + 60 * MIN });
    t.handle({ type: "schedule_message", text: "b", resetsAt: t.clock.now() + 90 * MIN });
    t.session.isProcessing = true;
    var b = t.armed().filter(function (r) { return r.preview === "b"; })[0];
    t.handle({ type: "send_scheduled_now", id: b.id });
    await fakes.flush();
    t.handle({ type: "send_scheduled_now" });
    await fakes.flush();
    assert.deepEqual(t.sessionInput.calls.map(function (c) { return c.prompt + ":" + c.initiator + ":" + c.force; }),
      ["b:scheduled-now:true", "a:scheduled-now:true"]);
    assert.equal(t.armed().length, 0);
  } finally { t.cleanup(); }
});

test("a requestId on send now and cancel is echoed on the result and on the error; without one nothing extra is sent", async function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "a", resetsAt: t.clock.now() + 60 * MIN });
    t.handle({ type: "schedule_message", text: "b", resetsAt: t.clock.now() + 90 * MIN });
    t.handle({ type: "schedule_message", text: "c", resetsAt: t.clock.now() + 95 * MIN });
    var byText = {};
    t.armed().forEach(function (r) { byText[r.preview] = r.id; });
    t.sent.length = 0;

    t.handle({ type: "send_scheduled_now", id: byText.a, requestId: "sr_1" });
    await fakes.flush();
    t.handle({ type: "cancel_scheduled_message", id: byText.b, requestId: "sr_2" });
    assert.deepEqual(t.sent.filter(function (m) { return m.type === "scheduled_request_result"; }), [
      { type: "scheduled_request_result", requestId: "sr_1", id: byText.a, ok: true },
      { type: "scheduled_request_result", requestId: "sr_2", id: byText.b, ok: true },
    ]);

    // A refusal names the request; the id is gone, so the cancel is refused.
    t.sent.length = 0;
    t.handle({ type: "cancel_scheduled_message", id: byText.b, requestId: "sr_3" });
    t.handle({ type: "send_scheduled_now", id: byText.a, requestId: "sr_4" });
    await fakes.flush();
    assert.deepEqual(t.sent.map(function (m) { return m.type + ":" + m.requestId; }), ["error:sr_3", "error:sr_4"]);

    // Without a requestId: the replies are what they were, and a success says nothing.
    t.sent.length = 0;
    t.handle({ type: "cancel_scheduled_message", id: byText.c });
    t.handle({ type: "cancel_scheduled_message", id: byText.c });
    await fakes.flush();
    assert.deepEqual(t.sent.filter(function (m) { return m.type === "scheduled_request_result" || m.type === "error"; }), []);
  } finally { t.cleanup(); }
});

test("a browser cannot cancel or send another session's input", async function () {
  var other = fakes.makeSession(2, "vendor-2");
  var t = setup([other]);
  try {
    var made = t.service.create(SLUG, { target: records.targetOf(other), session: other, kind: "once", text: "theirs", createdBy: "cli", at: t.clock.now() + 60 * MIN });
    t.handle({ type: "cancel_scheduled_message", id: made.record.id });
    t.handle({ type: "send_scheduled_now", id: made.record.id });
    await fakes.flush();
    assert.equal(t.service.list(SLUG, {}).count, 1);
    assert.equal(t.sessionInput.calls.length, 0);
  } finally { t.cleanup(); }
});

test("the list request answers the session on screen with its inputs and the limit; records made elsewhere show in it", function () {
  var t = setup();
  try {
    t.handle({ type: "schedule_message", text: "from the browser", resetsAt: t.clock.now() + 10 * MIN });
    // Made the way the CLI makes one: through the service, not the browser.
    t.service.create(SLUG, { target: records.targetOf(t.session), session: t.session, kind: "recurring", text: "from the cli", createdBy: "cli:agent", every: 10 * MIN, count: 3 });
    t.handle({ type: "scheduled_input_list_request" });
    var list = t.sent[0];
    assert.equal(list.type, "scheduled_input_list");
    assert.equal(list.localId, 1);
    assert.equal(list.limit, 5);
    assert.deepEqual(list.inputs.map(function (r) { return r.text; }).sort(), ["from the browser", "from the cli"]);
    assert.deepEqual(list.inputs.map(function (r) { return r.createdBy; }).sort(), ["browser:andy", "cli:agent"]);
  } finally { t.cleanup(); }
});

test("a context built without the service answers an error rather than throwing", function () {
  var sent = [];
  var handlers = createWsHandlers({ slug: SLUG, service: null, getSessionForWs: function () { return {}; }, sendTo: function (w, o) { sent.push(o); } });
  assert.equal(handlers.handle({}, { type: "schedule_message", text: "x", resetsAt: 1 }), true);
  assert.equal(sent[0].type, "error");
});

// Every cancel or send-now carrying a requestId ends in exactly one answer that carries it.
var ANSWERED = ["cancel_scheduled_message", "send_scheduled_now"];

function answerHarness(service, session) {
  var sent = [];
  var handlers = createWsHandlers({ slug: SLUG, service: service, getSessionForWs: function () { return session; }, sendTo: function (w, o) { sent.push(o); } });
  return { sent: sent, handlers: handlers };
}

var SEND_FAILS = [
  { name: "rejects", sendNow: function () { return Promise.reject(new Error("secret-detail")); }, detail: "secret-detail" },
  { name: "throws", sendNow: function () { throw new Error("secret-detail"); }, detail: "secret-detail" },
  { name: "resolves to undefined", sendNow: function () { return Promise.resolve(undefined); }, detail: "undefined" },
  { name: "resolves to null", sendNow: function () { return Promise.resolve(null); }, detail: "null" },
  { name: "resolves to a primitive", sendNow: function () { return Promise.resolve("secret-detail"); }, detail: "string" },
];

var ANSWER_ROWS = [
  { name: "no session: one error naming the requestId; without one, nothing", run: function () {
    ANSWERED.forEach(function (type) {
      var h = answerHarness(null, null);
      assert.equal(h.handlers.handle({}, { type: type, requestId: "sr_n" }), true);
      assert.equal(h.sent.length, 1, type);
      assert.equal(h.sent[0].type, "error");
      assert.equal(h.sent[0].requestId, "sr_n");
      assert.match(h.sent[0].text, /^Clagentic: Console /);
      h.sent.length = 0;
      h.handlers.handle({}, { type: type });
      assert.deepEqual(h.sent, [], type + " without a requestId stays silent");
    });
  } },
  { name: "no service: the refusal carries the requestId when the request had one, and only then", run: function () {
    ANSWERED.forEach(function (type) {
      var h = answerHarness(null, {});
      h.handlers.handle({}, { type: type, requestId: "sr_s" });
      assert.equal(h.sent.length, 1, type);
      assert.equal(h.sent[0].requestId, "sr_s");
      h.sent.length = 0;
      h.handlers.handle({}, { type: type });
      assert.equal(h.sent.length, 1, type);
      assert.equal("requestId" in h.sent[0], false);
    });
  } },
].concat(SEND_FAILS.map(function (row) {
  return { name: "sendNow " + row.name + ": one generic error naming the requestId, the detail only logged, no unhandled rejection", run: async function () {
    var logged = [];
    var unhandled = [];
    var onUnhandled = function (e) { unhandled.push(e); };
    var realError = console.error;
    console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    process.on("unhandledRejection", onUnhandled);
    try {
      var h = answerHarness({ sendNow: row.sendNow, armedForSession: function () { return []; } }, {});
      h.handlers.handle({}, { type: "send_scheduled_now", id: "si_1", requestId: "sr_f" });
      await fakes.flush();
      await new Promise(function (resolve) { setImmediate(resolve); });
      assert.equal(h.sent.length, 1);
      assert.equal(h.sent[0].type, "error");
      assert.equal(h.sent[0].requestId, "sr_f");
      assert.equal(h.sent[0].text, "Clagentic: Console could not send that now");
      assert.ok(logged.some(function (l) { return l.indexOf(row.detail) !== -1; }), "detail logged");
      assert.deepEqual(unhandled, []);
    } finally {
      console.error = realError;
      process.removeListener("unhandledRejection", onUnhandled);
    }
  } };
})).concat([
  { name: "the logged id is capped at 64 characters and stripped of control characters", run: async function () {
    var logged = [];
    var realError = console.error;
    console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    try {
      var h = answerHarness({ sendNow: function () { return Promise.reject(new Error("x")); }, armedForSession: function () { return []; } }, {});
      h.handlers.handle({}, { type: "send_scheduled_now", id: "a\nb\u001b[31m" + "z".repeat(200), requestId: "sr_l" });
      await fakes.flush();
      assert.equal(logged.length, 1);
      assert.equal(/[\u0000-\u001f\u007f]/.test(logged[0]), false);
      assert.equal(logged[0].indexOf("z".repeat(65)), -1);
    } finally { console.error = realError; }
  } },
]);

ANSWER_ROWS.forEach(function (row) { test(row.name, row.run); });

// --- the CLI: parsing ---

function local(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}
var NOW = local(2026, 3, 1, 19, 0);

function parse(sub, args, env) {
  return cli.parseScheduleArgs(sub, args, NOW, env || {});
}

test("create --in resolves to an absolute time and carries the session, project and prompt", function () {
  var out = parse("create", ["--session", "s1", "--project", "p", "--in", "10m", "--prompt", "hello"]);
  assert.deepEqual(out.request, { cmd: "schedule_input_create", projectSlug: "p", sessionId: "s1", prompt: "hello", at: NOW + 10 * MIN });
  assert.equal(out.resolved.atLocal, "2026-03-01 19:10");
  assert.equal(out.resolved.tomorrow, false);
});

test("create --at takes a local clock time; a past one means tomorrow and the result says so", function () {
  var today = parse("create", ["--session", "s1", "--project", "p", "--at", "20:01", "--prompt", "x"]);
  assert.equal(today.request.at, local(2026, 3, 1, 20, 1));
  assert.equal(today.resolved.tomorrow, false);
  var past = parse("create", ["--session", "s1", "--project", "p", "--at", "08:00", "--prompt", "x"]);
  assert.equal(past.request.at, local(2026, 3, 2, 8, 0));
  assert.equal(past.resolved.tomorrow, true);
  assert.equal(past.resolved.atLocal, "2026-03-02 08:00");
});

test("create --every needs exactly one end, --until or --count", function () {
  var base = ["--session", "s1", "--project", "p", "--every", "30m", "--prompt", "x"];
  var byCount = parse("create", base.concat(["--count", "4"]));
  assert.deepEqual(byCount.request.every, 30 * MIN);
  assert.equal(byCount.request.count, 4);
  assert.equal(byCount.request.until, undefined);
  var byUntil = parse("create", base.concat(["--until", "21:00"]));
  assert.equal(byUntil.request.until, local(2026, 3, 1, 21, 0));
  assert.equal(byUntil.resolved.untilLocal, "2026-03-01 21:00");
  assert.match(parse("create", base).error, /needs an end/);
  assert.match(parse("create", base.concat(["--count", "4", "--until", "21:00"])).error, /needs an end/);
  assert.match(parse("create", base.concat(["--count", "four"])).error, /whole number/);
});

test("--count is a whole number from 1 to the cap; 0, negatives, fractions, unsafe and above-cap are refused", function () {
  var base = ["--session", "s1", "--project", "p", "--every", "30m", "--prompt", "x"];
  ["0", "-1", "1.5", "9007199254740993", "1001", "99999999999999999999"].forEach(function (bad) {
    assert.match(parse("create", base.concat(["--count", bad])).error, /--count must be a whole number from 1 to 1000/, bad);
  });
  assert.equal(parse("create", base.concat(["--count", "1"])).request.count, 1);
  assert.equal(parse("create", base.concat(["--count", "1000"])).request.count, 1000);
});

test("the daemon side refuses a bad count and a fractional or non-positive time too", function () {
  var ipc = require("../lib/scheduled-input/ipc");
  var service = { resolveTarget: function () { throw new Error("must not be reached"); } };
  var send = function (extra) {
    return ipc.handleScheduledInputCommand({ service: service, getProject: function () { return null; } },
      Object.assign({ cmd: "schedule_input_create", projectSlug: "p", sessionId: "s", prompt: "x" }, extra));
  };
  return Promise.all([{ at: 1.5 }, { at: -5 }, { every: 60000.5 }, { every: 0 }].map(send)).then(function (outs) {
    outs.forEach(function (out) { assert.equal(out.ok, false); });
  });
});

test("a past --until means tomorrow", function () {
  var out = parse("create", ["--session", "s", "--project", "p", "--every", "1h", "--until", "07:00", "--prompt", "x"]);
  assert.equal(out.request.until, local(2026, 3, 2, 7, 0));
  assert.equal(out.resolved.tomorrow, true);
});

test("exactly one of --in, --at, --every; --until and --count belong to --every", function () {
  var base = ["--session", "s", "--project", "p", "--prompt", "x"];
  assert.match(parse("create", base).error, /exactly one of --in, --at or --every/);
  assert.match(parse("create", base.concat(["--in", "5m", "--at", "20:00"])).error, /exactly one/);
  assert.match(parse("create", base.concat(["--in", "5m", "--count", "2"])).error, /belong to --every/);
  assert.match(parse("create", base.concat(["--at", "20:00", "--until", "21:00"])).error, /belong to --every/);
});

test("a bad duration or time is refused with the accepted forms named", function () {
  var base = ["--session", "s", "--project", "p", "--prompt", "x"];
  assert.match(parse("create", base.concat(["--in", "soon"])).error, /--in: not a duration/);
  assert.match(parse("create", base.concat(["--at", "25:00"])).error, /--at: not a time of day/);
  assert.match(parse("create", base.concat(["--every", "x", "--count", "1"])).error, /--every: not a duration/);
});

test("the text is given one way: --prompt (or - for stdin) or --prompt-file", function () {
  var base = ["--session", "s", "--project", "p", "--in", "5m"];
  assert.match(parse("create", base).error, /one way only/);
  assert.match(parse("create", base.concat(["--prompt", "a", "--prompt-file", "f"])).error, /one way only/);
  assert.equal(parse("create", base.concat(["--prompt-file", "f.txt"])).request.promptFile, "f.txt");
  assert.equal(parse("create", base.concat(["--prompt", "-"])).request.prompt, "-");
});

test("the project defaults to the calling console session's own; outside one it is required", function () {
  var env = {};
  env[senderRef.PROJECT_ENV] = "mine";
  env[senderRef.SESSION_ENV] = "7";
  assert.equal(parse("create", ["--session", "s", "--in", "5m", "--prompt", "x"], env).request.projectSlug, "mine");
  assert.equal(parse("create", ["--session", "s", "--project", "other", "--in", "5m", "--prompt", "x"], env).request.projectSlug, "other");
  assert.match(parse("create", ["--session", "s", "--in", "5m", "--prompt", "x"]).error, /Missing required option --project/);
  assert.match(parse("create", ["--project", "p", "--in", "5m", "--prompt", "x"]).error, /Missing required option --session/);
});

test("unknown flags, missing values and repeated flags are refused; list and delete take their own flags", function () {
  assert.match(parse("create", ["--session", "s", "--bogus", "x"]).error, /Unknown option/);
  assert.match(parse("create", ["--session"]).error, /Missing value for --session/);
  assert.match(parse("create", ["--session", "a", "--session", "b"]).error, /given twice/);
  assert.match(parse("list", ["--prompt", "x"]).error, /Unknown option/);
  assert.match(parse("delete", ["--session", "s"]).error, /Unknown option/);
  assert.match(parse("delete", []).error, /Missing required option --id/);
  assert.deepEqual(parse("delete", ["--id", "si_1", "--project", "p"]).request, { cmd: "schedule_input_delete", projectSlug: "p", id: "si_1" });
  assert.deepEqual(parse("list", ["--session", "s", "--project", "p", "--state", "any"]).request,
    { cmd: "schedule_input_list", projectSlug: "p", sessionId: "s", state: "any" });
  assert.deepEqual(parse("list", []).request, { cmd: "schedule_input_list" });
  assert.match(parse("explode", []).error, /Unknown schedule-input command/);
});

test("a prompt is read from stdin for - and from a file for --prompt-file, without the final newline", function () {
  var fromStdin = { prompt: "-" };
  assert.equal(cli.loadPrompt(fromStdin, function () { return "from stdin\n"; }, null), null);
  assert.equal(fromStdin.prompt, "from stdin");
  var fromFile = { promptFile: "/some/file" };
  assert.equal(cli.loadPrompt(fromFile, null, function (p) { assert.equal(p, "/some/file"); return "from file\n"; }), null);
  assert.equal(fromFile.prompt, "from file");
  assert.equal("promptFile" in fromFile, false);
  var plain = { prompt: "kept\n" };
  cli.loadPrompt(plain, null, null);
  assert.equal(plain.prompt, "kept\n", "an argument is not trimmed");
  var missing = { promptFile: "/nope" };
  assert.match(cli.loadPrompt(missing, null, function () { throw new Error("ENOENT"); }), /Cannot read --prompt-file/);
});

test("the exit codes follow the session verbs: 0 done, 1 anything else", function () {
  assert.equal(cli.exitCodeFor({ ok: true }), sessionCli.EXIT.OK);
  assert.equal(cli.exitCodeFor({ ok: false, result: "refused" }), sessionCli.EXIT.FAILED);
  assert.equal(cli.exitCodeFor({ ok: false, result: "not-found" }), sessionCli.EXIT.FAILED);
  assert.equal(cli.exitCodeFor(undefined), sessionCli.EXIT.FAILED);
});

test("bin/cli.js dispatches schedule-input and lists the verbs in its help; the daemon routes all three commands", function () {
  var bin = fs.readFileSync(path.join(__dirname, "..", "bin", "cli.js"), "utf8");
  assert.match(bin, /args\[0\] === "schedule-input"/);
  // The help lines come from the shared usage source the verbs' own --help reads.
  assert.match(bin, /agent-usage"\)\.topLevelLines\(\)/);
  var usageSource = fs.readFileSync(path.join(__dirname, "..", "lib", "cli", "agent-usage.js"), "utf8");
  ["create", "list", "delete"].forEach(function (sub) {
    assert.match(usageSource, new RegExp("clagentic-console schedule-input " + sub + " "));
  });
  var daemon = fs.readFileSync(path.join(__dirname, "..", "lib", "daemon.js"), "utf8");
  ["schedule_input_create", "schedule_input_list", "schedule_input_delete"].forEach(function (cmd) {
    assert.match(daemon, new RegExp('case "' + cmd + '":'));
  });
});

// --- the CLI end to end: the verbs through the daemon's handler ---

function world() {
  var dir = fakes.tmpDir();
  var clock = fakes.makeClock(NOW);
  var caller = fakes.makeSession(3, "vendor-caller", { isProcessing: true, agentName: "planner", vendor: "claude" });
  var target = fakes.makeSession(1, "vendor-target");
  var other = fakes.makeSession(1, "vendor-other");
  var projects = {
    alpha: fakes.makeProject("/work/alpha", [target, caller]),
    beta: fakes.makeProject("/work/beta", [other]),
  };
  var sessionInputs = {};
  var service = createScheduledInputService({
    dir: dir,
    getProject: function (slug) { return projects[slug] || null; },
    rights: require("./helpers/every-right"),
    sessionInput: {
      fireScheduled: function (req) {
        sessionInputs[req.projectSlug] = (sessionInputs[req.projectSlug] || []).concat([req]);
        return { ok: true, result: "delivered" };
      },
    },
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  service.attachProject("alpha");
  service.attachProject("beta");
  var daemonDeps = { service: service, getProject: function (slug) { return projects[slug] || null; } };
  // Runs one CLI invocation the way runScheduleInput does, with the daemon's
  // handler on the far side of the IPC call.
  async function run(sub, args, env) {
    var parsed = cli.parseScheduleArgs(sub, args, clock.now(), env || {});
    if (parsed.error) return { error: parsed.error };
    var request = parsed.request;
    if (sub === "create") {
      cli.loadPrompt(request, function () { return "prompt from stdin\n"; }, function () { return "prompt from file\n"; });
      sessionCli.withSenderRef(request, env || {});
    }
    var res = await sessionCli.requestDaemon(request, {
      isDaemonAlive: function () { return true; },
      sendIPC: function (req) { return Promise.resolve(handleScheduledInputCommand(daemonDeps, JSON.parse(JSON.stringify(req)))); },
    });
    return { res: cli.withResolved(res, parsed.resolved), code: cli.exitCodeFor(res) };
  }
  return {
    dir: dir, clock: clock, service: service, projects: projects, sessionInputs: sessionInputs, run: run, caller: caller,
    cleanup: function () { service.stop(); fakes.removeDir(dir); },
  };
}

test("create, list and delete through the daemon; a once input then fires into the session", async function () {
  var w = world();
  try {
    var made = await w.run("create", ["--session", "vendor-target", "--project", "alpha", "--in", "10m", "--prompt", "ping"]);
    assert.equal(made.code, 0);
    assert.equal(made.res.result, "scheduled");
    assert.equal(made.res.project, "alpha");
    assert.equal(made.res.record.kind, "once");
    assert.equal(made.res.record.createdBy, "cli");
    assert.equal(made.res.resolved.atLocal, "2026-03-01 19:10");
    var id = made.res.record.id;

    var listed = await w.run("list", ["--session", "vendor-target", "--project", "alpha"]);
    assert.equal(listed.code, 0);
    assert.equal(listed.res.count, 1);
    assert.equal(listed.res.inputs[0].id, id);
    assert.equal(listed.res.inputs[0].project, "alpha");
    assert.equal(listed.res.inputs[0].nextAt, NOW + 10 * MIN);
    assert.equal(listed.res.inputs[0].firedCount, 0);
    assert.equal(listed.res.inputs[0].lastOutcome, null);

    await w.clock.advance(10 * MIN);
    assert.equal(w.sessionInputs.alpha.length, 1);
    assert.equal(w.sessionInputs.alpha[0].prompt, "ping");
    var after = await w.run("list", ["--project", "alpha", "--state", "any"]);
    assert.equal(after.res.inputs[0].state, "done");
    assert.equal(after.res.inputs[0].lastOutcome, "delivered");
    assert.equal(after.res.inputs[0].firedCount, 1);

    var again = await w.run("create", ["--session", "1", "--project", "alpha", "--every", "5m", "--count", "3", "--prompt-file", "/x"]);
    assert.equal(again.code, 0, "a console id works as well as the vendor id");
    assert.equal(again.res.record.sessionId, "vendor-target", "and is stored as the stable id");
    var gone = await w.run("delete", ["--id", again.res.record.id]);
    assert.equal(gone.code, 0);
    assert.equal(gone.res.result, "deleted");
    assert.equal(gone.res.project, "alpha", "found without naming the project");
    assert.equal((await w.run("delete", ["--id", again.res.record.id])).code, 1);
  } finally { w.cleanup(); }
});

test("the limits and the missing end are refused through the daemon with exit 1", async function () {
  var w = world();
  try {
    var args = function (extra) { return ["--session", "vendor-target", "--project", "alpha", "--prompt", "x"].concat(extra); };
    assert.match((await w.run("create", args(["--every", "30s", "--count", "2"]))).res.reason, /^every must be between 1 minute and 24 hours/);
    assert.equal((await w.run("create", args(["--every", "25h", "--count", "2"]))).code, 1);
    assert.equal((await w.run("create", args(["--every", "1m", "--count", "2"]))).code, 0);
    assert.equal((await w.run("create", args(["--every", "24h", "--count", "2"]))).code, 0);
    assert.ok((await w.run("create", args(["--every", "10m"]))).error, "no end is refused before it reaches the daemon");
    for (var i = 0; i < 3; i++) assert.equal((await w.run("create", args(["--in", (i + 1) + "h"]))).code, 0);
    var sixth = await w.run("create", args(["--in", "5h"]));
    assert.equal(sixth.code, 1);
    assert.match(sixth.res.reason, /limit/);
  } finally { w.cleanup(); }
});

test("an unknown session or project is refused, not created", async function () {
  var w = world();
  try {
    var noSession = await w.run("create", ["--session", "vendor-nobody", "--project", "alpha", "--in", "5m", "--prompt", "x"]);
    assert.equal(noSession.code, 1);
    assert.equal(noSession.res.result, "not-found");
    var noProject = await w.run("create", ["--session", "vendor-target", "--project", "gamma", "--in", "5m", "--prompt", "x"]);
    assert.equal(noProject.code, 1);
    assert.equal(w.service.list("alpha", { state: "any" }).count, 0);
  } finally { w.cleanup(); }
});

test("createdBy is the calling console session, as send-input records its sender", async function () {
  var w = world();
  try {
    var env = {};
    env[senderRef.PROJECT_ENV] = "alpha";
    env[senderRef.SESSION_ENV] = "3";
    var made = await w.run("create", ["--session", "vendor-target", "--in", "5m", "--prompt", "x"], env);
    assert.equal(made.res.record.createdBy, "planner@alpha");
    assert.equal(made.res.project, "alpha", "the project defaulted to the caller's");
  } finally { w.cleanup(); }
});

test("list spans projects and filters by session; records made in the browser appear, and the CLI can delete them", async function () {
  var w = world();
  try {
    var target = w.projects.alpha.sm.sessions.get(1);
    var wsSent = [];
    var handlers = createWsHandlers({
      slug: "alpha", service: w.service, getSessionForWs: function () { return target; }, sendTo: function (ws, o) { wsSent.push(o); },
    });
    handlers.handle({}, { type: "schedule_message", text: "from the browser", resetsAt: NOW + 20 * MIN });
    await w.run("create", ["--session", "vendor-other", "--project", "beta", "--in", "5m", "--prompt", "cli one"]);

    var all = await w.run("list", []);
    assert.deepEqual(all.res.inputs.map(function (r) { return r.project + ":" + r.preview; }), ["beta:cli one", "alpha:from the browser"], "sorted by next time");
    var onlyAlpha = await w.run("list", ["--project", "alpha"]);
    assert.equal(onlyAlpha.res.count, 1);
    assert.equal(onlyAlpha.res.inputs[0].createdBy, "browser");
    assert.equal((await w.run("list", ["--session", "vendor-other"])).res.count, 1);

    // The other way: a record the CLI makes is in the browser's list.
    var made = await w.run("create", ["--session", "vendor-target", "--project", "alpha", "--every", "10m", "--count", "2", "--prompt", "from the cli"]);
    handlers.handle({}, { type: "scheduled_input_list_request" });
    var shown = wsSent[wsSent.length - 1].inputs.map(function (r) { return r.text; }).sort();
    assert.deepEqual(shown, ["from the browser", "from the cli"]);

    // And the CLI deletes what the browser made.
    var browserId = onlyAlpha.res.inputs[0].id;
    assert.equal((await w.run("delete", ["--id", browserId])).code, 0);
    handlers.handle({}, { type: "scheduled_input_list_request" });
    assert.deepEqual(wsSent[wsSent.length - 1].inputs.map(function (r) { return r.id; }), [made.res.record.id]);
  } finally { w.cleanup(); }
});

test("a once input made for a session no longer in memory is stored under its vendor id and listed", async function () {
  var w = world();
  try {
    fs.mkdirSync(path.join(w.dir, "store-of-alpha"), { recursive: true });
    w.projects.alpha.sm.sessionsDir = path.join(w.dir, "store-of-alpha");
    fs.writeFileSync(path.join(w.dir, "store-of-alpha", "vendor-reaped.jsonl"), JSON.stringify({ type: "meta", cliSessionId: "vendor-reaped" }) + "\n");
    var made = await w.run("create", ["--session", "vendor-reaped", "--project", "alpha", "--in", "5m", "--prompt", "wake"]);
    assert.equal(made.code, 0);
    assert.equal(made.res.record.sessionId, "vendor-reaped");
    await w.clock.advance(5 * MIN);
    assert.equal(w.sessionInputs.alpha[0].sessionId, "vendor-reaped", "the firing resumes it by id");
  } finally { w.cleanup(); }
});
