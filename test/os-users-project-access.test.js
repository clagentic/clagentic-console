"use strict";
// Where setfacl runs when the console grants or revokes access to a project,
// and what the os-users set-up in the terminal menu shows for a project.
//
// One table, each row driven through grantProjectAccess() and
// revokeProjectAccess(). A stand-in setfacl, first on PATH, writes down its
// options and the folder its last argument names. Who a link and a folder
// belong to, and who may write in a folder, is given at the fs boundary, so no
// row needs root or a second account, depends on the umask, or uses a uid that
// has to exist.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-access-")));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
fs.mkdirSync(process.env.CLAGENTIC_CONSOLE_HOME);

var BIN = path.join(SANDBOX, "bin");
var CALLS = path.join(SANDBOX, "setfacl-calls");
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, "setfacl"), [
  "#!/bin/sh",
  "for last; do :; done",
  "if [ -n \"$FAILURE\" ]; then echo \"$FAILURE\" >&2; exit 1; fi",
  "if [ -n \"$EXCHANGE\" ] && [ ! -e \"$EXCHANGE.before\" ]; then mv \"$EXCHANGE\" \"$EXCHANGE.before\" && mkdir \"$EXCHANGE\"; fi",
  "if [ -e .refuse ]; then echo 'setfacl: ./.refuse: Operation not permitted' >&2; exit 1; fi",
  "echo \"$*|$(stat -L -c %i \"$last\")\" >> \"$SETFACL_CALLS\"",
  "",
].join("\n"), { mode: 0o755 });
// A folder without entries beyond its mode.
fs.writeFileSync(path.join(BIN, "getfacl"), "#!/bin/sh\nprintf 'user::rwx\\ngroup::r-x\\nother::r-x\\n'\n", { mode: 0o755 });
process.env.PATH = BIN + path.delimiter + process.env.PATH;
process.env.SETFACL_CALLS = CALLS;

var osUsers = require("../lib/os-users");
var shares = require("../lib/project-shares");

var OWNER_UID = 61001;
var OTHER_UID = 61002;
var CONSOLE_UID = 61003;

// alice owns the folders of the rows. Her runs keep the identity of this
// process, so no account is needed on the host.
osUsers.resolveOsUserInfo = function (name) { return { uid: OWNER_UID, gid: OWNER_UID, user: name, groups: [] }; };
osUsers.resolveOsUserInfoByUid = function (uid) { return { uid: uid, gid: uid, user: String(uid), groups: [] }; };
osUsers.asUser = function (info, command, args, options) {
  return { command: command, args: args, options: Object.assign({}, options, { env: process.env }) };
};
// A home directory by its path. A link into HOME_FOLDER reads as leading
// there, and opening that path opens HOME_FOLDER.
var HOME_PATH = "/home/project-access-nobody";
var HOME_FOLDER = path.join(SANDBOX, "home-stand-in");
fs.mkdirSync(HOME_FOLDER);

var GRANT = ["-R -m u:alice:rwX,d:u:alice:rwX"];
var REVOKE = ["-R -x u:alice", "-R -d -x u:alice"];

// `w.linkOwners` and `w.folderOwners` map a path to the uid it reads as
// belonging to: the first when it is looked at, the second when it is opened. A
// folder that is looked at is the console account's with mode 755, unless
// `w.linkOwners` or `w.modes` say otherwise. What the console logs is collected
// in `w.lines`. The world lasts until `fn` is over, also when it returns a
// promise.
function inWorld(w, fn) {
  var real = { lstatSync: fs.lstatSync, fstatSync: fs.fstatSync, openSync: fs.openSync, readlinkSync: fs.readlinkSync };
  var realConsole = { log: console.log, error: console.error };
  var geteuid = process.geteuid;
  var homeFds = new Set();
  function given(st, uid) { return uid === undefined ? st : Object.assign(st, { uid: uid }); }
  function at(fd) { return real.readlinkSync.call(fs, "/proc/self/fd/" + fd); }
  fs.lstatSync = function (p) {
    var st = real.lstatSync.apply(fs, arguments);
    if (!st.isDirectory()) return given(st, w.linkOwners[p]);
    var mode = w.modes && w.modes[p] !== undefined ? w.modes[p] : 0o755;
    st.mode = (st.mode & ~0o7777) | mode;
    return given(st, w.linkOwners[p] === undefined ? CONSOLE_UID : w.linkOwners[p]);
  };
  fs.fstatSync = function (fd) { return given(real.fstatSync.apply(fs, arguments), w.folderOwners[at(fd)]); };
  fs.openSync = function (p, flags, mode) {
    if (p !== HOME_PATH) return real.openSync.apply(fs, arguments);
    var fd = real.openSync.call(fs, HOME_FOLDER, flags, mode);
    homeFds.add("/proc/self/fd/" + fd);
    return fd;
  };
  fs.readlinkSync = function (p) {
    if (homeFds.has(p)) return HOME_PATH;
    var target = real.readlinkSync.apply(fs, arguments);
    return target === HOME_FOLDER ? HOME_PATH : target;
  };
  process.geteuid = function () { return CONSOLE_UID; };
  console.log = console.error = function (line) { w.lines.push(String(line)); };
  function leave() {
    Object.assign(fs, real);
    Object.assign(console, realConsole);
    process.geteuid = geteuid;
  }
  var result;
  try { result = fn(); } catch (e) { leave(); throw e; }
  if (result && result.then) return result.finally(leave);
  leave();
  return result;
}

function folderIn(base) {
  var folder = path.join(base, "area", "project");
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

// Each returns { project, folder, link }: the stored path, the folder it leads
// to, and the link on the way, if there is one.
function plain(base) {
  var folder = folderIn(base);
  return { project: folder, folder: folder };
}
function lastPartLink(base) {
  var folder = folderIn(base);
  var link = path.join(base, "project");
  fs.symlinkSync(folder, link);
  return { project: link, folder: folder, link: link };
}
function folderAboveLink(base) {
  var folder = folderIn(base);
  var link = path.join(base, "alias");
  fs.symlinkSync("area", link);
  return { project: path.join(link, "project"), folder: folder, link: link };
}
function homeLink(base) {
  var link = path.join(base, "project");
  fs.symlinkSync(HOME_FOLDER, link);
  return { project: link, folder: HOME_FOLDER, link: link };
}

function linkInFolder(base) {
  var folder = folderIn(base);
  var above = path.join(base, "in");
  fs.mkdirSync(above);
  var link = path.join(above, "project");
  fs.symlinkSync(folder, link);
  return { project: link, folder: folder, link: link, above: above };
}
function linkUnderFolder(base) {
  var folder = folderIn(base);
  var above = path.join(base, "higher");
  fs.mkdirSync(path.join(above, "in"), { recursive: true });
  var link = path.join(above, "in", "alias");
  fs.symlinkSync(path.join("..", "..", "area"), link);
  return { project: path.join(link, "project"), folder: folder, link: link, above: above };
}

function linkReason(s) { return "the link " + s.link + " belongs to another account"; }
function liesInAnothers(s) { return "the link " + s.link + " lies in " + s.above + ", which belongs to another account"; }
function liesInWritable(s) { return "the link " + s.link + " lies in " + s.above + ", where other accounts may write"; }
function refusedFor(reason) {
  return {
    run: "gr", calls: [],
    lines: function (s) {
      return [
        "[os-users] ACL access for alice not granted on " + s.project + ": " + reason(s),
        "[os-users] ACL access for alice was not changed on " + s.project + ": " + reason(s),
      ];
    },
    results: function (s) { return [{ ok: false, reason: reason(s) }, { ok: false, reason: reason(s) }]; },
  };
}
function granted(s) { return "[os-users] Granted ACL access for alice on " + s.project; }
function revoked(s) { return "[os-users] Revoked ACL access for alice on " + s.project; }
function doneLines(s) { return [granted(s), revoked(s)]; }
var OK = { ok: true };
function allDone(n) { return function () { return new Array(n).fill(OK); }; }

// `linkUid` is who the link belongs to; the folder belongs to OWNER_UID.
// `aboveUid` and `aboveMode` are those of the folder a row names as `above`.
// `calls` are the options setfacl got, each time in the folder of the row.
var ROWS = [
  Object.assign({ name: "a link of another account as the last part", make: lastPartLink, linkUid: OTHER_UID }, refusedFor(linkReason)),
  Object.assign({ name: "a link of another account above the folder", make: folderAboveLink, linkUid: OTHER_UID }, refusedFor(linkReason)),
  Object.assign({ name: "a link of uid 0 in a folder of another account", make: linkInFolder, linkUid: 0, aboveUid: OTHER_UID }, refusedFor(liesInAnothers)),
  Object.assign({ name: "a link of uid 0 with a folder of another account higher up", make: linkUnderFolder, linkUid: 0, aboveUid: OTHER_UID }, refusedFor(liesInAnothers)),
  Object.assign({ name: "a link of uid 0 in a folder of uid 0 that its group may write in", make: linkInFolder, linkUid: 0, aboveUid: 0, aboveMode: 0o775 }, refusedFor(liesInWritable)),
  Object.assign({ name: "a link of uid 0 in a folder of the console's account that others may write in", make: linkInFolder, linkUid: 0, aboveUid: CONSOLE_UID, aboveMode: 0o757 }, refusedFor(liesInWritable)),
  Object.assign({ name: "a link of uid 0 in a folder of uid 0 that others may write in, with the sticky bit", make: linkInFolder, linkUid: 0, aboveUid: 0, aboveMode: 0o1777 }, refusedFor(liesInWritable)),
  { name: "a link of the folder's owner in that owner's folder that its group may write in", make: linkInFolder, linkUid: OWNER_UID, aboveUid: OWNER_UID, aboveMode: 0o775, run: "gr", calls: GRANT.concat(REVOKE), lines: doneLines, results: allDone(2) },
  { name: "a link of uid 0", make: lastPartLink, linkUid: 0, run: "gr", calls: GRANT.concat(REVOKE), lines: doneLines, results: allDone(2) },
  { name: "a link of the console's account", make: folderAboveLink, linkUid: CONSOLE_UID, run: "gr", calls: GRANT.concat(REVOKE), lines: doneLines, results: allDone(2) },
  { name: "a link of the folder's owner", make: lastPartLink, linkUid: OWNER_UID, run: "gr", calls: GRANT.concat(REVOKE), lines: doneLines, results: allDone(2) },
  { name: "no link: granted twice, revoked, granted again", make: plain, run: "ggrg", calls: GRANT.concat(REVOKE, GRANT),
    lines: function (s) { return doneLines(s).concat(granted(s)); }, results: allDone(4) },
  { name: "another folder takes the path after the check", make: plain, run: "g", exchange: true, calls: GRANT,
    lines: function (s) { return [granted(s)]; }, results: allDone(1) },
  { name: "a link of uid 0 to a home directory: not granted", make: homeLink, linkUid: 0, run: "g", calls: [],
    lines: function (s) { return ["[os-users] Skipping ACL for home directory: " + s.project]; },
    results: function () { return [{ ok: false, reason: "home directory, skipped" }]; } },
  { name: "a link of uid 0 to a home directory: revoked there", make: homeLink, linkUid: 0, run: "r", calls: REVOKE,
    lines: function (s) { return [revoked(s)]; } },
  { name: "setfacl fails", make: plain, run: "gr", failure: "setfacl: .: Read-only file system", calls: [],
    lines: function (s) {
      return ["grant", "revoke"].map(function (what) {
        return "[os-users] Failed to " + what + " ACL access for alice on " + s.project + ": setfacl: .: Read-only file system\n";
      });
    },
    results: function () { return new Array(2).fill({ ok: false, reason: "setfacl: .: Read-only file system" }); } },
  { name: "setfacl is not installed", make: plain, run: "g", path: path.join(SANDBOX, "no-programs"), calls: [],
    results: function () { return [{ ok: false, reason: "setfacl is not installed" }]; } },
];

test("setfacl for a project: where it runs, and when it is not started", async function (t) {
  for (var i = 0; i < ROWS.length; i++) {
    var row = ROWS[i];
    await t.test(row.name, function () {
      var base = fs.mkdtempSync(path.join(SANDBOX, "row-"));
      var s = row.make(base);
      var w = { linkOwners: {}, folderOwners: {}, modes: {}, lines: [] };
      if (s.link) w.linkOwners[s.link] = row.linkUid;
      if (s.above) w.linkOwners[s.above] = row.aboveUid;
      if (s.above) w.modes[s.above] = row.aboveMode;
      if (s.folder) w.folderOwners[s.folder] = OWNER_UID;
      var inode = s.folder && String(fs.statSync(s.folder).ino);
      var realPath = process.env.PATH;
      if (row.exchange) process.env.EXCHANGE = s.folder;
      if (row.failure) process.env.FAILURE = row.failure;
      if (row.path) process.env.PATH = row.path;
      var results = [];
      fs.writeFileSync(CALLS, "");
      try {
        inWorld(w, function () {
          row.run.split("").forEach(function (step) {
                        results.push(step === "g" ? shares.grantSessionAccess(s.project, "alice", function () { return []; })
              : shares.revokeProjectAccess(s.project, "alice"));
          });
        });
      } finally {
        delete process.env.EXCHANGE;
        delete process.env.FAILURE;
        process.env.PATH = realPath;
      }
      var calls = fs.readFileSync(CALLS, "utf8").split("\n").filter(Boolean).map(function (line) {
        var parts = line.split("|");
        return [parts[0].slice(0, parts[0].lastIndexOf(" ")), parts[1]];
      });
      assert.deepEqual(calls, row.calls.map(function (options) { return [options, inode]; }));
      if (row.lines) assert.deepEqual(w.lines, row.lines(s));
      else assert.match(w.lines.join("\n"), /setfacl is not installed[\s\S]*Install it with: /);
      // Without `results` the row holds only what setfacl got and the log.
      if (row.results) assert.deepEqual(results, row.results(s));
    });
  }
});

test("the os-users set-up shows a project's reason in place of the done mark", async function () {
  var base = fs.mkdtempSync(path.join(SANDBOX, "menu-"));
  var refused = lastPartLink(base);
  var granted = plain(fs.mkdtempSync(path.join(SANDBOX, "menu-")));
  var partly = plain(fs.mkdtempSync(path.join(SANDBOX, "menu-")));
  fs.writeFileSync(path.join(partly.folder, ".refuse"), "");
  var shown = [];
  var finished;
  var done = new Promise(function (resolve) { finished = resolve; });

  var tui = require("../lib/cli/tui");
  var ipc = require("../lib/ipc");
  var config = require("../lib/config");
  var users = require("../lib/users");
  var answers = ["os_users", "confirm"];
  tui.log = function (line) { shown.push(String(line).replace(/\x1b\[[0-9;]*m/g, "")); };
  tui.printLogo = function () {};
  tui.promptSelect = function (title, items, callback) {
    if (answers.length) callback(answers.shift());
  };
  ipc.sendIPCCommand = function (socket, message) {
    // The menu is shown again once the set-up is over.
    if (message.cmd !== "get_status" || answers.length) return Promise.resolve({ ok: true });
    finished();
    return new Promise(function () {});
  };
  config.loadConfig = function () {
    return { projects: [
      { slug: "refused", path: refused.project, ownerId: "u1", visibility: "public" },
      { slug: "granted", path: granted.project, ownerId: "u1" },
      { slug: "partly", path: partly.project, ownerId: "u1" },
    ] };
  };
  users.getAllUsers = function () { return [{ id: "u1", username: "alice", linuxUser: "alice" }]; };
  users.findUserById = function () { return users.getAllUsers()[0]; };
  osUsers.linuxUserExists = function () { return true; };
  osUsers.ensureProjectsDir = function () {};

  var menus = require("../lib/cli/menus");
  var getuid = process.getuid;
  var clear = console.clear;
  var platform = Object.getOwnPropertyDescriptor(process, "platform");
  var w = { linkOwners: {}, folderOwners: {}, lines: [] };
  w.linkOwners[refused.link] = OTHER_UID;
  w.folderOwners[partly.folder] = OWNER_UID;
  process.getuid = function () { return 0; };
  Object.defineProperty(process, "platform", { value: "linux" });
  console.clear = function () {};
  try {
    await inWorld(w, function () {
      menus.showSettingsMenu({}, "127.0.0.1");
      return done;
    });
  } finally {
    process.getuid = getuid;
    console.clear = clear;
    Object.defineProperty(process, "platform", platform);
  }

  var projectLines = shown.filter(function (line) { return /^\W+(refused|granted|partly)(:|$)/.test(line); });
  assert.equal(projectLines.length, 3, shown.join("\n"));
  assert.match(projectLines[0], /▲ refused: the link .*\/project belongs to another account$/);
  assert.match(projectLines[1], /◇ granted$/);
  assert.match(projectLines[2], /▲ partly: 1 entries of other accounts left as they are, for example \.refuse \(/);
});
