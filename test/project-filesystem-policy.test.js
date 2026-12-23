// The WebSocket file handlers (lib/project-filesystem.js) and the file-scope
// policy they share with the HTTP route and the watchers
// (lib/project-file-scope.js, lib/project-git.js).
//
// Real modules and a real git repository throughout; the only fakes are the
// socket, the session store and the OS-user helper (fsAsUser), which would
// need root and real accounts.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { execFileSync } = require("child_process");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-fs-policy-"));
process.env.HOME = path.join(SANDBOX, "home");
fs.mkdirSync(path.join(process.env.HOME, ".claude"), { recursive: true });
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "data");

var { attachPermissions } = require("../lib/users-permissions");
var { attachFilesystem } = require("../lib/project-filesystem");
var { createFileAccess, resolveGitPath } = require("../lib/project-file-scope");
var projectGit = require("../lib/project-git");
var worktree = require("../lib/worktree");
var { createProjectAccess } = require("../lib/project-access");
var { validateEnvString } = require("../lib/project");

var REPO = path.join(SANDBOX, "repo");
var OUTSIDE = path.join(SANDBOX, "outside.txt");
var HASH = null;

function git(args) {
  return execFileSync("git", args, {
    cwd: REPO, encoding: "utf8",
    env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }),
  });
}

test.before(function () {
  fs.mkdirSync(path.join(REPO, "src"), { recursive: true });
  fs.writeFileSync(OUTSIDE, "outside");
  git(["init", "-q"]);
  fs.writeFileSync(path.join(REPO, "src", "a.txt"), "one\n");
  git(["add", "src/a.txt"]);
  git(["commit", "-q", "-m", "first"]);
  fs.writeFileSync(path.join(REPO, "src", "a.txt"), "one\ntwo\n");
  git(["commit", "-q", "-am", "second"]);
  HASH = git(["rev-parse", "HEAD"]).trim();
});

test.after(function () {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

var USERS = {
  admin: { id: "u-admin", username: "admin", role: "admin" },
  member: { id: "u-member", username: "member", role: "user", permissions: { projectSettings: true } },
  nofiles: { id: "u-nofiles", username: "nofiles", role: "user", permissions: { fileBrowser: false } },
  osmember: { id: "u-os", username: "osmember", role: "user", linuxUser: "osmember", permissions: { fileBrowser: true } },
};

var usersModule = attachPermissions({
  loadUsers: function () { return { users: Object.keys(USERS).map(function (k) { return USERS[k]; }) }; },
  saveUsers: function () {},
  findUserById: function (id) {
    return Object.keys(USERS).map(function (k) { return USERS[k]; }).filter(function (u) { return u.id === id; })[0] || null;
  },
});

// A connection that passed the WebSocket upgrade's login check, which is what
// marks it authenticated. `unproven` builds one that never did.
function fakeSocket(user, osInfo, unproven) {
  return { readyState: 1, _clagenticUser: user || null, _clagenticAuthenticated: !unproven, osInfo: osInfo || null, sent: [] };
}

// A project's filesystem handler wired as lib/project.js wires it.
//   options.osUsers     os-users mode
//   options.multiUser   the daemon's mode; single-user otherwise, where a socket
//                       with no user is the implicit owner
function build(options) {
  options = options || {};
  var calls = { env: [], sharedEnv: [], fsAsUser: [], watch: [], unwatch: 0, dirWatch: [] };
  var sessions = new Map();
  var osUsers = !!options.osUsers;
  var projectAccess = createProjectAccess({
    users: usersModule,
    onGetProjectAccess: null,
    isMultiUser: function () { return !!options.multiUser; },
  });
  function getOsUserInfoForWs(ws) { return osUsers ? ws.osInfo : null; }
  function fsAsUser(op, args, info) {
    calls.fsAsUser.push({ op: op, args: args, info: info });
    if (op === "stat") return { size: 5 };
    if (op === "read") return { size: 5, content: "as-user" };
    if (op === "list") return [{ name: "listed.txt", isDir: false }];
    return { ok: true };
  }
  var fileAccess = createFileAccess({
    osUsers: osUsers, usersModule: usersModule, fsAsUser: fsAsUser, projectAccess: projectAccess,
    getOsUserInfoForWs: getOsUserInfoForWs,
    binaryExts: new Set([".png"]), maxSize: 512 * 1024,
  });
  var handlers = attachFilesystem({
    cwd: REPO, slug: "mine", osUsers: osUsers,
    sm: { sessions: sessions, readSessionHistoryFromDisk: function (s) { return s.history; } },
    send: function () {},
    sendTo: function (ws, obj) { ws.sent.push(obj); },
    fileAccess: fileAccess,
    getOsUserInfoForWs: getOsUserInfoForWs,
    startFileWatch: function (ws, p) { calls.watch.push(p); },
    stopFileWatch: function () { calls.unwatch++; },
    startDirWatch: function (ws, p) { calls.dirWatch.push(p); },
    usersModule: usersModule, fsAsUser: fsAsUser, validateEnvString: validateEnvString,
    projectAccess: projectAccess,
    opts: {
      onGetProjectEnv: function (s) { calls.env.push(["get", s]); return { envrc: "A=1" }; },
      onSetProjectEnv: function (s, e) { calls.env.push(["set", s, e]); return { ok: true }; },
      onGetSharedEnv: function () { calls.sharedEnv.push("get"); return { envrc: "S=1" }; },
      onSetSharedEnv: function (e) { calls.sharedEnv.push(["set", e]); return { ok: true }; },
    },
    IGNORED_DIRS: new Set([".git", "node_modules"]),
    IMAGE_EXTS: new Set([".png"]),
  });
  return { handlers: handlers, calls: calls, sessions: sessions };
}

function send(ws, rig, msg) {
  var handled = rig.handlers.handleFilesystemMessage(ws, msg);
  return { handled: handled, last: ws.sent[ws.sent.length - 1] };
}

// --- Project env uses the authorized slug ----------------------------------

test("project env messages act on the project they arrive in, whatever slug they carry", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  var got = send(ws, rig, { type: "get_project_env", slug: "someone-elses" }).last;
  assert.equal(got.slug, "mine");
  var set = send(ws, rig, { type: "set_project_env", slug: "someone-elses", envrc: "B=2" }).last;
  assert.equal(set.slug, "mine");
  assert.deepEqual(rig.calls.env, [["get", "mine"], ["set", "mine", "B=2"]]);
});

test("project env refuses a value that is not text", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  var res = send(ws, rig, { type: "set_project_env", envrc: { split: 1 } }).last;
  assert.equal(res.ok, false);
  assert.deepEqual(rig.calls.env, []);
});

test("project env still needs the projectSettings permission", function () {
  var rig = build();
  var res = send(fakeSocket(USERS.nofiles), rig, { type: "get_project_env" }).last;
  assert.equal(res.type, "error");
  assert.deepEqual(rig.calls.env, []);
});

// --- Global settings are administrator-only ----------------------------------

test("the global CLAUDE.md and the shared environment are for administrators only", function () {
  var globalMd = path.join(process.env.HOME, ".claude", "CLAUDE.md");
  fs.writeFileSync(globalMd, "original");
  var rig = build({ multiUser: true });
  var member = fakeSocket(USERS.member);
  ["read_global_claude_md", "write_global_claude_md", "get_shared_env", "set_shared_env"].forEach(function (type) {
    var res = send(member, rig, { type: type, content: "pwned", envrc: "X=1" }).last;
    assert.equal(res.type, "error", type + " is refused to a member who holds projectSettings");
    assert.match(res.text, /admin/i);
  });
  var anonymous = fakeSocket(null);
  ["read_global_claude_md", "write_global_claude_md", "get_shared_env", "set_shared_env"].forEach(function (type) {
    var res = send(anonymous, rig, { type: type, content: "pwned", envrc: "X=1" }).last;
    assert.equal(res.type, "error", type + " is refused when there is no user in multi-user mode");
  });
  assert.equal(fs.readFileSync(globalMd, "utf8"), "original");
  assert.deepEqual(rig.calls.sharedEnv, []);

  var admin = fakeSocket(USERS.admin);
  assert.equal(send(admin, rig, { type: "read_global_claude_md" }).last.content, "original");
  assert.equal(send(admin, rig, { type: "write_global_claude_md", content: "updated" }).last.ok, true);
  assert.equal(fs.readFileSync(globalMd, "utf8"), "updated");
  assert.equal(send(admin, rig, { type: "get_shared_env" }).last.envrc, "S=1");
  assert.equal(send(admin, rig, { type: "set_shared_env", envrc: "S=2" }).last.ok, true);
});

// --- Single-user mode: the connection with no user is the owner -------------------

test("single-user mode, no user: the owner reads and writes the global CLAUDE.md and the shared environment", function () {
  var globalMd = path.join(process.env.HOME, ".claude", "CLAUDE.md");
  fs.writeFileSync(globalMd, "owner-original");
  var rig = build();
  var owner = fakeSocket(null);
  assert.equal(send(owner, rig, { type: "read_global_claude_md" }).last.content, "owner-original");
  assert.equal(send(owner, rig, { type: "write_global_claude_md", content: "owner-updated" }).last.ok, true);
  assert.equal(fs.readFileSync(globalMd, "utf8"), "owner-updated");
  assert.equal(send(owner, rig, { type: "get_shared_env" }).last.envrc, "S=1");
  assert.equal(send(owner, rig, { type: "set_shared_env", envrc: "S=3" }).last.ok, true);
  assert.deepEqual(rig.calls.sharedEnv, ["get", ["set", "S=3"]]);
});

test("single-user mode, no user: project env, files, search, watch, history, diff and file-at all work", function () {
  var rig = build();
  var owner = fakeSocket(null);
  assert.equal(send(owner, rig, { type: "get_project_env", slug: "someone-elses" }).last.slug, "mine");
  assert.equal(send(owner, rig, { type: "set_project_env", envrc: "B=2" }).last.ok, true);
  assert.deepEqual(send(owner, rig, { type: "fs_list", path: "src" }).last.entries.map(function (e) { return e.name; }), ["a.txt"]);
  assert.equal(send(owner, rig, { type: "fs_read", path: "src/a.txt" }).last.content, "one\ntwo\n");
  assert.equal(send(owner, rig, { type: "fs_search", query: "a.t" }).last.entries[0].path, "src/a.txt");
  send(owner, rig, { type: "fs_watch", path: "src/a.txt" });
  assert.deepEqual(rig.calls.watch, ["src/a.txt"]);
  var file = path.join(REPO, "src", "a.txt");
  rig.sessions.set(1, editSession(1, "someone", "private", "legacy-private", file));
  var history = send(owner, rig, { type: "fs_file_history", path: "src/a.txt" }).last;
  assert.equal(history.entries.filter(function (e) { return e.source === "git"; }).length, 2);
  assert.deepEqual(history.entries.filter(function (e) { return e.source === "session"; }).map(function (e) { return e.sessionTitle; }), ["legacy-private"], "the owner sees every session's edits");
  assert.match(send(owner, rig, { type: "fs_git_diff", path: "src/a.txt", hash: HASH }).last.diff, /\+two/);
  assert.equal(send(owner, rig, { type: "fs_file_at", path: "src/a.txt", hash: HASH }).last.content, "one\ntwo\n");
});

test("each git history entry carries its first parent hash, empty for a root commit", function () {
  var rig = build();
  var gitEntries = send(fakeSocket(null), rig, { type: "fs_file_history", path: "src/a.txt" }).last.entries
    .filter(function (e) { return e.source === "git"; });
  var firstHash = git(["rev-list", "--max-parents=0", "HEAD"]).trim();
  assert.deepEqual(
    gitEntries.map(function (e) { return [e.hash, e.parent]; }),
    [[HASH, firstHash], [firstHash, ""]]
  );
});

test("across a rename, history entries carry the name the file had at the commit and at its parent", function () {
  var rig = build();
  var owner = fakeSocket(null);
  // A directory of its own: the other tests list and search src/.
  fs.mkdirSync(path.join(REPO, "ren"), { recursive: true });
  fs.writeFileSync(path.join(REPO, "ren", "r.txt"), "old name\n");
  git(["add", "ren/r.txt"]);
  git(["commit", "-q", "-m", "add r"]);
  git(["mv", "ren/r.txt", "ren/r2.txt"]);
  git(["commit", "-q", "-m", "rename r"]);
  fs.appendFileSync(path.join(REPO, "ren", "r2.txt"), "edited\n");
  git(["commit", "-q", "-am", "edit r2"]);

  var byMessage = {};
  send(owner, rig, { type: "fs_file_history", path: "ren/r2.txt" }).last.entries
    .filter(function (e) { return e.source === "git"; })
    .forEach(function (e) { byMessage[e.message] = e; });

  assert.deepEqual([byMessage["edit r2"].path, byMessage["edit r2"].parentPath], ["ren/r2.txt", "ren/r2.txt"]);
  assert.deepEqual([byMessage["rename r"].path, byMessage["rename r"].parentPath], ["ren/r2.txt", "ren/r.txt"]);
  assert.deepEqual([byMessage["add r"].path, byMessage["add r"].parentPath], ["ren/r.txt", "ren/r.txt"]);

  var rename = byMessage["rename r"];
  var before = send(owner, rig, { type: "fs_file_at", path: rename.parentPath, hash: rename.parent }).last;
  assert.equal(before.content, "old name\n", "the rename commit's before side is the file under its old name");
});

test("multi-user mode, no user: every file, settings and git message is refused and nothing throws", function () {
  var rig = build({ multiUser: true });
  var stranger = fakeSocket(null);
  ["read_global_claude_md", "get_shared_env"].forEach(function (type) {
    assert.equal(send(stranger, rig, { type: type }).last.type, "error", type);
  });
  assert.equal(send(stranger, rig, { type: "set_shared_env", envrc: "X=1" }).last.type, "error");
  ["fs_list", "fs_read", "fs_write", "fs_search", "fs_watch", "fs_file_history", "fs_git_diff", "fs_file_at"].forEach(function (type) {
    var res = send(stranger, rig, { type: type, path: "src/a.txt", content: "x", query: "a", hash: HASH }).last;
    assert.match(res.error, /Authentication required/, type);
  });
  assert.deepEqual(rig.calls.sharedEnv, []);
  assert.deepEqual(rig.calls.watch, []);
  assert.equal(fs.readFileSync(path.join(REPO, "src", "a.txt"), "utf8"), "one\ntwo\n", "nothing was written");
});

test("single-user mode, no user and no proof of login: every file, settings and git message is refused", function () {
  var rig = build();
  var stranger = fakeSocket(null, null, true);
  ["read_global_claude_md", "write_global_claude_md", "get_shared_env", "set_shared_env"].forEach(function (type) {
    assert.equal(send(stranger, rig, { type: type, content: "x", envrc: "X=1" }).last.type, "error", type);
  });
  ["fs_list", "fs_read", "fs_write", "fs_search", "fs_watch", "fs_file_history", "fs_git_diff", "fs_file_at"].forEach(function (type) {
    var res = send(stranger, rig, { type: type, path: "src/a.txt", content: "x", query: "a", hash: HASH }).last;
    assert.match(res.error, /Authentication required/, type);
  });
  assert.deepEqual(rig.calls.sharedEnv, []);
  assert.deepEqual(rig.calls.watch, []);
});

// --- The file gate covers every fs_* message but fs_unwatch ------------------

test("every fs_ message except fs_unwatch needs the fileBrowser permission", function () {
  var rig = build();
  var denied = fakeSocket(USERS.nofiles);
  var messages = [
    { type: "fs_list", path: "." },
    { type: "fs_read", path: "src/a.txt" },
    { type: "fs_write", path: "src/a.txt", content: "x" },
    { type: "fs_search", query: "a" },
    { type: "fs_watch", path: "src/a.txt" },
    { type: "fs_file_history", path: "src/a.txt" },
    { type: "fs_git_diff", path: "src/a.txt", hash: HASH },
    { type: "fs_file_at", path: "src/a.txt", hash: HASH },
    { type: "fs_delete", path: "src/a.txt" },
    { type: "fs_rename", path: "src/a.txt" },
    { type: "fs_mkdir", path: "d" },
    { type: "fs_upload", path: "d" },
  ];
  messages.forEach(function (msg) {
    var res = send(denied, rig, msg);
    assert.equal(res.handled, true, msg.type + " is answered");
    assert.equal(res.last.type, msg.type + "_result", msg.type);
    assert.match(res.last.error, /not permitted/, msg.type);
  });
  assert.deepEqual(rig.calls.watch, [], "no watch was started");
  assert.equal(fs.readFileSync(path.join(REPO, "src", "a.txt"), "utf8"), "one\ntwo\n", "nothing was written");

  send(denied, rig, { type: "fs_unwatch" });
  assert.equal(rig.calls.unwatch, 1, "fs_unwatch still releases what the connection holds");
});

test("a user with the fileBrowser permission lists, reads, searches and watches", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  assert.deepEqual(send(ws, rig, { type: "fs_list", path: "src" }).last.entries.map(function (e) { return e.name; }), ["a.txt"]);
  assert.equal(send(ws, rig, { type: "fs_read", path: "src/a.txt" }).last.content, "one\ntwo\n");
  assert.equal(send(ws, rig, { type: "fs_search", query: "a.t" }).last.entries[0].path, "src/a.txt");
  send(ws, rig, { type: "fs_watch", path: "src/a.txt" });
  assert.deepEqual(rig.calls.watch, ["src/a.txt"]);
  assert.deepEqual(rig.calls.dirWatch, ["src"], "listing registers a watch for this connection");
});

test("paths that are not strings, or leave the project, are refused rather than thrown on", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  [undefined, null, 5, {}, ["a"], "../outside.txt", "src/../../outside.txt", "src/a.txt\u0000x", OUTSIDE].forEach(function (bad) {
    ["fs_read", "fs_write", "fs_list"].forEach(function (type) {
      // A listing with no path lists the project root, which is not an escape.
      if (type === "fs_list" && (bad === undefined || bad === null)) return;
      var res = send(ws, rig, { type: type, path: bad, content: "x" }).last;
      assert.ok(res.error, type + " " + JSON.stringify(bad) + " is refused");
    });
  });
  assert.equal(fs.readFileSync(OUTSIDE, "utf8"), "outside");
  assert.equal(send(ws, rig, { type: "fs_search", query: { trim: 1 } }).last.entries.length, 0);
});

test("a symlink that leaves the project is not followed", function () {
  var link = path.join(REPO, "escape");
  fs.symlinkSync(SANDBOX, link);
  try {
    var rig = build();
    var res = send(fakeSocket(USERS.member), rig, { type: "fs_read", path: "escape/outside.txt" }).last;
    assert.match(res.error, /denied/i);
  } finally {
    fs.unlinkSync(link);
  }
});

// --- Git: revisions and paths are validated ---------------------------------

test("a revision that git could read as an option is refused before git runs", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  var marker = path.join(SANDBOX, "option-injection-marker");
  var hostile = ["--output=" + marker, "-p", "--help", "HEAD", "main", "abc;ls", "", "0x12", "12", "g".repeat(8), 123, { a: 1 }, ["abc1234"]];
  hostile.forEach(function (hash) {
    var diff = send(ws, rig, { type: "fs_git_diff", path: "src/a.txt", hash: hash || "x", hash2: hash === "" ? null : undefined }).last;
    assert.ok(diff.error, "fs_git_diff " + JSON.stringify(hash));
    var secondOperand = send(ws, rig, { type: "fs_git_diff", path: "src/a.txt", hash: HASH, hash2: hash || "x" }).last;
    assert.ok(secondOperand.error, "fs_git_diff hash2 " + JSON.stringify(hash));
    var at = send(ws, rig, { type: "fs_file_at", path: "src/a.txt", hash: hash || "x" }).last;
    assert.ok(at.error, "fs_file_at " + JSON.stringify(hash));
  });
  assert.equal(fs.existsSync(marker), false, "git was never handed an option");
});

test("a hex revision and a project-relative path still produce the diff and the file at that commit", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  var diff = send(ws, rig, { type: "fs_git_diff", path: "src/a.txt", hash: HASH }).last;
  assert.equal(diff.error, undefined);
  assert.match(diff.diff, /\+two/);
  var short = send(ws, rig, { type: "fs_git_diff", path: "src/a.txt", hash: HASH.slice(0, 8) }).last;
  assert.match(short.diff, /\+two/);
  var at = send(ws, rig, { type: "fs_file_at", path: "src/a.txt", hash: HASH }).last;
  assert.equal(at.content, "one\ntwo\n");
  var history = send(ws, rig, { type: "fs_file_history", path: "src/a.txt" }).last;
  assert.equal(history.entries.filter(function (e) { return e.source === "git"; }).length, 2);
});

test("git paths must be inside the project", function () {
  var rig = build();
  var ws = fakeSocket(USERS.member);
  ["../outside.txt", "/etc/passwd", OUTSIDE, "src/../../x", "src/a.txt\u0000", ".", ""].forEach(function (bad) {
    var msgs = [
      { type: "fs_git_diff", path: bad || "x", hash: HASH },
      { type: "fs_file_at", path: bad || "x", hash: HASH },
      { type: "fs_file_history", path: bad || "x" },
    ];
    msgs.forEach(function (msg) {
      if (bad === "" ) return;
      var res = send(ws, rig, msg).last;
      assert.ok(res.error, msg.type + " " + JSON.stringify(bad) + " is refused");
    });
  });
  assert.equal(resolveGitPath(REPO, "src/a.txt"), "src/a.txt");
  assert.equal(resolveGitPath(REPO, "./src/../src/a.txt"), "src/a.txt");
  assert.equal(resolveGitPath(REPO, REPO + "/src/a.txt"), "src/a.txt");
  assert.equal(resolveGitPath(REPO, ".."), null);
  assert.equal(resolveGitPath(REPO, 5), null);
});

// --- File history leaves out sessions the user cannot read -------------------

function editSession(localId, ownerId, visibility, title, filePath) {
  return {
    localId: localId, ownerId: ownerId, sessionVisibility: visibility, title: title,
    createdAt: 1000, lastActivity: 2000,
    history: [
      { type: "user_message", text: "change " + title },
      { type: "tool_executing", id: "t" + localId, name: "Edit", input: { file_path: filePath, old_string: "one", new_string: "two" } },
    ],
  };
}

test("file history includes edits from sessions the user can read and leaves out the rest", function () {
  var rig = build();
  var file = path.join(REPO, "src", "a.txt");
  rig.sessions.set(1, editSession(1, USERS.member.id, "private", "members-own", file));
  rig.sessions.set(2, editSession(2, USERS.admin.id, "private", "admins-private", file));
  rig.sessions.set(3, editSession(3, USERS.admin.id, "shared", "admins-shared", file));
  var res = send(fakeSocket(USERS.member), rig, { type: "fs_file_history", path: "src/a.txt" }).last;
  var titles = res.entries.filter(function (e) { return e.source === "session"; }).map(function (e) { return e.sessionTitle; }).sort();
  assert.deepEqual(titles, ["admins-shared", "members-own"]);

  var asAdmin = send(fakeSocket(USERS.admin), rig, { type: "fs_file_history", path: "src/a.txt" }).last;
  var adminTitles = asAdmin.entries.filter(function (e) { return e.source === "session"; }).map(function (e) { return e.sessionTitle; }).sort();
  assert.deepEqual(adminTitles, ["admins-private", "admins-shared"], "the owner of a private session still sees it");
});

// --- os-users mode: no privileged fallback -----------------------------------

test("in os-users mode a user without an OS identity is refused and no read happens as the daemon", function () {
  var rig = build({ osUsers: true });
  var ws = fakeSocket(USERS.admin, null);
  ["fs_list", "fs_read", "fs_write", "fs_search", "fs_watch", "fs_file_history", "fs_git_diff", "fs_file_at"].forEach(function (type) {
    var res = send(ws, rig, { type: type, path: "src/a.txt", content: "x", query: "a", hash: HASH }).last;
    assert.match(res.error, /OS user identity/, type);
  });
  assert.deepEqual(rig.calls.fsAsUser, []);
  assert.deepEqual(rig.calls.watch, []);
  assert.equal(fs.readFileSync(path.join(REPO, "src", "a.txt"), "utf8"), "one\ntwo\n");
});

test("in os-users mode files are read, listed and written as the user's own identity", function () {
  var rig = build({ osUsers: true });
  var info = { uid: 4242, gid: 4242, home: "/home/osmember" };
  var ws = fakeSocket(USERS.osmember, info);
  assert.equal(send(ws, rig, { type: "fs_read", path: "src/a.txt" }).last.content, "as-user");
  assert.equal(send(ws, rig, { type: "fs_list", path: "src" }).last.entries[0].name, "listed.txt");
  assert.equal(send(ws, rig, { type: "fs_write", path: "src/a.txt", content: "w" }).last.ok, true);
  assert.ok(rig.calls.fsAsUser.length >= 3);
  rig.calls.fsAsUser.forEach(function (c) { assert.deepEqual(c.info, info); });
  assert.equal(fs.readFileSync(path.join(REPO, "src", "a.txt"), "utf8"), "one\ntwo\n", "the daemon wrote nothing itself");
});

// --- Git runs as the repository's owner, with repo-driven programs off --------

// The account's primary group, as the account database gives it.
function primaryGroup(uid) {
  return Number(execFileSync("id", ["-g", String(uid)], { encoding: "utf8" }));
}

function recordingExec() {
  var calls = [];
  function exec(bin, argv, execOpts) { calls.push({ bin: bin, argv: argv, opts: execOpts }); return ""; }
  exec.calls = calls;
  return exec;
}

// The account of the person who asks, as the caller hands it over: here the
// process's own uid and gid, so that no rights are needed to start as it.
function ownAccount(home) {
  return { uid: process.getuid(), gid: process.getgid(), user: "asker", home: home || "/home/asker", shell: "/bin/sh", groups: [] };
}

test("in os-users mode git runs as the account handed over, with no safe.directory value of the console's", function () {
  var exec = recordingExec();
  projectGit.runGit(["log", "-1"], { cwd: REPO, osUsers: true, exec: exec, account: { uid: 4242, gid: 4242, user: "asker", home: "/home/asker", groups: [] } });
  assert.ok(exec.calls.length > 0);
  exec.calls.forEach(function (call) {
    assert.deepEqual([call.opts.uid, call.opts.gid, call.opts.env.HOME], [4242, 4242, "/home/asker"]);
    assert.equal(call.opts.env.GIT_CONFIG_COUNT, undefined);
  });
  var read = exec.calls[exec.calls.length - 1];
  assert.equal(read.argv.join(" ").indexOf("safe.directory"), -1);
});

// The arguments and environment of each read, and the filters that are switched
// off for the two that compare against working files.
[
  { args: ["log", "--follow", "--", "f.txt"] },
  { args: ["show", "abcd", "--format=", "--", "f.txt"] },
  { args: ["show", "abcd:f.txt"] },
  { args: ["diff", "abcd", "abce", "--", "f.txt"], working: true },
  { args: ["status", "--porcelain"], working: true },
  { args: ["branch", "-a"] },
  { args: ["worktree", "list", "--porcelain"] },
].forEach(function (row) {
  test("as the person who asks, the switches of: git " + row.args.join(" "), function () {
    var calls = [];
    projectGit.runGit(row.args, {
      cwd: REPO, osUsers: true, account: ownAccount(),
      exec: function (bin, argv, opts) {
        calls.push({ argv: argv, opts: opts });
        return argv.indexOf("--get-regexp") !== -1 ? "filter.lfs.clean\0filter.lfs.smudge\0filter.a.b.process\0" : "";
      },
    });
    var read = calls[calls.length - 1];
    var joined = read.argv.join(" ");
    assert.match(joined, /-c log\.showSignature=false -c diff\.submodule=short/);
    assert.deepEqual([read.opts.env.GIT_NO_LAZY_FETCH, read.opts.env.GIT_ALLOW_PROTOCOL, read.opts.env.GIT_CONFIG_GLOBAL, read.opts.env.GIT_CONFIG_NOSYSTEM], ["1", "none", "/dev/null", "1"]);
    ["filter.lfs.clean=", "filter.lfs.smudge=", "filter.lfs.process=", "filter.lfs.required=false", "filter.a.b.clean="].forEach(function (pair) {
      assert.equal(read.argv.indexOf(pair) !== -1, !!row.working, pair);
    });
    assert.equal(read.argv.indexOf("--ignore-submodules=dirty") !== -1, row.args[0] === "status" || row.args[0] === "diff");
  });
});

test("a diff that git takes for one outside a repository gives the refusal git gives elsewhere", function () {
  function failed(stderr) { return Object.assign(new Error("Command failed"), { status: 129, stderr: stderr }); }
  assert.throws(function () {
    projectGit.runGit(["diff", "abcd"], {
      cwd: REPO, osUsers: true, account: ownAccount(),
      exec: function (bin, argv) {
        if (argv.indexOf("rev-parse") !== -1) throw failed("fatal: detected dubious ownership in repository at '/srv/shared'\n");
        if (argv.indexOf("diff") !== -1) throw failed("warning: Not a git repository. Use --no-index to compare two paths outside a working tree\nusage: git diff --no-index\n");
        return "";
      },
    });
  }, /git config --global --add safe\.directory \/srv\/shared\n/);
});

test("a filter that cannot be switched off refuses the read", function () {
  var reads = 0;
  assert.throws(function () {
    projectGit.runGit(["status"], {
      cwd: REPO, osUsers: true, account: ownAccount(),
      exec: function (bin, argv) {
        if (argv.indexOf("status") !== -1) reads++;
        return argv.indexOf("--get-regexp") !== -1 ? "filter.a=b.clean\0" : "";
      },
    });
  }, /cannot be switched off: a=b$/);
  assert.equal(reads, 0);
});

test("a safe.directory value is taken from the person's config and never from the repository's", function () {
  var home = fs.mkdtempSync(path.join(SANDBOX, "asker-"));
  fs.writeFileSync(path.join(home, ".gitconfig"), "[safe]\n\tdirectory = /from/the/person\n\tdirectory =\n\tdirectory = /after/a/reset\n[color]\n\tui = always\n");
  var repo = hostileRepo();
  repo.git(["config", "--add", "safe.directory", "/from/the/repository"]);
  var argvs = [];
  projectGit.runGit(["log", "-1"], {
    cwd: repo.dir, osUsers: true, account: ownAccount(home),
    exec: function (bin, argv, opts) { argvs.push(argv); return execFileSync(bin, argv, opts); },
  });
  var passed = argvs[argvs.length - 1].filter(function (a) { return /^(safe|color)\./.test(a) && a.indexOf("/from/the/repository") === -1; });
  var mine = passed.filter(function (a) { return /after|person|=$/.test(a); });
  assert.deepEqual(mine, ["safe.directory=/from/the/person", "safe.directory=", "safe.directory=/after/a/reset"]);
  assert.equal(argvs[argvs.length - 1].join(" ").indexOf("/from/the/repository"), -1);
  assert.equal(argvs[argvs.length - 1].join(" ").indexOf("color."), -1);
});

test("outside os-users mode git keeps the daemon's identity", function () {
  var exec = recordingExec();
  projectGit.runGit(["log", "-1"], { cwd: REPO, osUsers: false, exec: exec });
  assert.equal(exec.calls[0].opts.uid, undefined);
  assert.equal(exec.calls[0].opts.gid, undefined);
});

test("a repository whose owner cannot be established fails closed", function () {
  var exec = recordingExec();
  var noRepo = path.join(SANDBOX, "not-a-repo");
  fs.mkdirSync(noRepo, { recursive: true });
  assert.throws(function () { projectGit.runGit(["log", "-1"], { cwd: noRepo, osUsers: true, asOwner: true, exec: exec }); }, /repository owner/);
  assert.throws(function () { projectGit.repositoryOwner(path.join(SANDBOX, "missing-dir")); }, /repository owner/);
  assert.equal(exec.calls.length, 0, "git was not started");
});

test("a project in a subdirectory of its repository runs git as the repository's owner", function () {
  var exec = recordingExec();
  var sub = path.join(REPO, "src");
  var st = fs.statSync(path.join(REPO, ".git"));
  assert.equal(projectGit.findRepositoryRoot(sub), REPO);
  assert.equal(projectGit.findRepositoryRoot(REPO), REPO);
  var owner = projectGit.repositoryOwner(sub);
  assert.deepEqual([owner.uid, owner.gid], [st.uid, primaryGroup(st.uid)]);
  projectGit.runGit(["rev-parse", "--git-dir"], { cwd: sub, osUsers: true, asOwner: true, exec: exec });
  assert.equal(exec.calls[0].opts.uid, st.uid);
  assert.equal(exec.calls[0].opts.gid, primaryGroup(st.uid));
  assert.equal(exec.calls[0].opts.cwd, sub, "git still runs in the project directory");
});

test("the nearest enclosing repository decides the owner, and a .git file counts", function () {
  var outer = fs.mkdtempSync(path.join(SANDBOX, "nested-"));
  fs.mkdirSync(path.join(outer, ".git"));
  var inner = path.join(outer, "inner");
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, ".git"), "gitdir: ../elsewhere\n");
  var deep = path.join(inner, "a", "b");
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(projectGit.findRepositoryRoot(deep), inner, "a worktree's .git file is the nearest entry");
  assert.equal(projectGit.findRepositoryRoot(path.join(outer, "other-dir-that-does-not-exist")), outer);
});

test("a directory with no repository above it is refused, and so is an unreadable one", function () {
  var exec = recordingExec();
  var bare = fs.mkdtempSync(path.join(SANDBOX, "bare-"));
  assert.equal(projectGit.findRepositoryRoot(bare), null);
  assert.throws(function () { projectGit.runGit(["log", "-1"], { cwd: path.join(bare, "sub"), osUsers: true, asOwner: true, exec: exec }); }, /repository owner/);
  assert.equal(exec.calls.length, 0);
});

// Which account owns a repository, and which links on the way to it are
// followed. One table. Nothing here needs root: who a link and an entry belong
// to is given at the fs boundary, and no git process is started. None of the
// uids has an account entry.
var OWNER_UID = 61001;
var OTHER_UID = 61002;
var CONSOLE_UID = 61003;

// `owners` maps a real path to the uid it reads as belonging to. A folder that
// is only looked at is the console account's with mode 755, unless `owners`
// says whose it is.
function withOwners(owners, swap, fn) {
  var real = { lstatSync: fs.lstatSync, statSync: fs.statSync, fstatSync: fs.fstatSync, openSync: fs.openSync };
  var geteuid = process.geteuid;
  function give(st, at) {
    return owners[at] === undefined ? st : Object.assign(st, { uid: owners[at], gid: owners[at] });
  }
  fs.lstatSync = function (p) {
    var st = real.lstatSync.apply(fs, arguments);
    if (!st.isDirectory()) return give(st, p);
    st.mode = (st.mode & ~0o7777) | 0o755;
    return give(Object.assign(st, { uid: CONSOLE_UID }), p);
  };
  fs.statSync = function (p) { return give(real.statSync.apply(fs, arguments), fs.realpathSync(p)); };
  fs.fstatSync = function (fd) { return give(real.fstatSync.apply(fs, arguments), fs.readlinkSync("/proc/self/fd/" + fd)); };
  fs.openSync = function (p) {
    if (swap && p === swap.at) swap.run();
    return real.openSync.apply(fs, arguments);
  };
  process.geteuid = function () { return CONSOLE_UID; };
  try { return fn(); } finally {
    Object.assign(fs, real);
    process.geteuid = geteuid;
  }
}

// A project path with "locked" in its name.
function lockedNameLink(base) {
  var repo = repoAt(base);
  var link = path.join(base, "locked-project");
  fs.symlinkSync(repo, link);
  return { cwd: link, entry: path.join(repo, ".git"), link: link };
}

// A repository at base/area/repo with a subdirectory.
function repoAt(base) {
  var repo = path.join(base, "area", "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "sub"));
  return repo;
}

// Each returns { cwd, entry, link, holder }: the project folder, the real .git
// entry, the link on the way to it, if there is one, and the folder that holds
// .git when that is not the entry's own folder.
function projectPathLink(base) {
  var repo = repoAt(base);
  fs.symlinkSync(repo, path.join(base, "project"));
  return { cwd: path.join(base, "project"), entry: path.join(repo, ".git"), link: path.join(base, "project") };
}
function folderAboveLink(base) {
  var repo = repoAt(base);
  fs.symlinkSync("area", path.join(base, "alias"));
  return { cwd: path.join(base, "alias", "repo"), entry: path.join(repo, ".git"), link: path.join(base, "alias") };
}
function gitEntryLink(base) {
  var repo = repoAt(base);
  var moved = path.join(base, "gitdir");
  fs.renameSync(path.join(repo, ".git"), moved);
  fs.symlinkSync(moved, path.join(repo, ".git"));
  return { cwd: repo, entry: moved, link: path.join(repo, ".git"), holder: repo };
}
function subdirectoryLink(base) {
  var repo = repoAt(base);
  fs.symlinkSync(path.join(repo, "sub"), path.join(base, "project"));
  return { cwd: path.join(base, "project"), entry: path.join(repo, ".git"), link: path.join(base, "project") };
}
function subdirectory(base) {
  var repo = repoAt(base);
  return { cwd: path.join(repo, "sub"), entry: path.join(repo, ".git") };
}
function realWorktree(base) {
  var main = path.join(base, "main");
  fs.mkdirSync(main);
  var env = Object.assign({}, process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
  [["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "first"], ["worktree", "add", "-q", path.join(base, "tree")]].forEach(function (args) {
    execFileSync("git", args, { cwd: main, env: env, stdio: "pipe" });
  });
  return { cwd: path.join(base, "tree"), entry: path.join(base, "tree", ".git") };
}
function submoduleFile(base) {
  var repo = repoAt(base);
  var module = path.join(repo, "module");
  fs.mkdirSync(module);
  fs.writeFileSync(path.join(module, ".git"), "gitdir: ../.git/modules/module\n");
  return { cwd: module, entry: path.join(module, ".git") };
}

// The entry is replaced after it was located and before it is opened.
function replacedByFolderLink(base, made) {
  var repo = path.dirname(made.entry);
  var other = path.join(base, "other");
  fs.mkdirSync(path.join(other, ".git"), { recursive: true });
  fs.renameSync(repo, repo + "-moved");
  fs.symlinkSync(other, repo);
}
function replacedByLink(base, made) {
  fs.renameSync(made.entry, made.entry + "-moved");
  fs.symlinkSync(made.entry + "-moved", made.entry);
}

// `link` is who the link belongs to, and `holder` who the folder that holds .git
// belongs to when not the owner. A row with `refused` starts nothing.
var OWNER_ROWS = [
  { id: "a project path that is a link of uid 0 is followed", make: projectPathLink, link: 0 },
  { id: "a project path that is a link of the console's account is followed", make: projectPathLink, link: CONSOLE_UID },
  { id: "a project path that is a link of the repository's owner is followed", make: projectPathLink, link: OWNER_UID },
  { id: "a project path that is a link into a subdirectory of the repository is followed", make: subdirectoryLink, link: 0 },
  { id: "a folder above the project that is a link of the repository's owner is followed", make: folderAboveLink, link: OWNER_UID },
  { id: ".git as a link of the repository's owner is followed", make: gitEntryLink, link: OWNER_UID },
  { id: "a project path that is a link of another account is refused", make: projectPathLink, link: OTHER_UID, refused: true },
  { id: "a folder above the project that is a link of another account is refused", make: folderAboveLink, link: OTHER_UID, refused: true },
  { id: ".git as a link of another account is refused", make: gitEntryLink, link: OTHER_UID, refused: true },
  { id: "a .git folder and the folder that holds it of different accounts are refused", make: subdirectory, holder: OTHER_UID, refused: true },
  { id: "a .git file and the folder that holds it of different accounts are refused", make: submoduleFile, holder: OTHER_UID, refused: true },
  { id: "an error that names a path with locked in it is shown as it is", make: lockedNameLink, link: OTHER_UID, refused: true },
  { id: "an entry reached through another folder when it is opened is refused", make: subdirectory, swap: replacedByFolderLink, refused: true },
  { id: "an entry that is a link when it is opened is refused", make: subdirectory, swap: replacedByLink, refused: true },
  { id: "a project in a subdirectory runs as the owner", make: subdirectory },
  { id: "a worktree made by git runs as the owner of its .git file", make: realWorktree },
  { id: "a submodule's .git file decides by its own owner", make: submoduleFile },
];

// The owner is asked for by the worktree search only: its two read calls.
var ASKS = {
  "the repository check": function (cwd, exec) { projectGit.runGit(["rev-parse", "--git-dir"], { cwd: cwd, osUsers: true, asOwner: true, exec: exec }); },
  "the worktree list": function (cwd, exec) { projectGit.runGit(["worktree", "list"], { cwd: cwd, osUsers: true, asOwner: true, exec: exec }); },
};

OWNER_ROWS.forEach(function (row) {
  // The replaced-entry rows are about the lookup, which all three share.
  var asks = row.refused && !row.swap ? Object.keys(ASKS) : ["the worktree list"];
  asks.forEach(function (ask) {
    test("repository owner: " + row.id + (asks.length > 1 ? ", for " + ask : ""), function () {
      var base = fs.realpathSync(fs.mkdtempSync(path.join(SANDBOX, "owner-")));
      var made = row.make(base);
      var owners = {};
      owners[made.entry] = OWNER_UID;
      var holder = made.holder || path.dirname(made.entry);
      owners[holder] = row.holder === undefined ? OWNER_UID : row.holder;
      if (made.link) owners[made.link] = row.link;
      var swap = row.swap && { at: made.entry, run: function () { swap.at = null; row.swap(base, made); } };
      var exec = recordingExec();
      var open = fs.readdirSync("/proc/self/fd").length;
      withOwners(owners, swap, function () {
        function asked() { ASKS[ask](made.cwd, exec); }
        if (!row.refused) {
          asked();
          assert.deepEqual([exec.calls[0].opts.uid, exec.calls[0].opts.gid], [OWNER_UID, OWNER_UID]);
          return;
        }
        var named = row.swap ? "$" : row.holder === undefined ? ": the link " + made.link + " belongs" : ": the folder " + holder + " and its .git " + made.entry + " belong to different accounts";
        assert.throws(asked, new RegExp("^Error: Cannot determine the repository owner" + named));
        assert.equal(exec.calls.length, 0, "git was not started");
      });
      assert.equal(fs.readdirSync("/proc/self/fd").length, open, "no descriptor is left open");
    });
  });
});

test("a project for which git is not started has the reason in the log once, until it changes or git starts there", function () {
  var daemonProjects = require("../lib/daemon-projects");
  var base = fs.realpathSync(fs.mkdtempSync(path.join(SANDBOX, "logged-")));
  var repo = repoAt(base);
  var owners = {};
  owners[path.join(repo, ".git")] = OWNER_UID;
  owners[repo] = OTHER_UID;
  var logged = [];
  var realError = console.error;
  console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  function ask() {
    daemonProjects.rescanWorktrees({}, repo, "logged", null, null, { osUsers: true });
    daemonProjects.rescanWorktrees({}, repo, "logged", null, null, { osUsers: true });
    assert.throws(function () { projectGit.runGit(["worktree", "list"], { cwd: repo, osUsers: true, asOwner: true, exec: recordingExec() }); });
  }
  var differ = "[project-git] Git was not started for " + repo + ": Cannot determine the repository owner: the folder " + repo + " and its .git " + path.join(repo, ".git") + " belong to different accounts";
  try {
    withOwners(owners, null, function () {
      ask();
      assert.deepEqual(logged, [differ]);
      owners[repo] = OWNER_UID;
      projectGit.runGit(["rev-parse", "--git-dir"], { cwd: repo, osUsers: true, asOwner: true, exec: recordingExec() });
      owners[repo] = OTHER_UID;
      ask();
      assert.deepEqual(logged, [differ, differ], "logged again after git started there");
      var gitEntry = path.join(repo, ".git");
      var moved = path.join(base, "gitdir");
      fs.renameSync(gitEntry, moved);
      fs.symlinkSync(moved, gitEntry);
      owners[moved] = OWNER_UID;
      owners[gitEntry] = OTHER_UID;
      owners[repo] = OWNER_UID;
      ask();
      assert.equal(logged.length, 3, "logged again when the reason changes");
      fs.unlinkSync(gitEntry);
      ask();
      assert.equal(logged.length, 3, "a folder without a repository is refused and not logged");
    });
  } finally {
    console.error = realError;
  }
});

// The second uid of the rows that need root, and a group it is not otherwise in.
var SECOND_UID = 65534;
var SHARED_GID = 52777;

test("as another user: a .git file that names a repository of another account reads nothing from it", function (t) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    t.skip("needs root to give a file to another uid");
    return;
  }
  var named = hostileRepo();
  execFileSync("chmod", ["-R", "go+rX", named.dir]);
  var folder = fs.mkdtempSync(path.join(SANDBOX, "git-file-"));
  fs.writeFileSync(path.join(folder, ".git"), "gitdir: " + path.join(named.dir, ".git") + "\n");
  execFileSync("chown", ["-R", SECOND_UID + ":" + SECOND_UID, folder]);
  fs.chmodSync(SANDBOX, 0o755);
  assert.equal(projectGit.repositoryOwner(folder).uid, SECOND_UID);
  assert.throws(function () { projectGit.runGit(["log", "-1"], { cwd: folder, osUsers: true, asOwner: true }); }, /dubious ownership/);
});

test("as another user: a repository shared through a group is read by an owner in that group only", function (t) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    t.skip("needs root to run git as another uid");
    return;
  }
  var realPath = process.env.PATH;
  if (!realPath.split(path.delimiter).some(function (d) { return fs.existsSync(path.join(d, "setpriv")); })) {
    t.skip("setpriv is not installed on this host");
    return;
  }
  var repo = hostileRepo();
  var objects = path.join(repo.dir, ".git", "objects");
  execFileSync("chown", ["-R", SECOND_UID + ":" + SECOND_UID, repo.dir]);
  execFileSync("chown", ["-R", "0:" + SHARED_GID, objects]);
  execFileSync("chmod", ["-R", "g+rX,o-rwx", objects]);
  fs.chmodSync(SANDBOX, 0o755);
  // The account's groups come from a stand-in for id.
  var bin = fs.mkdtempSync(path.join(SANDBOX, "bin-"));
  var realId = execFileSync("sh", ["-c", "command -v id"], { encoding: "utf8" }).trim();
  function groups(list) {
    fs.writeFileSync(path.join(bin, "id"), "#!/bin/sh\nif [ \"$1\" = -G ]; then echo " + list + "; else exec " + realId + " \"$@\"; fi\n", { mode: 0o755 });
  }
  function read() { return projectGit.runGit(["log", "--format=%s", "-1"], { cwd: repo.dir, osUsers: true, asOwner: true }); }
  process.env.PATH = bin + path.delimiter + realPath;
  try {
    groups(SECOND_UID + " " + SHARED_GID);
    assert.match(read(), /second/);
    groups(String(SECOND_UID));
    assert.throws(read);
  } finally {
    process.env.PATH = realPath;
  }
});

// The folders above the sandbox are the host's own. While `fn` runs they are
// looked at without write access for a group or for others, so that a row goes
// by what it sets up itself.
function belowSandbox(fn) {
  var realLstat = fs.lstatSync;
  var above = fs.realpathSync(SANDBOX);
  fs.lstatSync = function (p) {
    var st = realLstat.apply(fs, arguments);
    if (above.indexOf(path.join(String(p), path.sep)) === 0) st.mode &= ~0o022;
    return st;
  };
  try { return fn(); } finally { fs.lstatSync = realLstat; }
}

test("as another user: a link is followed or refused by who it belongs to", function (t) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    t.skip("needs root to give a link to another uid");
    return;
  }
  var OWNER = 65534;
  var mine = hostileRepo();
  var theirs = hostileRepo();
  execFileSync("chown", ["-R", OWNER + ":" + OWNER, theirs.dir]);
  fs.chmodSync(SANDBOX, 0o755);
  var toTheirs = theirs.dir + "-link";
  fs.symlinkSync(theirs.dir, toTheirs);
  assert.match(belowSandbox(function () { return projectGit.runGit(["log", "--format=%s", "-1"], { cwd: toTheirs, osUsers: true, asOwner: true }); }), /second/);
  var toMine = mine.dir + "-link";
  fs.symlinkSync(mine.dir, toMine);
  fs.lchownSync(toMine, OWNER, OWNER);
  var gitLink = fs.mkdtempSync(path.join(SANDBOX, "git-link-"));
  fs.symlinkSync(path.join(mine.dir, ".git"), path.join(gitLink, ".git"));
  fs.lchownSync(path.join(gitLink, ".git"), OWNER, OWNER);
  [[toMine, toMine], [gitLink, path.join(gitLink, ".git")]].forEach(function (pair) {
    assert.throws(function () { projectGit.runGit(["log", "-1"], { cwd: pair[0], osUsers: true, asOwner: true }); }, function (e) {
      return e.message.indexOf("the link " + pair[1]) !== -1;
    });
  });
});

test("every call switches off the programs a repository can name, and diff rendering skips external drivers and textconv", function () {
  var exec = recordingExec();
  ["diff", "show", "log"].forEach(function (sub) {
    projectGit.runGit([sub, "x"], { cwd: REPO, exec: exec });
  });
  projectGit.runGit(["status"], { cwd: REPO, exec: exec });
  exec.calls.forEach(function (call) {
    var joined = call.argv.join(" ");
    assert.match(joined, /-c core\.fsmonitor=false/);
    assert.match(joined, /-c core\.hooksPath=\/dev\/null/);
    assert.match(joined, /-c diff\.external= /);
  });
  exec.calls.slice(0, 3).forEach(function (call) {
    assert.ok(call.argv.indexOf("--no-ext-diff") > -1 && call.argv.indexOf("--no-textconv") > -1, call.argv[6]);
  });
  assert.equal(exec.calls[3].argv.indexOf("--no-ext-diff"), -1);
});

// A repository whose own config tries to run a program in every way git allows.
function hostileRepo() {
  var dir = fs.mkdtempSync(path.join(SANDBOX, "hostile-"));
  var markers = path.join(dir, "..", path.basename(dir) + "-markers");
  fs.mkdirSync(markers);
  // One program per mechanism, each leaving a marker named for it.
  function program(name, body) {
    var file = path.join(SANDBOX, "mark-" + path.basename(dir) + "-" + name + ".sh");
    fs.writeFileSync(file, "#!/bin/sh\ntouch \"" + markers + "/" + name + "\"\n" + (body || ""), { mode: 0o755 });
    return file;
  }
  function g(args) {
    return execFileSync("git", args, {
      cwd: dir, encoding: "utf8",
      env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }),
    });
  }
  g(["init", "-q"]);
  fs.writeFileSync(path.join(dir, "f.txt"), "one\n");
  fs.writeFileSync(path.join(dir, ".gitattributes"), "*.txt diff=evil\n");
  g(["add", "f.txt", ".gitattributes"]);
  g(["commit", "-q", "-m", "first"]);
  fs.writeFileSync(path.join(dir, "f.txt"), "one\ntwo\n");
  g(["commit", "-q", "-am", "second"]);
  var scripts = [program("textconv", "cat \"$1\"\n"), program("external"), program("fsmonitor")];
  g(["config", "diff.evil.textconv", scripts[0]]);
  g(["config", "diff.external", scripts[1]]);
  g(["config", "core.fsmonitor", scripts[2]]);
  return { dir: dir, markers: markers, scripts: scripts, git: g, hash: g(["rev-parse", "HEAD"]).trim() };
}

test("a repository whose config names textconv, diff.external and fsmonitor programs never runs them during history, diff or file-at", function () {
  var repo = hostileRepo();

  // The repository is hostile: git run without the hardening does run its programs.
  repo.git(["diff", "HEAD~1", "HEAD"]);
  repo.git(["diff", "--no-ext-diff", "--textconv", "HEAD~1", "HEAD"]);
  repo.git(["status"]);
  assert.deepEqual(fs.readdirSync(repo.markers).sort(), ["external", "fsmonitor", "textconv"], "the control run fires the configured programs");
  fs.readdirSync(repo.markers).forEach(function (m) { fs.unlinkSync(path.join(repo.markers, m)); });

  var calls = [
    ["log", "--format=%H|%at|%an|%s", "--follow", "--", "f.txt"],
    ["diff", repo.hash + "~1", repo.hash, "--", "f.txt"],
    ["show", repo.hash, "--format=", "--", "f.txt"],
    ["show", repo.hash + ":f.txt"],
    ["status"],
  ];
  calls.forEach(function (args) {
    projectGit.runGit(args, { cwd: repo.dir });
  });
  assert.deepEqual(fs.readdirSync(repo.markers), [], "no program named by the repository's config ran");
});

test("the same hostile repository stays inert through the WebSocket handlers", function () {
  var repo = hostileRepo();
  var handlers = attachFilesystem({
    cwd: repo.dir, slug: "mine", osUsers: false,
    sm: { sessions: new Map(), readSessionHistoryFromDisk: function () { return []; } },
    send: function () {}, sendTo: function (ws, obj) { ws.sent.push(obj); },
    fileAccess: createFileAccess({
      osUsers: false, usersModule: usersModule, fsAsUser: function () {},
      getOsUserInfoForWs: function () { return null; }, binaryExts: new Set(), maxSize: 512 * 1024,
    }),
    getOsUserInfoForWs: function () { return null; },
    startFileWatch: function () {}, stopFileWatch: function () {}, startDirWatch: function () {},
    usersModule: usersModule, fsAsUser: function () {}, validateEnvString: validateEnvString,
    projectAccess: createProjectAccess({ users: usersModule, onGetProjectAccess: null, isMultiUser: function () { return false; } }),
    opts: {}, IGNORED_DIRS: new Set([".git"]), IMAGE_EXTS: new Set(),
  });
  var ws = fakeSocket(null);
  ["fs_file_history", "fs_git_diff", "fs_file_at"].forEach(function (type) {
    handlers.handleFilesystemMessage(ws, { type: type, path: "f.txt", hash: repo.hash });
  });
  var diff = ws.sent.filter(function (m) { return m.type === "fs_git_diff_result"; })[0];
  assert.match(diff.diff, /\+two/, "the diff is still produced from the committed blobs");
  assert.deepEqual(fs.readdirSync(repo.markers), []);
});

test("as another user: git runs as the repository's owner and its config programs stay inert", function (t) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    t.skip("needs root to run git as another uid");
    return;
  }
  var repo = hostileRepo();
  var OWNER = 65534;
  execFileSync("chown", ["-R", OWNER + ":" + OWNER, repo.dir, repo.markers]);
  fs.chmodSync(SANDBOX, 0o755);
  // The daemon (root) does not own this repository; git would refuse it as
  // "dubious ownership" unless it runs as the owner.
  assert.throws(function () { projectGit.runGit(["log", "-1"], { cwd: repo.dir, osUsers: false }); });
  var out = projectGit.runGit(["log", "--format=%s", "-1"], { cwd: repo.dir, osUsers: true, asOwner: true });
  assert.match(out, /second/);
  projectGit.runGit(["diff", repo.hash + "~1", repo.hash, "--", "f.txt"], { cwd: repo.dir, osUsers: true, asOwner: true });
  projectGit.runGit(["status"], { cwd: repo.dir, osUsers: true, asOwner: true });
  assert.deepEqual(fs.readdirSync(repo.markers), [], "no marker was created by any program");
});

test("as another user: a project in a repository subdirectory still reads its history as the repository's owner", function (t) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) {
    t.skip("needs root to run git as another uid");
    return;
  }
  var repo = hostileRepo();
  var sub = path.join(repo.dir, "pkg");
  fs.mkdirSync(sub);
  var OWNER = 65534;
  execFileSync("chown", ["-R", OWNER + ":" + OWNER, repo.dir, repo.markers]);
  fs.chmodSync(SANDBOX, 0o755);
  var out = projectGit.runGit(["log", "--format=%s", "-1"], { cwd: sub, osUsers: true, asOwner: true });
  assert.match(out, /second/);
  assert.deepEqual(fs.readdirSync(repo.markers), [], "no marker was created by any program");
});

// --- Who git runs as, with real git and real second uids ------------------------
//
// One table, a row per request. A repository of OWNER, in which the members of
// SHARED_GID may write, is asked for through the console's own entry points by
// somebody else and by the owner. Every program the repository's config names
// leaves the uid it ran with. The console's own account is uid 0, a third one.

var OWNER = 61001;
var PERSON = 61002;

// getent and id answer for the two accounts, which the host does not have.
function accountStandIns(dir, homes) {
  var bin = fs.mkdtempSync(path.join(dir, "accounts-"));
  function real(name) { return execFileSync("sh", ["-c", "command -v " + name], { encoding: "utf8" }).trim(); }
  var getent = "#!/bin/sh\ncase \"$2\" in\n";
  [["owner", OWNER], ["person", PERSON]].forEach(function (a) {
    getent += a[0] + "|" + a[1] + ") echo '" + a[0] + ":x:" + a[1] + ":" + a[1] + "::" + homes[a[0]] + ":/bin/sh' ;;\n";
  });
  getent += "*) exec " + real("getent") + " \"$@\" ;;\nesac\n";
  var id = "#!/bin/sh\ncase \"$1 $2\" in\n'-G owner') echo '" + OWNER + " " + SHARED_GID + "' ;;\n'-G person') echo '" + PERSON + " " + SHARED_GID + "' ;;\n*) exec " + real("id") + " \"$@\" ;;\nesac\n";
  fs.writeFileSync(path.join(bin, "getent"), getent, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "id"), id, { mode: 0o755 });
  // git writes a signature to a temporary file before it starts the program,
  // and the accounts may have no writable temporary folder in a test sandbox.
  var tmp = fs.mkdtempSync(path.join(dir, "tmp-"));
  fs.chmodSync(tmp, 0o1777);
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nTMPDIR='" + tmp + "' exec " + real("git") + " \"$@\"\n", { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  return bin;
}

var PEOPLE = {
  owner: { id: "u-owner", username: "owner", role: "user", linuxUser: "owner", permissions: { fileBrowser: true } },
  person: { id: "u-person", username: "person", role: "user", linuxUser: "person", permissions: { fileBrowser: true } },
};

// A repository with a signed-looking last commit, a nested repository and a
// changed file, and a program writer for what a row puts into its config.
function sharedRepo() {
  var base = fs.mkdtempSync(path.join(SANDBOX, "shared-"));
  var repo = path.join(base, "project");
  var marks = path.join(base, "marks");
  fs.mkdirSync(repo);
  fs.writeFileSync(marks, "");
  function g(args, cwd, input) {
    return execFileSync("git", args, {
      cwd: cwd || repo, encoding: "utf8", input: input,
      env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }),
    });
  }
  var nested = path.join(repo, "nested");
  fs.mkdirSync(nested);
  g(["init", "-q", "-b", "main"], nested);
  fs.writeFileSync(path.join(nested, "n.txt"), "one\n");
  g(["add", "n.txt"], nested);
  g(["commit", "-q", "-m", "one"], nested);
  g(["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "f.txt"), "one\n");
  g(["add", "f.txt", "nested"]);
  g(["commit", "-q", "-m", "first"]);
  fs.writeFileSync(path.join(repo, "f.txt"), "one\ntwo\n");
  g(["commit", "-q", "-am", "second"]);
  var raw = g(["cat-file", "commit", "HEAD"]);
  var at = raw.indexOf("\n\n");
  var signed = raw.slice(0, at) + "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n made-up\n -----END PGP SIGNATURE-----" + raw.slice(at);
  g(["update-ref", "refs/heads/main", g(["hash-object", "-t", "commit", "-w", "--stdin"], repo, signed).trim()]);
  return {
    dir: repo, nested: nested, git: g, marks: marks,
    hash: g(["rev-parse", "HEAD"]).trim(),
    first: g(["rev-parse", "HEAD~1"]).trim(),
    program: function (name, then) {
      var file = path.join(base, name);
      fs.writeFileSync(file, "#!/bin/sh\nid -u >> '" + marks + "'\n" + then + "\n", { mode: 0o755 });
      return file;
    },
    share: function () {
      execFileSync("chown", ["-R", OWNER + ":" + SHARED_GID, repo]);
      execFileSync("chmod", ["-R", "g+rwX,o+rX", repo]);
      fs.chmodSync(base, 0o755);
      fs.chmodSync(marks, 0o666);
    },
    ranAs: function () { return fs.readFileSync(marks, "utf8").split("\n").filter(Boolean).map(Number); },
  };
}

function signatureProgram(r) {
  r.git(["config", "log.showSignature", "true"]);
  r.git(["config", "gpg.program", r.program("sig", "exit 1")]);
}
function missingObjectProgram(r) {
  var blob = r.git(["rev-parse", r.first + ":f.txt"]).trim();
  [["core.repositoryformatversion", "1"], ["remote.p.url", r.dir], ["remote.p.promisor", "true"],
    ["remote.p.uploadpack", r.program("upload", "exit 1")], ["extensions.partialClone", "p"]].forEach(function (kv) { r.git(["config", kv[0], kv[1]]); });
  fs.unlinkSync(path.join(r.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
}
function filterProgram(r, dir) {
  var cwd = dir || r.dir;
  var file = dir ? "n.txt" : "f.txt";
  r.git(["config", "filter.f.clean", r.program("clean", "cat")], cwd);
  r.git(["config", "filter.f.smudge", r.program("smudge", "cat")], cwd);
  r.git(["config", "filter.f.required", "true"], cwd);
  fs.writeFileSync(path.join(cwd, ".gitattributes"), "*.txt filter=f\n");
  // Changed to the same length, so that git has to read the content to tell.
  var was = fs.readFileSync(path.join(cwd, file), "utf8");
  fs.writeFileSync(path.join(cwd, file), was.split("").reverse().join(""));
}
function hookProgram(r) {
  fs.mkdirSync(path.join(r.dir, ".git", "hooks"), { recursive: true });
  fs.copyFileSync(r.program("hook", ""), path.join(r.dir, ".git", "hooks", "post-checkout"));
  fs.chmodSync(path.join(r.dir, ".git", "hooks", "post-checkout"), 0o755);
}

// Each ask returns { error } or { result } through the entry point the page uses.
function askFiles(r, account, user, msg) {
  var handlers = attachFilesystem({
    cwd: r.dir, slug: "shared", osUsers: true,
    sm: { sessions: new Map(), readSessionHistoryFromDisk: function () { return []; } },
    send: function () {}, sendTo: function (ws, obj) { ws.sent.push(obj); },
    fileAccess: createFileAccess({
      osUsers: true, usersModule: usersModule, fsAsUser: function () {},
      getOsUserInfoForWs: function () { return account; }, binaryExts: new Set(), maxSize: 512 * 1024,
    }),
    getOsUserInfoForWs: function () { return account; },
    startFileWatch: function () {}, stopFileWatch: function () {}, startDirWatch: function () {},
    usersModule: usersModule, fsAsUser: function () {}, validateEnvString: validateEnvString,
    projectAccess: createProjectAccess({ users: usersModule, onGetProjectAccess: null, isMultiUser: function () { return true; } }),
    opts: {}, IGNORED_DIRS: new Set([".git"]), IMAGE_EXTS: new Set(),
  });
  var ws = fakeSocket(user);
  handlers.handleFilesystemMessage(ws, msg);
  var reply = ws.sent[0];
  var error = reply.error || reply.gitError;
  if (error) return { error: error };
  return { result: reply.entries || reply.diff || reply.content };
}

function askRoute(r, account, url) {
  var routes = require("../lib/project-http").attachHTTP({ cwd: r.dir, slug: "shared", osUsers: true, getOsUserInfoForReq: function () { return account; } });
  var req = { method: "GET", url: url, headers: {} };
  var body = "";
  routes.handleHTTP(req, { writeHead: function () {}, end: function (b) { body = b; } }, url);
  var answer = JSON.parse(body);
  return answer.error ? { error: answer.error } : { result: answer };
}

// Starts a loop as `user` and ends its first turn, so that the loop's diff is made.
function askLoop(r, account, user) {
  var sent = [], started = [], sessions = new Map(), noop = function () {};
  var users = require("../lib/users");
  var find = users.findUserById;
  users.findUserById = function (id) { return id === user.id ? user : null; };
  var originalTimeout = global.setTimeout;
  global.setTimeout = function (f, delay) { return delay >= 60000 ? { unref: noop } : originalTimeout.apply(this, arguments); };
  try {
    var dir = path.join(r.dir, ".claude", "loops", "loop_real");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "PROMPT.md"), "Do the task.");
    fs.writeFileSync(path.join(dir, "JUDGE.md"), "Done.");
    var engine = require("../lib/project-loop").attachLoop({
      cwd: r.dir, slug: "shared", osUsers: true,
      sm: {
        sessions: sessions, setResolveLoopInfo: noop, saveSessionFile: noop, appendToSessionFile: noop, broadcastSessionList: noop,
        createSession: function () { var s = { localId: sessions.size + 1, history: [], loop: {} }; sessions.set(s.localId, s); return s; },
        recordHistoryEntry: function (s, o) { s.history.push(o); },
      },
      sdk: { startQuery: function (session, text) { started.push({ session: session, text: text }); } },
      send: function (m) { sent.push(m); }, sendTo: noop, sendToSession: noop, pushModule: null,
      getHubSchedules: function () { return []; }, getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop,
    });
    engine.stopTimer();
    engine.loopState.loopId = "loop_real";
    engine.loopState.loopFilesId = null;
    engine.startLoop({ maxIterations: 2, personId: user.id });
    if (started.length) {
      var coder = started[0].session;
      coder.history.push({ type: "done", code: 0 });
      coder.onQueryComplete(coder);
    }
    var failed = sent.filter(function (m) { return m.type === "loop_error"; })[0];
    engine.loopState.active = false;
    if (failed) return { error: failed.text };
    return { result: started[1].text.split("## Changes Made (git diff)")[1].split("Based on the evaluation")[0] };
  } finally {
    global.setTimeout = originalTimeout;
    users.findUserById = find;
  }
}

// A filter whose name is empty. No process line, which git would take instead,
// and the file keeps its size, so that git reads it through the filter.
function emptyNameFilterProgram(r) {
  fs.appendFileSync(path.join(r.dir, ".git", "config"), "[filter \"\"]\n\tclean = " + r.program("unnamed", "cat") + "\n");
  fs.writeFileSync(path.join(r.dir, ".gitattributes"), "*.txt filter=\n");
  fs.writeFileSync(path.join(r.dir, "f.txt"), "one\nowt\n");
}

// `write` marks the one request that uses the person's whole git config.
// `plain` is git's own command for the request, run by the owner without the
// console, to show that the row's program does start there.
var REQUESTS = [
  { id: "file history", place: signatureProgram, ask: function (r, a, u) { return askFiles(r, a, u, { type: "fs_file_history", path: "f.txt" }); } },
  { id: "diff of a commit", place: signatureProgram, ask: function (r, a, u) { return askFiles(r, a, u, { type: "fs_git_diff", path: "f.txt", hash: r.hash }); } },
  { id: "file at a commit", place: missingObjectProgram, fails: true, ask: function (r, a, u) { return askFiles(r, a, u, { type: "fs_file_at", path: "f.txt", hash: r.first }); } },
  { id: "diff between two commits", place: signatureProgram, ask: function (r, a, u) { return askFiles(r, a, u, { type: "fs_git_diff", path: "f.txt", hash: r.first, hash2: r.hash }); } },
  { id: "the diff against a commit", place: filterProgram, ask: function (r, a) {
    try { return { result: projectGit.runGit(["diff", r.first], { cwd: r.dir, osUsers: true, account: a }) }; } catch (e) { return { error: e.message }; }
  } },
  { id: "the check and the diff before and after a loop, a filter with an empty name", place: emptyNameFilterProgram, plain: [["status", "--porcelain"], ["diff", "HEAD"]], ask: function (r, a) {
    var status = askRoute(r, a, "/api/git-dirty");
    if (status.error) return status;
    return { result: [status.result, projectGit.runGit(["diff", "HEAD"], { cwd: r.dir, osUsers: true, account: a })] };
  } },
  { id: "the check before a loop", place: filterProgram, ask: function (r, a) { return askRoute(r, a, "/api/git-dirty"); } },
  { id: "a loop's diff", place: filterProgram, ask: askLoop },
  { id: "adding a worktree", place: hookProgram, write: true, ask: function (r, a) {
    var res = worktree.createWorktree(r.dir, "feat", "feat", "main", { osUsers: true, account: a });
    return res.ok ? { result: "added" } : { error: res.error };
  } },
  { id: "the check before a loop, a nested repository", place: function (r) { filterProgram(r, r.nested); }, ask: function (r, a) { return askRoute(r, a, "/api/git-dirty"); } },
  { id: "the branch list", place: function () {}, ask: function (r, a) { return askRoute(r, a, "/api/branches"); } },
];

// Settings of a person's own config that change what git prints.
var PRINT_SETTINGS = "[color]\n\tui = always\n[diff]\n\tnoprefix = true\n[log]\n\tdate = relative\n\tdecorate = full\n\tabbrevCommit = true\n[core]\n\tabbrev = 4\n[format]\n\tpretty = oneline\n";

REQUESTS.forEach(function (request) {
  test("real accounts, " + request.id + ": git runs as the account that asks", function (t) {
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      t.skip("needs root to run git as other uids");
      return;
    }
    var realPath = process.env.PATH;
    if (!realPath.split(path.delimiter).some(function (d) { return fs.existsSync(path.join(d, "setpriv")); })) {
      t.skip("setpriv is not installed on this host");
      return;
    }
    fs.chmodSync(SANDBOX, 0o755);
    var homes = {};
    ["owner", "person"].forEach(function (name) {
      homes[name] = fs.mkdtempSync(path.join(SANDBOX, name + "-home-"));
      fs.writeFileSync(path.join(homes[name], ".gitconfig"), "[user]\n\tname = " + name + "\n\temail = a@b\n" + (name === "person" ? PRINT_SETTINGS : ""));
      execFileSync("chown", ["-R", (name === "owner" ? OWNER : PERSON) + "", homes[name]]);
      fs.chmodSync(homes[name], 0o755);
    });
    process.env.PATH = accountStandIns(SANDBOX, homes) + path.delimiter + realPath;
    try {
      var osUsersLib = require("../lib/os-users");
      var owner = osUsersLib.resolveOsUserInfo("owner");
      var person = osUsersLib.resolveOsUserInfo("person");
      var r = sharedRepo();
      request.place(r);
      r.share();

      (request.plain || []).forEach(function (args) {
        execFileSync("git", args, { cwd: r.dir, uid: OWNER, gid: OWNER, env: { PATH: realPath, HOME: homes.owner, GIT_OPTIONAL_LOCKS: "0" }, stdio: "pipe" });
        assert.ok(r.ranAs().length > 0, "plain git " + args[0] + " starts the program");
        fs.writeFileSync(r.marks, "");
      });

      // Somebody else, before and after trusting the folder.
      var refused = request.ask(r, person, PEOPLE.person);
      assert.equal(r.ranAs().indexOf(OWNER), -1, "nothing ran as the owner");
      assert.deepEqual(r.ranAs(), [], "nothing ran before the folder was trusted");
      assert.ok(refused.error, "git refused");
      var command = "git config --global --add safe.directory " + r.dir;
      assert.ok(refused.error.indexOf("\n" + command + "\n") !== -1, refused.error);
      assert.match(refused.error, /belongs to another account/);
      assert.match(refused.error, /trusting everybody who can write in it, because git then runs what its config names as you\./);

      // An entry in the repository's own config does not count.
      r.git(["config", "-f", path.join(r.dir, ".git", "config"), "--add", "safe.directory", "*"]);
      execFileSync("chown", [OWNER + ":" + SHARED_GID, path.join(r.dir, ".git", "config")]);
      execFileSync("chmod", ["g+rw", path.join(r.dir, ".git", "config")]);
      assert.ok(request.ask(r, person, PEOPLE.person).error, "still refused");

      execFileSync("sh", ["-c", command], { uid: PERSON, gid: PERSON, cwd: "/", env: { PATH: realPath, HOME: homes.person }, stdio: "pipe" });
      var trusted = request.ask(r, person, PEOPLE.person);
      assert.equal(r.ranAs().indexOf(OWNER), -1, "nothing ran as the owner");
      if (request.write) {
        assert.equal(trusted.error, undefined);
        assert.deepEqual(r.ranAs(), [PERSON], "the hook ran as the person, as in their terminal");
        return;
      }
      assert.deepEqual(r.ranAs(), [], "a read starts no program of the repository's config");
      assert.equal(!!trusted.error, !!request.fails, trusted.error);

      // The owner, without any setting, gets the same and starts nothing.
      var own = request.ask(r, owner, PEOPLE.owner);
      assert.deepEqual(r.ranAs(), [], "the owner's read starts no program either");
      assert.equal(!!own.error, !!request.fails, own.error);
      if (!request.fails) assert.deepEqual(trusted.result, own.result, "the person's own settings change nothing");
    } finally {
      process.env.PATH = realPath;
    }
  });
});
