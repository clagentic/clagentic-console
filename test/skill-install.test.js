// The opt-in restart skill install, driven through the real postinstall entry
// point against a temporary HOME. The real home is never read or written.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var postinstall = require("../scripts/postinstall");

var PKG_DIR = path.join(__dirname, "..");
var SKILL = path.join(PKG_DIR, "skills", "restart-clagentic-console", "SKILL.md");

function deps(home, over) {
  return Object.assign({
    fs: fs,
    env: { npm_config_global: "true", npm_config_prefix: "/usr" },
    platform: "linux",
    // Not root: the run stops after the skill step and never touches systemd.
    getuid: function () { return 1000; },
    systemdDir: path.join(home, "systemd"),
    legacyWrapperPath: path.join(home, "wrapper"),
    pkgDir: PKG_DIR,
    home: home,
    unitSrc: path.join(home, "unit"),
    log: function () {},
    runCmd: function () { return ""; },
    loadConfig: function () { return null; },
  }, over || {});
}

function target(home) {
  return path.join(home, ".claude", "skills", "restart-clagentic-console", "SKILL.md");
}

function withHome(fn) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "skill-install-"));
  try { fn(home); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

var ON_ENV = { npm_config_global: "true", npm_config_prefix: "/usr", CLAGENTIC_CONSOLE_INSTALL_SKILL: "1" };

// [name, setup(home), over(home), assert(home)]
var CASES = [
  ["off by default writes nothing under the home", null, {}, function (home) {
    assert.deepEqual(fs.readdirSync(home), []);
  }],
  ["off with an existing regular file leaves it", function (home) {
    fs.mkdirSync(path.dirname(target(home)), { recursive: true });
    fs.writeFileSync(target(home), "hand placed\n");
  }, {}, function (home) {
    assert.equal(fs.lstatSync(target(home)).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(target(home), "utf8"), "hand placed\n");
  }],
  ["env on creates the link to the packaged file", null, { env: ON_ENV }, function (home) {
    assert.equal(fs.readlinkSync(target(home)), SKILL);
  }],
  ["daemon.json setting on creates the link", null, {
    loadConfig: function () { return { installClaudeSkill: true }; },
  }, function (home) {
    assert.equal(fs.readlinkSync(target(home)), SKILL);
  }],
  ["on replaces an existing regular file", function (home) {
    fs.mkdirSync(path.dirname(target(home)), { recursive: true });
    fs.writeFileSync(target(home), "hand placed\n");
  }, { env: ON_ENV }, function (home) {
    assert.equal(fs.readlinkSync(target(home)), SKILL);
  }],
  ["on replaces a stale link", function (home) {
    fs.mkdirSync(path.dirname(target(home)), { recursive: true });
    fs.symlinkSync(path.join(home, "gone"), target(home));
  }, { env: ON_ENV }, function (home) {
    assert.equal(fs.readlinkSync(target(home)), SKILL);
  }],
  ["on in a local install writes nothing", null, { env: Object.assign({}, ON_ENV, { npm_config_global: "" }) }, function (home) {
    assert.deepEqual(fs.readdirSync(home), []);
  }],
];

CASES.forEach(function (c) {
  test("skill install: " + c[0], function () {
    withHome(function (home) {
      if (c[1]) c[1](home);
      postinstall.run(deps(home, c[2]));
      c[3](home);
    });
  });
});

test("skill install: rerun is idempotent", function () {
  withHome(function (home) {
    var d = deps(home, { env: ON_ENV });
    postinstall.run(d);
    var first = fs.lstatSync(target(home));
    postinstall.run(d);
    var second = fs.lstatSync(target(home));
    assert.equal(fs.readlinkSync(target(home)), SKILL);
    assert.equal(second.ino, first.ino);
    assert.deepEqual(fs.readdirSync(path.dirname(target(home))), ["SKILL.md"]);
  });
});

test("packaged skill ships and is generic", function () {
  var pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"));
  assert.ok(pkg.files.indexOf("skills/") !== -1);
  var text = fs.readFileSync(SKILL, "utf8");
  ["--restart --json", "--process-build-status", "loadedBuildSha", "installedBuildSha"].forEach(function (s) {
    assert.ok(text.indexOf(s) !== -1, s);
  });
  [/\.service/, /systemctl/, /npm (pack|install)/, /(^|[\s`])\/(root|home|usr|var|etc)\//, /~\//, /(^|[^-])\bclagentic\b(?!-)/].forEach(function (re) {
    assert.ok(!re.test(text), String(re));
  });
});
