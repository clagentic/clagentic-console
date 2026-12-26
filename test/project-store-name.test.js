// What the console stores for a project is named after its path, and two paths
// can give one name. A project whose stored name is taken is not added, whichever
// way it comes in. A real console over a home of its own; only git's transport
// to a remote host is stood in for.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { spawn, execFileSync } = require("child_process");
var WebSocket = require("ws");
var daemonReady = require("./helpers/daemon-readiness");
var { makeMigratedHome } = require("./helpers/migrated-home");

var TAKEN = "That name is too close to one that is already in use. Choose another one.";
var ADMIN_CAN = TAKEN + " An administrator can add it.";
var PIN = "123456";

var home = makeMigratedHome("psn-");
Object.assign(process.env, home.env);
delete process.env.SUDO_USER;
var users = require("../lib/users");
var { encodeCwd } = require("../lib/utils");
var { sendIPCCommand } = require("../lib/ipc");

var work = path.join(home.home, "work");
var projectsDir = path.join(home.home, "clagentic-console-projects");
var remotes = path.join(home.home, "remotes");
var holdFile = path.join(home.home, "hold-clone");
var usersFile = path.join(home.consoleDir, "users.json");
var socketFile = path.join(home.consoleDir, "daemon.sock");
var daemon = null;
var port = null;
var log = null;
var cookies = {};
var ids = {};

function at(name) { return path.join(work, name); }
function made(name) { return path.join(projectsDir, name); }

function git(cwd, args) {
  return execFileSync("git", args, { cwd: cwd, stdio: ["ignore", "pipe", "pipe"] });
}
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);
}
function addWorktree(repo, name) {
  git(repo, ["worktree", "add", "-q", path.join(repo, name), "-b", name]);
}

// A stored session of the project at `dir`; `owner` is a user's name, or null.
function store(dir, id, owner, firstLine) {
  var folder = path.join(home.consoleDir, "sessions", encodeCwd(dir));
  fs.mkdirSync(folder, { recursive: true });
  var meta = { type: "meta", localId: 1, cliSessionId: id, title: "title of " + id, createdAt: 1, vendor: "claude" };
  if (owner) meta.ownerId = ids[owner];
  fs.writeFileSync(path.join(folder, id + ".jsonl"), (firstLine || JSON.stringify(meta)) + "\n");
}

function entry(dir, slug, owner) {
  return { path: dir, slug: slug, addedAt: 1, visibility: "private", ownerId: ids[owner] };
}

function readConfig() { return JSON.parse(fs.readFileSync(home.configFile, "utf8")); }
function writeConfig(projects) {
  fs.writeFileSync(home.configFile, JSON.stringify({ port: port || 0, host: "127.0.0.1", tls: false, projects: projects }), { mode: 0o600 });
}

async function start() {
  port = await daemonReady.startOnFreePort(async function (p) {
    var config = readConfig();
    config.port = p;
    fs.writeFileSync(home.configFile, JSON.stringify(config), { mode: 0o600 });
    daemon = spawn(process.execPath, [path.join(__dirname, "..", "lib", "daemon.js")], {
      env: Object.assign({}, home.env, {
        GIT_SSH_COMMAND: path.join(home.home, "ssh"), GIT_SSH_VARIANT: "simple",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    log = daemonReady.captureLog(daemon);
    await daemonReady.waitForDaemonListening(daemon, log.getLog, 20000);
    await daemonReady.waitForServer(p, 10000);
    return p;
  }, function () { return daemon; }, 5);
  cookies = {};
}

async function stop() {
  if (daemon) await daemonReady.killAndWait(daemon);
  daemon = null;
}

async function cookieOf(name) {
  if (!cookies[name]) {
    var res = await daemonReady.boundedRequest("login", 10000, {
      hostname: "127.0.0.1", port: port, path: "/auth/login", method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, pin: PIN }),
    });
    assert.equal(res.status, 200, res.body);
    cookies[name] = res.headers["set-cookie"][0].split(";")[0];
  }
  return cookies[name];
}

// A page's connection to a project, or null when it is refused. `seen` holds
// every message it received.
async function connect(name, slug) {
  var headers = name ? { Cookie: await cookieOf(name) } : {};
  var ws = new WebSocket("ws://127.0.0.1:" + port + "/p/" + slug + "/ws", { headers: headers });
  ws.seen = [];
  ws.on("message", function (data) { ws.seen.push(JSON.parse(String(data))); });
  return new Promise(function (resolve) {
    ws.once("open", function () { resolve(ws); });
    ws.once("error", function () { resolve(null); });
  });
}

async function until(read, what, ms) {
  var deadline = Date.now() + (ms || 15000);
  while (Date.now() < deadline) {
    var value = read();
    if (value) return value;
    await new Promise(function (resolve) { setTimeout(resolve, 50); });
  }
  assert.fail("not seen: " + what + "\n" + log.getLog());
}

// Sends one message from a page of `name` on `slug` and returns the answer.
async function ask(name, slug, message, during) {
  var ws = await connect(name, slug);
  assert.ok(ws, "connected to " + slug);
  try {
    var type = { create_worktree: "create_worktree_result", reorder_projects: "reorder_projects_result" }[message.type] || "add_project_result";
    ws.send(JSON.stringify(message));
    if (during) await during();
    return await until(function () { return ws.seen.find(function (m) { return m.type === type; }); }, type);
  } finally {
    ws.terminate();
  }
}

async function titlesSeen(name, slug) {
  var ws = await connect(name, slug);
  assert.ok(ws, "connected to " + slug);
  try {
    var list = await until(function () { return ws.seen.find(function (m) { return m.type === "session_list"; }); }, "session_list");
    return list.sessions.map(function (s) { return s.title; }).sort();
  } finally {
    ws.terminate();
  }
}

// The client's own limit is short for a console on a busy host.
function socket(message) { return sendIPCCommand(socketFile, message, 60000); }
async function opens(name, slug) {
  var ws = await connect(name, slug);
  if (ws) ws.terminate();
  return !!ws;
}
function registered(dir) { return readConfig().projects.some(function (p) { return p.path === dir; }); }
function linesWith() {
  var parts = Array.prototype.slice.call(arguments);
  return log.getLog().split("\n").filter(function (line) {
    return parts.every(function (part) { return line.indexOf(part) !== -1; });
  });
}

test.before(async function () {
  ["alice", "bob", "root"].forEach(function (name) {
    ids[name] = users.createUser({ username: name, pin: PIN, role: name === "root" ? "admin" : "user" }).user.id;
  });
  fs.writeFileSync(path.join(home.home, "ssh"),
    "#!/bin/sh\nfor last; do :; done\nwhile [ -f '" + holdFile + "' ]; do sleep 0.1; done\ncd '" + remotes + "' && exec sh -c \"$last\"\n",
    { mode: 0o700 });
  ["by_clone.git", "late-clone.git", "plain-clone.git", "same-clone.git", "named.git", "for-worktree.git"].forEach(function (name) { makeRepo(path.join(remotes, "r", name)); });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(at("lobby"), { recursive: true });
  makeRepo(at("repo"));
  addWorktree(at("repo"), "boot");
  addWorktree(at("repo"), "shared");
  addWorktree(at("repo"), "both");
  makeRepo(at("dropped"));
  addWorktree(at("dropped"), "dropped-wt");
  var owned = [made("acme-secret"), at("by-path"), made("by-clone"), at("by-socket"), at("repo-made"), at("repo-boot"), at("repo-later")];
  var projects = [entry(at("lobby"), "lobby", "bob"), entry(at("repo"), "repo", "bob"), entry(at("dropped"), "dropped", "alice")];
  owned.forEach(function (dir) {
    fs.mkdirSync(dir, { recursive: true });
    projects.push(entry(dir, path.basename(dir), "alice"));
    store(dir, path.basename(dir), "alice");
  });
  [at("twin-a"), at("twin_a")].forEach(function (dir) {
    fs.mkdirSync(dir);
    projects.push(entry(dir, path.basename(dir), "alice"));
  });
  store(at("repo/both"), "both-alice", "alice");
  store(at("repo/both"), "both-bob", "bob");
  writeConfig(projects);
  await start();
});

test.after(async function () {
  await stop();
  fs.rmSync(home.home, { recursive: true, force: true });
});

// --- a name that a project has now ---

var WAYS = [
  {
    way: "made in the page",
    run: function () { return ask("bob", "lobby", { type: "create_project", name: "acme_secret" }); },
    dir: made("acme_secret"), noFolder: true,
  },
  {
    way: "added by path",
    run: function () {
      fs.mkdirSync(at("by_path"));
      return ask("bob", "lobby", { type: "add_project", path: at("by_path") });
    },
    dir: at("by_path"),
  },
  {
    way: "cloned",
    run: function () { return ask("bob", "lobby", { type: "clone_project", url: "git@example.invalid:r/by_clone.git" }); },
    dir: made("by_clone"), noFolder: true,
  },
  {
    way: "added by path while it was being cloned",
    run: async function () {
      fs.writeFileSync(holdFile, "");
      return ask("bob", "lobby", { type: "clone_project", url: "git@example.invalid:r/late-clone.git" }, async function () {
        await until(function () { return fs.existsSync(made("late-clone")); }, "the clone's folder");
        fs.mkdirSync(made("late_clone"));
        assert.equal((await socket({ cmd: "add_project", path: made("late_clone") })).ok, true);
        fs.unlinkSync(holdFile);
      });
    },
    dir: made("late-clone"), noFolder: true,
  },
  {
    way: "a worktree made in the app",
    run: function () {
      return ask("bob", "repo", { type: "create_worktree", branch: "made", dirName: "made", baseBranch: "main" });
    },
    dir: at("repo/made"), noFolder: true,
  },
  {
    way: "the socket's add_project",
    run: function () {
      fs.mkdirSync(at("by_socket"));
      return socket({ cmd: "add_project", path: at("by_socket") });
    },
    dir: at("by_socket"),
  },
];

WAYS.forEach(function (row) {
  test("a path with the stored name of another project is refused: " + row.way, async function () {
    var answer = await row.run();
    assert.equal(answer.ok, false, JSON.stringify(answer));
    assert.equal(answer.error, TAKEN);
    assert.equal(registered(row.dir), false);
    if (row.noFolder) assert.equal(fs.existsSync(row.dir), false);
  });
});

test("nothing of the other project's stored session reaches the person who was refused", async function () {
  var ws = await connect("bob", "acme_secret");
  assert.equal(ws, null, "there is no such project");
  var titles = await titlesSeen("bob", "lobby");
  assert.equal(titles.indexOf("title of acme-secret"), -1, titles.join());
});

// A search that is over has registered the worktrees it saw, so each new
// worktree that appears proves one more search. No wait has a fixed length.
test("a worktree with the stored name of a project is left out by the search, at the start and later, and named once", async function () {
  addWorktree(at("repo"), "later");
  for (var next of ["other", "another"]) {
    addWorktree(at("repo"), next);
    await until(function () { return linesWith("repo--" + next).length; }, "a later search", 90000);
  }
  for (var name of ["boot", "later"]) {
    assert.equal(await connect("root", "repo--" + name), null, name);
    assert.equal(linesWith("Left out worktree", at("repo/" + name)).length, 1, name);
  }
});

// --- the path of a worktree that is running ---

var clonedSlug = null;
var WORKTREE_PATHS = [
  { of: "a project in the config", dir: function () { return at("repo/shared"); }, from: "bob-lobby" },
  {
    of: "a cloned project, before a restart",
    make: async function () {
      var cloned = await ask("bob", "lobby", { type: "clone_project", url: "git@example.invalid:r/for-worktree.git" });
      assert.equal(cloned.ok, true, JSON.stringify(cloned));
      clonedSlug = cloned.slug;
      var wt = await ask("root", clonedSlug, { type: "create_worktree", branch: "side", dirName: "side", baseBranch: "main" });
      assert.equal(wt.ok, true, JSON.stringify(wt));
    },
    dir: function () { return made("for-worktree/side"); },
  },
];

WORKTREE_PATHS.forEach(function (row) {
  // The other person first: once the owner has added the path it is in the config.
  test("a running worktree of " + row.of + ": another person cannot add its path", async function () {
    if (row.make) await row.make();
    var answer = await ask("alice", "acme-secret", { type: "add_project", path: row.dir() });
    assert.equal(answer.error, ADMIN_CAN, JSON.stringify(answer));
    assert.equal(registered(row.dir()), false);
  });

  test("a running worktree of " + row.of + ": the project's owner adds its path", async function () {
    var answer = await ask("bob", "lobby", { type: "add_project", path: row.dir() });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    // The config is written after the answer.
    await until(function () { return registered(row.dir()); }, "the project in the config");
  });
});

// --- stored sessions under a name no project has ---

var LEFT = [
  { left: "another person's", dir: "gone-other", owners: ["alice"] },
  { left: "several people's", dir: "gone-mixed", owners: ["bob", "alice"] },
  { left: "nobody's", dir: "gone-none", owners: [null] },
  { left: "unreadable in the first line", dir: "gone-bad", owners: ["bob"], firstLine: "{not json" },
  { left: "another person's, under another path with the name", dir: "gone-name", added: "gone_name", owners: ["alice"] },
];

LEFT.forEach(function (row) {
  test("stored sessions that are " + row.left + ": an administrator can add the path, an ordinary person cannot", async function () {
    var dir = at(row.added || row.dir);
    fs.mkdirSync(dir);
    row.owners.forEach(function (owner, i) { store(at(row.dir), row.dir + i, owner, row.firstLine); });
    var answer = await ask("bob", "lobby", { type: "add_project", path: dir });
    assert.equal(answer.error, ADMIN_CAN, JSON.stringify(answer));
    assert.equal(registered(dir), false);
    assert.equal((await ask("root", "lobby", { type: "add_project", path: dir })).ok, true);
    assert.equal(linesWith("sessions of an earlier project", dir).length, 1);
  });
});

test("another person's stored sessions: a project made under the name is refused and no folder is left", async function () {
  store(made("old-made"), "old-made", "alice");
  var answer = await ask("bob", "lobby", { type: "create_project", name: "old-made" });
  assert.equal(answer.error, ADMIN_CAN, JSON.stringify(answer));
  assert.equal(fs.existsSync(made("old-made")), false);
});

test("another person's stored sessions: the socket adds the path", async function () {
  fs.mkdirSync(at("gone-socket"));
  store(at("gone-socket"), "gone-socket", "alice");
  assert.equal((await socket({ cmd: "add_project", path: at("gone-socket") })).ok, true);
});

test("a session whose first line is very long counts as its owner's", async function () {
  fs.mkdirSync(at("long"));
  store(at("long"), "long-1", "bob", JSON.stringify({
    type: "meta", cliSessionId: "long-1", title: "t".repeat(300000), createdAt: 1, ownerId: ids.bob,
  }));
  var answer = await ask("bob", "lobby", { type: "add_project", path: at("long") });
  assert.equal(answer.ok, true, JSON.stringify(answer));
});

test("a person's own stored sessions come back when they add the path again", async function () {
  fs.mkdirSync(at("mine"));
  store(at("mine"), "mine-1", "bob");
  store(at("mine"), "mine-2", "bob");
  var answer = await ask("bob", "lobby", { type: "add_project", path: at("mine") });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(await titlesSeen("bob", answer.slug), ["title of mine-1", "title of mine-2"]);
});

// --- what works as before ---

var HELD = [
  {
    held: "a second project with another name",
    run: function () {
      fs.mkdirSync(at("second"));
      return ask("bob", "lobby", { type: "add_project", path: at("second") });
    },
  },
  {
    held: "the same path again while it is registered",
    run: function () { return ask("bob", "lobby", { type: "add_project", path: at("lobby") }); },
    existing: true,
  },
  {
    held: "a clone",
    run: function () { return ask("bob", "lobby", { type: "clone_project", url: "git@example.invalid:r/plain-clone.git" }); },
  },
  {
    held: "a worktree inside a project",
    run: function () {
      return ask("bob", "repo", { type: "create_worktree", branch: "plain", dirName: "plain", baseBranch: "main" });
    },
  },
];

HELD.forEach(function (row) {
  test("works as before: " + row.held, async function () {
    var answer = await row.run();
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(!!answer.existing, !!row.existing);
  });
});

// The clone's path is added while the transport is held.
var MEANWHILE = [
  { clone: "succeeds", repo: "same-clone" },
  { clone: "fails", repo: "no-such-clone" },
];

MEANWHILE.forEach(function (row) {
  test("a path added while it was being cloned stays as it is when the clone " + row.clone, async function () {
    var dir = made(row.repo);
    var added;
    fs.writeFileSync(holdFile, "");
    var answer = await ask("bob", "lobby", { type: "clone_project", url: "git@example.invalid:r/" + row.repo + ".git" }, async function () {
      await until(function () { return fs.existsSync(dir); }, "the clone's folder");
      added = await ask("alice", "acme-secret", { type: "add_project", path: dir });
      fs.unlinkSync(holdFile);
    });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal(answer.error, TAKEN, JSON.stringify(answer));
    assert.equal(fs.existsSync(dir), true);
    await until(function () { return registered(dir); }, "the project in the config");
    assert.deepEqual(readConfig().projects.filter(function (p) { return p.path === dir; }).map(function (p) { return p.ownerId; }), [ids.alice]);
    assert.equal(await opens("alice", added.slug), true);
  });
});

test("a short name taken while a clone ran stays with the project that took it", async function () {
  var other = at("other/named");
  fs.mkdirSync(other, { recursive: true });
  var added;
  fs.writeFileSync(holdFile, "");
  var cloned = await ask("bob", "lobby", { type: "clone_project", url: "git@example.invalid:r/named.git" }, async function () {
    await until(function () { return fs.existsSync(made("named")); }, "the clone's folder");
    added = await ask("alice", "acme-secret", { type: "add_project", path: other });
    fs.unlinkSync(holdFile);
  });
  assert.equal(cloned.ok, true, JSON.stringify(cloned));
  assert.notEqual(cloned.slug, added.slug);
  await until(function () { return registered(made("named")) && registered(other); }, "both projects in the config");
  var order = readConfig().projects.map(function (p) { return p.slug; }).reverse();
  assert.equal((await ask("bob", "lobby", { type: "reorder_projects", slugs: order })).ok, true);
  await until(function () { return readConfig().projects[0].slug === order[0]; }, "the new order in the config");
  assert.equal(registered(made("named")) && registered(other), true);
  assert.deepEqual([await opens("bob", cloned.slug), await opens("bob", added.slug)], [true, false]);
  assert.deepEqual([await opens("alice", added.slug), await opens("alice", cloned.slug)], [true, false]);
});

test("a project removed over the socket leaves none of its worktrees running", async function () {
  async function running() {
    return (await socket({ cmd: "get_status" })).projects.map(function (p) { return p.slug; })
      .filter(function (slug) { return slug.indexOf("dropped") === 0; });
  }
  assert.deepEqual(await running(), ["dropped", "dropped--dropped-wt"]);
  assert.equal((await socket({ cmd: "remove_project", path: at("dropped") })).ok, true);
  assert.deepEqual(await running(), []);
});

test("a user file that cannot be read during a search leaves a new worktree out until the file is whole", async function () {
  var kept = fs.readFileSync(usersFile, "utf8");
  fs.writeFileSync(usersFile, "{", { mode: 0o600 });
  try {
    addWorktree(at("repo"), "unread");
    await until(function () { return linesWith("Left out worktree", at("repo/unread"), "could not be checked").length; }, "a search", 90000);
    assert.equal(daemon.exitCode, null);
  } finally {
    fs.writeFileSync(usersFile, kept, { mode: 0o600 });
  }
  await until(function () { return linesWith("added worktree", "repo--unread").length; }, "the next search", 90000);
  assert.equal(await opens("bob", "repo--unread"), true);
});

test("after a restart a worktree with sessions of two people is there with all of them, and a shared name is logged once", async function () {
  await stop();
  await start();
  assert.equal(registered(at("repo/both")), false, "found by the search, not listed in the config");
  assert.deepEqual(await titlesSeen("bob", "repo--both"), ["title of both-alice", "title of both-bob"]);
  assert.equal(linesWith("one stored name", at("twin-a"), at("twin_a")).length, 1);
  assert.ok(await connect("alice", "twin-a"));
  assert.ok(await connect("alice", "twin_a"));
  assert.equal(await connect("root", "repo--made"), null);
});

test("stored sessions that cannot be listed are not the person's own", async function () {
  fs.mkdirSync(at("odd"));
  fs.writeFileSync(path.join(home.consoleDir, "sessions", encodeCwd(at("odd"))), "a file where the folder belongs");
  var answer = await ask("bob", "lobby", { type: "add_project", path: at("odd") });
  assert.equal(answer.error, ADMIN_CAN, JSON.stringify(answer));
  assert.equal(registered(at("odd")), false);
});

test("a project or worktree whose path is too long to be stored is left out, and everything else starts", async function () {
  // Three names of 100: too long to be stored however short the temp folder is.
  var deep = path.join("d".repeat(100), "e".repeat(100), "f".repeat(100));
  var worktree = at(path.join("repo", deep, "deepest"));
  var project = at(path.join(deep, "configured"));
  fs.mkdirSync(project, { recursive: true });
  var kept = readConfig().projects;
  addWorktree(at("repo"), path.join(deep, "deepest"));
  try {
    await stop();
    writeConfig([entry(project, "configured", "bob")].concat(kept));
    await start();
    addWorktree(at("repo"), "after-deep");
    await until(function () { return linesWith("added worktree", "repo--after-deep").length; }, "a later search", 90000);
    assert.equal(linesWith("cannot be registered", worktree).length > 0, true);
    assert.equal(linesWith("Left out " + worktree + ",").length, 1);
    assert.equal(linesWith("Left out " + project + ",").length, 1);
    assert.equal(registered(project), true);
    assert.deepEqual([await opens("bob", "lobby"), await opens("bob", "repo--shared")], [true, true]);
  } finally {
    git(at("repo"), ["worktree", "remove", "--force", worktree]);
  }
});

// --- consoles on which no stored session can be another person's ---

// Someone signs in on each; a session without an owner is shown to an
// administrator only, so the list is read where the one user is one.
var ALONE = [
  { console: "with one user", name: "solo", role: "user", multiUser: true },
  { console: "with one user who is an administrator", name: "boss", role: "admin", multiUser: true, listed: true },
  { console: "without accounts", name: "owner", role: "admin", multiUser: false, listed: true },
];

ALONE.forEach(function (row) {
  test("a console " + row.console + " gets stored sessions without an owner back", async function () {
    await stop();
    var kept = fs.readFileSync(usersFile, "utf8");
    var one = Object.assign({}, JSON.parse(kept).users[0], { username: row.name, role: row.role });
    var dir = at("alone-" + row.name);
    fs.mkdirSync(dir);
    function accounts(multiUser) {
      fs.writeFileSync(usersFile, JSON.stringify({ multiUser: multiUser, users: [one], invites: [] }), { mode: 0o600 });
    }
    accounts(true);
    try {
      store(dir, "old-1", null);
      writeConfig([{ path: at("lobby"), slug: "lobby", addedAt: 1, visibility: "public" },
        { path: dir, slug: "alone", addedAt: 1, visibility: "public" }]);
      await start();
      // A start turns accounts on, and signing in needs them: they are turned off after both.
      if (!row.multiUser) {
        await cookieOf(row.name);
        accounts(false);
      }
      assert.equal((await socket({ cmd: "remove_project", path: dir })).ok, true);
      var answer = await ask(row.name, "lobby", { type: "add_project", path: dir });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      if (row.listed) assert.deepEqual(await titlesSeen(row.name, answer.slug), ["title of old-1"]);
      assert.equal(JSON.parse(fs.readFileSync(usersFile, "utf8")).multiUser, row.multiUser);
    } finally {
      await stop();
      fs.writeFileSync(usersFile, kept, { mode: 0o600 });
    }
  });
});
