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

// --- Stored records: what runs, what is set aside, what is kept --------------

function registryFile(cwd) {
  var dir = path.join(require("../lib/config").CONFIG_DIR, "loops");
  return path.join(dir, require("../lib/utils").encodeCwd(cwd) + ".jsonl");
}

function writeStored(cwd, lines) {
  fs.mkdirSync(path.dirname(registryFile(cwd)), { recursive: true });
  fs.writeFileSync(registryFile(cwd), lines.join("\n") + "\n");
}

var SOUND = JSON.stringify({ id: "loop_sound", name: "sound", source: "schedule", enabled: true, date: "2000-01-01", time: "10:00", runs: [] });
var SET_ASIDE = [
  { name: "a cron that cannot be worked out", id: "loop_cron", line: '{ "id": "loop_cron", "cron": "0 9 30 2 *",  "enabled": true }' },
  { name: "a one-off whose date is none", id: "loop_date", line: '{"id":"loop_date","source":"schedule","date":"none","time":"10:00","enabled":true}' },
  { name: "an end date that is no text", id: "loop_end", line: '{"id":"loop_end","cron":"0 0 1 1 *","enabled":true,"recurrenceEnd":{"type":"until","date":5}}' },
  { name: "a name that is an object", id: "loop_name", line: '{"id":"loop_name","name":{},"enabled":false}' },
  { name: "a linked task that is no text", id: "loop_task", line: '{"id":"loop_task","source":"schedule","cron":"0 0 1 1 *","enabled":true,"linkedTaskId":{"toString":1,"valueOf":1}}' },
  { name: "an id that is no text", line: '{"id":{"toString":1,"valueOf":1},"cron":"0 0 1 1 *","enabled":true}' },
  { name: "rounds that are an object", id: "loop_rounds", line: '{"id":"loop_rounds","cron":"0 0 1 1 *","enabled":true,"maxIterations":{"toString":1,"valueOf":1}}' },
  { name: "rounds that are an array", id: "loop_array", line: '{"id":"loop_array","cron":"0 0 1 1 *","enabled":true,"maxIterations":[3]}' },
  { name: "a line that is no object", line: "7" },
  { name: "a line that is no JSON", line: "not json {" },
];

test("loop registry sets aside what it cannot use, keeps it as it stands and runs the rest", function (t) {
  var said = t.mock.method(console, "error", function () {});
  var cwd = "/set-aside";
  var fired = [];
  writeStored(cwd, [SOUND].concat(SET_ASIDE.map(function (row) { return row.line; })));
  var registry = createLoopRegistry({ cwd: cwd, onTrigger: function (r) { fired.push(r.id); } });
  registry.load();
  assert.strictEqual(said.mock.callCount(), SET_ASIDE.length, "the log names each once for a start");
  said.mock.calls.forEach(function (c) { assert.match(c.arguments[0], /stop the console before changing the file/); });
  lookOnce(registry);
  assert.deepStrictEqual(fired, ["loop_sound"]);
  registry.updateRecord("loop_sound", { name: "changed" });
  var next = createLoopRegistry({ cwd: cwd });
  next.load();
  next.updateRecord("loop_sound", { name: "changed again" });
  var kept = stored(cwd).split("\n");
  SET_ASIDE.forEach(function (row) {
    assert.ok(kept.indexOf(row.line) !== -1, row.name + ": in the file letter for letter");
    if (row.id) assert.strictEqual(next.getById(row.id), null, row.name);
  });
});

// A stored cron and one that says the same within the fields.
var RUNS_AS_BEFORE = [
  { name: "150 rounds", data: { cron: "0 3 * * *", maxIterations: 150 }, same: "0 3 * * *" },
  { name: "rounds as a text", data: { cron: "0 3 * * *", maxIterations: "3" }, same: "0 3 * * *" },
  { name: "a cron text of 260 characters", data: { cron: "0 3 * * " + new Array(126).join("1,") + "1" }, same: "0 3 * * 1" },
  { name: "a day of the week outside the field", data: { cron: "0 9 * * 1,9" }, same: "0 9 * * 1" },
  { name: "a range that ends outside the field", data: { cron: "0-70 8 * * *" }, same: "0-59 8 * * *" },
  { name: "a step that starts below the field", data: { cron: "0 9 0-31/5 * *" }, same: "0 9 5,10,15,20,25,30 * *" },
  { name: "the fifth week of a month", data: { cron: "0 9 29-35 * 1" }, same: "0 9 29,30,31 * 1" },
  { name: "29 February", data: { cron: "0 9 29 2 *" }, same: "0 9 29 2 *" },
];

test("loop registry runs a stored schedule over the new limits as before", function (t) {
  t.mock.method(Date, "now", function () { return new Date(2028, 0, 3, 12, 0).getTime(); });
  RUNS_AS_BEFORE.forEach(function (row, n) {
    var cwd = "/as-before/" + n;
    var record = Object.assign({ id: "loop_1", name: "n", enabled: true }, row.data);
    writeStored(cwd, [JSON.stringify(record)]);
    var registry = createLoopRegistry({ cwd: cwd });
    registry.load();
    assert.deepStrictEqual(registry.getById("loop_1"), Object.assign(record, { nextRunAt: nextRunTime(row.same) }), row.name);
  });
});

// Run apart, with a time and a memory limit of its own.
var LARGE_RANGES = `
  var fs = require("node:fs"), path = require("node:path");
  var { createLoopRegistry } = require(process.argv[1]);
  var { CONFIG_DIR } = require(path.join(process.argv[1], "../config"));
  var { encodeCwd } = require(path.join(process.argv[1], "../utils"));
  var part = "0-999999999999,0-999999999999/1";
  var largest = [part, part, part, part, part].join(" ");
  largest = new Array(Math.floor((200 - largest.length) / 2) + 1).join("1,") + largest;
  var longer = new Array(40).join("0-999999999999,") + "0-999999999999 * * * *";
  function timed(name, work) {
    var from = Date.now();
    var rec = work();
    console.log(JSON.stringify({ name: name, chars: rec.cron.length, ms: Date.now() - from, maxRssKb: process.resourceUsage().maxRSS, ok: rec.nextRunAt > Date.now() }));
  }
  var registry = createLoopRegistry({ cwd: "/large" });
  var many = "*,".repeat(2000000) + " * * * *";
  var asked = Date.now();
  var why = registry.refusal({ cron: many });
  console.log(JSON.stringify({ name: "millions, incoming", chars: many.length, ms: Date.now() - asked, maxRssKb: process.resourceUsage().maxRSS, ok: /longer than 200/.test(why) }));
  timed("largest", function () { return registry.register({ cron: largest }); });
  fs.writeFileSync(path.join(CONFIG_DIR, "loops", encodeCwd("/large") + ".jsonl"), JSON.stringify({ id: "loop_long", cron: longer, enabled: true }) + "\\n");
  timed("longer, stored", function () { registry.load(); return registry.getById("loop_long"); });
`;

test("loop registry works out a range far outside its field within a second", function (t) {
  var env = Object.assign({}, process.env, { HOME: HOME, USERPROFILE: HOME, CLAGENTIC_CONSOLE_HOME: HOME });
  delete env.SUDO_USER;
  var out = require("node:child_process").execFileSync(process.execPath,
    ["--max-old-space-size=256", "-e", LARGE_RANGES, require.resolve("../lib/scheduler")],
    { env: env, timeout: 20000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  var rows = out.trim().split("\n").map(function (line) { t.diagnostic(line); return JSON.parse(line); });
  assert.strictEqual(rows.length, 3);
  rows.forEach(function (row) {
    assert.ok(row.ok && row.ms < 1000 && row.maxRssKb < 250000, JSON.stringify(row));
  });
});

test("loop registry does not replace a file it cannot read", function (t) {
  t.mock.method(console, "error", function () {});
  var cwd = "/unreadable";
  writeStored(cwd, [SOUND]);
  var file = registryFile(cwd);
  var read = fs.readFileSync;
  var denied = t.mock.method(fs, "readFileSync", function (p) {
    if (p === file) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return read.apply(fs, arguments);
  });
  var registry = createLoopRegistry({ cwd: cwd });
  registry.load();
  assert.throws(function () { registry.register({ name: "new" }); }, /cannot be saved now/);
  denied.mock.restore();
  assert.strictEqual(stored(cwd), SOUND + "\n");
  var none = createLoopRegistry({ cwd: "/no-file" });
  none.load();
  none.register({ name: "first" });
  assert.strictEqual(none.getAll().length, 1);
});
