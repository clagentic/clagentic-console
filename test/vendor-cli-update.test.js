"use strict";

// Vendor CLI updates: the auto-update decision, the single-flight runner, turn
// safety, the record, the per-account service and the status surface. A fake
// `claude` executable (a small shell script in a temp dir) stands in for the
// vendor; nothing here runs a real Claude Code.

var test = require("node:test");
var assert = require("node:assert");
var fs = require("fs");
var os = require("os");
var path = require("path");
var childProcess = require("child_process");

var updates = require("../lib/yoke/vendor-cli-update");
var offer = require("../lib/build-update-offer");
var registryMessage = require("../lib/vendor-registry-message");
var claudeBinary = require("../lib/yoke/claude-binary");
var serviceMod = require("../lib/vendor-update-service");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Every fake, in the order made, with what the in-process version reads returned
// for it and how its `update` child ended.
var fakes = [];
var fakesByBin = new Map();

// The fake lives in a directory whose name holds shell metacharacters: the
// update only runs when the path reaches the OS without a shell.
function makeFake(opts) {
  var dir = path.join(tmp("vcu-"), "fake dir $(touch pwned);x");
  fs.mkdirSync(dir);
  var bin = path.join(dir, "claude");
  fs.writeFileSync(bin, [
    "#!/bin/sh",
    'd="$(dirname "$0")"',
    'echo "$@" >> "$d/argv.log"',
    'case "$1" in',
    '  --version) cat "$d/version" ;;',
    "  update)",
    '    sleep 0.3',
    '    if [ -f "$d/fail" ]; then echo "network down" >&2; exit 1; fi',
    '    cp "$d/next-version" "$d/version" ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "version"), (opts.version || "2.0.0") + " (Claude Code)\n");
  fs.writeFileSync(path.join(dir, "next-version"), (opts.next || "2.0.1") + " (Claude Code)\n");
  var fake = { dir: dir, bin: bin, reads: [], update: null };
  fakes.push(fake);
  fakesByBin.set(bin, fake);
  return fake;
}

function fileState(file) {
  try {
    var st = fs.statSync(file);
    return JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, hex: fs.readFileSync(file).toString("hex") });
  } catch (e) {
    return "unreadable: " + e.message;
  }
}

function describeFake(fake) {
  var lines = fake.reads.map(function (r, i) {
    return "read " + (i + 1) + ": length " + r.text.length + ", json " + JSON.stringify(r.text) +
      ", hex " + Buffer.from(r.text, "utf8").toString("hex") + (r.failed ? " (failure given by the row)" : "");
  });
  ["version", "next-version", "argv.log"].forEach(function (name) {
    lines.push(name + ": " + fileState(path.join(fake.dir, name)));
  });
  var u = fake.update;
  lines.push("update child: " + (u ? JSON.stringify({
    error: u.error && { message: u.error.message, code: u.error.code, signal: u.error.signal, killed: u.error.killed },
    stdout: u.stdout,
    stderr: u.stderr,
  }) : "no end seen"));
  return lines.join("\n");
}

// Wraps a test body that reads a version after the fake's `update`: when the
// body fails, the failure also shows, per fake it made (newest first), the text
// each version read returned, its length, what the files hold then, and what
// the version file holds one second later.
function showingReads(body) {
  return async function () {
    var from = fakes.length;
    try {
      await body();
    } catch (e) {
      var made = fakes.slice(from).reverse();
      var shown = made.map(describeFake);
      await sleep(1000);
      var report = made.map(function (fake, i) {
        return "stand-in " + (made.length - i) + "\n" + shown[i] + "\nversion 1 s later: " + fileState(path.join(fake.dir, "version"));
      });
      throw new Error([e.message].concat(report).join("\n"), { cause: e });
    }
  };
}

function updateCalls(fake) {
  var file = path.join(fake.dir, "argv.log");
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").split("\n").filter(function (l) { return l.trim() === "update"; }).length;
}

// `--version` is answered in-process from the fake's version file, so no row's
// outcome depends on a child finishing inside the updater's version-read timeout
// on a loaded host. `update` still runs the real fake. failReads maps the
// 1-based `--version` call number to the error that call reports.
function stubVersionReads(failReads) {
  var reads = 0;
  return function (command, args, options, cb) {
    var fake = fakesByBin.get(command);
    if (args[0] !== "--version") {
      return childProcess.execFile(command, args, options, function (err, stdout, stderr) {
        if (fake) fake.update = { error: err, stdout: stdout, stderr: stderr };
        cb(err, stdout, stderr);
      });
    }
    var failure = failReads && failReads[++reads];
    var text = failure ? "" : fs.readFileSync(path.join(path.dirname(command), "version"), "utf8");
    if (fake) fake.reads.push({ text: text, failed: !!failure });
    cb(failure || null, text, "");
    return null;
  };
}

function makeUpdater(fake, extra) {
  var home = tmp("vcu-home-");
  var recordFile = path.join(tmp("vcu-rec-"), "vendor-updates.jsonl");
  var logs = [];
  var updater = updates.createVendorUpdater(Object.assign({
    execFile: stubVersionReads(),
    resolveBinary: function () { return fake.bin; },
    isBusy: function () { return false; },
    recordFile: recordFile,
    env: { HOME: home, PATH: process.env.PATH },
    home: home,
    log: function (l) { logs.push(l); },
  }, extra || {}));
  return { updater: updater, recordFile: recordFile, logs: logs, home: home };
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

// The decision matrix. Each row is a fresh home (and a fresh config dir when it
// names one) with the given files and environment.
var DECISIONS = [
  { name: "no setting anywhere: on", enabled: true },
  { name: "DISABLE_UPDATES in env", env: { DISABLE_UPDATES: "1" }, enabled: false, reasonName: "DISABLE_UPDATES", source: "env" },
  { name: "DISABLE_UPDATES word form", env: { DISABLE_UPDATES: "True" }, enabled: false, reasonName: "DISABLE_UPDATES", source: "env" },
  { name: "DISABLE_UPDATES 0 is not set", env: { DISABLE_UPDATES: "0" }, enabled: true },
  { name: "DISABLE_AUTOUPDATER false is not set", env: { DISABLE_AUTOUPDATER: "false" }, enabled: true },
  { name: "DISABLE_AUTOUPDATER in env", env: { DISABLE_AUTOUPDATER: "1" }, enabled: false, reasonName: "DISABLE_AUTOUPDATER", source: "env" },
  { name: "nonessential-traffic switch in env: any value", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, enabled: false, reasonName: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", source: "env" },
  { name: "DISABLE_AUTOUPDATER in settings env block", settings: { env: { DISABLE_AUTOUPDATER: "1" } }, enabled: false, reasonName: "DISABLE_AUTOUPDATER", source: "settings" },
  { name: "DISABLE_UPDATES in settings env block", settings: { env: { DISABLE_UPDATES: "1" } }, enabled: false, reasonName: "DISABLE_UPDATES", source: "settings" },
  { name: "autoUpdates false", config: { autoUpdates: false }, enabled: false, reasonName: "autoUpdates", source: "config" },
  { name: "autoUpdates false, native but not protected", config: { autoUpdates: false, installMethod: "native" }, enabled: false, reasonName: "autoUpdates", source: "config" },
  { name: "autoUpdates false, native and protected: vendor still updates", config: { autoUpdates: false, installMethod: "native", autoUpdatesProtectedForNative: true }, enabled: true },
  { name: "autoUpdates true: on", config: { autoUpdates: true }, enabled: true },
  { name: "unrelated settings env block: on", settings: { env: { FOO: "1" } }, enabled: true },
  { name: "CLAUDE_CONFIG_DIR: settings and .claude.json are read from it", configDir: true,
    settings: { env: { DISABLE_AUTOUPDATER: "1" } }, enabled: false, reasonName: "DISABLE_AUTOUPDATER", source: "settings" },
  { name: "CLAUDE_CONFIG_DIR: .claude.json is read from it", configDir: true, config: { autoUpdates: false }, enabled: false, reasonName: "autoUpdates", source: "config" },
  { name: "CLAUDE_CONFIG_DIR set: the home's files do not apply", configDir: true, homeSettings: { env: { DISABLE_AUTOUPDATER: "1" } }, homeConfig: { autoUpdates: false }, enabled: true },
  { name: "relative CLAUDE_CONFIG_DIR is refused, as the vendor does: the home's files apply", relativeDir: true, homeConfig: { autoUpdates: false }, enabled: false, reasonName: "autoUpdates", source: "config", problems: 1 },
];

test("auto-update decision: one table over the precedence matrix", function () {
  DECISIONS.forEach(function (row) {
    var home = tmp("vcu-dec-");
    var env = Object.assign({}, row.env);
    var settingsDir = path.join(home, ".claude");
    var configFile = path.join(home, ".claude.json");
    if (row.configDir) {
      var dir = tmp("vcu-cfg-");
      env.CLAUDE_CONFIG_DIR = dir;
      settingsDir = dir;
      configFile = path.join(dir, ".claude.json");
    }
    if (row.relativeDir) env.CLAUDE_CONFIG_DIR = "relative/dir";
    if (row.settings) writeJson(path.join(settingsDir, "settings.json"), row.settings);
    if (row.config) writeJson(configFile, row.config);
    if (row.homeSettings) writeJson(path.join(home, ".claude", "settings.json"), row.homeSettings);
    if (row.homeConfig) writeJson(path.join(home, ".claude.json"), row.homeConfig);

    var d = updates.readAutoUpdateDecision({ env: env, home: home });
    assert.strictEqual(d.enabled, row.enabled, row.name);
    if (row.enabled) {
      assert.strictEqual(d.reason, null, row.name);
    } else {
      assert.strictEqual(d.reason.name, row.reasonName, row.name);
      assert.strictEqual(d.reason.source, row.source, row.name);
    }
    if (row.problems) assert.strictEqual(d.problems.length, row.problems, row.name);
  });
});

test("an unreadable settings file is reported as a problem, not taken for off", function () {
  var home = tmp("vcu-bad-");
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{not json");
  var d = updates.readAutoUpdateDecision({ env: {}, home: home });
  assert.strictEqual(d.enabled, true);
  assert.strictEqual(d.problems.length, 1);
});

test("AC1/AC5/AC7: concurrent triggers run `update` once, without a shell, and record old and new version", showingReads(async function () {
  var fake = makeFake({ version: "2.0.0", next: "2.0.1" });
  var h = makeUpdater(fake);
  var results = await Promise.all([h.updater.run("start"), h.updater.run("schedule"), h.updater.run("manual")]);
  assert.strictEqual(updateCalls(fake), 1);
  assert.ok(!fs.existsSync(path.join(path.dirname(fake.dir), "pwned")) && !fs.existsSync(path.join(process.cwd(), "pwned")));
  assert.strictEqual(results[0], results[1]);

  var rec = JSON.parse(fs.readFileSync(h.recordFile, "utf8").trim().split("\n").pop());
  assert.strictEqual(rec.vendor, "claude");
  assert.strictEqual(rec.oldVersion, "2.0.0");
  assert.strictEqual(rec.newVersion, "2.0.1");
  assert.strictEqual(rec.outcome, "updated");
  assert.ok(!Number.isNaN(Date.parse(rec.time)));
  assert.ok(h.logs.some(function (l) { return /updated: old 2\.0\.0, new 2\.0.1/.test(l); }));

  // The path the console resolved runs the new build for the next spawn.
  assert.strictEqual(await h.updater.readVersion(fake.bin), "2.0.1");
  assert.strictEqual(h.updater.status().version, "2.0.1");
}));

test("AC5: a failing update is recorded with its reason and the version is unchanged", async function () {
  var fake = makeFake({});
  fs.writeFileSync(path.join(fake.dir, "fail"), "");
  var h = makeUpdater(fake);
  var rec = await h.updater.run("manual");
  assert.strictEqual(rec.outcome, "failed");
  assert.match(rec.reason, /network down/);
  assert.strictEqual(rec.oldVersion, "2.0.0");
  assert.strictEqual(rec.newVersion, "2.0.0");
  assert.strictEqual(updates.readRecords(h.recordFile, 5).length, 1);
});

// A version that cannot be read is never "current": each row drives doRun with
// the given `--version` reads failing (call 1 is the old read, 2 the new one).
var VERSION_READ_ROWS = [
  { name: "old read times out", fail: { 1: Object.assign(new Error("killed"), { killed: true }) }, outcome: "unknown", reason: /old version read failed: timed out after 5000 ms/, oldVersion: null, newVersion: "2.0.1", version: "2.0.1" },
  { name: "new read errors", fail: { 2: new Error("spawn EAGAIN") }, outcome: "unknown", reason: /new version read failed: spawn EAGAIN/, oldVersion: "2.0.0", newVersion: null, version: "2.0.0" },
  { name: "both reads fail", fail: { 1: new Error("a"), 2: new Error("b") }, outcome: "unknown", reason: /old version read failed: a; new version read failed: b/, oldVersion: null, newVersion: null, version: null },
  { name: "update fails and a read fails: the update failure comes first", fail: { 2: new Error("b") }, fakeFails: true, outcome: "failed", reason: /^network down; new version read failed: b/, oldVersion: "2.0.0", newVersion: null, version: "2.0.0" },
];

test("a version that cannot be read is recorded as unknown with its reason, never as current", showingReads(async function () {
  for (var i = 0; i < VERSION_READ_ROWS.length; i++) {
    var row = VERSION_READ_ROWS[i];
    var fake = makeFake({});
    if (row.fakeFails) fs.writeFileSync(path.join(fake.dir, "fail"), "");
    var h = makeUpdater(fake, { execFile: stubVersionReads(row.fail) });
    var rec = await h.updater.run("manual");
    assert.strictEqual(rec.outcome, row.outcome, row.name);
    assert.match(rec.reason, row.reason, row.name);
    assert.strictEqual(rec.oldVersion, row.oldVersion, row.name);
    assert.strictEqual(rec.newVersion, row.newVersion, row.name);
    assert.strictEqual(h.updater.status().version, row.version, row.name);
    assert.ok(h.logs.some(function (l) { return l.indexOf("update " + row.outcome + ":") !== -1; }), row.name);
  }
}));

test("a failure after the stand-in's update shows the text each version read returned", async function () {
  var failing = showingReads(async function () {
    var h = makeUpdater(makeFake({ next: "none" }));
    assert.strictEqual((await h.updater.run("manual")).newVersion, "2.0.1");
  });
  await assert.rejects(failing, function (e) {
    assert.ok(e.message.includes('read 2: length 19, json "none (Claude Code)\\n"'), e.message);
    assert.ok(e.message.includes('read 1: length 20, json "2.0.0 (Claude Code)\\n"'), e.message);
    assert.match(e.message, /^version: .*"hex":"6e6f6e65/m);
    assert.match(e.message, /^next-version: .*"hex":"6e6f6e65/m);
    return true;
  });
});

test("AC2/AC3: off sources run nothing and report why; native-protected runs", showingReads(async function () {
  var off = makeFake({});
  var h = makeUpdater(off, { env: { DISABLE_UPDATES: "1", PATH: process.env.PATH } });
  var rec = await h.updater.run("schedule");
  assert.strictEqual(rec.outcome, "skipped");
  assert.strictEqual(updateCalls(off), 0);
  var st = h.updater.status();
  assert.strictEqual(st.updates.enabled, false);
  assert.match(st.updates.reason, /DISABLE_UPDATES/);

  var on = makeFake({});
  var h2 = makeUpdater(on);
  writeJson(path.join(h2.home, ".claude.json"), { autoUpdates: false, installMethod: "native", autoUpdatesProtectedForNative: true });
  assert.strictEqual((await h2.updater.run("schedule")).outcome, "updated");
  assert.strictEqual(updateCalls(on), 1);
}));

test("AC4: no update runs while a session is running a turn; it runs once at the next idle point", showingReads(async function () {
  var fake = makeFake({});
  var session = { localId: 1, queryInstance: {}, isProcessing: true };
  var projects = [{ slug: "p", sm: { sessions: new Map([[1, session]]) } }];
  var h = makeUpdater(fake, {
    isBusy: function () { return offer.anyTurnActive(projects); },
    idleRetryMs: 25,
  });
  var first = await h.updater.run("schedule");
  assert.strictEqual(first.outcome, "skipped");
  assert.strictEqual(updateCalls(fake), 0);
  assert.strictEqual(h.updater.status().pending.deferred, true);
  await sleep(120);
  assert.strictEqual(updateCalls(fake), 0, "retries while busy do not run the update");
  // The wait is recorded once, not once per retry.
  assert.strictEqual(updates.readRecords(h.recordFile, 0).length, 1);

  // Idle now. The run is awaited, not waited for: it is the idle retry's own
  // in-flight run when that has started, or a fresh run that cancels the retry,
  // so the outcome never depends on how long the update takes.
  session.isProcessing = false;
  var rec = await h.updater.run("manual");
  assert.strictEqual(rec.outcome, "updated");
  assert.strictEqual(updateCalls(fake), 1);
  assert.strictEqual(h.updater.status().pending.deferred, false);
  assert.strictEqual(h.updater.status().lastRecord.outcome, "updated");
}));

test("AC6: the registry message carries Claude's version, on/off reason and pending state, and Codex's version, and no host path", async function () {
  var fake = makeFake({});
  var h = makeUpdater(fake, { env: { DISABLE_AUTOUPDATER: "1", PATH: process.env.PATH } });
  await h.updater.run("start");
  updates.setCurrent({
    statusFor: function (vendorId, account) {
      if (vendorId === "claude" && !account) return h.updater.status();
      if (vendorId === "codex" && !account) return updates.codexStatus(function () { return { version: "0.150.0", path: "/x/codex" }; });
      return null;
    },
  });
  try {
    var msg = registryMessage.buildVendorRegistryMessage({ installedVendors: ["claude", "codex"], availableVendors: [] }, null);
    var claude = msg.vendors.find(function (v) { return v.id === "claude"; });
    var codex = msg.vendors.find(function (v) { return v.id === "codex"; });
    assert.strictEqual(claude.update.version, "2.0.0");
    assert.strictEqual(claude.update.updates.enabled, false);
    assert.match(claude.update.updates.reason, /DISABLE_AUTOUPDATER/);
    assert.deepStrictEqual(claude.update.pending, { deferred: false });
    assert.strictEqual(codex.update.version, "0.150.0");
    assert.strictEqual(codex.update.pending, null);
    // Only the AC6 fields reach the browser: no record file, no record, no account.
    assert.deepStrictEqual(Object.keys(claude.update).sort(), ["pending", "updates", "vendor", "version"]);
    assert.deepStrictEqual(Object.keys(claude.update.updates).sort(), ["enabled", "reason"]);
    assert.ok(!JSON.stringify(msg).includes(h.recordFile));
    // Another OS identity is shown its own account's state, never the daemon's.
    var other = registryMessage.buildVendorRegistryMessage({ installedVendors: [] }, "someone");
    assert.ok(other.vendors.every(function (v) { return v.update === undefined; }));
  } finally {
    updates.setCurrent(null);
  }
});

test("AC7: the Claude adapter and the updater resolve the same binary", function () {
  var fake = makeFake({});
  var prior = process.env.CLAUDE_CODE_PATH;
  process.env.CLAUDE_CODE_PATH = fake.bin;
  try {
    assert.strictEqual(claudeBinary.resolveClaudeBinaryPath(), fake.bin);
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CODE_PATH; else process.env.CLAUDE_CODE_PATH = prior;
  }
});

// A host with no installed claude falls back to the SDK's bundled binary, which
// the resolver does not name. The updater then has nothing to update: it must
// not run `<binary> update` against the bundled one.
test("AC4: with no installed claude the updater finds no binary and runs no update", async function () {
  var home = tmp("vcu-nohost-");
  var fake = makeFake({});
  var h = makeUpdater(fake, {
    resolveBinary: function () {
      return claudeBinary.resolveClaudeBinaryPath({
        env: { HOME: home },
        which: function () { throw new Error("not found"); },
        systemCandidates: [],
      });
    },
  });
  var rec = await h.updater.run("schedule");
  assert.strictEqual(rec.outcome, "skipped");
  assert.match(rec.reason, /binary not found/);
  assert.strictEqual(updateCalls(fake), 0);
});

// Per-user OS isolation: two mapped accounts, each with its own home, install
// and sessions. asUser is the seam: the fake records which account each child
// was started as and hands back the command unchanged, so the fake claude runs.
test("mapped accounts: each account's decision, run, idle gate, record and status are its own", showingReads(async function () {
  var fakeA = makeFake({ version: "2.0.0", next: "2.0.1" });
  var fakeB = makeFake({ version: "2.0.0", next: "2.0.1" });
  var infos = {
    alice: { uid: 1001, gid: 1001, home: tmp("vcu-alice-"), user: "alice", groups: [] },
    bob: { uid: 1002, gid: 1002, home: tmp("vcu-bob-"), user: "bob", groups: [] },
  };
  var bins = { alice: fakeA.bin, bob: fakeB.bin };
  writeJson(path.join(infos.bob.home, ".claude.json"), { autoUpdates: false });
  var startedAs = [];
  var recordFile = path.join(tmp("vcu-svc-"), "vendor-updates.jsonl");
  var sessions = new Map([
    [1, { localId: 1, ownerId: "u-alice", queryInstance: {}, isProcessing: true }],
    [2, { localId: 2, ownerId: "u-bob", queryInstance: {}, isProcessing: false }],
  ]);
  var service = serviceMod.createVendorUpdateService({
    osUsers: function () { return true; },
    linuxUsers: function () { return ["alice", "bob"]; },
    ownerLinuxUser: function (id) { return id === "u-alice" ? "alice" : id === "u-bob" ? "bob" : null; },
    projects: function () { return [{ slug: "p", sm: { sessions: sessions } }]; },
    resolveCodex: function () { return { version: "0.150.0" }; },
    recordFile: recordFile,
    deps: {
      // The daemon's own account must not find the host's real claude.
      resolveClaudeBinaryPath: function () { return null; },
      resolveOsUserInfo: function (name) { return infos[name]; },
      buildUserEnv: function (info) { return { HOME: info.home, PATH: process.env.PATH }; },
      asUser: function (info, command, args, options) {
        startedAs.push(info.user);
        return { command: command, args: args || [], options: options };
      },
      execFileSync: function (command, args) {
        // The lookup runs the claude-binary module as the account; here it
        // answers with that account's install.
        var who = startedAs[startedAs.length - 1];
        assert.strictEqual(args[0], "-e");
        return bins[who];
      },
      execFile: stubVersionReads(),
    },
  });

  // alice has a turn running, bob is idle but has updates off: nothing runs.
  var first = await service.tick("schedule");
  assert.strictEqual(updateCalls(fakeA), 0, "alice's turn gates alice's update");
  assert.strictEqual(updateCalls(fakeB), 0, "bob's own setting is off");
  var byAccount = {};
  first.forEach(function (r) { if (r) byAccount[r.account] = r; });
  assert.match(byAccount.alice.reason, /turn is running/);
  assert.match(byAccount.bob.reason, /updates off/);
  assert.strictEqual(byAccount["null"].outcome, "skipped", "the daemon account has no binary here, so nothing real is run");

  // alice goes idle: only alice's install is updated, as alice.
  sessions.get(1).isProcessing = false;
  var again = await service.tick("schedule");
  var alice = again.filter(function (r) { return r && r.account === "alice"; })[0];
  assert.strictEqual(alice.outcome, "updated");
  assert.strictEqual(updateCalls(fakeA), 1);
  assert.strictEqual(updateCalls(fakeB), 0);
  assert.ok(startedAs.indexOf("alice") !== -1);

  // Records carry the account; each identity is shown its own state only.
  var records = updates.readRecords(recordFile, 0);
  assert.ok(records.every(function (r) { return r.account === "alice" || r.account === "bob" || r.account === null; }));
  assert.strictEqual(service.statusFor("claude", "alice").version, "2.0.1");
  assert.strictEqual(service.statusFor("claude", "bob").updates.enabled, false);
  assert.strictEqual(service.statusFor("codex", "alice"), null, "Codex is not run per account");
  assert.strictEqual(service.statusFor("claude", "mallory"), null);
  assert.strictEqual(service.report().claude.length, 3, "the daemon account and both mapped accounts");
  service.stop();
}));
