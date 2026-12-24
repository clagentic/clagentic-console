"use strict";
// What runs as a person, checked with a real second Linux account and the real
// git. Needs root and an account to run as, named by
// CLAGENTIC_CONSOLE_TEST_ACCOUNT (CI sets both up). Without the variable the
// rows are skipped; with it, anything missing is a failure. The rows that make
// and remove accounts of their own also need
// CLAGENTIC_CONSOLE_TEST_CREATE_ACCOUNTS=1, for a host that is thrown away.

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

test("lite enroll and unenroll run as the person who asks", { skip: SKIP }, async function () {
  var info = account();
  var bin = fs.mkdtempSync(path.join(SANDBOX, "bin-"));
  fs.chmodSync(bin, 0o755);
  var marker = path.join(bin, "lite.ran");
  markerProgram(path.join(bin, "clagentic-lite"), marker, info);
  var savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  try {
    var lite = require("../lib/project-sessions-lite").attachLiteIntegration({
      cwd: SANDBOX, slug: "real",
      sendTo: function (ws, msg) { if (ws.answer && msg.type !== "lite_project_status") ws.answer(msg); },
      settingsGate: { refuse: function () { return false; } },
      getOsUserInfoForWs: function () { return require("../lib/os-users").resolveOsUserInfo(ACCOUNT); },
    });
    for (var verb of ["enroll", "unenroll"]) {
      var res = await new Promise(function (resolve) { lite.handleLiteMessage({ answer: resolve }, { type: "lite_" + verb + "_project" }); });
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

// An installed console runs from a release folder in its data folder, and the
// data folder, the releases and the build are closed to everybody else. No
// agent of this console has been started when the first request is made.
test("conversations are read from a console whose code lies in closed folders", { skip: SKIP }, async function () {
  var transcripts = require("./helpers/claude-transcript");
  var info = account();
  await inSandboxHome(info, async function (home) {
    var cwd = fs.mkdtempSync(path.join(SANDBOX, "closed-project-"));
    fs.chmodSync(cwd, 0o755);
    var own = require("crypto").randomUUID();
    transcripts.conversation(home, own, { cwd: cwd, words: "read from a release", uid: info.uid });

    var box = fs.mkdtempSync(path.join(SANDBOX, "installed-"));
    fs.chmodSync(box, 0o755);
    var closed = ["console", "console/releases", "console/releases/build"].map(function (rel) { return path.join(box, rel); });
    var build = closed[2];
    closed.forEach(function (dir) { fs.mkdirSync(dir, { mode: 0o700 }); });
    var checkout = path.join(__dirname, "..");
    ["lib", "package.json"].forEach(function (name) { fs.cpSync(path.join(checkout, name), path.join(build, name), { recursive: true }); });
    fs.symlinkSync(path.join(checkout, "node_modules"), path.join(build, "node_modules"));
    closed.forEach(function (dir) { assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir); });

    var accounts = require(path.join(build, "lib", "account-conversations"));
    var who = { info: require("../lib/os-users").resolveOsUserInfo(ACCOUNT), home: home };
    // The first needs no more than the console's own files, the second Claude's library.
    var stored = await accounts.run(who, "stored", { cwd: cwd });
    assert.deepEqual(stored.map(function (row) { return row.sessionId; }), [own], "read by hand");
    var listed = await accounts.run(who, "list", { dir: cwd });
    assert.deepEqual(listed.map(function (row) { return row.sessionId; }), [own], "read by Claude's library");

    // The folders above the build can be passed through, nothing more.
    assert.deepEqual(closed.map(function (dir) { return fs.statSync(dir).mode & 0o777; }), [0o701, 0o701, 0o705]);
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
