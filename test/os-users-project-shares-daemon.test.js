"use strict";
// What a real daemon in os-users mode runs for each act on a project: which
// accounts setfacl sets entries for, as which account, and whose are taken
// away. The accounts are made up and answered by stand-ins for getent and id;
// a stand-in for setfacl writes down its options, folder and uid. Needs root,
// to run programs under those uids; nothing on the host changes.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SKIP = process.getuid && process.getuid() === 0 ? false : "needs root, to run programs as other accounts";

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shares-daemon-")));
fs.chmodSync(SANDBOX, 0o755);

var consoles = require("./helpers/os-users-console")(SANDBOX);
var folder = consoles.folder;
var script = consoles.script;
var person = consoles.person;
var until = consoles.until;

// "clay-newbie" is the account the console asks for when "newbie" is added. It
// is not there until the stand-in for useradd has been asked to make it.
var UIDS = { "share-own": 52301, "share-mem": 52302, "share-adm": 52303, "clay-newbie": 52304 };
var OWN = UIDS["share-own"];
var MEM = UIDS["share-mem"];
var ADM = UIDS["share-adm"];
var NEWBIE = UIDS["clay-newbie"];

function standIns(record, home, name0) {
  var bin = folder([name0, "bin"]);
  var real = function (n) { return childProcess.execFileSync("sh", ["-c", "command -v " + n], { encoding: "utf8" }).trim(); };
  var made = path.join(bin, "made");
  var whenMade = function (name) { return name === "clay-newbie" ? "[ -e '" + made + "' ] || exit 2; " : ""; };
  var getent = ["if [ \"$1\" = passwd ]; then case \"$2\" in"];
  var id = ["case \"$*\" in"];
  Object.keys(UIDS).forEach(function (name) {
    var uid = UIDS[name];
    var itsHome = name === "share-own" ? home : folder([name0, "homes", name]);
    fs.chownSync(itsHome, uid, uid);
    getent.push("  " + name + "|" + uid + ") " + whenMade(name) + "echo '" + [name, "x", uid, uid, "", itsHome, "/bin/sh"].join(":") + "'; exit 0;;");
    id.push("  '" + name + "'|'-u " + name + "'|'-G " + name + "') " + whenMade(name) + "echo " + uid + "; exit 0;;");
  });
  script(path.join(bin, "getent"), getent.concat("esac; fi", "exec " + real("getent") + " \"$@\"", "").join("\n"));
  script(path.join(bin, "id"), id.concat("esac", "exec " + real("id") + " \"$@\"", "").join("\n"));
  script(path.join(bin, "setfacl"), "echo \"$(" + real("id") + " -u) $(pwd -P) $*\" >> '" + record + "'\n");
  script(path.join(bin, "getfacl"), "printf 'user::rwx\\ngroup::r-x\\nother::r-x\\n'\n");
  ["su", "loginctl"].forEach(function (n) { script(path.join(bin, n), "exit 0\n"); });
  script(path.join(bin, "useradd"), "for last; do :; done\n[ \"$last\" = clay-newbie ] || exit 1\n: > '" + made + "'\n");
  script(path.join(bin, "git"), "if [ \"$1\" = clone ]; then exit 0; fi\nexec " + real("git") + " \"$@\"\n");
  return bin;
}

var PEOPLE = [
  person("own", "user", "share-own"),
  person("adm", "admin", "share-adm"),
  person("mem", "user", "share-mem"),
];

var PROJECTS = [
  { slug: "base" },
  { slug: "team" },
  { slug: "handed" },
  { slug: "open", visibility: "public" },
  { slug: "bare-hand", visibility: null },
  { slug: "bare-public", visibility: null },
  { slug: "bare-private", visibility: null },
  { slug: "bare-new", visibility: null },
  { slug: "repeats", allowedUsers: ["mem", "mem", "mem"] },
  { slug: "cleaned" },
];

// The runs that give access, one per account, and the removals, which are the
// console's: an access and a default entry for each name.
function gives(uids, names) {
  var entries = names.slice().sort().join(",");
  return uids.map(function (uid) { return uid + " gives " + entries; });
}
function takes(name) {
  return ["0 takes " + name, "0 takes default " + name];
}
function ran(record, dir) {
  return fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map(function (line) {
    var parts = line.split(" ");
    if (parts[1] !== dir) return null;
    var options = parts.slice(2);
    var removal = options.indexOf("-x");
    if (removal !== -1) return parts[0] + " takes " + (options.indexOf("-d") !== -1 ? "default " : "") + options[removal + 1].slice(2);
    var names = options[options.indexOf("-m") + 1].split(",").filter(function (entry) { return entry.indexOf("d:") !== 0; })
      .map(function (entry) { return entry.split(":")[1]; });
    return parts[0] + " gives " + names.sort().join(",");
  }).filter(Boolean).sort();
}

async function addedOk(c, msg) {
  var res = await c.ask("own", "base", msg, "add_project_result");
  assert.equal(res.ok, true, res.error);
  return res;
}

// `act(c)` does it and returns the folder; `runs` is what setfacl was then run
// for. The rows follow each other on one console.
var ROWS = [
  { name: "a project added", runs: gives([OWN], ["share-own"]), act: async function (c) {
    var added = folder(["daemon", "owner-home", "added"]);
    childProcess.execFileSync("git", ["init", "-q", added]);
    childProcess.execFileSync("chown", ["-R", OWN + ":" + OWN, added]);
    await addedOk(c, { type: "add_project", path: added });
    return added;
  } },
  { name: "a project created", runs: gives([OWN], ["share-own"]), act: async function (c) {
    return path.join(c.made, (await addedOk(c, { type: "create_project", name: "made" })).slug);
  } },
  { name: "a project cloned", runs: gives([OWN], ["share-own"]), act: async function (c) {
    return path.join(c.made, (await addedOk(c, { type: "clone_project", url: "https://example.invalid/cloned.git" })).slug);
  } },
  { name: "a person named", runs: gives([OWN, MEM], ["share-own", "share-mem"]), act: async function (c) {
    await c.api("adm", "PUT", "/api/admin/projects/team/users", { allowedUsers: ["mem"] });
    return c.dir("team");
  } },
  { name: "a person removed", runs: takes("share-mem"), act: async function (c) {
    await c.api("adm", "PUT", "/api/admin/projects/team/users", { allowedUsers: [] });
    return c.dir("team");
  } },
  { name: "a project made public", runs: gives([OWN, MEM, ADM], ["share-own", "share-mem", "share-adm"]), act: async function (c) {
    await c.setVisibility("team", "public");
    return c.dir("team");
  } },
  { name: "a project made private", runs: takes("share-mem"), act: async function (c) {
    await c.setVisibility("team", "private");
    return c.dir("team");
  } },
  { name: "a project handed over", runs: takes("share-own").concat(gives([OWN, MEM], ["share-mem"])), act: async function (c) {
    await c.api("adm", "PUT", "/api/admin/projects/handed/owner", { userId: "mem" });
    return c.dir("handed");
  } },
  { name: "a project stored without a visibility, handed over", runs: takes("share-own").concat(gives([OWN, MEM], ["share-mem"])), act: async function (c) {
    await c.api("adm", "PUT", "/api/admin/projects/bare-hand/owner", { userId: "mem" });
    return c.dir("bare-hand");
  } },
  { name: "a project stored without a visibility, made public", runs: gives([OWN, MEM, ADM], ["share-own", "share-mem", "share-adm"]), act: async function (c) {
    await c.setVisibility("bare-public", "public");
    return c.dir("bare-public");
  } },
  { name: "a project stored without a visibility, made private by hand", runs: takes("share-mem"), act: async function (c) {
    await c.setVisibility("bare-private", "private");
    return c.dir("bare-private");
  } },
  { name: "a list saved with repeats before, emptied: one removal for the person", runs: takes("share-mem"), act: async function (c) {
    await c.api("adm", "PUT", "/api/admin/projects/repeats/users", { allowedUsers: [] });
    return c.dir("repeats");
  } },
  { name: "a list with a repeat, an unknown id and a number is saved as each known person once", runs: gives([OWN, MEM], ["share-own", "share-mem"]), act: async function (c) {
    await c.api("own", "PUT", "/api/admin/projects/cleaned/users", { allowedUsers: ["mem", "mem", "nobody", 7] });
    assert.deepEqual((await c.api("adm", "GET", "/api/admin/projects/cleaned/access")).allowedUsers, ["mem"]);
    return c.dir("cleaned");
  } },
  { name: "a new account, in a public project",
    runs: gives([OWN, MEM, ADM, NEWBIE], ["share-own", "share-mem", "share-adm", "clay-newbie"]),
    act: async function (c) {
      await c.api("adm", "POST", "/api/admin/users", { username: "newbie" });
      return c.dir("open");
    } },
  { name: "a new account is given nothing in a project stored without a visibility", runs: [], keep: true,
    act: async function (c) { return c.dir("bare-new"); } },
];

// The same for an account that is made when the console starts.
var STARTED = [
  { name: "an account made at the start is given the public project", dir: "open",
    runs: gives([OWN, NEWBIE], ["share-own", "clay-newbie"]) },
  { name: "and nothing in a project stored without a visibility", dir: "bare-new", runs: [] },
];

test("os-users mode: what each act on a project runs", { skip: SKIP, timeout: 120000 }, async function (t) {
  var record = path.join(SANDBOX, "runs");
  fs.writeFileSync(record, "");
  fs.chmodSync(record, 0o666);
  var c = await consoles.startConsole("daemon", {
    people: PEOPLE,
    projects: PROJECTS,
    owner: { uid: OWN, gid: OWN },
    settings: { osUsers: true },
    standIns: function (home) { return standIns(record, home, "daemon"); },
  });
  t.after(function () { return c.stop(); });

  for (var row of ROWS) {
    await t.test(row.name, async function () {
      // `keep`: the row looks at what the one before it ran.
      if (!row.keep) fs.writeFileSync(record, "");
      var dir = await row.act(c);
      var expected = row.runs.slice().sort();
      try {
        await until(row.name, function () { return ran(record, dir).length >= expected.length; });
      } catch (e) {
        throw new Error(e.message + ": got " + JSON.stringify(ran(record, dir)) + "\n" + c.log());
      }
      // A run too many would follow the last one at once.
      await new Promise(function (resolve) { setTimeout(resolve, 300); });
      assert.deepEqual(ran(record, dir), expected);
    });
  }
});

test("os-users mode: what an account made at the start is given", { skip: SKIP, timeout: 120000 }, async function (t) {
  var record = path.join(SANDBOX, "start-runs");
  fs.writeFileSync(record, "");
  fs.chmodSync(record, 0o666);
  var c = await consoles.startConsole("start", {
    people: [person("own", "user", "share-own"), person("newbie", "user")],
    projects: [{ slug: "bare-new", visibility: null }, { slug: "open", visibility: "public" }],
    owner: { uid: OWN, gid: OWN },
    settings: { osUsers: true },
    standIns: function (home) { return standIns(record, home, "start"); },
  });
  t.after(function () { return c.stop(); });
  await until("the start-up check", function () { return /Startup OS users check complete/.test(c.log()); });
  await new Promise(function (resolve) { setTimeout(resolve, 1000); });
  for (var row of STARTED) {
    await t.test(row.name, function () { assert.deepEqual(ran(record, c.dir(row.dir)), row.runs.slice().sort()); });
  }
});
