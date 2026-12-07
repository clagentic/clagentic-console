"use strict";
// The Server Settings PIN card and the server-wide copies of chat layout, theme
// mode, theme brand, tool palettes and auto-continue were replaced by per-user
// preferences. None of them may come back as a reader or writer of daemon.json,
// and a daemon.json that still holds one is read without it.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var ROOT = path.join(__dirname, "..");
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// The files that held the server-wide copies, their setters and their paths.
var SERVER_WIDE_SOURCES = [
  "lib/daemon.js", "lib/server.js", "lib/project-sessions.js", "lib/ws-schema.js",
  "lib/cli/menus.js", "bin/cli.js",
];

var REMOVED = [
  { name: "server-wide chatLayout", pattern: /config\.chatLayout/ },
  { name: "server-wide themeMode", pattern: /config\.themeMode|onSetThemeMode/ },
  { name: "server-wide themeBrand", pattern: /config\.themeBrand/ },
  { name: "server-wide toolPalettes", pattern: /config\.toolPalettes|onGetToolPalettes|onSetToolPalette/ },
  { name: "server-wide autoContinueOnRateLimit", pattern: /config\.autoContinueOnRateLimit|onSetAutoContinue|set_auto_continue|auto_continue_changed/ },
  { name: "server PIN setter", pattern: /onSetPin|set_pin|pinEnabled/ },
];

test("no reader or writer of any removed server-wide setting remains", function () {
  REMOVED.forEach(function (row) {
    SERVER_WIDE_SOURCES.forEach(function (rel) {
      assert.doesNotMatch(read(rel), row.pattern, "row '" + row.name + "': " + rel + " still carries it");
    });
  });
});

test("Server Settings renders no PIN card", function () {
  assert.doesNotMatch(read("lib/public/index.html"), /id="settings-pin-/);
  assert.doesNotMatch(read("lib/public/modules/server-settings.js"), /settings-pin-|set_pin/);
});

test("a daemon.json holding removed keys is loaded without them and the saved file lacks them", async function () {
  var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "removed-keys-"));
  var configModulePath = require.resolve("../lib/config");
  var priorHome = process.env.CLAGENTIC_CONSOLE_HOME;
  var priorModule = require.cache[configModulePath];
  try {
    // lib/config.js fixes its data dir when first required, so load a fresh copy under a temp home.
    process.env.CLAGENTIC_CONSOLE_HOME = tmp;
    delete require.cache[configModulePath];
    var cfg = require("../lib/config");
    cfg.ensureConfigDir();
    var file = cfg.configPath();
    var legacy = { port: 2633, projects: [], keepAwake: true };
    cfg.REMOVED_CONFIG_KEYS.forEach(function (key) { legacy[key] = "stale"; });
    fs.writeFileSync(file, JSON.stringify(legacy));

    var loaded = cfg.loadConfig();
    cfg.REMOVED_CONFIG_KEYS.forEach(function (key) {
      assert.equal(key in loaded, false, "loadConfig kept removed key '" + key + "'");
    });

    cfg.saveConfig(loaded);
    var written = null;
    for (var i = 0; i < 100; i++) {
      written = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!("themeMode" in written)) break;
      await new Promise(function (resolve) { setTimeout(resolve, 50); });
    }
    cfg.REMOVED_CONFIG_KEYS.forEach(function (key) {
      assert.equal(key in written, false, "saved daemon.json still holds removed key '" + key + "'");
    });
    assert.equal(written.port, 2633);
    assert.equal(written.keepAwake, true);
  } finally {
    if (priorHome === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = priorHome;
    if (priorModule) require.cache[configModulePath] = priorModule;
    else delete require.cache[configModulePath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the daemon drops removed keys when it reads daemon.json", function () {
  assert.match(read("lib/daemon.js"), /dropRemovedConfigKeys\(JSON\.parse/);
});
