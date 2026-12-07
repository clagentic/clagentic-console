"use strict";
// The claude install check and the binary the console runs come from one
// resolver (lib/yoke/claude-binary.js), so a claude reachable only through
// CLAUDE_CODE_PATH gets an adapter. Rows go through yoke.createAdapters.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var COMMON_LOCATIONS = ["/usr/local/bin/claude", "/usr/bin/claude", "/opt/homebrew/bin/claude"];
var hostHasCommonClaude = COMMON_LOCATIONS.some(function (p) { return fs.existsSync(p); });

function makeExecutable(dir, name) {
  var file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(file, 0o755);
  return file;
}

// Runs createAdapters with PATH, HOME and CLAUDE_CODE_PATH under test control
// and the install cache cleared, then restores the environment.
function adaptersWith(env) {
  var keys = ["PATH", "HOME", "CLAUDE_CODE_PATH"];
  var saved = {};
  keys.forEach(function (k) { saved[k] = process.env[k]; });
  var log = console.log;
  console.log = function () {};
  try {
    keys.forEach(function (k) {
      if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
    });
    var yoke = require("../lib/yoke");
    yoke.invalidateAuthCache();
    return yoke.createAdapters({ cwd: env.HOME });
  } finally {
    console.log = log;
    keys.forEach(function (k) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    });
    require("../lib/yoke").invalidateAuthCache();
  }
}

var rows = [
  {
    name: "AC1 CLAUDE_CODE_PATH names an executable and nothing else is installed",
    skip: hostHasCommonClaude,
    setup: function (dir, bin) { return { PATH: bin, HOME: dir, CLAUDE_CODE_PATH: makeExecutable(dir, "claude-standin") }; },
    adapter: true,
  },
  {
    name: "AC2 CLAUDE_CODE_PATH unset and claude on PATH",
    skip: false,
    setup: function (dir, bin) { makeExecutable(bin, "claude"); return { PATH: bin + ":/usr/bin:/bin", HOME: dir }; },
    adapter: true,
  },
  {
    name: "AC3 CLAUDE_CODE_PATH points nowhere and no other claude",
    skip: hostHasCommonClaude,
    setup: function (dir, bin) { return { PATH: bin, HOME: dir, CLAUDE_CODE_PATH: path.join(dir, "missing") }; },
    adapter: false,
  },
  {
    name: "AC4 only the bundled entry resolves: not an install",
    skip: hostHasCommonClaude,
    setup: function (dir, bin) { return { PATH: bin, HOME: dir }; },
    adapter: false,
  },
];

rows.forEach(function (row) {
  test(row.name, { skip: row.skip }, function () {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-install-"));
    var bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    try {
      var result = adaptersWith(row.setup(dir, bin));
      assert.equal(!!result.adapters.claude, row.adapter);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("claude-binary.js is the only module that reads CLAUDE_CODE_PATH", function () {
  var root = path.join(__dirname, "..", "lib");
  var readers = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      var p = path.join(d, e.name);
      if (e.isDirectory()) return walk(p);
      if (!/\.js$/.test(e.name)) return;
      if (/process\.env\.CLAUDE_CODE_PATH/.test(fs.readFileSync(p, "utf8"))) readers.push(path.relative(root, p));
    });
  })(root);
  assert.deepEqual(readers, [path.join("yoke", "claude-binary.js")]);
});
