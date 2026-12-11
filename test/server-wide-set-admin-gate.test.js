"use strict";
// Every WebSocket handler that writes a server-wide setting refuses a
// non-admin in multi-user mode, logs the refusal, stores nothing and
// broadcasts nothing. An admin's write works, and in single-user mode the
// authenticated connection (the implicit admin) keeps working.
//
// One row per server-wide set_* handler in lib/project-sessions.js. The
// project-scoped and per-user handlers are out of scope here.

var test = require("node:test");
var assert = require("node:assert/strict");

var { attachSessions } = require("../lib/project-sessions");
var { createProjectAccess } = require("../lib/project-access");

var noop = function () {};

// optName: the daemon callback that stores the value. optReturn: what that
// callback answers. `stored` reads the in-memory copy, when the handler keeps
// one next to the daemon write.
var ROWS = [
  { type: "set_update_channel", msg: { channel: "beta" }, optName: null, ctxStore: "setUpdateChannel" },
  { type: "set_server_default_model", msg: { model: "opus" }, optName: "onSetServerDefaultModel", stored: function (sm) { return sm.currentModel; }, value: "opus" },
  { type: "set_server_default_effort", msg: { effort: "high" }, optName: "onSetServerDefaultEffort", stored: function (sm) { return sm._savedDefaultEffort; }, value: "high" },
  { type: "set_server_default_betas", msg: { betas: ["b1"] }, optName: "onSetServerDefaultBetas", stored: function (sm) { return sm._savedDefaultBetas; }, value: ["b1"] },
  { type: "set_server_default_thinking", msg: { thinking: "budget", budgetTokens: 4096 }, optName: "onSetServerDefaultThinking", stored: function (sm) { return sm._savedDefaultThinking; }, value: "budget", writes: ["budget", 4096] },
  { type: "set_server_default_mode", msg: { mode: "plan" }, optName: "onSetServerDefaultMode" },
  { type: "set_server_default_codex_approval", msg: { approval: "never" }, optName: "onSetServerDefaultCodex", stored: function (sm) { return sm._savedDefaultCodexApproval; }, value: "never", writes: ["approval", "never"] },
  { type: "set_server_default_codex_sandbox", msg: { sandbox: "read-only" }, optName: "onSetServerDefaultCodex", stored: function (sm) { return sm._savedDefaultCodexSandbox; }, value: "read-only", writes: ["sandbox", "read-only"] },
  { type: "set_server_default_codex_websearch", msg: { webSearch: "cached" }, optName: "onSetServerDefaultCodex", stored: function (sm) { return sm._savedDefaultCodexWebSearch; }, value: "cached", writes: ["webSearch", "cached"] },
  { type: "set_keep_awake", msg: { value: true }, optName: "onSetKeepAwake", optReturn: { ok: true, keepAwake: true } },
  { type: "set_image_retention", msg: { days: 7 }, optName: "onSetImageRetention", optReturn: { ok: true, days: 7 } },
  { type: "set_lite_auto_enroll", msg: { value: true }, optName: "onSetSetting", optReturn: { ok: true, value: true }, writes: ["liteAutoEnroll", true] },
  { type: "set_mem_available_threshold", msg: { value: 512 }, optName: "onSetSetting", optReturn: { ok: true, value: 512 }, writes: ["memAvailableMinMB", 512] },
  { type: "set_tokens_per_mb_headroom", msg: { value: 100 }, optName: "onSetSetting", optReturn: { ok: true, value: 100 }, writes: ["tokensPerMbHeadroom", 100] },
  { type: "set_prompt_reminders", msg: { value: { enabled: false } }, optName: "onSetSetting", optReturn: { ok: true, value: { enabled: false } }, writes: ["promptReminders", { enabled: false }] },
  { type: "set_outbound_retention_days", msg: { value: 7 }, optName: "onSetSetting", optReturn: { ok: true, value: 7 }, writes: ["outboundRetentionDays", 7] },
];

function build(row, multiUser) {
  var sent = [];
  var calls = [];
  var writes = [];
  var sm = {
    sessions: new Map(),
    currentModel: "sonnet",
    _savedDefaultModel: "sonnet",
    _savedDefaultEffort: "medium",
    _savedDefaultBetas: [],
    _savedDefaultThinking: "adaptive",
    currentPermissionMode: "default",
    _savedDefaultMode: "default",
  };
  var opts = {};
  if (row.optName) {
    opts[row.optName] = function (value) {
      calls.push(value);
      writes.push(Array.prototype.slice.call(arguments));
      return row.optReturn;
    };
  }
  var ctx = {
    cwd: "/tmp/test-server-wide-gate", slug: "test", osUsers: false, currentVersion: "0.0.0",
    sm: sm,
    sdk: { setPermissionMode: function () { return Promise.resolve(true); }, checkModeFor: function () { return { ok: true }; } },
    tm: { list: function () { return []; } },
    clients: new Set(),
    send: function (m) { sent.push(m); },
    sendTo: function (ws, m) { sent.push(m); },
    sendToAdmins: noop, sendToSession: noop, sendToSessionOthers: noop,
    opts: opts,
    usersModule: { getEffectivePermissions: function () { return {}; } },
    userPresence: { setPresence: noop },
    pushModule: null,
    getSessionForWs: function () { return null; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: noop,
    getOsUserInfoForWs: function () { return null; },
    hydrateImageRefs: function (o) { return o; },
    onProcessingChanged: noop, broadcastPresence: noop,
    adapter: null,
    getProjectList: function () { return []; },
    getProjectCount: function () { return 0; },
    getScheduleCount: function () { return 0; },
    moveScheduleToProject: noop, moveAllSchedulesToProject: noop,
    getHubSchedules: function () { return []; },
    fetchVersion: noop, isNewer: function () { return false; },
    IGNORED_DIRS: new Set(),
    scheduleMessage: noop, cancelScheduledMessage: noop,
    getProjectOwnerId: function () { return null; },
    setProjectOwnerId: noop,
    getUpdateChannel: function () { return "stable"; },
    setUpdateChannel: noop,
    getLatestVersion: function () { return "0.0.0"; },
    setLatestVersion: noop,
    projectAccess: createProjectAccess({
      users: {}, onGetProjectAccess: null, isMultiUser: function () { return multiUser; },
    }),
  };
  if (row.ctxStore) {
    ctx[row.ctxStore] = function (value) { calls.push(value); };
  }
  return { ctx: ctx, sent: sent, calls: calls, writes: writes, sm: sm, handlers: attachSessions(ctx) };
}

function socket(user) {
  return { readyState: 1, send: noop, _clagenticUser: user, _clagenticAuthenticated: true };
}

function withWarnings(fn) {
  var warnings = [];
  var original = console.warn;
  console.warn = function (line) { warnings.push(String(line)); };
  try { fn(warnings); } finally { console.warn = original; }
}

ROWS.forEach(function (row) {
  test(row.type + ": a non-admin is refused in multi-user mode, nothing is stored or broadcast", function () {
    var t = build(row, true);
    withWarnings(function (warnings) {
      t.handlers.handleSessionsMessage(socket({ id: "u1", role: "user" }), Object.assign({ type: row.type }, row.msg));
      assert.equal(warnings.filter(function (w) { return w.indexOf("refused " + row.type) !== -1; }).length, 1, "the refusal is logged");
    });
    assert.deepEqual(t.calls, [], "the daemon write is not made");
    if (row.stored) {
      var untouched = build(row, true);
      assert.deepEqual(row.stored(t.sm), row.stored(untouched.sm), "the in-memory value is unchanged");
    }
    assert.equal(t.sent.length, 1, "only the refusal is sent");
    assert.equal(t.sent[0].type, "error");
  });

  test(row.type + ": an admin's write works in multi-user mode", function () {
    var t = build(row, true);
    t.handlers.handleSessionsMessage(socket({ id: "a1", role: "admin" }), Object.assign({ type: row.type }, row.msg));
    assert.equal(t.calls.length, 1, "the daemon write is made once");
    if (row.stored) assert.deepEqual(row.stored(t.sm), row.value);
    if (row.writes) assert.deepEqual(t.writes[0], row.writes, "the daemon write carries every sent value");
    assert.ok(t.sent.every(function (m) { return m.type !== "error"; }), "no refusal is sent");
  });
});

// The three keyed settings over the WebSocket, against the registry's own
// validation (the daemon's generic setter adds only the save): a valid value is
// stored, answered with its result type and announced; an invalid one is refused
// with the validator's message, answered ok:false, stores nothing and announces
// nothing. [message type, key, valid value, invalid value, refusal message, result type, announcement type]
var KEYED_WS_ROWS = [
  ["set_mem_available_threshold", "memAvailableMinMB", 512, -5, "Value must be a number >= 0", "set_mem_available_threshold_result", "mem_available_threshold_changed"],
  ["set_tokens_per_mb_headroom", "tokensPerMbHeadroom", 300, 1000, "Value must be 10-500", "set_tokens_per_mb_headroom_result", "tokens_per_mb_headroom_changed"],
  ["set_lite_auto_enroll", "liteAutoEnroll", true, "yes", "liteAutoEnroll must be true or false.", "set_lite_auto_enroll_result", "daemon_config_changed"],
  ["set_outbound_retention_days", "outboundRetentionDays", 7, 4000, "outboundRetentionDays must be a whole number of days from 0 to 3650.", "set_outbound_retention_days_result", "outbound_retention_changed"],
];

KEYED_WS_ROWS.forEach(function (row) {
  test(row[0] + ": a valid value is stored and announced, an invalid one is refused with the validator's message and stores nothing", function () {
    var registry = require("../lib/settings-registry");
    var config = {};
    var saves = 0;
    var t = build({ type: row[0], msg: {}, optName: null }, true);
    t.ctx.opts.onSetSetting = function (key, value) {
      var change = registry.changeKeyedSetting(config, key, value);
      if (change.ok) saves++;
      return change;
    };
    t.ctx.opts.onGetSetting = function (key) { return registry.findSetting(key).announce(config); };
    var admin = socket({ id: "a1", role: "admin" });

    t.handlers.handleSessionsMessage(admin, { type: row[0], value: row[3] });
    assert.equal(saves, 0);
    assert.deepEqual(config, {}, "nothing is stored");
    assert.equal(t.sent.length, 1, "only the refusal is sent: no announcement");
    assert.equal(t.sent[0].type, row[5]);
    assert.equal(t.sent[0].ok, false);
    assert.equal(t.sent[0].error, row[4]);

    t.sent.length = 0;
    t.handlers.handleSessionsMessage(admin, { type: row[0], value: row[2] });
    assert.equal(saves, 1);
    assert.equal(config[row[1]], row[2]);
    assert.equal(t.sent.length, 2);
    assert.equal(t.sent[0].type, row[5]);
    assert.equal(t.sent[0].ok, true);
    assert.equal(t.sent[0][row[1]], row[2]);
    assert.equal(t.sent[0].error, undefined);
    assert.equal(t.sent[1].type, row[6]);
    assert.equal(t.sent[1][row[1]], row[2]);
  });
});

// The page and `settings get|set` are two entries to one value: a set from the
// page reads back through the settings verb, and a set through the verb is what
// the page's announcement carries. One config object behind both real entries.
test("a promptReminders and an outboundRetentionDays set from the page read back through the settings verb, and a verb set is what the page is told", function () {
  var registry = require("../lib/settings-registry");
  var { handleSettingsCommand } = require("../lib/settings-ipc");
  var config = {};
  var t = build({ type: "set_prompt_reminders", msg: {}, optName: null }, true);
  t.ctx.opts.onSetSetting = function (key, value) { return registry.changeKeyedSetting(config, key, value); };
  t.ctx.opts.onGetSetting = function (key) { return registry.findSetting(key).announce(config); };
  var admin = socket({ id: "a1", role: "admin" });
  var verb = {
    registry: registry,
    getConfig: function () { return config; },
    set: function (key, value) { registry.findSetting(key).apply(config, value); return true; },
    announce: function () {},
  };

  var schedule = { enabled: false, scheduleMinutes: [10, 2], repeatMinutes: 20 };
  t.handlers.handleSessionsMessage(admin, { type: "set_prompt_reminders", value: schedule });
  t.handlers.handleSessionsMessage(admin, { type: "set_outbound_retention_days", value: 9 });
  var storedSchedule = { enabled: false, scheduleMinutes: [2, 10], repeatMinutes: 20 };
  assert.equal(t.sent[0].ok, true);
  assert.deepEqual(handleSettingsCommand(verb, { cmd: "settings_get", key: "promptReminders" }).value, storedSchedule);
  assert.equal(handleSettingsCommand(verb, { cmd: "settings_get", key: "outboundRetentionDays" }).value, 9);

  t.sent.length = 0;
  handleSettingsCommand(verb, { cmd: "settings_set", key: "promptReminders", value: { repeatMinutes: 90 } });
  handleSettingsCommand(verb, { cmd: "settings_set", key: "outboundRetentionDays", value: 14 });
  assert.deepEqual(t.ctx.opts.onGetSetting("promptReminders"), {
    type: "prompt_reminders_changed",
    promptReminders: { enabled: true, scheduleMinutes: [5, 15, 30], repeatMinutes: 90 },
  });
  assert.deepEqual(t.ctx.opts.onGetSetting("outboundRetentionDays"), { type: "outbound_retention_changed", outboundRetentionDays: 14 });

  t.handlers.handleSessionsMessage(admin, { type: "set_prompt_reminders", value: { scheduleMinutes: [] } });
  var refusedByPage = t.sent[t.sent.length - 1];
  var refusedByVerb = handleSettingsCommand(verb, { cmd: "settings_set", key: "promptReminders", value: { scheduleMinutes: [] } });
  assert.equal(refusedByPage.ok, false);
  assert.equal(refusedByPage.error, refusedByVerb.reason, "both paths give the reason from the one validator");
  assert.deepEqual(config.promptReminders, { enabled: true, scheduleMinutes: [5, 15, 30], repeatMinutes: 90 }, "a refusal stores nothing");
});

test("single-user mode: the authenticated connection with no user record still writes the server defaults", function () {
  ROWS.filter(function (row) { return row.type === "set_update_channel" || /^set_server_default_/.test(row.type); }).forEach(function (row) {
    var t = build(row, false);
    t.handlers.handleSessionsMessage(socket(null), Object.assign({ type: row.type }, row.msg));
    assert.equal(t.calls.length, 1, row.type);
    assert.ok(t.sent.every(function (m) { return m.type !== "error"; }), row.type + " is not refused");
  });
});
