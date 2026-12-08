"use strict";
// Session files are created 0600 (never chmod-after-write), and a failed temp
// create never installs a file. umask is forced to 0 so a mode that relied on
// the default umask would show up as broader than 0600.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var os = require("os");

function makeSessionManager(tmpHome) {
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function(m) {
    delete require.cache[require.resolve(m)];
  });
  var origHome = process.env.CLAGENTIC_HOME;
  process.env.CLAGENTIC_HOME = tmpHome;
  var sessions;
  try {
    sessions = require("../lib/sessions");
  } finally {
    if (origHome === undefined) delete process.env.CLAGENTIC_HOME;
    else process.env.CLAGENTIC_HOME = origHome;
  }
  return sessions.createSessionManager({
    cwd: tmpHome,
    send: function() {},
    sendTo: function() {},
    sendEach: function() {},
  });
}

function findSessionFile(base, id) {
  var found = null;
  if (!fs.existsSync(base)) return null;
  fs.readdirSync(base).forEach(function(dir) {
    var c = path.join(base, dir, id + ".jsonl");
    if (fs.existsSync(c)) found = c;
  });
  return found;
}

function mode(p) { return fs.statSync(p).mode & 0o777; }

var posix = process.platform !== "win32";

test("session save sites create the file 0600 under umask 0", { skip: !posix }, function() {
  var oldUmask = process.umask(0);
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-lr0065fb-"));
  try {
    var sm = makeSessionManager(tmpHome);
    var base = path.join(tmpHome, "console", "sessions");

    // Full rewrite path.
    var a = sm.createSessionRaw({});
    a.cliSessionId = "sess-0065fb-full";
    sm.sendAndRecord(a, { type: "user_message", text: "hi" });
    sm.saveSessionFile(a);
    var fa = findSessionFile(base, a.cliSessionId);
    assert.equal(mode(fa).toString(8), "600");

    // In-place meta rewrite path (existing file loosened first).
    fs.chmodSync(fa, 0o644);
    a.title = "renamed";
    sm.saveSessionFile(a);
    assert.equal(mode(fa).toString(8), "600");

    // Append path creating a file before any full save.
    var b = sm.createSessionRaw({});
    b.cliSessionId = "sess-0065fb-append";
    var dir = path.dirname(fa);
    var fb = path.join(dir, b.cliSessionId + ".jsonl");
    sm.sendAndRecord(b, { type: "user_message", text: "hi" });
    sm.saveSessionFile(b);
    assert.equal(mode(fb).toString(8), "600");
  } finally {
    process.umask(oldUmask);
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("a temp file that cannot be created is logged and nothing is installed", { skip: !posix }, function() {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-test-lr0065fb-"));
  var origErr = console.error;
  var logged = [];
  try {
    var sm = makeSessionManager(tmpHome);
    var s = sm.createSessionRaw({});
    s.cliSessionId = "sess-0065fb-fail";
    sm.sendAndRecord(s, { type: "user_message", text: "hi" });
    sm.saveSessionFile(s);
    var f = findSessionFile(path.join(tmpHome, "console", "sessions"), s.cliSessionId);
    var before = fs.readFileSync(f, "utf8");

    // A non-empty directory squats the temp path: unlink and create both fail.
    var tmpPath = f + ".tmp." + process.pid;
    fs.mkdirSync(tmpPath);
    fs.writeFileSync(path.join(tmpPath, "keep"), "x");
    console.error = function() { logged.push(Array.prototype.join.call(arguments, " ")); };
    s.title = "changed";
    sm.saveSessionFile(s);
    console.error = origErr;

    assert.equal(fs.readFileSync(f, "utf8"), before, "installed file untouched");
    assert.ok(logged.some(function(l) { return l.indexOf("atomic session file write") !== -1; }), "failure logged");
  } finally {
    console.error = origErr;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
