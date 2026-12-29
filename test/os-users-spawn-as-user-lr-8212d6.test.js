"use strict";
// Every process the daemon starts as another Linux account goes through one
// helper (lib/os-users.js asUser) and carries the account's uid, gid and
// supplementary groups and a minimal per-user environment; and an owner that is
// set but cannot be run as is refused with a named reason, never answered with
// the daemon account.
//
// One shared table. SPAWN_SITES holds one row per spawn site, each driven
// through its real entry point with child_process and node-pty captured at the
// module boundary (the fakes below answer getent and id from a synthetic
// account table). The caller shapes (an account with and without supplementary
// groups, setpriv missing, os-users off) run over every site row; the owner
// shapes (no record, unmapped, account gone, lookup error) run over every
// acquire site. No account here exists on the host.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var Module = require("module");
var EventEmitter = require("events");
var { PassThrough } = require("stream");
var childProcess = require("child_process");

var SENTINEL = "DAEMON_ONLY_SENTINEL";
process.env[SENTINEL] = "must-not-reach-a-child";
var REAL_PATH = process.env.PATH;

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "os-users-spawn-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
fs.mkdirSync(process.env.CLAGENTIC_CONSOLE_HOME, { recursive: true });
var PROJ = path.join(SANDBOX, "proj");
fs.mkdirSync(PROJ);
var BIN_WITH = path.join(SANDBOX, "bin-with");
var BIN_WITHOUT = path.join(SANDBOX, "bin-without");
fs.mkdirSync(BIN_WITH);
fs.mkdirSync(BIN_WITHOUT);
fs.writeFileSync(path.join(BIN_WITH, "setpriv"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
var CODEX_STAND_IN = path.join(SANDBOX, "codex");
fs.writeFileSync(CODEX_STAND_IN, "#!/bin/sh\necho 'codex-cli 0.162.1'\n", { mode: 0o755 });
process.env.CLAGENTIC_CONSOLE_CODEX_PATH = CODEX_STAND_IN;

// ---------------------------------------------------------------------------
// The module boundary: child_process and node-pty are replaced before any lib
// module loads, so every destructured reference is the recorder. Outside a
// world (W is null) they pass straight through to the real ones.
// ---------------------------------------------------------------------------

var real = { execFileSync: childProcess.execFileSync, execFile: childProcess.execFile, spawn: childProcess.spawn };
var W = null;

function newWorld(over) {
  return Object.assign({
    accounts: [], users: {}, calls: [], output: "{}", getentFailure: false, spawnExit: false,
    // The daemon's own supplementary groups: none unless a test says so, so no
    // result depends on the groups of whoever runs the suite.
    daemonGroups: [],
  }, over || {});
}

// A faked child has a made-up pid: ending "its" process group must not reach
// whatever group of the host happens to have that number.
var realKill = process.kill;
process.kill = function () { return W ? true : realKill.apply(process, arguments); };

var realGetgroups = process.getgroups;
process.getgroups = function () {
  return W ? W.daemonGroups.slice() : realGetgroups.apply(process, arguments);
};

function findAccount(key) {
  for (var i = 0; i < W.accounts.length; i++) {
    var a = W.accounts[i];
    if (a.name === key || String(a.uid) === String(key)) return a;
  }
  return null;
}

function statusError(status, text) {
  return Object.assign(new Error(text), { status: status });
}

// The answer to getent passwd / id -G, or undefined when the call is not one.
function lookup(cmd, args) {
  if (cmd === "getent" && args[0] === "passwd") {
    if (W.getentFailure) throw statusError(1, "getent: the name service is unavailable");
    var a = findAccount(args[1]);
    if (!a) throw statusError(2, "getent: no such key");
    return a.name + ":x:" + a.uid + ":" + a.gid + ":gecos:" + a.home + ":" + a.shell + "\n";
  }
  if (cmd === "id" && /^-[Gug]$/.test(String(args[0]))) {
    var b = findAccount(args[1]);
    if (!b) throw statusError(1, "id: no such user");
    if (args[0] === "-u") return b.uid + "\n";
    if (args[0] === "-g") return b.gid + "\n";
    return b.groups.join(" ") + "\n";
  }
  return undefined;
}

function isSetpriv(command) { return path.basename(String(command)) === "setpriv"; }

function record(command, args, options) {
  var call = { command: command, args: (args || []).slice(), options: options || {} };
  W.calls.push(call);
  return call;
}

function fakeExecFileSync(cmd, args, options) {
  if (!W) return real.execFileSync.apply(childProcess, arguments);
  var answered = lookup(cmd, args || []);
  if (answered !== undefined) return answered;
  if (cmd === CODEX_STAND_IN) return "codex-cli 0.162.1\n";
  record(cmd, args, options);
  if (W.stall && W.stall(cmd, args || [])) return stallSync(options);
  // A row that needs git's own behaviour runs it, as whoever runs the suite.
  if (W.realGit && cmd === "git") return real.execFileSync.apply(childProcess, arguments);
  // The process of an account that handles a loop's files is really run, as
  // whoever runs the suite: what it was to run as is read from the record.
  if (isFilesCall({ args: args || [] })) return runFilesCall(args, options);
  var failure = W.failOn ? W.failOn(args || []) : null;
  if (failure) throw failure;
  if (W.onRun) W.onRun(args || [], options || {});
  // A script of an account that a row wants really run, as whoever runs the suite.
  if (W.runScripts && cmd === process.execPath) {
    var plain = Object.assign({}, options);
    delete plain.uid;
    delete plain.gid;
    return real.execFileSync(cmd, args, plain);
  }
  // The config reads of a git call: nothing is set.
  if ((args || []).indexOf("config") !== -1) return "";
  var asAccount = cmd === process.execPath || isSetpriv(cmd) || (options && options.uid !== undefined);
  return asAccount ? W.output : "";
}

// loop-files.js is loaded only after the recorder is in place.
function isFilesCall(call) {
  var script = require("../lib/loop-files").SCRIPT;
  return !!script && call.args.indexOf(script) !== -1;
}

// `W.files`, when a row sets it, changes how that process behaves.
function runFilesCall(args, options) {
  var opts = Object.assign({}, options);
  delete opts.uid;
  delete opts.gid;
  var script = args[args.length - 1];
  if (W.files) return W.files(script, opts);
  return real.execFileSync(process.execPath, ["-e", script], opts);
}

function fakeChild() {
  var child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, new PassThrough()];
  child.pid = 4242;
  child.killed = false;
  child.kill = function () { child.killed = true; };
  return child;
}

// On Linux a terminal is started by a process of its own, which is told what to
// start over its channel. This one stands in for it: what it is told is the
// record, as what node-pty is handed is on the other platforms.
function fakeTerminalHost() {
  var host = fakeChild();
  host.connected = true;
  host.unref = function () {};
  host.send = function (message) {
    if (message.type === "open") record(message.file, message.args, message.options);
  };
  setImmediate(function () { host.emit("message", { type: "ready" }); });
  return host;
}

function fakeSpawn(cmd, args, options) {
  if (!W) return real.spawn.apply(childProcess, arguments);
  if (/terminal-host\.js$/.test(String(args && args[0]))) return fakeTerminalHost();
  record(cmd, args, options);
  var child = fakeChild();
  if (W.spawnExit) setImmediate(function () { child.emit("close", 0); });
  return child;
}

function fakeExecFile(cmd, args, options, cb) {
  if (!W) return real.execFile.apply(childProcess, arguments);
  record(cmd, args, options);
  if (W.stall && W.stall(cmd, args || [])) return stallLater(options, cb);
  setImmediate(function () { cb(null, W.output); });
  return fakeChild();
}

childProcess.execFileSync = fakeExecFileSync;
childProcess.spawn = fakeSpawn;
childProcess.execFile = fakeExecFile;

// Who a path belongs to and who the console is, when a world says so.
var realLstat = fs.lstatSync;
fs.lstatSync = function (p) {
  var st = realLstat.apply(fs, arguments);
  return W && W.owners && W.owners[p] ? Object.assign(st, W.owners[p]) : st;
};
var realGeteuid = process.geteuid;
process.geteuid = function () {
  return W && W.euid !== undefined ? W.euid : realGeteuid.apply(process);
};

var fakePty = {
  spawn: function (file, args, options) {
    record(file, args, options);
    return {
      pid: 4343,
      onData: function () {}, onExit: function () {},
      write: function () {}, resize: function () {}, kill: function () {},
    };
  },
};
var originalLoad = Module._load;
Module._load = function (request) {
  if (request === "@lydell/node-pty") return fakePty;
  return originalLoad.apply(this, arguments);
};

// The Codex adapter takes its app-server class when it is loaded: swap in a
// recorder before anything loads it, keeping the real class for the spawn row.
var codexAppServerModule = require("../lib/yoke/codex-app-server");
var RealCodexAppServer = codexAppServerModule.CodexAppServer;
var appServers = [];
function FakeAppServer(executablePath, opts) {
  this.opts = opts || {};
  this.started = false;
  this.proc = null;
  appServers.push(this);
}
FakeAppServer.prototype.start = function () { this.started = true; return Promise.resolve(); };
FakeAppServer.prototype.stop = function () { this.started = false; };
FakeAppServer.prototype.notify = function () {};
FakeAppServer.prototype.send = function (method) {
  if (method === "model/list") return Promise.resolve({ data: [{ model: "gpt-test", displayName: "gpt-test", isDefault: true }] });
  if (method === "skills/list") return Promise.resolve({ data: [] });
  return Promise.resolve({});
};
FakeAppServer.prototype.addEventHandler = function () { return {}; };
FakeAppServer.prototype.removeEventHandler = function () {};
FakeAppServer.prototype.updateHandlerThreadId = function () {};
codexAppServerModule.CodexAppServer = FakeAppServer;

var osUsers = require("../lib/os-users");
var usersModule = require("../lib/users");
usersModule.findUserById = function (id) { return W && W.users[id] ? W.users[id] : null; };
var yoke = require("../lib/yoke");

// ---------------------------------------------------------------------------
// Synthetic accounts and owner shapes
// ---------------------------------------------------------------------------

var GROUPED = { name: "clay-grouped", uid: 52001, gid: 52001, groups: [52001, 53001, 53002], home: "/home/clay-grouped", shell: "/bin/bash" };
var PLAIN = { name: "clay-plain", uid: 52002, gid: 52002, groups: [52002], home: "/home/clay-plain", shell: "/bin/bash" };

function extras(acct) {
  return acct.groups.filter(function (g) { return g !== acct.gid; });
}

function withPath(hasSetpriv, fn) {
  var saved = process.env.PATH;
  process.env.PATH = hasSetpriv ? BIN_WITH : BIN_WITHOUT;
  function restore() { process.env.PATH = saved; }
  var out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  return Promise.resolve(out).then(function (v) { restore(); return v; }, function (e) { restore(); throw e; });
}

function until(predicate, label, limitMs) {
  return new Promise(function (resolve, reject) {
    var started = Date.now();
    (function poll() {
      if (predicate()) return resolve();
      if (Date.now() - started > (limitMs || 3000)) return reject(new Error("timed out waiting for " + label));
      setTimeout(poll, 10);
    })();
  });
}

// ---------------------------------------------------------------------------
// What a spawned child must look like
// ---------------------------------------------------------------------------

var ENV_ALLOWED = new Set(["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "NODE_ENV", "TERM", "COLORFGBG", "XDG_RUNTIME_DIR", "NODE_OPTIONS"]);

// The call that started `want`, direct or through setpriv; the last one wins.
function callFor(calls, want) {
  var found = null;
  calls.forEach(function (c) {
    if (isSetpriv(c.command)) {
      var i = c.args.indexOf("--");
      if (i !== -1 && c.args[i + 1] === want) found = c;
    } else if (c.command === want) {
      found = c;
    }
  });
  return found;
}

// Everything that is wrong with `call` as a child of `acct`. Empty when right.
function problems(call, acct, extraEnv) {
  var out = [];
  if (!call) return ["nothing was started"];
  var o = call.options;
  if (extras(acct).length) {
    if (!isSetpriv(call.command)) out.push("the account's supplementary groups were not set");
    else {
      var a = call.args;
      if (a[0] !== "--reuid=" + acct.uid) out.push("reuid " + a[0]);
      if (a[1] !== "--regid=" + acct.gid) out.push("regid " + a[1]);
      if (a[2] !== "--groups=" + extras(acct).join(",")) out.push("groups " + a[2]);
    }
    if (o.uid !== undefined || o.gid !== undefined) out.push("uid/gid set on the wrapper as well");
  } else {
    if (o.uid !== acct.uid || o.gid !== acct.gid) out.push("uid/gid are " + o.uid + "/" + o.gid);
  }
  var env = o.env || {};
  Object.keys(env).forEach(function (k) {
    if (!ENV_ALLOWED.has(k) && !/^LC_/.test(k) && (extraEnv || []).indexOf(k) === -1) out.push("env carries " + k);
  });
  if (env.HOME !== acct.home) out.push("HOME is " + env.HOME);
  if (env.USER !== acct.name || env.LOGNAME !== acct.name) out.push("USER/LOGNAME are " + env.USER + "/" + env.LOGNAME);
  if (env.XDG_RUNTIME_DIR !== "/run/user/" + acct.uid) out.push("XDG_RUNTIME_DIR is " + env.XDG_RUNTIME_DIR);
  if (env[SENTINEL] !== undefined) out.push("the daemon's environment leaked");
  return out;
}

// ---------------------------------------------------------------------------
// The project context the HTTP and WebSocket routes are driven through
// ---------------------------------------------------------------------------

var contexts = {};

// Built before any world is installed, so what building one starts is real and
// is not counted among the processes a test expects not to see.
test.before(async function () {
  ctxFor(true);
  ctxFor(false);
  await settleFirstConnectionWarmup(ctxFor(true));
});

// The first connection into a project starts its adapters' warmup, which runs
// on after the connection returns and starts processes of its own. Run it here,
// to its end, so it never lands inside a test that counts the processes started.
async function settleFirstConnectionWarmup(ctx) {
  var user = { id: "u-warmup", username: "warmup", role: "admin", linuxUser: null };
  W = newWorld({ users: { "u-warmup": user } });
  var ws = fakeWs(user);
  ws.on = function () {};
  try {
    ctx.handleConnection(ws, user);
    await until(function () { return warmupEnded(ws, true); }, "the warmup to finish", 60000);
  } catch (e) {
    // A warmup that never finishes is left to run on; the tests then fail on what it starts.
  } finally {
    ctx.handleDisconnection(ws);
    W = null;
  }
}

// The end of the warmup. With os-users on it starts nothing and its one message
// is a model_info (the connection sends none of its own for a project with no
// model); with os-users off it ends with its registry, after the connection's.
function warmupEnded(ws, osUsersOn) {
  var types = ws.inbox.map(function (m) { return m.type; });
  if (osUsersOn) return types.indexOf("model_info") !== -1;
  return types.filter(function (t) { return t === "vendor_registry"; }).length >= 2;
}

test.after(async function () {
  for (var key of Object.keys(contexts)) {
    try { await contexts[key].destroy({ reason: "test" }); } catch (e) { /* already stopped */ }
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function ctxFor(osUsersOn) {
  var key = osUsersOn ? "on" : "off";
  if (!contexts[key]) {
    contexts[key] = require("../lib/project").createProjectContext({
      cwd: PROJ, slug: "spawn-" + key, title: "spawn-" + key, debug: false, currentVersion: "0.0.0", osUsers: osUsersOn,
      notificationsModule: { handleNotificationMessage: function () { return false; }, sendConnectionState: function () {} },
    });
  }
  return contexts[key];
}

function httpRound(ctx, method, url, user, body) {
  var req = new PassThrough();
  req.method = method;
  req.url = url;
  req.headers = {};
  req._clagenticUser = user;
  req._clagenticAdmit = function () { return { user: user }; };
  req.end(body === undefined ? undefined : JSON.stringify(body));
  var res = { status: null, body: "" };
  var done = new Promise(function (resolve) {
    res.writeHead = function (s) { res.status = s; };
    res.end = function (b) { res.body = b ? String(b) : ""; resolve(); };
  });
  var urlPath = url;
  ctx.handleHTTP(req, res, urlPath);
  return done.then(function () { return res; });
}

// GET /api/skills/source is a route of the server, not of a project.
function skillSourceRound(user) {
  var routes = require("../lib/server-skills").attachSkills({
    users: { getEffectivePermissions: function () { return { skills: true }; } },
    osUsers: true, getMultiUserFromReq: function () { return user; },
  });
  var url = "/api/skills/source?source=o/r&skill=demo";
  var res = { status: null, body: "" };
  var done = new Promise(function (resolve) {
    res.writeHead = function (s) { res.status = s; };
    res.on = function () {};
    res.end = function (b) { res.body = String(b || ""); resolve(res); };
  });
  if (!routes.handleRequest({ method: "GET", url: url }, res, url)) return Promise.resolve({ status: 404, body: "" });
  return done;
}

function refusalOf(res) {
  if (res.status !== 403 && res.status !== 500) return null;
  try { return JSON.parse(res.body).error; } catch (e) { return res.body; }
}

function fakeWs(user) {
  var ws = { readyState: 1, inbox: [], _clagenticUser: user, send: function (m) { ws.inbox.push(JSON.parse(m)); } };
  return ws;
}

function installOf(scope) {
  return { source: "o/r", skill: "demo", commit: "a".repeat(40), scope: scope };
}

function userOf(acct) {
  return { id: "u-" + acct.name, username: acct.name, role: "admin", linuxUser: acct.name };
}

// A repository on disk whose owner is an account with the uid of its .git and
// the groups of `acct`.
function ownedRepo(acct) {
  var repo = gitRepo("repo-");
  var uid = fs.statSync(path.join(repo, ".git")).uid;
  var owner = { name: "repo-owner-" + acct.name, uid: uid, gid: acct.gid, home: acct.home, shell: acct.shell, groups: acct.groups };
  W.accounts.push(owner);
  return { repo: repo, owner: owner };
}

// ---------------------------------------------------------------------------
// The spawn sites. drive(acct) returns { refused: message|null, acct?: effective
// account }, with every child the site started in W.calls. want is the program
// the site runs as the account.
// ---------------------------------------------------------------------------

// Enrolling and unenrolling in Clagentic: Lite, through the project's own
// message handler.
async function liteRound(ctx, verb, user) {
  var ws = fakeWs(user);
  var type = "lite_" + verb + "_result";
  ctx.handleMessage(ws, { type: "lite_" + verb + "_project" });
  await until(function () { return ws.inbox.some(function (m) { return m.type === type; }); }, type);
  return ws.inbox.filter(function (m) { return m.type === type; })[0];
}

// In os-users mode Lite runs as the project's owner, so these rows open a
// project owned by the account under test. What the account is asked for
// Lite's path gets LITE_PROGRAM as its answer.
var LITE_PROGRAM = "/opt/lite/bin/clagentic-lite";
var liteOwner = null;

function liteCtx(user) {
  liteOwner = user.id;
  if (!contexts.lite) {
    contexts.lite = require("../lib/project").createProjectContext({
      cwd: PROJ, slug: "spawn-lite", title: "spawn-lite", debug: false, currentVersion: "0.0.0", osUsers: true,
      notificationsModule: { handleNotificationMessage: function () { return false; }, sendConnectionState: function () {} },
      projectAccess: require("../lib/project-access").createProjectAccess({
        users: usersModule,
        onGetProjectAccess: function () { return { visibility: "private", ownerId: liteOwner, allowedUsers: [] }; },
        isMultiUser: function () { return false; },
      }),
    });
  }
  return contexts.lite;
}

function liteSite(verb) {
  return {
    id: "lite " + verb, want: LITE_PROGRAM, output: LITE_PROGRAM,
    drive: async function (acct) {
      var user = userOf(acct);
      W.users[user.id] = user;
      var res = await liteRound(liteCtx(user), verb, user);
      return { refused: res.ok ? null : res.error };
    },
  };
}

// Starts a terminal and waits until what it is started with is on record.
async function startTerminal(info) {
  var before = W.calls.length;
  require("../lib/terminal").createTerminal(PROJ, 80, 24, info);
  await until(function () { return W.calls.length > before; }, "the terminal's start");
}

var SPAWN_SITES = [
  {
    id: "claude worker", want: process.execPath,
    drive: async function (acct) {
      var claude = require("../lib/yoke/adapters/claude");
      var worker = null;
      var refused = null;
      try { worker = claude._test_spawnWorker(acct.name, path.join(SANDBOX, "worker.js"), PROJ); } catch (e) { refused = e.message; }
      if (worker) {
        await until(function () { return W.calls.length > 0; }, "the worker spawn");
        // The channel to the daemon is part of the start, with or without setpriv.
        assert.equal(W.calls[0].options.stdio[3], "pipe", "the worker's channel is in the start call");
      }
      return { refused: refused };
    },
  },
  {
    id: "terminal", want: "/bin/bash",
    drive: async function (acct) {
      try {
        await startTerminal(osUsers.resolveOsUserInfo(acct.name));
        return { refused: null };
      } catch (e) { return { refused: e.message }; }
    },
  },
  {
    id: "fsAsUser", want: process.execPath, output: '{"result":{"size":1,"isDir":false,"mtime":0}}',
    drive: async function (acct) {
      try { osUsers.fsAsUser("stat", { file: path.join(PROJ, "f") }, osUsers.resolveOsUserInfo(acct.name)); return { refused: null }; }
      catch (e) { return { refused: e.message }; }
    },
  },
  {
    id: "skill uninstall", want: process.execPath,
    drive: async function (acct) {
      var res = await httpRound(ctxFor(true), "POST", "/api/uninstall-skill", userOf(acct), { skill: "demo", scope: "global" });
      return { refused: refusalOf(res) };
    },
  },
  {
    id: "skill install", want: process.execPath, spawnExit: true,
    drive: async function (acct) {
      var res = await httpRound(ctxFor(true), "POST", "/api/install-skill", userOf(acct), installOf("global"));
      return { refused: refusalOf(res) };
    },
  },
  {
    id: "skill source", want: process.execPath, spawnExit: true,
    drive: async function (acct) {
      return { refused: refusalOf(await skillSourceRound(userOf(acct))) };
    },
  },
  {
    id: "idle-compaction settings", want: process.execPath, output: '{"ok":true,"value":"off"}',
    drive: async function (acct) {
      var r = await require("../lib/idle-compaction-setting").applyForOwner("write", "off", { osUsers: true, osUserInfo: osUsers.resolveOsUserInfo(acct.name) });
      return { refused: r.ok ? null : r.error };
    },
  },
  {
    id: "project git init", want: "git",
    drive: async function (acct) {
      var dir = fs.mkdtempSync(path.join(SANDBOX, "init-"));
      try { require("../lib/project-bootstrap").initRepo({ osUsers: true, wsUser: userOf(acct), targetDir: dir }); return { refused: null }; }
      catch (e) { return { refused: e.message }; }
    },
  },
  {
    id: "project git clone", want: "git", extraEnv: ["GIT_ALLOW_PROTOCOL"],
    drive: async function (acct) {
      try {
        var bootstrap = require("../lib/project-bootstrap");
        var spec = bootstrap.cloneSpawnSpec(bootstrap.resolveCreator(true, userOf(acct)), { args: ["clone", "--", "https://example.invalid/r.git", "d"], envOverrides: { GIT_ALLOW_PROTOCOL: "https" } }, PROJ);
        record(spec.command, spec.args, spec.options);
        return { refused: null };
      } catch (e) { return { refused: e.message }; }
    },
  },
  {
    id: "repository git as the person who asks", want: "git", extraEnv: ["GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL", "LC_ALL"],
    drive: async function (acct) {
      var repo = gitRepo("repo-person-");
      try {
        require("../lib/project-git").runGit(["log", "-1"], { cwd: repo, osUsers: true, account: osUsers.resolveOsUserInfo(acct.name), exec: function (c, a, o) { record(c, a, o); return ""; } });
        return { refused: null };
      } catch (e) { return { refused: e.message }; }
    },
  },
  {
    id: "repository worktree add as the person who asks", want: "git", extraEnv: ["LC_ALL", "LC_MESSAGES", "LANGUAGE"],
    drive: async function (acct) {
      var res = require("../lib/worktree").createWorktree(gitRepo("repo-add-"), "feat", "feat", "main", { osUsers: true, account: osUsers.resolveOsUserInfo(acct.name) });
      return { refused: res.ok ? null : res.error };
    },
  },
  {
    // A uid without an account entry has no groups whatever the caller shape.
    id: "the worktree search, an owner without an account entry", want: "git", ownerWithoutGroups: true, extraEnv: ["GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL", "LC_ALL"],
    drive: async function () {
      var repo = gitRepo("repo-unlisted-");
      var uid = fs.statSync(path.join(repo, ".git")).uid;
      require("../lib/project-git").runGit(["rev-parse", "--git-dir"], { cwd: repo, osUsers: true, asOwner: true, exec: function (c, a, o) { record(c, a, o); return ""; } });
      return { refused: null, acct: { name: String(uid), uid: uid, gid: uid, groups: [], home: "/" } };
    },
  },
  liteSite("enroll"),
  liteSite("unenroll"),
  {
    id: "codex app-server", want: path.join(SANDBOX, "codex-bin"), extraEnv: ["MARK"],
    drive: async function (acct) {
      var server = new RealCodexAppServer(path.join(SANDBOX, "codex-bin"), { osUserInfo: osUsers.resolveOsUserInfo(acct.name), env: { MARK: "1" }, cwd: PROJ });
      try { await server.start(); return { refused: null }; }
      catch (e) { return { refused: e.message }; }
    },
  },
];

async function runSite(site, acct, opts) {
  W = newWorld({ accounts: [acct], output: site.output || "{}", spawnExit: !!site.spawnExit });
  try {
    var result = await withPath(opts.setpriv, function () { return site.drive(acct); });
    return { result: result, calls: W.calls.slice(), acct: result.acct || acct };
  } finally {
    W = null;
  }
}

// --- AC1 and AC2: identity and environment, every site, both account shapes ---

SPAWN_SITES.forEach(function (site) {
  [["with supplementary groups", GROUPED], ["without supplementary groups", PLAIN]].forEach(function (shape) {
    test("AC1 AC2 " + site.id + ": an account " + shape[0] + " gets its uid, gid, groups and the minimal environment", async function () {
      var ran = await runSite(site, shape[1], { setpriv: true });
      assert.equal(ran.result.refused, null);
      assert.deepEqual(problems(callFor(ran.calls, site.want), ran.acct, site.extraEnv), []);
    });
  });
});

// --- AC3: no group mechanism ---------------------------------------------------

SPAWN_SITES.forEach(function (site) {
  test("AC3 " + site.id + ": an account with groups is refused by name when setpriv is missing; one without may start", async function () {
    if (!site.ownerWithoutGroups) {
      var refusedRun = await runSite(site, GROUPED, { setpriv: false });
      assert.match(String(refusedRun.result.refused), /supplementary groups/);
      assert.match(String(refusedRun.result.refused), /setpriv is not installed/);
      assert.equal(callFor(refusedRun.calls, site.want), null, "nothing was started without the groups");
    }

    var plainRun = await runSite(site, PLAIN, { setpriv: false });
    assert.equal(plainRun.result.refused, null);
    assert.deepEqual(problems(callFor(plainRun.calls, site.want), plainRun.acct, site.extraEnv), []);
  });
});

// A pty child keeps the daemon's groups unless they are cleared, so a daemon that
// has some sends even a no-group account through setpriv; the daemon's own
// account needs no wrapper at all. Both are stated here, not read from the host.
[
  { id: "a daemon with supplementary groups clears them for a no-group account", daemonGroups: [777], acct: PLAIN, clears: true },
  { id: "a daemon with no supplementary groups starts a no-group account directly", daemonGroups: [], acct: PLAIN, clears: false },
  { id: "the daemon's own account starts directly even with groups", daemonGroups: [777], acct: { name: "clay-self", uid: process.geteuid(), gid: process.getegid(), groups: [process.getegid(), 53001], home: "/home/clay-self", shell: "/bin/bash" }, clears: false },
].forEach(function (shape) {
  test("AC1 terminal: " + shape.id, async function () {
    W = newWorld({ accounts: [shape.acct], daemonGroups: shape.daemonGroups });
    try {
      await withPath(true, function () {
        return startTerminal(osUsers.resolveOsUserInfo(shape.acct.name));
      });
      var call = W.calls[W.calls.length - 1];
      assert.equal(isSetpriv(call.command), shape.clears);
      if (shape.clears) assert.ok(call.args.indexOf("--clear-groups") !== -1);
      else assert.equal(call.options.uid, shape.acct.uid);
    } finally {
      W = null;
    }
  });
});

// --- Owner shapes at every acquire site (AC4, AC5) ------------------------------

var OWNER_SHAPES = [
  { id: "no user record", ws: false, ownerId: "u-missing", code: "OS_USER_RECORD_MISSING", reason: /no longer has a user record/ },
  { id: "no Linux mapping", ownerId: "u-unmapped", user: { id: "u-unmapped", username: "unmapped", role: "admin", linuxUser: null }, code: "OS_USER_UNMAPPED", reason: /Linux account is mapped/ },
  { id: "account gone", ownerId: "u-gone", user: { id: "u-gone", username: "gone", role: "admin", linuxUser: "clay-gone" }, code: "OS_USER_ACCOUNT_GONE", reason: /no longer exists/ },
  { id: "lookup error", ownerId: "u-flaky", user: { id: "u-flaky", username: "flaky", role: "admin", linuxUser: "clay-flaky" }, code: "OS_USER_LOOKUP_FAILED", reason: /Looking up the Linux account .* failed/, getentFailure: true, notUnmapped: true },
];

function ownerWorld(shape) {
  var users = {};
  if (shape.user) users[shape.user.id] = shape.user;
  return newWorld({ users: users, getentFailure: !!shape.getentFailure });
}

function makeBridge(osUsersOn) {
  var recorded = [];
  var created = [];
  var sm = {
    modelsByVendor: {},
    sendAndRecord: function (session, obj) { recorded.push(obj); },
    saveSessionFile: function () {},
    broadcastSessionList: function () {},
  };
  var adapter = { vendor: "claude", createQuery: function (o) { created.push(o); return Promise.reject(new Error("no runtime in this test")); } };
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: PROJ, slug: "bridge", osUsers: osUsersOn, sessionManager: sm, send: function () {}, adapter: adapter, adapters: { claude: adapter },
  });
  return { bridge: bridge, recorded: recorded, created: created };
}

function ownedSession(shape, extra) {
  return Object.assign({ localId: 11, ownerId: shape.ownerId, vendor: "claude", history: [], cwd: PROJ }, extra || {});
}

function assertNamed(shape, text) {
  assert.match(String(text), shape.reason);
  if (shape.notUnmapped) assert.doesNotMatch(String(text), /Linux account is mapped|no longer exists|user record/, "reported as a lookup failure, not as an unmapped user");
}

function refusedSite(id, ask) {
  return {
    id: id,
    run: async function (shape) {
      var b = makeBridge(true);
      await assert.rejects(function () { return ask(b.bridge, ownedSession(shape, { cliSessionId: "cli-1" })); }, function (e) {
        assert.equal(e.code, shape.code);
        assertNamed(shape, e.message);
        return true;
      });
      assert.equal(b.created.length, 0, "no agent runtime was created");
      return 0;
    },
  };
}

var ACQUIRE_SITES = [
  {
    id: "session start and resume (sdk-bridge startQuery)",
    run: async function (shape) {
      var b = makeBridge(true);
      try { await b.bridge.startQuery(ownedSession(shape), "hello", undefined, shape.user && shape.user.linuxUser ? shape.user.linuxUser : null); } catch (e) { /* a start that went on fails later, below */ }
      var errors = b.recorded.filter(function (m) { return m.type === "error"; });
      assert.equal(b.created.length, 0, "no agent runtime was created");
      assert.equal(errors.length > 0 && errors[0].code, shape.code);
      assertNamed(shape, errors[0].text);
      return 0;
    },
  },
  {
    id: "a Codex-bound session start",
    run: async function (shape) {
      appServers.length = 0;
      var b = makeBridge(true);
      try { await b.bridge.startQuery(ownedSession(shape, { vendor: "codex" }), "hello", undefined, null); } catch (e) { /* see above */ }
      assert.equal(appServers.length, 0, "no Codex app-server was started");
      var errors = b.recorded.filter(function (m) { return m.type === "error"; });
      assert.equal(errors.length > 0 && errors[0].code, shape.code);
      return 0;
    },
  },
  {
    id: "fork (sdk-bridge forkSession)",
    run: async function (shape) {
      var b = makeBridge(true);
      await assert.rejects(function () { return b.bridge.forkSession(ownedSession(shape, { cliSessionId: "cli-1" }), "uuid-1"); }, function (e) {
        assert.equal(e.code, shape.code);
        assertNamed(shape, e.message);
        return true;
      });
      return 0;
    },
  },
  refusedSite("rewind preview (sdk-bridge rewindPreview)", function (bridge, session) { return bridge.rewindPreview(session, "uuid-1"); }),
  refusedSite("rewind execute (sdk-bridge rewindExecuteFiles)", function (bridge, session) { return bridge.rewindExecuteFiles(session, "uuid-1"); }),
  {
    id: "lite enroll", needsUser: true,
    run: async function (shape) {
      assertNamed(shape, (await liteRound(liteCtx(shape.user), "enroll", shape.user)).error);
      return 0;
    },
  },
  {
    id: "lite unenroll", needsUser: true,
    run: async function (shape) {
      assertNamed(shape, (await liteRound(liteCtx(shape.user), "unenroll", shape.user)).error);
      return 0;
    },
  },
  {
    id: "title read (sdk-bridge refreshAiTitle)",
    run: async function (shape) {
      var daemonDir = fs.mkdtempSync(path.join(SANDBOX, "daemon-claude-"));
      var sessionId = "title-" + shape.ownerId;
      fs.mkdirSync(path.join(daemonDir, "projects", "p"), { recursive: true });
      fs.writeFileSync(path.join(daemonDir, "projects", "p", sessionId + ".jsonl"), JSON.stringify({ type: "ai-title", aiTitle: "the daemon's transcript", sessionId: sessionId }) + "\n");
      var saved = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = daemonDir;
      try {
        var session = ownedSession(shape, { cliSessionId: sessionId, title: "first line" });
        var changed = await makeBridge(true).bridge.refreshAiTitle(session);
        assert.equal(changed, false);
        assert.equal(session.title, "first line", "the daemon account's transcript was not read for the owner");
      } finally {
        if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
      }
      return 0;
    },
  },
  {
    id: "project creation (project-bootstrap initRepo)", needsUser: true,
    run: async function (shape) {
      var dir = fs.mkdtempSync(path.join(SANDBOX, "create-"));
      assert.throws(function () {
        require("../lib/project-bootstrap").initRepo({ osUsers: true, wsUser: shape.user, targetDir: dir });
      }, function (e) { assert.equal(e.code, shape.code); assertNamed(shape, e.message); return true; });
      return 0;
    },
  },
  {
    id: "project clone (project-bootstrap resolveCreator)", needsUser: true,
    run: async function (shape) {
      assert.throws(function () { require("../lib/project-bootstrap").resolveCreator(true, shape.user); }, function (e) {
        assert.equal(e.code, shape.code);
        assertNamed(shape, e.message);
        return true;
      });
      return 0;
    },
  },
  {
    id: "terminal (term_create)", needsUser: true,
    run: async function (shape) {
      var ws = fakeWs(shape.user);
      ctxFor(true).handleMessage(ws, { type: "term_create", cols: 80, rows: 24 });
      var err = ws.inbox.filter(function (m) { return m.type === "term_error"; })[0];
      assert.ok(err, "the terminal request was refused");
      assertNamed(shape, err.error);
      return 0;
    },
  },
  {
    id: "file listing (fs_list)", needsUser: true,
    run: async function (shape) {
      var ws = fakeWs(shape.user);
      ctxFor(true).handleMessage(ws, { type: "fs_list", path: "." });
      var res = ws.inbox.filter(function (m) { return m.type === "fs_list_result"; })[0];
      assert.ok(res && res.error, "the listing was refused");
      assertNamed(shape, res.error);
      return 0;
    },
  },
  {
    id: "file serving (GET /api/file)", needsUser: true,
    run: async function (shape) {
      var res = await httpRound(ctxFor(true), "GET", "/api/file?path=x.png", shape.user);
      assert.equal(res.status, 403);
      assertNamed(shape, res.body);
      return 0;
    },
  },
  {
    id: "skill install (POST /api/install-skill)", needsUser: true,
    run: async function (shape) {
      var res = await httpRound(ctxFor(true), "POST", "/api/install-skill", shape.user, installOf("global"));
      assertNamed(shape, refusalOf(res));
      return 0;
    },
  },
  {
    id: "skill source (GET /api/skills/source)", needsUser: true,
    run: async function (shape) {
      var res = await skillSourceRound(shape.user);
      assertNamed(shape, refusalOf(res));
      return 0;
    },
  },
  {
    id: "skill uninstall (POST /api/uninstall-skill)", needsUser: true,
    run: async function (shape) {
      var res = await httpRound(ctxFor(true), "POST", "/api/uninstall-skill", shape.user, { skill: "demo", scope: "global" });
      assertNamed(shape, refusalOf(res));
      return 0;
    },
  },
  {
    id: "vendor model list (get_vendor_models)", needsUser: true,
    run: async function (shape) {
      var ws = fakeWs(shape.user);
      ctxFor(true).handleMessage(ws, { type: "get_vendor_models", vendor: "claude" });
      await until(function () { return ws.inbox.some(function (m) { return m.type === "model_info"; }); }, "the model answer");
      var err = ws.inbox.filter(function (m) { return m.type === "error"; })[0];
      assert.ok(err, "the request was refused by name");
      assert.equal(err.code, shape.code);
      assertNamed(shape, err.text);
      assert.deepEqual(ws.inbox.filter(function (m) { return m.type === "model_info"; })[0].models, [], "no model list from the daemon account");
      return 0;
    },
  },
  {
    id: "vendor registry on connect (handleConnection)", needsUser: true,
    run: async function (shape) {
      var ctx = ctxFor(true);
      var ws = fakeWs(shape.user);
      ws.on = function () {};
      var saved = ctx.sm.installedVendors;
      ctx.sm.installedVendors = ["claude"];
      try {
        ctx.handleConnection(ws, shape.user);
      } finally {
        ctx.sm.installedVendors = saved;
        ctx.handleDisconnection(ws);
      }
      var registryMsg = ws.inbox.filter(function (m) { return m.type === "vendor_registry"; })[0];
      assert.ok(registryMsg, "the registry was sent");
      assert.deepEqual(registryMsg.vendors.filter(function (v) { return v.installed || v.available; }), [], "no agent shown as usable, the daemon's install state is not theirs");
      return 0;
    },
  },
  {
    id: "vendor registry on connect, a narrow context without the resolvers", needsUser: true, onlyShape: "no Linux mapping",
    run: async function (shape) {
      var sm = {
        sessions: new Map(), installedVendors: ["claude"], effectiveSessionModel: function () { return null; },
        slashCommandsFor: function () { return null; },
        availableVendors: [], capabilitiesByVendor: {},
      };
      var sent = [];
      var narrow = require("../lib/project-connection").attachConnection({
        cwd: PROJ, slug: "narrow", osUsers: true, sm: sm, tm: { list: function () { return []; } }, nm: { list: function () { return []; } },
        clients: new Set(), sendTo: function (ws, m) { sent.push(m); }, opts: {},
        _loop: { loopState: {}, loopRegistry: {}, sendConnectionState: function () {} },
        broadcastClientCount: function () {}, broadcastPresence: function () {},
        getProjectList: function () { return []; }, getHubSchedules: function () { return []; },
        getProjectOwnerId: function () { return null; }, getTitle: function () { return "narrow"; }, getProject: function () { return "narrow"; },
        liteStatus: { installed: false, liteHome: null },
      });
      var ws = fakeWs(shape.user);
      ws.on = function () {};
      try { narrow.handleConnection(ws, shape.user, function () {}, function () {}); } catch (e) { /* what follows the registry is not under test */ }
      var registryMsg = sent.filter(function (m) { return m.type === "vendor_registry"; })[0];
      assert.ok(registryMsg, "the registry was sent");
      assert.deepEqual(registryMsg.vendors.filter(function (v) { return v.installed || v.available; }), [], "the daemon's registry was not served to an unmapped user");
      var identity = require("../lib/connection-identity").createConnectionIdentity({ osUsers: true, getSm: function () { return sm; } });
      assert.throws(function () { identity.getLinuxUserForWs(ws); }, function (e) { assert.equal(e.code, shape.code); assertNamed(shape, e.message); return true; });
      return 0;
    },
  },
  {
    id: "vendor re-check (recheck_vendors)", needsUser: true,
    run: async function (shape) {
      var ctx = ctxFor(true);
      var ws = fakeWs(shape.user);
      var saved = ctx.sm.installedVendors;
      ctx.sm.installedVendors = ["claude"];
      try {
        ctx.handleMessage(ws, { type: "recheck_vendors" });
      } finally {
        ctx.sm.installedVendors = saved;
      }
      var err = ws.inbox.filter(function (m) { return m.type === "error"; })[0];
      assert.ok(err, "the re-check was refused by name");
      assert.equal(err.code, shape.code);
      assertNamed(shape, err.text);
      var registryMsg = ws.inbox.filter(function (m) { return m.type === "vendor_registry"; })[0];
      assert.ok(registryMsg, "the registry was sent");
      assert.deepEqual(registryMsg.vendors.filter(function (v) { return v.installed || v.available; }), [], "no agent shown as usable");
      return 0;
    },
  },
  {
    id: "idle-compaction setting (set_idle_compaction)", needsUser: true,
    run: async function (shape) {
      var ws = fakeWs(shape.user);
      ctxFor(true).handleMessage(ws, { type: "set_idle_compaction", value: "off" });
      await until(function () { return ws.inbox.length > 0; }, "the settings answer");
      var res = ws.inbox[0];
      assert.equal(res.ok, false);
      assertNamed(shape, res.error);
      return 0;
    },
  },
];

ACQUIRE_SITES.forEach(function (site) {
  OWNER_SHAPES.forEach(function (shape) {
    if (site.needsUser && !shape.user) return;
    if (site.onlyShape && site.onlyShape !== shape.id) return;
    test("AC4 AC5 " + site.id + ": an owner with " + shape.id + " is refused by name and nothing runs as the daemon", async function () {
      W = ownerWorld(shape);
      try {
        await site.run(shape);
        assert.deepEqual(W.calls.filter(function (c) { return c.command !== "chown"; }), [], "no process was started for it");
      } finally {
        W = null;
      }
    });
  });
});

// --- Rewind: the account it runs as ------------------------------------------

// An account with the uid and gid of whoever runs the suite, so that git really
// runs, with its home inside the sandbox.
function sandboxAccount(name) {
  var home = fs.mkdtempSync(path.join(SANDBOX, "home-"));
  return { name: name, uid: process.geteuid(), gid: process.getegid(), groups: [process.getegid()], home: home, shell: "/bin/bash" };
}

// A bridge whose agents start a stand-in query that says `files` changed.
function rewindBridge(o) {
  var created = [];
  var granted = [];
  var ended = [];
  var recorded = [];
  function adapterFor(vendor) {
    return {
      vendor: vendor,
      createQuery: function (queryOpts) {
        created.push({ vendor: vendor, opts: queryOpts });
        return Promise.resolve({
          rewindFiles: function () { return Promise.resolve({ canRewind: true, filesChanged: o.files || [] }); },
          close: function () {},
          _adapterState: { worker: { kill: function () { ended.push("killed"); } }, exitPromise: Promise.resolve() },
          [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ done: true }); } }; },
        });
      },
      forkSession: function (id, forkOpts) { created.push({ vendor: vendor, fork: forkOpts }); return Promise.resolve({ sessionId: "forked" }); },
    };
  }
  var adapters = { claude: adapterFor("claude"), codex: adapterFor("codex") };
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: o.cwd || PROJ, slug: "rewind", osUsers: o.osUsers, send: function () {},
    sessionManager: { modelsByVendor: {}, sendAndRecord: function (session, obj) { recorded.push(obj); }, saveSessionFile: function () {}, broadcastSessionList: function () {} },
    adapter: adapters[o.defaultVendor || "claude"], adapters: adapters,
    ensureProjectAccess: function (session) { granted.push(session.ownerId); },
  });
  return { bridge: bridge, created: created, granted: granted, ended: ended, recorded: recorded };
}

function claudeOptions(b) { return b.created[0].opts.adapterOptions.CLAUDE; }

var REWIND_CASES = [
  { id: "a preview starts Claude as the session's person", osUsers: true, owned: true, ask: "rewindPreview", account: true },
  { id: "an execute starts Claude as the session's person", osUsers: true, owned: true, ask: "rewindExecuteFiles", account: true },
  { id: "the session's own agent is asked, whatever the project's default", osUsers: true, owned: true, ask: "rewindPreview", account: true, defaultVendor: "codex" },
  { id: "a session with no owner starts nothing", osUsers: true, owned: false, ask: "rewindPreview", refused: true },
  { id: "without os-users mode no account is named", osUsers: false, owned: true, ask: "rewindPreview", account: false },
];

REWIND_CASES.forEach(function (row) {
  test("AC1 AC5 AC6 rewind: " + row.id, async function () {
    var acct = sandboxAccount("acct-rewinder");
    var user = userOf(acct);
    W = newWorld({ accounts: [acct], users: { [user.id]: user } });
    try {
      var b = rewindBridge({ osUsers: row.osUsers, defaultVendor: row.defaultVendor });
      var session = { localId: 21, vendor: "claude", history: [], cliSessionId: "cli-21", ownerId: row.owned ? user.id : null };
      if (row.refused) {
        await assert.rejects(b.bridge[row.ask](session, "uuid-1"), { code: "OS_USER_SESSION_UNOWNED" });
        assert.equal(b.created.length, 0);
        return;
      }
      await b.bridge[row.ask](session, "uuid-1");
      assert.equal(b.created.length, 1);
      assert.equal(b.created[0].vendor, "claude");
      assert.equal(claudeOptions(b).linuxUser, row.account ? acct.name : undefined);
      assert.deepEqual(b.granted, row.account ? [user.id] : [], "the account is given the project first");
      assert.deepEqual(b.ended, ["killed"], "the temporary query's worker is ended");
    } finally {
      W = null;
    }
  });
});

// --- The session folder, the conversation copy and the shell file ------------

// The process that reads project and home files (lib/person-files.js) is not
// one of these: it has its own tests.
function accountScripts(acct) {
  return W.calls.filter(function (c) { return c.command === process.execPath && c.args[0] === "-e" && c.options.uid === acct.uid && c.args[1].indexOf("function readWork(") === -1; });
}

function assertAccountScripts(calls, acct) {
  calls.forEach(function (call) {
    assert.deepEqual(problems(call, acct), []);
    assert.equal(call.options.cwd, "/");
    assert.equal(call.options.timeout, 10000);
    assert.equal(call.options.killSignal, "SIGKILL");
  });
}

function collectLog(lines) {
  var saved = { log: console.log, error: console.error };
  console.log = console.error = function () { lines.push(Array.prototype.join.call(arguments, " ")); };
  return function () { Object.assign(console, saved); };
}

function failScripts(error) {
  return function (args) { return args[0] === "-e" ? Object.assign(new Error("failed"), error) : null; };
}

// Each row asks twice. `processes` is how many processes of the account that
// takes, `copy` what is under the copy's name afterwards (null for nothing). A
// row with `shown` says in the session, each time, that the copy did not happen.
var MINE = "the console's conversation\n";
var SESSION_ROWS = [
  { id: "a rewind preview", ask: "rewind", copy: MINE, processes: 1 },
  { id: "a query start", ask: "start", copy: MINE, processes: 1 },
  { id: "the console has no conversation", ask: "rewind", source: "none", copy: null, processes: 1 },
  { id: "a file has the copy's name", ask: "rewind", before: function (s) { fs.mkdirSync(s.dir, { recursive: true }); fs.writeFileSync(s.copy, "theirs"); }, copy: "theirs", processes: 0 },
  { id: "a link has the copy's name", ask: "start", before: function (s) { fs.mkdirSync(s.dir, { recursive: true }); fs.symlinkSync(s.elsewhere, s.copy); }, copy: null, link: true, processes: 0 },
  { id: "a file takes the name while the process starts", ask: "rewind", meanwhile: function (s) { fs.mkdirSync(s.dir, { recursive: true }); fs.writeFileSync(s.copy, "theirs"); }, copy: "theirs", processes: 1 },
  { id: "an unfinished copy of an earlier start is there", ask: "rewind", before: function (s) { fs.mkdirSync(s.dir, { recursive: true }); fs.writeFileSync(s.copy + ".part", "half"); }, copy: MINE, processes: 1 },
  { id: "the conversation cannot be read", ask: "rewind", source: "folder", copy: null, processes: 2, logs: /EISDIR/, shown: true },
  { id: "the conversation id has a path in it", ask: "rewind", conversationId: "../reach", copy: null, processes: 1, logs: /unsafe session id/, shown: true },
  { id: "the account's process fails", ask: "start", fail: { stderr: "no room left" }, copy: null, noFolder: true, processes: 2, logs: /no room left/, shown: true },
  { id: "the account's process does not end in time", ask: "rewind", fail: { code: "ETIMEDOUT" }, copy: null, noFolder: true, processes: 2, logs: /it did not end in time/, shown: true },
  { id: "only the folder fails", ask: "rewind", source: "none", fail: { stderr: "no room left" }, copy: null, noFolder: true, processes: 2, logs: /no room left/ },
];

SESSION_ROWS.forEach(function (row) {
  test("session folder and conversation copy: " + row.id, async function () {
    var config = require("../lib/config");
    var acct = sandboxAccount("acct-session");
    var user = userOf(acct);
    var realHome = config.REAL_HOME;
    config.REAL_HOME = fs.mkdtempSync(path.join(SANDBOX, "console-user-"));
    var slug = PROJ.replace(/[^a-zA-Z0-9]/g, "-");
    var conversationId = row.conversationId || "cli-41";
    var theirs = path.join(config.REAL_HOME, ".claude", "projects", slug, conversationId + ".jsonl");
    var s = { dir: path.join(acct.home, ".claude", "projects", slug), elsewhere: path.join(acct.home, "elsewhere") };
    s.copy = path.join(s.dir, "cli-41.jsonl");
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    if (row.source === "folder") fs.mkdirSync(theirs);
    else if (row.source !== "none") fs.writeFileSync(theirs, MINE);
    if (row.before) row.before(s);
    W = newWorld({ accounts: [acct], users: { [user.id]: user }, runScripts: true });
    if (row.fail) W.failOn = failScripts(row.fail);
    if (row.meanwhile) W.onRun = function (args) { if (args[0] === "-e") row.meanwhile(s); };
    var lines = [];
    var restore = collectLog(lines);
    try {
      var b = row.ask === "start" ? makeBridge(true) : rewindBridge({ osUsers: true });
      for (var i = 0; i < 2; i++) {
        var session = { localId: 41, vendor: "claude", history: [], cwd: PROJ, cliSessionId: conversationId, ownerId: user.id };
        if (row.ask === "start") await b.bridge.startQuery(session, "hello", undefined, acct.name);
        else await b.bridge.rewindPreview(session, "uuid-1");
      }
      restore();
      assert.equal(b.created.length, 2, "the session start goes on");
      var calls = accountScripts(acct);
      assert.equal(calls.length, row.processes);
      assertAccountScripts(calls, acct);
      if (row.conversationId) assert.equal(calls[0].options.stdio[0], "ignore", "no file is handed to the process");
      assert.equal(fs.existsSync(s.dir), !row.noFolder);
      if (row.link) assert.equal(fs.readlinkSync(s.copy), s.elsewhere);
      else assert.equal(fs.existsSync(s.copy) ? fs.readFileSync(s.copy, "utf8") : null, row.copy);
      if (row.copy === MINE) assert.equal(fs.statSync(s.copy).mode & 0o777, 0o600);
      if (!row.noFolder) assert.deepEqual(fs.readdirSync(s.dir), row.copy !== null || row.link ? ["cli-41.jsonl"] : [], "nothing is left beside it");
      assert.equal(fs.existsSync(s.elsewhere), false);
      var shown = b.recorded.filter(function (m) { return m.type === "error" && /could not be copied/.test(m.text); });
      assert.equal(shown.length, row.shown ? 2 : 0, "shown once for each start");
      shown.forEach(function (m) {
        assert.ok(m.text.indexOf("This conversation could not be copied to your account, so it cannot be continued here. The original is unchanged. Reason: ") === 0, m.text);
        assert.match(m.text, row.logs);
      });
      if (row.logs) assert.match(lines.join("\n"), new RegExp("for " + acct.name + " skipped: .*" + row.logs.source));
    } finally {
      restore();
      W = null;
      config.REAL_HOME = realHome;
    }
  });
});

// One row per state of the account's home when Claude Code has been installed
// for it. The set-up is run twice.
var PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"\n';
var SHELL_ROWS = [
  { id: ".zshrc is there", files: { ".zshrc": "z\n", ".bashrc": "b\n" }, want: { ".zshrc": "z\n" + PATH_LINE, ".bashrc": "b\n" } },
  { id: "only .bashrc is there", files: { ".bashrc": "b\n" }, want: { ".bashrc": "b\n" + PATH_LINE } },
  { id: "neither is there", files: {}, want: { ".bashrc": PATH_LINE } },
  { id: "the line is there", files: { ".bashrc": PATH_LINE + "after\n" }, want: { ".bashrc": PATH_LINE + "after\n" } },
  { id: "no newline at the end", files: { ".bashrc": "b" }, want: { ".bashrc": "b\n" + PATH_LINE } },
  { id: "a link into the person's own folder", files: { "settings/rc": "b\n" }, link: "settings/rc", want: { "settings/rc": "b\n" + PATH_LINE } },
  { id: "the shell file cannot be read", files: {}, folder: ".bashrc", want: {}, logs: /EISDIR/ },
  { id: "the account's process fails", files: { ".bashrc": "b\n" }, fail: { stderr: "no room left" }, want: { ".bashrc": "b\n" }, logs: /no room left/ },
  { id: "the account's process does not end in time", files: { ".bashrc": "b\n" }, fail: { code: "ETIMEDOUT" }, want: { ".bashrc": "b\n" }, logs: /it did not end in time/ },
];

SHELL_ROWS.forEach(function (row) {
  test("shell file of an account: " + row.id, function () {
    var acct = sandboxAccount("acct-shell");
    Object.keys(row.files).forEach(function (name) {
      fs.mkdirSync(path.dirname(path.join(acct.home, name)), { recursive: true });
      fs.writeFileSync(path.join(acct.home, name), row.files[name]);
    });
    if (row.link) fs.symlinkSync(row.link, path.join(acct.home, ".bashrc"));
    if (row.folder) fs.mkdirSync(path.join(acct.home, row.folder));
    W = newWorld({ accounts: [acct], runScripts: true });
    if (row.fail) W.failOn = failScripts(row.fail);
    var lines = [];
    var restore = collectLog(lines);
    try {
      var users = { getAllUsers: function () { return [{ id: "u-shell", username: "shell", linuxUser: acct.name }]; } };
      for (var i = 0; i < 2; i++) assert.equal(osUsers.provisionAllUsers(users).skipped.length, 1, "the set-up goes on");
      restore();
      assert.equal(W.calls.filter(function (c) { return c.command === "su"; }).length, 2, "the stand-in su was asked to install");
      var calls = accountScripts(acct);
      assert.equal(calls.length, 2);
      assertAccountScripts(calls, acct);
      Object.keys(row.want).forEach(function (name) { assert.equal(fs.readFileSync(path.join(acct.home, name), "utf8"), row.want[name], name); });
      if (row.link) assert.equal(fs.readlinkSync(path.join(acct.home, ".bashrc")), row.link);
      if (row.logs) assert.match(lines.join("\n"), new RegExp("Failed to configure PATH for " + acct.name + ": .*" + row.logs.source));
    } finally {
      restore();
      W = null;
    }
  });
});

test("AC5 a fork by an agent that keeps its own threads is asked for as the session's person", async function () {
  var acct = sandboxAccount("acct-forker");
  var user = userOf(acct);
  W = newWorld({ accounts: [acct], users: { [user.id]: user } });
  try {
    var b = rewindBridge({ osUsers: true });
    await b.bridge.forkSession({ localId: 22, vendor: "codex", history: [], cliSessionId: "cli-22", ownerId: user.id }, null);
    assert.equal(b.created[0].fork.linuxUser, acct.name);
  } finally {
    W = null;
  }
});

// A repository with one changed file, whose own config names a diff program
// that leaves a mark when it runs, unless `program` is false.
function repositoryWithDiffProgram(o) {
  var repo = fs.mkdtempSync(path.join(SANDBOX, "marked-"));
  var git = function () { real.execFileSync("git", Array.prototype.slice.call(arguments), { cwd: repo, stdio: "pipe", env: { PATH: REAL_PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: "1" } }); };
  var marker = repo + ".ran";
  var program = repo + ".sh";
  fs.writeFileSync(program, "#!/bin/sh\necho ran > '" + marker + "'\n", { mode: 0o755 });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "file.txt"), "before\n");
  git("add", "file.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first");
  if (!o || o.program !== false) git("config", "diff.external", program);
  fs.writeFileSync(path.join(repo, "file.txt"), "after\n");
  return { repo: repo, marker: marker };
}

var CHANGE_SHOWN = /^-before\n\+after$/m;

// One row per way a preview's diff is asked for in os-users mode. A row that
// expects no diff is refused, so no git is started for it.
var DIFF_CASES = [
  { id: "for a session with an owner", owned: true, diff: CHANGE_SHOWN },
  { id: "for a session with no owner", owned: false, refused: true },
];

async function previewOf(repo, osUsers, ownerId) {
  var b = rewindBridge({ osUsers: osUsers, cwd: repo, files: ["file.txt"] });
  var out = await b.bridge.rewindPreview({ localId: 23, vendor: "claude", history: [], cliSessionId: "cli-23", ownerId: ownerId }, "uuid-1");
  return out.diffs["file.txt"];
}

DIFF_CASES.forEach(function (row) {
  test("AC2 AC5 the rewind preview's diff runs no program the repository names: " + row.id, async function () {
    var acct = sandboxAccount("acct-reader");
    var user = userOf(acct);
    var made = repositoryWithDiffProgram();
    W = newWorld({ accounts: [acct], users: { [user.id]: user }, realGit: true });
    try {
      if (row.refused) {
        await assert.rejects(previewOf(made.repo, true, null), { code: "OS_USER_SESSION_UNOWNED" });
        assert.deepEqual(allGitCalls(), [], "no git was started");
      } else {
        assert.match(await previewOf(made.repo, true, user.id), row.diff);
      }
      assert.equal(fs.existsSync(made.marker), false, "the program the repository names did not run");
    } finally {
      W = null;
    }
  });
});

test("AC6 os-users off: the rewind preview's diff follows the user's own git configuration", async function () {
  var made = repositoryWithDiffProgram({ program: false });
  var home = fs.mkdtempSync(path.join(SANDBOX, "own-home-"));
  fs.writeFileSync(path.join(home, ".gitconfig"), "[diff]\n\tnoprefix = true\n");
  var savedHome = process.env.HOME;
  process.env.HOME = home;
  W = newWorld({ realGit: true });
  try {
    var diff = await previewOf(made.repo, false, null);
    assert.match(diff, /^diff --git file\.txt file\.txt$/m);
    assert.match(diff, CHANGE_SHOWN);
  } finally {
    W = null;
    process.env.HOME = savedHome;
  }
});

test("AC6 os-users off: lite enroll and unenroll are started with the console's identity and environment", async function () {
  W = newWorld({});
  try {
    var user = userOf(PLAIN);
    await liteRound(ctxFor(false), "enroll", user);
    await liteRound(ctxFor(false), "unenroll", user);
    assert.deepEqual(W.calls.map(function (c) { return [c.command, c.args[0], c.options]; }), [
      ["clagentic-lite", "enroll", { timeout: 30000 }],
      ["clagentic-lite", "unenroll", { timeout: 30000 }],
    ]);
  } finally {
    W = null;
  }
});

// --- AC5 at the lookup itself ------------------------------------------------

test("AC5 resolveOsUserInfo tells no-such-user from a failed lookup, and exposes the account's groups", function () {
  W = newWorld({ accounts: [GROUPED] });
  try {
    var info = osUsers.resolveOsUserInfo(GROUPED.name);
    assert.deepEqual([info.uid, info.gid, info.home, info.user], [GROUPED.uid, GROUPED.gid, GROUPED.home, GROUPED.name]);
    assert.deepEqual(info.groups, extras(GROUPED));
    assert.throws(function () { osUsers.resolveOsUserInfo("clay-nobody"); }, { code: "OS_USER_NOT_FOUND" });
    assert.throws(function () { osUsers.resolveOsUserInfo("Not A User"); }, { code: "OS_USER_INVALID" });
    W.getentFailure = true;
    assert.throws(function () { osUsers.resolveOsUserInfo(GROUPED.name); }, { code: "OS_USER_LOOKUP_FAILED" });
  } finally {
    W = null;
  }
});

test("AC5 the identity lookup's own errors keep their meaning for the session identity", function () {
  var owner = require("../lib/identity/owner");
  var warnings = [];
  var warn = function (m) { warnings.push(m); };
  W = newWorld({ accounts: [] });
  try {
    assert.deepEqual(owner.resolveOwner("clay-nobody", osUsers.resolveOsUserInfo, warn), { unresolved: true });
    assert.deepEqual(warnings, [], "no such user is the expected outcome and is not logged");
    W.getentFailure = true;
    assert.deepEqual(owner.resolveOwner("clay-nobody", osUsers.resolveOsUserInfo, warn), { unresolved: true });
    assert.equal(warnings.length, 1, "a failed lookup is logged as unexpected");
  } finally {
    W = null;
  }
});

// --- Sessions with no owner, and os-users off ------------------------------------

test("a session with no ownerId is refused by the owner check", async function () {
  W = newWorld({});
  try {
    var b = makeBridge(true);
    await b.bridge.startQuery({ localId: 12, vendor: "claude", history: [] }, "hello", undefined, null);
    var codes = b.recorded.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.code; });
    assert.deepEqual(codes, ["OS_USER_SESSION_UNOWNED"]);
  } finally {
    W = null;
  }
});

test("AC7 os-users off: a terminal gets no uid, gid or account environment", async function () {
  W = newWorld({});
  try {
    await startTerminal(null);
    var call = W.calls[0];
    assert.equal(call.options.uid, undefined);
    assert.equal(call.options.gid, undefined);
    assert.equal(isSetpriv(call.command), false);
    assert.equal(call.options.env.HOME, process.env.HOME || os.homedir());
  } finally {
    W = null;
  }
});

test("AC7 os-users off: a skill install and a project clone keep the daemon's identity and environment", async function () {
  W = newWorld({ spawnExit: true });
  try {
    var res = await httpRound(ctxFor(false), "POST", "/api/install-skill", { id: "u1", role: "admin", username: "a" }, installOf("project"));
    assert.equal(res.status, 200);
    var install = W.calls.filter(function (c) { return c.command === process.execPath; })[0];
    assert.equal(install.options.uid, undefined);
    assert.equal(install.options.gid, undefined);
    assert.equal(install.options.env, undefined, "the daemon's own environment is inherited, as before");

    var bootstrap = require("../lib/project-bootstrap");
    assert.equal(bootstrap.resolveCreator(false, { linuxUser: "clay-plain" }), null);
    var spec = bootstrap.cloneSpawnSpec(null, { args: ["clone", "--", "u", "d"], envOverrides: { GIT_ALLOW_PROTOCOL: "https" } }, PROJ);
    assert.equal(spec.command, "git");
    assert.equal(spec.options.uid, undefined);
    assert.equal(spec.options.env[SENTINEL], process.env[SENTINEL]);
    bootstrap.initRepo({ osUsers: false, wsUser: { linuxUser: "clay-plain" }, targetDir: fs.mkdtempSync(path.join(SANDBOX, "off-")) });
    var init = W.calls.filter(function (c) { return c.command === "git" && c.args[0] === "init"; })[0];
    assert.equal(init.options.uid, undefined);
    assert.equal(init.options.env, undefined);
  } finally {
    W = null;
  }
});

test("AC7 os-users off: git reads run as the daemon, a file listing is served directly, and a Codex server is started as before", async function () {
  W = newWorld({});
  try {
    var repo = fs.mkdtempSync(path.join(SANDBOX, "off-repo-"));
    fs.mkdirSync(path.join(repo, ".git"));
    require("../lib/project-git").runGit(["log", "-1"], { cwd: repo, osUsers: false, exec: function (c, a, o) { record(c, a, o); return ""; } });
    assert.equal(W.calls[0].options.uid, undefined);
    assert.equal(W.calls[0].options.gid, undefined);

    fs.writeFileSync(path.join(PROJ, "visible.txt"), "x");
    var ws = fakeWs({ id: "u1", role: "admin", username: "a" });
    ctxFor(false).handleMessage(ws, { type: "fs_read", path: "visible.txt" });
    var read = ws.inbox.filter(function (m) { return m.type === "fs_read_result"; })[0];
    assert.equal(read.content, "x");
    assert.equal(W.calls.filter(function (c) { return c.command === process.execPath; }).length, 0, "no helper process was started");

    appServers.length = 0;
    var adapter = yoke.createAdapter({ vendor: "codex", cwd: PROJ, slug: "off", osUsers: false });
    await adapter.init({ cwd: PROJ, runtimeEnv: null });
    assert.equal(appServers.length, 1);
    assert.equal(appServers[0].opts.osUserInfo, undefined);
    await adapter.shutdown();
  } finally {
    W = null;
  }
});

// --- Project git routes (/api/git-dirty, /api/branches) -----------------------------
//
// Driven through the handler attachHTTP returns, with a repository on disk whose
// .git is the owner. One table: a row per route, run over the owner shapes.

// `account` answers for the person of the request: an account, null for no
// person, or a thrown refusal.
function routeHandler(cwd, osUsersOn, account) {
  return require("../lib/project-http").attachHTTP({
    cwd: cwd, slug: "git-routes", osUsers: osUsersOn,
    getOsUserInfoForReq: function () { return typeof account === "function" ? account() : account || null; },
  });
}

function gitRepo(prefix) {
  var repo = fs.mkdtempSync(path.join(SANDBOX, prefix));
  fs.mkdirSync(path.join(repo, ".git"));
  return repo;
}

function ownerOf(repo) {
  var st = fs.statSync(path.join(repo, ".git"));
  return { name: "repo-owner", uid: st.uid, gid: st.gid, home: "/home/repo-owner", shell: "/bin/bash", groups: [st.gid] };
}

function allGitCalls() {
  return W.calls.filter(function (c) { return c.command === "git" || (c.args || []).indexOf("git") !== -1; });
}

// The calls a request is made of, without the config reads around them.
function gitCalls() {
  return allGitCalls().filter(function (c) { return c.args.indexOf("config") === -1; });
}

var GIT_ROUTES = [
  {
    id: "GET /api/git-dirty", url: "/api/git-dirty", output: " M tracked.js\n?? untracked.js\n",
    argvs: [["status", "--porcelain"]],
    body: { dirty: true, files: ["M tracked.js"] },
    fallback: { dirty: false },
    extra: ["--ignore-submodules=dirty"],
    offBody: { dirty: false, files: [] },
  },
  {
    id: "GET /api/branches", url: "/api/branches", output: "origin/trunk\n",
    argvs: [["branch", "-a", "--format=%(refname:short)"], ["symbolic-ref", "refs/remotes/origin/HEAD", "--short"]],
    body: { branches: ["origin/trunk"], defaultBranch: "trunk" },
    fallback: { branches: ["main"], defaultBranch: "main" },
    offBody: { branches: [], defaultBranch: "" },
  },
];

var READ_ENV = ["GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL", "LC_ALL"];

GIT_ROUTES.forEach(function (route) {
  test(route.id + ": os-users on, git runs as the person who asks, with their uid, gid, groups and the minimal environment", async function () {
    var repo = gitRepo("route-repo-");
    W = newWorld({ accounts: [GROUPED], output: route.output });
    try {
      var person = osUsers.resolveOsUserInfo(GROUPED.name);
      var res = await withPath(true, function () { return httpRound(routeHandler(repo, true, person), "GET", route.url, userOf(GROUPED)); });
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), route.body);
      var calls = gitCalls();
      assert.equal(calls.length, route.argvs.length);
      allGitCalls().forEach(function (call) {
        var reading = call.args.indexOf("--get-all") !== -1 ? ["LC_ALL"] : READ_ENV;
        assert.deepEqual(problems(call, GROUPED, reading), []);
      });
      calls.forEach(function (call, i) {
        var argv = projectGit.buildArgs(route.argvs[i], []);
        assert.deepEqual(call.args.slice(-argv.length), argv);
        assert.deepEqual(call.args.filter(function (a) { return a.indexOf("--ignore-submodules") === 0; }), route.extra || []);
      });
    } finally {
      W = null;
    }
  });

  [
    { id: "no person", account: null, status: 200, says: /not fully resolved, so nothing was started/ },
    { id: "a person whose account cannot be used", account: function () { throw new osUsers.OsUserError("OS_USER_UNMAPPED", "No Linux account is mapped to this user, so nothing was started"); }, status: 403, says: /No Linux account is mapped/ },
  ].forEach(function (shape) {
    test(route.id + ": os-users on, " + shape.id + ", no git is started and the error is given", async function () {
      W = newWorld({ output: route.output });
      try {
        var res = await httpRound(routeHandler(gitRepo("route-nobody-"), true, shape.account), "GET", route.url, userOf(GROUPED));
        assert.equal(res.status, shape.status);
        assert.match(JSON.parse(res.body).error, shape.says);
        assert.deepEqual(allGitCalls(), [], "no git process under any identity");
      } finally {
        W = null;
      }
    });
  });

  test(route.id + ": a failure says why, and a folder without a repository answers as before", async function () {
    W = newWorld({ failOn: function () { return Object.assign(new Error("Command failed"), { stderr: "fatal: index file corrupt\n" }); } });
    try {
      var failed = await httpRound(routeHandler(gitRepo("route-broken-"), false), "GET", route.url, userOf(GROUPED));
      assert.deepEqual(JSON.parse(failed.body), { error: "fatal: index file corrupt" });
      var none = await httpRound(routeHandler(fs.mkdtempSync(path.join(SANDBOX, "route-none-")), false), "GET", route.url, userOf(GROUPED));
      assert.deepEqual(JSON.parse(none.body), route.fallback);
    } finally {
      W = null;
    }
  });

  test(route.id + ": os-users off, git is called exactly as before", async function () {
    var repo = gitRepo("route-off-");
    W = newWorld({});
    try {
      var res = await httpRound(routeHandler(repo, false), "GET", route.url, userOf(GROUPED));
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), route.offBody);
      var calls = gitCalls();
      assert.equal(calls.length, route.argvs.length);
      calls.forEach(function (call, i) {
        assert.equal(call.command, "git");
        assert.deepEqual(call.args, route.argvs[i]);
        assert.deepEqual(Object.keys(call.options).sort(), ["cwd", "encoding", "timeout"]);
        assert.equal(call.options.cwd, repo);
        assert.equal(call.options.encoding, "utf8");
      });
    } finally {
      W = null;
    }
  });
});

// --- Worktree and loop git calls (lib/worktree.js, lib/project-loop.js) --------------
//
// One table: a row per entry point, each listing the git calls it makes. Every
// row runs with os-users on (each call started as the repository owner), over the
// owner shapes (no repository, owner lookup fails: nothing is started and the
// call keeps its failure shape), and with os-users off (main's call, unchanged).

var projectGit = require("../lib/project-git");
var WRITE_ENV = ["LC_ALL", "LC_MESSAGES", "LANGUAGE"];
var WT_KEYS = ["cwd", "encoding", "stdio", "timeout"];
var wtSlugCount = 0;

function worktreeLib() { return require("../lib/worktree"); }

function fakeRelay() {
  var relay = { added: [], addProject: function (p, slug) { relay.added.push(slug); }, removeProject: function () {}, broadcastAll: function () {}, getProjects: function () { return []; } };
  return relay;
}

// A loop attached to `repo` with a prompt and a judge on disk, its sessions and
// messages recorded. The ten-minute watchdogs are never armed, so none outlives the test.
// `restarted`: a second engine on the saved state, which the harness leaves as loaded.
function loopHarness(repo, osUsersOn, restarted) {
  var noop = function () {};
  var h = { sent: [], broadcast: [], direct: [], started: [], sessions: new Map(), next: 1, made: [] };
  var ctx = {
    cwd: repo, slug: "loop-git", osUsers: osUsersOn, rights: require("./helpers/every-right"),
    sm: {
      sessions: h.sessions, setResolveLoopInfo: noop, saveSessionFile: noop, appendToSessionFile: noop, broadcastSessionList: noop,
      createSession: function (opts) {
        var s = {
          localId: h.next++, history: [], loop: {}, isProcessing: false,
          ownerId: (opts && opts.ownerId) || null, sessionVisibility: (opts && opts.sessionVisibility) || "shared",
        };
        h.made.push(s);
        h.sessions.set(s.localId, s);
        return s;
      },
      recordHistoryEntry: function (sess, obj) { sess.history.push(obj); },
    },
    sdk: { startQuery: function (session, text) { h.started.push({ session: session, text: text }); } },
    send: function (msg) { h.sent.push(msg); h.broadcast.push(msg); },
    sendTo: function (ws, msg) { h.sent.push(msg); h.direct.push({ ws: ws, msg: msg }); }, sendToSession: noop,
    pushModule: null, notificationsModule: null,
    getHubSchedules: function () { return []; }, getAllProjectSessions: function () { return []; },
    getStatus: noop, getLinuxUserForSession: function () { return null; }, onProcessingChanged: noop, hydrateImageRefs: noop,
  };
  h.sm = ctx.sm;
  h.engine = require("../lib/project-loop").attachLoop(ctx);
  h.engine.stopTimer();
  if (restarted) return h;
  var dir = path.join(repo, ".claude", "loops", "loop-git");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "Do the task.");
  fs.writeFileSync(path.join(dir, "JUDGE.md"), "It is done when it is done.");
  h.engine.loopState.loopId = "loop-git";
  h.engine.loopState.loopFilesId = "loop-git";
  // A prepared loop: only one of these is started or discarded by hand.
  h.engine.loopState.phase = "approval";
  return h;
}

function withoutWatchdogs(fn) {
  var original = global.setTimeout;
  global.setTimeout = function (f, delay) {
    if (delay >= 60000) return { unref: function () {} };
    return original.apply(this, arguments);
  };
  try { return fn(); } finally { global.setTimeout = original; }
}

function sentTypes(h) { return h.sent.map(function (m) { return m.type; }); }

function addCall(repo, withB) {
  var wt = path.join(repo, "feat");
  return { argv: withB ? ["worktree", "add", wt, "-b", "feat", "main"] : ["worktree", "add", wt, "feat"], timeout: 15000, keys: WT_KEYS };
}

var LIST = { argv: ["worktree", "list", "--porcelain"], read: true, timeout: 5000, keys: WT_KEYS };
var GIT_DIR = { argv: ["rev-parse", "--git-dir"], read: true, timeout: 5000, keys: WT_KEYS };
var COMMON_DIR = { argv: ["rev-parse", "--git-common-dir"], read: true, timeout: 5000, keys: WT_KEYS };

function listing(repo) { return "worktree " + repo + "\n\nworktree " + path.join(repo, "wt") + "\nHEAD 0\nbranch refs/heads/wt\n\n"; }

var WT_ROWS = [
  {
    id: "isWorktree: rev-parse --git-dir and --git-common-dir",
    output: function () { return ".git\n"; },
    calls: function () { return [GIT_DIR, COMMON_DIR]; },
    drive: function (c) { c.breakIt(); return worktreeLib().isWorktree(c.repo, c.opts()); },
    onResult: function (res) { assert.equal(res, false); },
    closedResult: function (res) { assert.equal(res, false); },
  },
  {
    id: "scanWorktrees: worktree list",
    asOwner: true,
    output: listing,
    calls: function () { return [LIST]; },
    drive: function (c) { c.breakIt(); return worktreeLib().scanWorktrees(c.repo, c.opts()); },
    onResult: function (res) { assert.deepEqual(res.map(function (w) { return w.dirName; }), ["wt"]); },
    // A search that could not be made answers null; no repository is none found.
    closedResult: function (res, repo, shape) { assert.deepEqual(res, shape.id === "no repository" ? [] : null); },
  },
  {
    id: "daemon-projects scanAndRegisterWorktrees: isWorktree and scan",
    asOwner: true,
    output: listing,
    // The list comes first. Without os-users mode this world's list is empty, and then nothing more is asked.
    calls: function (repo, listed) { return listed ? [LIST, GIT_DIR, COMMON_DIR] : [LIST]; },
    drive: function (c) {
      var dp = require("../lib/daemon-projects");
      var relay = fakeRelay();
      var slug = "wt-scan-" + (++wtSlugCount);
      c.breakIt();
      dp.scanAndRegisterWorktrees(relay, c.repo, slug, null, null, { osUsers: c.osUsers });
      dp.cleanupWorktreesForParent(relay, slug);
      return relay.added;
    },
    onResult: function (res) { assert.equal(res.length, 1); assert.match(res[0], /--wt$/); },
    closedResult: function (res) { assert.deepEqual(res, []); },
  },
  {
    id: "daemon-projects rescanWorktrees: scan",
    asOwner: true,
    output: listing,
    calls: function () { return [LIST]; },
    drive: function (c) {
      var dp = require("../lib/daemon-projects");
      var relay = fakeRelay();
      var slug = "wt-rescan-" + (++wtSlugCount);
      c.breakIt();
      dp.rescanWorktrees(relay, c.repo, slug, null, null, { osUsers: c.osUsers });
      dp.cleanupWorktreesForParent(relay, slug);
      return relay.added;
    },
    onResult: function (res) { assert.equal(res.length, 1); assert.match(res[0], /--wt$/); },
    closedResult: function (res) { assert.deepEqual(res, []); },
  },
  {
    id: "removeWorktree: resolve (worktree list) and worktree remove",
    output: listing,
    calls: function (repo) { return [LIST, { argv: ["worktree", "remove", path.join(repo, "wt")], timeout: 15000, keys: WT_KEYS }]; },
    drive: function (c) { c.breakIt(); return worktreeLib().removeWorktree(c.repo, "wt", c.opts()); },
    onResult: function (res) { assert.deepEqual(res, { ok: true }); },
    closedResult: function (res) { assert.equal(res.ok, false); assert.equal(typeof res.error, "string"); },
  },
  {
    id: "removeWorktree: git's locked message is still reported",
    output: listing,
    fail: { match: function (args) { return args.indexOf("remove") !== -1; }, stderr: "fatal: 'wt' is locked" },
    calls: function (repo) { return [LIST, { argv: ["worktree", "remove", path.join(repo, "wt")], timeout: 15000, keys: WT_KEYS }]; },
    drive: function (c) { c.breakIt(); return worktreeLib().removeWorktree(c.repo, "wt", c.opts()); },
    onResult: function (res) { assert.deepEqual(res, { ok: false, error: "Worktree is locked. Unlock it first with: git worktree unlock" }); },
    closedResult: function (res) { assert.equal(res.ok, false); },
  },
  {
    id: "removeWorktree: git's uncommitted-changes message is still reported",
    output: listing,
    fail: { match: function (args) { return args.indexOf("remove") !== -1; }, stderr: "fatal: 'wt' contains modified or untracked files" },
    calls: function (repo) { return [LIST, { argv: ["worktree", "remove", path.join(repo, "wt")], timeout: 15000, keys: WT_KEYS }]; },
    drive: function (c) { c.breakIt(); return worktreeLib().removeWorktree(c.repo, "wt", c.opts()); },
    onResult: function (res) { assert.deepEqual(res, { ok: false, error: "Worktree has uncommitted changes. Commit or discard them first." }); },
    closedResult: function (res) { assert.equal(res.ok, false); },
  },
  {
    id: "createWorktree: worktree add -b",
    output: function () { return ""; },
    calls: function (repo) { return [addCall(repo, true)]; },
    drive: function (c) { c.breakIt(); return worktreeLib().createWorktree(c.repo, "feat", "feat", "main", c.opts()); },
    onResult: function (res, repo) { assert.deepEqual(res, { ok: true, path: path.join(repo, "feat") }); },
    closedResult: function (res) { assert.equal(res.ok, false); },
  },
  {
    id: "createWorktree: worktree add when the branch exists",
    output: function () { return ""; },
    fail: { match: function (args) { return args.indexOf("-b") !== -1; }, stderr: "fatal: a branch named 'feat' already exists" },
    calls: function (repo) { return [addCall(repo, true), addCall(repo, false)]; },
    drive: function (c) { c.breakIt(); return worktreeLib().createWorktree(c.repo, "feat", "feat", "main", c.opts()); },
    onResult: function (res, repo) { assert.deepEqual(res, { ok: true, path: path.join(repo, "feat") }); },
    closedResult: function (res) { assert.equal(res.ok, false); },
  },
  {
    id: "loop start: rev-parse HEAD",
    loop: true,
    output: function () { return "abc123\n"; },
    calls: function () { return [{ argv: ["rev-parse", "HEAD"], read: true, timeout: 5000, keys: ["cwd", "encoding", "timeout"] }]; },
    drive: function (c) {
      var h = loopHarness(c.repo, c.osUsers);
      c.breakIt();
      withoutWatchdogs(function () { h.engine.startLoop({ maxIterations: 3, personId: c.personId() }); });
      return h;
    },
    onResult: function (h) {
      assert.equal(h.engine.loopState.baseCommit, "abc123");
      assert.ok(sentTypes(h).indexOf("loop_started") !== -1);
    },
    closedResult: function (h) {
      assert.ok(sentTypes(h).indexOf("loop_error") !== -1);
      assert.equal(h.engine.loopState.active, false);
      assert.deepEqual(h.started, []);
    },
  },
  {
    id: "loop judge: git diff and git log",
    loop: true,
    output: function () { return "abc123\n"; },
    callsBeforeBreak: 1,
    calls: function (repo, base) {
      return [
        { argv: ["rev-parse", "HEAD"], read: true, timeout: 5000, keys: ["cwd", "encoding", "timeout"] },
        { argv: ["diff", base], read: true, timeout: 30000, keys: ["cwd", "encoding", "maxBuffer", "timeout"] },
        { argv: ["log", "--oneline", base + "..HEAD"], read: true, timeout: 10000, keys: ["cwd", "encoding", "timeout"] },
      ];
    },
    drive: function (c) {
      var h = loopHarness(c.repo, c.osUsers);
      withoutWatchdogs(function () {
        h.engine.startLoop({ maxIterations: 3, personId: c.personId() });
        c.breakIt();
        var coder = h.started[0].session;
        coder.history.push({ type: "done", code: 0 });
        coder.onQueryComplete(coder);
      });
      return h;
    },
    onResult: function (h) {
      assert.ok(sentTypes(h).indexOf("loop_judging") !== -1);
      assert.match(h.started[1].text, /abc123/);
    },
    closedResult: function (h) {
      assert.ok(h.sent.some(function (m) { return m.type === "loop_error" && /git diff/.test(m.text); }));
      assert.ok(h.sent.some(function (m) { return m.type === "loop_finished" && m.reason === "error"; }));
      assert.equal(h.started.length, 1, "no judge session was started");
    },
  },
];

// What makes a row start nothing. `person` rows are asked for by a person,
// `owner` rows are the worktree search.
var WT_SHAPES = [
  { id: "no repository", rows: "owner", apply: function (repo) { fs.rmSync(path.join(repo, ".git"), { recursive: true }); } },
  { id: "owner lookup fails", rows: "owner", apply: function () { W.getentFailure = true; } },
  { id: "no person", rows: "person", apply: function (repo, who) { who.gone = true; } },
  {
    id: "the project's path is a link in a folder of another account",
    rows: "owner",
    apply: function (repo) {
      var holder = path.dirname(fs.realpathSync(repo));
      fs.renameSync(repo, repo + "-kept");
      fs.symlinkSync(repo + "-kept", repo);
      W.owners = {};
      W.owners[holder] = { uid: 61002 };
    },
  },
];

// The person who asks in the rows that have one.
var PERSON_ID = "u-" + GROUPED.name;

function runWtRow(row, osUsersOn, shape) {
  var repo = gitRepo("wt-repo-");
  var owner = ownerOf(repo);
  var who = { gone: false };
  var accounts = row.asOwner ? [owner] : [GROUPED];
  W = newWorld({ accounts: accounts, output: row.output(repo), users: {} });
  W.users[PERSON_ID] = userOf(GROUPED);
  if (row.fail) W.failOn = function (args) { return row.fail.match(args) ? Object.assign(new Error("git failed"), { stderr: row.fail.stderr }) : null; };
  var base = osUsersOn ? W.output.trim() : "";
  var res = withSetpriv(function () {
    return row.drive({
      repo: repo, osUsers: osUsersOn,
      opts: function () {
        if (!osUsersOn) return { osUsers: false };
        if (row.asOwner) return { osUsers: true, asOwner: true };
        return { osUsers: true, account: who.gone ? undefined : osUsers.resolveOsUserInfo(GROUPED.name) };
      },
      personId: function () { return who.gone ? null : PERSON_ID; },
      breakIt: function () {
        if (!shape) return;
        shape.apply(repo, who);
        // A running loop's person is taken away where it is recorded.
        if (who.gone) delete W.users[PERSON_ID];
      },
    });
  });
  return { repo: repo, account: accounts[0], res: res, want: row.calls(repo, base), calls: gitCalls() };
}

function withSetpriv(fn) {
  var saved = process.env.PATH;
  process.env.PATH = BIN_WITH;
  try { return fn(); } finally { process.env.PATH = saved; }
}

WT_ROWS.forEach(function (row) {
  var runsAs = row.asOwner ? "the repository owner" : "the person who asks";
  test(row.id + ": os-users on, every git call runs as " + runsAs + " with its argv and timeout", function () {
    try {
      var r = runWtRow(row, true, null);
      row.onResult(r.res, r.repo);
      assert.equal(r.calls.length, r.want.length);
      r.calls.forEach(function (call, i) {
        var want = r.want[i];
        assert.deepEqual(problems(call, r.account, want.read ? READ_ENV : WRITE_ENV), [], "call " + i);
        var argv = want.read ? projectGit.buildArgs(want.argv, []) : want.argv;
        assert.deepEqual(call.args.slice(-argv.length), argv);
        assert.equal(call.options.timeout, want.timeout);
        assert.equal(call.options.cwd, r.repo);
        if (!want.read) assert.deepEqual(call.options.stdio, ["pipe", "pipe", "pipe"]);
      });
    } finally {
      W = null;
    }
  });

  WT_SHAPES.filter(function (shape) { return shape.rows === (row.asOwner ? "owner" : "person"); }).forEach(function (shape) {
    test(row.id + ": os-users on, " + shape.id + ", no git is started and the failure shape is kept", function () {
      try {
        var r = runWtRow(row, true, shape);
        row.closedResult(r.res, r.repo, shape);
        assert.equal(r.calls.length, row.callsBeforeBreak || 0, "no git process without somebody to run it as");
      } finally {
        W = null;
      }
    });
  });

  test(row.id + ": os-users off, git is called exactly as before", function () {
    try {
      var r = runWtRow(row, false, null);
      assert.equal(r.calls.length, r.want.length);
      r.calls.forEach(function (call, i) {
        var want = r.want[i];
        assert.equal(call.command, "git");
        assert.deepEqual(call.args, want.argv);
        assert.deepEqual(Object.keys(call.options).sort(), want.keys);
        assert.equal(call.options.cwd, r.repo);
        assert.equal(call.options.timeout, want.timeout);
      });
    } finally {
      W = null;
    }
  });
});

// --- A loop's person ----------------------------------------------------------------
//
// One table, driven through the loop's own messages, schedule trigger and
// resume. u-grouped and u-plain are two people with an account each.

var NOW_YOURS = "This loop runs as your account from now on, with the text it has now.";
var NOT_RUN = /^This loop does not run: .* Start it, or save its schedule, and it runs as you\.$/;

function personSocket(h, acct) {
  var ws = { readyState: 1, _clagenticUser: userOf(acct) };
  return function (msg) { return withSetpriv(function () { return withoutWatchdogs(function () { return h.engine.handleLoopMessage(ws, msg); }); }); };
}

function loopWorld(fn) {
  W = newWorld({ accounts: [GROUPED, PLAIN], output: "abc123\n", users: {} });
  [GROUPED, PLAIN].forEach(function (a) { W.users["u-" + a.name] = userOf(a); });
  // The stand-in setpriv is found first, for the accounts with groups.
  var path0 = process.env.PATH;
  process.env.PATH = BIN_WITH + path.delimiter + path0;
  function restore() { W = null; process.env.PATH = path0; }
  var out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  return Promise.resolve(out).finally(restore);
}

function asked(h, from) {
  return h.sent.slice(from || 0).filter(function (m) { return m.type === "loop_text_confirm"; });
}

// The person's page: sends a request and, when asked to take the files on,
// says yes. Returns the question, if there was one.
function answering(h, acct) {
  var send = personSocket(h, acct);
  return function (msg) {
    var from = h.sent.length;
    send(msg);
    var ask = asked(h, from)[0];
    if (ask) send(Object.assign({}, ask.request, { seenText: ask.fingerprint }));
    return ask;
  };
}

function loopPath(h, name) { return path.join(h.repo, ".claude", "loops", "loop_rec", name); }

function toasts(h) { return h.sent.filter(function (m) { return m.type === "toast"; }).map(function (m) { return m.message; }); }

// A loop with a yearly schedule; with a person, one who has taken its text on.
// `before` changes the files first.
function loopCase(personId, osUsersOn, before) {
  var repo = gitRepo("person-repo-");
  var h = loopHarness(repo, osUsersOn !== false);
  var dir = path.join(repo, ".claude", "loops", "loop_rec");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PROMPT.md"), "Do the task.");
  fs.writeFileSync(path.join(dir, "JUDGE.md"), "It is done when it is done.");
  h.engine.loopState.loopId = "loop_rec";
  h.engine.loopState.loopFilesId = null;
  h.engine.loopRegistry.register({ id: "loop_rec", name: "rec", cron: "0 0 1 1 *", source: "task", personId: personId });
  h.record = function () { return h.engine.loopRegistry.getById("loop_rec"); };
  h.repo = repo;
  if (before) before(dir);
  var person = [GROUPED, PLAIN].filter(function (a) { return "u-" + a.name === personId; })[0];
  if (person && osUsersOn !== false) {
    answering(h, person)({ type: "loop_registry_update", id: "loop_rec", data: { cron: "0 0 1 1 *" } });
    h.sent.length = 0;
  }
  return h;
}

function ran(h, acct) {
  assert.equal(h.made.length, 1, "one session");
  assert.equal(h.made[0].ownerId, "u-" + acct.name);
  var calls = gitCalls();
  assert.ok(calls.length > 0);
  calls.forEach(function (call) { assert.deepEqual(problems(call, acct, READ_ENV), []); });
}

var U_GROUPED = "u-" + GROUPED.name;

var LOOP_PERSON_ROWS = [
  { id: "a loop started by a person runs as that person", drive: function () {
    var h = loopCase(null);
    answering(h, PLAIN)({ type: "loop_start", maxIterations: 1 });
    ran(h, PLAIN);
    assert.equal(h.record().personId, "u-" + PLAIN.name);
  } },
  { id: "a loop run again runs as the person who ran it again", drive: function () {
    var h = loopCase(U_GROUPED);
    answering(h, PLAIN)({ type: "loop_registry_rerun", id: "loop_rec" });
    ran(h, PLAIN);
    assert.deepEqual(toasts(h), [NOW_YOURS]);
  } },
  { id: "a loop resumed after a restart goes on as the run's own person", drive: function () {
    var h = loopCase(U_GROUPED);
    Object.assign(h.engine.loopState, { active: true, phase: "executing", iteration: 1, maxIterations: 3, personId: "u-" + PLAIN.name, promptText: "Do the task.", judgeText: "Done." });
    withSetpriv(function () { withoutWatchdogs(function () { h.engine.resumeLoop(); }); });
    assert.equal(h.made[0].ownerId, "u-" + PLAIN.name);
  } },
  { id: "a loop started by its schedule runs as the person recorded for it", drive: function () {
    var h = loopCase(U_GROUPED);
    var rec = h.record();
    rec.nextRunAt = Date.now() - 1000;
    rec.enabled = true;
    withSetpriv(function () { withoutWatchdogs(function () { h.engine.loopRegistry.startTimer(); h.engine.loopRegistry.stopTimer(); }); });
    ran(h, GROUPED);
  } },
  { id: "a schedule without a person does not run, says why in the loop's error, the run's result and the list, and runs once saved", drive: function () {
    var h = loopCase(null);
    var rec = h.record();
    rec.nextRunAt = Date.now() - 1000;
    h.engine.loopRegistry.startTimer();
    h.engine.loopRegistry.stopTimer();
    assert.equal(h.made.length, 0);
    assert.deepEqual(allGitCalls(), []);
    var said = h.sent.filter(function (m) { return m.type === "loop_error"; })[0].text;
    assert.match(said, NOT_RUN);
    assert.equal(h.record().lastRunResult, said);
    assert.equal(h.engine.getSchedules()[0].notRunning, said);
    answering(h, PLAIN)({ type: "loop_registry_update", id: "loop_rec", data: { cron: "0 0 1 1 *" } });
    assert.equal(h.engine.getSchedules()[0].notRunning, undefined);
    assert.equal(h.record().personId, "u-" + PLAIN.name);
    var next = loopHarness(h.repo, true);
    tickWithSetpriv(next);
    ran(next, PLAIN);
  } },
  { id: "a schedule whose person is gone does not run", drive: function () {
    var h = loopCase("u-nobody");
    var rec = h.record();
    rec.nextRunAt = Date.now() - 1000;
    h.engine.loopRegistry.startTimer();
    h.engine.loopRegistry.stopTimer();
    assert.match(h.record().lastRunResult, /its person no longer has a user record/);
    assert.deepEqual(allGitCalls(), []);
  } },
  { id: "a saved loop without a person is not resumed", drive: function () {
    var h = loopCase(null);
    Object.assign(h.engine.loopState, { active: true, phase: "executing", iteration: 1, maxIterations: 3 });
    h.engine.resumeLoop();
    assert.equal(h.made.length, 0);
    assert.equal(h.engine.loopState.active, false);
  } },
  { id: "a queued message is taken from the loop's person only", drive: function () {
    var h = loopCase(null);
    answering(h, PLAIN)({ type: "loop_start", maxIterations: 1 });
    personSocket(h, GROUPED)({ type: "loop_message", text: "hello" });
    assert.deepEqual(h.engine.loopState.pendingUserMessages, []);
    personSocket(h, PLAIN)({ type: "loop_message", text: "hello" });
    assert.equal(h.engine.loopState.pendingUserMessages.length, 1);
  } },
];

// What another person's messages do to the record of A's loop: `claims` makes it
// theirs and tells them; without it the loop stays A's and nothing is said.
[
  { id: "a new time", msg: { type: "loop_registry_update", data: { cron: "0 1 1 1 *" } }, claims: true },
  { id: "a save without a change", msg: { type: "loop_registry_update", data: { cron: "0 0 1 1 *" } }, claims: true },
  { id: "the tool approval setting", msg: { type: "loop_registry_update", data: { approveToolsAutomatically: false } }, claims: true },
  { id: "pausing it", msg: { type: "loop_registry_toggle" }, claims: false },
  { id: "removing it", msg: { type: "loop_registry_remove" }, claims: false, gone: true },
  { id: "its prompt", msg: { type: "loop_registry_save_files", prompt: "other" }, claims: true },
  { id: "a new name", msg: { type: "loop_registry_rename", name: "renamed" }, claims: false },
  { id: "a new name and colour", msg: { type: "loop_registry_update", data: { name: "renamed", color: "red" } }, claims: false },
].forEach(function (change) {
  LOOP_PERSON_ROWS.push({ id: "another person's change of a loop, " + change.id + (change.claims ? ", makes it theirs" : ", leaves it"), drive: function () {
    var h = loopCase(U_GROUPED);
    var ask = answering(h, PLAIN)(Object.assign({ id: "loop_rec" }, change.msg));
    assert.equal(!!ask, change.claims, "asked only when it makes the loop theirs");
    if (change.gone) assert.equal(h.record(), null);
    else assert.equal(h.record().personId, change.claims ? "u-" + PLAIN.name : U_GROUPED);
    assert.deepEqual(toasts(h), change.claims ? [NOW_YOURS] : []);
  } });
});

LOOP_PERSON_ROWS.push(
  { id: "the sentence: said on a change of person, not for the same person, never without os-users mode", drive: function () {
    var h = loopCase(U_GROUPED);
    var save = { type: "loop_registry_update", id: "loop_rec", data: { cron: "0 1 1 1 *" } };
    answering(h, PLAIN)(save);
    assert.equal(answering(h, PLAIN)(save), undefined, "what they took on is not asked about again");
    assert.deepEqual(toasts(h), [NOW_YOURS]);
    var off = loopCase(null, false);
    personSocket(off, PLAIN)(save);
    assert.deepEqual(toasts(off), []);
  } },
  { id: "without os-users mode a loop without a person runs, its session made as before", drive: function () {
    var h = loopCase(null, false);
    withoutWatchdogs(function () { h.engine.startLoop({ maxIterations: 1 }); });
    assert.equal(h.made[0].ownerId, null);
    assert.ok(gitCalls().length > 0, "a git call was recorded");
    gitCalls().forEach(function (call) { assert.equal(call.command, "git"); assert.equal(call.options.uid, undefined); });
  } }
);

// Who sees a session in the list, by the rule the console applies.
function seenBy(session, userId) {
  var permissions = require("../lib/users-permissions").attachPermissions({
    loadUsers: function () { return { users: [] }; }, saveUsers: function () {},
    findUserById: function (id) { return { id: id, role: "admin" }; },
  });
  return permissions.canAccessSession(userId, session, { visibility: "public" });
}

function assertPrivateTo(h, acct) {
  assert.ok(h.made.length > 0);
  h.made.forEach(function (session) {
    assert.equal(seenBy(session, "u-" + acct.name), true);
    assert.equal(seenBy(session, "u-somebody-else"), false);
  });
}

function refusedByTick(h) {
  h.engine.loopRegistry.getById("loop_rec").nextRunAt = Date.now() - 1000;
  h.engine.loopRegistry.startTimer();
  h.engine.loopRegistry.stopTimer();
}

LOOP_PERSON_ROWS.push(
  { id: "the sessions of a running loop are its person's alone", drive: function () {
    var h = loopCase(null);
    answering(h, PLAIN)({ type: "loop_start", maxIterations: 2 });
    withSetpriv(function () { withoutWatchdogs(function () {
      var coder = h.made[0];
      coder.history.push({ type: "done", code: 0 });
      coder.onQueryComplete(coder);
    }); });
    assert.equal(h.made.length, 2, "coder and judge");
    assertPrivateTo(h, PLAIN);
  } },
  { id: "the session that writes a loop's files is its person's alone", drive: function () {
    var h = loopCase(null);
    personSocket(h, PLAIN)({ type: "ralph_wizard_complete", data: { name: "n", task: "t" } });
    h.engine.stopClaudeDirWatch();
    assertPrivateTo(h, PLAIN);
  } }
);

[["a number of runs", { recurrenceEnd: { type: "after", count: 1 } }], ["the runs of a day", { intervalEnd: { type: "after", count: 1 } }]].forEach(function (end) {
  LOOP_PERSON_ROWS.push({ id: "a refused run is not counted towards " + end[0], drive: function () {
    var h = loopCase(null);
    h.engine.loopRegistry.updateRecord("loop_rec", end[1]);
    refusedByTick(h);
    assert.equal(h.record().runs.length, 1, "the refusal is in the runs");
    answering(h, PLAIN)({ type: "loop_registry_update", id: "loop_rec", data: { cron: "0 0 1 1 *" } });
    var next = loopHarness(h.repo, true);
    withSetpriv(function () { withoutWatchdogs(function () { refusedByTick(next); }); });
    assert.equal(next.made.length, 1, "the schedule still runs");
  } });
});

LOOP_PERSON_ROWS.push({ id: "saving a task leaves another's schedule of it with them, who takes the new text on before it runs", drive: function () {
  var h = loopCase(U_GROUPED);
  var theirs = h.engine.loopRegistry.register({ name: "theirs", cron: "0 0 1 1 *", source: "schedule", linkedTaskId: "loop_rec", personId: "u-" + PLAIN.name });
  answering(h, PLAIN)({ type: "loop_registry_update", id: theirs.id, data: { cron: "0 0 1 1 *" } });
  answering(h, GROUPED)({ type: "loop_registry_save_files", id: "loop_rec", prompt: "the new text" });
  assert.equal(h.engine.loopRegistry.getById(theirs.id).personId, "u-" + PLAIN.name);
  h.engine.loopRegistry.getById(theirs.id).nextRunAt = Date.now() - 1000;
  withSetpriv(function () { withoutWatchdogs(function () { h.engine.loopRegistry.startTimer(); h.engine.loopRegistry.stopTimer(); }); });
  assert.equal(h.made.length, 0, "nothing runs");
  assert.match(h.engine.loopRegistry.getById(theirs.id).lastRunResult, FILES_CHANGED);
} });

// A schedule moved by somebody through the console's own handler and server:
// it becomes the mover's, who is told in os-users mode only.
[
  { id: "one schedule", msg: function (from, to) { return { type: "schedule_move", recordId: "loop_moved", fromSlug: from, toSlug: to }; } },
  { id: "all schedules of a removed project", msg: function (from, to) { return { type: "remove_project", slug: from, moveTasksTo: to }; } },
].forEach(function (move) {
  [true, false].forEach(function (on) {
    LOOP_PERSON_ROWS.push({ id: "moving " + move.id + " makes the mover its person" + (on ? "" : ", without a sentence outside os-users mode"), drive: function () {
      var relay = require("../lib/server").createServer({
        osUsers: on,
        onGetProjectAccess: function (slug) { return { slug: slug, visibility: "public" }; },
        onRemoveProject: function () { return { ok: true }; },
      });
      var slugs = ["from", "to"].map(function (name) {
        var slug = "move-" + name + "-" + (++wtSlugCount);
        var repo = gitRepo(slug);
        fs.mkdirSync(path.join(repo, ".claude", "loops", "loop_moved"), { recursive: true });
        fs.writeFileSync(path.join(repo, ".claude", "loops", "loop_moved", "PROMPT.md"), "Do the task.");
        relay.addProject(repo, slug);
        return slug;
      });
      try {
        relay.getProject(slugs[0]).importSchedule({ id: "loop_moved", name: "m", cron: "0 0 1 1 *", source: "task", personId: "u-" + GROUPED.name, textPrint: "taken-before" });
        var ws = fakeWs(userOf(PLAIN));
        ws._clagenticAuthenticated = true;
        relay.getProject(slugs[0]).handleMessage(ws, move.msg(slugs[0], slugs[1]));
        var moved = relay.getProject(slugs[1]).getSchedules();
        assert.equal(moved.length, 1);
        assert.equal(moved[0].personId, "u-" + PLAIN.name);
        assert.equal(moved[0].textPrint, undefined);
        if (on) assert.match(moved[0].notRunning, /its text has to be taken on once/);
        else assert.equal(moved[0].notRunning, undefined);
        assert.deepEqual(ws.inbox.filter(function (m) { return m.type === "toast"; }).map(function (m) { return m.message; }), on ? [NOW_YOURS] : []);
        if (!on) return;
        var repo = relay.getProject(slugs[1]).getStatus().path;
        function due() {
          var there = loopHarness(repo, true, true);
          there.engine.loopRegistry.getById("loop_moved").nextRunAt = Date.now() - 1000;
          withSetpriv(function () { withoutWatchdogs(function () { there.engine.loopRegistry.startTimer(); there.engine.loopRegistry.stopTimer(); }); });
          return there;
        }
        var there = due();
        assert.equal(there.made.length, 0, "due, and not taken on");
        assert.match(there.engine.loopRegistry.getById("loop_moved").lastRunResult, /its text has to be taken on once/);
        answering(there, PLAIN)({ type: "loop_registry_update", id: "loop_moved", data: { cron: "0 0 1 1 *" } });
        assert.equal(due().made[0].ownerId, "u-" + PLAIN.name);
      } finally {
        relay.destroyAll();
      }
    } });
  });
});

// --- The text a person took on --------------------------------------------------

function linkTo(file, target) {
  fs.rmSync(file);
  fs.symlinkSync(target, file);
}

function put(name, text) { return function (dir) { fs.writeFileSync(path.join(dir, name), text); }; }
function drop(name) { return function (dir) { fs.rmSync(path.join(dir, name)); }; }

function tickWithSetpriv(h) { withSetpriv(function () { withoutWatchdogs(function () { refusedByTick(h); }); }); }

// Ends the turn of the run's latest session, as the bridge does.
function endTurn(h, reply) {
  withSetpriv(function () { withoutWatchdogs(function () {
    var s = h.made[h.made.length - 1];
    if (reply) s.history.push({ type: "delta", text: reply });
    s.history.push({ type: "done", code: 0 });
    s.onQueryComplete(s);
  }); });
}

var FILES_CHANGED = /its files have changed since its person took them on\. Starting it, or saving it or its schedule, takes them on\./;
var SETTINGS_JSON = JSON.stringify({ maxIterations: 1 });

[
  { id: "PROMPT.md", change: put("PROMPT.md", "Do the task!") },
  { id: "JUDGE.md", change: put("JUDGE.md", "It is done when it is done!") },
  { id: "LOOP.json", before: put("LOOP.json", SETTINGS_JSON), change: put("LOOP.json", JSON.stringify({ maxIterations: 2 })) },
  { id: "a file that was added", change: put("LOOP.json", "") },
  { id: "a file that was removed", change: drop("JUDGE.md") },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "a scheduled loop does not run when its files differ: " + row.id, drive: function () {
    var h = loopCase(U_GROUPED, true, row.before);
    row.change(path.join(h.repo, ".claude", "loops", "loop_rec"));
    tickWithSetpriv(h);
    assert.equal(h.made.length, 0);
    assert.deepEqual(allGitCalls(), []);
    var said = h.sent.filter(function (m) { return m.type === "loop_error"; })[0].text;
    assert.match(said, FILES_CHANGED);
    assert.equal(h.record().lastRunResult, said);
    assert.equal(h.engine.getSchedules()[0].notRunning, said);
    assert.equal(h.record().runs[0].refused, true);
    assert.equal(h.engine.loopState.loopId, "loop_rec", "the loop's state is left as it was");
    assert.equal(h.engine.loopState.wizardData, null);
  } });
  LOOP_PERSON_ROWS.push({ id: "a scheduled loop runs as its person with unchanged files: the twin of " + row.id, drive: function () {
    var h = loopCase(U_GROUPED, true, row.before);
    tickWithSetpriv(h);
    ran(h, GROUPED);
    assert.equal(h.started[0].text, "Do the task.");
  } });
});

LOOP_PERSON_ROWS.push(
  { id: "files changed after they were read are not the ones that run", drive: function () {
    var h = loopCase(U_GROUPED, true, put("LOOP.json", JSON.stringify({ settings: { model: "taken" } })));
    W.onRun = function (args) {
      if (args.indexOf("rev-parse") === -1) return;
      put("PROMPT.md", "later prompt")(path.dirname(loopPath(h, "x")));
      put("JUDGE.md", "later judge")(path.dirname(loopPath(h, "x")));
      put("LOOP.json", JSON.stringify({ settings: { model: "later" } }))(path.dirname(loopPath(h, "x")));
      linkTo(loopPath(h, "PROMPT.md"), loopPath(h, "JUDGE.md"));
    };
    h.engine.loopRegistry.updateRecord("loop_rec", { maxIterations: 2 });
    tickWithSetpriv(h);
    assert.equal(h.started[0].text, "Do the task.");
    assert.equal(h.made[0].loopSettings.model, "taken");
    endTurn(h);
    assert.match(h.started[1].text, /It is done when it is done\./);
    assert.equal(h.made[1].loopSettings.model, "taken");
  } },
  { id: "a schedule of an earlier version is listed as not running until its text is taken on", drive: function () {
    var h = loopCase(null);
    h.engine.loopRegistry.updateRecord("loop_rec", { personId: U_GROUPED });
    assert.match(h.engine.getSchedules()[0].notRunning, /its text has to be taken on once/);
    tickWithSetpriv(h);
    assert.equal(h.made.length, 0);
    assert.ok(answering(h, GROUPED)({ type: "loop_registry_update", id: "loop_rec", data: { cron: "0 0 1 1 *" } }));
    assert.equal(h.engine.getSchedules()[0].notRunning, undefined);
    assert.equal(h.engine.getSchedules()[0].textPrint, undefined, "the fingerprint is not sent to clients");
    var next = loopHarness(h.repo, true);
    tickWithSetpriv(next);
    ran(next, GROUPED);
  } },
  { id: "a saved prompt is what the schedule runs next", drive: function () {
    var h = loopCase(U_GROUPED);
    assert.equal(answering(h, GROUPED)({ type: "loop_registry_save_files", id: "loop_rec", prompt: "saved text" }), undefined);
    tickWithSetpriv(h);
    ran(h, GROUPED);
    assert.equal(h.started[0].text, "saved text");
  } },
  { id: "settings saved at a start after a scheduled run bind every record of the files they are saved in", drive: function () {
    var h = loopCase(U_GROUPED);
    var send = answering(h, PLAIN);
    send({ type: "schedule_create", data: { name: "s", taskId: "loop_rec", cron: "0 0 1 1 *" } });
    var made = h.engine.loopRegistry.getAll().filter(function (r) { return r.source === "schedule"; })[0];
    Object.assign(h.engine.loopState, { loopId: made.id, loopFilesId: "loop_rec" });
    send({ type: "loop_start", maxIterations: 1, settings: { model: "m" } });
    assert.equal(h.record().personId, "u-" + PLAIN.name, "the task whose folder the settings are in");
    assert.equal(made.personId, "u-" + PLAIN.name);
    assert.equal(made.textPrint, h.record().textPrint);
  } }
);

// Everything somebody can do that makes a loop theirs: asked first, and nothing
// happens without the yes.
[
  { id: "start it", msg: { type: "loop_start", maxIterations: 1, settings: { model: "m" }, approveToolsAutomatically: false } },
  { id: "run it again", msg: { type: "loop_registry_rerun", id: "loop_rec" } },
  { id: "save a file", msg: { type: "loop_registry_save_files", id: "loop_rec", prompt: "other" } },
  { id: "save its settings", msg: { type: "loop_registry_save_files", id: "loop_rec", settings: { model: "m" } } },
  { id: "change its schedule", msg: { type: "loop_registry_update", id: "loop_rec", data: { cron: "0 1 1 1 *" } } },
  { id: "switch its schedule on", set: { enabled: false }, msg: { type: "loop_registry_toggle", id: "loop_rec" } },
  { id: "make a schedule for it", msg: { type: "schedule_create", data: { name: "s", taskId: "loop_rec", cron: "0 0 1 1 *" } } },
  { id: "turn it into a task", set: { source: "ralph" }, msg: { type: "loop_registry_convert", id: "loop_rec" } },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "asks before another person may " + row.id, drive: function () {
    var h = loopCase(U_GROUPED);
    if (row.set) h.engine.loopRegistry.updateRecord("loop_rec", row.set);
    h.sent.length = 0;
    function state() {
      return JSON.stringify([h.engine.loopRegistry.getAll(), ["PROMPT.md", "JUDGE.md", "LOOP.json"].map(function (n) {
        return fs.existsSync(loopPath(h, n)) ? fs.readFileSync(loopPath(h, n), "utf8") : null;
      })]);
    }
    var before = state();
    var send = personSocket(h, PLAIN);
    send(row.msg);
    var ask = asked(h)[0];
    assert.ok(ask, "asked");
    assert.equal(ask.prompt, "Do the task.");
    assert.ok(ask.reason);
    assert.deepEqual(h.sent.map(function (m) { return m.type; }), ["loop_text_confirm"], "only their page is told");
    assert.equal(state(), before);
    assert.equal(h.made.length, 0);
    assert.deepEqual(allGitCalls(), []);
    put("PROMPT.md", "changed meanwhile")(path.dirname(loopPath(h, "x")));
    send(Object.assign({}, ask.request, { seenText: ask.fingerprint }));
    assert.equal(asked(h).length, 2, "asks again for other files");
    send(Object.assign({}, ask.request, { seenText: asked(h)[1].fingerprint }));
    assert.equal(asked(h).length, 2);
    var theirs = h.engine.loopRegistry.getAll().filter(function (r) { return r.personId === "u-" + PLAIN.name; });
    assert.equal(theirs.length, 1);
    assert.equal(theirs[0].textPrint, require("../lib/loop-files").read(path.dirname(loopPath(h, "x"))).fingerprint);
  } });
});

// For rows whose turns start from timers: no watchdog is armed until the row ends.
function unwatched(fn) {
  var armed = global.setTimeout;
  global.setTimeout = function (f, delay) { return delay >= 60000 ? { unref: function () {} } : armed.apply(this, arguments); };
  return Promise.resolve(fn()).finally(function () { global.setTimeout = armed; });
}

// A run in progress: what happens to its record and files does not reach it.
function stateFile(repo) {
  var dir = path.join(require("../lib/config").CONFIG_DIR, "loops");
  return path.join(dir, require("../lib/utils").resolveEncodedFile(dir, repo, ".json") + ".json");
}

function savedWhen(repo, check) {
  function read() {
    try { return JSON.parse(fs.readFileSync(stateFile(repo), "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; return null; }
  }
  return until(function () { var s = read(); return !!s && check(s); }, "the saved state").then(read);
}

[
  { id: "its record is changed", change: function (h) { h.engine.loopRegistry.updateRecord("loop_rec", { approveToolsAutomatically: false }); } },
  { id: "its record is moved to another person", change: function (h) { h.engine.loopRegistry.updateRecord("loop_rec", { personId: U_GROUPED }); } },
  { id: "its record is removed and its files are saved", change: function (h) { h.engine.loopRegistry.remove("loop_rec"); put("PROMPT.md", "saved by another")(path.dirname(loopPath(h, "x"))); } },
  { id: "its files are changed", change: function (h) { put("PROMPT.md", "later prompt")(path.dirname(loopPath(h, "x"))); drop("JUDGE.md")(path.dirname(loopPath(h, "x"))); } },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "a restart goes on with the run as it was when " + row.id, drive: async function () {
    var h = loopCase(U_GROUPED);
    var send = answering(h, PLAIN);
    send({ type: "loop_start", maxIterations: 2 });
    send({ type: "loop_message", text: "queued words" });
    row.change(h);
    await savedWhen(h.repo, function (s) { return s.pendingUserMessages.length === 1; });
    assert.equal(fs.statSync(stateFile(h.repo)).mode & 0o777, 0o600);
    var next = loopHarness(h.repo, true, true);
    withSetpriv(function () { withoutWatchdogs(function () { next.engine.resumeLoop(); }); });
    assert.equal(next.made[0].ownerId, "u-" + PLAIN.name);
    assert.equal(next.started[0].text, "Do the task.");
    assert.equal(next.made[0].loop.approveTools, true);
    assert.ok(next.made[0].history.some(function (m) { return m.text === "queued words"; }));
    endTurn(next);
    assert.match(next.started[1].text, /It is done when it is done\./);
  } });
});

[
  { id: "passing", end: function (h) { endTurn(h); endTurn(h, "PASS: ok"); } },
  { id: "its limit", iterations: 2, result: "max_iterations", end: async function (h) {
    for (var i = 1; i <= 2; i++) {
      await until(function () { return h.made.length === 2 * i - 1; }, "iteration " + i);
      endTurn(h);
      endTurn(h, "FAIL: not yet");
    }
  } },
  { id: "a stop", end: function (h) { personSocket(h, PLAIN)({ type: "loop_stop" }); endTurn(h); } },
  { id: "an error", end: function (h) { W.failOn = function (args) { return args.indexOf("diff") !== -1 ? new Error("diff failed") : null; }; endTurn(h); } },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "the text of a run is no longer saved once it ends by " + row.id, drive: function () {
    return unwatched(async function () {
      var h = loopCase(U_GROUPED);
      answering(h, PLAIN)({ type: "loop_start", maxIterations: row.iterations || 3 });
      await savedWhen(h.repo, function (s) { return s.promptText === "Do the task."; });
      await row.end(h);
      var saved = await savedWhen(h.repo, function (s) { return s.active === false; });
      assert.equal(saved.promptText, undefined);
      assert.equal(saved.judgeText, undefined);
      if (row.result) assert.equal(h.record().lastRunResult, row.result);
    });
  } });
});

LOOP_PERSON_ROWS.push({ id: "a saved run without its text is not resumed and says why", drive: async function () {
  var h = loopCase(U_GROUPED);
  Object.assign(h.engine.loopState, { active: true, phase: "executing", iteration: 1, maxIterations: 3, personId: U_GROUPED, promptText: null, judgeText: null });
  withSetpriv(function () { h.engine.resumeLoop(); });
  assert.equal(h.made.length, 0);
  assert.match(h.record().lastRunResult, /the text of this run was not saved with it/);
  var saved = await savedWhen(h.repo, function (s) { return s.active === false; });
  assert.equal(saved.promptText, undefined);
} });

LOOP_PERSON_ROWS.push({ id: "a person and a fingerprint stay together when the mode is off meanwhile", drive: function () {
  var h = loopCase(U_GROUPED);
  var off = loopHarness(h.repo, false, true);
  personSocket(off, PLAIN)({ type: "loop_registry_update", id: "loop_rec", data: { cron: "0 1 1 1 *" } });
  assert.deepEqual([asked(off).length, toasts(off).length], [0, 0], "nothing is asked or shown");
  assert.equal(off.engine.getSchedules()[0].notRunning, undefined);
  var on = loopHarness(h.repo, true, true);
  assert.match(on.engine.getSchedules()[0].notRunning, /its text has to be taken on once/);
  tickWithSetpriv(on);
  assert.equal(on.made.length, 0);
  assert.match(on.engine.loopRegistry.getById("loop_rec").lastRunResult, /its text has to be taken on once/);
  assert.ok(answering(on, PLAIN)({ type: "loop_registry_update", id: "loop_rec", data: { cron: "0 1 1 1 *" } }));
  var next = loopHarness(h.repo, true, true);
  tickWithSetpriv(next);
  ran(next, PLAIN);
} });

// A schedule that waits behind a running loop, in os-users mode and without.
[
  { id: "runs when nothing changed", on: true, runs: U_GROUPED },
  { id: "does not run with other files", on: true, change: function (h) { put("PROMPT.md", "later")(path.dirname(loopPath(h, "x"))); }, refused: true },
  { id: "runs as the person its record has by then", on: true, change: function (h) { h.engine.loopRegistry.updateRecord("loop_rec", { personId: "u-" + PLAIN.name, textPrint: h.record().textPrint }); }, runs: "u-" + PLAIN.name },
  { id: "does not run once it was removed", on: true, change: function (h) { h.engine.loopRegistry.remove("loop_rec"); } },
  { id: "runs without os-users mode", on: false, runs: null },
  { id: "does not run once it was removed, without os-users mode", on: false, change: function (h) { h.engine.loopRegistry.remove("loop_rec"); } },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "a queued schedule " + row.id, drive: function () {
    return unwatched(function () { return withPath(true, async function () {
      var h = loopCase(U_GROUPED, row.on);
      withoutWatchdogs(function () { h.engine.startLoop({ maxIterations: 1, personId: "u-" + PLAIN.name }); });
      h.engine.loopRegistry.updateRecord("loop_rec", { skipIfRunning: false });
      withoutWatchdogs(function () { refusedByTick(h); });
      assert.equal(h.made.length, 1, "it waits");
      if (row.change) row.change(h);
      endTurn(h);
      await new Promise(function (resolve) { setTimeout(resolve, 1200); });
      assert.equal(h.made.length, row.runs !== undefined ? 2 : 1);
      if (row.runs !== undefined) assert.equal(h.made[1].ownerId, row.runs);
      if (row.refused) assert.match(h.record().lastRunResult, FILES_CHANGED);
    }); });
  } });
});

// A new loop, in os-users mode and without.
[true, false].forEach(function (on) {
  var mode = on ? "" : ", without os-users mode";
  var wizard = { type: "ralph_wizard_complete", data: { name: "new one", task: "t", mode: "own", promptText: "new prompt", judgeText: "new judge" } };

  LOOP_PERSON_ROWS.push({ id: "a new loop made after a scheduled run gets its own folder" + mode, drive: function () {
    var first = loopCase(U_GROUPED, on);
    tickWithSetpriv(first);
    endTurn(first);
    endTurn(first, "PASS: ok");
    var next = loopHarness(first.repo, on, true);
    [first, next].forEach(function (h, i) {
      personSocket(h, PLAIN)(wizard);
      assert.equal(fs.readFileSync(loopPath(first, "PROMPT.md"), "utf8"), "Do the task.", "after " + (i ? "a restart" : "the run"));
      assert.equal(fs.readFileSync(path.join(first.repo, ".claude", "loops", h.engine.loopState.loopId, "PROMPT.md"), "utf8"), "new prompt");
    });
    var rec = first.engine.loopRegistry.getById(first.engine.loopState.loopId);
    assert.equal(!!rec.textPrint, on, "typed files are theirs at once");
  } });

  LOOP_PERSON_ROWS.push({ id: "a new loop is refused while another one runs" + mode, drive: function () {
    var h = loopCase(U_GROUPED, on);
    tickWithSetpriv(h);
    var running = h.engine.loopState.loopId;
    var records = h.engine.loopRegistry.getAll().length;
    personSocket(h, PLAIN)(Object.assign({ formId: 7 }, wizard));
    var answer = h.sent.filter(function (m) { return m.type === "loop_form_result"; })[0];
    assert.deepEqual([answer.ok, answer.formId], [false, 7], "the answer carries the form's id");
    assert.match(answer.text, /A loop is already running in this project: rec\./);
    assert.equal(h.engine.loopState.loopId, running);
    assert.equal(h.engine.loopRegistry.getAll().length, records);
    endTurn(h);
    endTurn(h, "PASS: ok");
    assert.equal(h.record().runs.length, 1, "the result stays the running loop's");
  } });

  [
    { id: "its name is changed", msg: { type: "loop_registry_update", data: { name: "renamed" } }, armed: false },
    { id: "its form is saved with the same date and time", msg: { type: "loop_registry_update", data: { name: "n", date: "2000-01-01", time: "00:00", cron: null, enabled: false } }, armed: false },
    { id: "it gets a new date", msg: { type: "loop_registry_update", data: { date: "2999-01-01", time: "00:00", cron: null, enabled: false } }, armed: true },
  ].forEach(function (row) {
    LOOP_PERSON_ROWS.push({ id: "a one-date schedule that has run, when " + row.id + mode, drive: function () {
      var h = loopCase(null, on);
      var rec = h.engine.loopRegistry.register({ name: "once", date: "2000-01-01", time: "00:00", source: "schedule", linkedTaskId: "loop_rec", personId: U_GROUPED });
      Object.assign(rec, { enabled: false, nextRunAt: null, lastRunAt: 1 });
      answering(h, GROUPED)(Object.assign({ id: rec.id }, row.msg));
      assert.equal(!!rec.nextRunAt && rec.enabled, row.armed);
    } });
  });
});

LOOP_PERSON_ROWS.push({ id: "without os-users mode nothing is asked and nothing new is kept", drive: async function () {
  var h = loopCase(U_GROUPED, false);
  var send = personSocket(h, PLAIN);
  put("PROMPT.md", "changed on disk")(path.dirname(loopPath(h, "x")));
  send({ type: "loop_registry_save_files", id: "loop_rec", judge: "saved" });
  send({ type: "schedule_create", data: { name: "s", taskId: "loop_rec", cron: "0 0 1 1 *" } });
  send({ type: "ralph_preview_files" });
  withoutWatchdogs(function () { send({ type: "loop_start", maxIterations: 2 }); });
  assert.equal(asked(h).length, 0);
  assert.equal(h.sent.filter(function (m) { return m.type === "ralph_files_content"; })[0].fingerprint, undefined);
  assert.equal(h.started[0].text, "changed on disk");
  h.engine.loopRegistry.getAll().forEach(function (r) { assert.ok(!("textPrint" in r)); });
  var saved = await savedWhen(h.repo, function (s) { return s.active === true; });
  ["promptText", "judgeText"].forEach(function (k) { assert.ok(!(k in saved), k); });
  assert.equal(saved.approveTools, true, "the answer to approving tools is kept in every mode");
  assert.deepEqual(filesCalls(), [], "no process handles the files");
  put("PROMPT.md", "changed again")(path.dirname(loopPath(h, "x")));
  var next = loopHarness(h.repo, false, true);
  withoutWatchdogs(function () { next.engine.resumeLoop(); });
  assert.equal(next.started[0].text, "changed again");
} });

// A start while a loop runs, in os-users mode and without.
[true, false].forEach(function (on) {
  LOOP_PERSON_ROWS.push({ id: "a start while a loop runs is refused" + (on ? "" : ", without os-users mode"), drive: function () {
    var h = loopCase(U_GROUPED, on);
    tickWithSetpriv(h);
    personSocket(h, GROUPED)({ type: "loop_message", text: "queued words" });
    function state() {
      var s = h.engine.loopState;
      return JSON.stringify([h.engine.loopRegistry.getAll(), s.loopId, s.personId, s.iteration, s.pendingUserMessages, fs.readdirSync(path.dirname(loopPath(h, "x")))]);
    }
    var before = state();
    h.sent.length = 0;
    personSocket(h, PLAIN)({ type: "loop_start", maxIterations: 9, approveToolsAutomatically: false, settings: { model: "m" } });
    assert.deepEqual(h.sent, [{ type: "loop_registry_error", text: "A loop is already running" }]);
    assert.equal(state(), before);
    assert.equal(h.made.length, 1);
  } });
});

// A loop run again takes its mode and name from itself, not from the loop before.
[["simple", "judge"], ["judge", "simple"]].forEach(function (pair) {
  LOOP_PERSON_ROWS.push({ id: "a " + pair[0] + " loop run again after a " + pair[1] + " one keeps its own mode and name", drive: function () {
    return unwatched(function () {
    var h = loopCase(null, false, put("LOOP.json", JSON.stringify({ loopMode: pair[0] })));
    h.engine.loopState.wizardData = { loopMode: pair[1], name: "the loop before" };
    personSocket(h, PLAIN)({ type: "loop_registry_rerun", id: "loop_rec" });
    assert.equal(h.engine.loopState.name, "rec");
    assert.equal(h.made[0].title, "Task rec #1");
    endTurn(h);
    // A judged loop goes on to its judge; a simple one to its next iteration.
    return until(function () { return h.made.length === 2; }, "the next turn").then(function () {
      assert.equal(h.made[1].loop.role, pair[0] === "judge" ? "judge" : "coder");
      if (pair[0] === "simple") assert.equal(h.engine.loopState.maxIterations, 5);
    });
    });
  } });
});

LOOP_PERSON_ROWS.push(
  { id: "a run without a JUDGE.md goes on after a restart", drive: async function () {
    var h = loopCase(U_GROUPED, true, drop("JUDGE.md"));
    answering(h, PLAIN)({ type: "loop_start", maxIterations: 3 });
    await savedWhen(h.repo, function (s) { return s.promptText === "Do the task."; });
    var next = loopHarness(h.repo, true, true);
    withSetpriv(function () { withoutWatchdogs(function () { next.engine.resumeLoop(); }); });
    assert.equal(next.started[0].text, "Do the task.");
    endTurn(next);
    assert.equal(next.made.length, 1, "no judge");
    assert.equal(next.engine.loopState.phase, "done");
  } },
  { id: "a form is told when the schedule it saves is not found", drive: function () {
    var h = loopCase(null);
    personSocket(h, PLAIN)({ type: "loop_registry_update", id: "loop_gone", data: { name: "n" } });
    var answer = h.sent.filter(function (m) { return m.type === "loop_form_result"; })[0];
    assert.deepEqual([answer.ok, answer.text], [false, "Record not found"]);
  } }
);

// Handoffs between iterations belong to one run.
var HANDOFF_SETTINGS = JSON.stringify({ loopMode: "simple", settings: { compactHandoff: true } });

function handoffsOfAnEarlierRun() {
  var dir = require("../lib/loop-handoff").getHandoffDir("loop_rec");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "handoff-1.json"), JSON.stringify({ iteration: 1, decisions: ["- decided before"], written_at: "2000-01-01T00:00:00.000Z" }));
  return dir;
}

[
  { id: "a new run whose first iteration fails gets no handoff of the run before", removes: true },
  { id: "a new run does not use earlier handoffs that could not be removed", removes: false },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: row.id, drive: function () {
    return unwatched(async function () {
      var h = loopCase(null, false, put("LOOP.json", HANDOFF_SETTINGS));
      var dir = handoffsOfAnEarlierRun();
      var rm = fs.rmSync;
      if (!row.removes) fs.rmSync = function (target) { if (target === dir) throw new Error("refused"); return rm.apply(fs, arguments); };
      try {
        personSocket(h, PLAIN)({ type: "loop_registry_rerun", id: "loop_rec" });
      } finally {
        fs.rmSync = rm;
      }
      assert.equal(fs.existsSync(path.join(dir, "handoff-1.json")), !row.removes);
      var first = h.made[0];
      first.history.push({ type: "done", code: 1 });
      first.onQueryComplete(first);
      await until(function () { return h.started.length === 2; }, "the second iteration", 8000);
      assert.equal(h.started[1].text, "Do the task.");
      fs.rmSync(dir, { recursive: true, force: true });
    });
  } });
});

LOOP_PERSON_ROWS.push({ id: "a resumed run still gets its own handoff", drive: function () {
  return unwatched(async function () {
    var h = loopCase(null, false, put("LOOP.json", HANDOFF_SETTINGS));
    personSocket(h, PLAIN)({ type: "loop_registry_rerun", id: "loop_rec" });
    h.made[0].history.push({ type: "delta", text: "- decided in this run" });
    endTurn(h);
    await until(function () { return h.started.length === 2; }, "the second iteration");
    assert.match(h.started[1].text, /decided in this run/, "the iteration after reads the one before");
    await savedWhen(h.repo, function (s) { return s.iteration === 2; });
    var next = loopHarness(h.repo, false, true);
    next.engine.resumeLoop();
    assert.match(next.started[0].text, /decided in this run/);
    fs.rmSync(require("../lib/loop-handoff").getHandoffDir("loop_rec"), { recursive: true, force: true });
  });
} });

LOOP_PERSON_ROWS.push({ id: "a start after a preview asks", drive: function () {
  var h = loopCase(null);
  var send = personSocket(h, PLAIN);
  send({ type: "ralph_preview_files" });
  var preview = h.sent.filter(function (m) { return m.type === "ralph_files_content"; })[0];
  assert.equal(preview.fingerprint, undefined);
  send(Object.assign({ type: "loop_start", maxIterations: 1 }, preview.fingerprint ? { seenText: preview.fingerprint } : {}));
  assert.equal(asked(h).length, 1);
  assert.equal(h.made.length, 0);
} });

// Something other than a regular file in the place of a loop's file.
[
  { id: "a directory", make: function (p) { fs.mkdirSync(p); } },
  { id: "a named pipe", make: function (p) { real.execFileSync("mkfifo", [p]); }, pipe: true },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "with " + row.id + " in the place of JUDGE.md the list and a start answer at once", drive: function () {
    var h = loopCase(U_GROUPED, true, drop("JUDGE.md"));
    var target = loopPath(h, "JUDGE.md");
    row.make(target);
    // A read that waits for the pipe is let go after a while, and shows as slow.
    var release = row.pipe ? real.spawn(process.execPath, ["-e",
      "var fs=require('fs');setTimeout(function(){setInterval(function(){try{fs.closeSync(fs.openSync(process.argv[1],fs.constants.O_WRONLY|fs.constants.O_NONBLOCK))}catch(e){if(e.code!=='ENXIO')throw e}},100)},4000)",
      target], { stdio: "ignore" }) : null;
    try {
      var from = Date.now();
      assert.match(h.engine.getSchedules()[0].notRunning, FILES_CHANGED);
      tickWithSetpriv(h);
      assert.equal(h.made.length, 0);
      personSocket(h, PLAIN)({ type: "loop_registry_rerun", id: "loop_rec" });
      assert.equal(asked(h)[0].judge, null);
      assert.deepEqual(asked(h)[0].unreadable, ["JUDGE.md"], "called unreadable, not missing");
      assert.ok(Date.now() - from < 3000, "answered at once");
    } finally {
      if (release) release.kill("SIGKILL");
    }
  } });
});

// --- A loop's files and accounts ---------------------------------------------

function filesCalls() { return W.calls.filter(isFilesCall); }

// What the console itself does in the project while `fn` runs.
var OWN_CALLS = ["readFileSync", "openSync", "writeFileSync", "mkdirSync", "renameSync", "rmSync", "rmdirSync", "unlinkSync", "readdirSync", "accessSync", "watch"];

function consoleTouches(repo, fn) {
  var touched = [];
  var originals = {};
  OWN_CALLS.forEach(function (name) {
    originals[name] = fs[name];
    fs[name] = function (target) {
      if (String(target).indexOf(path.join(repo, ".claude")) === 0) touched.push(name + " " + target);
      return originals[name].apply(fs, arguments);
    };
  });
  try { fn(); } finally { OWN_CALLS.forEach(function (name) { fs[name] = originals[name]; }); }
  return touched;
}

function assertAs(calls, acct) {
  assert.ok(calls.length > 0, "a process handled the files");
  calls.forEach(function (call) { assert.deepEqual(problems(call, acct), []); });
}

[
  { id: "they make a loop", msg: { type: "ralph_wizard_complete", data: { name: "n", task: "t", mode: "own", promptText: "p", judgeText: "j" } } },
  { id: "they look at it", msg: { type: "loop_registry_files", id: "loop_rec" } },
  { id: "they preview it", msg: { type: "ralph_preview_files" } },
  { id: "they save it", msg: { type: "loop_registry_save_files", id: "loop_rec", prompt: "saved" } },
  { id: "they start it", msg: { type: "loop_start", maxIterations: 1, settings: { model: "m" } } },
  { id: "they run it again", msg: { type: "loop_registry_rerun", id: "loop_rec" } },
  { id: "they schedule it", msg: { type: "schedule_create", data: { name: "s", taskId: "loop_rec", cron: "0 0 1 1 *" } } },
  { id: "they cancel it", msg: { type: "ralph_wizard_cancel" } },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "a person's files are handled by a process of their account when " + row.id, drive: function () {
    var h = loopCase(U_GROUPED);
    var from = filesCalls().length;
    var send = personSocket(h, GROUPED);
    var touched = consoleTouches(h.repo, function () { send(row.msg); });
    assert.deepEqual(touched, [], "the console itself does nothing in the project");
    assertAs(filesCalls().slice(from), GROUPED);
  } });
});

LOOP_PERSON_ROWS.push(
  { id: "the loop engine has no file call of its own on a loop's folder", drive: function () {
    var source = fs.readFileSync(path.join(__dirname, "..", "lib", "project-loop.js"), "utf8");
    var other = source.split("\n").filter(function (line) {
      return /\bfs\.\w+\(/.test(line) && !/_loopStatePath|"\.claude", "(PROMPT|JUDGE)\.md"/.test(line);
    });
    assert.deepEqual(other, []);
  } },
  { id: "a due schedule whose person has no user record reads nothing and says why", drive: function () {
    var h = loopCase("u-nobody");
    var from = filesCalls().length;
    var touched = consoleTouches(h.repo, function () { tickWithSetpriv(h); });
    assert.deepEqual(touched, []);
    assert.equal(filesCalls().length, from);
    assert.match(h.engine.getSchedules()[0].notRunning, /its person no longer has a user record/);
  } },
  { id: "the look at a start of the console reads a loop as its person, and takes up no folder without a record", drive: function () {
    var h = loopCase(U_GROUPED, true, put("LOOP.json", "{}"));
    // Written again, so that nothing read before this start still stands.
    put("LOOP.json", "{}")(path.dirname(loopPath(h, "x")));
    var from = filesCalls().length;
    var next;
    var touched = consoleTouches(h.repo, function () { withSetpriv(function () { next = loopHarness(h.repo, true, true); }); });
    assert.deepEqual(touched, []);
    assertAs(filesCalls().slice(from), GROUPED);
    assert.deepEqual([next.engine.loopState.loopId, next.engine.loopState.phase], ["loop_rec", "approval"]);
    h.engine.loopRegistry.remove("loop_rec");
    fs.rmSync(stateFile(h.repo), { force: true });
    var later = loopHarness(h.repo, true, true);
    assert.equal(later.engine.loopState.loopId, null);
  } },
  { id: "the look at a start reads nothing for a person without a usable account, and the list says why", drive: function () {
    var h = loopCase(U_GROUPED, true, put("LOOP.json", "{}"));
    fs.rmSync(stateFile(h.repo), { force: true });
    delete W.users[U_GROUPED];
    var from = filesCalls().length;
    var next = loopHarness(h.repo, true, true);
    assert.equal(filesCalls().length, from);
    assert.equal(next.engine.loopState.phase, "idle");
    assert.match(next.engine.getSchedules()[0].notRunning, /its person no longer has a user record/);
  } },
  { id: "a loop being prepared is waited for by reading as its person, without a watch of the folder", drive: async function () {
    var h = loopCase(null);
    var send = personSocket(h, GROUPED);
    var from = filesCalls().length;
    var watched = consoleTouches(h.repo, function () { send({ type: "ralph_wizard_complete", data: { name: "n", task: "t" } }); });
    try {
      assert.deepEqual(watched, []);
      var folder = path.join(h.repo, ".claude", "loops", h.engine.loopState.loopId);
      put("PROMPT.md", "p")(folder);
      put("JUDGE.md", "j")(folder);
      await until(function () { return h.engine.loopState.phase === "approval"; }, "the files to be seen");
      assertAs(filesCalls().slice(from), GROUPED);
      delete W.users[U_GROUPED];
      var before = filesCalls().length;
      // The account of what is only shown is looked up again after a few seconds.
      await until(function () { return sentTypes(h).indexOf("loop_error") !== -1; }, "the reason", 8000);
      await new Promise(function (resolve) { setTimeout(resolve, 1200); });
      assert.equal(filesCalls().length, before);
      assert.equal(sentTypes(h).filter(function (t) { return t === "loop_error"; }).length, 1, "said once");
    } finally {
      h.engine.stopClaudeDirWatch();
    }
  } },
  { id: "bytes that differ under the same stat values are read and noticed", drive: function () {
    var h = loopCase(U_GROUPED);
    var file = loopPath(h, "PROMPT.md");
    var stat = fs.statSync;
    var frozen = stat(file);
    assert.equal(h.engine.getSchedules()[0].notRunning, undefined);
    fs.writeFileSync(file, "Do the task!");
    fs.statSync = function (target) { return target === file ? frozen : stat.apply(fs, arguments); };
    try {
      tickWithSetpriv(h);
      assert.equal(h.made.length, 0, "a due schedule");
      assert.match(h.record().lastRunResult, FILES_CHANGED);
      assert.match(h.engine.getSchedules()[0].notRunning, FILES_CHANGED, "the list after that read");
      personSocket(h, GROUPED)({ type: "loop_registry_save_files", id: "loop_rec", judge: "j" });
      personSocket(h, GROUPED)({ type: "loop_start", maxIterations: 1 });
      assert.equal(asked(h).length, 2, "a save and a start");
    } finally {
      fs.statSync = stat;
    }
  } },
  { id: "a list reads again only what has changed, with one process for a person", drive: function () {
    var h = loopCase(U_GROUPED);
    h.engine.loopRegistry.register({ id: "loop_two", name: "two", cron: "0 0 1 1 *", source: "task", personId: U_GROUPED });
    var from = filesCalls().length;
    h.engine.getSchedules();
    assert.equal(filesCalls().length, from + 1, "one process for the folder not read yet");
    h.engine.getSchedules();
    assert.equal(h.engine.countSchedules(), 2);
    assert.equal(filesCalls().length, from + 1, "none while nothing changed");
    put("PROMPT.md", "a longer prompt than before")(path.dirname(loopPath(h, "x")));
    assert.match(h.engine.getSchedules()[0].notRunning, FILES_CHANGED);
    assert.equal(filesCalls().length, from + 2);
  } }
);

// A link in the place of one of the three files.
["PROMPT.md", "JUDGE.md", "LOOP.json"].forEach(function (name) {
  var says = new RegExp(name.replace(".", "\\.") + " is a link\\. A loop runs the files in its own folder: put a copy in the link's place\\.");
  function linked(dir) {
    var file = path.join(dir, name);
    var aside = path.join(dir, "aside-" + name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, "{}");
    fs.renameSync(file, aside);
    fs.symlinkSync(aside, file);
  }
  [["a loop taken on", true], ["a loop of an earlier version", false]].forEach(function (which) {
    LOOP_PERSON_ROWS.push({ id: "with a link for " + name + ", " + which[0] + " does not run, and every place says why", drive: function () {
      var h = loopCase(U_GROUPED, true, name === "LOOP.json" ? put(name, "{}") : null);
      if (!which[1]) delete h.record().textPrint;
      var dir = path.dirname(loopPath(h, "x"));
      linked(dir);
      assert.match(h.engine.getSchedules()[0].notRunning, says, "the list");
      tickWithSetpriv(h);
      assert.equal(h.made.length, 0);
      assert.match(h.record().lastRunResult, says, "the run");
      var send = personSocket(h, GROUPED);
      send({ type: "loop_registry_files", id: "loop_rec" });
      assert.deepEqual(h.sent.filter(function (m) { return m.type === "loop_registry_files_content"; })[0].links, [name], "the detail view");
      answering(h, GROUPED)({ type: "loop_start", maxIterations: 1, approveToolsAutomatically: false });
      assert.deepEqual(asked(h)[0].links, [name], "the question");
      assert.match(h.sent.filter(function (m) { return m.type === "loop_registry_error"; })[0].text, says, "a start");
      assert.equal(h.made.length, 0);
      assert.notEqual(h.record().approveToolsAutomatically, false);
      fs.rmSync(path.join(dir, name));
      fs.copyFileSync(path.join(dir, "aside-" + name), path.join(dir, name));
      answering(h, GROUPED)({ type: "loop_start", maxIterations: 1 });
      assert.equal(h.made.length, 1, "a copy in its place");
    } });
  });

  LOOP_PERSON_ROWS.push({ id: "with a link for " + name + " and without os-users mode, the link is followed", drive: function () {
    var h = loopCase(U_GROUPED, false, name === "LOOP.json" ? put(name, "{}") : null);
    linked(path.dirname(loopPath(h, "x")));
    personSocket(h, GROUPED)({ type: "loop_registry_files", id: "loop_rec" });
    var shown = h.sent.filter(function (m) { return m.type === "loop_registry_files_content"; })[0];
    assert.deepEqual([shown.prompt, shown.links], ["Do the task.", []]);
    withoutWatchdogs(function () { personSocket(h, GROUPED)({ type: "loop_start", maxIterations: 1 }); });
    assert.equal(h.started[0].text, "Do the task.");
  } });
});

// A process for a loop's files that does not do its work. Each is a real child
// under the options the console gave it, with a shorter limit of time.
[
  { id: "does not end", run: function (script, opts) { return real.execFileSync(process.execPath, ["-e", "setTimeout(function () {}, 30000)"], Object.assign({}, opts, { timeout: 200 })); }, says: /did not end in time/ },
  { id: "reports an error", run: function (script, opts) { return real.execFileSync(process.execPath, ["-e", "console.error('no such luck'); process.exit(1)"], opts); }, says: /no such luck/ },
  { id: "ends without a word", run: function (script, opts) { return real.execFileSync(process.execPath, ["-e", "process.exit(3)"], opts); }, says: /could not be handled: it ended with status 3\./ },
  { id: "answers with too much", run: function (script, opts) { return real.execFileSync(process.execPath, ["-e", "process.stdout.write('x'.repeat(" + (opts.maxBuffer + 1) + "))"], opts); }, says: /answered with too much/ },
  { id: "meets a file that is too large", prepare: put("PROMPT.md", "x".repeat(1024 * 1024 + 1)), says: /PROMPT\.md is too large/ },
].forEach(function (row) {
  LOOP_PERSON_ROWS.push({ id: "when the process for a loop's files " + row.id + ", the page and the run are told why", drive: function () {
    var h = loopCase(U_GROUPED);
    if (row.prepare) row.prepare(path.dirname(loopPath(h, "x")));
    if (row.run) W.files = row.run;
    var from = filesCalls().length;
    personSocket(h, GROUPED)({ type: "loop_registry_files", id: "loop_rec" });
    var told = h.sent.filter(function (m) { return m.type === "loop_registry_error"; });
    assert.match(told[0].text, row.says);
    assert.ok(told[0].text.indexOf(process.execPath) === -1 && told[0].text.indexOf("Command failed") === -1, "nothing of the command line");
    tickWithSetpriv(h);
    assert.equal(h.made.length, 0);
    assert.match(h.record().lastRunResult, row.says);
    filesCalls().slice(from).forEach(function (call) {
      assert.equal(call.options.timeout, 10000);
      assert.equal(call.options.killSignal, "SIGKILL");
      assert.ok(call.options.maxBuffer > 0);
    });
    W.files = null;
    if (row.prepare) put("PROMPT.md", "Do the task.")(path.dirname(loopPath(h, "x")));
    var next = loopHarness(h.repo, true);
    tickWithSetpriv(next);
    ran(next, GROUPED);
  } });
});

[true, false].forEach(function (on) {
  var mode = on ? "" : ", without os-users mode";
  LOOP_PERSON_ROWS.push({ id: "the contents of a loop's files are not sent to the whole project" + mode, drive: function () {
    var h = loopCase(U_GROUPED, on);
    var ws = { readyState: 1, _clagenticUser: userOf(GROUPED) };
    withSetpriv(function () {
      h.engine.handleLoopMessage(ws, { type: "loop_registry_files", id: "loop_rec" });
      h.engine.handleLoopMessage(ws, { type: "loop_registry_save_files", id: "loop_rec", prompt: "saved" });
    });
    function contents(m) { return /^loop_registry_(files_content|save_files_result)$/.test(m.type); }
    var direct = h.direct.filter(function (d) { return contents(d.msg); });
    // Without os-users mode the saved files go to the connected pages with the
    // permission, and this connection never joined as one.
    assert.equal(direct.length, on ? 3 : 2);
    direct.forEach(function (d) { assert.equal(d.ws, ws); });
    assert.equal(h.broadcast.filter(contents).length, 0);
  } });

  [true, false].forEach(function (fails) {
    LOOP_PERSON_ROWS.push({ id: "a start with settings that " + (fails ? "cannot be saved leaves" : "are saved stores") + " the tool approval choice" + mode, drive: function () {
      var h = loopCase(U_GROUPED, on, fails ? function (dir) { fs.mkdirSync(path.join(dir, "LOOP.json")); } : null);
      var send = answering(h, GROUPED);
      send({ type: "loop_start", maxIterations: 1, settings: { model: "m" }, approveToolsAutomatically: false });
      assert.equal(h.record().approveToolsAutomatically === false, !fails);
      assert.equal(h.made.length, fails ? 0 : 1);
    } });
  });
});

// What is kept of the files for what is only shown.
function laterBy(ms, fn) {
  var now = Date.now;
  Date.now = function () { return now() + ms; };
  try { return fn(); } finally { Date.now = now; }
}

LOOP_PERSON_ROWS.push(
  { id: "a file that could not be read is asked about again after a minute", drive: function () {
    var h = loopCase(U_GROUPED, true, put("LOOP.json", "{}"));
    var real_ = W.files;
    // The person's process cannot read one file while its stat values stay.
    W.files = function (script, opts) {
      var out = JSON.parse(real.execFileSync(process.execPath, ["-e", script], Object.assign({}, opts, { uid: undefined, gid: undefined })));
      out.states.forEach(function (s) { s.unreadable = true; s.fingerprint = "other"; });
      return JSON.stringify(out);
    };
    put("LOOP.json", "{}")(path.dirname(loopPath(h, "x")));
    assert.match(h.engine.getSchedules()[0].notRunning, FILES_CHANGED);
    W.files = real_;
    var from = filesCalls().length;
    assert.match(h.engine.getSchedules()[0].notRunning, FILES_CHANGED);
    assert.equal(filesCalls().length, from, "no process for each look");
    assert.equal(laterBy(61000, function () { return h.engine.getSchedules()[0].notRunning; }), undefined);
    assert.equal(filesCalls().length, from + 1);
  } },
  { id: "a very large value in one LOOP.json leaves the other loops of the list as they are", drive: function () {
    var h = loopCase(U_GROUPED);
    var big = JSON.stringify({ loopMode: "x".repeat(200000), maxIterations: "y".repeat(200000) });
    var dir = path.join(h.repo, ".claude", "loops", "loop_two");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "PROMPT.md"), "p");
    fs.writeFileSync(path.join(dir, "LOOP.json"), big);
    h.engine.loopRegistry.register({ id: "loop_two", name: "two", cron: "0 0 1 1 *", source: "task", personId: U_GROUPED,
      textPrint: require("../lib/loop-files").read(dir, null).fingerprint });
    put("PROMPT.md", "Do the task.")(path.dirname(loopPath(h, "x")));
    assert.deepEqual(h.engine.getSchedules().map(function (r) { return r.notRunning; }), [undefined, undefined]);
  } },
  { id: "the account for what is only shown is looked up at most every few seconds, and an act looks it up fresh", drive: function () {
    var h = loopCase(U_GROUPED);
    var looked = 0;
    var users = W.users;
    W.users = new Proxy(users, { get: function (all, id) { if (id === U_GROUPED) looked++; return all[id]; } });
    h.engine.getSchedules();
    var first = looked;
    assert.ok(first > 0);
    h.engine.getSchedules();
    assert.equal(looked, first, "not again at once");
    laterBy(6000, function () { h.engine.getSchedules(); });
    assert.equal(looked, 2 * first);
    tickWithSetpriv(h);
    assert.ok(looked > 2 * first, "a due schedule");
  } }
);

// A LOOP.json that is not JSON, through every read that parses it.
[true, false].forEach(function (on) {
  LOOP_PERSON_ROWS.push({ id: "a LOOP.json that is not JSON is logged without any of its text" + (on ? "" : ", without os-users mode"), drive: function () {
    var logged = [];
    var error = console.error;
    console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    try {
      var h = loopCase(U_GROUPED, on, put("LOOP.json", "quiet-words"));
      put("LOOP.json", "quiet-words")(path.dirname(loopPath(h, "x")));
      h.engine.getSchedules();
      personSocket(h, GROUPED)({ type: "loop_registry_files", id: "loop_rec" });
      fs.rmSync(stateFile(h.repo), { force: true });
      withSetpriv(function () { loopHarness(h.repo, on, true); });
    } finally {
      console.error = error;
    }
    assert.ok(logged.some(function (l) { return /LOOP\.json parse failed: it is not JSON/.test(l); }), "it is logged");
    assert.deepEqual(logged.filter(function (l) { return l.indexOf("quiet") !== -1; }), []);
  } });
});

LOOP_PERSON_ROWS.forEach(function (row) {
  test("loop person: " + row.id, function () { return loopWorld(row.drive); });
});

// --- AC6: Codex in os-users mode ---------------------------------------------------

test("AC6 Codex is offered in os-users mode: the registry, the probe and adapter creation no longer refuse it", function () {
  W = newWorld({});
  appServers.length = 0;
  try {
    yoke.invalidateAuthCache();
    assert.equal(yoke.registry.get("codex").osUsersSupported, true);
    assert.equal(yoke.registry.disabledByOsUsers("codex", true), false);
    var state = require("../lib/yoke/install-probe").detectVendorInstallState("clay-grouped", { osUsers: true });
    assert.notEqual(state.installed.indexOf("codex"), -1);
    assert.ok(!state.details.codex.reason, "no os-users reason is given: " + state.details.codex.reason);
    var made = yoke.createAdapters({ cwd: PROJ, slug: "offered", osUsers: true });
    assert.equal(typeof made.adapters.codex, "object");
    assert.equal(appServers.length, 0, "creating the adapter starts no app-server");
  } finally {
    W = null;
  }
});

test("AC6 two mapped accounts in one project get two app-servers, each with its own uid, gid, groups and HOME, never shared or the daemon's", async function () {
  appServers.length = 0;
  W = newWorld({ accounts: [GROUPED, PLAIN] });
  try {
    var adapter = yoke.createAdapter({ vendor: "codex", cwd: PROJ, slug: "two", osUsers: true });
    await adapter.init({ cwd: PROJ, linuxUser: GROUPED.name, runtimeEnv: null });
    await adapter.init({ cwd: PROJ, linuxUser: PLAIN.name, runtimeEnv: null });
    await adapter.init({ cwd: PROJ, linuxUser: GROUPED.name, runtimeEnv: null });
    assert.equal(appServers.length, 2, "one per account; the second start for an account reuses its server");
    var a = appServers[0].opts.osUserInfo;
    var b = appServers[1].opts.osUserInfo;
    assert.deepEqual([a.user, a.uid, a.gid, a.home, a.groups], [GROUPED.name, GROUPED.uid, GROUPED.gid, GROUPED.home, extras(GROUPED)]);
    assert.deepEqual([b.user, b.uid, b.gid, b.home, b.groups], [PLAIN.name, PLAIN.uid, PLAIN.gid, PLAIN.home, extras(PLAIN)]);
    assert.notEqual(a.uid, process.getuid(), "not the daemon's account");
    appServers.forEach(function (s) { assert.equal(s.opts.env, undefined, "no daemon environment is laid under the server's"); });
    await adapter.shutdown();
  } finally {
    W = null;
  }
});

test("AC6 no app-server starts in os-users mode for a caller with no account, a gone account or a failed lookup", async function () {
  appServers.length = 0;
  W = newWorld({ accounts: [PLAIN] });
  try {
    var adapter = yoke.createAdapter({ vendor: "codex", cwd: PROJ, slug: "none", osUsers: true });
    await assert.rejects(adapter.init({ cwd: PROJ, runtimeEnv: null }), { code: "CODEX_OS_USER_REQUIRED" });
    await assert.rejects(adapter.init({ cwd: PROJ, linuxUser: "clay-gone", runtimeEnv: null }), { code: "OS_USER_ACCOUNT_GONE" });
    W.getentFailure = true;
    await assert.rejects(adapter.init({ cwd: PROJ, linuxUser: PLAIN.name, runtimeEnv: null }), { code: "OS_USER_LOOKUP_FAILED" });
    assert.equal(appServers.length, 0);
  } finally {
    W = null;
  }
});

// --- The groups a child really gets (root only) -----------------------------------

function hostHasSetpriv() {
  return REAL_PATH.split(path.delimiter).some(function (d) {
    try { fs.accessSync(path.join(d, "setpriv"), fs.constants.X_OK); return true; } catch (e) { return false; }
  });
}

var GROUP_PROBE = "process.stdout.write(JSON.stringify(process.getgroups().sort(function(a,b){return a-b;})))";
var REAL_ACCOUNT = { uid: 52101, gid: 52101, user: "synthetic", home: "/nonexistent", shell: "/bin/sh", groups: [52102, 52103] };
var DAEMON_GROUP = 52999;

function asDaemonWithGroup(fn) {
  var before = process.getgroups();
  process.setgroups([DAEMON_GROUP]);
  try { return fn(); } finally { process.setgroups(before); }
}

function rootGate(t) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) { t.skip("needs root to run a child as another uid"); return false; }
  return true;
}

test("AC1 AC3 a real child started through the helper has the account's groups and none of the daemon's", function (t) {
  if (!rootGate(t)) return;
  if (!hostHasSetpriv()) { t.skip("setpriv is not installed on this host"); return; }
  var groups;
  try {
    groups = asDaemonWithGroup(function () {
      var spec = withPathSync(REAL_PATH, function () { return osUsers.asUser(REAL_ACCOUNT, process.execPath, ["-e", GROUP_PROBE], { encoding: "utf8", cwd: SANDBOX }); });
      return JSON.parse(real.execFileSync(spec.command, spec.args, spec.options));
    });
  } catch (e) {
    t.skip("the host cannot run this node binary as another uid: " + String(e.message).split("\n")[0]);
    return;
  }
  assert.ok(groups.indexOf(52102) !== -1 && groups.indexOf(52103) !== -1, "the account's supplementary groups are set: " + groups);
  assert.equal(groups.indexOf(DAEMON_GROUP), -1, "the daemon's group is gone: " + groups);
  assert.equal(groups.indexOf(0), -1);
});

function withPathSync(p, fn) {
  var saved = process.env.PATH;
  process.env.PATH = p;
  try { return fn(); } finally { process.env.PATH = saved; }
}

test("finding: a node child started with uid and gid drops the daemon's groups; a node-pty child keeps them", function (t) {
  if (!rootGate(t)) return;
  var nodeChild;
  try {
    nodeChild = asDaemonWithGroup(function () {
      return JSON.parse(real.execFileSync(process.execPath, ["-e", GROUP_PROBE], { encoding: "utf8", uid: 52101, gid: 52101, cwd: SANDBOX }));
    });
  } catch (e) {
    t.skip("the host cannot run this node binary as another uid: " + String(e.message).split("\n")[0]);
    return;
  }
  assert.equal(nodeChild.indexOf(DAEMON_GROUP), -1, "node (libuv) clears the group list when gid is set: " + nodeChild);

  var realPty;
  try { realPty = originalLoad.call(Module, "@lydell/node-pty", module, false); } catch (e) { t.skip("node-pty is not installed"); return; }
  return new Promise(function (resolve, reject) {
    var out = "";
    var term;
    try {
      asDaemonWithGroup(function () {
        term = realPty.spawn(process.execPath, ["-e", GROUP_PROBE], { name: "xterm", cols: 80, rows: 24, cwd: SANDBOX, env: { PATH: process.env.PATH }, uid: 52101, gid: 52101 });
      });
    } catch (e) { t.skip("a pty cannot be opened here: " + e.message); resolve(); return; }
    term.onData(function (d) { out += d; });
    term.onExit(function () {
      try {
        var m = out.match(/\[[0-9,]*\]/);
        if (!m) { t.skip("the pty child could not run this node binary as another uid: " + out.trim()); resolve(); return; }
        assert.notEqual(JSON.parse(m[0]).indexOf(DAEMON_GROUP), -1, "node-pty sets uid and gid but keeps the daemon's groups: " + m[0]);
        resolve();
      } catch (e) { reject(e); }
    });
  });
});

// ---------------------------------------------------------------------------
// The project warmup the first connection starts. One table, driven through
// handleConnection on a fresh project context; the default adapter's init is
// replaced by a recorder at the adapter factory, so what it was called with is
// seen and no real agent starts.
// ---------------------------------------------------------------------------

var WARMUP_ROWS = [
  {
    id: "AC1 AC2 os-users on: the first connection starts no init, no process and broadcasts no daemon-identity state",
    osUsers: true,
    check: function (r) {
      assert.deepEqual(r.inits, [], "the default adapter was not initialised as anyone");
      assert.deepEqual(r.calls, [], "no process was started");
      assert.equal(r.inbox.filter(function (m) { return m.type === "slash_commands" && JSON.stringify(m).indexOf("stubcmd") !== -1; }).length, 0, "no slash commands from a daemon-account init");
      assert.equal(r.inbox.filter(function (m) { return m.type === "vendor_registry"; }).length, 1, "only the registry that answers the connection");
      assert.ok(Object.keys(r.ctx.sm.capabilitiesByVendor || {}).length > 0, "declared capabilities are seeded");
    },
  },
  {
    id: "AC3 os-users on: get_vendor_models afterwards initialises the vendor as the asking user's own account",
    osUsers: true, thenGetModels: true,
    check: function (r) {
      assert.deepEqual(r.inits, [GROUPED.name], "one init, as the user's account");
    },
  },
  {
    id: "AC4 os-users off: the warmup runs the default adapter's init once and broadcasts its commands, models and registry",
    osUsers: false,
    check: function (r) {
      assert.deepEqual(r.inits, ["(daemon)"], "one init, as before");
      assert.ok(r.inbox.some(function (m) { return m.type === "slash_commands" && JSON.stringify(m).indexOf("stubcmd") !== -1; }), "the warmup's slash commands were broadcast");
      assert.equal(r.inbox.filter(function (m) { return m.type === "vendor_registry"; }).length, 2, "the connection's registry and the warmup's");
      assert.deepEqual(r.ctx.sm.modelsByVendor[r.ctx.sm.defaultVendor], [{ value: "stub-model" }]);
    },
  },
];

async function runWarmupRow(row, index) {
  // Each adapter the project is given is wrapped, never changed: some are shared
  // between projects. Whichever agent is the project's default, its init is the
  // recorder.
  var realCreate = yoke.createAdapters;
  var inits = [];
  yoke.createAdapters = function () {
    var state = realCreate.apply(this, arguments);
    Object.keys(state.adapters).forEach(function (id) {
      var wrapped = Object.create(state.adapters[id]);
      wrapped.init = function (o) {
        inits.push(o && o.linuxUser ? o.linuxUser : "(daemon)");
        return Promise.resolve({ skills: [], slashCommands: ["stubcmd"], models: [{ value: "stub-model" }], defaultModel: "stub-model" });
      };
      state.adapters[id] = wrapped;
    });
    return state;
  };
  var ctx;
  try {
    ctx = require("../lib/project").createProjectContext({
      cwd: PROJ, slug: "warmup-" + index, title: "warmup", debug: false, currentVersion: "0.0.0", osUsers: row.osUsers,
      notificationsModule: { handleNotificationMessage: function () { return false; }, sendConnectionState: function () {} },
    });
  } finally {
    yoke.createAdapters = realCreate;
  }
  contexts["warmup-" + index] = ctx;
  var user = row.osUsers ? userOf(GROUPED) : { id: "u-w", username: "w", role: "admin", linuxUser: null };
  W = newWorld({ accounts: [GROUPED], users: {} });
  W.users[user.id] = user;
  var ws = fakeWs(user);
  ws.on = function () {};
  try {
    ctx.handleConnection(ws, user);
    await until(function () { return warmupEnded(ws, row.osUsers); }, "the warmup to finish", 10000);
    if (row.thenGetModels) {
      var before = ws.inbox.length;
      ctx.handleMessage(ws, { type: "get_vendor_models", vendor: ctx.sm.defaultVendor });
      await until(function () { return ws.inbox.slice(before).some(function (m) { return m.type === "model_info"; }); }, "the model answer");
    }
    return { ctx: ctx, inits: inits, inbox: ws.inbox, calls: W.calls.filter(function (c) { return c.command !== "chown"; }) };
  } finally {
    ctx.handleDisconnection(ws);
  }
}

WARMUP_ROWS.forEach(function (row, index) {
  test(row.id, async function () {
    var r;
    try { r = await runWarmupRow(row, index); row.check(r); } finally { W = null; }
  });
});

// --- Worker access: what the OS account is granted, and when -------------------
//
// The install path and the worker's module files are opened to the mapped
// account when the first worker is launched (spawnWorker), never when the
// adapter loads, and only for the worker's resolved module closure. Each layout
// row builds a package on disk (every file 0600, every directory 0700), launches
// a worker through spawnWorker, and reads the modes back.

var workerAccess = require("../lib/yoke/adapters/worker-access");

var ACCESS_LAYOUTS = [
  { id: "git checkout", root: "checkout", depsDir: "checkout/node_modules" },
  { id: "global install", root: "prefix/lib/node_modules/@scope/console", depsDir: "prefix/lib/node_modules" },
];

function buildAccessFixture(layout) {
  var base = fs.mkdtempSync(path.join(SANDBOX, "access-"));
  function put(rel, text) {
    var full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text || "");
  }
  var root = layout.root;
  var deps = layout.depsDir;
  put(root + "/package.json", "{}");
  put(root + "/.env", "SECRET=1");
  put(root + "/lib/worker.js", 'require("./helper"); require("dep"); require("fs"); import("esm-only");');
  put(root + "/lib/helper.js", "");
  put(root + "/lib/unused.js", "");
  put(deps + "/dep/package.json", '{"dependencies":{"sub":"1"},"peerDependencies":{"peer-pkg":"1","absent-peer":"1"}}');
  put(deps + "/peer-pkg/package.json", "{}");
  put(deps + "/peer-pkg/index.js", "");
  put(deps + "/dep/index.js", "");
  put(deps + "/sub/package.json", "{}");
  put(deps + "/sub/index.js", "");
  put(deps + "/esm-only/package.json", "{}");
  put(deps + "/esm-only/index.mjs", "");
  put(deps + "/other/package.json", "{}");
  put(deps + "/other/index.js", "");
  (function lock(dir) {
    fs.chmodSync(dir, 0o700);
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      var full = path.join(dir, e.name);
      if (e.isDirectory()) lock(full); else fs.chmodSync(full, 0o600);
    });
  })(base);
  return {
    base: base,
    root: path.join(base, root),
    script: path.join(base, root, "lib", "worker.js"),
    at: function (rel) { return path.join(base, rel); },
    mode: function (rel) { return fs.statSync(path.join(base, rel)).mode & 0o777; },
    deps: deps,
    rootRel: root,
  };
}

async function launchWorker(script) {
  W = newWorld({ accounts: [PLAIN] });
  try {
    await withPath(true, async function () {
      require("../lib/yoke/adapters/claude")._test_spawnWorker(PLAIN.name, script, PROJ);
      await until(function () { return W.calls.length > 0; }, "the worker spawn");
    });
    return W.calls.slice();
  } finally {
    W = null;
  }
}

function spyChmod(opts) {
  var original = fs.chmodSync;
  var seen = [];
  fs.chmodSync = function (p, mode) {
    seen.push(String(p));
    if (opts && opts.failOn && String(p) === opts.failOn) throw new Error("EPERM: operation not permitted");
    if (opts && opts.suppress) return undefined;
    return original.apply(fs, arguments);
  };
  return { seen: seen, restore: function () { fs.chmodSync = original; } };
}

test("worker access: requiring the Claude adapter changes no mode and starts no chmod", function () {
  var claudePath = require.resolve("../lib/yoke/adapters/claude");
  var accessPath = require.resolve("../lib/yoke/adapters/worker-access");
  var saved = [require.cache[claudePath], require.cache[accessPath]];
  var spy = spyChmod({ suppress: true });
  var originalExecSync = childProcess.execSync;
  var execs = [];
  childProcess.execSync = function (cmd) { execs.push(cmd); return ""; };
  try {
    delete require.cache[claudePath];
    delete require.cache[accessPath];
    require("../lib/yoke/adapters/claude");
    assert.deepEqual(spy.seen, []);
    assert.deepEqual(execs, []);
  } finally {
    spy.restore();
    childProcess.execSync = originalExecSync;
    require.cache[claudePath] = saved[0];
    require.cache[accessPath] = saved[1];
  }
});

ACCESS_LAYOUTS.forEach(function (layout) {
  test("worker access, " + layout.id + ": the first launch opens the install path and the worker's module closure, nothing else", async function () {
    var fx = buildAccessFixture(layout);
    workerAccess._resetForTest();
    var calls = await launchWorker(fx.script);
    assert.ok(calls.length > 0, "the worker was started");

    var opened = [
      fx.rootRel + "/package.json", fx.rootRel + "/lib/worker.js", fx.rootRel + "/lib/helper.js",
      fx.deps + "/dep/index.js", fx.deps + "/sub/index.js", fx.deps + "/esm-only/index.mjs", fx.deps + "/peer-pkg/index.js",
    ];
    opened.forEach(function (rel) { assert.equal(fx.mode(rel) & 0o004, 0o004, rel + " is readable"); });
    [fx.rootRel, fx.rootRel + "/lib", fx.deps + "/dep", fx.deps + "/sub", fx.deps + "/esm-only", fx.deps + "/peer-pkg"].forEach(function (rel) {
      assert.equal(fx.mode(rel) & 0o005, 0o005, rel + " can be traversed and read");
    });
    for (var up = path.dirname(fx.root); up.length >= fx.base.length; up = path.dirname(up)) {
      assert.equal(fs.statSync(up).mode & 0o001, 0o001, up + " can be traversed");
    }

    [fx.rootRel + "/.env", fx.rootRel + "/lib/unused.js", fx.deps + "/other", fx.deps + "/other/index.js", fx.deps + "/other/package.json"].forEach(function (rel) {
      assert.equal(fx.mode(rel) & 0o007, 0, rel + " is outside the closure and keeps its mode");
    });
  });
});

test("worker access: the second launch in a process does not prepare again", async function () {
  var fx = buildAccessFixture(ACCESS_LAYOUTS[0]);
  workerAccess._resetForTest();
  await launchWorker(fx.script);
  fs.chmodSync(fx.script, 0o600);
  await launchWorker(fx.script);
  assert.equal(fx.mode(fx.rootRel + "/lib/worker.js"), 0o600);
});

test("worker access: a path that cannot be prepared is logged with its path and the worker is still started", async function () {
  var fx = buildAccessFixture(ACCESS_LAYOUTS[0]);
  workerAccess._resetForTest();
  var spy = spyChmod({ failOn: fx.at(fx.rootRel + "/lib/helper.js") });
  var originalError = console.error;
  var logged = [];
  console.error = function (m) { logged.push(String(m)); };
  var calls;
  try { calls = await launchWorker(fx.script); } finally { spy.restore(); console.error = originalError; }
  assert.ok(calls.length > 0, "the worker was started");
  assert.ok(logged.some(function (m) { return m.indexOf(fx.at(fx.rootRel + "/lib/helper.js")) !== -1 && /EPERM/.test(m); }), "the failure names the path and the error");
  assert.equal(fx.mode(fx.rootRel + "/lib/worker.js") & 0o004, 0o004, "the other paths were still prepared");
});

test("worker access: the shipped worker launches with a grant limited to its closure, inside the package root and its ancestors", async function () {
  var root = path.join(__dirname, "..");
  var script = path.join(root, "lib", "yoke", "adapters", "claude-worker.js");
  workerAccess._resetForTest();
  var spy = spyChmod({ suppress: true });
  var calls;
  try { calls = await launchWorker(script); } finally { spy.restore(); }
  assert.ok(calls.length > 0, "the worker was started");
  [script, path.join(root, "lib", "ipv4-only.js"), path.join(root, "package.json")].forEach(function (needed) {
    var plan = workerAccess.accessPlan(script);
    assert.ok(plan.has(needed), needed + " is in the grant");
  });
  var rootsAncestors = [];
  for (var a = path.dirname(root); a !== path.dirname(a); a = path.dirname(a)) rootsAncestors.push(a);
  workerAccess.accessPlan(script).forEach(function (bits, p) {
    var inLib = p.indexOf(path.join(root, "lib") + path.sep) === 0;
    var inModules = p.indexOf(path.join(root, "node_modules") + path.sep) === 0;
    var allowed = p === root || p === path.join(root, "package.json") || p === path.join(root, "lib") || p === path.join(root, "node_modules") || inLib || inModules || rootsAncestors.indexOf(p) !== -1;
    assert.ok(allowed, p + " is outside the package root's worker closure");
  });
  [".env", "test", "bin", "docs", ".git"].forEach(function (outside) {
    assert.equal(workerAccess.accessPlan(script).has(path.join(root, outside)), false, outside + " is not granted");
  });
});

// --- Removing folders (os-users.js removeFolders) ---------------------------------
//
// One table. `owner` is the account the folder reads as belonging to (none: the
// console's own); `asAccount` is what the recorded account process does, since
// nothing is started for real here. No row lets the console remove another
// account's folder recursively.

function treeAt(base) {
  var dir = path.join(base, "folder");
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sub", "file"), "x");
  return dir;
}

function emptyFolder(args) {
  var dir = args[args.length - 1];
  fs.readdirSync(dir).forEach(function (n) { fs.rmSync(path.join(dir, n), { recursive: true }); });
}

// An account process that sleeps, started for real under the options given.
function sleepPastLimit(args, options) {
  real.execFileSync(process.execPath, ["-e", "setTimeout(function () {}, 30000)"], { timeout: options.timeout, killSignal: options.killSignal });
}

// The account's real script under the options given, as the runner, with a
// folder listing that fails.
function refusedListing(args, options) {
  var script = "require('fs').readdirSync = function () { throw new Error('refused here'); };" + args[1];
  real.execFileSync(process.execPath, ["-e", script].concat(args.slice(2)), Object.assign({}, options, { uid: undefined, gid: undefined }));
}

// An account that has no entry in the account database.
var UNLISTED = { name: "52009", uid: 52009, gid: 52009, groups: [], home: "/" };

var REMOVAL_ROWS = [
  { id: "another account's folder: its process empties it and the empty rest is taken away", owner: PLAIN, euid: 0, asAccount: emptyFolder, starts: 1, gone: true },
  { id: "a folder whose group is not the account's: its process has the account's primary group", owner: PLAIN, folderGid: 53001, euid: 0, asAccount: emptyFolder, starts: 1, gone: true },
  { id: "a uid without an account entry: the group of the same number", owner: UNLISTED, folderGid: 53001, euid: 0, asAccount: emptyFolder, starts: 1, gone: true },
  { id: "the account's process reports an error: the console logs the text", owner: PLAIN, euid: 0, asAccount: refusedListing, starts: 1, gone: false, logs: /^\[os-users\] Folder removal as uid 52002 reported: \[os-users\] Removing .*folder: refused here\n\[os-users\] Left the folder .*folder: / },
  { id: "the account's process does not end: ended at the caller's limit, logged, left, nothing thrown", owner: PLAIN, euid: 0, limit: 200, asAccount: sleepPastLimit, starts: 1, gone: false, logs: /folder removal as uid 52002 failed: .*ETIMEDOUT[^]*Left the folder .*folder: / },
  { id: "the console does not run as root: left and named in one line", owner: PLAIN, euid: 1000, starts: 0, gone: false, logs: /^\[os-users\] Left the folder .*folder: it belongs to uid 52002 and the console does not run as root$/ },
  { id: "the console's own folder: removed by the console itself", starts: 0, gone: true, recursive: 1 },
  { id: "a missing folder", make: function (base) { return path.join(base, "never-made"); }, starts: 0, gone: true },
  {
    id: "a link of that name: only the link goes", owner: PLAIN, euid: 0, starts: 0, gone: true,
    make: function (base) {
      var link = path.join(base, "link");
      fs.symlinkSync(treeAt(base), link);
      return link;
    },
    after: function (base) { assert.equal(fs.readFileSync(path.join(base, "folder", "sub", "file"), "utf8"), "x"); },
  },
];

test("removing a folder: who removes it, and what stays", function () {
  REMOVAL_ROWS.forEach(function (row) {
    var base = fs.mkdtempSync(path.join(SANDBOX, "removal-"));
    var dir = (row.make || treeAt)(base);
    var owners = {};
    if (row.owner) owners[dir] = { uid: row.owner.uid, gid: row.folderGid || row.owner.gid };
    var logged = [];
    var recursive = [];
    var realError = console.error;
    var realRm = fs.rmSync;
    console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    fs.rmSync = function (p, options) {
      // The account's stand-in removes what is inside; the folder is the console's part.
      if (p === dir && options && options.recursive) recursive.push(p);
      return realRm.apply(fs, arguments);
    };
    W = newWorld({ accounts: [PLAIN], owners: owners, euid: row.euid, onRun: row.asAccount });
    var gone, calls;
    try {
      gone = osUsers.removeFolders([dir], row.limit || 5000);
      calls = W.calls.slice();
    } finally {
      W = null;
      console.error = realError;
      fs.rmSync = realRm;
    }
    assert.deepEqual(gone, row.gone ? [dir] : [], row.id);
    assert.equal(fs.existsSync(dir), !row.gone, row.id);
    assert.equal(calls.length, row.starts, row.id);
    calls.forEach(function (call) {
      assert.deepEqual(problems(call, row.owner), [], row.id);
      assert.equal(call.options.timeout, row.limit || 5000, row.id);
      assert.equal(call.options.killSignal, "SIGKILL", row.id);
      // None of the console's own output handles, and a bounded read.
      assert.deepEqual(call.options.stdio, ["ignore", "ignore", "pipe"], row.id);
      assert.equal(call.options.maxBuffer, 64 * 1024, row.id);
    });
    assert.equal(recursive.length, row.recursive || 0, row.id);
    if (row.logs) assert.match(logged.join("\n"), row.logs, row.id);
    else assert.deepEqual(logged, [], row.id);
    if (row.after) row.after(base);
  });
});

// Making the folder of a new project (project-bootstrap.js makeProjectDir), one
// table. `there` is what already holds the name; `by` is who creates, in
// os-users mode; a row with `url` clones.
var TAKEN = /^The folder .*folder already exists\. To use it, add it as a project under 'Existing directory'\.$/;
var FOLDER_ROWS = [
  { id: "creating over a folder, os-users off", there: "folder", error: TAKEN },
  { id: "creating over a folder, as an admin", there: "folder", by: { role: "admin" }, error: TAKEN },
  { id: "creating over a folder inside the person's own home", there: "folder", by: { role: "user" }, ownHome: true, error: TAKEN },
  { id: "creating over a folder the person may not add", there: "folder", by: { role: "user" }, error: /^The folder .*folder already exists\. An administrator can add it as a project\.$/ },
  { id: "creating over a link of that name", there: "link", error: /already exists/ },
  { id: "cloning over a folder", there: "folder", url: "https://example.invalid/r.git", error: /^Target directory already in use: .*folder$/ },
  { id: "cloning from a refused address", url: "file:///nowhere", error: /./ },
  { id: "a new name", error: null },
  { id: "a new name when cloning", url: "https://example.invalid/r.git", error: null },
  { id: "a missing parent is not made", parent: "missing", error: /^Failed to create project: ENOENT/ },
];

test("a new project's folder is made by this call, or the folder that is there is left alone", function () {
  var bootstrap = require("../lib/project-bootstrap");
  FOLDER_ROWS.forEach(function (row) {
    var base = fs.mkdtempSync(path.join(SANDBOX, "make-"));
    var parent = row.parent ? path.join(base, row.parent) : base;
    var dir = path.join(parent, "folder");
    var kept = null;
    if (row.there === "folder") kept = treeAt(base);
    if (row.there === "link") {
      kept = path.join(base, "elsewhere");
      fs.renameSync(treeAt(base), kept);
      fs.symlinkSync(kept, dir);
    }
    if (kept) fs.chmodSync(kept, 0o755);
    var before = kept && fs.statSync(kept);
    var account = Object.assign({}, PLAIN, row.ownHome ? { home: base } : {});
    W = newWorld({ accounts: [account] });
    var error, calls;
    try {
      error = bootstrap.makeProjectDir({
        targetDir: dir, cloneUrl: row.url, osUsers: !!row.by,
        wsUser: row.by ? { role: row.by.role, linuxUser: account.name } : null,
      });
      calls = W.calls.slice();
    } finally {
      W = null;
    }
    if (row.error) assert.match(String(error), row.error, row.id);
    else assert.equal(error, null, row.id);
    assert.deepEqual(calls, [], row.id);
    assert.equal(fs.existsSync(dir), !!kept || !row.error, row.id);
    if (!kept) return;
    var after = fs.statSync(kept);
    assert.deepEqual([after.mode, after.uid, after.gid], [before.mode, before.uid, before.gid], row.id);
    assert.equal(fs.readFileSync(path.join(kept, "sub", "file"), "utf8"), "x", row.id);
  });
});

// The five ways creating or cloning a project fails after its folder was made,
// with the error each gives (lib/daemon.js).
var FAILED_PROJECTS = [
  { id: "git init failed", error: "Failed to create project: init" },
  { id: "the folder could not be handed over", error: "Failed to prepare project directory: chown" },
  { id: "the clone was refused before it started", error: "setpriv is not installed" },
  { id: "the clone failed", error: "fatal: repository not found" },
  { id: "the clone could not start", error: "Failed to start git clone: spawn" },
];

test("a failed project's folder is removed, and the error names it only when it stays", function () {
  var bootstrap = require("../lib/project-bootstrap");
  FAILED_PROJECTS.forEach(function (row) {
    var dir = treeAt(fs.mkdtempSync(path.join(SANDBOX, "failed-")));
    assert.equal(bootstrap.abandonProject(dir, row.error), row.error, row.id);
    assert.equal(fs.existsSync(dir), false, row.id);

    var kept = treeAt(fs.mkdtempSync(path.join(SANDBOX, "failed-")));
    var owners = {};
    owners[kept] = { uid: PLAIN.uid, gid: PLAIN.gid };
    var realError = console.error;
    console.error = function () {};
    W = newWorld({ owners: owners, euid: 1000 });
    try {
      assert.equal(bootstrap.abandonProject(kept, row.error), row.error + " The folder " + kept + " could not be removed and is still there.", row.id);
    } finally {
      W = null;
      console.error = realError;
    }
    assert.equal(fs.existsSync(kept), true, row.id);
  });

  // A project's folder gets the longer limit.
  var dir = treeAt(fs.mkdtempSync(path.join(SANDBOX, "failed-")));
  var owners = {};
  owners[dir] = { uid: PLAIN.uid, gid: PLAIN.gid };
  W = newWorld({ accounts: [PLAIN], owners: owners, euid: 0, onRun: emptyFolder });
  try {
    assert.equal(bootstrap.abandonProject(dir, "failed"), "failed");
    assert.deepEqual(W.calls.map(function (c) { return c.options.timeout; }), [60000]);
  } finally {
    W = null;
  }
});

test("a folder of a real second account, in a parent only root may change, is gone afterwards", function (t) {
  if (!rootGate(t)) return;
  var OTHER = 65534;
  var parent = fs.mkdtempSync(path.join(os.tmpdir(), "removal-real-"));
  try {
    fs.chmodSync(parent, 0o755);
    var dir = treeAt(parent);
    // The folder's group is not the account's.
    [dir, path.join(dir, "sub"), path.join(dir, "sub", "file")].forEach(function (p) { fs.chownSync(p, OTHER, 1); });
    try {
      real.execFileSync(process.execPath, ["-e", "require('fs').readdirSync(process.argv[1])", dir], { uid: OTHER, gid: OTHER, cwd: "/", stdio: "pipe" });
    } catch (e) {
      t.skip("the host cannot run this node binary as another uid here: " + String(e.message).split("\n")[0]);
      return;
    }
    // The process reports who it is, on the error output the console reads.
    var realRun = real.execFileSync;
    var realError = console.error;
    var logged = [];
    real.execFileSync = function (command, args, options) {
      if (command === process.execPath) {
        var report = "process.exitCode = 1; console.error(JSON.stringify([process.getuid(), process.getgid(), process.getgroups()]));";
        args = ["-e", report + args[1]].concat(args.slice(2));
      }
      return realRun.call(childProcess, command, args, options);
    };
    console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
    var started = Date.now();
    try {
      assert.deepEqual(osUsers.removeFolders([dir], 5000), [dir]);
    } finally {
      real.execFileSync = realRun;
      console.error = realError;
    }
    t.diagnostic("removed in " + (Date.now() - started) + " ms; " + logged.join(" "));
    var identity = JSON.stringify([OTHER, OTHER, [OTHER]]);
    assert.deepEqual(logged, ["[os-users] Folder removal as uid " + OTHER + " reported: " + identity]);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// --- A process that does not end ------------------------------------------------------
//
// One table over the calls that wait for a process of a person. The call a row
// names starts a stand-in instead: it stops itself and leaves a child of its own
// holding the output, and both are let go after a few seconds, so that a call
// that is not ended in time still returns, late. The limit the code gives is cut
// to half a second; how the process is ended is the code's own.
var STALL_CUT_MS = 500;
var STALL_SLACK_MS = 1500;
var STALL = path.join(SANDBOX, "stall");
fs.writeFileSync(STALL, "#!/bin/sh\n( sleep 4; kill -CONT $$ ) >/dev/null 2>&1 &\nsleep 4 &\nkill -STOP $$\n", { mode: 0o755 });

function stallOptions(options) {
  var out = Object.assign({}, options, { env: { PATH: REAL_PATH } });
  delete out.uid;
  delete out.gid;
  delete out.cwd;
  if (out.timeout) out.timeout = STALL_CUT_MS;
  return out;
}

function stalledCall(options) {
  var seen = { limit: (options || {}).timeout, from: Date.now(), took: undefined };
  W.stalled.push(seen);
  return seen;
}

function stallSync(options) {
  var seen = stalledCall(options);
  try {
    return real.execFileSync(STALL, [], stallOptions(options));
  } finally {
    seen.took = Date.now() - seen.from;
  }
}

function stallLater(options, cb) {
  var seen = stalledCall(options);
  return real.execFile(STALL, [], stallOptions(options), function (e, stdout, stderr) {
    seen.took = Date.now() - seen.from;
    cb(e, stdout, stderr);
  });
}

function initCall(osUsersOn) {
  var bootstrap = require("../lib/project-bootstrap");
  var dir = fs.mkdtempSync(path.join(SANDBOX, "stalled-init-"));
  assert.throws(function () { bootstrap.initRepo({ osUsers: osUsersOn, wsUser: userOf(PLAIN), targetDir: dir }); },
    /Git took longer than 15 seconds and was stopped \(git init\)/);
}

function isGit(word) {
  return function (cmd, args) { return cmd === "git" && args.indexOf(word) !== -1; };
}

var STALL_ROWS = [
  { id: "git init as the creator", stall: isGit("init"), drive: function () { initCall(true); } },
  { id: "git init without os-users mode", stall: isGit("init"), drive: function () { initCall(false); } },
  {
    id: "Lite: the look-up of the account's program",
    stall: function (cmd) { return cmd === "/bin/sh"; },
    drive: function () { return liteStart(); },
  },
  {
    id: "Lite: enrolling",
    output: LITE_PROGRAM,
    stall: function (cmd) { return cmd === LITE_PROGRAM; },
    drive: function () { return liteStart(); },
  },
  {
    id: "Lite: enrolling by itself, the later projects get their turn",
    output: LITE_PROGRAM,
    // The first project's Lite only.
    stall: function (cmd) { return cmd === LITE_PROGRAM && W.stalled.length === 0; },
    drive: async function () {
      var detect = require("../lib/lite-detect");
      var saved = detect.detectLite;
      detect.detectLite = function () { return { installed: true }; };
      try {
        var access = function () { return { visibility: "private", ownerId: "u-" + PLAIN.name, allowedUsers: [] }; };
        require("../lib/lite-run").autoEnroll({ osUsers: true, findUserById: usersModule.findUserById },
          ["a", "b", "c"].map(function (name) { return { dir: path.join(SANDBOX, "enrol-" + name), access: access }; }));
        await until(function () { return W.calls.filter(function (c) { return c.command === LITE_PROGRAM; }).length === 3; },
          "the third project's turn", STALL_CUT_MS + STALL_SLACK_MS);
      } finally {
        detect.detectLite = saved;
      }
    },
  },
  {
    id: "a git read",
    stall: isGit("log"),
    drive: function () {
      projectGit.runGit(["log"], { cwd: gitRepo("stall-repo-"), osUsers: true, account: osUsers.resolveOsUserInfo(PLAIN.name) });
    },
  },
  {
    id: "the look-up of trusted folders",
    stall: isGit("safe.directory"),
    drive: function () {
      projectGit.runGit(["log"], { cwd: gitRepo("stall-repo-"), osUsers: true, account: osUsers.resolveOsUserInfo(PLAIN.name) });
    },
  },
  {
    id: "the search for worktrees",
    stall: isGit("list"),
    drive: function () {
      var repo = gitRepo("stall-repo-");
      W.accounts.push(ownerOf(repo));
      worktreeLib().scanWorktrees(repo, { osUsers: true, asOwner: true });
    },
  },
  // Adding and removing a worktree and the update of an agent are not here: a
  // git ended hard while it writes leaves what nobody can make or remove again.
  {
    id: "a skill removed",
    stall: function (cmd, args) { return /rmSync/.test(String(args[1])); },
    drive: function () {
      return httpRound(ctxFor(true), "POST", "/api/uninstall-skill", userOf(PLAIN), { skill: "demo", scope: "global" });
    },
  },
  {
    id: "the idle-compaction setting",
    stall: function (cmd, args) { return /writeSetting/.test(String(args[1])); },
    drive: function () {
      return require("../lib/idle-compaction-setting").applyForOwner("write", "off", { osUsers: true, osUserInfo: osUsers.resolveOsUserInfo(PLAIN.name) });
    },
  },
  {
    id: "the look-up of Claude Code for an account's updates",
    stall: function (cmd, args) { return /claude-binary/.test(String(args[2])); },
    drive: function () { return updateTick(); },
  },
];

function liteStart() {
  return new Promise(function (resolve) {
    require("../lib/lite-run").start({ verb: "enroll", dir: PROJ, osUsers: true, ownerId: "u-" + PLAIN.name, findUserById: usersModule.findUserById }, resolve);
  });
}

function updateTick() {
  var service = require("../lib/vendor-update-service").createVendorUpdateService({
    osUsers: function () { return true; },
    linuxUsers: function () { return [PLAIN.name]; },
    ownerLinuxUser: function () { return null; },
    projects: function () { return []; },
    resolveCodex: function () { return null; },
    recordFile: path.join(SANDBOX, "update-records"),
    // The console's own account must not find the host's real claude.
    deps: { resolveClaudeBinaryPath: function () { return null; } },
  });
  return service.tick("schedule").then(function () { service.stop(); });
}

test("a call without a time limit is ended as before, and a signal a caller names stays", function () {
  W = newWorld({ accounts: [PLAIN] });
  try {
    var account = osUsers.resolveOsUserInfo(PLAIN.name);
    assert.equal(osUsers.asUser(account, "x", [], {}).options.killSignal, undefined);
    assert.equal(osUsers.asUser(account, "x", [], { timeout: 1000, killSignal: "SIGTERM" }).options.killSignal, "SIGTERM");
  } finally {
    W = null;
  }
});

STALL_ROWS.forEach(function (row) {
  test("a process that does not end holds nothing: " + row.id, async function () {
    var lines = [];
    var restore = collectLog(lines);
    try {
      W = newWorld({ accounts: [PLAIN], users: {}, stall: row.stall, stalled: [], output: row.output || "" });
      W.users["u-" + PLAIN.name] = userOf(PLAIN);
      // What the caller makes of the failure is not this table's question.
      try { await row.drive(); } catch (e) { if (e.code === "ERR_ASSERTION" || /timed out waiting/.test(e.message)) throw e; }
      await until(function () { return W.stalled.every(function (seen) { return seen.took !== undefined; }); }, row.id, 20000);
      assert.ok(W.stalled.length > 0, "the call was made");
      W.stalled.forEach(function (seen) {
        assert.ok(seen.limit > 0, "the call has a limit");
        assert.ok(seen.took < STALL_CUT_MS + STALL_SLACK_MS, "came back after " + seen.took + " ms");
      });
    } finally {
      restore();
      W = null;
    }
  });
});

function worktreeAccount() { return { osUsers: true, account: osUsers.resolveOsUserInfo(PLAIN.name) }; }

var ORDINARY_END_ROWS = [
  { id: "adding a worktree", pick: isGit("add"), drive: function () { worktreeLib().createWorktree(gitRepo("ordinary-"), "feat", "feat", "main", worktreeAccount()); } },
  { id: "removing a worktree", pick: isGit("remove"), drive: function () { worktreeLib().removeWorktree(gitRepo("ordinary-"), "wt", worktreeAccount()); } },
  { id: "the version read for an account's updates", pick: function (cmd, args) { return args[0] === "--version"; }, drive: updateTick },
  { id: "the update of an account's Claude Code", pick: function (cmd, args) { return args[0] === "update"; }, drive: updateTick },
];

ORDINARY_END_ROWS.forEach(function (row) {
  test("a call with a time limit that keeps the ordinary end: " + row.id, async function () {
    var lines = [];
    var restore = collectLog(lines);
    try {
      W = newWorld({ accounts: [PLAIN], output: "/opt/claude/bin/claude" });
      await row.drive();
      var made = W.calls.filter(function (call) { return row.pick(call.command, call.args); });
      assert.ok(made.length > 0, "the call was made");
      made.forEach(function (call) {
        assert.ok(call.options.timeout > 0, "the call has a limit");
        assert.equal(call.options.killSignal, "SIGTERM");
      });
    } finally {
      restore();
      W = null;
    }
  });
});
