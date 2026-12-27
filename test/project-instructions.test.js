// The Instructions panel's WebSocket handlers (lib/project-instructions.js)
// through the file policy they share with fs_read and fs_write
// (lib/project-file-scope.js), over real files.
//
// Real modules and a real file tree throughout; the only fakes are the socket
// and the OS-user helper (fsAsUser), which would need root and real accounts:
// the fake runs each operation for real and records who it was run as.

"use strict";

var childProcess = require("child_process");
var test = require("node:test");
var assert = require("node:assert/strict");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-instructions-")));
process.env.HOME = path.join(SANDBOX, "daemon-home");
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "data");
// Git looks for no repository above the sandbox.
process.env.GIT_CEILING_DIRECTORIES = SANDBOX;

// Set by a row to see, or answer, what the console starts. It is in place before
// lib/ is loaded, so it also sees a module that keeps its own reference.
var execHook = null;
var realExec = childProcess.execFileSync;
childProcess.execFileSync = function () {
  return execHook ? execHook.apply(null, arguments) : realExec.apply(childProcess, arguments);
};

require("../lib/yoke");
var { attachPermissions } = require("../lib/users-permissions");
var { attachInstructions } = require("../lib/project-instructions");
var { createFileAccess } = require("../lib/project-file-scope");
var { createProjectAccess } = require("../lib/project-access");
var { encodeCwd } = require("../lib/utils");
var { folderNames } = require("../lib/conversation-place");

test.after(function () {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

var USERS = {
  admin: { id: "u-admin", username: "admin", role: "admin" },
  member: { id: "u-member", username: "member", role: "user", permissions: { fileBrowser: true } },
  nofiles: { id: "u-nofiles", username: "nofiles", role: "user", permissions: { fileBrowser: false } },
  osA: { id: "u-os-a", username: "osa", role: "user", linuxUser: "osa" },
  osB: { id: "u-os-b", username: "osb", role: "user", linuxUser: "osb" },
};

var usersModule = attachPermissions({
  loadUsers: function () { return { users: Object.keys(USERS).map(function (k) { return USERS[k]; }) }; },
  saveUsers: function () {},
  findUserById: function (id) {
    return Object.keys(USERS).map(function (k) { return USERS[k]; }).filter(function (u) { return u.id === id; })[0] || null;
  },
});

function sha(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

var counter = 0;

// A project, a home and a file outside both, each in its own directory.
function fixture(files) {
  var root = path.join(SANDBOX, "case-" + (++counter));
  var f = { root: root, project: path.join(root, "project"), home: path.join(root, "home"), outside: path.join(root, "outside.md"), secret: "OUTSIDE-SECRET" };
  fs.mkdirSync(f.project, { recursive: true });
  fs.mkdirSync(f.home, { recursive: true });
  fs.writeFileSync(f.outside, f.secret);
  f.memoryDir = path.join(f.home, ".claude", "projects", encodeCwd(f.project), "memory");
  Object.keys(files || {}).forEach(function (rel) {
    var abs = path.join(root, rel.replace("home/<memory>", path.relative(root, f.memoryDir)));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, files[rel]);
  });
  f.disk = function (rel) { return fs.readFileSync(path.join(root, rel), "utf8"); };
  return f;
}

// One project's handler wired as lib/project.js wires it.
//   osUsers    os-users mode
//   multiUser  the daemon's mode; single-user otherwise, where a socket with no
//              user is the implicit owner
function rig(f, options) {
  options = options || {};
  var osUsers = !!options.osUsers;
  var calls = [];
  var strayWrites = [];
  var inFake = false;
  function fsAsUser(op, args, info) {
    calls.push({ op: op, args: args, info: info });
    inFake = true;
    try {
      if (op === "stat") { var st = fs.statSync(args.file); return { size: st.size, isDir: st.isDirectory(), mtime: st.mtimeMs }; }
      if (op === "read") return { size: fs.statSync(args.file).size, content: args.readContent ? fs.readFileSync(args.file, "utf8") : undefined };
      if (op === "list") return fs.readdirSync(args.dir, { withFileTypes: true }).map(function (d) { return { name: d.name, isDir: d.isDirectory() }; });
      if (op === "write") {
        if (args.mkdir) fs.mkdirSync(path.dirname(args.file), { recursive: true });
        fs.writeFileSync(args.file, args.content, "utf8");
        return { ok: true };
      }
      throw new Error("unexpected op " + op);
    } finally {
      inFake = false;
    }
  }
  // The daemon itself writing a file in os-users mode would show here.
  var realWrite = fs.writeFileSync;
  fs.writeFileSync = function (p) {
    if (!inFake) strayWrites.push(String(p));
    return realWrite.apply(fs, arguments);
  };
  var projectAccess = createProjectAccess({ users: usersModule, onGetProjectAccess: null, isMultiUser: function () { return !!options.multiUser; } });
  function getOsUserInfoForWs(ws) { return osUsers ? ws.osInfo : null; }
  var fileAccess = createFileAccess({
    osUsers: osUsers, usersModule: usersModule, fsAsUser: fsAsUser, projectAccess: projectAccess,
    getOsUserInfoForWs: getOsUserInfoForWs, binaryExts: new Set([".png"]), maxSize: 512 * 1024,
  });
  var handlers = attachInstructions({
    cwd: f.project, osUsers: osUsers, sendTo: function (ws, obj) { ws.sent.push(obj); },
    fileAccess: fileAccess, projectAccess: projectAccess, getOsUserInfoForWs: getOsUserInfoForWs,
    fsAsUser: fsAsUser, homeDir: f.home,
  });
  function socket(who, osInfo) {
    return { readyState: 1, _clagenticUser: who ? USERS[who] : null, _clagenticAuthenticated: true, osInfo: osInfo || null, sent: [] };
  }
  function call(ws, msg) {
    var handled = handlers.handleInstructionsMessage(ws, Object.assign({ vendor: "claude" }, msg));
    assert.equal(handled, true);
    return ws.sent[ws.sent.length - 1];
  }
  return {
    calls: calls, strayWrites: strayWrites, socket: socket, call: call,
    restore: function () { fs.writeFileSync = realWrite; },
    list: function (ws, vendor) { return call(ws, { type: "instructions_list", vendor: vendor || "claude" }); },
    read: function (ws, id) { return call(ws, { type: "instructions_read", id: id }); },
    write: function (ws, id, content, base) { return call(ws, { type: "instructions_write", id: id, content: content, base: base }); },
  };
}

function byLabel(list) {
  var out = {};
  list.files.forEach(function (e) { out[e.label] = e; });
  return out;
}

function noContent(reply) {
  assert.equal(reply.ok, false);
  assert.equal(reply.content, undefined, "no content is returned");
  assert.equal(JSON.stringify(reply).indexOf("OUTSIDE-SECRET"), -1);
}

var CLAUDE_MD = "# Project\n@docs/style.md\n@../outside.md\n@/etc/hostname\nExample: `@fenced.md`\n";

// One row per behaviour, through the real handlers.
//   files    the tree to build (paths from the case root; <memory> is the
//            project's auto-memory directory)
//   options  rig options
//   run(f, r, ws)  the steps and assertions
var ROWS = [
  {
    name: "every answer, refusals included, carries the request id the page sent; none is added when none was sent",
    files: { "project/CLAUDE.md": "a" },
    run: function (f, r, ws) {
      assert.equal(r.call(ws, { type: "instructions_list", rid: "r1" }).rid, "r1");
      assert.equal(r.call(ws, { type: "instructions_read", id: "project:CLAUDE.md", rid: "r2" }).rid, "r2");
      assert.equal(r.call(ws, { type: "instructions_read", id: "nope", rid: "r3" }).rid, "r3");
      assert.equal(r.call(ws, { type: "instructions_write", id: "project:CLAUDE.md", content: "b", base: "stale", rid: "r4" }).rid, "r4");
      assert.equal(r.call(ws, { type: "instructions_write", id: "project:CLAUDE.md", content: "b", base: sha("a"), rid: "r5" }).rid, "r5");
      assert.equal("rid" in r.list(ws), false);
    },
  },
  {
    name: "AC1 lists each file with its scope; an outside import is named, not accessible, and never read",
    files: {
      "project/CLAUDE.md": CLAUDE_MD, "project/CLAUDE.local.md": "local", "project/docs/style.md": "style",
      "home/.claude/CLAUDE.md": "user", "home/<memory>/MEMORY.md": "index", "home/<memory>/user_role.md": "role",
    },
    run: function (f, r, ws) {
      var reads = [];
      var realRead = fs.readFileSync;
      fs.readFileSync = function (p) { reads.push(String(p)); return realRead.apply(fs, arguments); };
      var list;
      try {
        list = r.list(ws);
      } finally {
        fs.readFileSync = realRead;
      }
      assert.equal(list.ok, true);
      var scopes = list.files.map(function (e) { return e.scope + ":" + e.path; });
      assert.deepEqual(scopes, [
        "project:CLAUDE.md", "project:CLAUDE.local.md", "user:~/.claude/CLAUDE.md",
        "memory:memory/MEMORY.md", "memory:memory/user_role.md",
        "import:docs/style.md", "import:../outside.md", "import:/etc/hostname",
      ]);
      var e = byLabel(list);
      assert.equal(e["@docs/style.md"], undefined, "an import is labelled as written, without the @");
      assert.equal(e["docs/style.md"].accessible, true);
      ["../outside.md", "/etc/hostname"].forEach(function (name) {
        assert.equal(e[name].accessible, false, name);
        assert.equal(e[name].id, null, name + " has nothing to request");
      });
      assert.equal(list.files.some(function (x) { return x.label.indexOf("fenced") !== -1; }), false, "a code span is not an import");
      assert.equal(reads.indexOf(f.outside), -1, "the outside file was never read");
      assert.equal(JSON.stringify(list).indexOf(f.root), -1, "no host path is sent");
    },
  },
  {
    name: "a wide import fan-out is cut off at the list cap, with a bounded number of files read",
    run: function (f, r, ws) {
      var top = [];
      for (var i = 0; i < 10; i++) {
        var inner = [];
        for (var j = 0; j < 20; j++) {
          inner.push("@leaf" + i + "-" + j + ".md");
          fs.writeFileSync(path.join(f.project, "leaf" + i + "-" + j + ".md"), "leaf");
        }
        fs.writeFileSync(path.join(f.project, "mid" + i + ".md"), inner.join("\n"));
        top.push("@mid" + i + ".md");
      }
      fs.writeFileSync(path.join(f.project, "CLAUDE.md"), top.join("\n"));
      var reads = [];
      var realRead = fs.readFileSync;
      fs.readFileSync = function (p) { reads.push(String(p)); return realRead.apply(fs, arguments); };
      var list;
      try {
        list = r.list(ws);
      } finally {
        fs.readFileSync = realRead;
      }
      assert.equal(list.files.length, 80);
      assert.equal(list.truncated, true);
      var projectReads = reads.filter(function (p) { return p.indexOf(f.project) === 0; });
      assert.ok(projectReads.length <= 80, "read " + projectReads.length + " files for a 210-file fan-out");
    },
  },
  {
    name: "AC2 a save writes the file, returns the new hash, and a stale base is then refused",
    files: { "project/CLAUDE.md": "one\n" },
    run: function (f, r, ws) {
      var read = r.read(ws, "project:CLAUDE.md");
      assert.deepEqual([read.ok, read.content, read.hash], [true, "one\n", sha("one\n")]);
      var saved = r.write(ws, "project:CLAUDE.md", "two\n", read.hash);
      assert.deepEqual([saved.ok, saved.hash, saved.created], [true, sha("two\n"), false]);
      assert.equal(f.disk("project/CLAUDE.md"), "two\n");
      var again = r.write(ws, "project:CLAUDE.md", "three\n", read.hash);
      assert.equal(again.conflict, true);
      assert.equal(f.disk("project/CLAUDE.md"), "two\n");
    },
  },
  {
    name: "AC3 a file changed on disk after it was read is not overwritten",
    files: { "project/CLAUDE.md": "one\n" },
    run: function (f, r, ws) {
      var base = r.read(ws, "project:CLAUDE.md").hash;
      fs.writeFileSync(path.join(f.project, "CLAUDE.md"), "changed elsewhere\n");
      var res = r.write(ws, "project:CLAUDE.md", "mine\n", base);
      assert.deepEqual([res.ok, res.conflict], [false, true]);
      assert.match(res.error, /changed on disk/);
      assert.equal(f.disk("project/CLAUDE.md"), "changed elsewhere\n");
      var reloaded = r.read(ws, "project:CLAUDE.md");
      assert.equal(r.write(ws, "project:CLAUDE.md", "mine\n", reloaded.hash).ok, true);
    },
  },
  {
    name: "AC4 without the fileBrowser permission nothing is listed, read or written",
    files: { "project/CLAUDE.md": "one\n" },
    who: "nofiles",
    options: { multiUser: true },
    run: function (f, r, ws) {
      [r.list(ws), r.read(ws, "project:CLAUDE.md"), r.write(ws, "project:CLAUDE.md", "x", sha("one\n"))].forEach(function (res) {
        assert.match(res.error, /not permitted/);
        assert.equal(res.files, undefined);
        assert.equal(res.content, undefined);
      });
      assert.equal(f.disk("project/CLAUDE.md"), "one\n");
    },
  },
  {
    name: "AC4 a connection with no user in multi-user mode is refused",
    files: { "project/CLAUDE.md": "one\n" },
    options: { multiUser: true },
    run: function (f, r, ws) {
      assert.match(r.list(ws).error, /Authentication required/);
      assert.match(r.write(ws, "project:CLAUDE.md", "x", sha("one\n")).error, /Authentication required/);
      assert.equal(f.disk("project/CLAUDE.md"), "one\n");
    },
  },
  {
    name: "AC4 another account's user directory: a member sees it as owner-only; read and write are refused",
    files: { "project/CLAUDE.md": "p", "home/.claude/CLAUDE.md": "owner secret", "home/<memory>/MEMORY.md": "owner memory" },
    who: "member",
    options: { multiUser: true },
    run: function (f, r, ws) {
      var list = r.list(ws);
      var user = list.files.filter(function (e) { return e.scope === "user"; })[0];
      assert.deepEqual([user.accessible, user.id], [false, null]);
      assert.equal(/owner (secret|memory)/.test(JSON.stringify(list)), false, "no content in the list");
      ["user:CLAUDE.md", "memory:MEMORY.md"].forEach(function (id) {
        noContent(r.read(ws, id));
        var w = r.write(ws, id, "pwned", sha("owner secret"));
        assert.equal(w.ok, false);
      });
      assert.equal(f.disk("home/.claude/CLAUDE.md"), "owner secret");
      assert.equal(f.disk("project/CLAUDE.md"), "p", "the member still reads the project's own file");
      assert.equal(r.read(ws, "project:CLAUDE.md").content, "p");
    },
  },
  {
    name: "AC4 ids that name another path, a .. path or something that is not a string are refused",
    files: { "project/CLAUDE.md": "p", "project/docs/style.md": "style" },
    run: function (f, r, ws) {
      ["project:../outside.md", "import:project:../outside.md", "import:project:docs/../../outside.md", "user:../outside.md",
        "import:project:/etc/hostname", "/etc/passwd", "project:", "", null, 5, { id: 1 }, ["project:CLAUDE.md"]].forEach(function (id) {
        noContent(r.read(ws, id));
        assert.equal(r.write(ws, id, "pwned", null).ok, false, JSON.stringify(id));
      });
      assert.equal(f.disk("outside.md"), "OUTSIDE-SECRET");
      assert.equal(fs.existsSync(path.join(f.root, "pwned")), false);
    },
  },
  {
    name: "AC4 a symlink that leaves the project is not followed, for the file or an import, read or write",
    files: { "project/CLAUDE.local.md": "@docs/leak.md\n" },
    run: function (f, r, ws) {
      fs.symlinkSync(f.outside, path.join(f.project, "CLAUDE.md"));
      fs.mkdirSync(path.join(f.root, "elsewhere"));
      fs.writeFileSync(path.join(f.root, "elsewhere", "leak.md"), "OUTSIDE-SECRET");
      fs.symlinkSync(path.join(f.root, "elsewhere"), path.join(f.project, "docs"));
      var list = r.list(ws);
      var e = byLabel(list);
      assert.equal(e["CLAUDE.md"].accessible, false);
      assert.equal(e["docs/leak.md"].accessible, false);
      noContent(r.read(ws, "project:CLAUDE.md"));
      assert.equal(r.write(ws, "project:CLAUDE.md", "pwned", sha("OUTSIDE-SECRET")).ok, false);
      assert.equal(f.disk("outside.md"), "OUTSIDE-SECRET");
      assert.equal(fs.existsSync(path.join(f.root, "elsewhere", "pwned")), false);
    },
  },
  {
    name: "AC4 a dangling symlink is not created through",
    run: function (f, r, ws) {
      fs.symlinkSync(path.join(f.root, "created-through-link.md"), path.join(f.project, "CLAUDE.md"));
      assert.equal(byLabel(r.list(ws))["CLAUDE.md"].accessible, false);
      assert.equal(r.write(ws, "project:CLAUDE.md", "pwned", null).ok, false);
      assert.equal(fs.existsSync(path.join(f.root, "created-through-link.md")), false);
    },
  },
  {
    name: "a symlink inside the project is followed to its target inside the project",
    files: { "project/notes/real.md": "real" },
    run: function (f, r, ws) {
      fs.symlinkSync(path.join(f.project, "notes", "real.md"), path.join(f.project, "CLAUDE.local.md"));
      var read = r.read(ws, "project:CLAUDE.local.md");
      assert.equal(read.content, "real");
      assert.equal(r.write(ws, "project:CLAUDE.local.md", "edited", read.hash).ok, true);
      assert.equal(f.disk("project/notes/real.md"), "edited");
      assert.equal(fs.lstatSync(path.join(f.project, "CLAUDE.local.md")).isSymbolicLink(), true, "the link is kept");
    },
  },
  {
    name: "AC5 a missing file is created inside the project on save, once",
    run: function (f, r, ws) {
      var e = byLabel(r.list(ws))["CLAUDE.md"];
      assert.deepEqual([e.accessible, e.exists, e.writable], [true, false, true]);
      var read = r.read(ws, "project:CLAUDE.md");
      assert.deepEqual([read.ok, read.exists, read.content, read.hash], [true, false, "", null]);
      assert.equal(r.write(ws, "project:CLAUDE.md", "# new\n", sha("not the base")).conflict, true, "a base for a file that is not there is refused");
      assert.equal(fs.existsSync(path.join(f.project, "CLAUDE.md")), false);
      var saved = r.write(ws, "project:CLAUDE.md", "# new\n", null);
      assert.deepEqual([saved.ok, saved.created], [true, true]);
      assert.equal(f.disk("project/CLAUDE.md"), "# new\n");
      assert.equal(r.write(ws, "project:CLAUDE.md", "again", null).conflict, true, "it exists now");
    },
  },
  {
    name: "AC5 the owner creates the user CLAUDE.md and the memory index, with their directories",
    run: function (f, r, ws) {
      assert.equal(fs.existsSync(path.join(f.home, ".claude")), false);
      assert.equal(r.write(ws, "user:CLAUDE.md", "mine\n", null).created, true);
      assert.equal(f.disk("home/.claude/CLAUDE.md"), "mine\n");
      assert.equal(r.write(ws, "memory:MEMORY.md", "- note\n", null).created, true);
      assert.equal(fs.readFileSync(path.join(f.memoryDir, "MEMORY.md"), "utf8"), "- note\n");
    },
  },
  {
    name: "a file that is too large, or not text, is not saved over",
    files: { "project/CLAUDE.md": "one\n" },
    run: function (f, r, ws) {
      assert.equal(r.write(ws, "project:CLAUDE.md", "x".repeat(1024 * 1024 + 1), sha("one\n")).ok, false);
      assert.equal(r.write(ws, "project:CLAUDE.md", 42, sha("one\n")).ok, false);
      assert.equal(r.write(ws, "project:CLAUDE.md", "x", undefined).ok, false);
      assert.equal(f.disk("project/CLAUDE.md"), "one\n");
    },
  },
  {
    name: "AC7 a Codex project lists AGENTS.md, views and saves it, and none of the Claude-only entries",
    files: { "project/AGENTS.md": "agents\n", "project/CLAUDE.md": "claude", "project/CLAUDE.local.md": "l", "home/.claude/CLAUDE.md": "u" },
    run: function (f, r, ws) {
      var list = r.list(ws, "codex");
      assert.deepEqual(list.files.map(function (e) { return e.path; }), ["AGENTS.md"]);
      var claudeRead = r.read(ws, "project:AGENTS.md");
      assert.equal(r.call(ws, { type: "instructions_read", vendor: "codex", id: "project:AGENTS.md" }).content, "agents\n");
      assert.equal(r.call(ws, { type: "instructions_write", vendor: "codex", id: "project:AGENTS.md", content: "more\n", base: sha("agents\n") }).ok, true);
      assert.equal(f.disk("project/AGENTS.md"), "more\n");
      assert.equal(claudeRead.ok, false, "a Claude request cannot reach AGENTS.md");
      assert.equal(r.call(ws, { type: "instructions_read", vendor: "codex", id: "user:CLAUDE.md" }).ok, false);
      assert.equal(byLabel(r.list(ws))["AGENTS.md"], undefined, "Claude does not list AGENTS.md");
    },
  },
  {
    name: "an agent that is not registered is refused",
    run: function (f, r, ws) {
      ["nope", "", null, "__proto__", 5].forEach(function (v) {
        assert.equal(r.call(ws, { type: "instructions_list", vendor: v }).error, "Unknown agent");
      });
    },
  },
];

// --- the memory files: the folder Claude reads them from ----------------------

// A real git call, with no config of this host and an identity of its own.
function git(cwd, args) {
  var env = Object.assign({}, process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  realExec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always"].concat(args), { cwd: cwd, env: env, stdio: "pipe" });
}

function dir(parent, name) {
  var made = path.join(parent, name);
  fs.mkdirSync(made, { recursive: true });
  return made;
}

function repository(at) {
  fs.mkdirSync(at, { recursive: true });
  git(at, ["init", "-q"]);
  git(at, ["commit", "-q", "--allow-empty", "-m", "first"]);
  return at;
}

// Each makes f.project and sets f.top, the folder whose memory is the right one.
var PROJECTS = {
  "a project registered through a link": function (f) {
    f.top = f.project;
    f.project = path.join(f.root, "link");
    fs.symlinkSync(f.top, f.project);
  },
  "a project with a very long path": function (f) {
    f.project = f.top = dir(f.project, "a".repeat(120) + path.sep + "b".repeat(120));
  },
  "a git worktree": function (f) {
    f.top = repository(path.join(f.root, "main"));
    f.project = path.join(f.root, "tree");
    git(f.top, ["worktree", "add", "-q", f.project]);
  },
  "a folder below the repository's top": function (f) {
    f.top = repository(f.project);
    f.project = dir(f.top, "packages" + path.sep + "one");
  },
  "a folder below the top of a worktree": function (f) {
    PROJECTS["a git worktree"](f);
    f.project = dir(f.project, "packages" + path.sep + "one");
  },
  "a worktree of a bare repository": function (f, bareName) {
    var source = repository(path.join(f.root, "source"));
    var bare = path.join(f.root, bareName || "store.git");
    git(f.root, ["clone", "-q", "--bare", source, bare]);
    f.project = f.top = path.join(f.root, "tree");
    git(bare, ["worktree", "add", "-q", f.project]);
  },
  "a worktree of a bare repository kept in a folder named .git": function (f) {
    PROJECTS["a worktree of a bare repository"](f, "holder" + path.sep + ".git");
  },
  "a submodule": function (f) {
    var source = repository(path.join(f.root, "source"));
    var outer = repository(path.join(f.root, "outer"));
    git(outer, ["submodule", "add", "-q", source, "part"]);
    f.project = f.top = path.join(outer, "part");
  },
};

// The memory folder of `folder` under `home`, as Claude names it.
function memoryOf(home, folder) {
  return path.join(home, ".claude", "projects", folderNames(fs.realpathSync(folder)).written, "memory");
}

// The folder the settings used to name: the registered path, encoded as it is.
function oldMemoryOf(home, project) {
  return path.join(home, ".claude", "projects", encodeCwd(project), "memory");
}

function put(folder, name, text) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, name), text);
}

function memoryEntries(list) {
  assert.equal(list.ok, true);
  return list.files.filter(function (e) { return e.scope === "memory"; });
}

// The list, a read and a save all use the memory folder of f.top.
function usesMemoryOfTop(f, r, ws) {
  var right = memoryOf(f.home, f.top);
  put(right, "note.md", "kept");
  var listed = memoryEntries(r.list(ws)).filter(function (e) { return e.id; }).map(function (e) { return e.path; });
  assert.deepEqual(listed, ["memory/MEMORY.md", "memory/note.md"], "the right folder is listed");
  assert.equal(r.read(ws, "memory:note.md").content, "kept");
  assert.equal(r.write(ws, "memory:MEMORY.md", "- index\n", null).created, true);
  assert.equal(fs.readFileSync(path.join(right, "MEMORY.md"), "utf8"), "- index\n");
}

// Nothing on the page says that the memory is shared, or that Claude reads it.
function saysNothingOfSharing(list) {
  memoryEntries(list).forEach(function (e) {
    assert.equal(e.label, e.path.replace("memory/", ""));
    assert.equal(/shared|repository|claude/i.test(e.label + " " + (e.reason || "")), false, JSON.stringify(e));
  });
}

function folderRow(kind) {
  return {
    name: "memory files of " + kind + " are listed, read and saved in the folder Claude reads",
    setup: PROJECTS[kind],
    run: usesMemoryOfTop,
  };
}

function sharedLabelRow(kind) {
  return {
    name: "the memory files of " + kind + " are labelled as the repository's, shared by its folders and worktrees",
    setup: PROJECTS[kind],
    run: function (f, r, ws) {
      memoryEntries(r.list(ws)).filter(function (e) { return e.id; }).forEach(function (e) {
        [/repository/i, /shared/i, /folders/i, /worktrees/i].forEach(function (word) { assert.match(e.label, word); });
      });
    },
  };
}

function ownFolderRow(kind) {
  return {
    name: "memory files of " + kind + " stay in the project's own folder, with nothing said of sharing",
    setup: PROJECTS[kind],
    run: function (f, r, ws) {
      usesMemoryOfTop(f, r, ws);
      saysNothingOfSharing(r.list(ws));
    },
  };
}

function oldFolderRow(kind) {
  return {
    name: "memory files in the old folder of " + kind + " are named with their place, and can be neither opened nor written",
    setup: PROJECTS[kind],
    run: function (f, r, ws) {
      var old = oldMemoryOf(f.home, f.project);
      put(old, "MEMORY.md", "old index");
      put(old, "old-note.md", "old note");
      var named = memoryEntries(r.list(ws)).filter(function (e) { return e.path.indexOf(encodeCwd(f.project)) !== -1; });
      assert.equal(named.length, 1, "one entry names the old place");
      assert.deepEqual([named[0].id, named[0].accessible, named[0].writable], [null, false, false]);
      assert.match(named[0].reason, /Claude does not read/);
      ["memory:old-note.md", named[0].path, "memory:" + named[0].path, "memory:../../" + encodeCwd(f.project) + "/memory/old-note.md", null].forEach(function (id) {
        var read = r.read(ws, id);
        assert.equal(read.ok, false, String(id));
        assert.equal(read.content, undefined);
        assert.equal(r.write(ws, id, "pwned", sha("old note")).ok, false, String(id));
      });
      assert.equal(r.read(ws, "memory:MEMORY.md").content, "", "the id of the index is the new file's");
      assert.equal(r.write(ws, "memory:MEMORY.md", "new index", sha("old index")).ok, false);
      assert.equal(r.write(ws, "memory:MEMORY.md", "new index", null).created, true);
      assert.deepEqual(fs.readdirSync(old).sort(), ["MEMORY.md", "old-note.md"]);
      assert.equal(fs.readFileSync(path.join(old, "MEMORY.md"), "utf8"), "old index");
      assert.equal(fs.readFileSync(path.join(old, "old-note.md"), "utf8"), "old note");
    },
  };
}

// The project's own folder, when git gives no answer about it.
function ownFolderWithoutGit(f, r, ws) {
  f.top = f.project;
  usesMemoryOfTop(f, r, ws);
  saysNothingOfSharing(r.list(ws));
}

ROWS.push(
  {
    name: "memory files of an ordinary repository and of a folder without git stay where they were, with nothing said of sharing",
    run: function (f, r, ws) {
      put(oldMemoryOf(f.home, f.project), "note.md", "kept");
      [false, true].forEach(function (isRepository) {
        if (isRepository) repository(f.project);
        var list = r.list(ws);
        assert.deepEqual(memoryEntries(list).map(function (e) { return e.path; }), ["memory/MEMORY.md", "memory/note.md"]);
        assert.equal(r.read(ws, "memory:note.md").content, "kept");
        saysNothingOfSharing(list);
      });
    },
  },
  folderRow("a project registered through a link"),
  folderRow("a project with a very long path"),
  folderRow("a git worktree"),
  folderRow("a folder below the repository's top"),
  folderRow("a folder below the top of a worktree"),
  sharedLabelRow("a git worktree"),
  sharedLabelRow("a folder below the repository's top"),
  sharedLabelRow("a folder below the top of a worktree"),
  oldFolderRow("a git worktree"),
  oldFolderRow("a project registered through a link"),
  {
    name: "no entry names an old memory folder that holds no memory file",
    setup: PROJECTS["a git worktree"],
    run: function (f, r, ws) {
      put(oldMemoryOf(f.home, f.project), "notes.txt", "not a memory file");
      var entries = memoryEntries(r.list(ws));
      assert.equal(entries.filter(function (e) { return !e.id; }).length, 0);
      assert.equal(JSON.stringify(entries).indexOf(encodeCwd(f.project)), -1);
    },
  },
  {
    name: "a member who may open a worktree and is no administrator gets nothing of its memory, by list, read or save",
    who: "member",
    options: { multiUser: true },
    setup: PROJECTS["a git worktree"],
    run: function (f, r, ws) {
      var right = memoryOf(f.home, f.top);
      var old = oldMemoryOf(f.home, f.project);
      put(right, "MEMORY.md", "OUTSIDE-SECRET index");
      put(right, "note.md", "OUTSIDE-SECRET note");
      put(old, "old-note.md", "OUTSIDE-SECRET old");
      var list = r.list(ws);
      assert.deepEqual(memoryEntries(list).map(function (e) { return [e.id, e.label, e.path, e.accessible]; }), [[null, "Auto-memory", "memory/", false]]);
      assert.equal(JSON.stringify(list).indexOf("projects/"), -1, "no memory folder is named");
      ["memory:MEMORY.md", "memory:note.md", "memory:old-note.md"].forEach(function (id) {
        noContent(r.read(ws, id));
        assert.equal(r.write(ws, id, "pwned", sha("OUTSIDE-SECRET note")).ok, false, id);
        assert.equal(r.write(ws, id, "pwned", null).ok, false, id);
      });
      assert.equal(fs.readFileSync(path.join(right, "MEMORY.md"), "utf8"), "OUTSIDE-SECRET index");
      assert.equal(fs.readFileSync(path.join(right, "note.md"), "utf8"), "OUTSIDE-SECRET note");
      assert.equal(fs.readFileSync(path.join(old, "old-note.md"), "utf8"), "OUTSIDE-SECRET old");
    },
  },
  {
    name: "without git on the path the list comes, with the project's own memory folder",
    setup: PROJECTS["a git worktree"],
    run: function (f, r, ws) {
      var saved = process.env.PATH;
      process.env.PATH = dir(f.root, "no-programs");
      try {
        ownFolderWithoutGit(f, r, ws);
      } finally {
        process.env.PATH = saved;
      }
    },
  },
  {
    name: "when git fails the list comes, with the project's own memory folder",
    setup: function (f) {
      fs.writeFileSync(path.join(f.project, ".git"), "gitdir: " + path.join(f.root, "gone") + "\n");
    },
    run: ownFolderWithoutGit,
  },
  ownFolderRow("a worktree of a bare repository"),
  ownFolderRow("a worktree of a bare repository kept in a folder named .git"),
  ownFolderRow("a submodule")
);

ROWS.forEach(function (row) {
  test(row.name, function () {
    var f = fixture(row.files);
    if (row.setup) row.setup(f);
    var r = rig(f, row.options);
    try {
      row.run(f, r, r.socket(row.who === undefined ? null : row.who));
    } finally {
      execHook = null;
      r.restore();
    }
  });
});

// --- os-users mode: the caller's own identity, the caller's own home ---------

var OS_ROWS = [
  {
    name: "AC6 os-users: reads, the list and a save run as the caller's OS identity, the daemon writes nothing",
    files: { "project/CLAUDE.md": "one\n", "home/.claude/CLAUDE.md": "mine" },
    run: function (f, r) {
      var info = { uid: 4242, gid: 4242, home: f.home };
      var ws = r.socket("osA", info);
      assert.equal(r.list(ws).ok, true);
      var read = r.read(ws, "project:CLAUDE.md");
      assert.equal(read.content, "one\n");
      assert.equal(r.write(ws, "project:CLAUDE.md", "two\n", read.hash).ok, true);
      assert.equal(f.disk("project/CLAUDE.md"), "two\n");
      var userRead = r.read(ws, "user:CLAUDE.md");
      assert.equal(r.write(ws, "user:CLAUDE.md", "mine too", userRead.hash).ok, true);
      assert.ok(r.calls.length > 4);
      r.calls.forEach(function (c) { assert.deepEqual(c.info, info); });
      assert.deepEqual(r.calls.filter(function (c) { return c.op === "write"; }).map(function (c) { return path.relative(f.root, c.args.file); }), ["project/CLAUDE.md", "home/.claude/CLAUDE.md"]);
      assert.deepEqual(r.strayWrites, [], "no write was made as the daemon");
    },
  },
  {
    name: "AC6 os-users: a missing directory is created by the same call, as the caller",
    run: function (f, r) {
      var info = { uid: 4243, gid: 4243, home: f.home };
      var ws = r.socket("osA", info);
      assert.equal(r.write(ws, "user:CLAUDE.md", "new", null).created, true);
      var w = r.calls.filter(function (c) { return c.op === "write"; })[0];
      assert.deepEqual([w.args.mkdir, w.info], [true, info]);
      assert.deepEqual(r.strayWrites, []);
    },
  },
  {
    name: "AC4 os-users: each account's user directory is its own, never another account's",
    files: { "project/CLAUDE.md": "p", "a/.claude/CLAUDE.md": "A private", "b/.claude/CLAUDE.md": "B private" },
    run: function (f, r) {
      var a = r.socket("osA", { uid: 1, gid: 1, home: path.join(f.root, "a") });
      var b = r.socket("osB", { uid: 2, gid: 2, home: path.join(f.root, "b") });
      assert.equal(r.read(a, "user:CLAUDE.md").content, "A private");
      assert.equal(r.read(b, "user:CLAUDE.md").content, "B private");
      assert.equal(r.write(b, "user:CLAUDE.md", "B edit", sha("B private")).ok, true);
      assert.equal(f.disk("a/.claude/CLAUDE.md"), "A private");
      assert.equal(f.disk("b/.claude/CLAUDE.md"), "B edit");
      assert.equal(r.read(b, "user:../../a/.claude/CLAUDE.md").ok, false);
    },
  },
  {
    name: "AC6 os-users: a user with no OS identity is refused and nothing runs as the daemon",
    files: { "project/CLAUDE.md": "one\n" },
    run: function (f, r) {
      var ws = r.socket("admin", null);
      assert.match(r.list(ws).error, /OS user identity/);
      assert.match(r.write(ws, "project:CLAUDE.md", "x", sha("one\n")).error, /OS user identity/);
      assert.deepEqual(r.calls, []);
      assert.equal(f.disk("project/CLAUDE.md"), "one\n");
    },
  },
];

// Stands in for starting git as an account, as the fsAsUser fake does for files:
// records who each git command was started as, then runs it for real, or hands
// it to `answer`.
function gitByAccount(answer) {
  var ran = [];
  execHook = function (command, args, options) {
    if (command !== "git") return realExec.apply(childProcess, arguments);
    ran.push({ uid: options && options.uid, args: args });
    var own = Object.assign({}, options);
    delete own.uid;
    delete own.gid;
    return (answer || realExec)(command, args, own);
  };
  return ran;
}

function account(uid, home) {
  return { uid: uid, gid: uid, home: home, user: "u" + uid, shell: "/bin/sh", groups: [] };
}

OS_ROWS.push(
  {
    name: "os-users: two people on one worktree each get the memory of their own home, read, saved and asked of git as themselves",
    setup: PROJECTS["a git worktree"],
    run: function (f, r) {
      var ran = gitByAccount();
      var people = [["osA", account(4301, dir(f.root, "a")), "A"], ["osB", account(4302, dir(f.root, "b")), "B"]];
      people.forEach(function (p) { put(memoryOf(p[1].home, f.top), "note.md", p[2] + " note"); });
      r.strayWrites.length = 0;
      people.forEach(function (p) {
        var info = p[1];
        var ws = r.socket(p[0], info);
        ran.length = 0;
        r.calls.length = 0;
        // The one question about the folder; reading git's trust settings aside.
        function askedOnce(what) {
          assert.equal(ran.filter(function (c) { return c.args[0] !== "config"; }).length, 1, what + " asks git once");
          ran.forEach(function (c) { assert.equal(c.uid, info.uid, what + " asks git as the caller"); });
          ran.length = 0;
        }
        var listed = memoryEntries(r.list(ws)).map(function (e) { return e.path; });
        assert.deepEqual(listed, ["memory/MEMORY.md", "memory/note.md"]);
        askedOnce("a list");
        assert.equal(r.read(ws, "memory:note.md").content, p[2] + " note");
        askedOnce("a read");
        assert.equal(r.write(ws, "memory:MEMORY.md", p[2] + " index", null).created, true);
        askedOnce("a save");
        r.calls.forEach(function (c) { assert.deepEqual(c.info, info); });
        assert.equal(fs.readFileSync(path.join(memoryOf(info.home, f.top), "MEMORY.md"), "utf8"), p[2] + " index");
      });
      assert.deepEqual(r.strayWrites, [], "no write was made as the daemon");
    },
  },
  {
    name: "os-users: when git refuses the folder to the person the list comes, with the project's own memory folder",
    setup: PROJECTS["a git worktree"],
    run: function (f, r) {
      var ran = gitByAccount(function (command, args, options) {
        if (args[0] === "config") return realExec(command, args, options);
        throw Object.assign(new Error("refused"), { status: 128, stderr: "fatal: detected dubious ownership in repository at '" + options.cwd + "'\n" });
      });
      var info = account(4303, f.home);
      var ws = r.socket("osA", info);
      f.top = f.project;
      usesMemoryOfTop(f, r, ws);
      saysNothingOfSharing(r.list(ws));
      ran.forEach(function (c) { assert.equal(c.uid, info.uid); });
    },
  }
);

OS_ROWS.forEach(function (row) {
  test(row.name, function () {
    var f = fixture(row.files);
    if (row.setup) row.setup(f);
    var r = rig(f, { osUsers: true, multiUser: true });
    try {
      row.run(f, r);
    } finally {
      execHook = null;
      r.restore();
    }
  });
});

test("every instructions message the server answers is declared in the schema", function () {
  var schema = require("../lib/ws-schema").schema;
  ["instructions_list", "instructions_read", "instructions_write"].forEach(function (t) {
    assert.equal(schema[t].direction, "c2s");
    assert.equal(schema[t + "_result"].direction, "s2c");
  });
});
