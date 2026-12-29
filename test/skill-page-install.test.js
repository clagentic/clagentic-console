"use strict";
// An install from the Skills page puts exactly the files of one commit in
// place, or nothing. One table, through POST /api/install-skill and
// /api/uninstall-skill, over repositories the test makes itself.

var H = require("./helpers/skill-repo");
var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var source = H.sourceModule();

var SCRIPT = "#!/bin/sh\necho one\n";
function skillFiles(extra) {
  return Object.assign({
    "skills/demo/SKILL.md": H.skillMd("demo"),
    "skills/demo/run.sh": { text: SCRIPT, mode: 0o755 },
    "skills/demo/notes/metadata.json": "{}\n",
    "README.md": "not part of the skill\n",
  }, extra);
}

var AGENTS = path.join(".agents", "skills", "demo");
var CLAUDE = path.join(".claude", "skills", "demo");

function records() {
  var file = path.join(require("../lib/config").CONFIG_DIR, "skill-installs.json");
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

function recordOf(base) {
  return records().filter(function (r) { return r.dir === path.join(base, AGENTS); });
}

function assertPlaced(base, commitFiles) {
  assert.equal(fs.readlinkSync(path.join(base, CLAUDE)), path.join("..", "..", AGENTS));
  var placed = H.snapshot(path.join(base, AGENTS));
  var want = {};
  Object.keys(commitFiles).filter(function (n) { return n.indexOf("skills/demo/") === 0; }).forEach(function (n) {
    var f = typeof commitFiles[n] === "string" ? { text: commitFiles[n] } : commitFiles[n];
    want[n.slice("skills/demo/".length)] = (f.mode === 0o755 ? "x " : "- ") + Buffer.from(f.text).toString("base64");
  });
  Object.keys(placed).forEach(function (n) { if (placed[n] === "folder") delete placed[n]; });
  assert.deepEqual(placed, want);
}

["project", "global"].forEach(function (scope) {
  test("AC2 AC7 AC9 " + scope + ": the commit that was shown is installed, not the newer one, and recorded", async function () {
    var r = H.repo("o/pin-" + scope, skillFiles());
    var p = H.project("pin-" + scope);
    var base = scope === "global" ? H.HOME : p.cwd;
    H.commit(r.dir, { "skills/demo/run.sh": { text: "#!/bin/sh\necho two\n", mode: 0o755 }, "skills/demo/new.txt": "later\n" });
    var out = await p.install({ source: "o/pin-" + scope, skill: "demo", commit: r.head, scope: scope });
    assert.equal(out.success, true, out.error);
    assertPlaced(base, skillFiles());

    var rec = recordOf(base);
    assert.equal(rec.length, 1);
    assert.deepEqual([rec[0].person, rec[0].scope, rec[0].project, rec[0].source, rec[0].skill, rec[0].commit, rec[0].folder],
      ["u1", scope, scope === "project" ? p.cwd : null, "o/pin-" + scope, "demo", r.head, "skills/demo"]);
    assert.ok(Date.parse(rec[0].at));
    var run = rec[0].files.filter(function (f) { return f.path === "run.sh"; })[0];
    assert.equal(run.mode, "100755");
    assert.equal(run.blob, H.git(r.dir, ["rev-parse", r.head + ":skills/demo/run.sh"]));
    assert.equal(run.sha256, require("crypto").createHash("sha256").update(SCRIPT).digest("hex"));

    var gone = await p.call("POST", "/api/uninstall-skill", { skill: "demo", scope: scope });
    assert.equal(gone.status, 200, gone.body);
    assert.ok(!fs.existsSync(path.join(base, AGENTS)), "the folder the install made is gone");
    assert.throws(function () { fs.lstatSync(path.join(base, CLAUDE)); }, { code: "ENOENT" });
    assert.deepEqual(recordOf(base), []);
  });
});

var NOTHING = [
  { name: "the commit cannot be fetched any more", error: /could not fetch the commit/i,
    body: function () { return { commit: "0".repeat(40) }; } },
  { name: "the skill is not in the commit", error: /no skill named "demo"/i,
    body: function (r) { fs.rmSync(path.join(r.dir, "skills"), { recursive: true }); return { commit: H.commit(r.dir, {}) }; } },
  { name: "the network fails half way", error: /could not fetch the commit.*longer than/i,
    set: async function (t) {
      var url = await H.halfWay(t);
      t.after(function () { assert.deepEqual(H.processesNaming(url), [], "git and its helper are gone"); });
      var ms = source.LIMITS.fetchMs;
      source.LIMITS.fetchMs = 1500;
      t.after(function () { source.LIMITS.fetchMs = ms; });
      H.repos["o/nothing"] = url;
    } },
  { name: "a limit is passed", error: /more than 2 files/,
    set: function (t) {
      var files = source.LIMITS.files;
      source.LIMITS.files = 2;
      t.after(function () { source.LIMITS.files = files; });
    } },
  // The new folder is in place when the link fails: it has to go out again.
  { name: "the link cannot be written", error: /EACCES|EPERM|ENOENT/,
    set: function (t, base) {
      var links = path.join(base, ".claude", "skills");
      fs.renameSync(links, links + ".kept");
      fs.symlinkSync("/proc/self/fdinfo", links);
      t.after(function () { fs.rmSync(links); fs.renameSync(links + ".kept", links); });
    } },
];

NOTHING.forEach(function (row, i) {
  test("AC3 nothing changes when " + row.name, async function (t) {
    var r = H.repo("o/nothing", skillFiles());
    var p = H.project("nothing-" + i);
    var first = await p.install({ source: "o/nothing", skill: "demo", commit: r.head, scope: "project" });
    assert.equal(first.success, true, first.error);
    var before = H.snapshot(path.join(p.cwd, ".agents"));
    var recorded = recordOf(p.cwd);
    assert.equal(recorded.length, 1);
    var newer = H.commit(r.dir, { "skills/demo/new.txt": "later\n" });
    if (row.set) await row.set(t, p.cwd);
    var body = Object.assign({ source: "o/nothing", skill: "demo", commit: newer, scope: "project" }, row.body && row.body(r));
    var out = await p.install(body);
    assert.equal(out.success, false);
    assert.match(out.error, row.error);
    assert.deepEqual(H.snapshot(path.join(p.cwd, ".agents")), before);
    assert.deepEqual(recordOf(p.cwd), recorded);
    assert.deepEqual(H.leftFolders(), []);
  });
});

var GOOD = { source: "o/refused", skill: "demo", commit: "a".repeat(40), scope: "project" };
var REFUSED = [
  { name: "no commit, as a page from before the update asks", body: { url: "https://github.com/o/refused", commit: undefined, source: undefined }, error: /reload the page/i },
  { name: "a commit inside a list", body: { commit: ["a".repeat(40)] }, error: /commit/i },
  { name: "a short commit", body: { commit: "abc1234" }, error: /commit/i },
  { name: "a branch name for the commit", body: { commit: "main" }, error: /commit/i },
  { name: "a source with a third part", body: { source: "o/r/tree" }, error: /owner\/repository/ },
  { name: "a source that is an address", body: { source: "https://example.invalid/o/r" }, error: /owner\/repository/ },
  { name: "a repository named ..", body: { source: "o/.." }, error: /owner\/repository/ },
  { name: "a name that is a path", body: { skill: "../demo" }, error: /skill name/ },
  { name: "a scope that is neither", body: { scope: "everywhere" }, error: /global or project/ },
];

REFUSED.forEach(function (row, i) {
  test("AC4 refused and nothing fetched: " + row.name, async function () {
    var p = H.project("refused-" + i);
    var from = H.asked.length;
    var res = await p.call("POST", "/api/install-skill", Object.assign({}, GOOD, row.body));
    assert.equal(res.status, 400, res.body);
    assert.match(JSON.parse(res.body).error, row.error);
    assert.equal(H.asked.length, from);
    assert.deepEqual(H.snapshot(p.cwd), {});
  });
});

test("AC7 a folder and a link of the same name are replaced; AC8 a folder the console did not make stays", async function () {
  var r = H.repo("o/replace", skillFiles());
  var p = H.project("replace");
  var own = path.join(p.cwd, CLAUDE);
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, "SKILL.md"), "made by hand\n");
  var out = await p.install({ source: "o/replace", skill: "demo", commit: r.head, scope: "project" });
  assert.equal(out.success, true, out.error);
  assertPlaced(p.cwd, skillFiles());
  assert.deepEqual(fs.readdirSync(path.join(p.cwd, ".claude", "skills")), ["demo"], "nothing is left beside it");
  assert.deepEqual(fs.readdirSync(path.join(p.cwd, ".agents", "skills")), ["demo"]);

  var other = H.project("by-hand");
  var made = path.join(other.cwd, AGENTS);
  fs.mkdirSync(made, { recursive: true });
  fs.mkdirSync(path.join(other.cwd, CLAUDE), { recursive: true });
  fs.writeFileSync(path.join(other.cwd, CLAUDE, "SKILL.md"), "made by hand\n");
  var gone = await other.call("POST", "/api/uninstall-skill", { skill: "demo", scope: "project" });
  assert.equal(gone.status, 200, gone.body);
  assert.ok(fs.existsSync(made));
  assert.ok(!fs.existsSync(path.join(other.cwd, CLAUDE)));
});

test("AC7 .claude/skills that is .agents/skills gets no link over the folder", async function () {
  var r = H.repo("o/shared", skillFiles());
  var p = H.project("shared");
  fs.mkdirSync(path.join(p.cwd, ".agents", "skills"), { recursive: true });
  fs.mkdirSync(path.join(p.cwd, ".claude"));
  fs.symlinkSync(path.join("..", ".agents", "skills"), path.join(p.cwd, ".claude", "skills"));
  var out = await p.install({ source: "o/shared", skill: "demo", commit: r.head, scope: "project" });
  assert.equal(out.success, true, out.error);
  assert.ok(fs.lstatSync(path.join(p.cwd, AGENTS)).isDirectory());
  assert.equal(fs.readFileSync(path.join(p.cwd, CLAUDE, "run.sh"), "utf8"), SCRIPT);
});

var MARKER = path.join(H.SANDBOX, "a-program-of-the-repository-ran");

// Which files of a commit end up in the skill's folder, or why none do.
var FOUND = [
  { name: "AC5 a folder with another name than the skill",
    files: { "a/other/SKILL.md": H.skillMd("demo"), "a/demo/SKILL.md": H.skillMd("not-demo") }, placed: ["SKILL.md"] },
  { name: "AC5 a comment behind the name is not part of it",
    files: { "a/SKILL.md": "---\nname: demo # the one\n---\n" }, placed: ["SKILL.md"] },
  { name: "AC5 a skill at the root of its repository",
    files: { "SKILL.md": H.skillMd("demo"), "src/x.js": "1\n" }, placed: ["SKILL.md", "src", "src/x.js"] },
  { name: "AC5 two skills of one name",
    files: { "a/SKILL.md": H.skillMd("demo"), "b/SKILL.md": H.skillMd("demo") }, error: /name is not clear/ },
  { name: "AC6 links, a submodule and names that lead out are never written",
    files: { "skills/demo/SKILL.md": H.skillMd("demo"), "skills/demo/out": { link: "../../../etc/passwd" } },
    change: H.addOddEntries, placed: ["SKILL.md"] },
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
    placed: [".gitattributes", "SKILL.md"] },
  { name: "AC3 what is left out counts towards the limit of files",
    files: { "skills/demo/SKILL.md": H.skillMd("demo"), "skills/demo/a": { link: "x" }, "skills/demo/b": { link: "y" } },
    set: function (t) {
      var files = source.LIMITS.files;
      source.LIMITS.files = 2;
      t.after(function () { source.LIMITS.files = files; });
    },
    error: /more than 2 files/ },
];

FOUND.forEach(function (row, i) {
  test(row.name, async function (t) {
    var r = H.repo("o/found" + i, row.files);
    if (row.change) row.change(r);
    if (row.set) row.set(t);
    var p = H.project("found-" + i);
    var out = await p.install({ source: "o/found" + i, skill: "demo", commit: r.head, scope: "project" });
    if (row.error) assert.match(out.error, row.error);
    else assert.equal(out.success, true, out.error);
    assert.deepEqual(Object.keys(H.snapshot(path.join(p.cwd, AGENTS))).sort(), row.placed || []);
    assert.ok(!fs.existsSync(MARKER));
    assert.ok(!fs.existsSync(path.join(p.cwd, AGENTS, "..", "evil")), "nothing beside the skill's folder");
  });
});

test("AC3 two installs of one skill into one place at once are done one after the other", async function (t) {
  var childProcess = require("child_process");
  var spawn = childProcess.spawn;
  var running = 0;
  var most = 0;
  childProcess.spawn = function () {
    var child = spawn.apply(this, arguments);
    most = Math.max(most, ++running);
    child.on("close", function () { running--; });
    return child;
  };
  t.after(function () { childProcess.spawn = spawn; });
  var r = H.repo("o/twice", skillFiles());
  var p = H.project("twice");
  var want = { source: "o/twice", skill: "demo", commit: r.head, scope: "project" };
  for (var i = 0; i < 4; i++) {
    var round = await Promise.all([p.call("POST", "/api/install-skill", want), p.call("POST", "/api/install-skill", want)]);
    assert.deepEqual(round.map(function (res) { return res.status; }), [200, 200]);
    var ends = (await p.ended(2 * (i + 1))).slice(2 * i);
    assert.deepEqual(ends.map(function (msg) { return msg.error || msg.success; }), [true, true]);
    assertPlaced(p.cwd, skillFiles());
  }
  assert.equal(most, 1, "one process at a time");
});

test("AC7 AC8 what is not a skill is neither replaced nor removed, also behind a linked folder", async function () {
  var r = H.repo("o/own", skillFiles());
  var p = H.project("own");
  var theirs = path.join(p.cwd, "elsewhere", "demo");
  fs.mkdirSync(theirs, { recursive: true });
  fs.writeFileSync(path.join(theirs, "keep.txt"), "mine\n");
  fs.mkdirSync(path.join(p.cwd, ".claude"));
  fs.symlinkSync(path.join("..", "elsewhere"), path.join(p.cwd, ".claude", "skills"));
  var before = H.snapshot(p.cwd);
  var out = await p.install({ source: "o/own", skill: "demo", commit: r.head, scope: "project" });
  assert.equal(out.success, false);
  assert.ok(out.error.indexOf(path.join(p.cwd, CLAUDE)) !== -1, out.error);
  var gone = await p.call("POST", "/api/uninstall-skill", { skill: "demo", scope: "project" });
  assert.equal(gone.status, 500, gone.body);
  assert.match(JSON.parse(gone.body).error, /not a skill/);
  assert.deepEqual(H.snapshot(p.cwd), before);
});

test("AC7 AC8 a skill only in .agents/skills is listed; the console takes it away only when it made it", async function () {
  var r = H.repo("o/listed", skillFiles());
  var p = H.project("listed");
  var made = await p.install({ source: "o/listed", skill: "demo", commit: r.head, scope: "project" });
  assert.equal(made.success, true, made.error);
  fs.rmSync(path.join(p.cwd, CLAUDE));
  var other = path.join(p.cwd, ".agents", "skills", "by-hand");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "SKILL.md"), H.skillMd("by-hand"));
  async function listed() {
    var found = JSON.parse((await p.call("GET", "/api/installed-skills")).body).installed;
    return ["demo", "by-hand"].map(function (name) { return found[name] && [found[name].scope, found[name].kept || []]; });
  }
  assert.deepEqual(await listed(), [["project", []], ["project", ["project"]]]);
  for (var name of ["demo", "by-hand"]) await p.call("POST", "/api/uninstall-skill", { skill: name, scope: "project" });
  assert.deepEqual(await listed(), [undefined, ["project", ["project"]]]);
});
