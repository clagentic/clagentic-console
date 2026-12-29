"use strict";
// What a real daemon in os-users mode answers when the access to a project's
// files does not follow a change of who has access to it. The accounts are made
// up and answered by stand-ins for getent and id, every program that changes an
// account or a login is a stand-in too, and setfacl sets real access entries as
// whoever runs it, or fails when a row asks for that. Needs root, to run
// programs under those uids; nothing on the host changes.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SKIP = process.getuid && process.getuid() === 0 ? false : "needs root, to run programs as other accounts";

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-access-")));
fs.chmodSync(SANDBOX, 0o755);

var consoles = require("./helpers/os-users-console")(SANDBOX);
var folder = consoles.folder;
var script = consoles.script;
var person = consoles.person;
var until = consoles.until;

var UIDS = { "fa-own": 52401, "fa-mem": 52402, "fa-adm": 52403, "fa-car": 52404, "fa-gone": 52405 };
var OWN = UIDS["fa-own"];
var MEM = UIDS["fa-mem"];
var FLAGS = folder(["flags"]);
var RECORD = path.join(SANDBOX, "runs");
var REASON = /Operation not supported/;

var PEOPLE = [
  person("own", "user", "fa-own"),
  person("adm", "admin", "fa-adm"),
  person("mem", "user", "fa-mem"),
  person("car", "user", "fa-car"),
];

// The daemon takes the temp folders above the sandbox as closed, as the folders
// above a project are, takes any folder named "a-home" for a home directory,
// and has an agent that starts nothing.
function preload() {
  var file = path.join(SANDBOX, "preload.js");
  var lib = path.join(__dirname, "..", "lib");
  fs.writeFileSync(file, [
    "var fs = require('fs'), path = require('path');",
    "var sandbox = " + JSON.stringify(SANDBOX) + ";",
    "var lstat = fs.lstatSync;",
    "fs.lstatSync = function (p) {",
    "  var st = lstat.apply(fs, arguments);",
    "  if (typeof p === 'string' && p !== sandbox && (sandbox + path.sep).indexOf(p.replace(/\\/$/, '') + path.sep) === 0) st.mode &= ~0o022;",
    "  return st;",
    "};",
    "var osUsers = require(" + JSON.stringify(path.join(lib, "os-users")) + ");",
    "var isHome = osUsers.isHomeDirectory;",
    "osUsers.isHomeDirectory = function (p) { return path.basename(p) === 'a-home' || isHome(p); };",
    "require(" + JSON.stringify(path.join(lib, "yoke")) + ").createAdapters = function () {",
    "  var handle = { pushMessage: function () {}, endInput: function () {}, acceptsMessages: function () { return false; },",
    "    stopPending: function () { return false; }, close: function () {}, abort: function () {} };",
    "  handle[Symbol.asyncIterator] = function () { return { next: function () { return Promise.resolve({ done: true }); } }; };",
    "  var agent = { vendor: 'claude', supportedModels: function () { return Promise.resolve([]); },",
    "    createToolServer: function () { return null; }, createQuery: function () { return Promise.resolve(handle); } };",
    "  return { adapters: { claude: agent }, auth: { claude: true } };",
    "};",
  ].join("\n"), { mode: 0o644 });
  return file;
}

function standIns(name, home) {
  var bin = folder([name, "bin"]);
  var real = function (n) { return childProcess.execFileSync("sh", ["-c", "command -v " + n], { encoding: "utf8" }).trim(); };
  var getent = ["if [ \"$1\" = passwd ]; then case \"$2\" in"];
  var id = ["case \"$*\" in"];
  Object.keys(UIDS).forEach(function (account) {
    var uid = UIDS[account];
    // The account that is gone is answered as unknown.
    if (account === "fa-gone") {
      getent.push("  " + account + "|" + uid + ") exit 2;;");
      id.push("  *" + account + "*) exit 1;;");
      return;
    }
    var itsHome = account === "fa-own" ? home : folder([name, "homes", account]);
    fs.chownSync(itsHome, uid, uid);
    getent.push("  " + account + "|" + uid + ") echo '" + [account, "x", uid, uid, "", itsHome, "/bin/sh"].join(":") + "'; exit 0;;");
    id.push("  '" + account + "'|'-u " + account + "'|'-G " + account + "') echo " + uid + "; exit 0;;");
  });
  script(path.join(bin, "getent"), getent.concat("esac; fi", "exec " + real("getent") + " \"$@\"", "").join("\n"));
  script(path.join(bin, "id"), id.concat("esac", "exec " + real("id") + " \"$@\"", "").join("\n"));
  ["setfacl", "getfacl"].forEach(function (n) {
    var copy = path.join(bin, n + (n === "setfacl" ? ".py" : ""));
    fs.copyFileSync(path.join(__dirname, "helpers", "stand-in-" + n + ".py"), copy);
    fs.chmodSync(copy, 0o755);
  });
  fs.writeFileSync(path.join(bin, "names.json"), JSON.stringify(UIDS), { mode: 0o644 });
  script(path.join(bin, "setfacl"), [
    "uid=$(" + real("id") + " -u)",
    "echo \"$uid $(pwd -P) $*\" >> '" + RECORD + "'",
    "refuse() { echo 'setfacl: .: Operation not supported' >&2; exit 1; }",
    "case \" $* \" in",
    "  *' -x '*) [ -e '" + FLAGS + "/fail-x' ] && refuse ;;",
    "  *' -m '*) while [ -e '" + FLAGS + "/hold' ] && [ \"$uid\" = " + MEM + " ]; do sleep 0.1; done",
    "    [ -e '" + FLAGS + "/fail-m' ] && refuse ;;",
    "esac",
    "exec '" + path.join(bin, "setfacl.py") + "' \"$@\"",
    "",
  ].join("\n"));
  ["su", "loginctl"].forEach(function (n) { script(path.join(bin, n), "exit 0\n"); });
  ["useradd", "usermod", "userdel", "groupadd", "groupmod", "groupdel", "gpasswd", "chpasswd", "passwd", "sudo"]
    .forEach(function (n) { script(path.join(bin, n), "exit 1\n"); });
  script(path.join(bin, "git"), "if [ \"$1\" = clone ]; then exit 0; fi\n" +
    "if [ \"$1\" = init ] && [ -e '" + FLAGS + "/stall-init' ]; then exec sleep 60; fi\nexec " + real("git") + " \"$@\"\n");
  return bin;
}

async function start(name, people, projects, settings) {
  var saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--require " + preload();
  try {
    return await consoles.startConsole(name, {
      people: people,
      projects: projects,
      owner: { uid: OWN, gid: OWN },
      settings: settings === undefined ? { osUsers: true } : settings,
      standIns: function (home) { return standIns(name, home); },
    });
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  }
}

function flag(name, on) {
  if (on) fs.writeFileSync(path.join(FLAGS, name), "", { mode: 0o644 });
  else fs.rmSync(path.join(FLAGS, name), { force: true });
}
async function failing(name, fn) {
  flag(name, true);
  try {
    return await fn();
  } finally {
    flag(name, false);
  }
}
function runs() {
  return fs.existsSync(RECORD) ? fs.readFileSync(RECORD, "utf8").split("\n").filter(Boolean) : [];
}
function forget() {
  fs.writeFileSync(RECORD, "");
  fs.chmodSync(RECORD, 0o666);
}
function pause(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function users(c, who, slug, ids) {
  return c.api(who, "PUT", "/api/admin/projects/" + slug + "/users", { allowedUsers: ids });
}
function owner(c, slug, id) {
  return c.api("adm", "PUT", "/api/admin/projects/" + slug + "/owner", { userId: id });
}

// One field: who, and why. The reason is checked by itself.
function assertTold(answer, key, people) {
  assert.equal(answer.ok, true);
  assert.ok(answer.fileAccess, "nothing is told: " + JSON.stringify(answer));
  assert.equal(answer.fileAccess[key].length, 1, "one entry for one reason");
  assert.deepEqual(answer.fileAccess[key][0].people.slice().sort(), people);
  return answer.fileAccess[key][0].reason;
}

// A link which the console does not follow: it belongs to another account than
// what it leads to.
function refusedLink(dir) {
  fs.renameSync(dir, dir + ".real");
  fs.symlinkSync(dir + ".real", dir);
  fs.lchownSync(dir, MEM, MEM);
}

// Files of an account without access in the project.
function filesOfRoot(dir) {
  for (var i = 0; i < 7; i++) {
    var file = path.join(dir, "root-" + i);
    fs.writeFileSync(file, "x\n", { mode: 0o600 });
    fs.chownSync(file, 0, 0);
  }
}

// An entry of a person without access, on the folder, on a file in it and as
// the default for what is made there.
function entryOfMem(dir) {
  fs.writeFileSync(path.join(dir, "inside"), "x\n");
  fs.chownSync(path.join(dir, "inside"), OWN, OWN);
  childProcess.execFileSync(path.join(SANDBOX, "main", "bin", "setfacl.py"), ["-R", "-m", "u:fa-mem:rwX,d:u:fa-mem:rwX", dir]);
}

function newRepo(dir) {
  childProcess.execFileSync("git", ["init", "-q", dir]);
  childProcess.execFileSync("chown", ["-R", OWN + ":" + OWN, dir]);
  return dir;
}

var PROJECTS = [
  { slug: "team", allowedUsers: ["mem"] },
  { slug: "many", visibility: "public", allowedUsers: ["mem"] },
  { slug: "hand-a" },
  { slug: "hand-b" },
  { slug: "linked", before: refusedLink },
  { slug: "files", before: filesOfRoot },
  { slug: "fine" },
  { slug: "a-home" },
  { slug: "slow" },
  { slug: "wide" },
  { slug: "doubled", allowedUsers: ["own", "mem"] },
  { slug: "solved", allowedUsers: ["mem"] },
  { slug: "outer" },
  { slug: "two", allowedUsers: ["mem", "car"] },
  { slug: "open", visibility: "public" },
  { slug: "alone" },
  { slug: "left", visibility: null, before: entryOfMem },
  { slug: "unsure", allowedUsers: ["mem"] },
];

// A session that starts in `slug` for "mem".
async function startSession(c, slug) {
  var page = await c.listen("mem", slug);
  try {
    page.send({ type: "new_session" });
    await until("a session", function () { return page.of("session_switched").length; });
    page.send({ type: "message", text: "go" });
    await pause(1000);
  } finally {
    page.close();
  }
}

// The nested project is given again, the outer one is not.
async function nested(c, dir, addPath) {
  var added = await c.ask("adm", "fine", { type: "add_project", path: addPath }, "add_project_result");
  assert.equal(added.ok, true, added.error);
  await owner(c, added.slug, "own");
  await users(c, "adm", "outer", ["mem"]);
  await users(c, "adm", added.slug, ["mem"]);
  await startSession(c, added.slug);
  await users(c, "adm", "outer", []);
  forget();
  await startSession(c, added.slug);
  function given(folderPath) {
    return runs().filter(function (line) { return line.split(" ")[1] === folderPath && line.indexOf("u:fa-mem:") !== -1 && line.indexOf("-m") !== -1; });
  }
  // Past the limit the assertion below says what was run.
  await until("the run for the nested project", function () { return given(dir).length; }).catch(function () {});
  assert.ok(given(dir).length, "no run for the nested project\n" + runs().join("\n") + "\n" + c.log());
  assert.deepEqual(given(c.dir("outer")), []);
}

// mem is taken off while the run that gives them access is under way.
async function takenDuringARun(c, removalFails) {
  await users(c, "adm", "slow", []);
  var remover = await c.listen("adm", "fine");
  var giver = await c.listen("own", "fine");
  try {
    flag("hold", true);
    forget();
    await users(c, "own", "slow", ["mem", "car"]);
    await until("the run of mem", function () { return runs().some(function (line) { return line.indexOf(MEM + " ") === 0; }); });
    var answer = await users(c, "adm", "slow", ["car"]);
    assert.deepEqual(answer, { ok: true }, "the removal itself holds");
    flag("fail-x", removalFails);
    flag("hold", false);
    if (removalFails) {
      await until("the message", function () { return remover.of("project_file_access").length; });
    } else {
      await until("the last run", function () { return runs().some(function (line) { return line.indexOf(UIDS["fa-car"] + " ") === 0; }); });
    }
    await pause(700);
    return { remover: remover.of("project_file_access"), giver: giver.of("project_file_access") };
  } finally {
    flag("hold", false);
    flag("fail-x", false);
    remover.close();
    giver.close();
  }
}

var ROWS = [
  { name: "an administrator takes a person off, and the removal fails", run: async function (c) {
    var answer = await failing("fail-x", function () { return users(c, "adm", "team", []); });
    assert.match(assertTold(answer, "kept", ["mem (fa-mem)"]), REASON);
    assert.deepEqual((await c.api("adm", "GET", "/api/admin/projects/team/access")).allowedUsers, []);
  } },
  { name: "the owner takes a person off, and the removal fails", run: async function (c) {
    await users(c, "adm", "team", ["mem"]);
    var answer = await failing("fail-x", function () { return users(c, "own", "team", []); });
    assert.match(assertTold(answer, "kept", ["mem (fa-mem)"]), REASON);
  } },
  { name: "a project made private names everybody who keeps access against the record", run: async function (c) {
    var answer = await failing("fail-x", function () { return c.setVisibility("many", "private"); });
    assert.match(assertTold(answer, "kept", ["car (fa-car)"]), REASON);
  } },
  { name: "another owner over HTTP", run: async function (c) {
    var answer = await failing("fail-x", function () { return owner(c, "hand-a", "mem"); });
    assert.match(assertTold(answer, "kept", ["own (fa-own)"]), REASON);
  } },
  { name: "the owner hands over, and only their page is told, before it is closed", run: async function (c) {
    var own = await c.listen("own", "hand-b");
    var other = await c.listen("adm", "hand-b");
    try {
      flag("fail-x", true);
      own.send({ type: "transfer_project_owner", slug: "hand-b", userId: "mem" });
      await until("the page is closed", function () { return own.of("closed").length; });
      var types = own.got.map(function (msg) { return msg.type; });
      assert.ok(types.indexOf("project_file_access") !== -1, "nothing is told: " + types.join(" "));
      assert.ok(types.indexOf("project_file_access") < types.indexOf("closed"));
      var message = own.of("project_file_access")[0];
      assert.equal(message.slug, "hand-b");
      assert.match(assertTold({ ok: true, fileAccess: message.fileAccess }, "kept", ["own (fa-own)"]), REASON);
      await until("the announcement", function () { return other.of("project_owner_changed").length; });
      assert.deepEqual(other.of("project_file_access"), []);
      assert.equal("fileAccess" in other.of("project_owner_changed")[0], false);
    } finally {
      flag("fail-x", false);
      own.close();
      other.close();
    }
  } },

  { name: "a refused path, a person named and the project made public", run: async function (c) {
    var named = await users(c, "adm", "linked", ["mem"]);
    // The run was for two people: who has access all the same is not known.
    assert.match(assertTold(named, "notGiven", []), /^the link /);
    var opened = await c.setVisibility("linked", "public");
    assert.match(assertTold(opened, "notGiven", []), /^the link /);
  } },
  { name: "a refused path, a project added", run: async function (c) {
    var dir = newRepo(folder(["main", "owner-home", "add-linked"]));
    refusedLink(dir);
    var added = await c.ask("adm", "fine", { type: "add_project", path: dir }, "add_project_result");
    assert.match(assertTold(added, "notGiven", []), /^the link /);
  } },
  { name: "a failing run for several people, of whom some have access, names nobody", run: async function (c) {
    var answer = await failing("fail-m", function () { return users(c, "adm", "unsure", ["mem", "car"]); });
    assert.match(assertTold(answer, "notGiven", []), REASON);
  } },
  { name: "a failing setfacl, a project created", run: async function (c) {
    var created = await failing("fail-m", function () { return c.ask("own", "fine", { type: "create_project", name: "made" }, "add_project_result"); });
    assert.match(assertTold(created, "notGiven", []), REASON);
  } },
  { name: "a failing setfacl, a project cloned", run: async function (c) {
    var cloned = await failing("fail-m", function () {
      return c.ask("own", "fine", { type: "clone_project", url: "https://example.invalid/cloned.git" }, "add_project_result");
    });
    assert.match(assertTold(cloned, "notGiven", []), REASON);
  } },
  { name: "a git init that is ended leaves no folder, and the name can be used again", run: async function (c) {
    var msg = { type: "create_project", name: "late" };
    var page = await c.listen("own", "fine");
    try {
      await failing("stall-init", async function () {
        page.send(msg);
        // Longer than the console's own limit for git init.
        await pause(14000);
        await until("the answer", function () { return page.of("add_project_result").length; });
      });
    } finally {
      page.close();
    }
    var ended = page.of("add_project_result")[0];
    assert.equal(ended.ok, false);
    assert.match(ended.error, /Git took longer than 15 seconds/);
    assert.equal(fs.existsSync(path.join(c.made, "late")), false);
    var again = await c.ask("own", "fine", msg, "add_project_result");
    assert.equal(again.ok, true, again.error);
    assert.equal(again.slug, "late");
  } },
  { name: "files of an account without access are counted, five of them named", run: async function (c) {
    var answer = await users(c, "adm", "files", ["mem"]);
    assert.ok(answer.fileAccess && answer.fileAccess.leftOut, JSON.stringify(answer));
    assert.equal(answer.fileAccess.leftOut.count, 7);
    assert.equal(answer.fileAccess.leftOut.entries.length, 5);
    answer.fileAccess.leftOut.entries.forEach(function (entry) {
      assert.match(entry.name, /^root-\d$/);
      assert.equal(entry.owner, "root");
    });
  } },

  { name: "everything works, the answers carry nothing", run: async function (c) {
    assert.deepEqual(await users(c, "adm", "fine", ["mem"]), { ok: true });
    assert.deepEqual(await users(c, "adm", "fine", []), { ok: true });
    assert.deepEqual(await c.setVisibility("fine", "public"), { ok: true });
    assert.deepEqual(await c.setVisibility("fine", "private"), { ok: true });
    assert.deepEqual(await owner(c, "fine", "mem"), { ok: true });
    var page = await c.listen("mem", "fine");
    try {
      page.send({ type: "transfer_project_owner", slug: "fine", userId: "own" });
      await until("the announcement", function () { return page.of("project_owner_changed").length || page.of("closed").length; });
      await pause(300);
      assert.deepEqual(page.of("project_file_access"), []);
    } finally {
      page.close();
    }
    var dir = newRepo(folder(["main", "owner-home", "add-fine"]));
    var added = await c.ask("own", "fine", { type: "add_project", path: dir }, "add_project_result");
    assert.deepEqual(added, { type: "add_project_result", ok: true, slug: added.slug });
    var created = await c.ask("own", "fine", { type: "create_project", name: "made-fine" }, "add_project_result");
    assert.deepEqual(created, { type: "add_project_result", ok: true, slug: created.slug });
    var cloned = await c.ask("own", "fine", { type: "clone_project", url: "https://example.invalid/fine.git" }, "add_project_result");
    assert.deepEqual(cloned, { type: "add_project_result", ok: true, slug: cloned.slug });
  } },
  { name: "a home directory, which is not shared", run: async function (c) {
    assert.deepEqual(await users(c, "adm", "a-home", ["mem"]), { ok: true });
    assert.deepEqual(await failing("fail-x", function () { return users(c, "adm", "a-home", []); }), { ok: true });
  } },

  { name: "a removal that fails after a run under way is told to who removed", run: async function (c) {
    var told = await takenDuringARun(c, true);
    assert.equal(told.remover.length, 1);
    assert.equal(told.remover[0].slug, "slow");
    assert.match(assertTold({ ok: true, fileAccess: told.remover[0].fileAccess }, "kept", ["mem (fa-mem)"]), REASON);
    assert.deepEqual(told.giver, []);
  } },
  { name: "a removal that holds sends nothing", run: async function (c) {
    var told = await takenDuringARun(c, false);
    assert.deepEqual(told, { remover: [], giver: [] });
  } },

  { name: "a removal from an outer project waits for the runs of a project nested in it", run: async function (c) {
    var dir = newRepo(path.join(c.dir("wide"), "within"));
    var added = await c.ask("adm", "fine", { type: "add_project", path: dir }, "add_project_result");
    assert.equal(added.ok, true, added.error);
    await owner(c, added.slug, "own");
    await users(c, "adm", "wide", ["mem"]);
    var remover = await c.listen("adm", "fine");
    try {
      flag("hold", true);
      forget();
      await users(c, "own", added.slug, ["mem"]);
      await until("the run of mem", function () { return runs().some(function (line) { return line.indexOf(MEM + " " + dir) === 0; }); });
      assert.deepEqual(await users(c, "adm", "wide", []), { ok: true });
      flag("fail-x", true);
      flag("hold", false);
      await until("the message", function () { return remover.of("project_file_access").length; });
      var message = remover.of("project_file_access")[0];
      assert.equal(message.slug, "wide");
      assertTold({ ok: true, fileAccess: message.fileAccess }, "kept", ["mem (fa-mem)"]);
    } finally {
      flag("hold", false);
      flag("fail-x", false);
      remover.close();
    }
  } },

  { name: "the owner taken off the list of named people keeps their entry", run: async function (c) {
    forget();
    await users(c, "adm", "doubled", ["mem"]);
    await pause(500);
    assert.deepEqual(runs().filter(function (line) { return line.indexOf("-x") !== -1; }), []);
  } },
  { name: "a failed removal is repeated by adding and removing the person", run: async function (c) {
    function entered() {
      return childProcess.execFileSync(path.join(c.bin, "getfacl"), [c.dir("solved")], { encoding: "utf8" })
        .indexOf("user:" + MEM + ":") !== -1;
    }
    await users(c, "adm", "solved", []);
    await users(c, "adm", "solved", ["mem"]);
    assertTold(await failing("fail-x", function () { return users(c, "adm", "solved", []); }), "kept", ["mem (fa-mem)"]);
    assert.ok(entered(), "the entry is still there");
    assert.deepEqual(await users(c, "adm", "solved", ["mem"]), { ok: true });
    assert.deepEqual(await users(c, "adm", "solved", []), { ok: true });
    assert.equal(entered(), false);
  } },

  { name: "a project nested in the folder is given again at a session's start", run: async function (c) {
    var dir = newRepo(path.join(c.dir("outer"), "inner"));
    await nested(c, dir, dir);
  } },
  { name: "the same for a nested project reached by a link", run: async function (c) {
    var dir = newRepo(path.join(c.dir("outer"), "behind"));
    var link = path.join(c.home, "to-behind");
    fs.symlinkSync(dir, link);
    fs.lchownSync(link, OWN, OWN);
    await nested(c, dir, link);
  } },

  { name: "a project stored without a visibility, made private by hand: an entry from before is gone", run: async function (c) {
    function held() {
      return [c.dir("left"), path.join(c.dir("left"), "inside")].filter(function (file) {
        return childProcess.execFileSync(path.join(c.bin, "getfacl"), [file], { encoding: "utf8" }).indexOf("user:" + MEM + ":") !== -1;
      });
    }
    assert.equal(held().length, 2);
    assert.deepEqual(await c.setVisibility("left", "private"), { ok: true });
    assert.deepEqual(held(), []);
  } },

  { name: "who can still open the files of a project that is removed", run: async function (c) {
    async function asked(slug) {
      return (await c.ask("adm", "fine", { type: "remove_project_check", slug: slug }, "remove_project_check_result")).stillOpen;
    }
    assert.deepEqual(await asked("two"), { people: ["mem (fa-mem)", "car (fa-car)"], count: 2, public: false });
    assert.deepEqual(await asked("open"), { people: ["adm (fa-adm)", "mem (fa-mem)", "car (fa-car)"], count: 3, public: true });
  } },
  { name: "nothing when nobody else has access or the folder is not shared", run: async function (c) {
    for (var slug of ["alone", "a-home"]) {
      var got = await c.ask("adm", "fine", { type: "remove_project_check", slug: slug }, "remove_project_check_result");
      assert.equal("stillOpen" in got, false, slug);
    }
  } },
  { name: "who may not remove the project is not told the names", run: async function (c) {
    var got = await c.ask("mem", "two", { type: "remove_project_check", slug: "two" }, "error");
    assert.equal(JSON.stringify(got).indexOf("fa-"), -1);
  } },
];

var GONE = [
  { name: "an account that is gone, a person named", run: async function (c) {
    var answer = await users(c, "adm", "team", ["gone"]);
    assert.match(assertTold(answer, "notGiven", ["gone (fa-gone)"]), /./);
  } },
  { name: "an account that is gone, the project made public", run: async function (c) {
    assertTold(await c.setVisibility("team", "public"), "notGiven", ["gone (fa-gone)"]);
  } },
];

function table(name, people, projects, rows) {
  test(name, { skip: SKIP, timeout: 200000 }, async function (t) {
    forget();
    var c = await start(name === "os-users mode: what is told about the files" ? "main" : "gone", people, projects);
    t.after(function () { return c.stop(); });
    for (var row of rows) {
      await t.test(row.name, async function () {
        ["fail-x", "fail-m", "hold"].forEach(function (f) { flag(f, false); });
        await row.run(c);
      });
    }
  });
}

table("os-users mode: what is told about the files", PEOPLE, PROJECTS, ROWS);
table("os-users mode: an account that is gone", PEOPLE.concat([person("gone", "user", "fa-gone")]), [{ slug: "team" }], GONE);

test("a saved change is answered ok when nothing about files can be looked up", function () {
  var report = require("../lib/file-access-report").createFileAccessReport({
    users: { getAllUsers: function () { return []; } },
    access: function () { throw new Error("no record"); },
  });
  // Without a run, as outside os-users mode, nothing is looked up.
  assert.deepEqual(report.answer("p", null, []), { ok: true });
  var run = { ok: true, settled: Promise.resolve({ ok: true }) };
  var said = console.error;
  console.error = function () {};
  try {
    assert.deepEqual(report.answer("p", run, []), { ok: true });
  } finally {
    console.error = said;
  }
});

test("a console without os-users mode tells nothing about files", { timeout: 60000, skip: SKIP }, async function (t) {
  var c = await start("plain", PEOPLE, [{ slug: "two", allowedUsers: ["mem"] }], {});
  t.after(function () { return c.stop(); });
  assert.deepEqual(await users(c, "adm", "two", []), { ok: true });
  assert.deepEqual(await c.setVisibility("two", "public"), { ok: true });
  assert.deepEqual(await c.setVisibility("two", "private"), { ok: true });
  assert.deepEqual(await owner(c, "two", "mem"), { ok: true });
  var got = await c.ask("adm", "two", { type: "remove_project_check", slug: "two" }, "remove_project_check_result");
  assert.equal("stillOpen" in got, false);
});
