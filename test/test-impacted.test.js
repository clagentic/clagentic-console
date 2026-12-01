"use strict";

// Covers the loadout profile's test block and scripts/test-impacted.js, the
// command behind test.impacted.

var { describe, it, before, after } = require("node:test");
var assert = require("node:assert");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { spawnSync } = require("child_process");

var REPO_ROOT = path.join(__dirname, "..");
var SCRIPT = path.join(REPO_ROOT, "scripts", "test-impacted.js");
var { selectTests } = require(SCRIPT);

// The profile's test block is flow-style one-liners; this reads exactly that
// shape so no YAML parser dependency is needed.
function readTestBlock() {
  var lines = fs.readFileSync(path.join(REPO_ROOT, ".clagentic", "loadout", "profile.yaml"), "utf8").split("\n");
  var block = {};
  var inTest = false;
  lines.forEach(function (line) {
    if (/^test:\s*$/.test(line)) { inTest = true; return; }
    if (/^\S/.test(line)) { inTest = false; return; }
    var m = inTest && /^  (\w+): \[(.*)\]\s*$/.exec(line);
    if (m) {
      block[m[1]] = m[2].split(",").map(function (s) { return s.trim().replace(/^"|"$/g, ""); });
    }
  });
  return block;
}

describe("loadout profile test block", function () {
  var block = readTestBlock();

  it("test.prepare is [npm, ci]", function () {
    assert.deepStrictEqual(block.prepare, ["npm", "ci"], "key test.prepare");
  });

  it("test.impacted is declared with {base} and {junit}", function () {
    assert.ok(block.impacted, "key test.impacted is missing");
    assert.ok(block.impacted.includes("{base}"), "key test.impacted lacks {base}");
    assert.ok(block.impacted.includes("{junit}"), "key test.impacted lacks {junit}");
  });
});

var FIXTURE_FILES = {
  "lib/a.js": "module.exports = 1;\n",
  "lib/b.js": "module.exports = require('./a.js') + 1;\n",
  "lib/lonely.js": "module.exports = 0;\n",
  "scripts/tool.js": "module.exports = 0;\n",
  "test/helpers/h.js": "module.exports = 0;\n",
  "test/uses-b.test.js":
    "const { test } = require('node:test');\nconst assert = require('node:assert');\n" +
    "test('b', () => assert.strictEqual(require('../lib/b.js'), 2));\n",
  "test/other.test.js":
    "const { test } = require('node:test');\ntest('other', () => {});\n",
  "docs/note.md": "x\n",
  "package.json": "{}\n",
};

function writeFixture(root, files) {
  Object.keys(files).forEach(function (rel) {
    var abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, files[rel]);
  });
}

var SELECTION_ROWS = [
  { name: "lib file reached by one test", changed: ["lib/a.js"], tests: ["test/uses-b.test.js"], full: false },
  { name: "changed test runs itself", changed: ["test/other.test.js"], tests: ["test/other.test.js"], full: false },
  { name: "docs only selects nothing", changed: ["docs/note.md", "README.md"], tests: [], full: false },
  { name: "package.json selects the full set", changed: ["package.json"], tests: ["test/other.test.js", "test/uses-b.test.js"], full: true },
  { name: "test helper selects the full set", changed: ["test/helpers/h.js"], tests: ["test/other.test.js", "test/uses-b.test.js"], full: true },
  { name: "lib file no test reaches selects the full set", changed: ["lib/lonely.js"], tests: ["test/other.test.js", "test/uses-b.test.js"], full: true },
  { name: "script no test reaches selects the full set", changed: ["scripts/tool.js"], tests: ["test/other.test.js", "test/uses-b.test.js"], full: true },
  { name: "deleted test selects the full set", changed: ["test/gone.test.js"], tests: ["test/other.test.js", "test/uses-b.test.js"], full: true },
  { name: "deleted lib file selects the full set", changed: ["lib/gone.js"], tests: ["test/other.test.js", "test/uses-b.test.js"], full: true },
];

function git(root, args) {
  var r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid"].concat(args), { cwd: root, encoding: "utf8" });
  assert.strictEqual(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
}

function runScript(root, base, junit) {
  // NODE_TEST_CONTEXT makes a nested `node --test` behave as a child of this run
  // (it reports to the parent and exits 0), which would hide the exit code under test.
  var env = Object.assign({}, process.env);
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [SCRIPT, base, junit], { cwd: root, encoding: "utf8", env: env });
}

describe("scripts/test-impacted.js", function () {
  var root;
  var base;

  before(function () {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "test-impacted-"));
    writeFixture(root, FIXTURE_FILES);
    git(root, ["init", "-q"]);
    git(root, ["add", "--", "."]);
    git(root, ["commit", "-q", "-m", "base"]);
    base = git(root, ["rev-parse", "HEAD"]);
  });

  after(function () {
    fs.rmSync(root, { recursive: true, force: true });
  });

  SELECTION_ROWS.forEach(function (row) {
    it("selects: " + row.name, function () {
      var selection = selectTests(root, row.changed);
      assert.deepStrictEqual(selection.tests, row.tests);
      assert.strictEqual(selection.full, row.full);
    });
  });

  it("docs-only change writes an empty JUnit report and exits 0", function () {
    fs.writeFileSync(path.join(root, "docs", "note.md"), "changed\n");
    var junit = path.join(root, "empty.xml");
    var r = runScript(root, base, junit);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(junit, "utf8"), /<testsuites[^>]*tests="0"/);
    git(root, ["checkout", "--", "docs/note.md"]);
    fs.rmSync(junit);
  });

  it("runs only the selected test, writes JUnit, and passes the runner's exit code through", function () {
    fs.writeFileSync(path.join(root, "lib", "a.js"), "module.exports = 5;\n");
    var junit = path.join(root, "out.xml");
    var r = runScript(root, base, junit);
    assert.notStrictEqual(r.status, 0, "the selected test fails against the changed lib file");
    var xml = fs.readFileSync(junit, "utf8");
    assert.match(xml, /name="b"/);
    assert.doesNotMatch(xml, /name="other"/);
  });
});
