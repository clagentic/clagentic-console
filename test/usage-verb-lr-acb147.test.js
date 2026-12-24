// Account usage store, the --usage verb wiring, and the codex missing-usedPercent fix.
// First: a home of its own, also when this file is started by hand.
require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { execFileSync } = require("child_process");
var { createUsageStore } = require("../lib/usage-store");

var NOW = Date.parse("2026-11-02T12:00:00Z");
var FUTURE = NOW / 1000 + 3600;
var PAST = NOW / 1000 - 3600;

function snap(store, extra) {
  return store.snapshot(Object.assign({ now: NOW, staleSeconds: 1800, vendorIds: ["claude", "codex"] }, extra));
}

test("event with utilization yields a fresh record", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "five_hour", utilization: 0.42, resetsAt: FUTURE, status: "allowed" }, { now: NOW - 60000, source: "claude-cli:rate_limit_event" });
  var b = snap(s).vendors.claude.buckets.five_hour;
  assert.equal(b.utilization, 0.42);
  assert.equal(b.state, "fresh");
  assert.equal(b.ageSeconds, 60);
  assert.equal(b.source, "claude-cli:rate_limit_event");
});

test("event without utilization is null, not 0", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "seven_day", resetsAt: FUTURE, status: "allowed" }, { now: NOW });
  assert.equal(snap(s).vendors.claude.buckets.seven_day.utilization, null);
});

test("null after known in the same window keeps the known value", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "five_hour", utilization: 0.5, resetsAt: FUTURE, status: "allowed" }, { now: NOW - 120000 });
  s.record("claude", { rateLimitType: "five_hour", resetsAt: FUTURE, status: "allowed_warning" }, { now: NOW - 10000 });
  var b = snap(s).vendors.claude.buckets.five_hour;
  assert.equal(b.utilization, 0.5);
  assert.equal(b.status, "allowed_warning");
  assert.equal(b.ageSeconds, 10);
  assert.equal(b.utilizationObservedAt, new Date(NOW - 120000).toISOString());
});

test("null in a new window does not keep the old value", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "five_hour", utilization: 0.5, resetsAt: FUTURE }, { now: NOW - 5000 });
  s.record("claude", { rateLimitType: "five_hour", resetsAt: FUTURE + 18000 }, { now: NOW });
  assert.equal(snap(s).vendors.claude.buckets.five_hour.utilization, null);
});

// Reset signals: each row records `first` then `second` on seven_day and checks
// the current and pre-reset fields of the second reading.
var T0 = new Date(NOW - 120000).toISOString();
[
  { name: "status drop to allowed, same resetsAt, no utilization: null plus labelled pre-reset value",
    first: { utilization: 0.99, resetsAt: FUTURE, status: "allowed_warning" },
    second: { resetsAt: FUTURE, status: "allowed" },
    want: { utilization: null, lastKnownUtilization: 0.99, lastKnownObservedAt: T0, lastKnownPreReset: true } },
  { name: "rejected to allowed_warning is a drop too",
    first: { utilization: 1, resetsAt: FUTURE, status: "rejected" },
    second: { resetsAt: FUTURE, status: "allowed_warning" },
    want: { utilization: null, lastKnownUtilization: 1, lastKnownObservedAt: T0, lastKnownPreReset: true } },
  { name: "changed resetsAt, no utilization: null plus labelled pre-reset value",
    first: { utilization: 0.7, resetsAt: FUTURE, status: "allowed" },
    second: { resetsAt: FUTURE + 604800, status: "allowed" },
    want: { utilization: null, lastKnownUtilization: 0.7, lastKnownObservedAt: T0, lastKnownPreReset: true } },
  { name: "same status and resetsAt carries the value over with its own time",
    first: { utilization: 0.7, resetsAt: FUTURE, status: "allowed_warning" },
    second: { resetsAt: FUTURE, status: "allowed_warning" },
    want: { utilization: 0.7, utilizationObservedAt: T0, lastKnownUtilization: null, lastKnownObservedAt: null, lastKnownPreReset: false } },
  { name: "status rising carries the value over",
    first: { utilization: 0.7, resetsAt: FUTURE, status: "allowed" },
    second: { resetsAt: FUTURE, status: "allowed_warning" },
    want: { utilization: 0.7, lastKnownPreReset: false } },
  { name: "an unknown status is never a reset signal",
    first: { utilization: 0.7, resetsAt: FUTURE, status: "allowed_warning" },
    second: { resetsAt: FUTURE, status: "mystery" },
    want: { utilization: 0.7, lastKnownPreReset: false } },
  { name: "an event carrying a utilization after a drop reports it as current",
    first: { utilization: 0.99, resetsAt: FUTURE, status: "allowed_warning" },
    second: { utilization: 0.05, resetsAt: FUTURE, status: "allowed" },
    want: { utilization: 0.05, lastKnownUtilization: null, lastKnownObservedAt: null, lastKnownPreReset: false } },
  { name: "an event reporting 0 after a reset is 0, not null",
    first: { utilization: 0.99, resetsAt: FUTURE, status: "allowed_warning" },
    second: { utilization: 0, resetsAt: FUTURE, status: "allowed" },
    want: { utilization: 0, lastKnownPreReset: false } },
].forEach(function (row) {
  test("reset signal: " + row.name, function () {
    var s = createUsageStore();
    s.record("claude", Object.assign({ rateLimitType: "seven_day" }, row.first), { now: NOW - 120000 });
    s.record("claude", Object.assign({ rateLimitType: "seven_day" }, row.second), { now: NOW });
    var b = snap(s).vendors.claude.buckets.seven_day;
    Object.keys(row.want).forEach(function (k) { assert.equal(b[k], row.want[k], k); });
  });
});

test("a further event without utilization keeps the pre-reset value until one arrives", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "seven_day", utilization: 0.99, resetsAt: FUTURE, status: "allowed_warning" }, { now: NOW - 120000 });
  s.record("claude", { rateLimitType: "seven_day", resetsAt: FUTURE, status: "allowed" }, { now: NOW - 60000 });
  s.record("claude", { rateLimitType: "seven_day", resetsAt: FUTURE, status: "allowed" }, { now: NOW });
  var b = snap(s).vendors.claude.buckets.seven_day;
  assert.equal(b.utilization, null);
  assert.equal(b.lastKnownUtilization, 0.99);
  assert.equal(b.lastKnownObservedAt, T0);
  assert.equal(b.lastKnownPreReset, true);
});

// Stale-utilization rows: record `first` at NOW - firstAgo, then optionally
// `second` at NOW - secondAgo, then read at NOW with the given horizon.
var U0 = function (ago) { return new Date(NOW - ago * 1000).toISOString(); };
[
  { name: "carried value older than the horizon and unconfirmed is last known, not current",
    first: { utilization: 0.99, resetsAt: FUTURE, status: "allowed_warning" }, firstAgo: 7200,
    second: { resetsAt: FUTURE, status: "allowed_warning" }, secondAgo: 10,
    want: { utilization: null, lastKnownUtilization: 0.99, lastKnownObservedAt: U0(7200), lastKnownStale: true, lastKnownAgeSeconds: 7200, lastKnownPreReset: false, state: "fresh" } },
  { name: "carried value within the horizon stays current",
    first: { utilization: 0.5, resetsAt: FUTURE, status: "allowed" }, firstAgo: 600,
    second: { resetsAt: FUTURE, status: "allowed" }, secondAgo: 10,
    want: { utilization: 0.5, lastKnownUtilization: null, lastKnownStale: false, lastKnownAgeSeconds: null } },
  { name: "old value with a confirmation on its own event stays current",
    first: { utilization: 0.5, resetsAt: FUTURE, status: "allowed" }, firstAgo: 7200, confirm: true,
    want: { utilization: 0.5, utilizationConfirmed: true, lastKnownStale: false } },
  { name: "a new utilization clears the stale view",
    first: { utilization: 0.99, resetsAt: FUTURE, status: "allowed" }, firstAgo: 7200,
    second: { utilization: 0.2, resetsAt: FUTURE, status: "allowed" }, secondAgo: 5,
    want: { utilization: 0.2, lastKnownUtilization: null, lastKnownObservedAt: null, lastKnownStale: false, lastKnownAgeSeconds: null } },
  { name: "a pre-reset last known is unchanged and not flagged stale",
    first: { utilization: 0.99, resetsAt: FUTURE, status: "allowed_warning" }, firstAgo: 7200,
    second: { resetsAt: FUTURE, status: "allowed" }, secondAgo: 10,
    want: { utilization: null, lastKnownUtilization: 0.99, lastKnownPreReset: true, lastKnownStale: false, lastKnownAgeSeconds: null } },
  { name: "the horizon setting moves the cutoff",
    first: { utilization: 0.4, resetsAt: FUTURE, status: "allowed" }, firstAgo: 600, staleSeconds: 300,
    want: { utilization: null, lastKnownUtilization: 0.4, lastKnownStale: true, lastKnownAgeSeconds: 600 } },
  { name: "confirmed value past resetsAt is a closed window's last known, state expired",
    first: { utilization: 0.98, resetsAt: PAST, status: "allowed" }, firstAgo: 600, confirm: true,
    want: { utilization: null, lastKnownUtilization: 0.98, lastKnownObservedAt: U0(600), lastKnownPreReset: true, lastKnownStale: false, lastKnownAgeSeconds: null, state: "expired" } },
  { name: "unconfirmed value past resetsAt and past the horizon: expired rule wins over stale",
    first: { utilization: 0.98, resetsAt: PAST, status: "allowed" }, firstAgo: 7200,
    want: { utilization: null, lastKnownUtilization: 0.98, lastKnownObservedAt: U0(7200), lastKnownPreReset: true, lastKnownStale: false, lastKnownAgeSeconds: null, state: "expired" } },
  { name: "value with resetsAt in the future is unchanged",
    first: { utilization: 0.98, resetsAt: FUTURE, status: "allowed" }, firstAgo: 600, confirm: true,
    want: { utilization: 0.98, lastKnownUtilization: null, lastKnownPreReset: false, lastKnownStale: false, state: "fresh" } },
  { name: "stored pre-reset pair is shown unchanged after resetsAt passes",
    first: { utilization: 0.9, resetsAt: PAST - 100, status: "allowed_warning" }, firstAgo: 7200,
    second: { resetsAt: PAST, status: "allowed" }, secondAgo: 600,
    want: { utilization: null, lastKnownUtilization: 0.9, lastKnownObservedAt: U0(7200), lastKnownPreReset: true, lastKnownStale: false } },
  { name: "no resetsAt is no evidence of a closed window",
    first: { utilization: 0.6, status: "allowed" }, firstAgo: 600, confirm: true,
    want: { utilization: 0.6, lastKnownUtilization: null, lastKnownPreReset: false, state: "fresh" } },
].forEach(function (row) {
  test("stale utilization: " + row.name, function () {
    var s = createUsageStore();
    var rec = Object.assign({ rateLimitType: "seven_day" }, row.first);
    s.record("claude", rec, { now: NOW - row.firstAgo * 1000, processKey: "p", sessionLocalId: "1" });
    if (row.confirm) s.confirm("claude", { sessionLocalId: "1", processKey: "p" }, { now: NOW - 5000 });
    if (row.second) s.record("claude", Object.assign({ rateLimitType: "seven_day" }, row.second), { now: NOW - row.secondAgo * 1000 });
    var b = snap(s, { staleSeconds: row.staleSeconds || 1800 }).vendors.claude.buckets.seven_day;
    Object.keys(row.want).forEach(function (k) { assert.equal(b[k], row.want[k], k); });
  });
});

test("the horizon is the one the bucket state uses, from the environment", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "seven_day", utilization: 0.4, resetsAt: FUTURE, status: "allowed" }, { now: NOW - 600000 });
  var out = s.snapshot({ now: NOW, env: { CLAGENTIC_CONSOLE_USAGE_STALE_SECONDS: "300" } });
  var b = out.vendors.claude.buckets.seven_day;
  assert.equal(out.staleAfterSeconds, 300);
  assert.equal(b.state, "stale");
  assert.equal(b.utilization, null);
  assert.equal(b.lastKnownStale, true);
});

test("never-seen bucket carries the pre-reset fields as null", function () {
  var b = snap(createUsageStore()).vendors.claude.buckets.seven_day;
  assert.equal(b.lastKnownUtilization, null);
  assert.equal(b.lastKnownPreReset, false);
});

test("resetsAt in the past is expired and not zeroed", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "five_hour", utilization: 0.9, resetsAt: PAST }, { now: NOW - 5000 });
  var b = snap(s).vendors.claude.buckets.five_hour;
  assert.equal(b.state, "expired");
  assert.equal(b.utilization, null);
  assert.equal(b.lastKnownUtilization, 0.9);
  assert.equal(b.lastKnownPreReset, true);
});

test("observedAt older than the threshold is stale", function () {
  var s = createUsageStore();
  s.record("claude", { rateLimitType: "five_hour", utilization: 0.1, resetsAt: FUTURE }, { now: NOW - 3600 * 1000 / 2 - 1000 });
  assert.equal(snap(s).vendors.claude.buckets.five_hour.state, "stale");
});

test("never-seen five_hour and seven_day are unknown for every registered vendor", function () {
  var v = snap(createUsageStore()).vendors;
  ["claude", "codex"].forEach(function (id) {
    ["five_hour", "seven_day"].forEach(function (b) {
      var r = v[id].buckets[b];
      assert.equal(r.state, "unknown");
      assert.equal(r.utilization, null);
      assert.equal(r.observedAt, null);
    });
  });
});

test("per-model bucket key passes through verbatim and appears only once seen", function () {
  var s = createUsageStore();
  assert.equal(snap(s).vendors.claude.buckets.seven_day_opus, undefined);
  s.record("claude", { rateLimitType: "seven_day_opus", utilization: 0.3, resetsAt: FUTURE }, { now: NOW });
  assert.equal(snap(s).vendors.claude.buckets.seven_day_opus.utilization, 0.3);
});

test("stale threshold is overridable by CLAGENTIC_CONSOLE_USAGE_STALE_SECONDS", function () {
  var out = createUsageStore().snapshot({ now: NOW, env: { CLAGENTIC_CONSOLE_USAGE_STALE_SECONDS: "60" } });
  assert.equal(out.staleAfterSeconds, 60);
});

// Pace rows: record `ev` on `bucket` one second before NOW, read through
// snapshot (the get_usage reply). `pace` is the expected object or null.
var HALF_WEEK = 3.5 * 86400;
var EPS = 1e-9;
[
  { name: "seven_day at 0.40 halfway through the window is under pace",
    bucket: "seven_day", ev: { utilization: 0.4, resetsAt: NOW / 1000 + HALF_WEEK },
    pace: { windowSeconds: 604800, elapsedFraction: 0.5, expectedUtilization: 0.5, paceDelta: -0.1, projectedAtReset: 0.8, onPace: true } },
  { name: "seven_day at 0.90 halfway through is over pace",
    bucket: "seven_day", ev: { utilization: 0.9, resetsAt: NOW / 1000 + HALF_WEEK },
    pace: { windowSeconds: 604800, elapsedFraction: 0.5, expectedUtilization: 0.5, paceDelta: 0.4, projectedAtReset: 1.8, onPace: false } },
  { name: "five_hour uses an 18000 second window",
    bucket: "five_hour", ev: { utilization: 0.25, resetsAt: NOW / 1000 + 2.5 * 3600 },
    pace: { windowSeconds: 18000, elapsedFraction: 0.5, expectedUtilization: 0.5, paceDelta: -0.25, projectedAtReset: 0.5, onPace: true } },
  { name: "a window that just reset has no projection but keeps the other fields",
    bucket: "seven_day", ev: { utilization: 0.01, resetsAt: NOW / 1000 + 604800 - 60 },
    pace: { windowSeconds: 604800, elapsedFraction: 60 / 604800, expectedUtilization: 60 / 604800, paceDelta: 0.01 - 60 / 604800, projectedAtReset: null, onPace: false } },
  { name: "null utilization before the reset is no_utilization, last known never feeds pace",
    bucket: "seven_day", ev: { resetsAt: NOW / 1000 + HALF_WEEK }, prior: { utilization: 0.9, resetsAt: NOW / 1000 + 100, status: "allowed_warning" },
    pace: null, paceReason: "no_utilization" },
  { name: "a bucket not in the window table is window_unknown",
    bucket: "seven_day_opus", ev: { utilization: 0.3, resetsAt: NOW / 1000 + HALF_WEEK },
    pace: null, paceReason: "window_unknown" },
  { name: "a resetsAt in the past is expired",
    bucket: "seven_day", ev: { utilization: 0.9, resetsAt: PAST },
    pace: null, paceReason: "expired" },
  { name: "no resetsAt is no_reset",
    bucket: "seven_day", ev: { utilization: 0.4 },
    pace: null, paceReason: "no_reset" },
  { name: "a never-seen window bucket has no utilization",
    bucket: "seven_day", ev: null,
    pace: null, paceReason: "no_utilization" },
].forEach(function (row) {
  test("pace: " + row.name, function () {
    var s = createUsageStore();
    if (row.prior) s.record("claude", Object.assign({ rateLimitType: row.bucket }, row.prior), { now: NOW - 120000 });
    if (row.ev) s.record("claude", Object.assign({ rateLimitType: row.bucket, status: "allowed" }, row.ev), { now: NOW - 1000 });
    var b = snap(s).vendors.claude.buckets[row.bucket];
    if (row.pace === null) {
      assert.equal(b.pace, null);
    } else {
      Object.keys(row.pace).forEach(function (k) {
        if (row.pace[k] === null || typeof row.pace[k] === "boolean") assert.equal(b.pace[k], row.pace[k], k);
        else assert.ok(Math.abs(b.pace[k] - row.pace[k]) < EPS, k + " " + b.pace[k]);
      });
    }
    assert.equal(b.paceReason, row.paceReason);
  });
});

test("codex adapter: missing usedPercent gives null utilization, present gives a fraction", async function () {
  var codexAdapter = require("../lib/yoke/adapters/codex");
  var handlers = [];
  var appServer = {
    started: true,
    addEventHandler: function (fn, t) { var e = { fn: fn, threadId: t || null }; handlers.push(e); return e; },
    removeEventHandler: function () {},
    updateHandlerThreadId: function (e, t) { e.threadId = t || null; },
    respond: function () {},
    send: function (method) { return Promise.resolve(method === "thread/start" ? { thread: { id: "t1" } } : {}); },
  };
  var handle = codexAdapter._test_createCodexQueryHandle(appServer, { model: "gpt-5.5" });
  var events = [];
  var done = (async function () {
    for await (var evt of handle) {
      if (evt.yokeType === "rate_limit") events.push(evt);
      if (evt.yokeType === "result") break;
    }
  })();
  handle.pushMessage("hello");
  await new Promise(function (r) { setImmediate(r); });
  var dispatch = function (m) { handlers.forEach(function (h) { h.fn(m); }); };
  dispatch({ method: "account/rateLimits/updated", params: { rateLimits: {
    primary: { resetsAt: 1234567890 },
    secondary: { usedPercent: 0, resetsAt: 1234567890 },
  } } });
  dispatch({ method: "turn/completed", params: { threadId: "t1", turn: { id: "turn-1", status: "completed" } } });
  await Promise.race([done, new Promise(function (r) { setTimeout(r, 200); })]);
  assert.equal(events.length, 2);
  assert.equal(events[0].rateLimitInfo.utilization, null);
  assert.equal(events[0].rateLimitSource, "codex:rateLimits");
  assert.equal(events[1].rateLimitInfo.utilization, 0, "a real 0% stays 0");
  handle.close();
});

test("daemon get_usage case and --usage help are wired", function () {
  var daemon = fs.readFileSync(path.join(__dirname, "..", "lib/daemon.js"), "utf8");
  assert.ok(/case "get_usage":[\s\S]{0,200}usage-store/.test(daemon));
  var help = execFileSync(process.execPath, [path.join(__dirname, "..", "bin/cli.js"), "--help"], { encoding: "utf8" });
  assert.ok(/--usage\s+Print account usage per vendor and rate-limit bucket as JSON/.test(help));
  assert.ok(/--usage[^\n]*pace\.paceDelta/.test(help));
});

test("the unknown-argument guard accepts --usage", function () {
  var { findUnrecognisedArg } = require("../lib/cli/arg-validation");
  assert.strictEqual(findUnrecognisedArg(["--usage"]), null);
});
