"use strict";
// Repositories a test makes itself with git, a throwaway home for the console,
// and the two skill routes driven through their real handlers. The address of a
// source is put in by the test, so nothing here asks the network.

var fs = require("fs");
var os = require("os");
var path = require("path");
var childProcess = require("child_process");
var { PassThrough } = require("stream");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "skill-routes-"));
var HOME = path.join(SANDBOX, "home");
fs.mkdirSync(HOME);
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console");
delete process.env.SUDO_USER;
// No row starts the real npx, whatever the code under test does.
var BIN = path.join(SANDBOX, "bin");
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, "npx"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
process.env.PATH = BIN + path.delimiter + process.env.PATH;

// The caller's git settings reach neither the fixtures nor the code under test.
Object.keys(process.env).forEach(function (name) { if (/^GIT_/.test(name)) delete process.env[name]; });
// A temporary folder of this run alone, so that what is left in it is this run's.
process.env.TMPDIR = path.join(SANDBOX, "tmp");
fs.mkdirSync(process.env.TMPDIR);

var GIT_ENV = Object.assign({}, process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
});

var repos = Object.create(null);
var asked = [];

function git(dir, args, input) {
  return childProcess.execFileSync("git", args, { cwd: dir, env: GIT_ENV, input: input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

// Writes `files` ({ path: text | { text, mode } | { link } }) and commits them.
function commit(dir, files) {
  Object.keys(files).forEach(function (name) {
    var file = path.join(dir, name);
    var want = typeof files[name] === "string" ? { text: files[name] } : files[name];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    if (want.link) fs.symlinkSync(want.link, file);
    else fs.writeFileSync(file, want.text, { mode: want.mode || 0o644 });
  });
  git(dir, ["add", "--all", "."]);
  git(dir, ["commit", "--quiet", "--allow-empty", "-m", "change"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

// A repository known to the console as `source`.
function repo(source, files) {
  var dir = fs.mkdtempSync(path.join(SANDBOX, "repo-"));
  git(dir, ["init", "--quiet", "-b", "main"]);
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  repos[source] = "file://" + dir;
  return { dir: dir, head: commit(dir, files) };
}

function skillMd(name, extra) {
  return "---\nname: " + name + "\ndescription: a test skill\n" + (extra || "") + "---\n\n# " + name + "\n";
}

// Rewrites the head of `r` so that skills/demo also holds a submodule and names
// that lead out of the folder, which no working copy could hold.
function addOddEntries(r) {
  var blob = git(r.dir, ["hash-object", "-w", "--stdin"], "bytes\n");
  function tree(lines) { return git(r.dir, ["mktree"], lines.join("\n") + "\n"); }
  var demo = git(r.dir, ["ls-tree", r.head, "skills/demo/"]).split("\n").map(function (l) { return l.replace("skills/demo/", ""); });
  var sub = tree(demo.concat([
    "160000 commit " + r.head + "\tmodule",
    "040000 tree " + tree(["100644 blob " + blob + "\tevil"]) + "\t..",
    "040000 tree " + tree(["100644 blob " + blob + "\thook"]) + "\t.GIT",
  ]));
  var root = tree(["040000 tree " + tree(["040000 tree " + sub + "\tdemo"]) + "\tskills"]);
  r.head = git(r.dir, ["commit-tree", root, "-m", "odd"]);
  git(r.dir, ["update-ref", "refs/heads/main", r.head]);
}

// The module under test, when the tree has it.
function sourceModule() {
  var mod;
  try { mod = require("../../lib/skill-source"); } catch (e) {
    if (e.code !== "MODULE_NOT_FOUND") throw e;
    return null;
  }
  mod.SOURCE.address = function (source) { asked.push(source); return repos[source] || "file://" + path.join(SANDBOX, "nowhere"); };
  mod.SOURCE.protocols = "file:http";
  return mod;
}

function request(method, url, user, body) {
  var req = new PassThrough();
  req.method = method;
  req.url = url;
  req.headers = {};
  req._clagenticUser = user;
  req._clagenticAdmit = function () { return { user: user }; };
  req.end(body === undefined ? undefined : JSON.stringify(body));
  var res = { status: null, body: "" };
  res.done = new Promise(function (resolve) {
    res.writeHead = function (status) { res.status = status; };
    res.on = function (event, fn) { if (event === "close") res.close = fn; };
    res.end = function (text) { res.body = text ? String(text) : ""; resolve(res); };
  });
  return { req: req, res: res };
}

var ADMIN = { id: "u1", username: "a", role: "admin" };

// The project routes of one project folder, with what they send to the page.
function project(name) {
  var cwd = path.join(SANDBOX, name);
  fs.mkdirSync(cwd, { recursive: true });
  var sent = [];
  var waiting = [];
  var routes = require("../../lib/project-http").attachHTTP({
    cwd: cwd, slug: name, project: name, osUsers: false,
    send: function (msg) { sent.push(msg); waiting.splice(0).forEach(function (w) { w(); }); },
    getOsUserInfoForReq: function () { return null; },
  });
  function call(method, url, body) {
    var round = request(method, url, ADMIN, body);
    routes.handleHTTP(round.req, round.res, url);
    return round.res.done;
  }
  function installed(from) {
    var found = sent.slice(from).filter(function (m) { return m.type === "skill_installed"; })[0];
    if (found) return Promise.resolve(found);
    return new Promise(function (resolve) { waiting.push(resolve); }).then(function () { return installed(from); });
  }
  // Resolves to the ends of the installs when there are `count` of them.
  function ended(count) {
    var ends = sent.filter(function (m) { return m.type === "skill_installed"; });
    if (ends.length >= count) return Promise.resolve(ends);
    return new Promise(function (resolve) { waiting.push(resolve); }).then(function () { return ended(count); });
  }
  return {
    cwd: cwd,
    call: call,
    ended: ended,
    // The route's answer, and the message that ends an install it accepted.
    install: function (body) {
      var from = sent.length;
      return call("POST", "/api/install-skill", body).then(function (res) {
        if (res.status !== 200) return { status: res.status, error: res.body && JSON.parse(res.body).error };
        return installed(from).then(function (msg) { return { status: 200, success: msg.success, error: msg.error, message: msg }; });
      });
    },
  };
}

function look(source, skill, user) {
  var routes = require("../../lib/server-skills").attachSkills({
    users: require("../../lib/users"), osUsers: false,
    getMultiUserFromReq: function () { return user === undefined ? ADMIN : user; },
  });
  var url = "/api/skills/source?source=" + encodeURIComponent(source) + "&skill=" + encodeURIComponent(skill);
  var round = request("GET", url, user);
  if (!routes.handleRequest(round.req, round.res, url)) return Promise.resolve({ status: 404, body: {} });
  var answered = round.res.done.then(function (res) { return { status: res.status, body: JSON.parse(res.body) }; });
  // As a browser that goes away before the answer.
  answered.close = function () { if (round.res.close) round.res.close(); };
  return answered;
}

// A server that answers a fetch and then says nothing more.
function halfWay(t) {
  var server = require("http").createServer(function (req, res) {
    res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
    res.write("001e# service=git-upload-pack\n");
  });
  t.after(function () { server.closeAllConnections(); server.close(); });
  return new Promise(function (resolve) {
    server.listen(0, "127.0.0.1", function () { resolve("http://127.0.0.1:" + server.address().port + "/o/r.git"); });
  });
}

// The processes whose command line names `text`: git and the helpers it starts.
function processesNaming(text) {
  return fs.readdirSync("/proc").filter(function (pid) {
    if (!/^\d+$/.test(pid)) return false;
    try { return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").indexOf(text) !== -1; } catch (e) {
      if (e.code === "ENOENT" || e.code === "ESRCH") return false;
      throw e;
    }
  });
}

// The temporary folders of looks and installs that are still there.
function leftFolders() {
  return fs.readdirSync(os.tmpdir()).filter(function (name) { return name.indexOf("console-skill-") === 0; });
}

// Every entry under `dir`: a link by where it leads, a file by its mode and bytes.
function snapshot(dir) {
  var out = {};
  (function walk(at) {
    var list;
    try { list = fs.readdirSync(at, { withFileTypes: true }); } catch (e) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return;
      throw e;
    }
    list.forEach(function (entry) {
      var file = path.join(at, entry.name);
      var name = path.relative(dir, file);
      if (entry.isSymbolicLink()) out[name] = "-> " + fs.readlinkSync(file);
      else if (entry.isDirectory()) { out[name] = "folder"; walk(file); }
      else out[name] = (fs.statSync(file).mode & 0o111 ? "x " : "- ") + fs.readFileSync(file, "base64");
    });
  })(dir);
  return out;
}

module.exports = {
  SANDBOX: SANDBOX, HOME: HOME, asked: asked, repos: repos,
  git: git, commit: commit, repo: repo, skillMd: skillMd, addOddEntries: addOddEntries,
  leftFolders: leftFolders, halfWay: halfWay, processesNaming: processesNaming, sourceModule: sourceModule, project: project, look: look, snapshot: snapshot,
};
