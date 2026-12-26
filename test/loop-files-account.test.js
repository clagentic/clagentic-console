"use strict";
// A loop's files in os-users mode, with real processes and a real second
// account: each operation runs as that account, and the system's own rights
// decide what it may do. The rows with a second account need root; without it
// the rows without a link run as whoever runs the suite.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var execFileSync = require("child_process").execFileSync;

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "loop-files-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
fs.mkdirSync(process.env.CLAGENTIC_CONSOLE_HOME);
test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

var usersModule = require("../lib/users");
var person = null;
usersModule.findUserById = function (id) { return person && person.id === id ? person : null; };
var loopFiles = require("../lib/loop-files");
var osUsers = require("../lib/os-users");

var IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
var OTHER = 65534;

// The second account, when the suite can start a process as it.
function secondAccount() {
  if (!IS_ROOT) return null;
  try {
    var info = osUsers.resolveOsUserInfoByUid(OTHER);
    var run = osUsers.asUser(info, process.execPath, ["-e", "require('fs').readdirSync(process.argv[1])", SANDBOX], { cwd: "/", stdio: "pipe" });
    execFileSync(run.command, run.args, run.options);
    return info;
  } catch (e) {
    return null;
  }
}

// Only the folder made here is opened. Where the second account cannot search a
// folder above it, its rows are skipped, as they are without root.
fs.chmodSync(SANDBOX, 0o755);

var SECOND = secondAccount();
var SELF = SECOND || { uid: process.getuid(), gid: process.getgid(), user: "self", home: os.homedir(), shell: "/bin/sh", groups: [] };

function give(dir) {
  if (!SECOND) return;
  fs.chownSync(dir, OTHER, SECOND.gid);
  if (fs.lstatSync(dir).isDirectory()) fs.readdirSync(dir).forEach(function (n) { give(path.join(dir, n)); });
}

function loopFolder(at, text) {
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, "PROMPT.md"), text);
  fs.writeFileSync(path.join(at, "JUDGE.md"), "judge");
  return at;
}

// A project of the person's account, and beside it two folders of root, with
// the modes their rows need.
function world() {
  var base = fs.mkdtempSync(path.join(SANDBOX, "w-"));
  fs.chmodSync(base, 0o755);
  var w = { base: base, repo: path.join(base, "repo"), open: path.join(base, "first"), closed: path.join(base, "second") };
  w.loops = path.join(w.repo, ".claude", "loops");
  w.dir = loopFolder(path.join(w.loops, "loop_x"), "own");
  loopFolder(path.join(w.open, "loop_x"), "first");
  loopFolder(path.join(w.closed, "loop_x"), "second");
  fs.chmodSync(w.open, 0o755);
  fs.chmodSync(w.closed, 0o700);
  give(w.repo);
  return w;
}

// Where a link stands: in the loop's folder, or in place of a folder above it.
var PLACES = {
  inFolder: function (w, target, row) {
    fs.rmSync(path.join(w.dir, row.link), { recursive: true, force: true });
    fs.symlinkSync(path.join(target, "loop_x", row.to), path.join(w.dir, row.link));
  },
  above: function (w, target) {
    fs.rmSync(w.loops, { recursive: true });
    fs.symlinkSync(target, w.loops);
  },
};

function outcome(fn) {
  try { return { value: fn() }; } catch (e) { return { error: e.message }; }
}

function textOf(dir) { return fs.readFileSync(path.join(dir, "PROMPT.md"), "utf8"); }

var NOT_YOURS = /Your account may not change the folder .*: it belongs to another account\. An administrator can hand it over\./;

// One row per kind of operation. `run` is the operation on the loop's folder as
// `as`; `twin` checks it without a link, `inFolder` and `above` with one, as
// the person. A link in the folder stands in place of `link`, for `to` of the
// other loop folder, "" being that folder itself.
var KINDS = [
  { kind: "make", target: "open", link: "PROMPT.md", to: "PROMPT.md",
    run: function (w, as) { return loopFiles.create(w.dir, { prompt: "made" }, as); },
    twin: function (w) { assert.equal(textOf(w.dir), "made"); },
    inFolder: function (w, got) { assert.equal(got.error, undefined); assert.equal(fs.lstatSync(path.join(w.dir, "PROMPT.md")).isFile(), true); },
    above: function (w, got) { assert.match(got.error, NOT_YOURS); } },
  { kind: "read", target: "closed", link: "PROMPT.md", to: "PROMPT.md",
    run: function (w, as) { return loopFiles.read(w.dir, as); },
    twin: function (w, got) { assert.equal(got.value.prompt, "own"); },
    inFolder: function (w, got) { assert.equal(got.value.prompt, null); assert.deepEqual(got.value.links, ["PROMPT.md"]); },
    above: function (w, got) { assert.equal(got.value.prompt, null); assert.equal(got.value.unreadable.length, 3); } },
  { kind: "write", target: "open", link: "PROMPT.md", to: "PROMPT.md",
    run: function (w, as) {
      var before = loopFiles.read(w.dir, as);
      return loopFiles.writeChanged(w.dir, before, loopFiles.withChange(before, { prompt: "saved" }), as);
    },
    twin: function (w) { assert.equal(textOf(w.dir), "saved"); },
    inFolder: function (w, got) { assert.equal(got.error, undefined); assert.equal(textOf(w.dir), "saved"); },
    above: function (w, got) { assert.match(got.error, NOT_YOURS); } },
  { kind: "rename into place", target: "open", link: "LOOP.json", to: "",
    run: function (w, as) { return loopFiles.create(w.dir, { loopJson: "{}" }, as); },
    twin: function (w) { assert.equal(fs.readFileSync(path.join(w.dir, "LOOP.json"), "utf8"), "{}"); },
    inFolder: function (w, got) {
      assert.equal(got.error, undefined);
      assert.equal(fs.lstatSync(path.join(w.dir, "LOOP.json")).isFile(), true);
      assert.deepEqual(fs.readdirSync(w.dir).filter(function (n) { return /\.tmp$/.test(n); }), []);
    },
    above: function (w, got) { assert.match(got.error, NOT_YOURS); } },
  { kind: "wait for", target: "closed", link: "PROMPT.md", to: "PROMPT.md",
    run: function (w, as) { return loopFiles.states([{ dir: w.dir, account: as }])[0]; },
    twin: function (w, got) { assert.deepEqual(got.value.present, [true, true, false]); },
    inFolder: function (w, got, control) {
      assert.notEqual(got.value.fingerprint, control.fingerprint);
      assert.deepEqual(got.value.links, ["PROMPT.md"]);
    },
    above: function (w, got) { assert.deepEqual(got.value.present, [false, false, false]); } },
  { kind: "remove", target: "open", link: "sub", to: "",
    run: function (w, as) { return loopFiles.remove(w.dir, as); },
    twin: function (w) { assert.equal(fs.existsSync(w.dir), false); },
    inFolder: function (w, got) { assert.equal(got.error, undefined); assert.equal(fs.existsSync(w.dir), false); },
    above: function (w, got) { assert.match(got.error, NOT_YOURS); } },
];

KINDS.forEach(function (row) {
  test("a loop's files, " + row.kind + ", without a link", function () {
    var w = world();
    var got = outcome(function () { return row.run(w, SELF); });
    assert.equal(got.error, undefined);
    row.twin(w, got);
  });

  Object.keys(PLACES).forEach(function (place) {
    var at = place === "above" ? "a link above the folder" : "a link in the folder";
    test("a loop's files, " + row.kind + ", with " + at + ": what the person's account may do", function (t) {
      if (!SECOND) return t.skip("needs root and a second account that can run this node");
      var w = world();
      var target = w[row.target];
      var kept = path.join(target, "loop_x");
      PLACES[place](w, target, row);

      // The control: an account that may goes through the same link.
      var linked = place === "inFolder" && row.to === "" ? path.join(w.dir, row.link) : w.dir;
      var through = textOf(linked);
      // Without an account the console reads, and follows.
      var control = loopFiles.read(linked, null);
      assert.equal(control.prompt, through);
      assert.notEqual(through, "own");

      var got = outcome(function () { return row.run(w, SECOND); });
      row[place](w, got, control);
      assert.equal(textOf(kept), row.target === "open" ? "first" : "second", "the other folder is as it was");
      assert.deepEqual(fs.readdirSync(kept).sort(), ["JUDGE.md", "PROMPT.md"]);
    });
  });
});

test("a save over a link puts a file of its own there, with the mode of a new file", function () {
  var w = world();
  var file = path.join(w.dir, "PROMPT.md");
  var kept = path.join(w.base, "kept.md");
  fs.writeFileSync(kept, "kept", { mode: 0o600 });
  fs.rmSync(file);
  fs.symlinkSync(kept, file);
  var before = loopFiles.read(w.dir, SELF);
  assert.deepEqual(before.links, ["PROMPT.md"]);
  loopFiles.writeChanged(w.dir, before, loopFiles.withChange(before, { prompt: "saved" }), SELF);
  assert.deepEqual([fs.lstatSync(file).isFile(), textOf(w.dir), fs.readFileSync(kept, "utf8")], [true, "saved", "kept"]);
  var fresh = path.join(w.base, "fresh");
  fs.writeFileSync(fresh, "");
  assert.equal(fs.statSync(file).mode & 0o777, fs.statSync(fresh).mode & 0o777);
});

test("a save keeps the mode of the file it writes", function () {
  var w = world();
  var file = path.join(w.dir, "PROMPT.md");
  fs.chmodSync(file, 0o600);
  var before = loopFiles.read(w.dir, SELF);
  loopFiles.writeChanged(w.dir, before, loopFiles.withChange(before, { prompt: "saved" }), SELF);
  assert.deepEqual([textOf(w.dir), fs.statSync(file).mode & 0o777], ["saved", 0o600]);
});

// --- Through the loop's own messages -----------------------------------------

function engine(repo) {
  var sent = [];
  var noop = function () {};
  var made = require("../lib/project-loop").attachLoop({
    cwd: repo, slug: "loop-files", osUsers: true, rights: require("./helpers/every-right"),
    sm: { sessions: new Map(), setResolveLoopInfo: noop, saveSessionFile: noop, broadcastSessionList: noop },
    sdk: {}, send: function (m) { sent.push(m); }, sendTo: function (ws, m) { sent.push(m); }, sendToSession: noop,
    pushModule: null, getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; },
    getStatus: noop, getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop, hydrateImageRefs: noop,
  });
  made.stopTimer();
  return { loop: made, sent: sent, send: function (msg) { made.handleLoopMessage({ readyState: 1, _clagenticUser: person }, msg); } };
}

function ownsAll(dir) {
  return [dir].concat(fs.readdirSync(dir).map(function (n) { return path.join(dir, n); }))
    .map(function (p) { return fs.statSync(p).uid; });
}

function errorsOf(h) {
  return h.sent.filter(function (m) { return m.type === "loop_registry_error"; }).map(function (m) { return m.text; });
}

test("a loop made in os-users mode belongs to the person's account, which can change it", function (t) {
  if (!SECOND) return t.skip("needs root and a second account that can run this node");
  var w = world();
  person = { id: "u-other", username: "other", linuxUser: SECOND.user };
  var h = engine(w.repo);
  h.send({ type: "ralph_wizard_complete", data: { name: "n", task: "t", mode: "own", promptText: "p", judgeText: "j" } });
  var dir = path.join(w.loops, h.loop.loopState.loopId);
  assert.deepEqual(ownsAll(dir), [OTHER, OTHER, OTHER, OTHER]);
  execFileSync(process.execPath, ["-e", "require('fs').appendFileSync(process.argv[1], '!')", path.join(dir, "PROMPT.md")], { uid: OTHER, gid: SECOND.gid, cwd: "/" });
  assert.equal(textOf(dir), "p!");
});

// A folder an earlier version made as the console's own account.
[
  { id: "saves", msg: { type: "loop_registry_save_files", id: "loop_x", prompt: "saved" } },
  { id: "cancels", msg: { type: "ralph_wizard_cancel" } },
].forEach(function (row) {
  test("a person who " + row.id + " a loop whose folder belongs to the console's account is told, and nothing changes", function (t) {
    if (!SECOND) return t.skip("needs root and a second account that can run this node");
    var w = world();
    fs.chownSync(w.dir, 0, 0);
    fs.readdirSync(w.dir).forEach(function (n) { fs.chownSync(path.join(w.dir, n), 0, 0); });
    person = { id: "u-other", username: "other", linuxUser: SECOND.user };
    var h = engine(w.repo);
    Object.assign(h.loop.loopState, { loopId: "loop_x", phase: "approval" });
    var fingerprint = loopFiles.read(w.dir, SECOND).fingerprint;
    h.send(Object.assign({ seenText: fingerprint }, row.msg));
    var said = errorsOf(h);
    assert.match(said[0], NOT_YOURS);
    assert.ok(said[0].indexOf(w.dir) !== -1, "the folder is named: " + said[0]);
    assert.equal(textOf(w.dir), "own");
    assert.deepEqual(ownsAll(w.dir), [0, 0, 0]);
    assert.equal(h.loop.loopState.phase, "approval");
  });
});
