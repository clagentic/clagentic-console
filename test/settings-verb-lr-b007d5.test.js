// `clagentic-console settings get|set|list`: the registry, the CLI parsing, the
// daemon IPC (against a spawned daemon, so the real switch cases run), and the
// help and guard wiring. A set must read back from the daemon, a refused value
// must save nothing, and the validator must be the Settings page's.

"use strict";

// First: a home of its own, also when this file is started by hand.
require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");
var net = require("net");
var { spawn, execFile, execFileSync } = require("child_process");

var { sendIPCCommand } = require("../lib/ipc");
var registry = require("../lib/settings-registry");
var { handleSettingsCommand } = require("../lib/settings-ipc");
var { parseSettingsArgs, parseValue } = require("../lib/cli/settings-subcommands");
var promptExpirySettings = require("../lib/prompt-expiry-settings");
var { settingsMessage, readPermissionSettings } = require("../lib/permission-settings");

var ROOT = path.resolve(__dirname, "..");
var DAEMON_SCRIPT = path.join(ROOT, "lib", "daemon.js");
var CLI = path.join(ROOT, "bin", "cli.js");
var KEY = "promptExpiryMinutes";
var WIDTH_KEY = "chatWidth";
var AVATARS_KEY = "sessionListAvatars";
var MEM_KEY = "memAvailableMinMB";
var TPM_KEY = "tokensPerMbHeadroom";
var LITE_KEY = "liteAutoEnroll";
var ORIGIN_KEY = "triggerTurnOrigin";
var REMINDERS_KEY = "promptReminders";
var RETENTION_KEY = "outboundRetentionDays";
var REMINDERS_DEFAULT = { enabled: true, scheduleMinutes: [5, 15, 30], repeatMinutes: 60 };
var RETENTION_REASON = /whole number of days from 0 to 3650/;

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

test("registry: reads the default when unset and a stored value otherwise", function () {
  var entry = registry.findSetting(KEY);
  assert.equal(entry.default, 30);
  assert.equal(entry.read({}), 30);
  assert.equal(entry.read({ promptExpiryMinutes: 10 }), 10);
});

// One table for every registry entry: key, value, accepted, and the reason a
// refusal must give. The chat width rows use the same list the browser and the
// profile use, and no bubble/channel entry.
var PICK_ROWS = [
  [KEY, 10, true],
  [KEY, 0, true],
  [KEY, 35791, true],
  [KEY, -1, false, /whole number of minutes from 0/],
  [KEY, 99999, false, /whole number of minutes from 0/],
  [KEY, 1.5, false, /whole number of minutes from 0/],
  [KEY, "abc", false, /whole number of minutes from 0/],
  [KEY, "10", false, /whole number of minutes from 0/],
  [KEY, undefined, false, /whole number of minutes from 0/],
  [WIDTH_KEY, "compact", true],
  [WIDTH_KEY, "comfortable", true],
  [WIDTH_KEY, "wide", true],
  [WIDTH_KEY, "full", true],
  [WIDTH_KEY, "bubble", false, /compact, comfortable, wide, full/],
  [WIDTH_KEY, "channel", false, /compact, comfortable, wide, full/],
  [WIDTH_KEY, "Wide", false, /compact, comfortable, wide, full/],
  [WIDTH_KEY, "", false, /compact, comfortable, wide, full/],
  [WIDTH_KEY, 820, false, /compact, comfortable, wide, full/],
  [WIDTH_KEY, undefined, false, /compact, comfortable, wide, full/],
  [AVATARS_KEY, true, true],
  [AVATARS_KEY, false, true],
  [AVATARS_KEY, "false", false, /true or false/],
  [AVATARS_KEY, 0, false, /true or false/],
  [AVATARS_KEY, undefined, false, /true or false/],
  [MEM_KEY, 512, true],
  [MEM_KEY, 0, true],
  [MEM_KEY, -1, false, /^Value must be a number >= 0$/],
  [MEM_KEY, 1.5, false, /^Value must be a number >= 0$/],
  [MEM_KEY, "abc", false, /^Value must be a number >= 0$/],
  [MEM_KEY, undefined, false, /^Value must be a number >= 0$/],
  [TPM_KEY, 10, true],
  [TPM_KEY, 500, true],
  [TPM_KEY, 5, false, /^Value must be 10-500$/],
  [TPM_KEY, 501, false, /^Value must be 10-500$/],
  [TPM_KEY, "300abc", false, /^Value must be 10-500$/],
  [LITE_KEY, true, true],
  [LITE_KEY, false, true],
  [LITE_KEY, "true", false, /true or false/],
  [LITE_KEY, 1, false, /true or false/],
  [LITE_KEY, undefined, false, /true or false/],
  [ORIGIN_KEY, "scheduled-trigger", true],
  [ORIGIN_KEY, "peer", true],
  [ORIGIN_KEY, "Peer", false, /scheduled-trigger, peer/],
  [ORIGIN_KEY, "", false, /scheduled-trigger, peer/],
  [ORIGIN_KEY, undefined, false, /scheduled-trigger, peer/],
  [RETENTION_KEY, 0, true],
  [RETENTION_KEY, 30, true],
  [RETENTION_KEY, 3650, true],
  [RETENTION_KEY, 3651, false, RETENTION_REASON],
  [RETENTION_KEY, -1, false, RETENTION_REASON],
  [RETENTION_KEY, 1.5, false, RETENTION_REASON],
  [RETENTION_KEY, "30", false, RETENTION_REASON],
  [RETENTION_KEY, null, false, RETENTION_REASON],
  [RETENTION_KEY, undefined, false, RETENTION_REASON],
];

// promptReminders takes an object, so its accepted rows compare the stored value
// (a field left out is the default, the schedule is put in increasing order) and
// not the value as sent. Each row: the value sent, then the outcome.
var REMINDER_ROWS = [
  [{}, { ok: true, value: REMINDERS_DEFAULT }],
  [{ enabled: false }, { ok: true, value: { enabled: false, scheduleMinutes: [5, 15, 30], repeatMinutes: 60 } }],
  [{ enabled: true, scheduleMinutes: [30, 1.5, 10], repeatMinutes: 1 }, { ok: true, value: { enabled: true, scheduleMinutes: [1.5, 10, 30], repeatMinutes: 1 } }],
  [{ scheduleMinutes: [0.5] }, { ok: false, reason: /scheduleMinutes must be a list of one or more numbers, each at least 1 minute/ }],
  [{ scheduleMinutes: [5, 0] }, { ok: false, reason: /scheduleMinutes must be a list/ }],
  [{ scheduleMinutes: [] }, { ok: false, reason: /scheduleMinutes must be a list/ }],
  [{ scheduleMinutes: "5,15" }, { ok: false, reason: /scheduleMinutes must be a list/ }],
  [{ scheduleMinutes: [5, null] }, { ok: false, reason: /scheduleMinutes must be a list/ }],
  [{ repeatMinutes: 0.9 }, { ok: false, reason: /repeatMinutes must be a number of at least 1 minute/ }],
  [{ repeatMinutes: "60" }, { ok: false, reason: /repeatMinutes must be a number of at least 1 minute/ }],
  [{ enabled: "yes" }, { ok: false, reason: /enabled must be true or false/ }],
  [{ tickSeconds: 1 }, { ok: false, reason: /no field tickSeconds/ }],
  [[5, 15], { ok: false, reason: /must be an object/ }],
  [null, { ok: false, reason: /must be an object/ }],
  ["60", { ok: false, reason: /must be an object/ }],
  [undefined, { ok: false, reason: /must be an object/ }],
];

test("registry: promptReminders pick stores the whole value, fills what is left out and refuses with the shared reason", function () {
  REMINDER_ROWS.forEach(function (row) {
    var label = JSON.stringify(row[0]);
    var picked = registry.findSetting(REMINDERS_KEY).pick(row[0]);
    assert.equal(picked.ok, row[1].ok, label);
    if (row[1].ok) assert.deepEqual(picked.value, row[1].value, label);
    else assert.match(picked.reason, row[1].reason, label);
  });
});

test("registry: promptReminders and outboundRetentionDays read the default when unset, store a change, announce it and remove the key at the default", function () {
  var cfg = {};
  var reminders = registry.findSetting(REMINDERS_KEY);
  var retention = registry.findSetting(RETENTION_KEY);
  assert.deepEqual(reminders.default, REMINDERS_DEFAULT);
  assert.deepEqual(reminders.read(cfg), REMINDERS_DEFAULT);
  assert.equal(retention.default, 30);
  assert.equal(retention.read(cfg), 30);

  var changed = { enabled: false, scheduleMinutes: [2, 4], repeatMinutes: 10 };
  assert.deepEqual(registry.changeKeyedSetting(cfg, REMINDERS_KEY, changed), { ok: true, value: changed });
  assert.deepEqual(cfg.promptReminders, changed);
  assert.deepEqual(reminders.announce(cfg), { type: "prompt_reminders_changed", promptReminders: changed });
  assert.deepEqual(registry.changeKeyedSetting(cfg, RETENTION_KEY, 7), { ok: true, value: 7 });
  assert.equal(cfg.outboundRetentionDays, 7);
  assert.deepEqual(retention.announce(cfg), { type: "outbound_retention_changed", outboundRetentionDays: 7 });

  registry.changeKeyedSetting(cfg, REMINDERS_KEY, {});
  registry.changeKeyedSetting(cfg, RETENTION_KEY, 30);
  assert.deepEqual(cfg, {}, "a value equal to the default removes the key");

  var stale = { promptReminders: { scheduleMinutes: [0] }, outboundRetentionDays: "x" };
  assert.deepEqual(reminders.read(stale), REMINDERS_DEFAULT, "a stored value the sweep would ignore reads as what it runs with");
  assert.equal(retention.read(stale), 30);
});

test("registry: a refused promptReminders or outboundRetentionDays change applies nothing and keeps the value in effect", function () {
  var cfg = { promptReminders: { enabled: false }, outboundRetentionDays: 9 };
  var before = JSON.stringify(cfg);
  var refusedReminders = registry.changeKeyedSetting(cfg, REMINDERS_KEY, { scheduleMinutes: [] });
  assert.equal(refusedReminders.ok, false);
  assert.match(refusedReminders.error, /scheduleMinutes must be a list/);
  assert.deepEqual(refusedReminders.value, { enabled: false, scheduleMinutes: [5, 15, 30], repeatMinutes: 60 });
  var refusedRetention = registry.changeKeyedSetting(cfg, RETENTION_KEY, 4000);
  assert.deepEqual(refusedRetention, { ok: false, error: "outboundRetentionDays must be a whole number of days from 0 to 3650.", value: 9 });
  assert.equal(JSON.stringify(cfg), before);
});

test("the sweep and the ledger read the value the registry stored, with no restart", function () {
  var reminders = require("../lib/prompt-reminders");
  var ledger = require("../lib/outbound-ledger");
  var cfg = {};
  registry.changeKeyedSetting(cfg, REMINDERS_KEY, { enabled: false, scheduleMinutes: [2, 4], repeatMinutes: 10 });
  registry.changeKeyedSetting(cfg, RETENTION_KEY, 0);
  assert.deepEqual(reminders.resolveSchedule(cfg.promptReminders), { enabled: false, offsetsMs: [120000, 240000], repeatMs: 600000 });
  assert.equal(ledger.retentionDaysFrom(cfg.outboundRetentionDays).days, 0);
  registry.changeKeyedSetting(cfg, RETENTION_KEY, 12);
  assert.equal(ledger.retentionDaysFrom(cfg.outboundRetentionDays).days, 12);
});

test("registry: pick accepts a valid value and refuses the rest with the entry's shared reason", function () {
  PICK_ROWS.forEach(function (row) {
    var label = row[0] + " " + JSON.stringify(row[1]);
    var picked = registry.findSetting(row[0]).pick(row[1]);
    assert.equal(picked.ok, row[2], label);
    if (row[2]) assert.equal(picked.value, row[1], label);
    else assert.match(picked.reason, row[3], label);
  });
});

test("registry: apply stores a value and removes the key at the default", function () {
  var entry = registry.findSetting(KEY);
  var cfg = {};
  entry.apply(cfg, 10);
  assert.equal(cfg.promptExpiryMinutes, 10);
  entry.apply(cfg, 30);
  assert.equal("promptExpiryMinutes" in cfg, false);
});

test("registry: an unknown key and inherited names are not settings", function () {
  assert.equal(registry.findSetting("nope"), null);
  assert.equal(registry.findSetting("constructor"), null);
  assert.equal(registry.findSetting("__proto__"), null);
  assert.deepEqual(registry.settingKeys(), [KEY, WIDTH_KEY, AVATARS_KEY, MEM_KEY, TPM_KEY, LITE_KEY, ORIGIN_KEY, REMINDERS_KEY, RETENTION_KEY]);
});

test("registry: triggerTurnOrigin announces the permission settings message and removes the key at the default", function () {
  var entry = registry.findSetting(ORIGIN_KEY);
  var cfg = {};
  assert.deepEqual(registry.changeKeyedSetting(cfg, ORIGIN_KEY, "peer"), { ok: true, value: "peer" });
  assert.equal(cfg.triggerTurnOrigin, "peer");
  assert.deepEqual(entry.announce(cfg), settingsMessage(readPermissionSettings(cfg)));
  assert.equal(entry.announce(cfg).triggerTurnOrigin, "peer");
  registry.changeKeyedSetting(cfg, ORIGIN_KEY, "scheduled-trigger");
  assert.equal("triggerTurnOrigin" in cfg, false);
  assert.deepEqual(entry.announce(cfg), settingsMessage(readPermissionSettings(cfg)));
});

test("registry: the three keyed settings read the default when unset, store as sent and announce the new state", function () {
  [
    [MEM_KEY, 1024, 512, "mem_available_threshold_changed"],
    [TPM_KEY, 240, 300, "tokens_per_mb_headroom_changed"],
    [LITE_KEY, false, true, "daemon_config_changed"],
  ].forEach(function (row) {
    var entry = registry.findSetting(row[0]);
    var cfg = {};
    assert.equal(entry.default, row[1], row[0]);
    assert.equal(entry.read(cfg), row[1], row[0]);
    var change = registry.changeKeyedSetting(cfg, row[0], row[2]);
    assert.deepEqual(change, { ok: true, value: row[2] }, row[0]);
    assert.equal(cfg[row[0]], row[2], row[0]);
    var expected = { type: row[3] };
    expected[row[0]] = row[2];
    assert.deepEqual(entry.announce(cfg), expected, row[0]);
  });
});

test("registry: a refused change through the generic path applies nothing and carries the validator's reason and the unchanged value", function () {
  var cfg = { memAvailableMinMB: 256, tokensPerMbHeadroom: 240, liteAutoEnroll: true };
  var before = JSON.stringify(cfg);
  [
    [MEM_KEY, -5, "Value must be a number >= 0", 256],
    [TPM_KEY, 1000, "Value must be 10-500", 240],
    [LITE_KEY, "yes", "liteAutoEnroll must be true or false.", true],
  ].forEach(function (row) {
    assert.deepEqual(registry.changeKeyedSetting(cfg, row[0], row[1]), { ok: false, error: row[2], value: row[3] }, row[0]);
  });
  assert.equal(JSON.stringify(cfg), before);
  assert.equal(registry.changeKeyedSetting(cfg, KEY, 10).ok, false, "a key with its own hooks is not served by the generic path");
  assert.equal(registry.changeKeyedSetting(cfg, "constructor", 1).ok, false);
});

test("registry: sessionListAvatars defaults on, stores false and removes the key at the default", function () {
  var entry = registry.findSetting(AVATARS_KEY);
  assert.equal(entry.default, true);
  assert.equal(entry.read({}), true);
  assert.equal(entry.read({ sessionListAvatars: "no" }), true, "a stale value is not a boolean");
  var cfg = {};
  entry.apply(cfg, false);
  assert.equal(entry.read(cfg), false);
  entry.apply(cfg, true);
  assert.equal("sessionListAvatars" in cfg, false);
});

test("registry: chatWidth reads the default when unset, stores a step and removes the key at the default", function () {
  var entry = registry.findSetting(WIDTH_KEY);
  assert.equal(entry.default, "comfortable");
  assert.equal(entry.read({}), "comfortable");
  assert.equal(entry.read({ chatWidth: "bubble" }), "comfortable", "a stale value is not a step");
  var cfg = {};
  entry.apply(cfg, "full");
  assert.equal(entry.read(cfg), "full");
  entry.apply(cfg, "comfortable");
  assert.equal("chatWidth" in cfg, false);
  assert.equal(registry.findSetting("chatLayout"), null, "the bubble/channel setting is not offered");
});

test("the registry validator is the Settings page's pickSettingChange, with no second range check", function () {
  var src = fs.readFileSync(path.join(ROOT, "lib", "settings-registry.js"), "utf8");
  assert.match(src, /require\(["']\.\/prompt-expiry-settings["']\)/);
  assert.match(src, /promptExpirySettings\.pickSettingChange\(/);
  assert.doesNotMatch(src, /MAX_MINUTES|isFinite|Math\.floor/);
  var wsSrc = fs.readFileSync(path.join(ROOT, "lib", "project-prompt-expiry-settings.js"), "utf8");
  assert.match(wsSrc, /promptExpirySettings\.pickSettingChange\(/);
  var req = { type: "set_prompt_expiry_settings", promptExpiryMinutes: 99999 };
  assert.equal(registry.findSetting(KEY).pick(99999).reason, promptExpirySettings.pickSettingChange(req).reason);
});

test("daemon: the settings IPC cases route to the shared handler and announce through the page hook", function () {
  var src = fs.readFileSync(DAEMON_SCRIPT, "utf8");
  var start = src.indexOf('case "settings_get"');
  assert.ok(start !== -1);
  var body = src.slice(start, src.indexOf('case "set_project_title"', start));
  assert.match(body, /case "settings_set"/);
  assert.match(body, /case "settings_list"/);
  assert.match(body, /handleSettingsCommand/);
  assert.match(body, /relay\.broadcastAll\(settingsHooks\[key\]\.announce\(\)\)/);
  assert.match(src, /set: serverHooks\.onSetPromptExpirySettings/);
  assert.match(src, /announce: serverHooks\.onGetPromptExpirySettings/);
});

// ---------------------------------------------------------------------------
// IPC handler, with fakes
// ---------------------------------------------------------------------------

function fakeDeps(config) {
  var calls = { set: [], announce: [] };
  return {
    calls: calls,
    registry: registry,
    getConfig: function () { return config; },
    set: function (key, value) {
      calls.set.push([key, value]);
      registry.findSetting(key).apply(config, value);
      return true;
    },
    announce: function (key) { calls.announce.push(key); },
  };
}

test("handler: set stores, announces once and reads back from the live config", function () {
  var deps = fakeDeps({});
  var res = handleSettingsCommand(deps, { cmd: "settings_set", key: KEY, value: 10 });
  assert.deepEqual(res, { ok: true, result: "saved", key: KEY, value: 10, default: 30 });
  assert.deepEqual(deps.calls.set, [[KEY, 10]]);
  assert.deepEqual(deps.calls.announce, [KEY]);
});

test("handler: a refused value stores and announces nothing and shows the live value", function () {
  var deps = fakeDeps({ promptExpiryMinutes: 12 });
  var res = handleSettingsCommand(deps, { cmd: "settings_set", key: KEY, value: -1 });
  assert.equal(res.ok, false);
  assert.equal(res.result, "refused");
  assert.equal(res.value, 12);
  assert.equal(deps.calls.set.length, 0);
  assert.equal(deps.calls.announce.length, 0);
});

test("handler: an unknown key is unknown-key for get and set; list names the keys", function () {
  var deps = fakeDeps({});
  ["settings_get", "settings_set"].forEach(function (cmd) {
    var res = handleSettingsCommand(deps, { cmd: cmd, key: "nope", value: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.result, "unknown-key");
    assert.match(res.reason, /promptExpiryMinutes/);
  });
  var listed = handleSettingsCommand(deps, { cmd: "settings_list" });
  assert.deepEqual(listed, { ok: true, result: "listed", settings: [
    { key: KEY, value: 30, default: 30 },
    { key: WIDTH_KEY, value: "comfortable", default: "comfortable" },
    { key: AVATARS_KEY, value: true, default: true },
    { key: MEM_KEY, value: 1024, default: 1024 },
    { key: TPM_KEY, value: 240, default: 240 },
    { key: LITE_KEY, value: false, default: false },
    { key: ORIGIN_KEY, value: "scheduled-trigger", default: "scheduled-trigger" },
    { key: REMINDERS_KEY, value: REMINDERS_DEFAULT, default: REMINDERS_DEFAULT },
    { key: RETENTION_KEY, value: 30, default: 30 },
  ] });
  assert.equal(deps.calls.set.length, 0);
});

test("handler: a key with no setter is an error, not a silent success", function () {
  var deps = fakeDeps({});
  deps.set = function () { return false; };
  var res = handleSettingsCommand(deps, { cmd: "settings_set", key: KEY, value: 10 });
  assert.equal(res.ok, false);
  assert.equal(res.result, "error");
  assert.equal(deps.calls.announce.length, 0);
});

// ---------------------------------------------------------------------------
// CLI parsing and wiring
// ---------------------------------------------------------------------------

[
  ["10", 10],
  ["true", true],
  ["abc", "abc"],
  ["-1", -1],
  ["\"7\"", "7"],
].forEach(function (row) {
  test("cli: value " + row[0] + " parses to " + JSON.stringify(row[1]), function () {
    assert.deepEqual(parseValue(row[0]), row[1]);
  });
});

test("cli: parses the three subcommands", function () {
  assert.deepEqual(parseSettingsArgs(["get", KEY]).request, { cmd: "settings_get", key: KEY });
  assert.deepEqual(parseSettingsArgs(["set", KEY, "10"]).request, { cmd: "settings_set", key: KEY, value: 10 });
  assert.deepEqual(parseSettingsArgs(["list"]).request, { cmd: "settings_list" });
  assert.equal(parseSettingsArgs(["--help"]).help, true);
  assert.equal(parseSettingsArgs(["set", "--help"]).help, true);
});

[
  [[], /Missing settings subcommand/],
  [["frob"], /Unknown settings subcommand/],
  [["get"], /Missing argument/],
  [["set", KEY], /Missing argument/],
  [["get", KEY, "x"], /Unexpected argument/],
  [["list", "x"], /Unexpected argument/],
  [["constructor"], /Unknown settings subcommand/],
].forEach(function (row) {
  test("cli: usage error for " + JSON.stringify(row[0]), function () {
    assert.match(parseSettingsArgs(row[0]).error, row[1]);
  });
});

function runCli(args, env) {
  return new Promise(function (resolve) {
    execFile(process.execPath, [CLI].concat(args), { env: Object.assign({}, process.env, env || {}), encoding: "utf8" }, function (err, stdout, stderr) {
      resolve({ code: err ? err.code : 0, stdout: stdout, stderr: stderr });
    });
  });
}

test("cli: --help prints usage and exits 0; the top-level help lists the verb", function () {
  var help = execFileSync(process.execPath, [CLI, "settings", "--help"], { encoding: "utf8" });
  assert.match(help, /clagentic-console settings get <key>/);
  var top = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.match(top, /clagentic-console settings set <key> <value>/);
  assert.match(top, /clagentic-console settings list/);
});

test("cli: a usage error exits 1 with usage on stderr and no daemon contact", function () {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-lr-b007d5-cli-"));
  return runCli(["settings", "set", KEY], { CLAGENTIC_HOME: home, CLAGENTIC_CONFIG: path.join(home, "daemon.json") }).then(function (r) {
    fs.rmSync(home, { recursive: true, force: true });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /"result"/);
    assert.match(r.stderr, /Usage: clagentic-console settings get/);
    assert.doesNotMatch(r.stderr, /no running daemon/);
  });
});

test("cli: the verb is routed before the unknown-argument guard", function () {
  var src = fs.readFileSync(CLI, "utf8");
  assert.ok(src.indexOf('args[0] === "settings"') !== -1);
  assert.ok(src.indexOf('args[0] === "settings"') < src.indexOf("findUnrecognisedArg(args)"));
});

// ---------------------------------------------------------------------------
// Spawned daemon: the real IPC cases and the real CLI
// ---------------------------------------------------------------------------

var tmpHome = null;
var daemonProc = null;
var daemonLog = [];
var sockPath = null;
var configFile = null;
var daemonEnv = null;

function findFreePort() {
  return new Promise(function (resolve, reject) {
    var srv = net.createServer();
    srv.listen(0, "127.0.0.1", function () {
      var p = srv.address().port;
      srv.close(function () { resolve(p); });
    });
    srv.on("error", reject);
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function waitForIpc(timeoutMs) {
  var start = Date.now();
  function attempt() {
    if (Date.now() - start > timeoutMs) {
      return Promise.reject(new Error("daemon IPC did not answer within " + timeoutMs + " ms\n" + daemonLog.slice(-30).join("")));
    }
    if (!fs.existsSync(sockPath)) return sleep(100).then(attempt);
    return sendIPCCommand(sockPath, { cmd: "get_status" }, 1000).then(function (resp) {
      return resp && resp.ok ? resp : sleep(100).then(attempt);
    });
  }
  return attempt();
}

function readPersisted() {
  return JSON.parse(fs.readFileSync(configFile, "utf8"));
}

function waitForPersisted(predicate, timeoutMs) {
  var start = Date.now();
  function attempt() {
    var cfg = readPersisted();
    if (predicate(cfg)) return Promise.resolve(cfg);
    if (Date.now() - start > timeoutMs) {
      return Promise.reject(new Error("persisted config never satisfied predicate: " + JSON.stringify(cfg)));
    }
    return sleep(50).then(attempt);
  }
  return attempt();
}

function killAndWait(proc) {
  return new Promise(function (resolve) {
    if (proc.exitCode !== null) { resolve(); return; }
    proc.once("exit", resolve);
    try { proc.kill("SIGTERM"); } catch (_) {}
    setTimeout(function () {
      try { proc.kill("SIGKILL"); } catch (_) {}
      resolve();
    }, 4000);
  });
}

function send(msg) {
  return sendIPCCommand(sockPath, msg, 3000);
}

test.before(function () {
  return findFreePort().then(function (port) {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-lr-b007d5-"));
    var consoleDir = path.join(tmpHome, "console");
    fs.mkdirSync(consoleDir, { recursive: true });
    configFile = path.join(consoleDir, "daemon.json");
    sockPath = path.join(consoleDir, "daemon.sock");
    fs.writeFileSync(configFile, JSON.stringify({ port: port, host: "127.0.0.1", tls: false, debug: false, projects: [] }, null, 2), { mode: 0o600 });
    daemonEnv = Object.assign({}, process.env, { CLAGENTIC_HOME: tmpHome, CLAGENTIC_CONFIG: configFile });
    daemonProc = spawn(process.execPath, [DAEMON_SCRIPT], { env: daemonEnv, stdio: ["ignore", "pipe", "pipe"] });
    daemonProc.stdout.on("data", function (d) { daemonLog.push(d.toString()); });
    daemonProc.stderr.on("data", function (d) { daemonLog.push("[err] " + d.toString()); });
    return waitForIpc(20000).then(function () {
      return waitForPersisted(function (c) { return c.pid === daemonProc.pid; }, 20000);
    });
  });
});

test.after(function () {
  var stop = daemonProc ? killAndWait(daemonProc) : Promise.resolve();
  return stop.then(function () {
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  });
});

test("daemon: an invalid value and an unknown key are refused and nothing is saved", function () {
  var before = fs.readFileSync(configFile, "utf8");
  var bad = [-1, 99999, "abc"].map(function (v) {
    return function () {
      return send({ cmd: "settings_set", key: KEY, value: v }).then(function (res) {
        assert.equal(res.ok, false);
        assert.equal(res.result, "refused");
        assert.equal(res.value, 30);
        assert.match(res.reason, /whole number of minutes from 0/);
      });
    };
  });
  bad.push(function () {
    return send({ cmd: "settings_set", key: "nope", value: 1 }).then(function (res) {
      assert.equal(res.ok, false);
      assert.equal(res.result, "unknown-key");
    });
  });
  return bad.reduce(function (p, step) { return p.then(step); }, Promise.resolve()).then(function () {
    return sleep(400);
  }).then(function () {
    assert.equal(fs.readFileSync(configFile, "utf8"), before);
  });
});

// Each row runs in order against the one daemon: CLI args, exit code, the parts
// of the JSON output that must match, and what the persisted config must then
// satisfy (null: not checked). Adding a setting is adding rows.
var CLI_CASES = [
  [["set", KEY, "10"], 0, { ok: true, result: "saved", key: KEY, value: 10, default: 30 }, function (c) { return c.promptExpiryMinutes === 10; }],
  [["get", KEY], 0, { ok: true, result: "read", key: KEY, value: 10, default: 30 }, null],
  [["list"], 0, { settings: [
    { key: KEY, value: 10, default: 30 },
    { key: WIDTH_KEY, value: "comfortable", default: "comfortable" },
    { key: AVATARS_KEY, value: true, default: true },
    { key: MEM_KEY, value: 1024, default: 1024 },
    { key: TPM_KEY, value: 240, default: 240 },
    { key: LITE_KEY, value: false, default: false },
    { key: ORIGIN_KEY, value: "scheduled-trigger", default: "scheduled-trigger" },
    { key: REMINDERS_KEY, value: REMINDERS_DEFAULT, default: REMINDERS_DEFAULT },
    { key: RETENTION_KEY, value: 30, default: 30 },
  ] }, null],
  [["set", KEY, "abc"], 1, { result: "refused" }, null],
  [["get", "nope"], 1, { result: "unknown-key" }, null],
  [["set", KEY, "30"], 0, {}, function (c) { return !("promptExpiryMinutes" in c); }],
  [["set", WIDTH_KEY, "wide"], 0, { ok: true, result: "saved", key: WIDTH_KEY, value: "wide", default: "comfortable" }, function (c) { return c.chatWidth === "wide"; }],
  [["get", WIDTH_KEY], 0, { ok: true, result: "read", key: WIDTH_KEY, value: "wide", default: "comfortable" }, null],
  [["set", WIDTH_KEY, "bubble"], 1, { result: "refused", value: "wide" }, null],
  [["set", WIDTH_KEY, "comfortable"], 0, {}, function (c) { return !("chatWidth" in c); }],
  [["set", AVATARS_KEY, "false"], 0, { ok: true, result: "saved", key: AVATARS_KEY, value: false, default: true }, function (c) { return c.sessionListAvatars === false; }],
  [["get", AVATARS_KEY], 0, { ok: true, result: "read", key: AVATARS_KEY, value: false, default: true }, null],
  [["set", AVATARS_KEY, "off"], 1, { result: "refused", value: false }, null],
  [["set", AVATARS_KEY, "true"], 0, {}, function (c) { return !("sessionListAvatars" in c); }],
  [["set", MEM_KEY, "512"], 0, { ok: true, result: "saved", key: MEM_KEY, value: 512, default: 1024 }, function (c) { return c.memAvailableMinMB === 512; }],
  [["get", MEM_KEY], 0, { ok: true, result: "read", key: MEM_KEY, value: 512, default: 1024 }, null],
  [["set", MEM_KEY, "-1"], 1, { result: "refused", reason: "Value must be a number >= 0", value: 512 }, function (c) { return c.memAvailableMinMB === 512; }],
  [["set", TPM_KEY, "300"], 0, { ok: true, result: "saved", key: TPM_KEY, value: 300, default: 240 }, function (c) { return c.tokensPerMbHeadroom === 300; }],
  [["get", TPM_KEY], 0, { ok: true, result: "read", key: TPM_KEY, value: 300, default: 240 }, null],
  [["set", TPM_KEY, "1000"], 1, { result: "refused", reason: "Value must be 10-500", value: 300 }, function (c) { return c.tokensPerMbHeadroom === 300; }],
  [["set", LITE_KEY, "true"], 0, { ok: true, result: "saved", key: LITE_KEY, value: true, default: false }, function (c) { return c.liteAutoEnroll === true; }],
  [["get", LITE_KEY], 0, { ok: true, result: "read", key: LITE_KEY, value: true, default: false }, null],
  [["set", LITE_KEY, "\"true\""], 1, { result: "refused", reason: "liteAutoEnroll must be true or false.", value: true }, function (c) { return c.liteAutoEnroll === true; }],
  [["set", ORIGIN_KEY, "peer"], 0, { ok: true, result: "saved", key: ORIGIN_KEY, value: "peer", default: "scheduled-trigger" }, function (c) { return c.triggerTurnOrigin === "peer"; }],
  [["get", ORIGIN_KEY], 0, { ok: true, result: "read", key: ORIGIN_KEY, value: "peer", default: "scheduled-trigger" }, null],
  [["set", ORIGIN_KEY, "carrier-pigeon"], 1, { result: "refused", reason: "triggerTurnOrigin must be one of: scheduled-trigger, peer.", value: "peer" }, function (c) { return c.triggerTurnOrigin === "peer"; }],
  [["set", ORIGIN_KEY, "scheduled-trigger"], 0, { ok: true, result: "saved", key: ORIGIN_KEY, value: "scheduled-trigger" }, function (c) { return !("triggerTurnOrigin" in c); }],
  [["set", REMINDERS_KEY, "{\"enabled\":false,\"scheduleMinutes\":[20,2],\"repeatMinutes\":45}"], 0, { ok: true, result: "saved", key: REMINDERS_KEY, value: { enabled: false, scheduleMinutes: [2, 20], repeatMinutes: 45 }, default: REMINDERS_DEFAULT }, function (c) { return c.promptReminders && c.promptReminders.enabled === false && c.promptReminders.repeatMinutes === 45; }],
  [["get", REMINDERS_KEY], 0, { ok: true, result: "read", key: REMINDERS_KEY, value: { enabled: false, scheduleMinutes: [2, 20], repeatMinutes: 45 }, default: REMINDERS_DEFAULT }, null],
  [["set", REMINDERS_KEY, "{\"scheduleMinutes\":[0.5]}"], 1, { result: "refused", reason: "promptReminders.scheduleMinutes must be a list of one or more numbers, each at least 1 minute.", value: { enabled: false, scheduleMinutes: [2, 20], repeatMinutes: 45 } }, function (c) { return c.promptReminders.repeatMinutes === 45; }],
  [["set", REMINDERS_KEY, "{\"scheduleMinutes\":[]}"], 1, { result: "refused" }, null],
  [["set", REMINDERS_KEY, "soon"], 1, { result: "refused", reason: "promptReminders must be an object with enabled, scheduleMinutes and repeatMinutes." }, null],
  [["set", REMINDERS_KEY, "{}"], 0, { ok: true, result: "saved", value: REMINDERS_DEFAULT }, function (c) { return !("promptReminders" in c); }],
  [["set", RETENTION_KEY, "7"], 0, { ok: true, result: "saved", key: RETENTION_KEY, value: 7, default: 30 }, function (c) { return c.outboundRetentionDays === 7; }],
  [["get", RETENTION_KEY], 0, { ok: true, result: "read", key: RETENTION_KEY, value: 7, default: 30 }, null],
  [["set", RETENTION_KEY, "3651"], 1, { result: "refused", reason: "outboundRetentionDays must be a whole number of days from 0 to 3650.", value: 7 }, function (c) { return c.outboundRetentionDays === 7; }],
  [["set", RETENTION_KEY, "\"7\""], 1, { result: "refused", value: 7 }, null],
  [["set", RETENTION_KEY, "0"], 0, { ok: true, result: "saved", value: 0 }, function (c) { return c.outboundRetentionDays === 0; }],
  [["set", RETENTION_KEY, "30"], 0, { ok: true, result: "saved", value: 30 }, function (c) { return !("outboundRetentionDays" in c); }],
];

test("cli against the daemon: set, get, list, a refused value and an unknown key behave as the table says, and a default clears the key", function () {
  var cliEnv = { CLAGENTIC_HOME: tmpHome, CLAGENTIC_CONFIG: configFile };
  return CLI_CASES.reduce(function (chain, row) {
    return chain.then(function () {
      return runCli(["settings"].concat(row[0]), cliEnv).then(function (r) {
        var label = row[0].join(" ");
        assert.equal(r.code, row[1], label + ": " + r.stderr);
        var out = JSON.parse(r.stdout);
        Object.keys(row[2]).forEach(function (field) {
          assert.deepEqual(out[field], row[2][field], label + ": " + field);
        });
        return row[3] ? waitForPersisted(row[3], 3000) : null;
      });
    });
  }, Promise.resolve());
});
