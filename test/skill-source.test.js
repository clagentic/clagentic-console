"use strict";
// What the Skills page is told about a skill before an install: all of it read
// from one commit. One table, through GET /api/skills/source, over repositories
// the test makes itself.

var H = require("./helpers/skill-repo");
var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var source = H.sourceModule();

function paths(body) { return body.files.map(function (f) { return f.path; }); }

var MARKER = path.join(H.SANDBOX, "a-program-of-the-repository-ran");

var ROWS = [
  { name: "AC1 the commit, the files with sizes, the scripts and the text of its SKILL.md",
    files: {
      "skills/demo/SKILL.md": H.skillMd("demo", "allowed-tools:\n  - Bash\n  - Read\n"),
      "skills/demo/run": { text: "#!/bin/sh\n", mode: 0o755 },
      "skills/demo/helper.py": "print(1)\n",
      "skills/demo/notes.md": "notes\n",
    },
    check: function (body, r) {
      assert.equal(body.commit, r.head);
      assert.equal(body.folder, "skills/demo");
      assert.deepEqual(body.files.map(function (f) { return [f.path, f.size > 0, f.executable, f.script]; }), [
        ["SKILL.md", true, false, false], ["helper.py", true, false, true],
        ["notes.md", true, false, false], ["run", true, true, true],
      ]);
      assert.equal(body.allowedTools, undefined, "the console does not interpret the list");
      assert.match(body.skillMd, /allowed-tools:\n  - Bash\n  - Read[\s\S]*# demo/);
    } },
  { name: "AC5 a folder with another name than the skill",
    files: { "a/other-name/SKILL.md": H.skillMd("demo"), "a/demo/SKILL.md": H.skillMd("not-demo") },
    check: function (body) { assert.equal(body.folder, "a/other-name"); } },
  { name: "AC5 a skill at the root of its repository brings every file, and says so",
    files: { "SKILL.md": H.skillMd("demo"), "src/x.js": "1\n" },
    check: function (body) {
      assert.equal(body.folder, "");
      assert.deepEqual(paths(body), ["SKILL.md", "src/x.js"]);
    } },
  { name: "AC5 two skills of one name", status: 502, error: /name is not clear/i,
    files: { "a/SKILL.md": H.skillMd("demo"), "b/SKILL.md": H.skillMd("demo") } },
  { name: "AC6 links, a submodule and names that lead out are named and left out",
    files: { "skills/demo/SKILL.md": H.skillMd("demo"), "skills/demo/out": { link: "../../../etc/passwd" } },
    change: H.addOddEntries,
    check: function (body) {
      assert.deepEqual(paths(body), ["SKILL.md"]);
      assert.deepEqual(body.leftOut.map(function (l) { return [l.path, l.why]; }).sort(), [
        ["../evil", "a name that leads out of the folder"], [".GIT/hook", "a name that leads out of the folder"],
        ["module", "a submodule"], ["out", "a link"],
      ]);
    } },
  { name: "AC12 attributes, filters and hooks start nothing",
    files: { "skills/demo/SKILL.md": H.skillMd("demo"), "skills/demo/.gitattributes": "* filter=trap diff=trap\n" },
    set: function (t) {
      var hooks = path.join(H.SANDBOX, "hooks");
      var run = "touch " + MARKER;
      fs.mkdirSync(hooks, { recursive: true });
      ["post-checkout", "reference-transaction", "post-index-change"].forEach(function (name) {
        fs.writeFileSync(path.join(hooks, name), "#!/bin/sh\n" + run + "\n", { mode: 0o755 });
      });
      var config = path.join(H.HOME, ".gitconfig");
      fs.writeFileSync(config, "[core]\n\thooksPath = " + hooks + "\n[filter \"trap\"]\n\tsmudge = " + run + "\n\tclean = " + run + "\n");
      t.after(function () { fs.rmSync(config); });
    },
    check: function () { assert.ok(!fs.existsSync(MARKER)); } },
  { name: "a skill that is not there", status: 502, error: /no skill named "demo"/i,
    files: { "skills/x/SKILL.md": H.skillMd("x") } },
  { name: "a SKILL.md over the limit", status: 502, error: /SKILL\.md is larger/,
    files: { "skills/demo/SKILL.md": H.skillMd("demo") + "x".repeat(200001) } },
  { name: "a repository larger than the console fetches", status: 502, error: /the repository is larger than the console fetches/,
    files: { "skills/demo/SKILL.md": H.skillMd("demo"), "elsewhere.bin": { text: require("crypto").randomBytes(2000000) } },
    set: function (t) {
      var most = source.LIMITS.fetchFileBytes;
      source.LIMITS.fetchFileBytes = 500000;
      t.after(function () { source.LIMITS.fetchFileBytes = most; });
    } },
  { name: "files over the size limit", status: 502, error: /more than 20 MB/,
    files: { "skills/demo/SKILL.md": H.skillMd("demo"), "skills/demo/big": "x".repeat(20 * 1000 * 1000) } },
];

ROWS.forEach(function (row, i) {
  test(row.name, async function (t) {
    assert.ok(source, "the console reads the source of a skill");
    var r = H.repo("o/look" + i, row.files);
    if (row.change) row.change(r);
    if (row.set) row.set(t);
    var out = await H.look("o/look" + i, "demo");
    assert.equal(out.status, row.status || 200, out.body.error);
    if (row.error) assert.match(out.body.error, row.error);
    else row.check(out.body, r);
    assert.deepEqual(H.leftFolders(), []);
  });
});

var GATE = [
  { name: "without a sign-in", user: null, status: 401 },
  { name: "without the permission for skills", user: { id: "u2", role: "user", permissions: { skills: false } }, status: 403 },
  { name: "a source that is not owner/repository", source: "o", status: 400 },
  { name: "a name that is no plain folder name", skill: "a/b", status: 400 },
];

GATE.forEach(function (row) {
  test("AC11 AC4 the source is refused " + row.name, async function () {
    var from = H.asked.length;
    var out = await H.look(row.source || "o/r", row.skill || "demo", row.user);
    assert.equal(out.status, row.status);
    assert.equal(H.asked.length, from);
  });
});

function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

test("a third look of one person is refused, and a look whose request is closed is ended", { timeout: 30000 }, async function (t) {
  var url = await H.halfWay(t);
  H.repos["o/slow"] = url;
  var running = [H.look("o/slow", "demo"), H.look("o/slow", "demo")];
  await wait(1000);
  var third = await H.look("o/slow", "demo");
  assert.equal(third.status, 429, third.body.error);
  assert.match(third.body.error, /try again in a moment/i);
  assert.ok(H.processesNaming(url).length > 0, "two looks are running");

  running.forEach(function (look) { look.close(); });
  await Promise.all(running);
  await wait(200);
  assert.deepEqual(H.processesNaming(url), []);
  assert.deepEqual(H.leftFolders(), []);
  H.repo("o/after", { "SKILL.md": H.skillMd("demo") });
  H.repos["o/slow"] = H.repos["o/after"];
  assert.equal((await H.look("o/slow", "demo")).status, 200, "their places are free again");
});
