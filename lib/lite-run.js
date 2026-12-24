"use strict";
// The one place that starts `clagentic-lite` for a project, for what the daemon
// enrols by itself and for what is asked in the page.
//
// In os-users mode it starts as the Linux account of the project's owner, or not
// at all: nothing here starts it as the console's account in that mode.

var childProcess = require("child_process");
var fs = require("fs");
var path = require("path");
var { CLAGENTIC_HOME, REAL_HOME } = require("./config");
var liteDetect = require("./lite-detect");
var { logText } = require("./log-field");
var { asUser, resolveOwnerAccount, OS_USER_ERROR } = require("./os-users");

var LITE = "clagentic-lite";
var RUN_LIMIT_MS = 30000;
var FIND_LIMIT_MS = 5000;
// Prints the first of its arguments that is a program the account can run.
var FIND_SCRIPT = 'for p do if [ -f "$p" ] && [ -x "$p" ]; then printf %s "$p"; exit 0; fi; done';
var NO_OWNER = "This project has no owner, so nothing was started. An administrator can give it one in Project Settings.";

function ownerAccount(o) {
  if (!o.ownerId) throw new Error(NO_OWNER);
  try {
    return resolveOwnerAccount({ osUsers: true, ownerId: o.ownerId, findUserById: o.findUserById });
  } catch (e) {
    if (e.code !== OS_USER_ERROR.RECORD_MISSING) throw e;
    throw new Error("The owner of this project has no user record, so nothing was started");
  }
}

// The Lite the account runs: its own places first, as lite-detect has them for
// the console, then the PATH, each only if that account can run it, which is
// asked as that account.
function programFor(account) {
  var home = account.info.home;
  var dirs = [path.join(home, ".local", "bin"), path.join(home, "bin")]
    .concat(String(process.env.PATH || "").split(path.delimiter));
  var candidates = dirs.filter(path.isAbsolute).map(function (dir) { return path.join(dir, LITE); });
  var find = asUser(account.info, "/bin/sh", ["-c", FIND_SCRIPT, "sh"].concat(candidates),
    { cwd: "/", timeout: FIND_LIMIT_MS, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  var found = childProcess.execFileSync(find.command, find.args, find.options);
  if (!found) throw new Error("Clagentic: Lite is not set up for the account " + account.linuxUser + ", so nothing was started");
  return found;
}

function within(dir, folder) {
  var rel = path.relative(folder, dir);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

// The Lite folder named for the console is handed on, unless it is the
// console's own.
function liteEnv() {
  var named = process.env.CLAGENTIC_LITE_HOME;
  if (!named) return undefined;
  var folder = path.resolve(named);
  try { folder = fs.realpathSync(folder); } catch (e) { if (e.code !== "ENOENT" && e.code !== "EACCES") throw e; }
  if (within(folder, REAL_HOME) || within(folder, CLAGENTIC_HOME)) return undefined;
  return { CLAGENTIC_LITE_HOME: named };
}

function spawnSpec(o) {
  var args = [o.verb, o.dir];
  if (!o.osUsers) return { spec: { command: LITE, args: args, options: { timeout: RUN_LIMIT_MS } } };
  var account = ownerAccount(o);
  // "/" is a working folder every account can enter; the project is named in
  // the arguments.
  var options = { timeout: RUN_LIMIT_MS, cwd: "/", env: liteEnv() };
  return { spec: asUser(account.info, programFor(account), args, options), account: account };
}

// What an enrollment writes into a project.
var ENROLLMENT_ENTRIES = [
  ".clagentic", ".clagentic/lite", ".claude", ".claude/settings.json", ".claude/commands",
  "CLAUDE.md", ".gitignore", ".git/hooks", ".git/hooks/pre-commit", ".git/hooks/pre-push",
];
var NAMED_LIMIT = 5;

// The entry of `dir` named `rel`, looked at without following a link on the
// way or at the end, or null.
function entryOf(dir, rel) {
  var at = dir;
  var stat = null;
  var parts = rel.split("/");
  for (var i = 0; i < parts.length; i++) {
    if (stat && !stat.isDirectory()) return null;
    at = path.join(at, parts[i]);
    try {
      stat = fs.lstatSync(at);
    } catch (e) {
      return null;
    }
  }
  return stat;
}

function entriesOfOthers(dir, uid) {
  var names = ENROLLMENT_ENTRIES.slice();
  var lite = entryOf(dir, ".clagentic/lite");
  if (lite && lite.isDirectory()) {
    try {
      fs.readdirSync(path.join(dir, ".clagentic", "lite")).forEach(function (name) { names.push(".clagentic/lite/" + name); });
    } catch (e) {
      console.warn("[daemon] Could not list the Lite folder of " + logText(dir) + ": " + logText(e.message));
    }
  }
  return names.filter(function (rel) {
    var stat = entryOf(dir, rel);
    return !!stat && stat.uid !== uid;
  });
}

// Nothing is changed or removed here: the entries are named, with the remedy.
function othersNotice(dir, account) {
  var others = entriesOfOthers(dir, account.info.uid);
  if (!others.length) return "";
  var named = others.slice(0, NAMED_LIMIT).join(", ") + (others.length > NAMED_LIMIT ? " and more" : "");
  return "\nEntries of the enrollment in this project belong to another account: " + named +
    ". The host's administrator can hand them to the project's owner.";
}

/**
 * Runs `clagentic-lite <verb> <dir>`.
 * o: { verb, dir, osUsers, ownerId, findUserById }.
 * done(failure): null, or { refused, message } where `refused` says that nothing
 * was started and `message` is what to tell.
 */
function start(o, done) {
  var run;
  try {
    run = spawnSpec(o);
  } catch (e) {
    done({ refused: true, message: e.message });
    return;
  }
  function finished(err, stdout, stderr) {
    if (!err) return done(null);
    var said = (stderr && String(stderr).trim()) || err.message || o.verb + " failed";
    done({ refused: false, message: said + (run.account ? othersNotice(o.dir, run.account) : "") });
  }
  try {
    childProcess.execFile(run.spec.command, run.spec.args, run.spec.options, finished);
  } catch (e) {
    finished(e);
  }
}

// Whether anybody but its owner has been given the project. An access that
// cannot be asked counts as given to others.
function sharedWithOthers(access) {
  if (!access || access.visibility !== "private") return true;
  return (access.allowedUsers || []).some(function (id) { return id !== access.ownerId; });
}

function askAccess(project) {
  try {
    var access = project.access();
    return access && !access.error ? access : null;
  } catch (e) {
    console.warn("[daemon] The access to " + logText(project.dir) + " could not be read: " + logText(e.message));
    return null;
  }
}

// Why nothing starts by itself for a project of this access, or null.
function notByItself(access) {
  if (!access) return "who can open it could not be asked. Its owner or an administrator can enrol it in Project Settings.";
  if (!access.ownerId) return NO_OWNER;
  if (sharedWithOthers(access)) return "it is shared with other people. Its owner or an administrator can enrol it in Project Settings.";
  return null;
}

// The projects the log has named as left out since this process started.
var told = new Set();

function leftOut(dir, why) {
  if (told.has(dir)) return;
  told.add(dir);
  console.log("[daemon] Lite auto-enroll left out " + logText(dir) + ": " + logText(why, 400));
}

function enrolOne(o, project, done) {
  var access = null;
  if (o.osUsers) {
    access = askAccess(project);
    var why = notByItself(access);
    if (why) {
      leftOut(project.dir, why);
      return done();
    }
  }
  start({ verb: "enroll", dir: project.dir, osUsers: o.osUsers, ownerId: access && access.ownerId, findUserById: o.findUserById }, function (failure) {
    if (!failure) console.log("[daemon] Lite auto-enrolled project: " + logText(project.dir));
    else if (failure.refused) leftOut(project.dir, failure.message);
    else console.warn("[daemon] Lite auto-enroll failed for " + logText(project.dir) + ": " + logText(failure.message, 800));
    done();
  });
}

/**
 * Enrols, without being asked, those of `projects` that are not enrolled yet,
 * when Lite is installed. In os-users mode only a project nobody but its owner
 * has been given, one at a time, so that each is judged when its turn comes.
 * projects: [{ dir, access() }], where access() answers with the project's
 * access record as it is now.
 * o: { osUsers, findUserById }.
 */
function autoEnroll(o, projects) {
  if (!liteDetect.detectLite().installed) return;
  var waiting = projects.filter(function (project) { return !!project.dir; });
  (function next() {
    var project = waiting.shift();
    if (!project) return;
    if (liteDetect.isProjectEnrolled(project.dir)) return next();
    if (o.osUsers) return enrolOne(o, project, next);
    enrolOne(o, project, function () {});
    next();
  })();
}

module.exports = { start: start, autoEnroll: autoEnroll, sharedWithOthers: sharedWithOthers };
