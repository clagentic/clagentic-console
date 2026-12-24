"use strict";
// Which account Clagentic: Lite is started as for a project, on a real daemon
// with a real second Linux account and a stand-in for clagentic-lite that writes
// down the account it runs as. Needs root and an account to run as, named by
// CLAGENTIC_CONSOLE_TEST_ACCOUNT (CI sets both up). Without the variable the
// rows are skipped. CLAGENTIC_CONSOLE_TEST_LITE may name a clagentic-lite
// checkout; without it the row that uses the real program is skipped.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var WebSocket = require("ws");
var daemonReady = require("./helpers/daemon-readiness");
var { writeMarker } = require("../lib/console-home-migrate");

var ACCOUNT = process.env.CLAGENTIC_CONSOLE_TEST_ACCOUNT;
var SKIP = ACCOUNT ? false : "needs root and a second account, named by CLAGENTIC_CONSOLE_TEST_ACCOUNT";
// An account every Linux has, for the people who are not a project's owner, so
// that a run as the asker differs from a run as the owner.
var OTHER = "daemon";
var REAL_LITE = process.env.CLAGENTIC_CONSOLE_TEST_LITE;
var PIN = "135790";

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "os-users-lite-"));
fs.chmodSync(SANDBOX, 0o755);

function folder(parts, mode) {
  var dir = path.join.apply(path, [SANDBOX].concat(parts));
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, mode === undefined ? 0o755 : mode);
  return dir;
}

function idOf(account, flag) {
  return Number(childProcess.execFileSync("id", [flag || "-u", account], { encoding: "utf8" }).trim());
}

function give(target, account) {
  childProcess.execFileSync("chown", ["-R", idOf(account) + ":" + idOf(account, "-g"), target]);
}

function script(file, body) {
  fs.writeFileSync(file, "#!/bin/sh\n" + body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

// Appends "<verb> <folder> <uid> <program>" to the record. A folder that holds
// `.wait` holds the run until the test lets it go.
function liteStandIn(file, record, go) {
  script(file, [
    "echo \"$1 $2 $(id -u) $0\" >> '" + record + "'",
    "[ -e \"$2/.wait\" ] && while [ ! -e '" + go + "' ]; do sleep 0.1; done",
    "if [ \"$1\" = enroll ]; then",
    "  mkdir -p \"$2/.clagentic/lite\" && touch \"$2/.clagentic/lite/audit.db\" || exit 1",
    "  printf 'managed-by: clagentic\\n' 2>/dev/null > \"$2/CLAUDE.md\" || { echo 'cannot write the notice' >&2; exit 1; }",
    "else",
    "  rm -f \"$2/CLAUDE.md\" \"$2/.claude/settings.json\" || exit 1",
    "fi",
    "",
  ].join("\n"));
}

// What the daemon finds first on its PATH: the stand-in for Lite, and programs
// that keep a test daemon from changing the host's accounts or ACLs.
function standIns(name, home, record, go) {
  var bin = folder([name, "bin"]);
  liteStandIn(path.join(bin, "clagentic-lite"), record, go);
  ["setfacl", "su", "loginctl"].forEach(function (n) { script(path.join(bin, n), "exit 0\n"); });
  script(path.join(bin, "useradd"), "exit 1\n");
  var real = function (n) { return childProcess.execFileSync("sh", ["-c", "command -v " + n], { encoding: "utf8" }).trim(); };
  var line = [ACCOUNT, "x", idOf(ACCOUNT), idOf(ACCOUNT, "-g"), "", home, "/bin/sh"].join(":");
  script(path.join(bin, "getent"), "if [ \"$2\" = '" + ACCOUNT + "' ]; then echo '" + line + "'; else exec " + real("getent") + " \"$@\"; fi\n");
  script(path.join(bin, "git"), "if [ \"$1\" = clone ]; then exit 0; fi\nexec " + real("git") + " \"$@\"\n");
  return bin;
}

function pinHash(pin) {
  var salt = crypto.randomBytes(16).toString("hex");
  return "scrypt:" + salt + ":" + crypto.scryptSync(pin, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
}

function person(id, role, linuxUser) {
  return { id: id, username: id, displayName: id, role: role, linuxUser: linuxUser, pinHash: pinHash(PIN), createdAt: 1, permissions: { projectSettings: true, createProject: true } };
}

var PEOPLE = [
  person("own", "user", null),
  person("adm", "admin", OTHER),
  person("mem", "user", OTHER),
  person("unmapped", "user", null),
  person("gone", "user", "no-such-account-x"),
];

function until(what, predicate) {
  return new Promise(function (resolve, reject) {
    var end = Date.now() + 15000;
    (function poll() {
      var got = predicate();
      if (got) return resolve(got);
      if (Date.now() > end) return reject(new Error("never happened: " + what));
      setTimeout(poll, 50);
    })();
  });
}

// A console of its own: its folders, its projects and its daemon.
async function startConsole(name, osUsersMode, projects) {
  var root = folder([name]);
  var home = folder([name, "owner-home"]);
  var made = folder([name, "projects"], 0o755);
  var record = path.join(root, "runs");
  var go = path.join(root, "go");
  fs.writeFileSync(record, "");
  fs.chmodSync(record, 0o666);
  give(home, ACCOUNT);
  var bin = standIns(name, home, record, go);
  var consoleHome = folder([name, "console-home"]);
  var data = folder([name, "console-home", "console"], 0o700);
  folder([name, "console-home", "lite"]);
  writeMarker(data);
  PEOPLE[0].linuxUser = ACCOUNT;
  fs.writeFileSync(path.join(data, "users.json"), JSON.stringify({ multiUser: true, users: PEOPLE, invites: [], smtp: null }), { mode: 0o600 });

  var entries = projects.map(function (p) {
    var dir = folder([name, "owner-home", p.slug]);
    childProcess.execFileSync("git", ["init", "-q", dir]);
    if (p.wait) fs.writeFileSync(path.join(dir, ".wait"), "");
    give(dir, ACCOUNT);
    if (p.before) p.before(dir);
    var entry = { path: dir, slug: p.slug, addedAt: 1, visibility: p.visibility || "private" };
    if (p.ownerId !== null) entry.ownerId = p.ownerId || "own";
    if (p.allowedUsers) entry.allowedUsers = p.allowedUsers;
    return entry;
  });

  var env = Object.assign({}, process.env, {
    CLAGENTIC_CONSOLE_HOME: consoleHome,
    CLAGENTIC_CONSOLE_CONFIG: path.join(data, "daemon.json"),
    CLAGENTIC_CONSOLE_TEST_PROJECTS: made,
    HOME: consoleHome,
    USERPROFILE: consoleHome,
    PATH: bin + path.delimiter + process.env.PATH,
  });
  delete env.SUDO_USER;
  delete env.CLAGENTIC_LITE_HOME;

  var daemon = null;
  var log = null;
  var port = await daemonReady.startOnFreePort(function (p) {
    fs.writeFileSync(path.join(data, "daemon.json"), JSON.stringify({
      port: p, host: "127.0.0.1", tls: false, osUsers: osUsersMode, liteAutoEnroll: true, projects: entries,
    }), { mode: 0o600 });
    daemon = childProcess.spawn(process.execPath,
      ["--require", path.join(__dirname, "helpers", "sandboxed-system-folders.js"), path.join(__dirname, "..", "lib", "daemon.js")],
      { env: env, stdio: ["ignore", "pipe", "pipe"] });
    log = daemonReady.captureLog(daemon, { tagStderr: true });
    return daemonReady.waitForDaemonListening(daemon, log.getLog, 20000).then(function () { return p; });
  }, function () { return daemon; }, 3);

  var cookies = {};
  async function cookie(who) {
    if (cookies[who]) return cookies[who];
    var res = await daemonReady.boundedRequest("sign in " + who, 10000, {
      hostname: "127.0.0.1", port: port, path: "/auth/login", method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: who, pin: PIN }),
    });
    assert.equal(res.status, 200, res.body);
    cookies[who] = String(res.headers["set-cookie"][0]).split(";")[0];
    return cookies[who];
  }

  // One message on a connection of its own, and the first answer of type `want`.
  async function ask(who, slug, msg, want) {
    var ws = new WebSocket("ws://127.0.0.1:" + port + "/p/" + slug + "/ws", { headers: { Cookie: await cookie(who) } });
    try {
      return await new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error("no " + want + " for " + who + " on " + slug)); }, 10000);
        ws.on("error", reject);
        ws.on("open", function () { ws.send(JSON.stringify(msg)); });
        ws.on("message", function (raw) {
          var got = JSON.parse(raw);
          if (got.type !== want) return;
          clearTimeout(timer);
          resolve(got);
        });
      });
    } finally {
      ws.terminate();
    }
  }

  function runs(dir) {
    return fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map(function (l) {
      var f = l.split(" ");
      return { verb: f[0], dir: f[1], uid: Number(f[2]), program: f[3] };
    }).filter(function (r) { return !dir || r.dir === dir; });
  }

  return {
    home: home, made: made, bin: bin, record: record, ask: ask, runs: runs,
    dir: function (slug) { return path.join(home, slug); },
    log: function () { return log.getLog(); },
    release: function () { fs.writeFileSync(go, ""); },
    setVisibility: async function (slug, visibility) {
      var res = await daemonReady.boundedRequest("set visibility", 10000, {
        hostname: "127.0.0.1", port: port, path: "/api/admin/projects/" + slug + "/visibility", method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: await cookie("adm") }, body: JSON.stringify({ visibility: visibility }),
      });
      assert.equal(res.status, 200, res.body);
    },
    stop: function () { return daemonReady.killAndWait(daemon); },
  };
}

// The checkout in the owner's own Lite folder, with its program on their path.
function installRealLite(home) {
  var folderOfLite = path.join(home, ".clagentic", "lite");
  fs.cpSync(REAL_LITE, folderOfLite, {
    recursive: true,
    filter: function (from) { return !/(^|\/)(\.git|node_modules|__pycache__)$/.test(from); },
  });
  var own = path.join(home, ".local", "bin", "clagentic-lite");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.symlinkSync(path.join(folderOfLite, "bin", "clagentic-lite"), own);
  childProcess.execFileSync("chown", ["-R", "-h", idOf(ACCOUNT) + ":" + idOf(ACCOUNT, "-g"), home + "/.clagentic", home + "/.local"]);
  return own;
}

function rootOwnedEntries(dir) {
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), "managed-by: clagentic\n");
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "managed-by: clagentic\n");
  fs.mkdirSync(path.join(dir, ".clagentic", "lite"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".clagentic", "lite", "audit.db"), "");
}

var PROJECTS = [
  // Held until `later` has been made public, so that `later` is shared by the
  // time its turn comes.
  { slug: "mine", wait: true },
  { slug: "open", visibility: "public" },
  { slug: "team", allowedUsers: ["mem"] },
  { slug: "ownerless", ownerId: null },
  { slug: "norecord", ownerId: "nobody-by-this-id" },
  { slug: "unmapped", ownerId: "unmapped" },
  { slug: "accountgone", ownerId: "gone" },
  { slug: "earlier", before: rootOwnedEntries },
  { slug: "later" },
  { slug: "real", visibility: "public" },
  { slug: "real-earlier", visibility: "public" },
  { slug: "last" },
];

// Projects the console starts nothing for by itself, and what its log says.
var LEFT_OUT = [
  { name: "a public project", slug: "open", why: /is shared/ },
  { name: "a project that names another person", slug: "team", why: /is shared/ },
  { name: "a project that is shared before its turn", slug: "later", why: /is shared/ },
  { name: "a project without an owner", slug: "ownerless", why: /no owner/ },
  { name: "an owner without a record", slug: "norecord", why: /no user record/ },
  { name: "an owner without an account", slug: "unmapped", why: /No Linux account/ },
  { name: "an owner whose account is gone", slug: "accountgone", why: /no longer exists/ },
];

var NOBODY_TO_RUN_AS = [
  { slug: "ownerless", why: /no owner.*give it one/ },
  { slug: "norecord", why: /no user record/ },
  { slug: "unmapped", why: /No Linux account/ },
  { slug: "accountgone", why: /no longer exists/ },
];

var ENROLL = { type: "lite_enroll_project" };
var UNENROLL = { type: "lite_unenroll_project" };

test("os-users mode: who Clagentic: Lite runs as", { skip: SKIP, timeout: 120000 }, async function (t) {
  assert.equal(process.getuid(), 0, "these rows run as root");
  var c = await startConsole("osmode", true, PROJECTS);
  t.after(function () { c.release(); return c.stop(); });
  var owner = idOf(ACCOUNT);
  assert.notEqual(owner, idOf(OTHER), "the two accounts differ");

  function asOwner(runs, label) {
    assert.ok(runs.length, label + ": nothing was started");
    runs.forEach(function (r) { assert.equal(r.uid, owner, label + ": " + r.verb + " ran as uid " + r.uid); });
  }

  await t.test("the sweep at start enrols a private project as its owner", async function () {
    await until("the sweep reaches mine", function () { return c.runs(c.dir("mine")).length; });
    await c.setVisibility("later", "public");
    c.release();
    await until("the sweep ends", function () { return c.runs(c.dir("last")).length; });
    asOwner(c.runs(c.dir("mine")), "mine");
    asOwner(c.runs(c.dir("last")), "last");
  });

  for (var row of LEFT_OUT) {
    await t.test("nothing starts by itself for " + row.name, function () {
      assert.deepEqual(c.runs(c.dir(row.slug)), []);
      var lines = c.log().split("\n").filter(function (l) { return l.indexOf("left out " + c.dir(row.slug) + ":") !== -1; });
      assert.equal(lines.length, 1, "the log names it once");
      assert.match(lines[0], row.why);
    });
  }

  await t.test("a created project is enrolled as its owner", async function () {
    var res = await c.ask("own", "mine", { type: "create_project", name: "made" }, "add_project_result");
    assert.equal(res.ok, true, res.error);
    var dir = path.join(c.made, res.slug);
    await until("enrol of the created project", function () { return c.runs(dir).length; });
    asOwner(c.runs(dir), "created");
  });

  await t.test("a clone starts nothing, and an added project is enrolled as its owner", async function () {
    var clone = await c.ask("own", "mine", { type: "clone_project", url: "https://example.invalid/cloned.git" }, "add_project_result");
    assert.equal(clone.ok, true, clone.error);
    var added = folder(["osmode", "owner-home", "added"]);
    childProcess.execFileSync("git", ["init", "-q", added]);
    give(added, ACCOUNT);
    var res = await c.ask("own", "mine", { type: "add_project", path: added }, "add_project_result");
    assert.equal(res.ok, true, res.error);
    await until("enrol of the added project", function () { return c.runs(added).length; });
    asOwner(c.runs(added), "added");
    assert.deepEqual(c.runs(path.join(c.made, clone.slug)), []);
  });

  await t.test("in a shared project the page is told first, and nothing starts", async function () {
    for (var who of ["own", "adm"]) {
      var res = await c.ask(who, "team", ENROLL, "lite_enroll_result");
      assert.equal(res.ok, false);
      assert.match(String(res.confirm), /writes into the project's folder with the owner's account.*other people can change/);
    }
    assert.deepEqual(c.runs(c.dir("team")), []);
  });

  for (var who of ["own", "adm"]) {
    await t.test("in a shared project " + who + " enrols and unenrols as the owner", async function () {
      var before = c.runs(c.dir("team")).length;
      var on = await c.ask(who, "team", Object.assign({ confirmed: true }, ENROLL), "lite_enroll_result");
      assert.equal(on.ok, true, on.error);
      var off = await c.ask(who, "team", UNENROLL, "lite_unenroll_result");
      assert.equal(off.ok, true, off.error);
      var ran = c.runs(c.dir("team")).slice(before);
      assert.deepEqual(ran.map(function (r) { return r.verb; }), ["enroll", "unenroll"]);
      asOwner(ran, who);
      assert.equal(fs.existsSync(path.join(c.dir("team"), "CLAUDE.md")), false, "what enrol wrote is removed");
    });
  }

  await t.test("a member with the project-settings permission is told who can", async function () {
    var before = c.runs(c.dir("team")).length;
    var on = await c.ask("mem", "team", Object.assign({ confirmed: true }, ENROLL), "lite_enroll_result");
    var off = await c.ask("mem", "team", UNENROLL, "lite_unenroll_result");
    [on, off].forEach(function (res) {
      assert.equal(res.ok, false);
      assert.match(res.error, /owner or an administrator/);
    });
    assert.equal(c.runs(c.dir("team")).length, before);
  });

  for (var none of NOBODY_TO_RUN_AS) {
    await t.test("asked in the page for " + none.slug + ": nothing starts and the reason is told", async function () {
      var on = await c.ask("adm", none.slug, Object.assign({ confirmed: true }, ENROLL), "lite_enroll_result");
      var off = await c.ask("adm", none.slug, UNENROLL, "lite_unenroll_result");
      [on, off].forEach(function (res) {
        assert.equal(res.ok, false);
        assert.match(res.error, none.why);
      });
      assert.deepEqual(c.runs(c.dir(none.slug)), []);
    });
  }

  await t.test("entries of another account are named with the remedy, and left as they are", async function () {
    var dir = c.dir("earlier");
    function told(res) {
      assert.equal(res.ok, false);
      assert.match(res.error, /Permission denied/, "Lite's own words are told");
      assert.match(res.error, /belong to another account: .*\.claude\/settings\.json/);
      assert.match(res.error, /administrator can hand them to the project's owner/);
    }
    told(await c.ask("own", "earlier", ENROLL, "lite_enroll_result"));
    assert.equal(fs.statSync(path.join(dir, "CLAUDE.md")).uid, 0);
    told(await c.ask("own", "earlier", UNENROLL, "lite_unenroll_result"));
    asOwner(c.runs(dir), "earlier");
    assert.equal(fs.statSync(path.join(dir, ".claude", "settings.json")).uid, 0);
  });

  await t.test("a real Lite enrols and unenrols as the owner", { skip: !REAL_LITE && "names no clagentic-lite checkout" }, async function (st) {
    var own = installRealLite(c.home);
    st.after(function () { fs.unlinkSync(own); });

    var dir = c.dir("real");
    var on = await c.ask("own", "real", Object.assign({ confirmed: true }, ENROLL), "lite_enroll_result");
    assert.equal(on.ok, true, on.error);
    var written = ["CLAUDE.md", ".claude/settings.json", ".git/hooks/pre-commit", ".git/hooks/pre-push", ".clagentic/lite/audit.db"];
    written.forEach(function (rel) { assert.equal(fs.lstatSync(path.join(dir, rel)).uid, owner, rel); });
    var off = await c.ask("adm", "real", UNENROLL, "lite_unenroll_result");
    assert.equal(off.ok, true, off.error);
    written.slice(0, 4).forEach(function (rel) { assert.equal(fs.existsSync(path.join(dir, rel)), false, rel); });

    // An enrollment that another account made.
    var earlier = c.dir("real-earlier");
    var consoleHome = folder(["osmode", "console-account"], 0o700);
    childProcess.execFileSync(path.join(c.home, ".clagentic", "lite", "bin", "clagentic-lite"), ["enroll", earlier], {
      env: { PATH: process.env.PATH, HOME: consoleHome, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
      cwd: "/", stdio: "pipe",
    });
    var again = await c.ask("own", "real-earlier", UNENROLL, "lite_unenroll_result");
    assert.equal(again.ok, false);
    assert.match(again.error, /belong to another account: .*\.claude\/settings\.json/);
    assert.equal(fs.lstatSync(path.join(earlier, ".claude", "settings.json")).uid, 0);
  });

  // The console's own Lite is in a home the owner's account cannot enter.
  await t.test("the owner's own Lite runs when the console's cannot, and none is told", async function (st) {
    var own = path.join(c.home, ".local", "bin", "clagentic-lite");
    fs.mkdirSync(path.dirname(own), { recursive: true });
    liteStandIn(own, c.record, path.join(SANDBOX, "osmode", "go"));
    give(path.join(c.home, ".local"), ACCOUNT);
    fs.chmodSync(c.bin, 0o700);
    st.after(function () { fs.chmodSync(c.bin, 0o755); });

    var res = await c.ask("own", "mine", UNENROLL, "lite_unenroll_result");
    assert.equal(res.ok, true, res.error);
    var ran = c.runs(c.dir("mine")).pop();
    assert.equal(ran.program, own);
    assert.equal(ran.uid, owner);

    fs.unlinkSync(own);
    var before = c.runs().length;
    var none = await c.ask("own", "mine", ENROLL, "lite_enroll_result");
    assert.equal(none.ok, false);
    assert.match(none.error, new RegExp("Clagentic: Lite is not set up for the account " + ACCOUNT));
    assert.equal(c.runs().length, before);
  });
});

test("without os-users mode Clagentic: Lite runs as the console, as it did", { skip: SKIP, timeout: 60000 }, async function (t) {
  var c = await startConsole("plain", false, [{ slug: "mine" }, { slug: "open", visibility: "public" }]);
  t.after(function () { return c.stop(); });
  await until("the sweep ends", function () { return c.runs(c.dir("mine")).length && c.runs(c.dir("open")).length; });
  var created = await c.ask("adm", "mine", { type: "create_project", name: "made" }, "add_project_result");
  assert.equal(created.ok, true, created.error);
  var added = folder(["plain", "added"]);
  var res = await c.ask("adm", "mine", { type: "add_project", path: added }, "add_project_result");
  assert.equal(res.ok, true, res.error);
  await until("enrol of both", function () { return c.runs(added).length && c.runs(path.join(c.made, created.slug)).length; });
  assert.equal((await c.ask("mem", "open", ENROLL, "lite_enroll_result")).ok, true);
  assert.equal((await c.ask("mem", "open", UNENROLL, "lite_unenroll_result")).ok, true);
  c.runs().forEach(function (r) { assert.equal(r.uid, 0, r.verb + " " + r.dir); });
});

// Rows at the page's handler, for what no connection to a daemon can set up.
var HANDLER = [
  { name: "a connection without a user record starts nothing", user: undefined, record: { visibility: "private", ownerId: "own", allowedUsers: [] } },
  { name: "nothing starts while the project's access cannot be asked", user: { id: "own", role: "user" }, record: null },
];

for (var handlerRow of HANDLER) {
  test("os-users mode: " + handlerRow.name, { skip: SKIP }, async function () {
    var realExecFile = childProcess.execFile;
    var started = [];
    childProcess.execFile = function (command, args, options, done) { started.push(command); done(null, "", ""); };
    try {
      var replies = [];
      var lite = require("../lib/project-sessions-lite").attachLiteIntegration({
        cwd: SANDBOX, slug: "p", osUsers: true,
        sendTo: function (ws, msg) { replies.push(msg); },
        settingsGate: { refuse: function () { return false; } },
        projectAccess: { resolve: function () { return handlerRow.record; } },
        usersModule: { findUserById: function () { return { id: "own", linuxUser: ACCOUNT }; } },
        // A handler that asks for the connection's own account gets none.
        getOsUserInfoForWs: function () { return null; },
      });
      for (var verb of ["enroll", "unenroll"]) {
        lite.handleLiteMessage({ _clagenticUser: handlerRow.user }, { type: "lite_" + verb + "_project" });
      }
      await new Promise(function (resolve) { setImmediate(resolve); });
    } finally {
      childProcess.execFile = realExecFile;
    }
    assert.deepEqual(started, []);
    assert.deepEqual(replies.map(function (r) { return r.ok; }), [false, false]);
  });
}
