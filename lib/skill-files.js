"use strict";
// Looks at and installs a skill in a process of its own, so that with a Linux
// account per person the network is asked and the files are written by that
// account. The files of a skill go in beside their place and are renamed into
// it: they are all there, or what was there before still is.

var childProcess = require("child_process");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var osUsers = require("./os-users");
var skillSource = require("./skill-source");

// Handed to the process as source. Puts `files` in <base>/.agents/skills/<name>
// and links <base>/.claude/skills/<name> to it.
function placeSkill(base, name, files) {
  var fs = require("fs");
  var path = require("path");
  var target = path.join(base, ".agents", "skills", name);
  var link = path.join(base, ".claude", "skills", name);
  var id = process.pid + "-" + Date.now().toString(36);
  function beside(file, tag) { return path.join(path.dirname(file), "." + name + "." + tag + "-" + id); }
  var staged = beside(target, "new");
  var linked = beside(link, "new");
  var made = [];
  var moved = [];
  var retired = [];
  function move(from, to) { fs.renameSync(from, to); moved.push([to, from]); }
  function putAside(file) {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
    retired.push(beside(file, "old"));
    move(file, retired[retired.length - 1]);
  }
  function remove(file) { fs.rmSync(file, { recursive: true, force: true }); }
  // Only a skill, or a link, is ever replaced; a parent folder may lead anywhere.
  [target, link].forEach(function (file) {
    var at = fs.lstatSync(file, { throwIfNoEntry: false });
    if (at && !at.isSymbolicLink() && !fs.existsSync(path.join(file, "SKILL.md"))) throw new Error(file + " is there and is not a skill, so nothing was installed.");
  });
  try {
    made.push(fs.mkdirSync(path.dirname(target), { recursive: true }));
    made.push(fs.mkdirSync(path.dirname(link), { recursive: true }));
    files.forEach(function (file) {
      var to = path.join(staged, file.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, file.bytes, { mode: file.executable ? 0o777 : 0o666, flag: "wx" });
    });
    putAside(target);
    move(staged, target);
    // .claude/skills may itself lead to .agents/skills: then there is no link to make.
    var from = fs.realpathSync(path.dirname(link));
    var to = fs.realpathSync(path.dirname(target));
    if (from !== to) {
      fs.symlinkSync(path.relative(from, path.join(to, name)), linked);
      putAside(link);
      move(linked, link);
    }
  } catch (e) {
    moved.reverse().forEach(function (pair) { fs.renameSync(pair[0], pair[1]); });
    [staged, linked].forEach(remove);
    // A folder made for this install goes again only while it is empty: another
    // skill may have been installed into it meanwhile.
    [path.dirname(target), path.dirname(link)].forEach(function (dir, i) {
      for (; made[i]; dir = path.dirname(dir)) {
        try { fs.rmdirSync(dir); } catch (err) { return; }
        if (dir === made[i]) return;
      }
    });
    throw e;
  }
  retired.forEach(function (file) {
    try { remove(file); } catch (e) { process.stderr.write("left behind: " + e.message + "\n"); }
  });
}

// Removes all or none: each place is a link, a skill, or `named` by the record.
function removeSkill(fs, path, list, named) {
  var gone = JSON.parse(list);
  gone.forEach(function (file) {
    var at = fs.lstatSync(file, { throwIfNoEntry: false });
    if (at && !at.isSymbolicLink() && file !== named && !fs.existsSync(path.join(file, "SKILL.md"))) throw new Error(file + " is not a skill, so nothing was removed.");
  });
  gone.forEach(function (file) { fs.rmSync(file, { recursive: true, force: true }); });
  return true;
}

function skillWork(req) {
  var fs = require("fs");
  var tmp = req.tmp;
  fs.mkdirSync(tmp, { mode: 0o700 });
  try {
    var found = readSkill(req, tmp);
    if (req.base) {
      placeSkill(req.base, req.skill, found.files);
      delete found.skillMd;
    }
    found.files.forEach(function (file) {
      file.sha256 = require("crypto").createHash("sha256").update(file.bytes).digest("hex");
      delete file.bytes;
    });
    return found;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { process.stderr.write("a temporary folder was left behind: " + e.message + "\n"); }
  }
}

var SCRIPT = [
  skillSource.readSkill.toString(),
  placeSkill.toString(),
  skillWork.toString(),
  "var answer;",
  "try { answer = { done: skillWork(JSON.parse(require('fs').readFileSync(0, 'utf8'))) }; }",
  "catch (e) { answer = { failed: e.message }; }",
  "process.stdout.write(JSON.stringify(answer));",
].join("\n");

// Folder -> the install into it that everything after waits for.
var installs = new Map();

// Starts the process for `want` { source, skill, commit?, base? }, as `account`
// when one is given. Throws what asUser() throws when nothing can be started;
// the promise rejects with why nothing was done, and its stop() ends the work.
function start(want, account) {
  // Named here, so that it can be removed when the process is ended. An account
  // may not reach the console's own temporary folder.
  var tmp = path.join(account ? "/tmp" : os.tmpdir(), "console-skill-" + crypto.randomBytes(8).toString("hex"));
  var request = Object.assign({ url: skillSource.SOURCE.address(want.source), protocols: skillSource.SOURCE.protocols, limits: skillSource.LIMITS, tmp: tmp }, want);
  function as(script, args, options) {
    var argv = ["-e", script].concat(args);
    return account ? osUsers.asUser(account, process.execPath, argv, options) : { command: process.execPath, args: argv, options: options };
  }
  // Its own process group, so that ending it ends git and git's helpers too.
  var run = as(SCRIPT, [], { cwd: "/", detached: true, stdio: ["pipe", "pipe", "pipe"] });
  var child = null;
  var stopped = false;
  function end() {
    if (!child || !child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch (e) {
      if (e.code !== "ESRCH") console.error("[skill-files] the process group was not ended: " + e.message);
    }
  }
  function removeFolder() {
    var rm = as("require('fs').rmSync(process.argv[1], { recursive: true, force: true })", [tmp], { cwd: "/" });
    childProcess.execFile(rm.command, rm.args, rm.options, function (error) {
      if (error) console.error("[skill-files] a temporary folder was left behind: " + tmp);
    });
  }
  function go() {
    return new Promise(function (resolve, reject) {
      if (stopped) return reject(new Error("the request was closed"));
      var output = [];
      var said = "";
      var why = null;
      child = childProcess.spawn(run.command, run.args, run.options);
      // Longer than the calls inside it, which have limits of their own.
      var timer = setTimeout(function () { why = "it did not end in time"; end(); }, 4 * skillSource.LIMITS.fetchMs);
      child.stdout.on("data", function (d) { output.push(d); });
      child.stderr.on("data", function (d) { said = (said + d).slice(-2000); });
      child.on("error", function (e) { why = e.message; });
      child.on("close", function (code, signal) {
        clearTimeout(timer);
        // A helper can outlive the git that was ended for taking too long.
        end();
        child = null;
        // Nothing thrown here has a caller to catch it.
        try {
          var answer = JSON.parse(Buffer.concat(output).toString("utf8"));
          if (said) console.error("[skill-files] " + said.trim());
          if (answer.done) resolve(answer.done);
          else reject(new Error(answer.failed || "it gave no answer"));
        } catch (e) {
          reject(new Error(why || osUsers.howItFailed({ stderr: said, signal: signal, status: code })));
          try { removeFolder(); } catch (err) { console.error("[skill-files] a temporary folder was left behind: " + tmp + ": " + err.message); }
        }
      });
      child.stdin.on("error", function () {});
      child.stdin.end(JSON.stringify(request));
    });
  }
  var work;
  if (!want.base) work = go();
  else {
    // Installs into one folder take turns: two at once could take each other's files.
    var folder = path.join(want.base, ".agents", "skills", want.skill);
    work = (installs.get(folder) || Promise.resolve()).then(go);
    var turn = work.catch(function () {}).then(function () {
      if (installs.get(folder) === turn) installs.delete(folder);
    });
    installs.set(folder, turn);
  }
  work.stop = function () { stopped = true; end(); };
  return work;
}

module.exports = { start: start, removeSkill: removeSkill };
