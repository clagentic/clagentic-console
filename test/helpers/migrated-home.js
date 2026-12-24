// A temporary home that is already migrated, for a test that starts a real daemon.
// Without the marker console/.migrated the daemon copies whatever lies in the home's
// root into console/ before its first line, and copying a just-written file can wait
// for the disk long enough to use up the test's start limit.

"use strict";

var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");

var { writeMarker } = require("../../lib/console-home-migrate");

var CHECKOUT = path.resolve(__dirname, "..", "..");

// The home the account has, whatever HOME says: in a test process HOME is a
// temporary one. Null for a user id without an account entry.
function accountHome() {
  try {
    return os.userInfo().homedir;
  } catch (e) {
    if (e.code !== "ERR_SYSTEM_ERROR") throw e;
    return null;
  }
}

function makeMigratedHome(prefix) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  var consoleDir = path.join(home, "console");
  var configFile = path.join(consoleDir, "daemon.json");
  fs.mkdirSync(consoleDir);
  writeMarker(consoleDir);
  var env = Object.assign({}, process.env, {
    CLAGENTIC_CONSOLE_HOME: home,
    CLAGENTIC_CONSOLE_CONFIG: configFile,
    HOME: home,
    USERPROFILE: home,
  });
  // Under sudo the daemon takes the invoking account's home over HOME.
  delete env.SUDO_USER;
  return {
    home: home,
    consoleDir: consoleDir,
    configFile: configFile,
    env: env,
    // The test's own home, the temp root and this checkout may themselves lie
    // under the real home.
    assertNoRealHomePath: function (log) {
      var rest = log.split(home).join("").split(os.tmpdir()).join("").split(CHECKOUT).join("");
      [accountHome(), os.homedir()].filter(Boolean).forEach(function (real) {
        assert.ok(rest.indexOf(real + path.sep) === -1,
          "the daemon's log names a path in the real home directory:\n" + log);
      });
    },
  };
}

module.exports = { makeMigratedHome: makeMigratedHome };
