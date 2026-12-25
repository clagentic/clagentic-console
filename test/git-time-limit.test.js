// A git call that is ended by its time limit, or whose answer is too large, is
// said in words to whoever asked. One table over the real modules.
//
// The git that runs is a stand-in. The call a row names waits (or does what the
// row says) and, for that call only, the limit is cut to half a second, so no row
// waits as long as the console would; the sentence still names the console's
// own seconds. In os-users mode the person is the account running the suite.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var childProcess = require("child_process");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-git-limit-"));
process.env.HOME = path.join(SANDBOX, "home");
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "data");

// The row's stand-in: { slow: the argument that marks the call, body, signal }.
var standIn = null;
var STAND_IN = path.join(SANDBOX, "stand-in-git");
var realExec = childProcess.execFileSync;
childProcess.execFileSync = function (command, args, options) {
  if (command !== "git" || !standIn) return realExec.apply(this, arguments);
  var slow = args.indexOf(standIn.slow) !== -1;
  return realExec(STAND_IN, args, slow ? Object.assign({}, options, { timeout: 500, killSignal: standIn.signal || "SIGTERM" }) : options);
};

// getent and id answer for the one person, under a name the host need not have.
var bin = path.join(SANDBOX, "bin");
fs.mkdirSync(bin);
var UID = process.getuid();
var GID = process.getgid();
fs.writeFileSync(path.join(bin, "getent"), "#!/bin/sh\necho 'asker:x:" + UID + ":" + GID + "::" + process.env.HOME + ":/bin/sh'\n", { mode: 0o755 });
fs.writeFileSync(path.join(bin, "id"), "#!/bin/sh\necho " + GID + "\n", { mode: 0o755 });
process.env.PATH = bin + path.delimiter + process.env.PATH;

var users = require("../lib/users");
var { attachPermissions } = require("../lib/users-permissions");
var { attachFilesystem } = require("../lib/project-filesystem");
var { createFileAccess } = require("../lib/project-file-scope");
var { createProjectAccess } = require("../lib/project-access");
var projectGit = require("../lib/project-git");
var worktree = require("../lib/worktree");

var ASKER = { id: "u-asker", username: "asker", role: "admin", linuxUser: "asker", permissions: { fileBrowser: true } };
var ACCOUNT = { uid: UID, gid: GID, user: "asker", home: process.env.HOME, shell: "/bin/sh", groups: [] };
users.findUserById = function (id) { return id === ASKER.id ? ASKER : null; };

var repo = path.join(SANDBOX, "repo");
var loopDir = path.join(repo, ".claude", "loops", "sched");
fs.mkdirSync(loopDir, { recursive: true });
fs.mkdirSync(path.join(repo, ".git"));
fs.writeFileSync(path.join(repo, "f.txt"), "one\n");
fs.writeFileSync(path.join(loopDir, "PROMPT.md"), "Do the task.");
fs.writeFileSync(path.join(loopDir, "JUDGE.md"), "Done.");

var WARN = "echo 'warning: a slow disk' >&2; ";
var WAIT = WARN + "exec sleep 30";

// `slow` is the argument that marks the call, `body` what the stand-in does then.
function git(slow, body, signal) {
  standIn = { slow: slow, signal: signal };
  fs.writeFileSync(STAND_IN, "#!/bin/sh\ncase \" $* \" in *\" " + slow + " \"*) " + (body || WAIT) + " ;; *) echo abc123 ;; esac\n", { mode: 0o755 });
}

function sentence(seconds, step) {
  return "Git took longer than " + seconds + " seconds and was stopped (" + step + "). Try again. " +
    "If it happens again, the disk or the repository is slow: run git in this folder in a terminal to see how long it takes.";
}

function read(args, osUsers) {
  try {
    return projectGit.runGit(args, { cwd: repo, osUsers: osUsers, account: osUsers ? ACCOUNT : null });
  } catch (e) {
    return projectGit.failureText(e);
  }
}

function askFiles(osUsers, msg) {
  var account = function () { return osUsers ? ACCOUNT : null; };
  var projectAccess = createProjectAccess({ users: users, onGetProjectAccess: null, isMultiUser: function () { return osUsers; } });
  var usersModule = attachPermissions({ loadUsers: function () { return { users: [ASKER] }; }, saveUsers: function () {}, findUserById: users.findUserById });
  var handlers = attachFilesystem({
    cwd: repo, slug: "p", osUsers: osUsers,
    sm: { sessions: new Map(), readSessionHistoryFromDisk: function () { return []; } },
    send: function () {}, sendTo: function (ws, obj) { ws.sent.push(obj); },
    fileAccess: createFileAccess({
      osUsers: osUsers, usersModule: usersModule, fsAsUser: function () {}, projectAccess: projectAccess,
      getOsUserInfoForWs: account, binaryExts: new Set(), maxSize: 1024,
    }),
    getOsUserInfoForWs: account, usersModule: usersModule, projectAccess: projectAccess,
    opts: {}, IGNORED_DIRS: new Set(), IMAGE_EXTS: new Set(),
  });
  var ws = { readyState: 1, _clagenticUser: osUsers ? ASKER : null, _clagenticAuthenticated: true, sent: [] };
  handlers.handleFilesystemMessage(ws, msg);
  return ws.sent[0].error || ws.sent[0].gitError;
}

function askRoute(osUsers, url) {
  var routes = require("../lib/project-http").attachHTTP({ cwd: repo, slug: "p", osUsers: osUsers, getOsUserInfoForReq: function () { return ACCOUNT; } });
  var body = "";
  routes.handleHTTP({ method: "GET", url: url, headers: {} }, { writeHead: function () {}, end: function (b) { body = b; } }, url);
  return JSON.parse(body).error;
}

// Starts a scheduled loop and ends its first turn, so that the loop's diff is made.
function runLoop(osUsers) {
  var sent = [], started = [], noop = function () {};
  var realTimeout = global.setTimeout;
  global.setTimeout = function (f, delay) { return delay >= 60000 ? { unref: noop } : realTimeout.apply(this, arguments); };
  try {
    var engine = require("../lib/project-loop").attachLoop({
      cwd: repo, slug: "p", osUsers: osUsers, rights: require("./helpers/every-right"),
      sm: {
        sessions: new Map(), setResolveLoopInfo: noop, saveSessionFile: noop, appendToSessionFile: noop, broadcastSessionList: noop,
        createSession: function () { return { localId: 1, history: [], loop: {} }; },
        recordHistoryEntry: function (s, o) { s.history.push(o); },
      },
      sdk: { startQuery: function (session) { started.push(session); } },
      send: function (m) { sent.push(m); }, sendTo: noop, sendToSession: noop, pushModule: null,
      getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; },
      getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop,
    });
    engine.stopTimer();
    engine.loopState.loopId = "sched";
    engine.loopState.loopFilesId = "sched";
    engine.startLoop({ maxIterations: 2, personId: osUsers ? ASKER.id : null, scheduleRecordId: "sched" });
    if (started.length) {
      started[0].history.push({ type: "done", code: 0 });
      started[0].onQueryComplete(started[0]);
    }
    engine.loopState.active = false;
    function first(type) { return sent.filter(function (m) { return m.type === type; })[0] || {}; }
    return { error: first("loop_error").text, run: first("schedule_run_finished").reason };
  } finally {
    global.setTimeout = realTimeout;
  }
}

var BOTH = [false, true];

var ROWS = [
  { id: "os-users mode, each of the three processes of a read is named", run: function () {
    [["--get-all", "reading the folders you trust"], ["--get-regexp", "reading the repository's filters"], ["diff", "git diff"]].forEach(function (step) {
      git(step[0]);
      assert.equal(read(["diff", "HEAD"], true), sentence(5, step[1]));
    });
  } },
  { id: "the file browser: history, diff and a file at a commit", run: function () {
    BOTH.forEach(function (osUsers) {
      git("log");
      assert.equal(askFiles(osUsers, { type: "fs_file_history", path: "f.txt" }), sentence(5, "git log"));
      git("show");
      assert.equal(askFiles(osUsers, { type: "fs_git_diff", path: "f.txt", hash: "abcd" }), sentence(5, "git show"));
      assert.equal(askFiles(osUsers, { type: "fs_file_at", path: "f.txt", hash: "abcd" }), sentence(5, "git show"));
    });
  } },
  { id: "the project's git routes", run: function () {
    BOTH.forEach(function (osUsers) {
      git("status");
      assert.equal(askRoute(osUsers, "/api/git-dirty"), sentence(5, "git status"));
      git("branch");
      assert.equal(askRoute(osUsers, "/api/branches"), sentence(5, "git branch"));
    });
  } },
  { id: "a loop's diff", run: function () {
    BOTH.forEach(function (osUsers) {
      git("diff");
      assert.equal(runLoop(osUsers).error, "Failed to generate git diff: " + sentence(30, "git diff"));
    });
  } },
  { id: "a worktree that is made, and one that is removed", run: function () {
    BOTH.forEach(function (osUsers) {
      var opts = { osUsers: osUsers, account: ACCOUNT };
      git("add");
      assert.deepEqual(worktree.createWorktree(repo, "feat", "feat", "main", opts), { ok: false, error: sentence(15, "git worktree") });
      git("remove");
      assert.deepEqual(worktree.removeWorktree(repo, "feat", opts), { ok: false, error: sentence(15, "git worktree") });
    });
  } },
  { id: "ended by SIGTERM, by SIGKILL, or ending by itself after the signal", run: function () {
    var ownStatus = function (status) { return "trap 'kill $!; exit " + status + "' TERM; " + WARN + "sleep 30 & wait"; };
    git("log");
    assert.equal(read(["log"], false), sentence(5, "git log"));
    git("log", WAIT, "SIGKILL");
    assert.equal(read(["log"], false), sentence(5, "git log"));
    git("log", ownStatus(3));
    assert.equal(read(["log"], false), sentence(5, "git log"));
    // 1 is also how git's config says that there is no such value.
    git("--get-all", ownStatus(1));
    assert.equal(read(["log"], true), sentence(5, "reading the folders you trust"));
    git("--get-regexp", ownStatus(1));
    assert.equal(read(["diff"], true), sentence(5, "reading the repository's filters"));
  } },
  { id: "a git ended from outside, and git's own words, are given as they are", run: function () {
    BOTH.forEach(function (osUsers) {
      git("log", "kill -TERM $$");
      assert.doesNotMatch(read(["log"], osUsers), /took longer/);
      git("log", "echo 'fatal: something of its own' >&2; exit 128");
      assert.equal(read(["log"], osUsers), "fatal: something of its own");
    });
  } },
  { id: "an answer above the limit of output says so, with the size", run: function () {
    BOTH.forEach(function (osUsers) {
      git("diff", "head -c 17000000 /dev/zero");
      assert.equal(askFiles(osUsers, { type: "fs_git_diff", path: "f.txt", hash: "abcd", hash2: "abce" }),
        "Git answered with more than 16 MB (git diff), which is more than the console shows.");
    });
  } },
];

BOTH.forEach(function (osUsers) {
  ROWS.push({ id: "the start of a loop, as its error and as the result of a scheduled run, os-users " + (osUsers ? "on" : "off"), run: function () {
    git("rev-parse");
    var why = "Failed to get git HEAD: " + sentence(5, "git rev-parse");
    assert.deepEqual(runLoop(osUsers), { error: why, run: why });
  } });
});

ROWS.forEach(function (row) {
  test(row.id, function () {
    try {
      row.run();
    } finally {
      standIn = null;
    }
  });
});
