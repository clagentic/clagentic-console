"use strict";

// Vendor CLI updates: the auto-update decision, the single-flight runner, turn
// safety, the record, and the status surface. A fake `claude` executable (a
// small shell script in a temp dir) stands in for the vendor; nothing here runs
// a real Claude Code.

var test = require("node:test");
var assert = require("node:assert");
var fs = require("fs");
var os = require("os");
var path = require("path");

var updates = require("../lib/yoke/vendor-cli-update");
var offer = require("../lib/build-update-offer");
var registryMessage = require("../lib/vendor-registry-message");
var claudeBinary = require("../lib/yoke/claude-binary");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
  return { dir: dir, bin: bin };
}

function updateCalls(fake) {
  var file = path.join(fake.dir, "argv.log");
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, "utf8").split("\n").filter(function (l) { return l.trim() === "update"; }).length;
}

function makeUpdater(fake, extra) {
  var home = tmp("vcu-home-");
  var recordFile = path.join(tmp("vcu-rec-"), "vendor-updates.jsonl");
  var logs = [];
  var updater = updates.createVendorUpdater(Object.assign({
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

// The decision matrix: each row is a home with the given files and env.
var DECISIONS = [
  { name: "no setting anywhere: on", enabled: true },
  { name: "DISABLE_UPDATES in env", env: { DISABLE_UPDATES: "1" }, enabled: false, reasonName: "DISABLE_UPDATES", source: "env" },
  { name: "DISABLE_AUTOUPDATER in env", env: { DISABLE_AUTOUPDATER: "1" }, enabled: false, reasonName: "DISABLE_AUTOUPDATER", source: "env" },
  { name: "DISABLE_AUTOUPDATER in settings env block", settings: { env: { DISABLE_AUTOUPDATER: "1" } }, enabled: false, reasonName: "DISABLE_AUTOUPDATER", source: "settings" },
  { name: "autoUpdates false", config: { autoUpdates: false }, enabled: false, reasonName: "autoUpdates", source: "config" },
  { name: "autoUpdates false, native but not protected", config: { autoUpdates: false, installMethod: "native" }, enabled: false, reasonName: "autoUpdates", source: "config" },
  { name: "autoUpdates false, native and protected: vendor still updates", config: { autoUpdates: false, installMethod: "native", autoUpdatesProtectedForNative: true }, enabled: true },
  { name: "autoUpdates true: on", config: { autoUpdates: true }, enabled: true },
  { name: "unrelated settings env block: on", settings: { env: { FOO: "1" } }, enabled: true },
];

DECISIONS.forEach(function (row) {
  test("auto-update decision: " + row.name, function () {
    var home = tmp("vcu-dec-");
    if (row.settings) {
      fs.mkdirSync(path.join(home, ".claude"));
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify(row.settings));
    }
    if (row.config) fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify(row.config));
    var d = updates.readAutoUpdateDecision({ env: row.env || {}, home: home });
    assert.strictEqual(d.enabled, row.enabled);
    if (!row.enabled) {
      assert.strictEqual(d.reason.name, row.reasonName);
      assert.strictEqual(d.reason.source, row.source);
    } else {
      assert.strictEqual(d.reason, null);
    }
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

test("AC1/AC5/AC7: concurrent triggers run `update` once, without a shell, and record old and new version", async function () {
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
});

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

test("AC2/AC3: off sources run nothing and report why; native-protected runs", async function () {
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
  fs.writeFileSync(path.join(h2.home, ".claude.json"), JSON.stringify({ autoUpdates: false, installMethod: "native", autoUpdatesProtectedForNative: true }));
  assert.strictEqual((await h2.updater.run("schedule")).outcome, "updated");
  assert.strictEqual(updateCalls(on), 1);
});

test("AC4: no update runs while a session is running a turn; it runs once at the next idle point", async function () {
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

  session.isProcessing = false;
  await sleep(700);
  assert.strictEqual(updateCalls(fake), 1);
  assert.strictEqual(h.updater.status().pending.deferred, false);
  assert.strictEqual(h.updater.status().lastRecord.outcome, "updated");
});

test("AC6: the registry message carries Claude's version, on/off reason and pending state, and Codex's version", async function () {
  var fake = makeFake({});
  var h = makeUpdater(fake, { env: { DISABLE_AUTOUPDATER: "1", PATH: process.env.PATH } });
  await h.updater.run("start");
  updates.setCurrent(h.updater, function () { return { version: "0.150.0", path: "/x/codex" }; });
  try {
    var msg = registryMessage.buildVendorRegistryMessage({ installedVendors: ["claude", "codex"], availableVendors: [] }, null);
    var claude = msg.vendors.find(function (v) { return v.id === "claude"; });
    var codex = msg.vendors.find(function (v) { return v.id === "codex"; });
    assert.strictEqual(claude.update.version, "2.0.0");
    assert.strictEqual(claude.update.updates.enabled, false);
    assert.match(claude.update.updates.reason, /DISABLE_AUTOUPDATER/);
    assert.strictEqual(claude.update.pending.deferred, false);
    assert.strictEqual(codex.update.version, "0.150.0");
    assert.strictEqual(codex.update.pending, null);
    // Another OS identity is shown no update state: it was not what was read.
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
