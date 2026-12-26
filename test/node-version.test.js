// The Node versions the console runs on: what the start check says for each, that
// package.json "engines" says the same, and that both entry points ask it.
var test = require("node:test");
var assert = require("node:assert");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { spawnSync } = require("child_process");

var ROOT = path.join(__dirname, "..");
var VERSIONS = [
  ["18.20.0", false], ["20.0.0", false], ["20.18.3", false], ["21.7.3", false], ["22.0.0", false], ["22.11.0", false],
  ["20.19.0", true], ["20.20.2", true], ["22.12.0", true], ["22.22.1", true], ["23.0.0", true], ["24.1.0", true], ["26.0.0", true],
  ["20.18.0-nightly", false], ["22.12.0-nightly", true],
];

// The two forms of clause "engines" uses: ^x.y.z and >=x.y.z.
function inRange(version, range) {
  var v = version.split(".").map(function (p) { return parseInt(p, 10); });
  return range.split("||").some(function (clause) {
    var m = /^\s*(\^|>=)(\d+)\.(\d+)\.(\d+)\s*$/.exec(clause);
    assert.ok(m, "unreadable engines clause: " + clause);
    var low = [Number(m[2]), Number(m[3]), Number(m[4])];
    var order = v[0] - low[0] || v[1] - low[1] || v[2] - low[2];
    return order >= 0 && (m[1] === ">=" || v[0] === low[0]);
  });
}

test("the start check and package.json engines agree on every version", function () {
  var check = require("../lib/node-version");
  var engines = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).engines.node;
  VERSIONS.forEach(function (row) {
    assert.equal(check.isSupported(row[0]), row[1], "check: " + row[0]);
    assert.equal(inRange(row[0], engines), row[1], "engines: " + row[0]);
  });
});

test("both entry points end an unsupported Node with one message and code 78", function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-version-"));
  var preload = path.join(dir, "old-node.js");
  fs.writeFileSync(preload, "Object.defineProperty(process.versions, 'node', { value: '20.18.3' });\n");
  var home = path.join(dir, "home");
  function start(args) {
    var res = spawnSync(process.execPath, ["--require", preload].concat(args), {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAGENTIC_CONSOLE_HOME: path.join(home, "console") },
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(res.status, 78, res.stderr);
    assert.match(res.stderr, /20\.19 or later of the 20 line, or 22\.12 or later.*current: v20\.18\.3/);
    assert.match(res.stderr, /Upgrade Node/);
    assert.doesNotMatch(res.stderr, /^\s+at /m);
  }
  try {
    start([path.join(ROOT, "bin", "cli.js"), "daemon"]);
    start([path.join(ROOT, "lib", "daemon.js")]);
    assert.equal(fs.existsSync(home), false, "nothing is written before the check");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
