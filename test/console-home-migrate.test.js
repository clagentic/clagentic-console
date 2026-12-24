// console-home-migrate.test.js — the copy of an old console home into console/,
// the second look at a home an earlier version copied, and what a person reads.
// Every home is a temporary folder.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");
var net = require("net");
var { spawn, spawnSync, execFileSync } = require("child_process");
var migrate = require("../lib/console-home-migrate");
var {
  waitForDaemonListening,
  captureLog,
  killAndWait,
  startOnFreePort,
} = require("./helpers/daemon-readiness");

var ROOT = path.resolve(__dirname, "..");
var POSIX = process.platform !== "win32";

function makeHome(t) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-home-"));
  t.after(function () { fs.rmSync(home, { recursive: true, force: true }); });
  var h = {
    home: home,
    at: function () { return path.join.apply(path, [home].concat(Array.from(arguments))); },
    write: function (rel, text) {
      fs.mkdirSync(path.dirname(h.at(rel)), { recursive: true });
      fs.writeFileSync(h.at(rel), text);
    },
    read: function (rel) { return fs.readFileSync(h.at(rel), "utf8"); },
    has: function (rel) { return fs.existsSync(h.at(rel)); },
    run: function (fsImpl) {
      var lines = [];
      var report = migrate.migrateConsoleHome({
        oldDir: home, newDir: h.at("console"), fs: fsImpl, log: function (l) { lines.push(l); },
      });
      return { report: report, text: lines.join("\n") };
    },
    // A load of the configuration, then the search a console start makes.
    start: function () {
      var out = h.run();
      migrate.searchEarlierCopy({ oldDir: home, newDir: h.at("console") });
      return out;
    },
    notice: function () { return migrate.consoleHomeNotice({ oldDir: home, newDir: h.at("console") }); },
  };
  return h;
}

// The environment of a process whose home is the temporary one.
function homeEnv(home, extra) {
  var env = Object.assign({}, process.env, { HOME: home, USERPROFILE: home }, extra);
  delete env.SUDO_USER;
  delete env.CLAGENTIC_HOME;
  delete env.CLAGENTIC_CONFIG;
  return env;
}

function failingCopyOf(name) {
  return Object.assign({}, fs, {
    copyFileSync: function (src) {
      if (path.basename(src) === name) throw new Error("injected read error");
      return fs.copyFileSync.apply(fs, arguments);
    },
  });
}

// A folder outside the home, such as one on another disk.
function makeOutside(t, rel, text) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-outside-"));
  t.after(function () { fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  return dir;
}

// Run the commands a message prints, as a person would.
function runPrinted(text) {
  text.split("\n").forEach(function (line) {
    var command = /^\[config\] {3}(.*)$/.exec(line);
    if (command) spawnSync("sh", ["-c", command[1]]);
  });
}

// One absolute and one relative link into another program's folder.
function linkToOtherProgram(h) {
  h.write("otherprogram/live.json", "first");
  fs.mkdirSync(h.at("notes"));
  fs.symlinkSync(h.at("otherprogram/live.json"), h.at("notes/abs.json"));
  fs.symlinkSync("../otherprogram/live.json", h.at("notes/rel.json"));
}

function readsOtherProgram(h) {
  h.write("otherprogram/live.json", "changed");
  assert.equal(h.read("console/notes/abs.json"), "changed");
  assert.equal(h.read("console/notes/rel.json"), "changed");
}

// What an earlier version left of a relative link: under console/ it leads to
// the old place.
function rewrittenLink(h) {
  h.write("users.json", "old place");
  fs.mkdirSync(h.at("notes"));
  fs.symlinkSync("../users.json", h.at("notes/up.json"));
  fs.mkdirSync(h.at("console/notes"), { recursive: true });
  fs.symlinkSync(h.at("users.json"), h.at("console/notes/up.json"));
}

var ROWS = [
  {
    name: "a folder in both places is merged file by file, times and modes kept",
    run: function (h) {
      h.write("sessions/projA/o.jsonl", "old a");
      h.write("sessions/projB/p.jsonl", "old b");
      h.write("console/sessions/projA/n.jsonl", "new");
      fs.utimesSync(h.at("sessions/projA/o.jsonl"), 1000000, 1000000);
      fs.chmodSync(h.at("sessions/projA/o.jsonl"), 0o600);
      var out = h.run();
      assert.equal(h.read("console/sessions/projA/o.jsonl"), "old a");
      assert.equal(h.read("console/sessions/projB/p.jsonl"), "old b");
      assert.equal(h.read("console/sessions/projA/n.jsonl"), "new");
      assert.equal(h.has("sessions/projA/n.jsonl"), false, "the old folder is unchanged");
      var st = fs.statSync(h.at("console/sessions/projA/o.jsonl"));
      assert.equal(Math.round(st.mtimeMs / 1000), 1000000);
      if (POSIX) assert.equal(st.mode & 0o777, 0o600);
      assert.match(out.text, /copied 2 files.*\n.*can be cleaned up/);
    },
  },
  {
    name: "a different file in both places keeps the console/ one and counts a newer old one",
    run: function (h) {
      h.write("console/users.json", "console");
      h.write("users.json", "newer old");
      fs.utimesSync(h.at("console/users.json"), 1000000, 1000000);
      h.write("console/profile.json", "console");
      h.write("profile.json", "older old");
      fs.utimesSync(h.at("profile.json"), 1000000, 1000000);
      var out = h.run();
      assert.equal(h.read("console/users.json"), "console");
      assert.match(out.text, /1 file in .*differ.*users\.json/);
      assert.doesNotMatch(out.text, /cleaned up/);
    },
  },
  {
    name: "a file that appears while it is copied is not replaced",
    run: function (h) {
      h.write("users.json", "old");
      h.run(Object.assign({}, fs, {
        linkSync: function (from, to) {
          fs.writeFileSync(to, "written meanwhile");
          return fs.linkSync(from, to);
        },
      }));
      assert.equal(h.read("console/users.json"), "written meanwhile");
      assert.deepEqual(fs.readdirSync(h.at("console")).sort(), [".migrated", "users.json"]);
    },
  },
  {
    name: "a copy cut short gets no name under console/",
    run: function (h) {
      h.write("sessions/s.jsonl", "whole session");
      var out = h.run(Object.assign({}, fs, {
        copyFileSync: function (from, to) { fs.writeFileSync(to, "who"); },
      }));
      assert.deepEqual(out.report.failed, [path.join("sessions", "s.jsonl")]);
      assert.deepEqual(fs.readdirSync(h.at("console/sessions")), []);
    },
  },
  {
    name: "one failed copy is named and tried again alone, without bringing back a deleted file",
    run: function (h) {
      h.write("sessions/projA/bad.jsonl", "bad");
      h.write("sessions/projA/good.jsonl", "good");
      var first = h.run(failingCopyOf("bad.jsonl"));
      assert.equal(h.read("console/sessions/projA/good.jsonl"), "good");
      assert.match(first.text, /could not copy[\s\S]*bad\.jsonl: injected read error/);
      assert.doesNotMatch(first.text, /cleaned up/);
      fs.unlinkSync(h.at("console/sessions/projA/good.jsonl"));
      var second = h.run();
      assert.equal(second.report.action, "retried");
      assert.equal(h.read("console/sessions/projA/bad.jsonl"), "bad");
      assert.equal(h.has("console/sessions/projA/good.jsonl"), false);
      assert.equal(h.run().report.action, "none");
    },
  },
  {
    name: "an earlier copy with only other programs' folders left says nothing and copies nothing",
    run: function (h) {
      h.write("console/.migrated", "");
      h.write("otherprogram/data.json", "theirs");
      h.write("daemon.log", "a log");
      h.write("sessions/s.jsonl", "same");
      h.write("console/sessions/s.jsonl", "same");
      var out = h.start();
      assert.equal(out.text, "");
      assert.equal(h.notice(), null);
      assert.equal(h.has("console/otherprogram"), false);
    },
  },
  {
    name: "another program's file that cannot be copied is named once and not tried again",
    run: function (h) {
      h.write("otherprogram/theirs.db", "x");
      var first = h.run(failingCopyOf("theirs.db"));
      assert.match(first.text, /theirs\.db: injected read error/);
      assert.doesNotMatch(first.text, /tried again at the next start|cleaned up/);
      var second = h.run(failingCopyOf("theirs.db"));
      assert.equal(second.text, "");
      assert.equal(second.report.action, "none");
    },
  },
  {
    name: "an earlier copy with trigger files only in the old folder names neither them nor their folder",
    run: function (h) {
      h.write("console/.migrated", "");
      h.write("external-triggers/a.json", "{}");
      h.write("sessions/s.jsonl", "s");
      h.start();
      assert.match(h.notice(), /Only in the old place: 1 file/);
      assert.doesNotMatch(h.notice(), /external-triggers/);
    },
  },
  {
    name: "relative links lead where they led, also after the old files are cleaned up",
    posix: true,
    run: function (h, t) {
      var outside = makeOutside(t, "projA/s.jsonl", "a session");
      fs.symlinkSync(path.relative(h.home, outside), h.at("sessions"));
      h.write("users.json", "users");
      h.write("notes/real.txt", "a note");
      fs.symlinkSync("../users.json", h.at("notes/up.json"));
      h.run();
      assert.equal(fs.readlinkSync(h.at("console/notes/up.json")), "../users.json");
      ["sessions", "notes", "users.json"].forEach(function (name) { fs.rmSync(h.at(name), { recursive: true }); });
      assert.equal(h.read("console/sessions/projA/s.jsonl"), "a session");
      assert.equal(h.read("console/notes/up.json"), "users");
    },
  },
  {
    name: "the printed commands keep a relative link that leads out of the home",
    posix: true,
    run: function (h, t) {
      var outside = makeOutside(t, "s.jsonl", "a session");
      h.write("console/.migrated", "");
      fs.mkdirSync(h.at("sessions"));
      fs.symlinkSync(path.relative(h.at("sessions"), outside), h.at("sessions/projA"));
      h.start();
      runPrinted(h.notice());
      assert.equal(h.read("console/sessions/projA/s.jsonl"), "a session");
      assert.equal(h.notice(), null);
    },
  },
  {
    name: "a failed file that cannot be looked at stops neither the other one nor the marker",
    run: function (h) {
      h.write("sessions/shut.jsonl", "shut");
      h.write("sessions/open.jsonl", "open");
      h.run(Object.assign({}, fs, { copyFileSync: function () { throw new Error("injected read error"); } }));
      var shut = h.at("sessions/shut.jsonl");
      var second = h.run(Object.assign({}, fs, {
        lstatSync: function (file) {
          if (file === shut) throw Object.assign(new Error("injected EACCES"), { code: "EACCES" });
          return fs.lstatSync.apply(fs, arguments);
        },
      }));
      assert.equal(h.read("console/sessions/open.jsonl"), "open");
      assert.match(second.text, /shut\.jsonl: injected EACCES/);
      assert.deepEqual(JSON.parse(h.read("console/.migrated")).failed, [path.join("sessions", "shut.jsonl")]);
    },
  },
  {
    name: "a folder whose times cannot be set is no failed copy",
    run: function (h) {
      h.write("sessions/projA/s.jsonl", "s");
      var first = h.run(Object.assign({}, fs, {
        utimesSync: function (file) {
          if (path.basename(file) === "projA") throw new Error("injected EPERM");
          return fs.utimesSync.apply(fs, arguments);
        },
      }));
      assert.deepEqual(first.report.failed, []);
      fs.unlinkSync(h.at("console/sessions/projA/s.jsonl"));
      h.run();
      assert.equal(h.has("console/sessions/projA/s.jsonl"), false);
    },
  },
  {
    name: "a marker without its lists reads as one with empty lists",
    run: function (h) {
      h.write("console/.migrated", "{\"version\":2}");
      assert.equal(h.run().report.action, "none");
      assert.equal(h.notice(), null);
    },
  },
  {
    name: "a long list of failures names ten, says how many more, and all are tried again",
    run: function (h) {
      for (var i = 10; i < 23; i++) h.write("sessions/s" + i + ".jsonl", "s");
      var out = h.run(Object.assign({}, fs, { copyFileSync: function () { throw new Error("injected read error"); } }));
      assert.equal(out.text.split("injected read error").length - 1, 10);
      assert.match(out.text, /\n\[config\] {3}and 3 more/);
      assert.equal(h.run().report.action, "retried");
      assert.equal(fs.readdirSync(h.at("console/sessions")).length, 13);
    },
  },
  {
    name: "an absolute link into the old home leads to the copy, also after the old files are cleaned up",
    posix: true,
    run: function (h) {
      h.write("users.json", "users");
      fs.mkdirSync(h.at("notes"));
      fs.symlinkSync(h.at("users.json"), h.at("notes/up.json"));
      h.run();
      ["notes", "users.json"].forEach(function (name) { fs.rmSync(h.at(name), { recursive: true }); });
      assert.equal(h.read("console/notes/up.json"), "users");
    },
  },
  {
    name: "a dangling link does not take the Windows form of the message with it",
    posix: true,
    run: function (h) {
      h.write("console/.migrated", JSON.stringify({ version: 2, onlyOld: ["themes"] }));
      fs.symlinkSync("nowhere", h.at("themes"));
      var text = migrate.consoleHomeNotice({ oldDir: h.home, newDir: h.at("console"), platform: "win32" });
      assert.match(text, /robocopy/);
    },
  },
  {
    name: "a link is copied as a link; a socket and a pipe are left out",
    posix: true,
    run: async function (h) {
      h.write("sessions/real.jsonl", "r");
      fs.symlinkSync("real.jsonl", h.at("sessions/link.jsonl"));
      execFileSync("mkfifo", [h.at("sessions/pipe")]);
      var server = net.createServer();
      await new Promise(function (r) { server.listen(h.at("sessions/s.sock"), r); });
      try {
        var out = h.run();
        assert.deepEqual(out.report.failed, []);
        assert.equal(fs.readlinkSync(h.at("console/sessions/link.jsonl")), "real.jsonl");
        assert.deepEqual(fs.readdirSync(h.at("console/sessions")).sort(), ["link.jsonl", "real.jsonl"]);
      } finally {
        server.close();
      }
    },
  },
  {
    name: "a file with a very long name is copied and no temporary file is left",
    run: function (h) {
      var names = [200, 236, 255].map(function (n) { return "a".repeat(n - 6) + ".jsonl"; });
      names.forEach(function (name) { h.write("sessions/" + name, name); });
      var out = h.run();
      assert.deepEqual(out.report.failed, []);
      assert.deepEqual(fs.readdirSync(h.at("console/sessions")).sort(), names.slice().sort());
      names.forEach(function (name) { assert.equal(h.read("console/sessions/" + name), name); });
    },
  },
  {
    name: "links into another program's folder keep leading to its own file",
    posix: true,
    run: function (h) {
      linkToOtherProgram(h);
      h.run();
      readsOtherProgram(h);
    },
  },
  {
    name: "the printed commands keep links into another program's folder on its own file",
    posix: true,
    run: function (h) {
      h.write("console/.migrated", "");
      linkToOtherProgram(h);
      h.start();
      runPrinted(h.notice());
      readsOtherProgram(h);
      assert.equal(h.notice(), null);
    },
  },
  {
    name: "a link under console/ that leads into the old place is named with a command, and left as it is",
    posix: true,
    run: function (h) {
      h.write("console/.migrated", "");
      rewrittenLink(h);
      h.write("console/users.json", "console");
      h.start();
      assert.match(h.notice(), /1 link under console\/ .*stops working when the old files are removed: notes\/up\.json/);
      assert.match(h.notice(), /ln -sfn /);
      assert.equal(fs.readlinkSync(h.at("console/notes/up.json")), h.at("users.json"));
    },
  },
  {
    name: "the printed command sets such a link anew, and the message is gone",
    posix: true,
    run: function (h) {
      h.write("console/.migrated", "");
      rewrittenLink(h);
      h.write("console/users.json", "console");
      h.start();
      runPrinted(h.notice());
      ["notes", "users.json"].forEach(function (name) { fs.rmSync(h.at(name), { recursive: true }); });
      assert.equal(h.read("console/notes/up.json"), "console");
      assert.equal(h.notice(), null);
    },
  },
  {
    name: "such a link without its file under console/ is named without a command",
    posix: true,
    run: function (h) {
      h.write("console/.migrated", "");
      rewrittenLink(h);
      h.start();
      assert.match(h.notice(), /removed: notes\/up\.json/);
      assert.doesNotMatch(h.notice(), /ln -sfn/);
    },
  },
  {
    name: "a first copy that finds such a link never says the old files can be cleaned up",
    posix: true,
    run: function (h) {
      rewrittenLink(h);
      h.write("sessions/s.jsonl", "s");
      var first = h.run(failingCopyOf("s.jsonl"));
      assert.doesNotMatch(first.text, /cleaned up/);
      var second = h.run();
      assert.match(second.text, /copied 1 file/);
      assert.doesNotMatch(second.text, /cleaned up/);
      assert.match(h.notice(), /links under console\/|link under console\//);
      assert.match(h.notice(), /removed: notes\/up\.json/);
    },
  },
  {
    name: "a link without a target does not keep the old external-triggers/ folder from being replaced",
    posix: true,
    run: function (h) {
      h.write(".clagentic/external-triggers/a.json", "{}");
      fs.symlinkSync("nowhere", h.at(".clagentic/external-triggers/gone.json"));
      useConfig(h.home);
      assert.equal(h.read(".clagentic/console/external-triggers/a.json"), "{}");
      assert.equal(fs.lstatSync(h.at(".clagentic/console/external-triggers/gone.json")).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(h.at(".clagentic/external-triggers")).isSymbolicLink(), true);
    },
  },
  {
    name: "only a link into the console's own old files is named",
    posix: true,
    run: function (h, t) {
      var outside = makeOutside(t, "s.jsonl", "outside");
      h.write("console/.migrated", "");
      h.write("otherprogram/live.json", "theirs");
      fs.mkdirSync(h.at("notes"));
      fs.mkdirSync(h.at("console/notes"), { recursive: true });
      [["theirs.json", h.at("otherprogram/live.json")], ["out.json", path.join(outside, "s.jsonl")]].forEach(function (l) {
        fs.symlinkSync(l[1], h.at("notes", l[0]));
        fs.symlinkSync(l[1], h.at("console/notes", l[0]));
      });
      h.start();
      assert.equal(h.notice(), null);
    },
  },
  {
    name: "a marker without the list of links is searched for links once, keeping what it says",
    posix: true,
    run: function (h) {
      var said = {
        version: 2, failed: [], kept: ["kept.json"], onlyOld: [path.join("sessions", "o.jsonl")],
        newer: ["profile.json"], unread: ["themes"], triggers: { "external-triggers/a.json": "2 1" },
      };
      h.write("console/.migrated", JSON.stringify(said));
      h.write("sessions/o.jsonl", "old");
      rewrittenLink(h);
      h.write("console/users.json", "console");
      var rest = function () {
        return snapshot(h.home).filter(function (line) { return !/^console(\/\.migrated)? /.test(line); });
      };
      var before = rest();
      h.start();
      var marker = JSON.parse(h.read("console/.migrated"));
      assert.deepEqual(marker, Object.assign({ relinks: [path.join("notes", "up.json")] }, said));
      assert.deepEqual(rest(), before);
      assert.match(h.notice(), /removed: notes\/up\.json[\s\S]*ln -sfn /);

      var reads = 0;
      var counting = Object.assign({}, fs);
      ["readdirSync", "lstatSync", "readlinkSync"].forEach(function (name) {
        counting[name] = function (file) {
          if (String(file).indexOf(h.at("notes")) === 0) reads++;
          return fs[name].apply(fs, arguments);
        };
      });
      var again = migrate.searchEarlierCopy({ oldDir: h.home, newDir: h.at("console"), fs: counting });
      assert.deepEqual([again.searched, reads], [false, 0]);
      assert.match(h.notice(), /removed: notes\/up\.json/);
    },
  },
  {
    name: "a folder a retry has to make directly in console/ is owner-only",
    run: function (h) {
      h.write("sessions/s.jsonl", "a");
      h.write("console/.migrated", JSON.stringify({ version: 2, failed: [path.join("sessions", "s.jsonl")] }));
      h.run();
      assert.equal(h.read("console/sessions/s.jsonl"), "a");
      if (POSIX) assert.equal(fs.statSync(h.at("console/sessions")).mode & 0o777, 0o700);
    },
  },
  {
    name: "a retry and the trigger step leave the links still to be looked for",
    posix: true,
    run: function (h) {
      h.write("console/.migrated", JSON.stringify({ version: 2, failed: [path.join("sessions", "s.jsonl")] }));
      h.write("sessions/s.jsonl", "s");
      h.write("external-triggers/b.json", "{}");
      rewrittenLink(h);
      var retry = h.run();
      assert.equal(retry.report.action, "retried");
      assert.doesNotMatch(retry.text, /cleaned up/);
      var brought = migrate.bringTriggersOver({ oldDir: h.home, newDir: h.at("console") });
      assert.equal(brought.copied.length, 1);
      migrate.searchEarlierCopy({ oldDir: h.home, newDir: h.at("console") });
      assert.match(h.notice(), /removed: notes\/up\.json/);
    },
  },
  {
    name: "a link to the old link of its own path is led to where that one leads",
    posix: true,
    run: function (h, t) {
      var disk = makeOutside(t, "s.jsonl", "a session");
      h.write("console/.migrated", "");
      fs.symlinkSync(disk, h.at("sessions"));
      fs.symlinkSync(h.at("sessions"), h.at("console/sessions"));
      h.start();
      runPrinted(h.notice());
      fs.unlinkSync(h.at("sessions"));
      assert.equal(h.read("console/sessions/s.jsonl"), "a session");
      assert.equal(h.notice(), null);
    },
  },
  {
    name: "links that lead to each other's old place are named without a command and keep their files",
    posix: true,
    run: function (h, t) {
      var sessions = makeOutside(t, "s", "a session");
      var images = makeOutside(t, "s", "an image");
      h.write("console/.migrated", "");
      fs.symlinkSync(sessions, h.at("sessions"));
      fs.symlinkSync(images, h.at("images"));
      fs.symlinkSync(h.at("images"), h.at("console/sessions"));
      fs.symlinkSync(h.at("sessions"), h.at("console/images"));
      h.start();
      runPrinted(h.notice());
      assert.equal(h.read("console/sessions/s"), "an image");
      assert.equal(h.read("console/images/s"), "a session");
      assert.match(h.notice(), /No command is printed for sessions, images: /);
    },
  },
];

ROWS.forEach(function (row) {
  test("console home: " + row.name, { skip: row.posix && !POSIX }, async function (t) {
    await row.run(makeHome(t), t);
  });
});

// --- old trigger files in os-users mode ---

var TRIGGER = path.join("external-triggers", "a.json");
var ANOTHER_ACCOUNT = 65534;
var AS_ROOT = POSIX && process.getuid() === 0;
var NEEDS_ROOT = "needs root, to give a file to another account";

function oldTrigger(h) {
  h.write(TRIGGER, "{}");
  fs.chmodSync(h.at("external-triggers"), 0o755);
  fs.chmodSync(h.at(TRIGGER), 0o644);
}

// What the old folder can hold that another account could have written.
var NOT_OURS = [
  { name: "a file of another account", root: true, change: function (h) { fs.chownSync(h.at(TRIGGER), ANOTHER_ACCOUNT, ANOTHER_ACCOUNT); } },
  { name: "a folder of another account", root: true, change: function (h) { fs.chownSync(h.at("external-triggers"), ANOTHER_ACCOUNT, ANOTHER_ACCOUNT); } },
  { name: "a folder that others can write in", change: function (h) { fs.chmodSync(h.at("external-triggers"), 0o757); } },
  { name: "a folder that its group can write in", change: function (h) { fs.chmodSync(h.at("external-triggers"), 0o775); } },
  { name: "a file that others can write", change: function (h) { fs.chmodSync(h.at(TRIGGER), 0o646); } },
  { name: "a file that its group can write", change: function (h) { fs.chmodSync(h.at(TRIGGER), 0o664); } },
  { name: "a symbolic link", change: function (h) {
    h.write("elsewhere.json", "{}");
    fs.unlinkSync(h.at(TRIGGER));
    fs.symlinkSync(h.at("elsewhere.json"), h.at(TRIGGER));
  } },
  { name: "a folder that is a symbolic link", change: function (h) {
    fs.renameSync(h.at("external-triggers"), h.at("elsewhere"));
    fs.symlinkSync(h.at("elsewhere"), h.at("external-triggers"));
  } },
];

var OS_USERS_CONFIG = JSON.stringify({ osUsers: true });

function markCopied(h, failed) {
  h.write(path.join("console", ".migrated"), JSON.stringify({ version: 2, failed: failed, relinks: [] }));
}

// The three ways a file of the old folder reaches console/. `config` is the
// text of the configuration file, where that way finds it.
var WAYS = {
  "the first copy of the home": function (h, config) {
    h.write("daemon.json", config);
    return h.run().report.left;
  },
  "the retry of a failed copy": function (h, config) {
    h.write(path.join("console", "daemon.json"), config);
    markCopied(h, [TRIGGER]);
    return h.run().report.left;
  },
  "a later look at the old folder": function (h, config) {
    h.write(path.join("console", "daemon.json"), config);
    markCopied(h, []);
    return migrate.bringTriggersOver({ oldDir: h.home, newDir: h.at("console") }).left;
  },
};

function arrived(h) {
  try {
    fs.lstatSync(h.at("console", TRIGGER));
    return true;
  } catch (e) {
    return false;
  }
}

Object.keys(WAYS).forEach(function (way) {
  NOT_OURS.forEach(function (row) {
    var skip = !POSIX || (row.root && !AS_ROOT && NEEDS_ROOT);
    test("os-users mode, " + way + " leaves " + row.name, { skip: skip }, function (t) {
      var h = makeHome(t);
      oldTrigger(h);
      row.change(h);
      var left = WAYS[way](h, OS_USERS_CONFIG);
      assert.equal(arrived(h), false, "not carried over");
      assert.equal(fs.existsSync(h.at(TRIGGER)), true, "stays where it is");
      assert.ok(left.some(function (f) { return f.path === TRIGGER || f.path === "external-triggers"; }), JSON.stringify(left));
      var marker = JSON.parse(h.read(path.join("console", ".migrated")));
      assert.deepEqual(marker.triggers || {}, {}, "not recorded as brought over");
      assert.ok(migrate.firstNotUnder(h.at("external-triggers"), h.at("console", "external-triggers")) !== null ||
        fs.lstatSync(h.at("external-triggers")).isSymbolicLink(), "the old folder is not replaced");
    });
  });

  [
    { name: "an ordinary folder is brought over in os-users mode", config: OS_USERS_CONFIG, change: function () {} },
    { name: "any folder is brought over without os-users mode", config: "{}", change: function (h) { fs.chmodSync(h.at("external-triggers"), 0o777); } },
  ].forEach(function (row) {
    test(way + ": " + row.name, { skip: !POSIX }, function (t) {
      var h = makeHome(t);
      oldTrigger(h);
      row.change(h);
      var left = WAYS[way](h, row.config);
      assert.equal(h.read(path.join("console", TRIGGER)), "{}");
      assert.deepEqual(left || [], []);
    });
  });

  test(way + " takes a configuration that cannot be read for os-users mode", { skip: !POSIX }, function (t) {
    var h = makeHome(t);
    oldTrigger(h);
    fs.chmodSync(h.at("external-triggers"), 0o777);
    WAYS[way](h, "not json");
    assert.equal(arrived(h), false);
  });
});

test("the first copy names what it left once, with what to do", { skip: !POSIX }, function (t) {
  var h = makeHome(t);
  oldTrigger(h);
  fs.chmodSync(h.at(TRIGGER), 0o666);
  h.write("daemon.json", OS_USERS_CONFIG);
  var text = h.run().text;
  assert.equal(text.split(TRIGGER).length, 2, text);
  assert.ok(text.indexOf(h.at("console", "external-triggers")) !== -1, text);
  assert.doesNotMatch(text, /cleaned up/);
});

// The configuration module in a process of its own with the default home, as at
// a first start with everything still in the old place.
[
  { name: "a folder others can write in stays a folder and its file is named", mode: 0o777, linked: false },
  { name: "an ordinary folder is replaced by the link", mode: 0o700, linked: true },
].forEach(function (row) {
  test("os-users mode, first start: " + row.name, { skip: !POSIX, timeout: 60000 }, function (t) {
    var h = makeHome(t);
    var old = path.join(".clagentic", "external-triggers");
    h.write(path.join(".clagentic", "daemon.json"), OS_USERS_CONFIG);
    h.write(path.join(old, "a.json"), "{}");
    fs.chmodSync(h.at(old, "a.json"), 0o600);
    fs.chmodSync(h.at(old), row.mode);
    var vars = homeEnv(h.home);
    delete vars.CLAGENTIC_CONSOLE_HOME;
    delete vars.CLAGENTIC_CONSOLE_CONFIG;
    var res = spawnSync(process.execPath, ["-e", "var c = require(process.argv[1]); c.ensureConfigDir(); c.ensureConfigDir();",
      path.join(ROOT, "lib", "config.js")], { encoding: "utf8", timeout: 20000, env: vars });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.lstatSync(h.at(old)).isSymbolicLink(), row.linked, res.stderr);
    assert.equal(h.has(path.join(".clagentic", "console", TRIGGER)), row.linked);
    assert.equal(res.stderr.split(TRIGGER + ":").length, row.linked ? 1 : 2, "named once: " + res.stderr);
  });
});

// Start a real daemon, stop it once it listens, and return what it printed.
async function daemonStart(t, h, env) {
  var proc = null;
  var log = "";
  t.after(function () { return proc && proc.exitCode === null ? killAndWait(proc) : undefined; });
  await startOnFreePort(function (port) {
    h.write(env.CONFIG_REL, JSON.stringify({ port: port, host: "127.0.0.1", tls: false, debug: false, projects: [] }));
    proc = spawn(process.execPath, [path.join(ROOT, "lib", "daemon.js")], { env: env.vars, stdio: ["ignore", "pipe", "pipe"] });
    var capture = captureLog(proc, { tagStderr: true });
    return waitForDaemonListening(proc, capture.getLog, 20000).then(function () { log = capture.getLog(); });
  }, function () { return proc; }, 5);
  await killAndWait(proc);
  return log;
}

test("daemon start: a home an earlier version copied is told what stayed behind, until it is brought over", { skip: !POSIX, timeout: 90000 }, async function (t) {
  var h = makeHome(t);
  h.write("console/.migrated", "");
  h.write("sessions/projA/o.jsonl", "old");
  h.write("external-triggers/waiting.json", "{}");
  h.write("sessions/projA/both.jsonl", "old, newer");
  h.write("console/sessions/projA/both.jsonl", "console");
  fs.utimesSync(h.at("console/sessions/projA/both.jsonl"), 1000000, 1000000);
  var env = {
    CONFIG_REL: "console/daemon.json",
    vars: homeEnv(h.home, { CLAGENTIC_CONSOLE_HOME: h.home, CLAGENTIC_CONSOLE_CONFIG: h.at("console", "daemon.json") }),
  };

  var first = await daemonStart(t, h, env);
  assert.match(first, /Only in the old place: 1 file, in: sessions\/projA\./);
  assert.match(first, /Newer in the old place than under console\/: 1 file, in: sessions\/projA/);
  assert.equal(h.has("console/sessions/projA/o.jsonl"), false, "nothing is copied");

  var second = await daemonStart(t, h, env);
  var command = /^.*\[config\] {3}(cp -Rpn .*)$/m.exec(second);
  assert.ok(command, second);
  assert.doesNotMatch(second, /\[config\].*external-triggers/);
  spawnSync("sh", ["-c", command[1]]);
  assert.equal(h.read("console/sessions/projA/o.jsonl"), "old");
  assert.equal(h.read("console/sessions/projA/both.jsonl"), "console");
  fs.unlinkSync(h.at("sessions/projA/both.jsonl"));

  var third = await daemonStart(t, h, env);
  assert.doesNotMatch(third, /old place/);
});

// The external-triggers step runs only for the default home, so this one daemon
// is given its temporary home through HOME alone.
test("daemon start: the old external-triggers folder stays when a file of it could not be copied", { skip: !POSIX, timeout: 60000 }, async function (t) {
  var h = makeHome(t);
  h.write(".clagentic/external-triggers/sub/a.json", "{}");
  h.write(".clagentic/console/external-triggers/sub", "a file where the folder should be");
  var vars = homeEnv(h.home);
  delete vars.CLAGENTIC_CONSOLE_HOME;
  delete vars.CLAGENTIC_CONSOLE_CONFIG;

  var log = await daemonStart(t, h, { CONFIG_REL: ".clagentic/console/daemon.json", vars: vars });
  assert.equal(fs.lstatSync(h.at(".clagentic/external-triggers")).isDirectory(), true, log);
  assert.equal(h.read(".clagentic/external-triggers/sub/a.json"), "{}");
});

// The configuration module as the console uses it, in a process of its own with
// the default home: loaded, then what a daemon start does, then saved as while
// running.
function useConfig(home) {
  var vars = homeEnv(home);
  delete vars.CLAGENTIC_CONSOLE_HOME;
  delete vars.CLAGENTIC_CONSOLE_CONFIG;
  var res = spawnSync(process.execPath, ["-e",
    "var c = require(process.argv[1]); c.searchEarlierCopy(); c.ensureConfigDir(); c.saveConfig({});",
    path.join(ROOT, "lib", "config.js")], { encoding: "utf8", timeout: 20000, env: vars });
  assert.equal(res.status, 0, res.stderr);
}

// The trigger has run: the console puts it away under the trigger's own id.
var HANDLED_THEN_SAVED = [
  "var fs = require('fs'), path = require('path'), c = require(process.argv[1]);",
  "c.ensureConfigDir();",
  "var dir = c.EXTERNAL_TRIGGERS_DIR;",
  "fs.mkdirSync(path.join(dir, 'processed'), { recursive: true });",
  "fs.renameSync(path.join(dir, 'a.json'), path.join(dir, 'processed', 'trigger-id.json'));",
  "if (process.argv[2]) fs.writeFileSync(path.join(c.CLAGENTIC_HOME, 'external-triggers', process.argv[2]), 'second');",
  "c.saveConfig({});",
  "c.saveConfig({});",
].join("\n");

[
  { name: "a handled trigger does not wait again", added: "", waiting: [] },
  { name: "a new trigger file still comes over", added: "b.json", waiting: ["b.json"] },
].forEach(function (row) {
  test("old external-triggers/ folder that stays: " + row.name, { skip: !POSIX, timeout: 60000 }, function (t) {
    var h = makeHome(t);
    var old = ".clagentic/external-triggers";
    var moved = ".clagentic/console/external-triggers";
    h.write(old + "/a.json", "{}");
    h.write(old + "/sub/kept.txt", "cannot be copied");
    h.write(moved + "/sub", "a file where the folder should be");
    var vars = homeEnv(h.home);
    delete vars.CLAGENTIC_CONSOLE_HOME;
    delete vars.CLAGENTIC_CONSOLE_CONFIG;

    var res = spawnSync(process.execPath, ["-e", HANDLED_THEN_SAVED, path.join(ROOT, "lib", "config.js"), row.added],
      { encoding: "utf8", timeout: 20000, env: vars });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr.split("is left as it is").length, 2, "said once: " + res.stderr);
    useConfig(h.home);

    assert.deepEqual(fs.readdirSync(h.at(moved)).filter(function (n) { return n.endsWith(".json"); }), row.waiting);
    assert.deepEqual(fs.readdirSync(h.at(old)).sort(), ["a.json"].concat(row.added || [], "sub").sort());
    assert.equal(h.read(old + "/a.json"), "{}");
  });
});

[
  { name: "put away, in a home an earlier version copied", archive: "processed/the-id.json", marker: "" },
  { name: "expired, in a home an earlier version copied", archive: "expired/a.json", marker: "" },
  { name: "put away, in a home never copied", archive: "processed/the-id.json" },
].forEach(function (row) {
  test("a trigger the console has " + row.name + ", does not come over again", { skip: !POSIX, timeout: 60000 }, function (t) {
    var h = makeHome(t);
    var moved = ".clagentic/console/external-triggers";
    h.write(".clagentic/external-triggers/a.json", "{\"id\":\"the-id\"}");
    h.write(moved + "/" + row.archive, "{\"id\":\"the-id\",\"result\":{}}");
    if (row.marker !== undefined) h.write(".clagentic/console/.migrated", row.marker);
    useConfig(h.home);
    assert.equal(h.has(moved + "/a.json"), false);
  });
});

// Every file and folder of a home with its size and time.
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(function (rel) {
    var st = fs.lstatSync(path.join(dir, rel));
    return rel + " " + st.size + " " + st.mtimeMs;
  });
}

// Counts what a process reads of the folder named in CHECK_OLD.
var COUNT_READS = [
  "var fs = require('fs'), reads = 0;",
  "['readdirSync', 'lstatSync', 'statSync', 'readFileSync'].forEach(function (name) {",
  "  var real = fs[name];",
  "  fs[name] = function (file) { if (String(file).indexOf(process.env.CHECK_OLD) === 0) reads++; return real.apply(fs, arguments); };",
  "});",
  "process.on('exit', function () { process.stderr.write('OLD-READS ' + reads + '\\n'); });",
].join("\n");

[
  { name: "loading the configuration", args: ["-e", "require(process.argv[1])", path.join(ROOT, "lib", "config.js")] },
  { name: "a command that starts no daemon", args: [path.join(ROOT, "bin", "cli.js"), "list-sessions"] },
].forEach(function (row) {
  test(row.name + " neither searches nor writes a home an earlier version copied", { timeout: 30000 }, function (t) {
    var h = makeHome(t);
    var preload = path.join(makeOutside(t, "count.js", COUNT_READS), "count.js");
    h.write("console/.migrated", "");
    h.write("sessions/projA/o.jsonl", "old");
    h.write("external-triggers/a.json", "{}");
    var before = snapshot(h.home);
    var res = spawnSync(process.execPath, ["-r", preload].concat(row.args), {
      encoding: "utf8", timeout: 20000, cwd: ROOT,
      env: homeEnv(h.home, { CLAGENTIC_CONSOLE_HOME: h.home, CHECK_OLD: h.at("sessions") }),
    });
    assert.match(res.stderr, /OLD-READS 0\n/);
    assert.deepEqual(snapshot(h.home), before);
  });
});

test("daemon start: a marker an earlier build wrote while loading still gives its message", { timeout: 60000 }, async function (t) {
  var h = makeHome(t);
  h.write("console/.migrated", JSON.stringify({ version: 2, failed: [], kept: [], onlyOld: [path.join("sessions", "o.jsonl")], newer: [], unread: [], triggers: {} }));
  h.write("sessions/o.jsonl", "old");
  var log = await daemonStart(t, h, {
    CONFIG_REL: "console/daemon.json",
    vars: homeEnv(h.home, { CLAGENTIC_CONSOLE_HOME: h.home, CLAGENTIC_CONSOLE_CONFIG: h.at("console", "daemon.json") }),
  });
  assert.match(log, /Only in the old place: 1 file, in: sessions\./);
});

test("a command that prints JSON keeps its standard output when the home has something to say", { timeout: 30000 }, function (t) {
  var h = makeHome(t);
  h.write("sessions/projA/o.jsonl", "old");
  var res = spawnSync(process.execPath, [path.join(ROOT, "bin", "cli.js"), "list-sessions"], {
    encoding: "utf8", timeout: 20000, cwd: h.home,
    env: homeEnv(h.home, { CLAGENTIC_CONSOLE_HOME: h.home }),
  });
  assert.equal(typeof JSON.parse(res.stdout).ok, "boolean", res.stdout);
  assert.match(res.stderr, /copied 1 file /);
});
