"use strict";
// The one place that starts `clagentic-lite` for a project, for what the daemon
// enrols by itself and for what is asked in the page.
//
// In os-users mode it starts as the Linux account of the project's owner, or not
// at all: nothing here starts it as the console's account in that mode.

var childProcess = require("child_process");
var liteDetect = require("./lite-detect");
var { logText } = require("./log-field");
var { asUser, resolveOwnerAccount, OS_USER_ERROR } = require("./os-users");

var RUN_LIMIT_MS = 30000;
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

function spawnSpec(o) {
  var args = [o.verb, o.dir];
  if (!o.osUsers) return { command: "clagentic-lite", args: args, options: { timeout: RUN_LIMIT_MS } };
  // "/" is a working folder every account can enter; the project is named in
  // the arguments.
  return asUser(ownerAccount(o).info, "clagentic-lite", args, { timeout: RUN_LIMIT_MS, cwd: "/" });
}

/**
 * Runs `clagentic-lite <verb> <dir>`.
 * o: { verb, dir, osUsers, ownerId, findUserById }.
 * done(failure): null, or { refused, message } where `refused` says that nothing
 * was started and `message` is what to tell.
 */
function start(o, done) {
  var spec;
  try {
    spec = spawnSpec(o);
  } catch (e) {
    done({ refused: true, message: e.message });
    return;
  }
  function finished(err, stdout, stderr) {
    if (!err) return done(null);
    var said = stderr && String(stderr).trim();
    done({ refused: false, message: said || err.message || o.verb + " failed" });
  }
  try {
    childProcess.execFile(spec.command, spec.args, spec.options, finished);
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
    else console.warn("[daemon] Lite auto-enroll failed for " + logText(project.dir) + ": " + logText(failure.message, 400));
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
