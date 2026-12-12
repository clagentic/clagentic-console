// Unit rows for lib/atomic-install.js: the staged install and rename swap that
// keeps the clagentic-console command resolvable while a build is installed.
// The staging npm step is replaced by a function that writes a package tree, so
// these rows run no npm; the one npm run lives in atomic-install-npm.test.js.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var { installGlobalAtomically } = require("../lib/atomic-install");
var installLocalTest = require("../scripts/install-local-test");

var PKG = "@clagentic/console";
var BIN_REL = "bin/cli.js";

function writePackage(dir, tag, extra) {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "cli.js"), tag);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(Object.assign({
    name: PKG,
    version: "1.0.0",
    bin: { "clagentic-console": BIN_REL },
  }, extra || {})));
}

// A prefix holding an installed build, linked the way npm links a global bin.
function makeLive(tag) {
  var prefix = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-install-unit-"));
  if (tag) {
    var pkgDir = path.join(prefix, "lib", "node_modules", PKG);
    writePackage(pkgDir, tag);
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.symlinkSync("../lib/node_modules/@clagentic/console/bin/cli.js", path.join(prefix, "bin", "clagentic-console"));
  }
  return prefix;
}

function binPathOf(prefix) { return path.join(prefix, "bin", "clagentic-console"); }

// What the command would run right now; throws when it does not resolve.
function runningBuild(prefix) { return fs.readFileSync(binPathOf(prefix), "utf8"); }

// Stands in for the staging `npm install -g --prefix <stage>`.
function fakeNpm(tag, extraPkg, failAfterWrite) {
  return async function (args) {
    var stage = args[args.indexOf("--prefix") + 1];
    writePackage(path.join(stage, "lib", "node_modules", PKG), tag, extraPkg);
    if (failAfterWrite) throw new Error("npm exited with status 1");
  };
}

// Wraps the filesystem so every mutating call is logged and the command is
// checked to resolve straight after it.
function watchedFs(prefix) {
  var log = [];
  var unresolved = [];
  var wrapped = Object.assign({}, fs);
  ["renameSync", "symlinkSync", "rmSync", "unlinkSync"].forEach(function (op) {
    wrapped[op] = function () {
      var result = fs[op].apply(fs, arguments);
      log.push({ op: op, args: Array.prototype.slice.call(arguments) });
      if (!fs.existsSync(binPathOf(prefix))) unresolved.push(op + " " + arguments[0]);
      return result;
    };
  });
  return { fs: wrapped, log: log, unresolved: unresolved };
}

function cleanup(prefix) { fs.rmSync(prefix, { recursive: true, force: true }); }

test("a failed staging install leaves the live install untouched", async function () {
  var prefix = makeLive("old");
  try {
    var linkBefore = fs.readlinkSync(binPathOf(prefix));
    await assert.rejects(
      installGlobalAtomically({ spec: "x", prefix: prefix, runNpm: fakeNpm("new", null, true) }),
      /npm exited with status 1/
    );
    assert.equal(runningBuild(prefix), "old");
    assert.equal(fs.readlinkSync(binPathOf(prefix)), linkBefore);
    assert.deepEqual(fs.readdirSync(path.join(prefix, "lib")), ["node_modules"], "staging directory is removed");
    assert.deepEqual(fs.readdirSync(path.join(prefix, "lib", "node_modules", "@clagentic")), ["console"]);
  } finally { cleanup(prefix); }
});

test("the bin is replaced by rename, never removed, and resolves after every step", async function () {
  var prefix = makeLive("old");
  try {
    var watch = watchedFs(prefix);
    await installGlobalAtomically({ spec: "x", prefix: prefix, fs: watch.fs, runNpm: fakeNpm("new") });
    assert.deepEqual(watch.unresolved, [], "the command resolved between every pair of steps");
    var bin = binPathOf(prefix);
    var removed = watch.log.filter(function (e) { return e.op === "unlinkSync" || e.op === "rmSync"; })
      .map(function (e) { return e.args[0]; });
    assert.ok(!removed.includes(bin), "the bin link is never removed");
    assert.ok(watch.log.some(function (e) { return e.op === "renameSync" && e.args[1] === bin; }), "a temporary link is renamed over the bin");
    assert.equal(runningBuild(prefix), "new");
    assert.equal(fs.readlinkSync(bin), "../lib/node_modules/@clagentic/console/bin/cli.js");
    assert.deepEqual(fs.readdirSync(path.join(prefix, "bin")), ["clagentic-console"], "no temporary link is left");
    assert.deepEqual(fs.readdirSync(path.join(prefix, "lib", "node_modules", "@clagentic")), ["console"], "the old package directory is removed");
    assert.deepEqual(fs.readdirSync(path.join(prefix, "lib")), ["node_modules"]);
  } finally { cleanup(prefix); }
});

test("a first install moves the package in with one rename and links the bin", async function () {
  var prefix = makeLive(null);
  try {
    var watch = watchedFs(prefix);
    var result = await installGlobalAtomically({ spec: "x", prefix: prefix, fs: watch.fs, runNpm: fakeNpm("first") });
    assert.equal(result.mode, "atomic");
    assert.equal(runningBuild(prefix), "first");
    var finalDir = path.join(prefix, "lib", "node_modules", PKG);
    var intoPlace = watch.log.filter(function (e) { return e.op === "renameSync" && e.args[1] === finalDir; });
    assert.equal(intoPlace.length, 1);
  } finally { cleanup(prefix); }
});

test("a symlink at the install path is replaced by a real directory and its target is left untouched", async function () {
  var prefix = makeLive(null);
  var target = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-install-link-target-"));
  try {
    writePackage(target, "working-tree");
    var finalDir = path.join(prefix, "lib", "node_modules", PKG);
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    fs.symlinkSync(target, finalDir);
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.symlinkSync("../lib/node_modules/@clagentic/console/bin/cli.js", binPathOf(prefix));
    await installGlobalAtomically({ spec: "x", prefix: prefix, runNpm: fakeNpm("new") });
    assert.ok(!fs.lstatSync(finalDir).isSymbolicLink(), "the install path is a real directory");
    assert.equal(runningBuild(prefix), "new");
    assert.equal(fs.readFileSync(path.join(finalDir, "bin", "cli.js"), "utf8"), "new");
    assert.equal(fs.readFileSync(path.join(target, "bin", "cli.js"), "utf8"), "working-tree", "the link's former target is unchanged");
    assert.ok(fs.existsSync(path.join(target, "package.json")));
    assert.deepEqual(fs.readdirSync(path.join(prefix, "lib", "node_modules", "@clagentic")), ["console"]);
  } finally { cleanup(prefix); cleanup(target); }
});

test("the package's postinstall runs at the final location and a failure restores the previous build", async function () {
  var prefix = makeLive("old");
  try {
    var seen = null;
    var scripts = { scripts: { postinstall: "node scripts/postinstall.js" } };
    await installGlobalAtomically({
      spec: "x", prefix: prefix, runNpm: fakeNpm("new", scripts),
      runScript: async function (command, o) { seen = { command: command, cwd: o.cwd, global: o.env.npm_config_global, prefix: o.env.npm_config_prefix }; },
    });
    assert.deepEqual(seen, {
      command: "node scripts/postinstall.js",
      cwd: path.join(prefix, "lib", "node_modules", PKG),
      global: "true",
      prefix: prefix,
    });
    assert.equal(runningBuild(prefix), "new");

    await assert.rejects(installGlobalAtomically({
      spec: "x", prefix: prefix, runNpm: fakeNpm("newer", scripts),
      runScript: async function () { throw new Error("script exited with status 1"); },
    }), /postinstall failed, the previous build was kept/);
    assert.equal(runningBuild(prefix), "new", "the build before the failed install is still the one running");
    assert.deepEqual(fs.readdirSync(path.join(prefix, "lib", "node_modules", "@clagentic")), ["console"]);
  } finally { cleanup(prefix); }
});

test("a failure inside the postinstall undo swap keeps the previous build on disk and the bin runnable", async function () {
  var prefix = makeLive("old");
  try {
    var scripts = { scripts: { postinstall: "node scripts/postinstall.js" } };
    var failing = Object.assign({}, fs, {
      // Fails the undo swap's move of the failed new build out of the way.
      renameSync: function (from, to) {
        if (String(to).indexOf(".retired-") !== -1 && String(to).endsWith("-undo")) throw new Error("injected rename failure");
        return fs.renameSync(from, to);
      },
    });
    await assert.rejects(installGlobalAtomically({
      spec: "x", prefix: prefix, fs: failing, runNpm: fakeNpm("new", scripts),
      runScript: async function () { throw new Error("script exited with status 1"); },
    }), /restoring the previous build failed/);
    assert.ok(runningBuild(prefix).length > 0, "the bin resolves to a runnable entry");
    var scopeDir = path.join(prefix, "lib", "node_modules", "@clagentic");
    var survivors = fs.readdirSync(scopeDir).filter(function (n) {
      return fs.existsSync(path.join(scopeDir, n, "bin", "cli.js")) && fs.readFileSync(path.join(scopeDir, n, "bin", "cli.js"), "utf8") === "old";
    });
    assert.equal(survivors.length, 1, "the previous build is still on disk");
  } finally { cleanup(prefix); }
});

test("a bin repoint that fails twice during the undo names where the previous build really is and carries the rollback failure", async function () {
  var prefix = makeLive("old");
  try {
    var scripts = { scripts: { postinstall: "node scripts/postinstall.js" } };
    var undoBinRenames = 0;
    var failing = Object.assign({}, fs, {
      // The first undo repoint passes; the repoint after the failed step and the
      // rollback's repoint both fail, as an unwritable bin directory would.
      renameSync: function (from, to) {
        if (String(from).endsWith("-undo.tmp")) {
          undoBinRenames++;
          if (undoBinRenames > 1) throw new Error("injected bin failure " + undoBinRenames);
        }
        return fs.renameSync(from, to);
      },
    });
    var thrown = null;
    try {
      await installGlobalAtomically({
        spec: "x", prefix: prefix, fs: failing, runNpm: fakeNpm("new", scripts),
        runScript: async function () { throw new Error("script exited with status 1"); },
      });
    } catch (err) { thrown = err; }
    assert.ok(thrown, "the install fails");
    var scopeDir = path.join(prefix, "lib", "node_modules", "@clagentic");
    var keptAt = /the previous build is kept at (\S+)$/.exec(thrown.message);
    assert.ok(keptAt, "the error names where the previous build is kept");
    assert.equal(fs.readFileSync(path.join(keptAt[1], "bin", "cli.js"), "utf8"), "old", "that path holds the previous build");
    assert.equal(path.dirname(keptAt[1]), scopeDir);
    assert.match(thrown.message, /rollback also failed \(injected bin failure 3\)/);
    assert.equal(thrown.cause.message, "injected bin failure 3");
    assert.equal(runningBuild(prefix).length > 0, true, "the bin still resolves");
  } finally { cleanup(prefix); }
});

test("the staging npm install is pointed at the real global npmrc for the target prefix, unless the caller names one", async function () {
  var prefix = makeLive("old");
  try {
    var seen = [];
    var spy = function (tag) {
      var inner = fakeNpm(tag);
      return async function (args, o) { seen.push(o.env.npm_config_globalconfig); return inner(args, o); };
    };
    await installGlobalAtomically({ spec: "x", prefix: prefix, env: {}, runNpm: spy("new") });
    assert.equal(seen[0], path.join(prefix, "etc", "npmrc"), "not <stageRoot>/etc/npmrc");
    await installGlobalAtomically({ spec: "x", prefix: prefix, env: { npm_config_globalconfig: "/caller/npmrc" }, runNpm: spy("newer") });
    assert.equal(seen[1], "/caller/npmrc", "a globalconfig the caller set is kept");
  } finally { cleanup(prefix); }
});

test("a main-path swap failure with a failed rollback names where the previous build is and carries the rollback failure", async function () {
  var prefix = makeLive("old");
  try {
    var binRenames = 0;
    var failing = Object.assign({}, fs, {
      // The bin repoint after the old build moves aside fails, and so does the
      // move back, leaving the previous build at the dotted retired name.
      renameSync: function (from, to) {
        if (String(from).endsWith(".tmp")) {
          binRenames++;
          if (binRenames === 2) throw new Error("injected bin failure");
        }
        if (String(from).indexOf(".retired-") !== -1 && String(to).endsWith("console")) throw new Error("injected move-back failure");
        return fs.renameSync(from, to);
      },
    });
    var thrown = null;
    try {
      await installGlobalAtomically({ spec: "x", prefix: prefix, fs: failing, runNpm: fakeNpm("new") });
    } catch (err) { thrown = err; }
    assert.ok(thrown, "the install fails");
    var keptAt = /the previous build is kept at (\S+)$/.exec(thrown.message);
    assert.ok(keptAt, "the error names where the previous build is");
    assert.match(path.basename(keptAt[1]), /\.retired-/);
    assert.equal(fs.readFileSync(path.join(keptAt[1], "bin", "cli.js"), "utf8"), "old", "that path holds the previous build");
    assert.match(thrown.message, /rollback also failed \(injected move-back failure\)/);
    assert.equal(thrown.cause.message, "injected move-back failure");
  } finally { cleanup(prefix); }
});

test("install:local-test: a build already installed with identical files still skips the install",async function () {
  var installs = 0;
  var outcome = await installLocalTest.main({
    argv: ["node", "install-local-test.js"],
    shouldSkip: function () {
      return installLocalTest.shouldSkipInstall(function () {
        return { headSha: "abc", installedSha: "abc", repoHash: "h1", installedHash: "h1" };
      });
    },
    install: async function () { installs++; },
  });
  assert.equal(outcome, "skipped");
  assert.equal(installs, 0);
});
