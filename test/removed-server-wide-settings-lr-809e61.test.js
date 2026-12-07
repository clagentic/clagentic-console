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
var config = require("../lib/config");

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

REMOVED.forEach(function (row) {
  test("no reader or writer of the " + row.name + " remains", function () {
    SERVER_WIDE_SOURCES.forEach(function (rel) {
      assert.doesNotMatch(read(rel), row.pattern, rel + " still carries the " + row.name);
    });
  });
});

test("Server Settings renders no PIN card", function () {
  assert.doesNotMatch(read("lib/public/index.html"), /id="settings-pin-/);
  assert.doesNotMatch(read("lib/public/modules/server-settings.js"), /settings-pin-|set_pin/);
});

test("a daemon.json holding removed keys is read without them and saved without them", function () {
  var tmp = fs.mkdtempSync(path.join(os.tmpdir(), "removed-keys-"));
  try {
    var file = path.join(tmp, "daemon.json");
    var legacy = { port: 2633, projects: [], keepAwake: true };
    config.REMOVED_CONFIG_KEYS.forEach(function (key) { legacy[key] = "stale"; });
    fs.writeFileSync(file, JSON.stringify(legacy));
    var loaded = config.dropRemovedConfigKeys(JSON.parse(fs.readFileSync(file, "utf8")));
    assert.deepEqual(Object.keys(loaded).sort(), ["keepAwake", "port", "projects"]);
    assert.deepEqual(config.REMOVED_CONFIG_KEYS.sort(),
      ["autoContinueOnRateLimit", "chatLayout", "themeBrand", "themeMode", "toolPalettes"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the daemon drops removed keys when it reads daemon.json", function () {
  assert.match(read("lib/daemon.js"), /dropRemovedConfigKeys\(JSON\.parse/);
});
