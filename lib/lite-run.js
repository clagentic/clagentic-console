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

function enrolOne(o, project, done) {
  var access = o.osUsers ? project.access() : null;
  start({ verb: "enroll", dir: project.dir, osUsers: o.osUsers, ownerId: access && access.ownerId, findUserById: o.findUserById }, function (failure) {
    if (!failure) console.log("[daemon] Lite auto-enrolled project: " + logText(project.dir));
    else console.warn("[daemon] Lite auto-enroll failed for " + logText(project.dir) + ": " + logText(failure.message, 400));
    done();
  });
}

/**
 * Enrols, without being asked, those of `projects` that are not enrolled yet,
 * when Lite is installed.
 * projects: [{ dir, access() }], where access() answers with the project's
 * access record as it is now.
 * o: { osUsers, findUserById }.
 */
function autoEnroll(o, projects) {
  if (!liteDetect.detectLite().installed) return;
  projects.forEach(function (project) {
    if (project.dir && !liteDetect.isProjectEnrolled(project.dir)) enrolOne(o, project, function () {});
  });
}

module.exports = { start: start, autoEnroll: autoEnroll };
