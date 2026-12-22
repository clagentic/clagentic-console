"use strict";
// The claude install check and the binary the console runs come from one
// resolver (lib/yoke/claude-binary.js), so a claude reachable only through
// CLAUDE_CODE_PATH counts as installed. Rows drive the resolver with injected
// lookups; AC8 shows the registry probe is wired to it.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var claudeBinary = require("../lib/yoke/claude-binary");

function makeExecutable(dir, name) {
  var file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(file, 0o755);
  return file;
}

// The resolver is driven with its own lookups replaced: `which` finds nothing
// unless a row says so, and the system candidate list is empty, so a claude the
// host has installed cannot change a row's outcome.
function findWith(env, extra) {
  return claudeBinary.findInstalledClaudeBinary(Object.assign({
    env: env,
    which: function () { throw new Error("not found"); },
    systemCandidates: [],
  }, extra || {}));
}

var rows = [
  {
    name: "AC1 CLAUDE_CODE_PATH names an executable and nothing else is installed",
    setup: function (dir) { return { env: { HOME: dir, CLAUDE_CODE_PATH: makeExecutable(dir, "claude-standin") } }; },
    source: "CLAUDE_CODE_PATH",
  },
  {
    name: "AC2 CLAUDE_CODE_PATH unset and claude on PATH",
    setup: function (dir, bin) {
      var found = makeExecutable(bin, "claude");
      return { env: { HOME: dir }, extra: { which: function () { return found + "\n"; } } };
    },
    source: "PATH",
  },
  {
    name: "AC3 CLAUDE_CODE_PATH points nowhere and no other claude",
    setup: function (dir) { return { env: { HOME: dir, CLAUDE_CODE_PATH: path.join(dir, "missing") } }; },
    source: null,
  },
  {
    name: "AC4 only the bundled entry resolves: not an install",
    setup: function (dir) { return { env: { HOME: dir } }; },
    source: null,
  },
  {
    name: "AC5 CLAUDE_CODE_PATH names a directory",
    setup: function (dir, bin) { return { env: { HOME: dir, CLAUDE_CODE_PATH: bin } }; },
    source: null,
  },
  {
    name: "AC6 CLAUDE_CODE_PATH names a file that is not executable",
    setup: function (dir) {
      var file = path.join(dir, "claude-plain");
      fs.writeFileSync(file, "not a program");
      fs.chmodSync(file, 0o644);
      return { env: { HOME: dir, CLAUDE_CODE_PATH: file } };
    },
    source: null,
  },
  {
    name: "AC7 a system candidate that is an executable is an install",
    setup: function (dir) {
      return { env: { HOME: dir }, extra: { systemCandidates: [makeExecutable(dir, "claude-system")] } };
    },
    source: "common-location",
  },
];

rows.forEach(function (row) {
  test(row.name, function () {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-install-"));
    var bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    try {
      var given = row.setup(dir, bin);
      var found = findWith(given.env, given.extra);
      assert.equal(found ? found.source : null, row.source);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The spawn resolver through its own entry point. No row may resolve a path
// into node_modules: the SDK picks its bundled binary itself when this returns
// null, and the old step 4 (a claude-code package the console does not install)
// always returned null on the installed tree.
var resolveRows = [
  { name: "no install anywhere: null, the SDK uses its bundled binary", setup: function (dir) { return { env: { HOME: dir } }; }, expect: function () { return null; } },
  { name: "CLAUDE_CODE_PATH naming a missing file: null", setup: function (dir) { return { env: { HOME: dir, CLAUDE_CODE_PATH: path.join(dir, "missing") } }; }, expect: function () { return null; } },
  { name: "an installed claude on PATH wins", setup: function (dir, bin) {
    var found = makeExecutable(bin, "claude");
    return { env: { HOME: dir }, extra: { which: function () { return found; } }, found: found };
  }, expect: function (given) { return given.found; } },
];

resolveRows.forEach(function (row) {
  test("resolveClaudeBinaryPath: " + row.name, function () {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resolve-"));
    var bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    try {
      var given = row.setup(dir, bin);
      var got = claudeBinary.resolveClaudeBinaryPath(Object.assign({
        env: given.env,
        which: function () { throw new Error("not found"); },
        systemCandidates: [],
      }, given.extra || {}));
      assert.equal(got, row.expect(given));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Runs yoke.createAdapters, the real entry point, with PATH, HOME and
// CLAUDE_CODE_PATH under test control and the install cache cleared, then
// restores the environment.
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

// No host skip: a valid CLAUDE_CODE_PATH wins at step 1 whatever the host has
// in its system locations.
test("AC1b createAdapters builds a claude adapter when only CLAUDE_CODE_PATH names claude", function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-install-"));
  var bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  try {
    var result = adaptersWith({ PATH: bin, HOME: dir, CLAUDE_CODE_PATH: makeExecutable(dir, "claude-standin") });
    assert.ok(result.adapters.claude);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The registry's install probe for the daemon account must ask this resolver,
// not look the name up on PATH alone.
test("AC8 the claude install probe asks the shared resolver", function () {
  require("../lib/yoke");
  var registry = require("../lib/yoke/registry");
  var original = claudeBinary.findInstalledClaudeBinary;
  claudeBinary.findInstalledClaudeBinary = function () { return { path: "/stand/in/claude", source: "CLAUDE_CODE_PATH" }; };
  try {
    var probe = registry.get("claude").probeInstalled;
    assert.equal(probe({ lookupBinary: function () { return false; } }), true);
  } finally {
    claudeBinary.findInstalledClaudeBinary = original;
  }
});

test("claude-binary.js is the only module that reads CLAUDE_CODE_PATH", function () {
  var root = path.join(__dirname, "..", "lib");
  var readers = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      var p = path.join(d, e.name);
      if (e.isDirectory()) return walk(p);
      if (!/\.js$/.test(e.name)) return;
      if (/env(\.|\[\s*["'])CLAUDE_CODE_PATH/.test(fs.readFileSync(p, "utf8"))) readers.push(path.relative(root, p));
    });
  })(root);
  assert.deepEqual(readers, [path.join("yoke", "claude-binary.js")]);
});
