"use strict";
// Which of a repository's worktrees the console makes projects of, and which
// folders it then grants access to.
//
// One table, each row over real repositories and real git: a scan, then the
// grant that a session start makes for each project the scan registered. A
// stand-in setfacl, first on PATH, writes down the folder it is run in, so no
// row needs root, a second account or the acl tools.

// First: a home of its own, also when this file is started by hand.
require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { execFileSync } = require("child_process");

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-projects-")));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");

var BIN = path.join(SANDBOX, "bin");
var CALLS = path.join(SANDBOX, "setfacl-calls");
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, "setfacl"), "#!/bin/sh\npwd -P >> \"$SETFACL_CALLS\"\n", { mode: 0o755 });
process.env.PATH = BIN + path.delimiter + process.env.PATH;
process.env.SETFACL_CALLS = CALLS;

var daemonProjects = require("../lib/daemon-projects");
var { createWorktree } = require("../lib/worktree");
var projectGit = require("../lib/project-git");
var osUsers = require("../lib/os-users");

test.after(function () { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always"].concat(args), { cwd: cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function repository(at) {
  fs.mkdirSync(at, { recursive: true });
  git(at, ["init", "-q", "-b", "main"]);
  git(at, ["commit", "-q", "--allow-empty", "-m", "init"]);
  return at;
}

function addWorktree(repo, name, at) {
  git(repo, ["worktree", "add", "-q", at || path.join(repo, name), "-b", name]);
}

// Writes where the repository says the worktree `name` is, as its text file
// allows, and makes that folder.
function pointAt(repo, name, folder) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "worktrees", name, "gitdir"), path.join(folder, ".git") + "\n");
}

// `build(dir)` returns the parent project's path, and `then`, when the row has
// a change that happens between the first scan and the later ones. `projects`
// is what is registered at the end, relative to `dir`, with the accessible mark
// of each; `skipped` what is logged as skipped.
var ROWS = [
  {
    name: "a worktree inside the project, made by hand, is a project and is granted",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      addWorktree(repo, "wt", path.join(repo, "trees", "wt"));
      return { parent: repo };
    },
    projects: { "repo/trees/wt": true },
  },
  {
    name: "a worktree the repository places outside the project is not a project and gets no grant",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      addWorktree(repo, "kept");
      addWorktree(repo, "moved");
      pointAt(repo, "moved", path.join(dir, "elsewhere", "moved"));
      return { parent: repo };
    },
    projects: { "repo/kept": true },
    skipped: ["elsewhere/moved"],
  },
  {
    name: "a worktree placed outside after its registration is removed, and said once",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      addWorktree(repo, "wt");
      return { parent: repo, then: function () { pointAt(repo, "wt", path.join(dir, "elsewhere", "wt")); } };
    },
    projects: {},
    skipped: ["elsewhere/wt"],
  },
  {
    name: "without os-users mode a worktree outside the project is a project marked as not accessible",
    osUsers: false,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      addWorktree(repo, "beside", path.join(dir, "beside"));
      return { parent: repo };
    },
    projects: { "beside": false },
  },
  {
    name: "a submodule's own worktree is a project, and its git folder is not one",
    osUsers: true,
    build: function (dir) {
      repository(path.join(dir, "library"));
      var above = repository(path.join(dir, "above"));
      git(above, ["submodule", "add", "-q", path.join(dir, "library"), "module"]);
      addWorktree(path.join(above, "module"), "wt");
      return { parent: path.join(above, "module") };
    },
    projects: { "above/module/wt": true },
    skipped: ["above/.git/modules/module"],
  },
  {
    name: "a project in a subdirectory has the worktrees inside it, not the repository's root",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      var sub = path.join(repo, "sub");
      fs.mkdirSync(sub);
      addWorktree(repo, "wt", path.join(sub, "wt"));
      return { parent: sub };
    },
    projects: { "repo/sub/wt": true },
    skipped: ["repo"],
  },
  {
    name: "a project reached through a link has its worktrees inside it, and is not its own worktree",
    osUsers: false,
    build: function (dir) {
      var repo = repository(path.join(dir, "real", "repo"));
      addWorktree(repo, "wt");
      fs.symlinkSync(repo, path.join(dir, "link"));
      return { parent: path.join(dir, "link") };
    },
    projects: { "real/repo/wt": true },
  },
  {
    name: "a worktree whose path leads out of the project through a link is outside",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      addWorktree(repo, "wt");
      fs.mkdirSync(path.join(dir, "elsewhere"));
      fs.symlinkSync(path.join(dir, "elsewhere"), path.join(repo, "out"));
      pointAt(repo, "wt", path.join(repo, "out", "wt"));
      return { parent: repo };
    },
    projects: {},
    skipped: ["repo/out/wt"],
  },
  {
    name: "a worktree path written with '..' is outside",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      addWorktree(repo, "wt");
      fs.mkdirSync(path.join(dir, "elsewhere", "wt"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".git", "worktrees", "wt", "gitdir"), repo + "/../elsewhere/wt/.git\n");
      return { parent: repo };
    },
    projects: {},
    skipped: ["repo/../elsewhere/wt"],
  },
  {
    name: "the app adds no worktree under a name that leads out of the project",
    osUsers: true,
    build: function (dir) {
      var repo = repository(path.join(dir, "repo"));
      fs.mkdirSync(path.join(dir, "elsewhere"));
      fs.symlinkSync(path.join(dir, "elsewhere"), path.join(repo, "out"));
      var account = osUsers.resolveOsUserInfoByUid(process.getuid());
      assert.equal(createWorktree(repo, "out", "out", "main", { osUsers: true, account: account }).ok, false);
      return { parent: repo };
    },
    projects: {},
  },
];

ROWS.forEach(function (row, index) {
  test(row.name, { timeout: 60000 }, function (t) {
    var dir = path.join(SANDBOX, "row-" + index);
    var built = row.build(dir);
    var slug = "row" + index;
    var config = { osUsers: row.osUsers };
    var live = new Map();
    var relay = {
      addProject: function (cwd, id, title, icon, ownerId, meta) { live.set(id, { cwd: cwd, meta: meta }); },
      removeProject: function (id) { live.delete(id); },
      broadcastAll: function () {},
      getProjects: function () { return []; },
    };
    var lines = [];
    t.mock.method(console, "log", function () { lines.push(Array.prototype.join.call(arguments, " ")); });
    t.mock.timers.enable({ apis: ["setInterval"] });
    t.after(function () { daemonProjects.cleanupWorktreesForParent(relay, slug); });
    fs.writeFileSync(CALLS, "");

    daemonProjects.scanAndRegisterWorktrees(relay, built.parent, slug, null, null, config);
    if (built.then) built.then();
    daemonProjects.rescanWorktrees(relay, built.parent, slug, null, null, config);
    daemonProjects.rescanWorktrees(relay, built.parent, slug, null, null, config);

    var projects = {};
    live.forEach(function (project) { projects[path.relative(dir, project.cwd)] = project.meta.accessible; });
    assert.deepEqual(projects, row.projects);

    var skipped = lines.filter(function (line) { return line.indexOf("Skipped worktree") !== -1; })
      .map(function (line) { return line.slice(line.indexOf(dir + "/") + dir.length + 1); });
    assert.deepEqual(skipped, row.skipped || []);

    if (row.osUsers) {
      // The folders read as a person's, who keeps the identity of this process,
      // so no row needs an account on the host.
      var person = { uid: 61001, gid: 61001, user: "someone", groups: [] };
      var fstat = fs.fstatSync;
      t.mock.method(fs, "fstatSync", function () { return Object.assign(fstat.apply(fs, arguments), { uid: person.uid }); });
      t.mock.method(osUsers, "resolveOsUserInfo", function () { return person; });
      t.mock.method(osUsers, "resolveOsUserInfoByUid", function () { return person; });
      t.mock.method(osUsers, "asUser", function (info, command, args, options) {
        return { command: command, args: args, options: Object.assign({}, options, { env: process.env }) };
      });
      live.forEach(function (project) { assert.equal(require("../lib/project-shares").grantSessionAccess(project.cwd, "someone", function () { return []; }).ok, true); });
      var granted = Array.from(new Set(fs.readFileSync(CALLS, "utf8").split("\n").filter(Boolean)));
      assert.deepEqual(granted.map(function (folder) { return path.relative(dir, folder); }).sort(), Object.keys(row.projects).sort());
    }
  });
});

// What a search that fails, and one that finds something gone, do to the
// projects already made. One console's worth of scans for each row: `build`
// returns the parent's path, `then` changes something before the later scans.
// `projects` is what is registered after them, `mended` undoes `then`.
function addTwo(repo) {
  addWorktree(repo, "one");
  addWorktree(repo, "two");
  return repo;
}

// Keeps git from reading the repository until the returned function is called.
function unreadable(repo) {
  var objects = path.join(repo, ".git", "objects");
  fs.renameSync(objects, objects + ".kept");
  return function () { fs.renameSync(objects + ".kept", objects); };
}

var LATER = [
  {
    name: "a project that is a worktree, whose first search fails, gets no other worktree of its repository",
    osUsers: true,
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      // Inside the worktree, so that os-users mode would take it too.
      addWorktree(repo, "in", path.join(repo, "one", "in"));
      return { parent: path.join(repo, "one"), then: unreadable(repo) };
    },
    projects: [],
    failures: 1,
  },
  {
    name: "a project that is a worktree, whose first search fails, gets no other worktree of its repository, without os-users mode",
    osUsers: false,
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      // Inside the worktree, so that os-users mode would take it too.
      addWorktree(repo, "in", path.join(repo, "one", "in"));
      return { parent: path.join(repo, "one"), then: unreadable(repo) };
    },
    projects: [],
    failures: 1,
  },
  {
    name: "a project that is a worktree stays without them when the question fails after the list was got, at two searches",
    osUsers: false,
    build: function (dir, t) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      var start = projectGit.startGit;
      var last = null;
      var failed = 0;
      t.mock.method(projectGit, "startGit", function (step) {
        var listed = last === "git worktree";
        last = step;
        if (step === "git rev-parse" && listed && failed < 2) {
          failed++;
          throw new Error("git was not in time");
        }
        return start.apply(this, arguments);
      });
      // Counted: the questions that failed right after a list.
      return { parent: path.join(repo, "one"), then: function () {}, calls: function () { return failed; } };
    },
    projects: [],
    calls: 2,
  },
  {
    name: "a project that is no worktree gets its worktrees at the first good search",
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      return { parent: repo, then: unreadable(repo) };
    },
    projects: ["repo/one", "repo/two"],
    failures: 1,
  },
  {
    name: "a first search that keeps failing makes one failing git call for each round",
    osUsers: false,
    build: function (dir, t) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      unreadable(repo);
      var git = t.mock.method(projectGit, "startGit");
      return { parent: repo, then: function () {}, calls: function () { return git.mock.callCount(); } };
    },
    projects: [],
    failures: 1,
    calls: 3,
  },
  {
    name: "a project inside another repository's worktree, its .git link leading nowhere at first, gets its worktrees later",
    build: function (dir, t) {
      var above = repository(path.join(dir, "above"));
      addWorktree(above, "wt");
      var linked = linkedGit(t, dir, path.join(above, "wt", "repo"));
      linked.then();
      return { parent: linked.parent, then: linked.mended };
    },
    projects: ["above/wt/repo/one", "above/wt/repo/two"],
    failures: 1,
  },
  {
    name: "a search that fails takes nothing away, is logged once, and the next good one goes on",
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      addWorktree(repo, "far");
      pointAt(repo, "far", path.join(dir, "elsewhere", "far"));
      var head = path.join(repo, ".git", "HEAD");
      return { parent: repo, then: function () { fs.renameSync(head, head + ".kept"); }, mended: function () { fs.renameSync(head + ".kept", head); } };
    },
    projects: ["repo/one", "repo/two"],
    failures: 1,
    skipped: 1,
  },
  {
    name: "a project folder that is certainly not there loses its worktrees",
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      return { parent: repo, then: function () { fs.rmSync(repo, { recursive: true }); } };
    },
    projects: [],
  },
  {
    name: "a project folder behind a broken link keeps its worktrees",
    osUsers: false,
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "real", "repo")));
      var link = path.join(dir, "link");
      fs.symlinkSync(path.join(dir, "real"), link);
      return { parent: path.join(link, "repo"), then: function () { fs.rmSync(link); fs.symlinkSync(path.join(dir, "nowhere"), link); } };
    },
    projects: ["real/repo/one", "real/repo/two"],
    failures: 1,
  },
  {
    name: "a repository that is gone loses its worktrees",
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      return { parent: repo, then: function () { fs.rmSync(path.join(repo, ".git"), { recursive: true }); } };
    },
    projects: [],
  },
  {
    name: "a worktree whose folder cannot be looked at stays if it is a project, and is not made one",
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      // A link to itself: nothing behind it can be looked at.
      function shut(name) {
        fs.rmSync(path.join(repo, name), { recursive: true });
        fs.symlinkSync(path.join(repo, name), path.join(repo, name));
      }
      return { parent: repo, then: function () { shut("one"); addWorktree(repo, "fresh"); shut("fresh"); } };
    },
    projects: ["repo/one", "repo/two"],
  },
  {
    name: "one worktree that is gone is removed",
    build: function (dir) {
      var repo = addTwo(repository(path.join(dir, "repo")));
      return { parent: repo, then: function () { git(repo, ["worktree", "remove", path.join(repo, "one")]); } };
    },
    projects: ["repo/two"],
  },
  {
    name: "a .git that is a link leading nowhere for the moment removes nothing, and the next good search goes on",
    build: function (dir, t) { return linkedGit(t, dir, path.join(dir, "repo")); },
    projects: ["repo/one", "repo/two"],
    failures: 1,
    skipped: 1,
  },
  {
    name: "the same inside another repository, which is not taken in its place",
    build: function (dir, t) {
      repository(path.join(dir, "above"));
      return linkedGit(t, dir, path.join(dir, "above", "repo"));
    },
    projects: ["above/repo/one", "above/repo/two"],
    failures: 1,
    skipped: 1,
  },
];

// A repository whose .git is a link, which `then` leaves leading nowhere.
function linkedGit(t, dir, at) {
  // The temp folders above the sandbox are writable for everybody, where the
  // console follows no link; they read as closed here.
  var lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", function (p) {
    var st = lstat.apply(fs, arguments);
    if (st && p !== SANDBOX && (SANDBOX + path.sep).indexOf(String(p).replace(/\/$/, "") + path.sep) === 0) st.mode &= ~0o022;
    return st;
  });
  var repo = addTwo(repository(at));
  var store = path.join(dir, "store");
  fs.renameSync(path.join(repo, ".git"), store);
  fs.symlinkSync(store, path.join(repo, ".git"));
  return {
    parent: repo,
    then: function () { fs.renameSync(store, store + ".away"); },
    mended: function () { fs.renameSync(store + ".away", store); },
  };
}

function recordingRelay(live) {
  return {
    addProject: function (cwd, id, title, icon, ownerId, meta) { live.set(id, { cwd: cwd, meta: meta }); },
    removeProject: function (id) { live.delete(id); },
    broadcastAll: function () {},
    getProjects: function () { return []; },
  };
}

LATER.forEach(function (row, index) {
  test(row.name, { timeout: 60000 }, function (t) {
    var dir = path.join(SANDBOX, "later-" + index);
    var built = row.build(dir, t);
    var slug = "later" + index;
    var config = { osUsers: row.osUsers !== false };
    var live = new Map();
    var relay = recordingRelay(live);
    var lines = [];
    function note() { lines.push(Array.prototype.join.call(arguments, " ")); }
    t.mock.method(console, "log", note);
    t.mock.method(console, "warn", note);
    t.mock.method(console, "error", note);
    t.mock.timers.enable({ apis: ["setInterval"] });
    t.after(function () { daemonProjects.cleanupWorktreesForParent(relay, slug); });
    // The console's own timer makes the later searches.
    function search() { t.mock.timers.tick(10000); }
    function said(what) { return lines.filter(function (line) { return line.indexOf(what) !== -1; }).length; }
    daemonProjects.scanAndRegisterWorktrees(relay, built.parent, slug, null, null, config);
    built.then();
    search();
    search();
    if (built.mended) { built.mended(); search(); }
    var projects = Array.from(live.values(), function (project) { return path.relative(dir, project.cwd); }).sort();
    assert.deepEqual(projects, row.projects);
    assert.equal(said("Worktree search failed"), row.failures || 0);
    if (built.calls) assert.equal(built.calls(), row.calls);
    if (built.mended) assert.equal(said("Skipped worktree"), row.skipped || 0);
  });
});

test("a very long worktree path is resolved with one look-up for each step, not for each part", { timeout: 60000 }, function (t) {
  var dir = path.join(SANDBOX, "long");
  var repo = repository(path.join(dir, "repo"));
  addWorktree(repo, "wt");
  var there = path.join(dir, Array(100).fill("a".repeat(19)).join("/"));
  fs.mkdirSync(there, { recursive: true });
  var named = path.join(there, Array(100).fill("b".repeat(19)).join("/"));
  fs.writeFileSync(path.join(repo, ".git", "worktrees", "wt", "gitdir"), path.join(named, ".git") + "\n");
  var plain = fs.realpathSync;
  var counts = { steps: 0, parts: 0 };
  // The call that looks at every part of its path by itself, and the one that
  // hands the whole path to the system.
  fs.realpathSync = Object.assign(function (p) {
    if (String(p).length > 2000) counts.parts++;
    return plain.apply(fs, arguments);
  }, { native: function (p) {
    if (String(p).length > 2000) counts.steps++;
    return plain.native.apply(fs, arguments);
  } });
  t.after(function () { fs.realpathSync = plain; });
  assert.equal(require("../lib/worktree").scanWorktrees(repo).length, 1);
  assert.equal(counts.parts, 0);
  assert.ok(counts.steps > 0 && counts.steps <= 101, "look-ups: " + counts.steps);
});

test("a lock file left by a git that was ended is named by what is told, and stays", { timeout: 60000 }, function () {
  var repo = repository(path.join(SANDBOX, "locked", "repo"));
  var lock = path.join(repo, ".git", "refs", "heads", "one.lock");
  fs.writeFileSync(lock, "");
  assert.match(createWorktree(repo, "one", "one", "main").error, /one\.lock/);
  assert.equal(fs.existsSync(lock), true);
});

// One slow file only: this says nothing about a checkout of many.
test("a worktree whose checkout of one slow file outlasts the limit is cleared away, the answer names the limit and it can be made again", { timeout: 60000 }, function (t) {
  var repo = repository(path.join(SANDBOX, "slow", "repo"));
  fs.writeFileSync(path.join(repo, ".gitattributes"), "slow.txt filter=slow\n");
  fs.writeFileSync(path.join(repo, "slow.txt"), "slow\n");
  git(repo, ["add", ".gitattributes", "slow.txt"]);
  git(repo, ["commit", "-q", "-m", "slow"]);
  git(repo, ["config", "filter.slow.smudge", "sleep 3; cat"]);
  // The console's own signal, at a shorter limit.
  var start = projectGit.startGit;
  t.mock.method(projectGit, "startGit", function (step, exec, command, args, options) {
    return start(step, exec, command, args, Object.assign({}, options, { timeout: 1000 }));
  });
  var account = { uid: process.getuid(), gid: process.getgid(), user: "someone", home: SANDBOX, shell: "/bin/sh", groups: [] };
  function make() { return createWorktree(repo, "late", "late", "main", { osUsers: true, account: account }); }
  var ended = make();
  assert.equal(ended.ok, false);
  assert.match(ended.error, /Git took longer than/);
  assert.equal(fs.existsSync(path.join(repo, "late")), false);
  assert.doesNotMatch(git(repo, ["worktree", "list", "--porcelain"]), /late$/m);
  git(repo, ["config", "--unset", "filter.slow.smudge"]);
  assert.deepEqual(make(), { ok: true, path: path.join(repo, "late") });
});
