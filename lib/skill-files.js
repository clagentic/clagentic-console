"use strict";
// Looks at and installs a skill in a process of its own, so that with a Linux
// account per person the network is asked and the files are written by that
// account. The files of a skill go in beside their place and are renamed into
// it: they are all there, or what was there before still is.

var childProcess = require("child_process");
var osUsers = require("./os-users");
var personFiles = require("./person-files");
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
    var old = beside(file, "old");
    try { move(file, old); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      return;
    }
    retired.push(old);
  }
  function remove(file) { fs.rmSync(file, { recursive: true, force: true }); }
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
    var taken = ["ENOTEMPTY", "EEXIST", "ENOTDIR"];
    if (taken.indexOf(e.code) !== -1) e.message = "Another install of this skill may have been writing there at the same time. " + e.message;
    moved.reverse().forEach(function (pair) {
      // Where another install holds the place meanwhile, it stays and the copy it replaced goes.
      try { fs.renameSync(pair[0], pair[1]); } catch (err) {
        if (taken.indexOf(err.code) === -1) throw err;
        remove(pair[0]);
      }
    });
    [staged, linked].forEach(remove);
    // A folder made for this install goes again only while it is empty.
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

function skillWork(req) {
  var fs = require("fs");
  var tmp = fs.mkdtempSync(require("path").join(require("os").tmpdir(), "console-skill-"));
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
    fs.rmSync(tmp, { recursive: true, force: true });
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

// Starts the process for `want` { source, skill, commit?, base? }, as `account`
// when one is given. Throws what asUser() throws when nothing can be started;
// the promise rejects with why nothing was done.
function start(want, account) {
  var request = Object.assign({ url: skillSource.SOURCE.address(want.source), protocols: skillSource.SOURCE.protocols, limits: skillSource.LIMITS }, want);
  // Longer than the calls inside it, which have limits of their own.
  var options = { cwd: "/", encoding: "utf8", timeout: 4 * skillSource.LIMITS.fetchMs, killSignal: "SIGKILL", maxBuffer: 16 * 1000 * 1000 };
  var run = account ? osUsers.asUser(account, process.execPath, ["-e", SCRIPT], options)
    : { command: process.execPath, args: ["-e", SCRIPT], options: options };
  return new Promise(function (resolve, reject) {
    var child = childProcess.execFile(run.command, run.args, run.options, function (error, stdout, stderr) {
      // Nothing thrown here has a caller to catch it.
      try {
        if (error) throw new Error(personFiles.howItEnded(error, stderr));
        var answer = JSON.parse(stdout);
        if (!answer.done) throw new Error(answer.failed || "it gave no answer");
        resolve(answer.done);
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.on("error", function () {});
    child.stdin.end(JSON.stringify(request));
  });
}

module.exports = { start: start };
