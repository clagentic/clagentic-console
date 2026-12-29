"use strict";
// The test-run temp root and home: the preload gives a process its own TMPDIR and
// a home inside it and removes both on exit, test files stay off the caller's home
// when started by hand, and the access harness waits for a child it did not start.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { spawn, spawnSync } = require("child_process");

var PRELOAD = path.join(__dirname, "helpers", "per-process-tmpdir.js");
var REPO = path.join(__dirname, "..");
var MARK = "marker-of-the-callers-home";

var LEAKY_PROCESS = [
  "var fs = require('fs'); var os = require('os'); var path = require('path');",
  "var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-'));",
  "fs.writeFileSync(path.join(dir, 'f'), 'x');",
  "var cp = require('child_process');",
  "cp.spawnSync(process.execPath, ['-e', \"var fs=require('fs');var os=require('os');var p=require('path');fs.mkdtempSync(p.join(os.tmpdir(),'child-leak-'))\"]);",
  "process.stdout.write(process.env.TMPDIR);",
].join("\n");

// A writer the harness has no handle to: it writes userhome/.claude.json for a
// while after its parent is done, as a claude CLI child does while it exits.
var CLI_STAND_IN = [
  "var fs = require('fs'); var path = require('path');",
  "var file = path.join(process.env.HOME, '.claude.json');",
  "process.on('SIGTERM', function () {",
  "  setTimeout(function () { fs.writeFileSync(file, '{}'); process.exit(0); }, 300);",
  "});",
  "setInterval(function () {}, 1000);",
  "process.stdout.write('ready');",
].join("\n");

test("the preload removes its per-process temp root, and what a child left in it, on exit", function () {
  var base = fs.mkdtempSync(path.join(os.tmpdir(), "ppt-base-"));
  try {
    var env = Object.assign({}, process.env, { TMPDIR: base });
    var run = spawnSync(process.execPath, ["--require", PRELOAD, "-e", LEAKY_PROCESS], { env: env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.indexOf(base) === 0 && run.stdout !== base, "the process saw a root under the inherited one: " + run.stdout);
    assert.deepEqual(fs.readdirSync(base), [], "nothing is left under the inherited root");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// One child shows the three properties the full suite depends on: a synthetic
// process.emit("exit") leaves the root alone, the root is traversable by other
// users, and an inherited root too long for socket paths is still the one the
// process roots itself under (never the platform /tmp).
var PROPERTIES_PROCESS = [
  "var fs = require('fs');",
  "var root = process.env.TMPDIR;",
  "process.emit('exit', 0);",
  "process.stdout.write(JSON.stringify({ root: root, survived: fs.existsSync(root), mode: fs.statSync(root).mode & 0o777 }));",
].join("\n");

test("the preload keeps its root across a synthetic exit emit, opens it to traversal, and stays under an inherited root too long for socket paths", function () {
  var base = fs.mkdtempSync(path.join(os.tmpdir(), "ppt-long-"));
  try {
    var longRoot = path.join(base, "a".repeat(60));
    fs.mkdirSync(longRoot);
    var env = Object.assign({}, process.env, { TMPDIR: longRoot });
    var run = spawnSync(process.execPath, ["--require", PRELOAD, "-e", PROPERTIES_PROCESS], { env: env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    var seen = JSON.parse(run.stdout);
    assert.equal(seen.survived, true, "process.emit('exit') is not the real exit");
    assert.equal(seen.mode, 0o755);
    assert.ok(seen.root.indexOf(longRoot + path.sep) === 0, "the root is created under the long inherited root: " + seen.root);
    assert.equal(path.dirname(seen.root), longRoot, "one level under it, not under the platform temp dir");
    assert.deepEqual(fs.readdirSync(longRoot), [], "and removed from it on exit");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function filesUnder(dir) {
  var found = {};
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
    var full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      var below = filesUnder(full);
      Object.keys(below).forEach(function (name) { found[path.join(entry.name, name)] = below[name]; });
    } else if (entry.isFile()) {
      found[entry.name] = fs.readFileSync(full, "utf8");
    }
  });
  return found;
}

// A made-up caller: a home holding an old and a present console folder, and every
// variable that leads the console to a home. SUDO_HOME names the same folder and
// the account does not exist, so no real home is reached even without the preload.
function madeUpCaller() {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "caller-"));
  fs.mkdirSync(path.join(home, ".clay"));
  fs.mkdirSync(path.join(home, ".clagentic", "console"), { recursive: true });
  [[".clay", "old.json"], [".clagentic", "console", "present.json"], [".clagentic-rc"]].forEach(function (at) {
    fs.writeFileSync(path.join.apply(path, [home].concat(at)), JSON.stringify({ mark: MARK }));
  });
  var env = Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    SUDO_USER: "no-such-account",
    SUDO_HOME: home,
    CLAGENTIC_CONSOLE_TEST_ACCOUNT: "stays",
    CLAGENTIC_CONSOLE_DEV: "stays",
  });
  ["CLAGENTIC_CONSOLE_HOME", "CLAGENTIC_HOME", "CLAY_HOME"].forEach(function (name) {
    env[name] = path.join(home, ".clagentic");
  });
  ["CLAGENTIC_CONSOLE_CONFIG", "CLAGENTIC_CONFIG", "CLAY_CONFIG"].forEach(function (name) {
    env[name] = path.join(home, ".clagentic", "daemon.json");
  });
  return { home: home, env: env, files: filesUnder(home) };
}

// Runs `lines` in a process started with the preload, and returns what it wrote
// as JSON on the last line.
function underPreload(env, lines) {
  var run = spawnSync(process.execPath, ["--require", PRELOAD, "-e", lines.join("\n")], { env: env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

var LOAD_CONFIG = "require(" + JSON.stringify(path.join(REPO, "lib", "config.js")) + ")";

test("a test process has a home of its own inside its temp root, and it is gone with the process", function () {
  var caller = madeUpCaller();
  var seen = underPreload(caller.env, [
    "var fs = require('fs'); var os = require('os');",
    "var config = " + LOAD_CONFIG + ";",
    "var homes = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, homedir: os.homedir(), consoleFolder: config.CLAGENTIC_HOME };",
    "process.stdout.write(JSON.stringify({ root: process.env.TMPDIR, homes: homes, mode: fs.statSync(os.homedir()).mode & 0o777 }));",
  ]);
  Object.keys(seen.homes).forEach(function (name) {
    assert.ok(seen.homes[name].indexOf(seen.root + path.sep) === 0, "a test run saw the caller's home: " + name + " is " + seen.homes[name]);
  });
  if (process.platform !== "win32") assert.equal(seen.mode, 0o700);
  assert.equal(fs.existsSync(seen.homes.HOME), false, "the home is removed with the process");
  assert.deepEqual(filesUnder(caller.home), caller.files);
});

test("the caller's account and console home variables do not reach a test process, what steers a test does", function () {
  var caller = madeUpCaller();
  var left = underPreload(caller.env, [
    "var names = Object.keys(process.env).filter(function (n) { return /^(SUDO_(USER|HOME)|(CLAGENTIC(_CONSOLE)?|CLAY)_(HOME|CONFIG|TEST_ACCOUNT|DEV))$/.test(n); });",
    "process.stdout.write(JSON.stringify(names.sort()));",
  ]);
  assert.deepEqual(left, ["CLAGENTIC_CONSOLE_DEV", "CLAGENTIC_CONSOLE_TEST_ACCOUNT"]);
});

test("a console home a test names itself is used, also by an older variable name", function () {
  var caller = madeUpCaller();
  var seen = underPreload(caller.env, [
    "var path = require('path');",
    "var own = path.join(process.env.TMPDIR, 'own');",
    "process.env.CLAGENTIC_HOME = own;",
    "var config = " + LOAD_CONFIG + ";",
    "process.stdout.write(JSON.stringify({ own: own, used: config.CLAGENTIC_HOME }));",
  ]);
  assert.equal(seen.used, seen.own);
});

// Loading lib/config.js with a console folder that is not there yet copies the
// old console folder of the home. The look is taken inside the process, whose
// temp root is gone afterwards.
test("an old console folder in the caller's home is copied nowhere by a test process", function () {
  var caller = madeUpCaller();
  var copies = underPreload(caller.env, [
    "var fs = require('fs'); var path = require('path');",
    "process.env.CLAGENTIC_CONSOLE_HOME = path.join(process.env.TMPDIR, 'not-there-yet');",
    LOAD_CONFIG + ";",
    "var found = fs.readdirSync(process.env.TMPDIR, { recursive: true, withFileTypes: true }).filter(function (e) {",
    "  return e.isFile() && fs.readFileSync(path.join(e.parentPath || e.path, e.name), 'utf8').indexOf(" + JSON.stringify(MARK) + ") !== -1;",
    "}).map(function (e) { return e.name; });",
    "process.stdout.write('\\n' + JSON.stringify(found));",
  ]);
  assert.deepEqual(copies, [], "a test run saw the caller's home: it copied its old console folder");
  assert.deepEqual(filesUnder(caller.home), caller.files);
});

// The files that start a daemon or the command line, or open the console's store,
// without a home of their own.
var SAFE_BY_HAND = [
  "agent-verbs-cli",
  "cli-caller-shapes-lr-cb8f8d",
  "cli-unknown-arg-lr-cb8f8d",
  "codex-file-change-grant-key",
  "codex-stop-outcome",
  "daemon-ipc-memory-setter-parity-lr-553d27",
  "list-outbound-cli",
  "old-socket-migration",
  "os-users-lite",
  "os-users-real-account",
  "project-access-units",
  "release-list-betas-lr-01c6",
  "security",
  "session-list-avatars",
  "settings-verb-lr-b007d5",
  "usage-verb-lr-acb147",
  "users-save",
  "worktree-projects",
].map(function (name) { return path.join(__dirname, name + ".test.js"); });

// Each file is started once by one runner, without the preload. Every node process
// that follows notes its home: a test file when it ends, after it has required the
// helper, and whatever a file starts as soon as it begins.
test("a test file started by hand keeps itself and what it starts off the caller's home", function () {
  var caller = madeUpCaller();
  var scratch = fs.mkdtempSync(path.join(os.tmpdir(), "by-hand-"));
  var notes = path.join(scratch, "homes.jsonl");
  var tracer = path.join(scratch, "note-home.js");
  fs.writeFileSync(tracer, [
    "var fs = require('fs'); var os = require('os');",
    "function note(at) { fs.appendFileSync(" + JSON.stringify(notes) + ", JSON.stringify({ at: at, pid: process.pid, script: process.argv[1] || '', home: os.homedir(), sudo: process.env.SUDO_USER || '' }) + '\\n'); }",
    "note('start');",
    "process.on('exit', function () { if (process._exiting) note('end'); });",
  ].join("\n"));
  var env = Object.assign({}, caller.env, { NODE_OPTIONS: "--require " + JSON.stringify(tracer) });
  delete env.NODE_TEST_CONTEXT;
  delete env.CLAGENTIC_CONSOLE_TEST_ACCOUNT;
  delete env.CLAGENTIC_CONSOLE_DEV;

  // The files run beside each other, and the slowest takes most of a minute
  // alone. The limit on the whole run stays above the limit on one file, so that
  // a file that hangs is reported by name.
  var run = spawnSync(process.execPath, ["--test", "--test-timeout=180000"].concat(SAFE_BY_HAND),
    { cwd: REPO, env: env, encoding: "utf8", timeout: 240000, maxBuffer: 64 * 1024 * 1024 });

  var seen = fs.readFileSync(notes, "utf8").trim().split("\n").map(JSON.parse)
    .filter(function (n) { return n.pid !== run.pid; });
  var ran = [];
  var saw = seen.filter(function (n) {
    var isFile = SAFE_BY_HAND.indexOf(n.script) !== -1;
    if (isFile && n.at === "end") ran.push(n.script);
    return n.at === (isFile ? "end" : "start") && (n.home === caller.home || n.sudo !== "");
  }).map(function (n) { return path.basename(n.script); });
  assert.deepEqual(Array.from(new Set(saw)).sort(), [], "a test run saw the caller's home");
  var unfinished = SAFE_BY_HAND.filter(function (f) { return ran.indexOf(f) === -1; }).map(function (f) { return path.basename(f); });
  var killed = run.error ? run.error.message : run.signal;
  assert.deepEqual(ran.sort(), SAFE_BY_HAND.slice().sort(), "did not run to its end: " + unfinished.join(", ") +
    (killed ? " (the run itself was stopped: " + killed + ")" : "") + "\n" + run.stdout.slice(-4000));
  assert.equal(run.status, 0, run.stdout.slice(-4000) + run.stderr);
  assert.equal(run.stdout.indexOf(caller.home), -1, "no line of the run names the caller's home");
  assert.deepEqual(filesUnder(caller.home), caller.files);
});

test("a daemon log that names the account's real home still fails under a home in the temp root", function () {
  var { makeMigratedHome } = require("./helpers/migrated-home");
  var migrated = makeMigratedHome("real-home-named-");
  var account = os.userInfo().homedir;
  assert.throws(function () { migrated.assertNoRealHomePath("read " + account + path.sep + "x"); }, /real home/);
});

test("access harness stop() waits for a CLI child it holds no handle to, and the home is gone", async function () {
  var harness = require("./access-harness");
  var server = await harness.start({ users: [], projects: [] });
  var home = server.home;
  var child = spawn(process.execPath, ["-e", CLI_STAND_IN], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise(function (resolve) { child.stdout.once("data", resolve); });
    await server.stop();
    assert.equal(fs.existsSync(home), false, "the harness folder, userhome/.claude.json included, is gone");
    await new Promise(function (resolve) { setTimeout(resolve, 500); });
    assert.equal(fs.existsSync(home), false, "and nothing recreated it");
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  }
});
