"use strict";
// The mode picker offers Don't ask and Auto only for a session whose vendor
// declares them (capabilities.permissionModes), and the server refuses the
// two for a session that does not: a Codex session must never be handed a
// Claude Code mode.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { pathToFileURL } = require("url");
var world = require("./prompt-harness-world");
var { claudeCapabilities } = require("../lib/yoke/adapters/claude-capabilities");

function modeOptionsModule() {
  return import(pathToFileURL(path.join(__dirname, "..", "lib", "public", "modules", "mode-options.js")).href);
}

function values(options) { return options.map(function (o) { return o.value; }); }

test("the picker offers the three base modes always, and Don't ask and Auto only when the vendor declares them", async function () {
  var { modeOptions } = await modeOptionsModule();
  var BASE = ["default", "plan", "acceptEdits"];

  assert.deepEqual(values(modeOptions(undefined, false)), BASE, "no capabilities known");
  assert.deepEqual(values(modeOptions({}, false)), BASE, "a vendor that declares none (Codex)");
  assert.deepEqual(values(modeOptions({ rewind: false, permissionModes: "auto" }, false)), BASE, "a malformed declaration offers nothing extra");
  assert.deepEqual(values(modeOptions({ permissionModes: ["default", "auto"] }, false)), BASE.concat("auto"), "only what is declared");
  assert.deepEqual(values(modeOptions(claudeCapabilities(), false)), BASE.concat(["dontAsk", "auto"]));
  assert.deepEqual(values(modeOptions(claudeCapabilities(), true)), BASE.concat(["dontAsk", "auto", "bypassPermissions"]), "Bypass permissions stays last, when the daemon allows it");
  assert.deepEqual(values(modeOptions({}, true)), BASE.concat("bypassPermissions"));

  var labels = {};
  modeOptions(claudeCapabilities(), true).forEach(function (o) { labels[o.value] = o.label; });
  assert.equal(labels.dontAsk, "Don’t ask (deny)");
  assert.equal(labels.auto, "Auto (model decides)");
  assert.equal(labels.bypassPermissions, "Bypass permissions");
});

var REFUSAL = "Cannot set permission mode to auto: auto mode disabled by settings";

test("a mode is disabled with the vendor's reason when the model reports it unavailable or the session recorded the vendor's refusal, and never hidden", async function () {
  var { modeOptions } = await modeOptionsModule();
  var caps = claudeCapabilities();
  var ALL = ["default", "plan", "acceptEdits", "dontAsk", "auto"];
  [
    { model: { value: "m", supportsAutoMode: false }, disabled: { auto: true } },
    { model: { value: "m", supportsAutoMode: true }, disabled: {} },
    { model: { value: "m" }, disabled: {} },
    { model: { value: "m", supportsAutoMode: "false" }, disabled: {} },
    { model: null, disabled: {} },
    { model: null, refused: { auto: REFUSAL }, disabled: { auto: true }, reason: { auto: REFUSAL } },
    { model: { value: "m", supportsAutoMode: true }, refused: { auto: REFUSAL }, disabled: { auto: true }, reason: { auto: REFUSAL } },
    { model: null, refused: { dontAsk: "no" }, disabled: { dontAsk: true }, reason: { dontAsk: "no" } },
    { model: null, refused: {}, disabled: {} },
  ].forEach(function (row) {
    var label = JSON.stringify(row);
    var options = modeOptions(caps, false, row.model, row.refused);
    assert.deepEqual(values(options), ALL, "nothing is hidden: " + label);
    options.forEach(function (o) {
      assert.equal(o.disabled, !!row.disabled[o.value], o.value + " " + label);
      assert.equal(o.reason, (row.reason && row.reason[o.value]) || (o.disabled ? "The selected model does not support Auto mode." : ""), "reason " + o.value + " " + label);
    });
  });
});

// A recorded refusal belongs to one session. The Settings default pickers go
// through renderModeList: whatever a caller hands it about a session's refusals,
// every mode stays selectable as a saved default. Only the default model's own
// signal disables one there.
test("a session's recorded refusal does not disable a mode in the default picker", async function () {
  function el() {
    var e = { children: [], className: "", textContent: "", attrs: {}, listeners: {}, classList: { add: function () {}, remove: function () {} } };
    Object.defineProperty(e, "innerHTML", { set: function () { e.children = []; } });
    e.appendChild = function (c) { e.children.push(c); return c; };
    e.setAttribute = function (k, v) { e.attrs[k] = v; };
    e.addEventListener = function (evt, fn) { e.listeners[evt] = fn; };
    e.querySelectorAll = function () { return []; };
    return e;
  }
  var list = el();
  global.document = { createElement: el, getElementById: function (id) { return id === "ss-mode-list" ? list : null; } };
  global.lucide = { createIcons: function () {} };
  try {
    var defaults = await import(pathToFileURL(path.join(__dirname, "..", "lib", "public", "modules", "settings-defaults.js")).href);
    var ALL = ["default", "plan", "acceptEdits", "dontAsk", "auto"];
    var models = [{ value: "no-auto", supportsAutoMode: false }, { value: "has-auto", supportsAutoMode: true }];
    // Rows draw into the same list in turn, as a picker does after a model is picked.
    [
      { name: "no model list" },
      { name: "a default model without Auto", models: models, model: "no-auto", autoOff: true },
      { name: "then one with it", models: models, model: "has-auto" },
      { name: "no model chosen", models: models, model: "" },
      { name: "a model the list does not have", models: models, model: "other-agent-model" },
    ].forEach(function (row) {
      var sent = [];
      defaults.renderModeList("ss", {
        capabilities: claudeCapabilities(),
        models: row.models,
        currentModel: row.model,
        currentMode: "default",
        unavailableModes: { auto: REFUSAL },
        sendMsg: function (type, data) { sent.push(data.mode); },
        modeMsgType: "set_server_default_mode",
      });
      assert.equal(list.children.length, 5, row.name);
      list.children.forEach(function (item, i) {
        var off = !!row.autoOff && ALL[i] === "auto";
        assert.equal(item.attrs["aria-disabled"], off ? "true" : undefined, row.name + ": " + ALL[i]);
        assert.equal(item.title, off ? "The selected model does not support Auto mode." : undefined, row.name + ": " + ALL[i]);
        item.listeners.click();
      });
      assert.deepEqual(sent, row.autoOff ? ALL.slice(0, 4) : ALL, row.name);
    });
  } finally {
    delete global.document;
    delete global.lucide;
  }
});

// The two lists mark a mode disabled in markup only; the look is the stylesheets'.
test("a disabled mode is styled as disabled and takes no hover rule", function () {
  [
    { file: "menus.css", item: ".config-radio-item", off: ":disabled", name: ".config-mode-label" },
    { file: "server-settings.css", item: ".settings-model-item", off: '[aria-disabled="true"]', name: ".settings-model-name" },
  ].forEach(function (row) {
    var css = fs.readFileSync(path.join(__dirname, "..", "lib", "public", "css", row.file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    var rules = {};
    css.replace(/([^{}]+)\{([^{}]*)\}/g, function (all, selector, body) { rules[selector.trim()] = body; });
    var off = row.item + row.off;
    assert.match(rules[off] || "", /cursor:\s*not-allowed/, row.file + ": cursor");
    assert.match(rules[off + " " + row.name] || "", /opacity:/, row.file + ": dimmed name");
    Object.keys(rules).filter(function (s) { return s.indexOf(row.item) === 0 && /:hover/.test(s); }).forEach(function (s) {
      assert.equal(s, row.item + ":where(:not(" + row.off + ")):hover", row.file + ": hover skips a disabled entry");
    });
  });
});

test("each mode value has one pinned label and hint", async function () {
  var { modeOptions } = await modeOptionsModule();
  var pinned = {
    default: ["Default", "Asks before each action that needs permission."],
    plan: ["Plan", "Plans only and makes no changes until you approve the plan."],
    acceptEdits: ["Accept edits", "Approves file edits automatically and asks for everything else."],
    dontAsk: ["Don’t ask (deny)", "Never asks. Denies any action that is not already approved."],
    auto: ["Auto (model decides)", "A model approves or denies each action and asks you only when it cannot decide."],
    bypassPermissions: ["Bypass permissions", "Skips permission checks and approves every action."],
  };
  var options = modeOptions(claudeCapabilities(), true);
  assert.deepEqual(values(options), Object.keys(pinned));
  options.forEach(function (o) {
    assert.deepEqual([o.label, o.hint], pinned[o.value], o.value);
  });
  var labels = options.map(function (o) { return o.label; });
  assert.equal(new Set(labels).size, labels.length, "no two modes share a label");
  var autoLabels = labels.filter(function (l) { return /auto/i.test(l); });
  assert.equal(autoLabels.length, 1, "at most one label says auto: " + autoLabels.join(", "));
});

test("a Claude session declares every mode the picker can offer", function () {
  var caps = claudeCapabilities();
  assert.deepEqual(caps.permissionModes, ["default", "plan", "acceptEdits", "dontAsk", "auto"]);
  caps.permissionModes.push("mutated");
  assert.equal(claudeCapabilities().permissionModes.length, 5, "each call gets its own list");
});

var client = world.client;
var withServer = world.withServer;

test("set_permission_mode: auto and dontAsk reach a session whose vendor declares them, and only that session", async function () {
  await withServer(async function (server) {
    var c = client();
    server.connect(c.ws);
    var applied = [];
    server.session.queryInstance.setPermissionMode = function (mode) { applied.push(mode); return Promise.resolve(); };

    // Capabilities are recorded per vendor; Claude's are known, Codex's are not.
    server.sm.capabilitiesByVendor = { claude: claudeCapabilities() };

    ["auto", "dontAsk"].forEach(function (mode) {
      server.session.vendor = "claude";
      server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: mode });
    });
    await world.flush();
    assert.deepEqual(applied, ["auto", "dontAsk"]);
    assert.equal(server.session.permissionMode, "dontAsk");

    applied.length = 0;
    c.inbox.length = 0;
    server.session.vendor = "codex";
    server.session.permissionMode = "default";
    ["auto", "dontAsk"].forEach(function (mode) {
      server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: mode });
    });
    await world.flush();
    assert.deepEqual(applied, [], "a Codex session is never handed a Claude Code mode");
    assert.equal(server.session.permissionMode, "default");
    assert.equal(c.inbox.filter(function (m) { return m.type === "error"; }).length, 2, "and the requester is told");
    var states = c.inbox.filter(function (m) { return m.type === "config_state"; });
    assert.equal(states[states.length - 1].mode, "default", "its picker is put back");

    // The modes every vendor has are not gated.
    ["plan", "acceptEdits", "default"].forEach(function (mode) {
      server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: mode });
    });
    await world.flush();
    assert.deepEqual(applied, ["plan", "acceptEdits", "default"]);
  });
});

test("set_permission_mode: with no capabilities known, auto and dontAsk are refused rather than guessed", async function () {
  await withServer(async function (server) {
    var c = client();
    server.connect(c.ws);
    var applied = [];
    server.session.queryInstance.setPermissionMode = function (mode) { applied.push(mode); return Promise.resolve(); };
    server.sm.capabilitiesByVendor = null;
    ["auto", "dontAsk"].forEach(function (mode) {
      server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: mode });
    });
    await world.flush();
    assert.deepEqual(applied, []);
  });
});

test("set_permission_mode: only the vendor's refusal is recorded; the picker is told, and a new query asks again", async function () {
  await withServer(async function (server) {
    var c = client();
    server.connect(c.ws);
    server.sm.capabilitiesByVendor = { claude: claudeCapabilities() };
    server.session.vendor = "claude";
    var vendorRefusal = Object.assign(new Error(REFUSAL), { errorClass: "control_request_failed" });
    var rows = [
      { name: "a vendor refusal", err: vendorRefusal, recorded: { auto: REFUSAL } },
      // Said only once the console has waited to see whether the query is ending.
      { name: "a transport error", err: new Error("Query closed before response received"), recorded: {}, waits: 5000 },
      { name: "a vendor refusal, then a new query", err: vendorRefusal, recorded: { auto: REFUSAL }, recreate: true },
    ];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      server.session.unavailableModes = {};
      server.session.permissionMode = "plan";
      server.session.queryInstance.setPermissionMode = function () { return Promise.reject(row.err); };
      c.inbox.length = 0;

      if (row.waits) test.mock.timers.enable({ apis: ["setTimeout"] });
      server.handlers.handleSessionsMessage(c.ws, { type: "set_permission_mode", mode: "auto" });
      await world.flush();
      if (row.waits) {
        assert.ok(!c.inbox.some(function (m) { return m.type === "error"; }), row.name + ": nothing is said before the wait is over");
        test.mock.timers.tick(row.waits);
        await world.flush();
        test.mock.timers.reset();
      }
      assert.equal(server.session.permissionMode, "plan", row.name + ": the previous mode is kept");
      assert.ok(c.inbox.some(function (m) { return m.type === "error" && m.text.indexOf(row.err.message) !== -1; }), row.name + ": the text is shown");
      var states = c.inbox.filter(function (m) { return m.type === "config_state"; });
      var last = states[states.length - 1];
      assert.equal(last.mode, "plan");
      assert.deepEqual(last.unavailableModes, row.recorded, row.name);
      if (row.recreate) {
        await server.startQuery();
        assert.deepEqual(server.session.unavailableModes, {}, row.name + ": a recreated query clears what was refused");
      }
    }
  });
});
