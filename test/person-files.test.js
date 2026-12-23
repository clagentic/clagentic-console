"use strict";
// The shared reader of project and home files (lib/person-files.js): what lies
// at a place, and what comes out for the console itself and for an account. As
// root the account is a second one; otherwise it is whoever runs the suite. A
// private file has mode 000, which only root reads.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "person-reader-")));
fs.chmodSync(SANDBOX, 0o755);
test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

// The reading process, with a stand-in for how it ends.
var standIn = null;
var limitMs = 0;    // a shorter time limit for a stand-in that never ends
var realExecFile = childProcess.execFile;
var started = 0;
childProcess.execFile = function (command, args, options, done) {
  started++;
  if (!standIn) return realExecFile.apply(this, arguments);
  return realExecFile(command, ["-e", standIn(options)], Object.assign({}, options, { timeout: limitMs || options.timeout }), done);
};

var personFiles = require("../lib/person-files");

var uid = IS_ROOT ? 65534 : process.getuid();
var WHO = { info: { uid: uid, gid: IS_ROOT ? 65534 : process.getgid(), user: "person", home: SANDBOX, shell: "/bin/sh", groups: [] }, home: SANDBOX };

function place(name) { return path.join(SANDBOX, name); }
fs.writeFileSync(place("secret"), "private", { mode: 0o000 });
fs.writeFileSync(place("ordinary"), "ordinary");

// [what lies at the place, how to put it there, the answer's text or code]
var PLACES = [
  ["an ordinary file", function (p) { fs.writeFileSync(p, "text"); }, { text: "text" }],
  ["a link to a readable file", function (p) { fs.symlinkSync(place("ordinary"), p); }, { text: "ordinary" }],
  ["a link to a private file", function (p) { fs.symlinkSync(place("secret"), p); }, { code: "EACCES" }],
  ["a private file", function (p) { fs.writeFileSync(p, "private", { mode: 0o000 }); }, { code: "EACCES" }],
  ["a named pipe", function (p) { childProcess.execFileSync("mkfifo", ["-m", "644", p]); }, { code: "NOT_A_FILE" }],
  ["a link to a device", function (p) { fs.symlinkSync("/dev/zero", p); }, { code: "NOT_A_FILE" }],
  ["a very large file", function (p) { fs.writeFileSync(p, Buffer.alloc(5 * 1024 * 1024, 97)); }, { code: "TOO_LARGE" }],
  ["nothing", function () {}, { code: "ENOENT" }],
];

var wants = PLACES.map(function (row, i) {
  var file = place("place-" + i);
  row[1](file);
  return { file: file };
});

function outcome(answer) { return answer.text !== undefined ? { text: answer.text } : { code: answer.code }; }

test("as the account, each place gives its text or the reason", async function () {
  var answers = await personFiles.readAs(WHO, "table", wants);
  PLACES.forEach(function (row, i) { assert.deepEqual(outcome(answers[i]), row[2], row[0]); });
});

test("in the console's own process the same places give the same, and no process is started", function () {
  var before = started;
  var answers = personFiles.readNow(wants);
  PLACES.forEach(function (row, i) {
    // Root reads a private file.
    var expected = IS_ROOT && row[2].code === "EACCES" ? { text: "private" } : row[2];
    assert.deepEqual(outcome(answers[i]), expected, row[0]);
  });
  assert.equal(started, before);
});

test("folders are answered by ending and by the file of each subfolder, inside the folder where asked", async function () {
  var base = place("folders");
  fs.mkdirSync(path.join(base, "a"), { recursive: true });
  fs.mkdirSync(place("elsewhere"));
  fs.writeFileSync(path.join(base, "a", "NAME"), "of a");
  fs.writeFileSync(path.join(place("elsewhere"), "NAME"), "outside");
  fs.symlinkSync(place("elsewhere"), path.join(base, "out"));
  fs.writeFileSync(path.join(base, "one.md"), "one");
  fs.writeFileSync(path.join(base, "one.txt"), "no");
  var answers = await personFiles.readAs(WHO, "folders", [
    { dir: base, ext: [".md"] }, { dir: base, sub: "NAME", contained: true }, { dir: base, sub: "NAME" },
  ]);
  function texts(answer) { return answer.entries.map(function (e) { return e.name + "=" + e.text; }).sort(); }
  assert.deepEqual(texts(answers[0]), ["one.md=one"]);
  assert.deepEqual(texts(answers[1]), ["a=of a"]);
  assert.deepEqual(texts(answers[2]), ["a=of a", "out=outside"]);
});

var FAILURES = [
  ["it does not end", function () { return "setTimeout(function () {}, 30000)"; }, /did not end in time/, 500],
  ["it fails", function () { return "console.error('no such luck'); process.exit(1)"; }, /no such luck/],
  ["it answers with too much", function (options) { return "process.stdout.write('x'.repeat(" + (options.maxBuffer + 1) + "))"; }, /answered with too much/],
  ["its answer is not one", function () { return "process.stdout.write('{')"; }, /could not be understood/],
];

test("a reading process that fails leaves everything out, says why, and holds up nothing", async function (t) {
  var lines = [];
  t.mock.method(console, "warn", function (line) { lines.push(line); });
  for (var row of FAILURES) {
    standIn = row[1];
    limitMs = row[3] || 0;
    var turned = false;
    setImmediate(function () { turned = true; });
    var answers = await personFiles.readAs(WHO, "table", [{ file: place("ordinary") }]);
    assert.equal(answers[0].text, undefined, row[0]);
    assert.equal(turned, true, row[0] + ": the console went on meanwhile");
    assert.match(lines.pop(), row[2], row[0]);
  }
  standIn = null;
});

test("without a usable account nothing is read or started, and the log says it once", async function (t) {
  var lines = [];
  t.mock.method(console, "warn", function (line) { lines.push(line); });
  var before = started;
  var who = personFiles.personFor(null);
  for (var i = 0; i < 2; i++) {
    var answers = await personFiles.readAs(who, "table", [{ file: place("ordinary") }, { dir: SANDBOX, ext: [""] }]);
    assert.deepEqual(answers.map(function (a) { return [a.text, a.entries.length]; }), [[undefined, 0], [undefined, 0]]);
  }
  assert.equal(started, before);
  assert.equal(lines.length, 1);
});
