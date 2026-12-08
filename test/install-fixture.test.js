"use strict";

// The install fixture links this checkout's dependencies; when node_modules
// changes under it (a concurrent npm ci) it must fail at link time naming that.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var { linkDependencies } = require("./fixtures/install-fixture");

var ROWS = [
  { name: "a dangling symlink entry", dangling: true, error: /'gone'.*node_modules changed during the run \(concurrent npm ci\?\)/ },
  { name: "an intact node_modules", dangling: false, error: null },
];

ROWS.forEach(function (row) {
  test("linkDependencies with " + row.name, function () {
    var base = fs.mkdtempSync(path.join(os.tmpdir(), "install-fixture-test-"));
    try {
      var src = path.join(base, "src");
      fs.mkdirSync(path.join(src, "@lydell"), { recursive: true });
      fs.mkdirSync(path.join(src, "dep"));
      if (row.dangling) fs.symlinkSync(path.join(base, "nowhere"), path.join(src, "gone"));
      var dest = path.join(base, "dest");
      if (row.error) {
        assert.throws(function () { linkDependencies(dest, src); }, row.error);
      } else {
        linkDependencies(dest, src);
        assert.ok(fs.existsSync(path.join(dest, "dep")));
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
