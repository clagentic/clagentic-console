"use strict";

// The daemon runs from a per-build copy of the installed package, so an install
// under it changes nothing it loads or serves until it restarts.
//
// Unit rows cover materialise / prune / the degraded start; the integration
// test goes through the real entry point (`bin/cli.js daemon`, as the service
// unit runs it) over a throwaway install and installs a different build under
// the running daemon with the same file replacement `npm install -g` does.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var releaseDir = require("../lib/release-dir");
var { bootDaemon, waitForExit, signalPid, httpRequest } = require("./fixtures/daemon-harness");
var { makeInstall } = require("./fixtures/install-fixture");
var { sendIPCCommand } = require("../lib/ipc");

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "release-dir-"));
}

// A package shaped like a global install: lib/, bin/, package.json, one
// dependency and a relative link of the kind node_modules/.bin holds.
function makePackage(sha) {
  var root = path.join(tmp(), "pkg");
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"));
  fs.mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", ".bin"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", files: ["bin/", "lib/"] }));
  fs.writeFileSync(path.join(root, "lib", "daemon.js"), "// daemon\n");
  fs.writeFileSync(path.join(root, "lib", "build-sha.json"), JSON.stringify({ sha: sha }));
  fs.writeFileSync(path.join(root, "bin", "cli.js"), "// cli\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  fs.symlinkSync("../dep/index.js", path.join(root, "node_modules", ".bin", "dep"));
  return root;
}

function releasesIn(consoleDir) {
  var root = releaseDir.releasesRootOf(consoleDir);
  return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

var SHA_A = "a".repeat(40);
var SHA_B = "b".repeat(40);
var SHA_C = "c".repeat(40);

// Each row builds a package and a release root, runs `act`, and `check`s what is left.
var TABLE = [
  { name: "materialise copies the package whole, keeps relative links relative, marks it complete",
    run: function (pkg, root) {
      var r = releaseDir.materialise({ packageRoot: pkg, releasesRoot: root });
      assert.equal(r.reused, false);
      assert.equal(path.dirname(r.dir), root);
      assert.ok(fs.existsSync(path.join(r.dir, releaseDir.COMPLETE_MARKER)));
      assert.equal(fs.readFileSync(path.join(r.dir, "lib", "daemon.js"), "utf8"), "// daemon\n");
      assert.equal(fs.readFileSync(path.join(r.dir, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
      assert.equal(fs.readlinkSync(path.join(r.dir, "node_modules", ".bin", "dep")), "../dep/index.js");
      assert.notEqual(fs.statSync(path.join(r.dir, "lib", "daemon.js")).ino, fs.statSync(path.join(pkg, "lib", "daemon.js")).ino);
    } },
  { name: "a complete directory is reused; the same sha with different files gets its own directory",
    run: function (pkg, root) {
      var first = releaseDir.materialise({ packageRoot: pkg, releasesRoot: root });
      assert.equal(releaseDir.materialise({ packageRoot: pkg, releasesRoot: root }).dir, first.dir);
      fs.writeFileSync(path.join(pkg, "lib", "daemon.js"), "// daemon, rebuilt\n");
      var second = releaseDir.materialise({ packageRoot: pkg, releasesRoot: root });
      assert.notEqual(second.dir, first.dir);
      assert.equal(path.basename(second.dir).split("-")[0], path.basename(first.dir).split("-")[0], "same sha prefix");
      assert.equal(fs.readFileSync(path.join(first.dir, "lib", "daemon.js"), "utf8"), "// daemon\n", "the first copy is untouched");
    } },
  { name: "a directory without the complete marker is replaced, never run from",
    run: function (pkg, root) {
      var first = releaseDir.materialise({ packageRoot: pkg, releasesRoot: root });
      fs.rmSync(path.join(first.dir, releaseDir.COMPLETE_MARKER));
      fs.writeFileSync(path.join(first.dir, "lib", "daemon.js"), "// half written\n");
      var again = releaseDir.materialise({ packageRoot: pkg, releasesRoot: root });
      assert.equal(again.dir, first.dir);
      assert.equal(again.reused, false);
      assert.equal(fs.readFileSync(path.join(again.dir, "lib", "daemon.js"), "utf8"), "// daemon\n");
    } },
  { name: "a failed copy throws and leaves no directory behind",
    run: function (pkg, root) {
      var failing = Object.assign({}, fs, { cpSync: function () { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } });
      assert.throws(function () { releaseDir.materialise({ packageRoot: pkg, releasesRoot: root, fs: failing }); }, /disk full/);
      assert.deepEqual(fs.readdirSync(root), []);
    } },
  { name: "a change outside lib/ and bin/ during the copy never yields a complete release",
    run: function (pkg, root) {
      var changes = 0;
      var racing = Object.assign({}, fs, {
        cpSync: function (src, dest, opts) {
          // An install landing while node_modules is copied: the copy takes the new file.
          if (path.basename(src) === "node_modules") {
            fs.writeFileSync(path.join(src, "dep", "index.js"), "module.exports = 1;" + " ".repeat(++changes) + "\n");
          }
          return fs.cpSync(src, dest, opts);
        },
      });
      assert.throws(function () { releaseDir.materialise({ packageRoot: pkg, releasesRoot: root, fs: racing }); }, /changed while they were being copied/);
      assert.deepEqual(fs.readdirSync(root), [], "no release directory, complete or not, is left");
    } },
  { name: "prune keeps the running directory and the one before it, drops older, partial and stale temporary ones",
    run: function (pkg, root) {
      fs.mkdirSync(root, { recursive: true });
      var now = Date.now();
      function release(name, ageMs, complete) {
        var dir = path.join(root, name);
        fs.mkdirSync(dir);
        if (complete) {
          var marker = path.join(dir, releaseDir.COMPLETE_MARKER);
          fs.writeFileSync(marker, name);
          fs.utimesSync(marker, new Date(now - ageMs), new Date(now - ageMs));
        }
        return dir;
      }
      release("oldest", 3000, true);
      release("previous", 2000, true);
      var running = release("running", 1000, true);
      release("partial", 500, false);
      var staleTmp = release(".tmp-old", 0, false);
      fs.utimesSync(staleTmp, new Date(now - 2 * 3600 * 1000), new Date(now - 2 * 3600 * 1000));
      release(".tmp-fresh", 0, false);
      var result = releaseDir.prune({ releasesRoot: root, keepDir: running, now: now });
      assert.deepEqual(fs.readdirSync(root).sort(), [".tmp-fresh", "previous", "running"]);
      assert.deepEqual(result.failed, []);
    } },
  { name: "a release a live process runs from survives a prune with two newer releases; a reused pid or a gone owner does not hold one",
    run: function (pkg, root) {
      fs.mkdirSync(root, { recursive: true });
      var now = Date.now();
      function release(name, ageMs) {
        var dir = path.join(root, name);
        fs.mkdirSync(dir);
        var marker = path.join(dir, releaseDir.COMPLETE_MARKER);
        fs.writeFileSync(marker, name);
        fs.utimesSync(marker, new Date(now - ageMs), new Date(now - ageMs));
        return dir;
      }
      var held = release("held", 5000);
      releaseDir.recordOwner(held); // this test process is the live owner
      var reused = release("reused-pid", 4000);
      fs.writeFileSync(path.join(reused, ".owner-" + process.pid), JSON.stringify({ pid: process.pid, startTime: "1" }));
      var gone = release("gone-owner", 3000);
      fs.writeFileSync(path.join(gone, ".owner-999999999"), JSON.stringify({ pid: 999999999, startTime: "1" }));
      release("previous", 2000);
      var running = release("running", 1000);
      releaseDir.prune({ releasesRoot: root, keepDir: running, now: now });
      var left = fs.readdirSync(root).sort();
      // The start-time check needs /proc; elsewhere a live pid holds its release (the safe error).
      var expected = fs.existsSync("/proc/self/stat") ? ["held", "previous", "running"] : ["held", "previous", "reused-pid", "running"];
      assert.deepEqual(left, expected);
    } },
  { name: "a garbage owner record past the grace period does not keep its release; a young one does; stale temporary owner files are removed",
    run: function (pkg, root) {
      fs.mkdirSync(root, { recursive: true });
      var now = Date.now();
      function release(name, ageMs) {
        var dir = path.join(root, name);
        fs.mkdirSync(dir);
        var marker = path.join(dir, releaseDir.COMPLETE_MARKER);
        fs.writeFileSync(marker, name);
        fs.utimesSync(marker, new Date(now - ageMs), new Date(now - ageMs));
        return dir;
      }
      function writeAged(file, content, ageMs) {
        fs.writeFileSync(file, content);
        fs.utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
      }
      writeAged(path.join(release("garbled-old", 5000), ".owner-1"), "{\"pid\":", 10 * 60 * 1000);
      writeAged(path.join(release("garbled-young", 4000), ".owner-2"), "not json", 1000);
      release("previous", 2000);
      var running = release("running", 1000);
      writeAged(path.join(running, ".ownertmp-1-aa"), "{", 10 * 60 * 1000);
      releaseDir.prune({ releasesRoot: root, keepDir: running, now: now });
      assert.deepEqual(fs.readdirSync(root).sort(), ["garbled-young", "previous", "running"]);
      assert.deepEqual(fs.readdirSync(running).filter(function (n) { return n.indexOf(".ownertmp-") === 0; }), []);
      // The record a process writes is renamed into place: no temporary name is left behind.
      releaseDir.recordOwner(running);
      assert.deepEqual(fs.readdirSync(running).filter(function (n) { return n.indexOf(".owner") === 0; }), [".owner-" + process.pid]);
    } },
  { name: "an unwritable release root degrades to the installed package and logs one line saying so",
    run: function (pkg, root, home) {
      var blocker = path.join(home, "console-is-a-file");
      fs.writeFileSync(blocker, "");
      var lines = [];
      var launch = releaseDir.resolveDaemonLaunch({ packageRoot: pkg, consoleDir: blocker, log: function (l) { lines.push(l); } });
      assert.equal(launch.script, path.join(pkg, "lib", "daemon.js"));
      assert.equal(launch.installedRoot, null);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /an install will affect this process until it restarts/);
    } },
  { name: "a start says once, before the first file is copied, that it is copying, also when it tries twice; a start that reuses the copy says nothing",
    run: function (pkg, root, home) {
      var lines = [];
      var linesAtCopy = [];
      var flaky = Object.assign({}, fs, {
        cpSync: function (src, dest, opts) {
          linesAtCopy.push(lines.length);
          if (linesAtCopy.length === 1) throw Object.assign(new Error("transient"), { code: "EIO" });
          return fs.cpSync(src, dest, opts);
        },
      });
      function launch(fsx) {
        return releaseDir.resolveDaemonLaunch({ packageRoot: pkg, consoleDir: home, fs: fsx, log: function (l) { lines.push(l); } });
      }
      var first = launch(flaky);
      assert.ok(first.releaseDir, lines.join("\n"));
      assert.equal(linesAtCopy[0], 1, "the line is out before the first file is copied");
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0], /Clagentic: Console is copying the installed build/);
      lines.length = 0;
      assert.equal(launch(fs).releaseDir, first.releaseDir);
      assert.deepEqual(lines, []);
    } },
  { name: "a prepared launch runs from the release directory and hands the daemon the installed package",
    run: function (pkg, root, home) {
      var launch = releaseDir.resolveDaemonLaunch({ packageRoot: pkg, consoleDir: home });
      assert.equal(path.dirname(path.dirname(launch.script)), launch.releaseDir);
      assert.equal(path.dirname(launch.releaseDir), path.join(home, "releases"));
      assert.equal(launch.installedRoot, pkg);
      assert.equal(releaseDir.withLaunchEnv({ X: "1" }, launch)[releaseDir.INSTALLED_ROOT_ENV], pkg);
      var direct = { installedRoot: null };
      assert.equal(releaseDir.INSTALLED_ROOT_ENV in releaseDir.withLaunchEnv({ [releaseDir.INSTALLED_ROOT_ENV]: "/stale" }, direct), false);
    } },
];

TABLE.forEach(function (row) {
  test("release-dir: " + row.name, function (t) {
    var pkg = makePackage(SHA_A);
    var home = tmp();
    t.after(function () {
      fs.rmSync(path.dirname(pkg), { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    });
    row.run(pkg, path.join(home, "releases"), home);
  });
});

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function status(d) { return sendIPCCommand(d.sock, { cmd: "get_build_status" }); }

async function stopDaemon(d) {
  signalPid(d.proc.pid, "SIGTERM");
  await waitForExit(d.proc, 30000);
  await d.waitForJournalEnd(); // an offset taken next must sit after everything the old process logged
}

test("daemon from `bin/cli.js daemon`: an install under it changes nothing it serves or loads until a restart; the restart runs the new build and old releases are pruned", { timeout: 300000 }, async function () {
  var inst = makeInstall(SHA_A);
  var d = await bootDaemon({
    script: inst.cliScript,
    args: ["daemon"],
    env: { CLAGENTIC_CONSOLE_BUILD_CHECK_MS: "300" },
    readyMs: 90000,
  });
  try {
    assert.match(d.journal(), /Running from release directory/);
    assert.equal(releasesIn(d.consoleDir).length, 1);

    var a = await status(d);
    assert.equal(a.loadedBuildSha, SHA_A);
    assert.equal(a.state, "adopted", JSON.stringify(a));
    var cssA = (await httpRequest({ hostname: "127.0.0.1", port: d.port, path: "/style.css", method: "GET" })).body;
    assert.doesNotMatch(cssA, /BUILD-MARKER/);

    // Build B lands over the install, the way npm replaces the files.
    inst.installBuild(SHA_B, "marker-b");
    await sleep(1500);

    var cssAfterInstall = await httpRequest({ hostname: "127.0.0.1", port: d.port, path: "/style.css", method: "GET" });
    assert.equal(cssAfterInstall.status, 200);
    assert.equal(cssAfterInstall.body, cssA, "the page's stylesheet is still build A's, byte for byte");
    var firstList = await sendIPCCommand(d.sock, { cmd: "settings_list" }); // first load of a lazily required module
    assert.equal(firstList.ok, true, JSON.stringify(firstList));
    // The journal is a separate pipe from the reply: absence counts only once the request was logged.
    await d.waitForJournal(/IPC: settings_list/);
    await d.journalBarrier(); // a line the handler logs after its first one is in the journal too
    assert.doesNotMatch(d.journal(), /BUILD-MARKER-LAZY/, "a module required after the install came from build A");

    // The stale state is reported truthfully: installed B, loaded A.
    var stale = await status(d);
    assert.equal(stale.state, "stale", JSON.stringify(stale));
    assert.equal(stale.loadedBuildSha, SHA_A);
    assert.equal(stale.installedBuildSha, SHA_B);
    assert.equal(d.proc.exitCode, null, "an install restarts nothing");

    // The restart runs the installed build.
    await stopDaemon(d);
    var before = d.journal().length;
    await d.respawn(inst.cliScript, 90000);
    var b = await status(d);
    assert.equal(b.loadedBuildSha, SHA_B);
    assert.equal(b.installedBuildSha, SHA_B);
    assert.equal(b.state, "adopted", JSON.stringify(b));
    var cssB = (await httpRequest({ hostname: "127.0.0.1", port: d.port, path: "/style.css", method: "GET" })).body;
    assert.match(cssB, /BUILD-MARKER marker-b/);
    var secondList = await sendIPCCommand(d.sock, { cmd: "settings_list" });
    assert.equal(secondList.ok, true, JSON.stringify(secondList));
    await d.waitForJournal(/IPC: settings_list/, { from: before });
    await d.waitForJournal(/BUILD-MARKER-LAZY marker-b/, { from: before });
    assert.match(d.journal().slice(before), /BUILD-MARKER marker-b/);
    assert.match(d.journal().slice(before), /BUILD-MARKER-LAZY marker-b/);
    assert.equal(releasesIn(d.consoleDir).length, 2);

    // A third build: the release of A (older than the running one and the one before it) goes.
    inst.installBuild(SHA_C, "marker-c");
    await stopDaemon(d);
    await d.respawn(inst.cliScript, 90000);
    var c = await status(d);
    assert.equal(c.loadedBuildSha, SHA_C);
    var kept = releasesIn(d.consoleDir).map(function (n) { return n.split("-")[0]; });
    assert.deepEqual(kept, [SHA_B.slice(0, 12), SHA_C.slice(0, 12)]);
  } finally {
    await d.cleanup();
    inst.cleanup();
  }
});

// The installed-root handoff, from both sides: the test process itself carries
// the variable (as every process under a console daemon does), and a daemon
// handed it must keep it to itself.
var HANDOFF_ROWS = [
  { name: "a variable inherited from the test process does not point the fixture daemon at another install",
    run: async function (inst, other) {
      var saved = process.env[releaseDir.INSTALLED_ROOT_ENV];
      process.env[releaseDir.INSTALLED_ROOT_ENV] = other.root;
      try {
        var d = await bootDaemon({ script: inst.daemonScript });
      } finally {
        if (saved === undefined) delete process.env[releaseDir.INSTALLED_ROOT_ENV]; else process.env[releaseDir.INSTALLED_ROOT_ENV] = saved;
      }
      try {
        var s = await status(d);
        assert.equal(s.installedBuildSha, SHA_A, JSON.stringify(s));
      } finally {
        await d.cleanup();
      }
    } },
  { name: "a daemon handed the installed root compares against it and a process it spawns does not inherit it",
    run: async function (inst, other) {
      // Run by the real daemon after it has started: what any child it spawns from process.env would carry.
      fs.appendFileSync(inst.daemonScript, "\nrequire('child_process').execFile(process.execPath, ['-p', \"'" +
        releaseDir.INSTALLED_ROOT_ENV + "' in process.env\"], function (e, out) { console.log('[probe] child-has-installed-root ' + (e ? 'error' : out.trim())); });\n");
      var d = await bootDaemon({ script: inst.daemonScript, env: { [releaseDir.INSTALLED_ROOT_ENV]: other.root } });
      try {
        var s = await status(d);
        assert.equal(s.installedBuildSha, SHA_B, "the daemon itself still compares against the root it was handed: " + JSON.stringify(s));
        await d.waitForJournal(/\[probe\] child-has-installed-root/);
        assert.match(d.journal(), /\[probe\] child-has-installed-root false/);
      } finally {
        await d.cleanup();
      }
    } },
];

HANDOFF_ROWS.forEach(function (row) {
  test("installed-root handoff: " + row.name, { timeout: 60000 }, async function () {
    var inst = makeInstall(SHA_A);
    var other = makeInstall(SHA_B);
    try {
      await row.run(inst, other);
    } finally {
      inst.cleanup();
      other.cleanup();
    }
  });
});
