"use strict";
// What runs as a person, checked with a real second Linux account and the real
// git. Needs root and an account to run as, named by
// CLAGENTIC_CONSOLE_TEST_ACCOUNT (CI sets both up). Without the variable the
// rows are skipped; with it, anything missing is a failure. The rows that make
// and remove accounts of their own also need
// CLAGENTIC_CONSOLE_TEST_CREATE_ACCOUNTS=1, for a host that is thrown away.

// First: a home of its own, also when this file is started by hand.
require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var ACCOUNT = process.env.CLAGENTIC_CONSOLE_TEST_ACCOUNT;
var SKIP = ACCOUNT ? false : "needs root and a second account, named by CLAGENTIC_CONSOLE_TEST_ACCOUNT";

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "os-users-real-"));
fs.chmodSync(SANDBOX, 0o755);
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");

var USER = { id: "u-real", username: "real", role: "admin", linuxUser: ACCOUNT };

function account() {
  assert.equal(process.getuid(), 0, "these rows run as root");
  var info = require("../lib/os-users").resolveOsUserInfo(ACCOUNT);
  assert.notEqual(info.uid, 0, "the account is a second one");
  return info;
}

function give(target, info) {
  childProcess.execFileSync("chown", ["-R", info.uid + ":" + info.gid, target]);
}

// A program that appends the uid it runs as to `marker`, which the account can
// write too, so that a run under any account shows.
function markerProgram(file, marker, info) {
  fs.writeFileSync(marker, "");
  give(marker, info);
  fs.writeFileSync(file, "#!/bin/sh\nid -u >> '" + marker + "'\n", { mode: 0o755 });
}

test("the rewind preview's diff runs no program the repository names, and shows the change", { skip: SKIP }, async function () {
  var info = account();
  var repo = fs.mkdtempSync(path.join(SANDBOX, "repo-"));
  fs.chmodSync(repo, 0o755);
  var marker = path.join(SANDBOX, "diff-program.ran");
  var program = path.join(SANDBOX, "diff-program.sh");
  markerProgram(program, marker, info);
  var git = function () {
    childProcess.execFileSync("git", Array.prototype.slice.call(arguments), { cwd: repo, stdio: "pipe", env: { PATH: process.env.PATH, HOME: SANDBOX, GIT_CONFIG_NOSYSTEM: "1" } });
  };
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "file.txt"), "before\n");
  git("add", "file.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first");
  git("config", "diff.external", program);
  fs.writeFileSync(path.join(repo, "file.txt"), "after\n");
  give(repo, info);

  require("../lib/users").findUserById = function () { return USER; };
  var query = {
    rewindFiles: function () { return Promise.resolve({ filesChanged: ["file.txt"] }); },
    close: function () {},
    [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ done: true }); } }; },
  };
  var adapter = { vendor: "claude", createQuery: function () { return Promise.resolve(query); } };
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: repo, slug: "real", osUsers: true, send: function () {},
    sessionManager: { modelsByVendor: {}, sendAndRecord: function () {}, saveSessionFile: function () {}, broadcastSessionList: function () {} },
    adapter: adapter, adapters: { claude: adapter },
  });
  var out = await bridge.rewindPreview({ localId: 1, vendor: "claude", history: [], ownerId: USER.id }, "uuid-1");

  assert.equal(fs.readFileSync(marker, "utf8"), "", "the program the repository names did not run");
  assert.match(out.diffs["file.txt"], /^-before\n\+after$/m);
});

test("lite enroll and unenroll run as the project's owner", { skip: SKIP }, async function () {
  var info = account();
  var bin = fs.mkdtempSync(path.join(SANDBOX, "bin-"));
  fs.chmodSync(bin, 0o755);
  var marker = path.join(bin, "lite.ran");
  markerProgram(path.join(bin, "clagentic-lite"), marker, info);
  var savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  try {
    var lite = require("../lib/project-sessions-lite").attachLiteIntegration({
      cwd: SANDBOX, slug: "real", osUsers: true,
      sendTo: function (ws, msg) { if (ws.answer && msg.type !== "lite_project_status") ws.answer(msg); },
      settingsGate: { refuse: function () { return false; } },
      projectAccess: { resolve: function () { return { visibility: "private", ownerId: USER.id, allowedUsers: [] }; } },
      usersModule: { findUserById: function () { return USER; } },
    });
    for (var verb of ["enroll", "unenroll"]) {
      var res = await new Promise(function (resolve) { lite.handleLiteMessage({ answer: resolve, _clagenticUser: USER }, { type: "lite_" + verb + "_project" }); });
      assert.equal(res.ok, true, res.error);
    }
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(fs.readFileSync(marker, "utf8"), info.uid + "\n" + info.uid + "\n");
});

// The rows below give the account a home inside the sandbox, so that no row
// writes in its real one: getent, first on PATH, answers with that home. The
// stand-ins for su and loginctl install and change nothing.
async function inSandboxHome(info, fn) {
  var bin = fs.mkdtempSync(path.join(SANDBOX, "standins-"));
  fs.chmodSync(bin, 0o755);
  var home = fs.mkdtempSync(path.join(SANDBOX, "home-"));
  give(home, info);
  var getent = childProcess.execFileSync("sh", ["-c", "command -v getent"], { encoding: "utf8" }).trim();
  var line = [ACCOUNT, "x", info.uid, info.gid, "", home, "/bin/bash"].join(":");
  fs.writeFileSync(path.join(bin, "getent"), "#!/bin/sh\nif [ \"$2\" = '" + ACCOUNT + "' ]; then echo '" + line + "'; else exec " + getent + " \"$@\"; fi\n", { mode: 0o755 });
  ["su", "loginctl"].forEach(function (name) { fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 }); });
  var savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  try {
    return await fn(home);
  } finally {
    process.env.PATH = savedPath;
  }
}

// A rewind preview of a session whose conversation the console's account holds.
// `prepare(s)` runs before it, with the folder and the copy's path.
async function preview(info, home, prepare) {
  var config = require("../lib/config");
  var realHome = config.REAL_HOME;
  config.REAL_HOME = fs.mkdtempSync(path.join(SANDBOX, "console-user-"));
  var cwd = fs.mkdtempSync(path.join(SANDBOX, "project-"));
  var slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  var mine = path.join(config.REAL_HOME, ".claude", "projects", slug, "cli-1.jsonl");
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  fs.writeFileSync(mine, "conversation\n", { mode: 0o600 });
  var s = { dir: path.join(home, ".claude", "projects", slug) };
  s.copy = path.join(s.dir, "cli-1.jsonl");
  if (prepare) prepare(s);
  require("../lib/users").findUserById = function () { return USER; };
  var query = {
    rewindFiles: function () { return Promise.resolve({ filesChanged: [] }); },
    close: function () {},
    [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ done: true }); } }; },
  };
  var adapter = { vendor: "claude", createQuery: function () { return Promise.resolve(query); } };
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: cwd, slug: "real", osUsers: true, send: function () {},
    sessionManager: { modelsByVendor: {}, sendAndRecord: function () {}, saveSessionFile: function () {}, broadcastSessionList: function () {} },
    adapter: adapter, adapters: { claude: adapter },
  });
  try {
    await bridge.rewindPreview({ localId: 1, vendor: "claude", history: [], cliSessionId: "cli-1", ownerId: USER.id }, "uuid-1");
  } finally {
    config.REAL_HOME = realHome;
  }
  return s;
}

function setUpShellFile() {
  require("../lib/os-users").provisionAllUsers({ getAllUsers: function () { return [USER]; } });
}

// A folder of root's holding one file, which the account can read.
function rootFolder() {
  var folder = fs.mkdtempSync(path.join(SANDBOX, "root-"));
  fs.chmodSync(folder, 0o755);
  var file = path.join(folder, "file");
  fs.writeFileSync(file, "root's\n");
  fs.chmodSync(file, 0o644);
  return { folder: folder, file: file };
}

function assertStillRoots(root) {
  assert.equal(fs.statSync(root.folder).uid, 0);
  assert.equal(fs.statSync(root.file).uid, 0);
  assert.equal(fs.readFileSync(root.file, "utf8"), "root's\n");
  assert.deepEqual(fs.readdirSync(root.folder), ["file"]);
}

test("a session's folder and its copy of the conversation belong to the account", { skip: SKIP }, async function () {
  var info = account();
  await inSandboxHome(info, async function (home) {
    var s = await preview(info, home);
    [path.join(home, ".claude"), s.dir, s.copy].forEach(function (p) { assert.equal(fs.lstatSync(p).uid, info.uid, p); });
    assert.equal(fs.readFileSync(s.copy, "utf8"), "conversation\n");
    assert.deepEqual(fs.readdirSync(s.dir), ["cli-1.jsonl"]);
  });
});

// Each row puts a link to something of root's where the set-up works.
// `plant(made, home, root, info)` runs before the set-up.
var LINK_ROWS = [
  {
    name: "an entry that has the copy's name, a link included, is left as it is",
    step: "session",
    plant: function (made, home, root, info) {
      fs.mkdirSync(made.dir, { recursive: true });
      fs.symlinkSync(root.file, made.copy);
      give(path.join(home, ".claude"), info);
    },
    after: function (made, root) { assert.equal(fs.readlinkSync(made.copy), root.file); },
  },
  {
    name: "a session folder that is a link: what it leads to stays as it is",
    step: "session",
    plant: function (made, home, root, info) {
      fs.mkdirSync(path.dirname(made.dir), { recursive: true });
      give(path.join(home, ".claude"), info);
      fs.symlinkSync(root.folder, made.dir);
    },
  },
  {
    name: "a shell file that is a link: what it leads to stays as it is",
    step: "shell",
    plant: function (made, home, root) { fs.symlinkSync(root.file, path.join(home, ".bashrc")); },
  },
];

LINK_ROWS.forEach(function (row) {
  test(row.name, { skip: SKIP }, async function () {
    var info = account();
    var root = rootFolder();
    await inSandboxHome(info, async function (home) {
      function plant(made) { row.plant(made, home, root, info); }
      if (row.step === "shell") {
        plant();
        setUpShellFile();
      } else {
        var made = await preview(info, home, plant);
        if (row.after) row.after(made, root);
      }
      assertStillRoots(root);
    });
  });
});

test("an ordinary shell file gets the PATH line", { skip: SKIP }, async function () {
  var info = account();
  await inSandboxHome(info, async function (home) {
    var file = path.join(home, ".bashrc");
    fs.writeFileSync(file, "first\n");
    give(file, info);
    setUpShellFile();
    assert.equal(fs.readFileSync(file, "utf8"), 'first\nexport PATH="$HOME/.local/bin:$PATH"\n');
    assert.equal(fs.statSync(file).uid, info.uid);
  });
});

test("only the worktrees inside a shared project are projects and get a grant", { skip: SKIP }, function () {
  var info = account();
  var daemonProjects = require("../lib/daemon-projects");
  var top = fs.mkdtempSync(path.join(fs.realpathSync(SANDBOX), "worktrees-"));
  fs.chmodSync(top, 0o755);
  var repo = path.join(top, "repo");
  var inside = path.join(repo, "inside");
  var moved = path.join(repo, "moved");
  var outside = path.join(rootFolder().folder, "moved");
  fs.mkdirSync(outside);
  var git = function () {
    childProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid"].concat(Array.prototype.slice.call(arguments)), { stdio: "pipe", env: { PATH: process.env.PATH, HOME: SANDBOX, GIT_CONFIG_NOSYSTEM: "1" } });
  };
  git("init", "-q", repo);
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "first");
  git("-C", repo, "worktree", "add", "-q", inside, "-b", "inside");
  git("-C", repo, "worktree", "add", "-q", moved, "-b", "moved");
  give(repo, info);
  // The account rewrites where the repository says its worktree is.
  childProcess.execFileSync("sh", ["-c", "echo \"$1\" > \"$2\"", "sh", path.join(outside, ".git"), path.join(repo, ".git", "worktrees", "moved", "gitdir")], { uid: info.uid, gid: info.gid });

  var bin = fs.mkdtempSync(path.join(SANDBOX, "setfacl-"));
  var calls = path.join(bin, "calls");
  fs.writeFileSync(path.join(bin, "setfacl"), "#!/bin/sh\npwd -P >> '" + calls + "'\n", { mode: 0o755 });
  // The worktree's owner runs it.
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(calls, "");
  fs.chmodSync(calls, 0o666);
  var savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  var projects = [];
  var relay = {
    addProject: function (cwd) { projects.push(cwd); }, removeProject: function () {},
    broadcastAll: function () {}, getProjects: function () { return []; },
  };
  try {
    daemonProjects.scanAndRegisterWorktrees(relay, repo, "shared", null, null, { osUsers: true });
    projects.forEach(function (cwd) { assert.equal(require("../lib/project-shares").grantSessionAccess(cwd, ACCOUNT, function () { return []; }).ok, true); });
    assert.deepEqual(projects, [inside]);
    assert.deepEqual(Array.from(new Set(fs.readFileSync(calls, "utf8").trim().split("\n"))), [inside]);
  } finally {
    daemonProjects.cleanupWorktreesForParent(relay, "shared");
    process.env.PATH = savedPath;
  }
});

// A project and a home of the account's, each with a link to a file that only
// root reads beside an ordinary file.
function peopleFiles(home, info) {
  var secret = path.join(fs.mkdtempSync(path.join(SANDBOX, "secret-")), "file");
  fs.writeFileSync(secret, "---\ndescription: root's\n---\nroot's\n", { mode: 0o600 });
  var cwd = fs.mkdtempSync(path.join(SANDBOX, "read-"));
  fs.chmodSync(cwd, 0o755);
  var put = function (file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (content === null) fs.symlinkSync(secret, file);
    else fs.writeFileSync(file, content);
  };
  put(path.join(cwd, "CLAUDE.md"), null);
  put(path.join(cwd, "COPILOT.md"), "open notes");
  [[cwd, "project"], [home, "home"]].forEach(function (row) {
    var dot = path.join(row[0], ".claude");
    put(path.join(dot, "skills", row[1] + "-skill", "SKILL.md"), "description: open\n");
    put(path.join(dot, "skills", "hidden", "SKILL.md"), null);
    put(path.join(dot, "workflows", "hidden.md"), null);
    put(path.join(dot, "agents", row[1] + "-agent.md"), "open\n");
    put(path.join(dot, "agents", "hidden.md"), null);
  });
  give(home, info);
  return cwd;
}

test("the instructions of a query hold only what the account may read", { skip: SKIP }, async function () {
  var info = account();
  await inSandboxHome(info, async function (home) {
    var cwd = peopleFiles(home, info);
    var who = require("../lib/person-files").personFor(ACCOUNT);
    var merged = await require("../lib/yoke/instructions").scanAndMergeAs(who, cwd, "codex");
    assert.equal(merged, "--- Instructions from COPILOT.md ---\nopen notes");
  });
});

test("the skill, workflow and agent lists hold only what the account may read", { skip: SKIP }, async function () {
  var info = account();
  await inSandboxHome(info, async function (home) {
    var cwd = peopleFiles(home, info);
    var who = require("../lib/person-files").personFor(ACCOUNT);
    var found = await require("../lib/sdk-slash-enrichment").discoveryAs(who, cwd);
    var names = function (list) { return list.map(function (e) { return e.name; }).sort(); };
    assert.deepEqual(names(found.discoverSkillsWithMeta()), ["home-skill", "project-skill"]);
    assert.deepEqual(names(found.discoverWorkflows()), []);
    assert.deepEqual(names(await require("../lib/agents").readProjectAgentsAs(who, cwd)), ["home-agent", "project-agent"]);
  });
});

// The list, an import and a fork of the account's own conversation, beside one
// of the console's account that must not show.
test("a person's conversations are listed, imported and forked by their own account", { skip: SKIP }, async function () {
  var transcripts = require("./helpers/claude-transcript");
  var info = account();
  var config = require("../lib/config");
  var realHome = config.REAL_HOME;
  await inSandboxHome(info, async function (home) {
    var cwd = fs.mkdtempSync(path.join(SANDBOX, "talk-"));
    fs.chmodSync(cwd, 0o755);
    var own = require("crypto").randomUUID();
    var other = require("crypto").randomUUID();
    var made = transcripts.conversation(home, own, { cwd: cwd, words: "the account's words", uid: info.uid });
    config.REAL_HOME = fs.mkdtempSync(path.join(SANDBOX, "console-user-"));
    transcripts.conversation(config.REAL_HOME, other, { cwd: cwd, words: "the console's words" });
    require("../lib/users").findUserById = function () { return USER; };
    try {
      var adapter = require("../lib/yoke").createAdapter({ vendor: "claude", cwd: cwd });
      var bridge = require("../lib/sdk-bridge").createSDKBridge({
        cwd: cwd, slug: "real", osUsers: true, send: function () {},
        sessionManager: { modelsByVendor: {}, sendAndRecord: function () {}, saveSessionFile: function () {}, broadcastSessionList: function () {} },
        adapter: adapter, adapters: { claude: adapter },
      });
      var ids = function (rows) { return rows.map(function (row) { return row.sessionId; }); };
      var listed = await bridge.listAllVendorSessions({ linuxUser: ACCOUNT });
      assert.equal(listed.failed, 0);
      assert.deepEqual(ids(listed.rows), [own], "the agent's list");
      assert.deepEqual(ids(await bridge.listStoredSessions(ACCOUNT)), [own], "the list read by hand");

      assert.equal((await bridge.findVendorSessionInfo(own, { linuxUser: ACCOUNT })).sessionId, own);
      assert.match(JSON.stringify(await bridge.readConversation(own, { linuxUser: ACCOUNT })), /the account's words/);
      assert.equal(await bridge.readConversation(other, { linuxUser: ACCOUNT }), null);

      var session = { localId: 1, vendor: "claude", history: [], cliSessionId: own, ownerId: USER.id };
      var copy = await bridge.forkSession(session, made.replyUuid, null, {});
      var file = path.join(transcripts.folderOf(home, cwd), copy.sessionId + ".jsonl");
      assert.equal(fs.statSync(file).uid, info.uid, "the copy is the account's");
      assert.equal(fs.existsSync(path.join(transcripts.folderOf(config.REAL_HOME, cwd), copy.sessionId + ".jsonl")), false);
      assert.match(JSON.stringify(await bridge.readConversation(copy.sessionId, { session: session })), /the account's words/);
    } finally {
      config.REAL_HOME = realHome;
    }
  });
});

var SKIP_CREATE = ACCOUNT && process.env.CLAGENTIC_CONSOLE_TEST_CREATE_ACCOUNTS === "1" ? false
  : "makes and removes accounts: needs CLAGENTIC_CONSOLE_TEST_CREATE_ACCOUNTS=1 and root";

// Runs `fn(make)`, where make(username) makes a new account for that user, and
// removes the accounts made, with their home folders.
async function withNewAccounts(fn) {
  account();
  var osUsers = require("../lib/os-users");
  var made = [];
  try {
    await fn(function (username) {
      var result = osUsers.createLinuxAccount(username);
      assert.equal(result.ok, true, result.error);
      assert.equal(result.created, true, result.linuxUser);
      made.push(result.linuxUser);
      return osUsers.resolveOsUserInfo(result.linuxUser);
    });
  } finally {
    made.forEach(function (name) { childProcess.execFileSync("userdel", ["-r", name], { stdio: "pipe" }); });
  }
}

test("two users whose names give one account name get two accounts", { skip: SKIP_CREATE }, async function () {
  await withNewAccounts(function (make) {
    var first = make("console-row");
    var second = make("Console.Row");
    assert.equal(first.user, "clay-console-row");
    assert.equal(second.user, "clay-console-row-2");
    assert.notEqual(second.uid, first.uid);
    assert.notEqual(second.home, first.home);
  });
});

test("a new user of a removed user's name gets another account and home", { skip: SKIP_CREATE }, async function () {
  var osUsers = require("../lib/os-users");
  await withNewAccounts(function (make) {
    var old = make("console-gone");
    var file = path.join(old.home, "kept");
    fs.writeFileSync(file, "the first user's\n", { mode: 0o600 });
    give(file, old);
    assert.equal(osUsers.deactivateLinuxUser(old.user).ok, true);

    var next = make("console-gone");
    assert.equal(next.user, "clay-console-gone-2");
    assert.notEqual(next.uid, old.uid);
    assert.notEqual(next.home, old.home);
    assert.throws(function () { osUsers.fsAsUser("read", { file: file, readContent: true }, next); }, /EACCES/);
  });
});

// The rows below run a console from its program folder inside its data folder,
// with the modes of an installed console (helpers/installed-console.js). A
// checkout everybody can read says nothing about what an account can reach.

var net = require("net");
var installed = require("./helpers/installed-console");

function prepare(c, script, said) {
  c.lib("yoke/adapters/worker-access").prepareWorkerAccess(script || installed.workerScript(c), function (line) { if (said) said.push(line); });
}

// What the console does in the course of its work: its settings are saved and
// somebody switches a session, which is written a little later.
async function saveAndSwitch(c, n) {
  c.lib("config").saveConfig(c.config);
  c.lib("user-presence").setPresence("row", "person", { cliSessionId: "session-" + n }, null);
  await new Promise(function (resolve) { setTimeout(resolve, 400); });
}

async function assertLoads(start, c, info, label) {
  var got = await start(c, info);
  assert.ok(got.loaded, label + ": " + got.said.slice(0, 600));
}

function modeOf(p) { return fs.statSync(p).mode & 0o777; }

test("the agent's script starts for the account before and after the console saves", { skip: SKIP }, async function () {
  var info = account();
  var c = installed.installedConsole(SANDBOX);
  prepare(c);
  await assertLoads(installed.startWorker, c, info, "first");
  for (var n = 1; n <= 3; n++) {
    await saveAndSwitch(c, n);
    // As the next start of an agent does.
    prepare(c);
    await assertLoads(installed.startWorker, c, info, "after save " + n);
  }
  assert.equal(modeOf(c.data), 0o701, "others pass through and never list");
  assert.deepEqual(installed.accountReaches(c, info, [c.data, path.join(c.data, "releases")]), []);
});

// The command line beside the running console, in either of the two flavours
// that share the data folder.
test("the agent's script still starts after the command line has used the data folder", { skip: SKIP }, async function () {
  var info = account();
  var c = installed.installedConsole(SANDBOX);
  fs.writeFileSync(path.join(c.data, "daemon.json"), JSON.stringify(Object.assign({}, c.config, { pid: process.pid })), { mode: 0o600 });
  prepare(c);
  for (var dev of ["", "1"]) {
    var env = Object.assign({}, process.env, { CLAGENTIC_CONSOLE_HOME: c.home, CLAGENTIC_CONSOLE_DEV: dev });
    childProcess.execFileSync(process.execPath, ["-e",
      "var c = require(" + JSON.stringify(path.join(c.pkg, "lib", "config.js")) + "); c.ensureConfigDir(); c.writeCrashInfo({}); c.saveConfig({ osUsers: " + !dev + ", projects: [], pid: " + process.pid + " });"], { env: env, stdio: "pipe" });
    await assertLoads(installed.startWorker, c, info, "after the command line" + (dev ? " in dev" : ""));
  }
});

var CODEX_STAND_IN = [
  "#!" + process.execPath,
  "if (process.argv[2] === '--version') { console.log('codex-cli 0.162.1'); process.exit(0); }",
  "require('readline').createInterface({ input: process.stdin }).on('line', function (line) {",
  "  var m = JSON.parse(line);",
  "  if (m.id !== undefined) console.log(JSON.stringify({ id: m.id, result: {} }));",
  "});",
].join("\n");

test("the tool bridge of Codex starts for the account, first of all and after the console saves", { skip: SKIP }, async function () {
  var info = account();
  var c = installed.installedConsole(SANDBOX);
  var binary = path.join(c.top, "codex");
  fs.writeFileSync(binary, CODEX_STAND_IN, { mode: 0o755 });
  fs.chmodSync(binary, 0o755);
  var savedBinary = process.env.CLAGENTIC_CONSOLE_CODEX_PATH;
  process.env.CLAGENTIC_CONSOLE_CODEX_PATH = binary;
  var adapter = c.lib("yoke/adapters/codex").createCodexAdapter({ cwd: c.top, slug: "row", osUsers: true });
  try {
    await adapter.init({ cwd: c.top, slug: "row", linuxUser: ACCOUNT, clayPort: 1, runtimeEnv: null });
    await assertLoads(installed.startBridge, c, info, "first of all");
    await saveAndSwitch(c, 1);
    await assertLoads(installed.startBridge, c, info, "after a save");
  } finally {
    await adapter.shutdown();
    if (savedBinary === undefined) delete process.env.CLAGENTIC_CONSOLE_CODEX_PATH;
    else process.env.CLAGENTIC_CONSOLE_CODEX_PATH = savedBinary;
  }
});

// No agent of this console has been started when the first request is made.
test("conversations are read from a console whose code lies in closed folders", { skip: SKIP }, async function () {
  var transcripts = require("./helpers/claude-transcript");
  var info = account();
  var c = installed.installedConsole(SANDBOX);
  // Claude's library, which an installed console has beside its own code.
  var library = path.join("node_modules", "@anthropic-ai", "claude-agent-sdk");
  fs.cpSync(path.join(__dirname, "..", library), path.join(c.release, library), { recursive: true });
  await inSandboxHome(info, async function (home) {
    var cwd = fs.mkdtempSync(path.join(SANDBOX, "closed-project-"));
    fs.chmodSync(cwd, 0o755);
    var own = require("crypto").randomUUID();
    transcripts.conversation(home, own, { cwd: cwd, words: "read from a release", uid: info.uid });
    var who = { info: c.lib("os-users").resolveOsUserInfo(ACCOUNT), home: home };
    var accounts = c.lib("account-conversations");
    async function assertReads(label) {
      // The first needs no more than the console's own files, the second Claude's library.
      var stored = await accounts.run(who, "stored", { cwd: cwd });
      assert.deepEqual(stored.map(function (row) { return row.sessionId; }), [own], label + ": read by hand");
      var listed = await accounts.run(who, "list", { dir: cwd });
      assert.deepEqual(listed.map(function (row) { return row.sessionId; }), [own], label + ": read by Claude's library");
    }
    await assertReads("first");
    for (var n = 1; n <= 3; n++) {
      await saveAndSwitch(c, n);
      await assertReads("after save " + n);
    }
    assert.equal(modeOf(c.data), 0o701, "others pass through and never list");
    assert.deepEqual(installed.accountReaches(c, info, [c.data, path.join(c.data, "releases")]), []);
  });
});

// The mode of the socket and what the account can do with it, both looked at
// while the bind that made it has only just returned.
var SOCKET_ROWS = [
  { name: "the first bind, no umask in the process", umask: 0o000 },
  { name: "the first bind, a usual umask", umask: 0o022 },
  { name: "the second try after the path was taken", umask: 0o000, before: function (sock) { fs.writeFileSync(sock, ""); } },
  // Node reports a missing folder under another code, so this error is raised
  // here in place of the first bind.
  { name: "the second try after the folder was missing", umask: 0o000, raises: "ENOENT" },
];

SOCKET_ROWS.forEach(function (row) {
  test("the control socket is closed to the account from its making: " + row.name, { skip: SKIP }, async function () {
    var info = account();
    var c = installed.installedConsole(SANDBOX);
    prepare(c);
    var sock = path.join(c.data, "daemon.sock");
    var listen = net.Server.prototype.listen;
    var seen = [];
    var first = true;
    var handle;
    var savedUmask = process.umask(row.umask);
    net.Server.prototype.listen = function (target) {
      var server = this;
      if (first && row.before) row.before(target);
      if (first && row.raises) {
        first = false;
        process.nextTick(function () { server.emit("error", Object.assign(new Error("raised"), { code: row.raises })); });
        return server;
      }
      first = false;
      listen.apply(this, arguments);
      var st = fs.existsSync(target) && fs.lstatSync(target);
      if (st && st.isSocket()) seen.push({ mode: st.mode & 0o777, reached: installed.accountReaches(c, info, [target]) });
      return server;
    };
    try {
      handle = c.lib("ipc").createIPCServer(sock, function () { return { ok: true }; });
      for (var i = 0; i < 200 && !seen.length; i++) await new Promise(function (resolve) { setTimeout(resolve, 25); });
      assert.equal(process.umask(row.umask), row.umask, "the umask of the process is as it was");
      assert.equal(seen.length, 1, "bound once");
      assert.equal(seen[0].mode & 0o077, 0, "mode " + seen[0].mode.toString(8));
      assert.deepEqual(seen[0].reached, []);
      assert.deepEqual(await c.lib("ipc").sendIPCCommand(sock, { cmd: "x" }), { ok: true }, "the console's own account connects");
    } finally {
      net.Server.prototype.listen = listen;
      process.umask(savedUmask);
      if (handle) handle.close();
    }
  });
});

var EventEmitter = require("events");

// An upload, through the request handler that takes it.
function upload(c, url) {
  var person = { id: "person", username: "person", role: "admin" };
  var handler = c.lib("server-settings").attachSettings({
    users: c.lib("users"), getMultiUserFromReq: function () { return person; },
    isRequestAuthed: function () { return true; }, projects: new Map(), opts: {}, CONFIG_DIR: c.data,
  });
  var req = Object.assign(new EventEmitter(), { method: "POST", headers: {} });
  var status = null;
  var res = { writeHead: function (code) { status = code; }, end: function () {} };
  assert.equal(handler.handleRequest(req, res, url), true);
  req.emit("data", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  req.emit("end");
  assert.equal(status, 200, url);
}

// The certificate the command line makes, with a stand-in for mkcert.
function makeCertificate(c) {
  var bin = path.join(c.top, "mkcert-stand-in");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "mkcert"), "#!/bin/sh\nif [ \"$1\" = -CAROOT ]; then echo /none; else echo k > \"$2\"; echo c > \"$4\"; fi\n", { mode: 0o755 });
  var savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  try {
    assert.ok(c.lib("cli/net-detect").ensureCerts("127.0.0.1", c.data, false), "a certificate was made");
  } finally {
    process.env.PATH = savedPath;
  }
}

// The writers that need nothing but the program folder, beyond those that the
// work of a session calls.
async function writeTheStores(c) {
  c.lib("users").createAdmin({ username: "person", pin: "000000" });
  c.lib("sessions").createSessionManager({ cwd: c.top, send: function () {} });
  c.lib("notification-prefs").createPrefsStore().set("person", { preset: "all" });
  var feed = c.lib("activity-feed/store").createStore();
  feed.put({ id: "a", source: "system", kind: "row", state: "info", title: "t", audience: { admins: true } });
  await new Promise(function (resolve) { setImmediate(resolve); });
  await feed.flush();
  var acks = c.lib("activity-feed/acks").createAcks();
  acks.ack("person", [{ id: "a", updatedAt: 1 }]);
  var usage = c.lib("usage-store").enablePersistence(path.join(c.data, c.lib("usage-store").STORE_FILE_NAME));
  usage.record("claude", { rateLimitType: "five_hour", utilization: 0.1 });
  await usage.flush();
  var signin = c.lib("external-signin/settings");
  signin.save(signin.defaults());
  var dataDir = function () { return c.data; };
  c.lib("outbound-ledger").createOutboundLedger({ getBaseDir: dataDir, getRetentionDays: function () {} })
    .record({ senderKind: "automation", target: { project: "row" }, initiator: "loop", ts: Date.now() });
  c.lib("message-sender-record").createSenderRecorder({ getBaseDir: dataDir })
    .note({ vendor: "claude", cliSessionId: "row-1" }, { type: "user_message", messageId: "m-1", text: "hi" });
  c.lib("scheduled-input/store").createStore({ file: path.join(c.data, "scheduled-input", "row.json") }).save();
  c.lib("identity/delivery").allocateDir(path.join(c.data, "identity", "spawn"));
}

// Every writer of the console that can be called here, so that the entries of
// the data folder are those it makes itself.
async function writeAsTheConsole(c) {
  var config = c.lib("config");
  config.writeCrashInfo({ reason: "row" });
  config.syncClayrc([{ path: c.top, slug: "row" }]);
  await saveAndSwitch(c, 1);
  c.lib("notes").createNotesManager({ cwd: c.top }).create({ text: "a note" });
  var dm = c.lib("dm");
  dm.sendMessage(dm.dmKey("a", "b"), "a", "a message");
  c.lib("mcp-local").readMergedServers();
  c.lib("agents-favorites").touchRecent({ name: "an-agent" });
  c.lib("project-image").attachImage({ cwd: c.top, slug: "row" }).saveImageFile("image/png", "aGk=", null);
  c.lib("scheduler").createLoopRegistry({ cwd: c.top }).register({ name: "a loop" });
  upload(c, "/api/avatar");
  upload(c, "/api/custom-emoji/row");
  makeCertificate(c);
  await writeTheStores(c);
  childProcess.execFileSync(process.execPath, [path.join(__dirname, "helpers", "console-writers.js"), c.top],
    { env: Object.assign({}, process.env, { CLAGENTIC_CONSOLE_HOME: c.home }), stdio: "pipe", timeout: 60000 });
  c.lib("audit").log("row", {});
  c.lib("loop-handoff").writeHandoff({ loopState: { settings: { compactHandoff: true }, loopId: "loop_1", iteration: 1 }, session: { history: [] } });
  var triggers = c.lib("project-external-trigger").attachExternalTrigger({ triggersDir: config.EXTERNAL_TRIGGERS_DIR, getProject: function () { return null; } });
  triggers.startWatcher();
  triggers.stopWatcher();
  // A key kept elsewhere, so that the folder is made for the published key set.
  var key = path.join(c.top, "signing-key.pem");
  c.lib("identity/providers/signing-key").createKeyIfAbsent(key);
  var identity = c.lib("identity/config").resolveConfig({ provider: "jwks-self" }, c.data);
  await c.lib("identity/providers/signing-key").loadSigner(Object.assign(identity, { signingKey: key, generateKey: false }));
  var handle = c.lib("ipc").createIPCServer(config.socketPath(), function () { return { ok: true }; });
  for (var i = 0; i < 200 && !fs.existsSync(config.socketPath()); i++) await new Promise(function (resolve) { setTimeout(resolve, 25); });
  return handle;
}

// Entries with modes open to others, under names no writer here uses.
function leaveOlder(home, data) {
  fs.writeFileSync(path.join(data, "older-file.json"), "{}", { mode: 0o644 });
  fs.chmodSync(path.join(data, "older-file.json"), 0o644);
  fs.mkdirSync(path.join(data, "older-folder"));
  fs.chmodSync(path.join(data, "older-folder"), 0o755);
  fs.writeFileSync(path.join(data, "older-folder", "inside"), "x", { mode: 0o644 });
  fs.symlinkSync(path.join(data, "older-folder"), path.join(data, "older-link"));
}

test("with the way open, the account walking the data folder by every name reaches only the program folder", { skip: SKIP }, async function () {
  var info = account();
  var c = installed.installedConsole(SANDBOX, { before: leaveOlder });
  prepare(c);
  var handle = await writeAsTheConsole(c);
  try {
    var releases = path.join(c.data, "releases");
    var names = fs.readdirSync(c.data).filter(function (name) { return name !== "releases"; });
    var open = names.filter(function (name) {
      var st = fs.lstatSync(path.join(c.data, name));
      return !st.isSymbolicLink() && (st.mode & 0o077) !== 0;
    });
    assert.deepEqual(open, [], "entries of " + names.join(", ") + " with a mode that is not closed");
    // A writer that failed quietly would leave its entry unlooked at.
    var unwritten = [
      "activity-acks.json", "activity-feed.json", "auth-tokens.json", "avatars", "certs", "context-sources",
      "custom-emoji", "external-signin.json", "identity", "message-senders", "notification-prefs.json", "outbound",
      "push-subs.json", "scheduled-input", "sessions", "usage-store.json", "users.json", "vapid.json",
    ].filter(function (name) { return names.indexOf(name) === -1; });
    assert.deepEqual(unwritten, []);
    assert.equal(modeOf(path.join(c.data, "avatars", "person.png")), 0o600);
    var paths = [c.data, releases].concat(installed.everyPath(c.data, releases));
    assert.deepEqual(installed.accountReaches(c, info, paths), []);
    await assertLoads(installed.startWorker, c, info, "with the folder full");
  } finally {
    handle.close();
  }
});

// Sets fs.chmodSync to refuse `file`, as a file system or an owner can.
// Returns how to undo it.
function refuseMode(file) {
  var chmod = fs.chmodSync;
  fs.chmodSync = function (p) {
    if (p === file) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    return chmod.apply(fs, arguments);
  };
  return function () { fs.chmodSync = chmod; };
}

function openFile(c) {
  var file = path.join(c.data, "stuck.json");
  fs.writeFileSync(file, "x");
  fs.chmodSync(file, 0o644);
  return { name: "stuck.json", undo: refuseMode(file) };
}

// The folder itself: it cannot be shut either, so its mode stays as it was, and
// what it holds has to be closed all the same.
function stuckFolder(c) {
  var open = path.join(c.data, "open.json");
  fs.writeFileSync(open, "x");
  fs.chmodSync(open, 0o644);
  fs.chmodSync(c.data, 0o755);
  var restore = refuseMode(c.data);
  return { name: c.data + ": operation not permitted", keepsMode: true, closes: open, undo: function () { restore(); fs.chmodSync(c.data, 0o700); } };
}

// Each row leaves something that cannot be closed. `plant(c)` returns the name
// the log has to give. `atStart` is the start of the console over a data folder
// that can be passed through; otherwise it is the start of an agent.
var STAYS_SHUT_ROWS = [
  {
    name: "a link whose target is open to others",
    plant: function (c) {
      var target = path.join(c.top, "open-to-all");
      fs.writeFileSync(target, "x", { mode: 0o644 });
      fs.chmodSync(target, 0o644);
      fs.symlinkSync(target, path.join(c.data, "a-link"));
      return { name: "a-link", undo: function () { fs.unlinkSync(path.join(c.data, "a-link")); }, left: function () { assert.equal(modeOf(target), 0o644); } };
    },
  },
  { name: "a file whose mode cannot be set", plant: openFile },
  { name: "a file whose mode cannot be set, at a start of the console", plant: openFile, atStart: true },
  { name: "the folder's own mode, which cannot be set, at an agent start", plant: stuckFolder },
  { name: "the folder's own mode, which cannot be set, at a start of the console", plant: stuckFolder, atStart: true },
  { name: "a file whose mode cannot be set, at a title read for a person", plant: openFile, forReader: true },
];

// A start of the console, with what it writes to the log. It must not throw.
function startConsole(c, said) {
  var error = console.error;
  console.error = function (line) { said.push(String(line)); };
  try {
    c.lib("config").closeDataFolderAtStart(c.config);
  } finally {
    console.error = error;
  }
}

// The read of an agent's title at the end of a turn, which starts a process of
// the person from the console's program files. A refusal is answered and logged.
async function readTitle(c, said) {
  var who = c.lib("person-files").personFor(ACCOUNT);
  var refresh = c.lib("session-ai-title").createAiTitleRefresher({
    sm: { saveSessionFile: function () {}, broadcastSessionList: function () {} },
    cwd: c.top, daemonHome: c.home, person: function () { return who; },
  });
  var error = console.error;
  console.error = function () { said.push(Array.prototype.join.call(arguments, " ")); };
  try {
    return await refresh({ cliSessionId: "row-1", title: "New Session" });
  } finally {
    console.error = error;
  }
}

STAYS_SHUT_ROWS.forEach(function (row) {
  test("the way is not opened over " + row.name, { skip: SKIP }, async function () {
    var info = account();
    var c = installed.installedConsole(SANDBOX);
    if (row.atStart) fs.chmodSync(c.data, 0o701);
    var planted = row.plant(c);
    var said = [];
    async function attempt() {
      if (row.atStart) startConsole(c, said);
      else if (row.forReader) {
        assert.equal(await readTitle(c, said), false, "answered, with no title");
        assert.match(said.join("\n"), /could not read the session title: Clagentic: Console did not start this/);
      }
      else assert.throws(function () { prepare(c, null, said); }, /administrator.*try again/);
      if (!planted.keepsMode) assert.equal(modeOf(c.data), 0o700);
    }
    try {
      await attempt();
      assert.ok(said.join("\n").indexOf(planted.name) !== -1, "the log names the entry: " + said.join("\n"));
      if (planted.closes) assert.equal(modeOf(planted.closes), 0o600, "closed in the folder that stays as it was");
      // A folder that was passable is shut again.
      if (!planted.keepsMode) fs.chmodSync(c.data, 0o701);
      await attempt();
      if (planted.left) planted.left();
    } finally {
      planted.undo();
    }
    prepare(c);
    await assertLoads(installed.startWorker, c, info, "once the entry is gone");
  });
});

test("the console's own files in the folder above are closed, another program's are left", { skip: SKIP }, function () {
  var info = account();
  var c = installed.installedConsole(SANDBOX, {
    before: function (home) {
      fs.writeFileSync(path.join(home, "users.json"), "{}");
      fs.mkdirSync(path.join(home, "sessions"));
      fs.writeFileSync(path.join(home, "daemon.log"), "x");
      fs.writeFileSync(path.join(home, "another-program.json"), "theirs");
      [["users.json", 0o644], ["sessions", 0o755], ["daemon.log", 0o664], ["another-program.json", 0o644]].forEach(function (entry) {
        fs.chmodSync(path.join(home, entry[0]), entry[1]);
      });
    },
  });
  var other = path.join(c.home, "another-program.json");
  var before = fs.statSync(other);
  prepare(c);
  var mine = ["users.json", "sessions", "daemon.log"].map(function (name) { return path.join(c.home, name); });
  assert.deepEqual(installed.accountReaches(c, info, mine), []);
  assert.deepEqual(mine.map(modeOf), [0o600, 0o700, 0o600]);
  var after = fs.statSync(other);
  assert.deepEqual([after.mode, after.uid, after.gid, fs.readFileSync(other, "utf8")], [before.mode, before.uid, before.gid, "theirs"]);
});

test("without os-users mode, and once it is switched off, the data folder is owner-only", { skip: SKIP }, async function () {
  var c = installed.installedConsole(SANDBOX, { osUsers: false });
  // Passable to begin with, then started and saved as the console does.
  fs.chmodSync(c.data, 0o701);
  c.lib("config").ensureConfigDir();
  c.lib("config").closeDataFolderAtStart(c.config);
  assert.equal(modeOf(c.data), 0o700);
  fs.chmodSync(c.data, 0o701);
  await saveAndSwitch(c, 1);
  assert.equal(modeOf(c.data), 0o700);
  // The other flavour's settings, unreadable: the mode is set all the same.
  fs.mkdirSync(path.join(c.data, "daemon-dev.json"));
  fs.chmodSync(c.data, 0o701);
  c.lib("config").ensureConfigDir();
  assert.equal(modeOf(c.data), 0o700);
  var was = installed.installedConsole(SANDBOX);
  prepare(was);
  assert.equal(modeOf(was.data), 0o701);
  was.config.osUsers = false;
  await saveAndSwitch(was, 1);
  assert.equal(modeOf(was.data), 0o700);
});

// The one thing a start does before it can be asked to run anything: a folder
// left passable is passable only over closed content.
test("a start in os-users mode closes what a passable data folder holds, or shuts it", { skip: SKIP }, function () {
  var info = account();
  var c = installed.installedConsole(SANDBOX, { before: leaveOlder });
  fs.chmodSync(c.data, 0o701);
  c.lib("config").closeDataFolderAtStart(c.config);
  assert.equal(modeOf(c.data), 0o701);
  assert.deepEqual(installed.accountReaches(c, info, [path.join(c.data, "older-file.json"), path.join(c.data, "older-folder", "inside")]), []);
  fs.writeFileSync(path.join(c.top, "open"), "x");
  fs.chmodSync(path.join(c.top, "open"), 0o644);
  fs.symlinkSync(path.join(c.top, "open"), path.join(c.data, "a-link"));
  c.lib("config").closeDataFolderAtStart(c.config);
  assert.equal(modeOf(c.data), 0o700);
});
