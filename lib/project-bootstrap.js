// project-bootstrap.js - the processes the daemon starts to create a project on
// behalf of a user: `git init` for a new project and `git clone` for a cloned
// one, plus the folder they work in: made here, and removed again when that
// fails. daemon.js cannot be required, so the account handling lives here, where
// it is reached the same way by the daemon and by its tests.
//
// In os-users mode both run as the creator's Linux account, started through
// the shared as-account helper (os-users.js asUser). A creator with no mapped
// account, or whose account is gone, is refused with a named error; nothing is
// ever created as the daemon account in their place.

var fs = require("fs");
var childProcess = require("child_process");
var osUsers = require("./os-users");
var projectGit = require("./project-git");
var validateCloneUrl = require("./clone-validate").validateCloneUrl;

var INIT_LIMIT_MS = 15000;

// A new or cloned project's folder can be a whole repository.
var PROJECT_REMOVAL_LIMIT_MS = 60000;

/**
 * The account a project is created as, or null when os-users mode is off or no
 * user is creating it (those keep the daemon's behaviour). Throws an
 * OsUserError for a creator that is present but cannot be run as.
 * @returns {?{linuxUser: string, info: object}}
 */
function resolveCreator(osUsersMode, wsUser) {
  if (!osUsersMode || !wsUser) return null;
  return osUsers.resolveUserAccount(wsUser);
}

// The error for creating a project under a name that is taken. It says who can
// add the folder, by the rule add_project applies (project-sessions-projects.js).
function takenError(o) {
  var user = o.wsUser;
  var mayAdd = !o.osUsers || !user || user.role === "admin" ||
    (!!user.linuxUser && osUsers.isInsideOwnHome(o.targetDir, user.linuxUser));
  return "The folder " + o.targetDir + " already exists. " +
    (mayAdd ? "To use it, add it as a project under 'Existing directory'." : "An administrator can add it as a project.");
}

/**
 * Makes the folder of a new project and returns the error to show, or null when
 * this call made it. The mkdir is the only check: it makes that one level, fails
 * when the name is taken, and a folder that was there is not touched. A clone's
 * address is checked first, so a refused one leaves no folder.
 * o: { targetDir, osUsers, wsUser } to create; { targetDir, cloneUrl, mode } to clone.
 */
function makeProjectDir(o) {
  var cloning = o.cloneUrl !== undefined;
  var urlError = cloning ? validateCloneUrl(o.cloneUrl) : null;
  if (urlError) return urlError;
  try {
    fs.mkdirSync(o.targetDir, o.mode === undefined ? undefined : { mode: o.mode });
    return null;
  } catch (e) {
    if (e.code !== "EEXIST") return (cloning ? "Failed to prepare project directory: " : "Failed to create project: ") + e.message;
    return cloning ? "Target directory already in use: " + o.targetDir : takenError(o);
  }
}

/**
 * `git init` in targetDir, as the creator's account in os-users mode: the
 * directory is handed to the account first, and git runs as it.
 */
function initRepo(o) {
  // Ended hard, so that a git that is stopped does not hold the console.
  var limited = { cwd: o.targetDir, timeout: INIT_LIMIT_MS, killSignal: "SIGKILL" };
  var creator = resolveCreator(o.osUsers, o.wsUser);
  if (!creator) {
    projectGit.startGit("git init", childProcess.execFileSync, "git", ["init"], limited);
    return;
  }
  // Settled before the directory is touched: a refused spawn leaves it as it was.
  var run = osUsers.asUser(creator.info, "git", ["init"], limited);
  fs.chmodSync(o.targetDir, 0o700);
  childProcess.execFileSync("chown", ["-R", creator.info.uid + ":" + creator.info.gid, o.targetDir]);
  projectGit.startGit("git init", childProcess.execFileSync, run.command, run.args, run.options);
}

/**
 * What to spawn for `git clone`: { command, args, options }. Without an account
 * it is git with the daemon's environment plus the clone's own overrides, as
 * before; with one it is the account's, with only the overrides added.
 * cloneArgSpec: { args, envOverrides } from buildCloneArgs.
 */
function cloneSpawnSpec(account, cloneArgSpec, baseDir) {
  var options = { cwd: baseDir };
  if (!account) {
    options.env = Object.assign({}, process.env, cloneArgSpec.envOverrides);
    return { command: "git", args: cloneArgSpec.args, options: options };
  }
  options.env = cloneArgSpec.envOverrides;
  return osUsers.asUser(account.info, "git", cloneArgSpec.args, options);
}

/**
 * Removes the folder of a project whose creation failed and returns the error to
 * show: `error`, followed by the folder's name only when it could not be removed.
 */
function abandonProject(targetDir, error) {
  if (osUsers.removeFolders([targetDir], PROJECT_REMOVAL_LIMIT_MS).length) return error;
  return error + " The folder " + targetDir + " could not be removed and is still there.";
}

module.exports = { resolveCreator: resolveCreator, makeProjectDir: makeProjectDir, initRepo: initRepo, cloneSpawnSpec: cloneSpawnSpec, abandonProject: abandonProject };
