// A temporary home that is already migrated, for a test that starts a real daemon.
// Without the marker console/.migrated the daemon copies whatever lies in the home's
// root into console/ before its first line, and copying a just-written file can wait
// for the disk long enough to use up the test's start limit.

"use strict";

var fs = require("fs");
var path = require("path");
var os = require("os");

function makeMigratedHome(prefix) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  var consoleDir = path.join(home, "console");
  fs.mkdirSync(consoleDir);
  fs.writeFileSync(path.join(consoleDir, ".migrated"), "");
  return { home: home, consoleDir: consoleDir, configFile: path.join(consoleDir, "daemon.json") };
}

module.exports = { makeMigratedHome: makeMigratedHome };
