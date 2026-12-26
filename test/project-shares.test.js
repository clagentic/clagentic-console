"use strict";
// Who gets access to a project's folder in os-users mode, checked with the
// kernel's own access entries and with accounts that are not the console's.
//
// Needs root, to start programs as other accounts. With
// CLAGENTIC_CONSOLE_TEST_ACCOUNTS set to three existing accounts ("a,b,c") the
// real setfacl and getfacl are used (CI sets this up) and no row is skipped.
// Without it, stand-ins that set and read the same entries as whoever runs them
// take their place, for three made-up accounts.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var NAMED = process.env.CLAGENTIC_CONSOLE_TEST_ACCOUNTS;
var REAL = !!NAMED;
var SKIP = REAL || (process.getuid && process.getuid() === 0) ? false : "needs root, to start programs as other accounts";

var SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-shares-")));
fs.chmodSync(SANDBOX, 0o755);
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");

var osUsers = require("../lib/os-users");
var NAMES = REAL ? NAMED.split(",") : ["p-acct", "q-acct", "r-acct"];
var UIDS = REAL ? null : { "p-acct": 52201, "q-acct": 52202, "r-acct": 52203 };
var P = NAMES[0];
var Q = NAMES[1];
var R = NAMES[2];
var BIN = path.join(SANDBOX, "bin");

if (!REAL && !SKIP) {
  var realByName = osUsers.resolveOsUserInfo;
  var realByUid = osUsers.resolveOsUserInfoByUid;
  var made = function (name) { return { uid: UIDS[name], gid: UIDS[name], home: "/", user: name, shell: "/bin/sh", groups: [] }; };
  osUsers.resolveOsUserInfo = function (name) { return UIDS[name] ? made(name) : realByName(name); };
  osUsers.resolveOsUserInfoByUid = function (uid, options) {
    var name = NAMES.find(function (n) { return UIDS[n] === uid; });
    return name ? made(name) : realByUid(uid, options);
  };
  fs.mkdirSync(BIN, { mode: 0o755 });
  fs.chmodSync(BIN, 0o755);
  ["setfacl", "getfacl"].forEach(function (name) {
    fs.copyFileSync(path.join(__dirname, "helpers", "stand-in-" + name + ".py"), path.join(BIN, name));
    fs.chmodSync(path.join(BIN, name), 0o755);
  });
  fs.writeFileSync(path.join(BIN, "names.json"), JSON.stringify(UIDS), { mode: 0o644 });
  process.env.PATH = BIN + path.delimiter + process.env.PATH;
}

var uid = {};
if (!SKIP) NAMES.forEach(function (name) { uid[name] = osUsers.resolveOsUserInfo(name).uid; });

// The temp folders above the sandbox are writable for everybody, where no link
// is followed. They read as closed here, as the folders above a project do.
var realLstat = fs.lstatSync;
fs.lstatSync = function (p) {
  var st = realLstat.apply(fs, arguments);
  if (typeof p === "string" && (SANDBOX + path.sep).indexOf(p.replace(/\/$/, "") + path.sep) === 0 && p !== SANDBOX) st.mode &= ~0o022;
  return st;
};

var lines = [];
function quietly(fn) {
  var real = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = function (line) { lines.push(String(line)); };
  function leave() { Object.assign(console, real); }
  return Promise.resolve().then(fn).finally(leave);
}

// The module as a console that has just started has it.
function started() {
  delete require.cache[require.resolve("../lib/project-shares")];
  return require("../lib/project-shares");
}

function all(result) { return Promise.resolve(result && result.settled).then(function (done) { return done || result; }); }

function own(p, name) {
  if (name) fs.lchownSync(p, uid[name], osUsers.resolveOsUserInfo(name).gid);
  return p;
}
function dir(p, name, mode) {
  fs.mkdirSync(p, { recursive: true });
  own(p, name);
  fs.chmodSync(p, mode || 0o755);
  return p;
}
function file(p, name, mode) {
  fs.writeFileSync(p, "x\n");
  own(p, name);
  fs.chmodSync(p, mode || 0o644);
  return p;
}
function link(target, p, name) {
  fs.symlinkSync(target, p);
  return own(p, name);
}
function as(name, program, args) {
  var info = osUsers.resolveOsUserInfo(name);
  return childProcess.execFileSync(program, args, { uid: info.uid, gid: info.gid, cwd: "/", encoding: "utf8", stdio: "pipe" });
}

// Whether the account can read and write each of `paths`, by the kernel.
function canUse(name, paths) {
  var script = "var fs=require('fs');process.stdout.write(JSON.stringify(process.argv.slice(1).map(function(p){" +
    "try{fs.accessSync(p,fs.constants.R_OK|fs.constants.W_OK);return true}catch(e){return false}})))";
  return JSON.parse(as(name, process.execPath, ["-e", script].concat(paths)));
}
function assertUsable(names, paths) {
  names.forEach(function (name) {
    var got = canUse(name, paths);
    assert.deepEqual(paths.filter(function (p, i) { return !got[i]; }), [], name + " cannot use these");
  });
}

// Whether any entry of the account, default ones included, is on any of `paths`.
function entered(name, paths) {
  return paths.filter(function (p) {
    var said = childProcess.execFileSync("getfacl", ["--numeric", "--omit-header", "--absolute-names", "--", p], { encoding: "utf8" });
    return new RegExp("^(default:)?user:" + uid[name] + ":", "m").test(said);
  });
}
function below(folder) {
  return [folder].concat(fs.readdirSync(folder, { recursive: true }).map(function (n) { return path.join(folder, n); }));
}
function setEntries(folder, options) {
  childProcess.execFileSync("setfacl", options.concat(folder), { stdio: "pipe" });
}

function who() {
  var names = Array.prototype.slice.call(arguments);
  return function () { return names; };
}

function base() {
  var folder = fs.mkdtempSync(path.join(SANDBOX, "row-"));
  fs.chmodSync(folder, 0o755);
  return folder;
}

// A person P with a folder of their own, shared with Q by an entry, and a
// private folder, as for the link rows.
function sharing() {
  var top = base();
  var home = dir(path.join(top, "home"), P);
  var priv = dir(path.join(home, "private"), P, 0o700);
  dir(path.join(home, "v2"), P);
  dir(path.join(home, "v3"), P);
  var shared = dir(path.join(home, "shared"), P);
  setEntries(shared, ["-m", "u:" + Q + ":rwx,d:u:" + Q + ":rwx"]);
  return { top: top, home: home, priv: priv, shared: shared };
}

function movedLink() {
  var w = sharing();
  link(w.priv, path.join(w.shared, "notes"), P);
  dir(path.join(w.shared, "app"), P);
  as(Q, "mv", ["-T", path.join(w.shared, "app"), path.join(w.shared, "old")]);
  as(Q, "mv", ["-T", path.join(w.shared, "notes"), path.join(w.shared, "app")]);
  w.project = path.join(w.shared, "app");
  w.link = w.project;
  return w;
}

// A link of P in a folder of P, which leads to `project`. `entries` are set on
// the folder above it.
function linkBelow(entries) {
  return function () {
    var top = base();
    var target = dir(path.join(top, "target"), P);
    var above = dir(path.join(top, "above"), P);
    if (entries) setEntries(above, entries);
    return { project: link(target, path.join(above, "project"), P), target: target, above: above };
  };
}
function chain() {
  var top = base();
  var target = dir(path.join(top, "target"), P);
  var first = dir(path.join(top, "first"), P);
  var second = dir(path.join(top, "second"), P);
  setEntries(second, ["-m", "u:" + Q + ":rwx"]);
  link(target, path.join(second, "on"), P);
  return { project: link(path.join(second, "on"), path.join(first, "project"), P), target: target, above: second };
}

async function refusedLink(w) {
  var result = await all(started().grantProjectAccess(w.project, who(P, R)));
  assert.equal(result.ok, false, "nothing is given");
  assert.match(result.reason, /^the link .* lies in .*, where an access entry lets another account write/);
  assert.match(result.reason, /by its real path/);
  return result;
}

function rootProject() {
  var top = base();
  var project = dir(path.join(top, "project"), null, 0o755);
  file(path.join(project, "of-root"), null, 0o600);
  file(path.join(project, "of-p"), P, 0o600);
  return project;
}

// A setfacl that says an entry of another account was refused, and ends with `status`.
function refusing(status) {
  return async function () {
    var project = dir(path.join(base(), "project"), P);
    file(path.join(project, "other"), null);
    var bin = dir(path.join(base(), "bin"), null);
    fs.writeFileSync(path.join(bin, "setfacl"), "#!/bin/sh\necho 'setfacl: ./other: Operation not permitted' >&2\nexit " + status + "\n");
    fs.chmodSync(path.join(bin, "setfacl"), 0o755);
    var saved = process.env.PATH;
    process.env.PATH = bin + path.delimiter + saved;
    try {
      assert.deepEqual(await all(started().grantProjectAccess(project, who(P))),
        { ok: true, leftOut: { count: 1, entries: [{ name: "other", owner: "root" }] } });
    } finally {
      process.env.PATH = saved;
    }
  };
}

// A setfacl on PATH that says `line` and fails, while `fn` runs.
async function saying(line, fn) {
  var bin = dir(path.join(base(), "bin"), null);
  fs.writeFileSync(path.join(bin, "setfacl"), "#!/bin/sh\necho '" + line + "' >&2\nexit 1\n");
  fs.chmodSync(path.join(bin, "setfacl"), 0o755);
  var saved = process.env.PATH;
  process.env.PATH = bin + path.delimiter + saved;
  try {
    await fn();
  } finally {
    process.env.PATH = saved;
  }
}

// A run refused on what is its own account's gives nothing, and the next
// session start makes it again.
function refusedOwn(line) {
  return function () {
    var project = dir(path.join(base(), "project"), P);
    file(path.join(project, "mine"), P);
    return saying(line, async function () {
      var shares = started();
      for (var start = 0; start < 2; start++) {
        var result = await all(shares.grantSessionAccess(project, P, who(P)));
        assert.equal(result.ok, false);
        assert.equal(result.reason, line);
      }
    });
  };
}

// Two people start a session each, twice: each gets access once, and a second
// start makes no run.
async function startsTwice(project) {
  var shares = started();
  async function round() {
    lines.length = 0;
    for (var name of [P, Q]) assert.deepEqual(await all(shares.grantSessionAccess(project, name, who(P, Q))), { ok: true });
    return lines.filter(function (line) { return /Granted ACL access/.test(line); }).length;
  }
  assert.ok(await round() > 0);
  assert.equal(await round(), 0, lines.join("\n"));
}

// A setfacl that says an entry went away during the run.
async function vanishing(owner) {
  var project = dir(path.join(base(), "project"), owner);
  var bin = dir(path.join(base(), "bin"), null);
  fs.writeFileSync(path.join(bin, "setfacl"), "#!/bin/sh\necho 'setfacl: ./gone: No such file or directory' >&2\nexit 1\n");
  fs.chmodSync(path.join(bin, "setfacl"), 0o755);
  var saved = process.env.PATH;
  process.env.PATH = bin + path.delimiter + saved;
  try {
    await startsTwice(project);
  } finally {
    process.env.PATH = saved;
  }
}

var ROWS = [
  { name: "a refused run that ends with 2 leaves the entry out", run: refusing(2) },
  { name: "a refused run that ends with 0 leaves the entry out", run: refusing(0) },

  // The status is printed: the console does not go by it.
  { name: "what setfacl says when it is refused once and several times", run: async function (t) {
    for (var count of [1, 3]) {
      var folder = dir(path.join(base(), "project"), Q);
      for (var i = 0; i < count; i++) file(path.join(folder, "of-p" + i), P);
      var info = osUsers.resolveOsUserInfo(Q);
      var ran = childProcess.spawnSync("setfacl", ["-R", "-m", "u:" + R + ":rw", "."],
        { cwd: folder, uid: info.uid, gid: info.gid, encoding: "utf8", env: Object.assign({}, process.env, { LC_ALL: "C" }) });
      t.diagnostic("setfacl ended with status " + ran.status + " after " + count + " refusal(s)");
      var said = ran.stderr.split("\n").filter(Boolean);
      assert.equal(said.length, count, ran.stderr);
      said.forEach(function (line) { assert.match(line, /^setfacl: .*of-p\d: Operation not permitted$/); });
    }
  } },


  { name: "a file of uid 0 moved into a person's project, and a second name of one outside, get no entry", run: async function () {
    var top = base();
    var project = dir(path.join(top, "project"), P);
    var away = dir(path.join(top, "home"), P);
    var moved = file(path.join(away, "moved"), null, 0o600);
    fs.renameSync(moved, path.join(project, "moved"));
    fs.linkSync(file(path.join(top, "secret"), null, 0o600), path.join(project, "second-name"));
    var closed = [path.join(project, "moved"), path.join(project, "second-name")];
    var mine = file(path.join(project, "mine"), P, 0o600);

    var first = await all(started().grantProjectAccess(project, who(P, Q)));
    var again = await all(started().grantSessionAccess(project, Q, who(P, Q)));

    assert.deepEqual(entered(Q, closed), []);
    assert.deepEqual(entered(P, closed), []);
    assertUsable([P, Q], [mine]);
    [first, again].forEach(function (result) {
      assert.equal(result.ok, true);
      assert.equal(result.leftOut.count, 2);
      assert.deepEqual(result.leftOut.entries.map(function (e) { return e.name + " " + e.owner; }).sort(), ["moved root", "second-name root"]);
    });
    assert.match(lines.join("\n"), /2 entries belong to another account[\s\S]*chown/);
  } },

  { name: "a folder of uid 0 in a person's own folder gets nothing", run: async function () {
    var home = dir(path.join(base(), "home"), P);
    var project = dir(path.join(home, "project"), null);
    file(path.join(project, "inside"), null, 0o600);
    var result = await all(started().grantProjectAccess(project, who(P, Q)));
    assert.deepEqual(entered(Q, below(project)), []);
    assert.equal(result.ok, false);
    assert.match(result.reason, /chown/);
  } },

  { name: "a shared project: everybody can use what each of them put there", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    var away = dir(path.join(base(), "away"), P);
    var people = who(P, Q, R);
    fs.renameSync(file(path.join(away, "moved-in"), P, 0o644), path.join(project, "moved-in"));
    var files = [path.join(project, "moved-in"),
      file(path.join(project, "closed"), P, 0o600),
      file(path.join(project, "of-q"), Q, 0o600)];
    var sub = dir(path.join(project, "sub"), P, 0o700);
    files.push(file(path.join(sub, "deep"), P, 0o600), sub);

    var given = await all(started().grantProjectAccess(project, people));
    assert.deepEqual(given, { ok: true });
    assertUsable([P, Q, R], files);

    var later = [file(path.join(project, "later-p"), P, 0o600), file(path.join(project, "later-q"), Q, 0o600)];
    var shares = started();
    for (var name of [P, Q, R]) assert.deepEqual(await all(shares.grantSessionAccess(project, name, people)), { ok: true });
    var restarted = started();
    for (var other of [Q, P]) await all(restarted.grantSessionAccess(project, other, people));
    assertUsable([P, Q, R], files.concat(later));
  } },

  { name: "a project of uid 0: the first grant covers what lies there, the repetition not what was moved in", run: async function () {
    var project = rootProject();
    var people = who(P, Q);
    var first = await all(started().grantProjectAccess(project, people));
    assert.equal(first.ok, true);
    assertUsable([Q], [path.join(project, "of-root"), path.join(project, "of-p")]);

    var away = file(path.join(base(), "moved"), null, 0o600);
    fs.renameSync(away, path.join(project, "moved"));
    var mine = file(path.join(project, "of-q"), Q, 0o600);
    assert.deepEqual(await all(started().grantSessionAccess(project, Q, people)), { ok: true });
    assert.deepEqual(entered(Q, [path.join(project, "moved")]), []);
    assertUsable([Q], [mine]);
  } },

  { name: "a link moved onto the path of a nested project is not followed", run: async function () {
    var w = movedLink();
    await refusedLink(w);
    assert.deepEqual(entered(R, below(w.priv)), []);
  } },
  { name: "a link a person put into a shared folder themselves is not followed", run: async function () {
    var w = sharing();
    w.project = link(path.join(w.home, "v2"), path.join(w.shared, "current"), P);
    await refusedLink(w);
    assert.deepEqual(entered(R, below(path.join(w.home, "v2"))), []);
  } },
  { name: "a nested project without a link", run: async function () {
    var w = sharing();
    var nested = dir(path.join(w.shared, "app"), P);
    assert.deepEqual(await all(started().grantProjectAccess(nested, who(P, R))), { ok: true });
    assert.deepEqual(entered(R, [nested]), [nested]);
  } },
  { name: "a link in a person's own folder, also set to a new version", run: async function () {
    var w = sharing();
    var current = link(path.join(w.home, "v2"), path.join(w.home, "current"), P);
    for (var version of ["v2", "v3"]) {
      fs.unlinkSync(current);
      link(path.join(w.home, version), current, P);
      assert.deepEqual(await all(started().grantProjectAccess(current, who(P, R))), { ok: true });
      assert.deepEqual(entered(R, [path.join(w.home, version)]), [path.join(w.home, version)]);
    }
  } },

  { name: "above a link: an entry that writes by its own bits but not after the mask", make: linkBelow(["-m", "u:" + Q + ":rwx,m::r-x"]), given: true },
  { name: "above a link: a named group that may write", make: linkBelow(["-m", "g:" + Q + ":rwx"]), given: false },
  { name: "above a link: a default entry only", make: linkBelow(["-d", "-m", "u:" + Q + ":rwx"]), given: true },
  { name: "above a link: an entry that reads only", make: linkBelow(["-m", "u:" + Q + ":r-x"]), given: true },
  { name: "above a link: an entry for the link's owner", make: linkBelow(["-m", "u:" + P + ":rwx"]), given: true },
  { name: "above the second link of a chain: an entry that writes", make: chain, given: false },

  { name: "getfacl missing, failing or not understood: nothing over a link, and without one it works", run: async function () {
    var bins = { missing: null, failing: "#!/bin/sh\necho 'getfacl: broken' >&2\nexit 1\n", "not understood": "#!/bin/sh\necho 'something else'\n" };
    var saved = process.env.PATH;
    for (var kind of Object.keys(bins)) {
      var bin = dir(path.join(base(), "bin"), null);
      var found = saved.split(path.delimiter).map(function (d) { return path.join(d, "setfacl"); }).find(function (f) { return fs.existsSync(f); });
      fs.symlinkSync(found, path.join(bin, "setfacl"));
      // Looking up a real account needs these as well.
      for (var name of ["getent", "id", "setpriv"]) {
        var tool = saved.split(path.delimiter).map(function (d) { return path.join(d, name); }).find(function (f) { return fs.existsSync(f); });
        if (tool) fs.symlinkSync(tool, path.join(bin, name));
      }
      if (!REAL) fs.copyFileSync(path.join(BIN, "names.json"), path.join(bin, "names.json"));
      if (bins[kind]) fs.writeFileSync(path.join(bin, "getfacl"), bins[kind], { mode: 0o755 });
      var w = linkBelow(null)();
      var plain = dir(path.join(base(), "project"), P);
      var over, without;
      process.env.PATH = bin;
      try {
        over = await all(started().grantProjectAccess(w.project, who(P, R)));
        without = await all(started().grantProjectAccess(plain, who(P, R)));
      } finally {
        process.env.PATH = saved;
      }
      assert.equal(over.ok, false, kind);
      assert.match(over.reason, /getfacl/, kind);
      assert.deepEqual(entered(R, [w.target]), [], kind);
      assert.deepEqual(without, { ok: true }, kind);
    }
  } },

  { name: "a person whose access is taken away while runs are under way has no entry at the end", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    file(path.join(project, "of-p"), P, 0o600);
    file(path.join(dir(path.join(project, "of-r"), R), "deep"), R, 0o600);
    file(path.join(project, "of-q"), Q, 0o600);
    var shares = started();
    var first = shares.grantProjectAccess(project, who(P, Q, R));
    var second = shares.grantProjectAccess(project, who(P, Q, R));
    assert.equal(shares.revokeProjectAccess(project, Q).ok, true);
    await Promise.all([all(first), all(second)]);
    assert.deepEqual(entered(Q, below(project)), []);
  } },

  { name: "a person taken off a project stays off it after a start in a project nested in it", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    file(path.join(project, "of-p"), P, 0o600);
    file(path.join(dir(path.join(project, "of-r"), R), "deep"), R, 0o600);
    var nested = dir(path.join(project, "nested"), P);
    var shares = started();
    var first = shares.grantProjectAccess(project, who(P, Q, R));
    assert.equal(shares.revokeProjectAccess(project, Q).ok, true);
    await all(shares.grantSessionAccess(nested, Q, who(P)));
    await all(first);
    assert.deepEqual(entered(Q, below(project).filter(function (p) { return p.indexOf(nested) !== 0; })), []);
  } },

  { name: "an account that is gone gets no run, and the others' runs are made", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    var ofR = file(path.join(project, "of-r"), R, 0o600);
    var result = await all(started().grantProjectAccess(project, who(P, "no-such-account", R)));
    assert.equal(result.ok, false);
    assert.match(result.reason, /no-such-account/);
    assertUsable([P, R], [ofR]);
  } },

  { name: "an ordinary shared project: access is given and taken away", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    var mine = file(path.join(project, "mine"), P, 0o644);
    var shares = started();
    await all(shares.grantProjectAccess(project, who(P, Q)));
    var later = file(path.join(project, "later"), P, 0o664);
    assertUsable([Q], [mine]);
    assert.deepEqual(entered(Q, [later]), [later]);
    assert.equal(shares.revokeProjectAccess(project, Q).ok, true);
    assert.deepEqual(entered(Q, below(project)), []);
  } },

  { name: "a person taken off a project: a file closed to the others stays closed", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    var mine = file(path.join(project, "mine"), P, 0o664);
    var shares = started();
    await all(shares.grantProjectAccess(project, who(P, Q, R)));
    // Made after the sharing, so it has their entries, which the mask closes.
    var closed = file(path.join(project, "of-root"), null, 0o600);
    assert.deepEqual(entered(Q, [closed]), [closed]);
    assert.equal(shares.revokeProjectAccess(project, R).ok, true);
    assert.deepEqual(canUse(Q, [closed, mine]), [false, true]);
  } },

  { name: "a folder its owner cannot open does not fail the run, and is named in the log", run: async function () {
    var project = dir(path.join(base(), "project"), P);
    dir(path.join(project, "shut"), P, 0o200);
    var shares = started();
    var said = [];
    async function round() {
      lines.length = 0;
      for (var name of [P, Q]) assert.equal((await all(shares.grantSessionAccess(project, name, who(P, Q)))).ok, true);
      said = said.concat(lines);
      return lines.filter(function (line) { return /Granted ACL access/.test(line); }).length;
    }
    assert.ok(await round() > 0);
    assert.equal(await round(), 0);
    assert.match(said.join("\n"), /cannot open were left as they are: shut/);
  } },
  { name: "a refusal on the project's own folder fails the run", run: refusedOwn("setfacl: .: Permission denied") },
  { name: "a refusal of a file of the run's own account that is not about opening it fails the run", run: refusedOwn("setfacl: ./mine: Operation not permitted") },
  { name: "a failed run names nobody for the card, and an account that cannot be used is named", run: function () {
    var project = dir(path.join(base(), "project"), P);
    return saying("setfacl: .: Operation not supported", async function () {
      var shares = started();
      function told(result) { return result.notGiven.map(function (entry) { return [entry.names, !!entry.unsure]; }); }
      assert.deepEqual(told(await all(shares.grantProjectAccess(project, who(P)))), [[[P], true]]);
      assert.deepEqual(told(await all(shares.grantSessionAccess(project, "no-such-account", who(P)))), [[["no-such-account"], false]]);
    });
  } },
  { name: "a file that vanishes during a person's run does not fail it", run: function () { return vanishing(P); } },
  { name: "a file that vanishes during the console's own run does not fail it", run: function () { return vanishing(null); } },

  { name: "a host that lets anybody link any file is named once", run: async function () {
    var realRead = fs.readFileSync;
    var shares = started();
    var project = dir(path.join(base(), "project"), P);
    lines.length = 0;
    fs.readFileSync = function (p) {
      return p === "/proc/sys/fs/protected_hardlinks" ? "0\n" : realRead.apply(fs, arguments);
    };
    try {
      await all(shares.grantProjectAccess(project, who(P)));
      await all(shares.grantProjectAccess(project, who(P)));
    } finally {
      fs.readFileSync = realRead;
    }
    var said = lines.filter(function (line) { return /protected_hardlinks/.test(line); });
    assert.equal(said.length, 1);
    assert.match(said[0], /set it to 1/);
  } },
];

test("access to a project's folder", { skip: SKIP }, async function (t) {
  for (var row of ROWS) {
    await t.test(row.name, function (st) {
      lines.length = 0;
      return quietly(async function () {
        if (row.run) return row.run(st);
        var w = row.make();
        if (!row.given) return refusedLink(w);
        assert.deepEqual(await all(started().grantProjectAccess(w.project, who(P, R))), { ok: true });
        assert.deepEqual(entered(R, [w.target]), [w.target]);
      });
    });
  }
});
