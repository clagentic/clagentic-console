var test = require("node:test");
var assert = require("node:assert");
var fs = require("node:fs");
var os = require("node:os");
var path = require("node:path");
// The registry rows write records: they go to a throwaway data directory.
var HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-scheduler-"));
process.env.CLAGENTIC_CONSOLE_HOME = HOME;
var { parseCronField, parseCron, nextRunTime, createLoopRegistry } = require("../lib/scheduler");
var values = require("./helpers/outside-values");

test.after(function () { fs.rmSync(HOME, { recursive: true, force: true }); });

// --- parseCronField: step validation ---

test("parseCronField: step=0 throws (infinite-loop guard)", function () {
  assert.throws(
    function () { parseCronField("*/0", 0, 59); },
    /invalid cron step value/
  );
});

test("parseCronField: step=0 in range expression throws", function () {
  assert.throws(
    function () { parseCronField("0-59/0", 0, 59); },
    /invalid cron step value/
  );
});

test("parseCronField: negative step throws", function () {
  assert.throws(
    function () { parseCronField("*/-1", 0, 59); },
    /invalid cron step value/
  );
});

test("parseCronField: float step throws", function () {
  // parseInt("1.5", 10) === 1, which is valid. But "0.5" => parseInt => 0, which is < 1.
  // Test a value where the raw string is a float that parseInt turns into 0.
  assert.throws(
    function () { parseCronField("*/0.5", 0, 59); },
    /invalid cron step value/
  );
});

test("parseCronField: non-numeric step throws", function () {
  // parseInt("abc", 10) === NaN; NaN is not an integer.
  assert.throws(
    function () { parseCronField("*/abc", 0, 59); },
    /invalid cron step value/
  );
});

// --- parseCronField: valid cases still work ---

test("parseCronField: */1 returns all values in range", function () {
  var result = parseCronField("*/1", 0, 4);
  assert.deepStrictEqual(result, [0, 1, 2, 3, 4]);
});

test("parseCronField: */15 returns correct minute marks", function () {
  var result = parseCronField("*/15", 0, 59);
  assert.deepStrictEqual(result, [0, 15, 30, 45]);
});

test("parseCronField: */2 with range 0-6", function () {
  var result = parseCronField("0-6/2", 0, 6);
  assert.deepStrictEqual(result, [0, 2, 4, 6]);
});

test("parseCronField: wildcard expands correctly", function () {
  var result = parseCronField("*", 0, 2);
  assert.deepStrictEqual(result, [0, 1, 2]);
});

test("parseCronField: range without step", function () {
  var result = parseCronField("1-3", 0, 59);
  assert.deepStrictEqual(result, [1, 2, 3]);
});

test("parseCronField: single value", function () {
  var result = parseCronField("5", 0, 59);
  assert.deepStrictEqual(result, [5]);
});

// --- parseCron: step=0 in full expression ---

test("parseCron: */0 in minute field returns null (parseCronField throws, parseCron propagates)", function () {
  // parseCron does not catch; the Error propagates to the caller.
  assert.throws(
    function () { parseCron("*/0 * * * *"); },
    /invalid cron step value/
  );
});

test("parseCron: */0 in hour field throws", function () {
  assert.throws(
    function () { parseCron("* */0 * * *"); },
    /invalid cron step value/
  );
});

// --- nextRunTime: valid expressions still work ---

test("nextRunTime: returns a future timestamp for a valid expression", function () {
  var now = Date.now();
  var result = nextRunTime("* * * * *", now);
  assert.ok(typeof result === "number", "expected a number");
  assert.ok(result > now, "expected result to be in the future");
});

test("nextRunTime: returns null for a malformed expression (wrong field count)", function () {
  var result = nextRunTime("* * * *", Date.now());
  assert.strictEqual(result, null);
});

// --- The colour of a record ---

var COLOR_ROWS = Object.keys(values.NOT_COLORS).map(function (name) {
  return [name, values.NOT_COLORS[name], null];
}).concat([["a hex colour", "#8be9fd", "#8be9fd"]]);

var COLOR_WAYS = {
  register: function (registry, color) {
    return registry.register({ name: "r", color: color });
  },
  update: function (registry, color) {
    var rec = registry.register({ name: "r", color: "#fff" });
    return registry.update(rec.id, { color: color });
  },
  updateRecord: function (registry, color) {
    var rec = registry.register({ name: "r", color: "#fff" });
    return registry.updateRecord(rec.id, { color: color });
  },
  load: function (registry, color, cwd) {
    var loops = path.join(require("../lib/config").CONFIG_DIR, "loops");
    fs.mkdirSync(loops, { recursive: true });
    var file = path.join(loops, require("../lib/utils").encodeCwd(cwd) + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({ id: "loop_1", name: "r", color: color }) + "\n");
    registry.load();
    return registry.getById("loop_1");
  },
};

Object.keys(COLOR_WAYS).forEach(function (way, index) {
  test("loop registry " + way + ": a record holds a hex colour or none", function () {
    COLOR_ROWS.forEach(function (row, n) {
      var cwd = "/colour/" + index + "/" + n;
      var registry = createLoopRegistry({ cwd: cwd });
      assert.strictEqual(COLOR_WAYS[way](registry, row[1], cwd).color, row[2], row[0]);
    });
  });
});

// --- A value the timer cannot use --------------------------------------------

var UNUSABLE_CRON = "0 9 */-2 * *";
var YEARLY = "0 0 1 1 *";

function armed(registry, data) {
  return registry.register(Object.assign({ name: "armed", source: "schedule" }, data));
}

function stored(cwd) {
  var dir = path.join(require("../lib/config").CONFIG_DIR, "loops");
  return fs.readFileSync(path.join(dir, require("../lib/utils").encodeCwd(cwd) + ".jsonl"), "utf8");
}

// The timer looks once; it is stopped also when that look throws.
function lookOnce(registry) {
  try { registry.startTimer(); } finally { registry.stopTimer(); }
}

function makeDue(registry, rec) {
  registry.updateRecord(rec.id, { nextRunAt: Date.now() - 1000 });
}

var REFUSED_CHANGES = [
  { name: "a repetition of -2 days", make: { cron: YEARLY }, change: function (r, id) { r.update(id, { name: "other", cron: UNUSABLE_CRON }); } },
  { name: "a date that is no text", make: { date: "2999-01-01", time: "10:00" }, change: function (r, id) { r.update(id, { name: "other", date: 5 }); } },
  { name: "switching on a cron text that cannot be used", make: { cron: UNUSABLE_CRON, enabled: false }, change: function (r, id) { r.toggleEnabled(id); } },
];

REFUSED_CHANGES.forEach(function (row, n) {
  test("loop registry refuses " + row.name + " and keeps the record as it was", function () {
    var cwd = "/refused/" + n;
    var fired = [];
    var registry = createLoopRegistry({ cwd: cwd, onTrigger: function (r) { fired.push(r.id); } });
    var rec = armed(registry, row.make);
    var before = Object.assign({}, rec);
    var file = stored(cwd);
    assert.throws(function () { row.change(registry, rec.id); });
    assert.deepStrictEqual(registry.getById(rec.id), before);
    assert.strictEqual(stored(cwd), file);
    if (!before.enabled) return;
    makeDue(registry, rec);
    lookOnce(registry);
    assert.deepStrictEqual(fired, [rec.id], "it runs when it is due");
  });
});

var UNWORKABLE = [
  { name: "a daily end time that is no text", data: { cron: YEARLY, intervalEnd: { type: "until", time: 900 } } },
  { name: "an end date that is no text", data: { cron: YEARLY, recurrenceEnd: { type: "until", date: 5 } } },
];

UNWORKABLE.forEach(function (row, n) {
  test("loop registry switches off " + row.name + ", runs the others and keeps it over a restart", function (t) {
    var cwd = "/unworkable/" + n;
    var fired = [];
    var told = 0;
    var said = t.mock.method(console, "error", function () {});
    var registry = createLoopRegistry({ cwd: cwd, onTrigger: function (r) { fired.push(r.id); }, onChange: function () { told++; } });
    var bad = armed(registry, row.data);
    var sound = armed(registry, { cron: YEARLY });
    makeDue(registry, bad);
    makeDue(registry, sound);
    told = 0;
    lookOnce(registry);
    assert.deepStrictEqual(fired, [sound.id]);
    assert.strictEqual(bad.enabled, false);
    assert.strictEqual(told, 2, "the pages are told of both");
    assert.ok(said.mock.calls.some(function (c) { return String(c.arguments[0]).indexOf(bad.id) !== -1; }), "named in the log");
    var next = createLoopRegistry({ cwd: cwd });
    next.load();
    assert.deepStrictEqual(next.getById(bad.id), bad, "there after a restart, still off");
  });
});

test("loop registry keeps a sound schedule on when the pages cannot be told", function (t) {
  t.mock.method(console, "error", function () {});
  var fired = [];
  var telling = false;
  var registry = createLoopRegistry({
    cwd: "/untold",
    onTrigger: function (r) { fired.push(r.id); },
    onChange: function () { if (telling) throw new Error("no page"); },
  });
  var sound = armed(registry, { cron: YEARLY });
  makeDue(registry, sound);
  telling = true;
  lookOnce(registry);
  assert.deepStrictEqual(fired, [sound.id]);
  assert.strictEqual(sound.enabled, true);
});

test("loop registry leaves a schedule on after an error that is not about its time", function (t) {
  var said = t.mock.method(console, "error", function () {});
  var logged = t.mock.method(console, "log", function () { throw new Error("no log"); });
  var registry = createLoopRegistry({ cwd: "/later-error" });
  var rec = armed(registry, { cron: YEARLY });
  makeDue(registry, rec);
  lookOnce(registry);
  lookOnce(registry);
  assert.strictEqual(rec.enabled, true);
  assert.ok(rec.nextRunAt > Date.now(), "its next run is set");
  assert.strictEqual(logged.mock.callCount(), 1, "not taken up again in the same minute");
  assert.ok(said.mock.calls.some(function (c) { return String(c.arguments[0]).indexOf(rec.id) !== -1; }), "named in the log");
});
