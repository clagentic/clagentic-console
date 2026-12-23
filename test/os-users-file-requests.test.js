"use strict";
// File operations in os-users mode (fsAsUser, lib/os-users.js), with real
// processes: each operation is one process of the account that asks. As root
// the account is a real second one; otherwise it is whoever runs the suite.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-requests-")));
process.env.HOME = path.join(SANDBOX, "daemon-home");
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
fs.mkdirSync(process.env.HOME);
fs.mkdirSync(process.env.CLAGENTIC_CONSOLE_HOME);
test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

// Every process of an account that is started, and a stand-in for how one ends.
var started = [];
var standIn = null;
var realExec = childProcess.execFileSync;
childProcess.execFileSync = function (command, args, options) {
  if (!args || args.indexOf("-e") === -1) return realExec.apply(this, arguments);
  started.push({ command: command, args: args, input: options.input });
  return standIn ? standIn(command, args) : realExec.apply(this, arguments);
};

var osUsers = require("../lib/os-users");
require("../lib/yoke");
var { attachPermissions } = require("../lib/users-permissions");
var { attachFilesystem } = require("../lib/project-filesystem");
var { attachInstructions } = require("../lib/project-instructions");
var { createFileAccess } = require("../lib/project-file-scope");
var { createProjectAccess } = require("../lib/project-access");

var IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
var OTHER = 65534;

// Only the folder made here is opened. Where the second account cannot search a
// folder above it, its rows are skipped.
fs.chmodSync(SANDBOX, 0o755);

function secondAccount() {
  if (!IS_ROOT) return null;
  try {
    var info = osUsers.resolveOsUserInfoByUid(OTHER);
    var run = osUsers.asUser(info, process.execPath, ["-p", "require('fs').readdirSync(process.argv[1]).length", SANDBOX], { cwd: "/", stdio: "pipe" });
    realExec(run.command, run.args, run.options);
    return info;
  } catch (e) {
    return null;
  }
}

var SECOND = secondAccount();
var ACCOUNT_HOME = path.join(SANDBOX, "account-home");
fs.mkdirSync(ACCOUNT_HOME);
var ACCOUNT = Object.assign(
  SECOND || { uid: process.getuid(), gid: process.getgid(), user: "self", shell: "/bin/sh", groups: [] },
  { home: ACCOUNT_HOME });

// Root may change any file, so a file the account may not change needs the
// second account there.
var NO_REFUSAL = IS_ROOT && !SECOND && "needs a second account that can be started here";

function give(file) {
  if (SECOND) fs.chownSync(file, SECOND.uid, SECOND.gid);
}

// A project of the account with one file in it.
function project(name, content) {
  var dir = fs.mkdtempSync(path.join(SANDBOX, "p-"));
  fs.chmodSync(dir, 0o755);
  give(dir);
  var file = path.join(dir, name);
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o644);
  give(file);
  return { dir: dir, file: file };
}

// The same, where the account may read the file and not change it.
function closedProject(name, content) {
  var p = project(name, content);
  if (SECOND) fs.chownSync(p.file, 0, 0);
  else fs.chmodSync(p.file, 0o444);
  return p;
}

var USER = { id: "u-os", username: "osmember", role: "user", linuxUser: "osmember", permissions: { fileBrowser: true } };
var usersModule = attachPermissions({
  loadUsers: function () { return { users: [USER] }; },
  saveUsers: function () {},
  findUserById: function (id) { return id === USER.id ? USER : null; },
});

// The two editors, wired as lib/project.js wires them.
function editors(dir, account) {
  var osMode = !!account;
  var replies = [];
  var sendTo = function (ws, obj) { replies.push(obj); };
  var getInfo = function () { return account; };
  var projectAccess = createProjectAccess({ users: usersModule, onGetProjectAccess: null, isMultiUser: function () { return osMode; } });
  var fileAccess = createFileAccess({
    osUsers: osMode, usersModule: usersModule, fsAsUser: osUsers.fsAsUser, projectAccess: projectAccess,
    getOsUserInfoForWs: getInfo, binaryExts: new Set(), maxSize: 512 * 1024,
  });
  var files = attachFilesystem({
    cwd: dir, slug: "p", osUsers: osMode,
    sm: { sessions: new Map() }, send: function () {}, sendTo: sendTo,
    fileAccess: fileAccess, getOsUserInfoForWs: getInfo,
    startFileWatch: function () {}, stopFileWatch: function () {}, startDirWatch: function () {},
    usersModule: usersModule, fsAsUser: osUsers.fsAsUser, validateEnvString: function () {},
    projectAccess: projectAccess, opts: {}, IGNORED_DIRS: new Set(), IMAGE_EXTS: new Set(),
  });
  var instructions = attachInstructions({
    cwd: dir, osUsers: osMode, sendTo: sendTo, fileAccess: fileAccess, projectAccess: projectAccess,
    getOsUserInfoForWs: getInfo, fsAsUser: osUsers.fsAsUser, homeDir: process.env.HOME,
  });
  var ws = { readyState: 1, _clagenticUser: osMode ? USER : null, _clagenticAuthenticated: true };
  return {
    ask: function (msg) {
      var handlers = msg.type.indexOf("instructions_") === 0
        ? instructions.handleInstructionsMessage : files.handleFilesystemMessage;
      handlers(ws, Object.assign({ vendor: "claude" }, msg));
      return replies[replies.length - 1];
    },
  };
}

var EDITORS = [
  {
    id: "the file editor", name: "notes.txt",
    save: function (e, content) { return e.ask({ type: "fs_write", path: "notes.txt", content: content }); },
    refusal: /^EACCES: permission denied, open '.*notes\.txt'$/,
  },
  {
    id: "the instructions editor", name: "CLAUDE.md",
    save: function (e, content) {
      var id = "project:CLAUDE.md";
      var read = e.ask({ type: "instructions_read", id: id });
      return e.ask({ type: "instructions_write", id: id, content: content, base: read.hash });
    },
    refusal: /^Permission denied: this file cannot be changed by your account$/,
  },
];

function textOf(bytes, unit) {
  return unit.repeat(Math.ceil(bytes / Buffer.byteLength(unit))).slice(0, Math.floor(bytes * unit.length / Buffer.byteLength(unit)));
}

var OPERATIONS = [
  { op: "list", request: function (p) { return { dir: p.dir }; },
    check: function (got, p) { assert.deepEqual(got.map(function (e) { return e.name; }), [path.basename(p.file)]); } },
  { op: "stat", request: function (p) { return { file: p.file }; },
    check: function (got, p, text) { assert.equal(got.size, text.length); } },
  { op: "read", request: function (p) { return { file: p.file, readContent: true }; },
    check: function (got, p, text) { assert.equal(got.content, text); } },
  { op: "read_binary", request: function (p) { return { file: p.file }; },
    check: function (got, p, text) { assert.equal(got.buffer.toString(), text); } },
  { op: "write", request: function (p, text) { return { file: p.file, content: "saved " + text }; },
    check: function (got, p, text) { assert.equal(fs.readFileSync(p.file, "utf8"), "saved " + text); } },
];

OPERATIONS.forEach(function (row) {
  test(row.op + ": the same process arguments for every request, the request on standard input", function () {
    var runs = ["one", "a second text"].map(function (text) {
      var p = project(text.replace(/ /g, "-") + ".txt", text);
      var request = row.request(p, text);
      started.length = 0;
      row.check(osUsers.fsAsUser(row.op, request, ACCOUNT), p, text);
      assert.equal(started.length, 1);
      assert.deepEqual(JSON.parse(started[0].input || "null"), Object.assign({ op: row.op }, request));
      return { command: started[0].command, args: started[0].args };
    });
    assert.deepEqual(runs[0], runs[1]);
  });
});

var TEXTS = [
  { id: "128 KiB", text: textOf(128 * 1024, "x") },
  { id: "200 KiB with quotes, backslashes and characters outside ASCII", text: textOf(200 * 1024, "a \"b\" 'c' \\d é 漢\n") },
  { id: "1 MiB", text: textOf(1024 * 1024, "y") },
];

EDITORS.forEach(function (editor) {
  TEXTS.forEach(function (row) {
    test(editor.id + " saves " + row.id, function () {
      var p = project(editor.name, "old\n");
      var reply = editor.save(editors(p.dir, ACCOUNT), row.text);
      assert.equal(reply.error, undefined);
      assert.equal(reply.ok, true);
      assert.equal(fs.readFileSync(p.file, "utf8"), row.text);
    });
  });

  test(editor.id + " leaves a file the account may not change and says so", { skip: NO_REFUSAL }, function () {
    var p = closedProject(editor.name, "old\n");
    var reply = editor.save(editors(p.dir, ACCOUNT), "new\n");
    assert.equal(reply.ok, false);
    assert.match(reply.error, editor.refusal);
    assert.equal(fs.readFileSync(p.file, "utf8"), "old\n");
  });
});

test("a save that is refused has the system's code and message", { skip: NO_REFUSAL }, function () {
  var p = closedProject("notes.txt", "old\n");
  assert.throws(function () { osUsers.fsAsUser("write", { file: p.file, content: "new\n" }, ACCOUNT); },
    { code: "EACCES", message: "EACCES: permission denied, open '" + p.file + "'" });
});

[
  { id: "of 512 KiB", text: textOf(512 * 1024, "z") },
  { id: "of 512 KiB whose every byte takes several characters in JSON", text: textOf(512 * 1024, "\u0001") },
].forEach(function (row) {
  test("a file " + row.id + " opens whole", function () {
    var p = project("notes.txt", row.text);
    var reply = editors(p.dir, ACCOUNT).ask({ type: "fs_read", path: "notes.txt" });
    assert.equal(reply.error, undefined);
    assert.equal(reply.content, row.text);
  });
});

function ends(fields) {
  return function (command, args) {
    throw Object.assign(new Error("Command failed: " + command + " " + args.join(" ")), { stderr: "" }, fields);
  };
}

function answers(text) {
  return function () { return text; };
}

var ENDINGS = [
  { id: "runs out of time", end: ends({ code: "ETIMEDOUT", signal: "SIGKILL" }), says: "it did not end in time" },
  { id: "is ended by a signal", end: ends({ status: null, signal: "SIGKILL" }), says: "it was ended by SIGKILL" },
  { id: "ends with a status and no word", end: ends({ status: 7 }), says: "it ended with status 7" },
  { id: "answers with too much", end: ends({ code: "ENOBUFS" }), says: "it answered with too much" },
  { id: "answers with something that is not JSON", end: answers("secret-content{"), says: "its answer could not be understood" },
  { id: "answers with neither a result nor a failure", end: answers("{}"), says: "its answer could not be understood" },
];

ENDINGS.forEach(function (row) {
  test("a process that " + row.id + " is reported by how it ended", function (t) {
    standIn = row.end;
    t.after(function () { standIn = null; });
    assert.throws(function () {
      osUsers.fsAsUser("write", { file: path.join(SANDBOX, "secret-path"), content: "secret-content" }, ACCOUNT);
    }, { message: "The file operation failed: " + row.says + "." });
  });
});

test("without os-users mode a folder is listed and a file read and saved with no process of an account", function () {
  var p = project("notes.txt", "old\n");
  var e = editors(p.dir, null);
  started.length = 0;
  assert.equal(e.ask({ type: "fs_list", path: "." }).entries[0].name, "notes.txt");
  assert.equal(e.ask({ type: "fs_read", path: "notes.txt" }).content, "old\n");
  assert.equal(e.ask({ type: "fs_write", path: "notes.txt", content: "new\n" }).ok, true);
  assert.equal(fs.readFileSync(p.file, "utf8"), "new\n");
  assert.deepEqual(started, []);
});
