// project-shares.js — Who is given access to a project's folder in os-users
// mode, and who it is taken from.

var fs = require("fs");
var path = require("path");
var execFileSync = require("child_process").execFileSync;
var linkRule = require("./link-rule");
var osUsers = require("./os-users");

var _aclGrantCache = Object.create(null);

function aclCacheKey(projectPath, linuxUser) {
  return path.resolve(projectPath) + "::" + linuxUser;
}

// Why a home directory is left out of an access grant or revoke.
var HOME_SKIPPED = "home directory, skipped";

// Runs setfacl once for each of `calls` (its options) in the project's real
// folder, which is found by the link rule and held open from that check until
// the last call is over. Returns null after the calls. When nothing was
// started, returns why as { reason }, with `home` set for a home directory,
// which is left out only when `skipHome` is set. An error of setfacl is thrown.
function setfaclInProject(projectPath, calls, skipHome) {
  var folder = null;
  try {
    try {
      var found = linkRule.followLinks(projectPath);
      folder = linkRule.openEntry(found.real, fs.constants.O_DIRECTORY);
      var refusal = linkRule.linkRefusal(found.links, folder.uid);
      if (refusal) return { reason: refusal };
      if (skipHome && osUsers.isHomeDirectory(found.real)) return { home: true, reason: HOME_SKIPPED };
    } catch (e) {
      return { reason: "the real folder cannot be established: " + e.message };
    }
    calls.forEach(function (options) {
      execFileSync("setfacl", options.concat("."), {
        cwd: "/proc/self/fd/" + folder.fd,
        encoding: "utf8",
        timeout: 30000,
        stdio: "pipe",
      });
    });
    return null;
  } finally {
    if (folder) fs.closeSync(folder.fd);
  }
}

// Logs a failed setfacl and returns it as a result. A start that fails with
// ENOENT is a missing program: the folder it starts in is held open.
function setfaclFailure(e, what) {
  if (e.code === "ENOENT") {
    console.error("[os-users] setfacl is not installed. ACL support is required for OS user isolation.");
    console.error("[os-users] Install it with: " + osUsers.getAclInstallCommand());
    return { ok: false, reason: "setfacl is not installed" };
  }
  var errMsg = (e.stderr || e.message || "").toString();
  console.error("[os-users] Failed to " + what + ": " + errMsg);
  return { ok: false, reason: errMsg.trim() };
}

/**
 * Grant a Linux user ACL access (rwX) to a project directory.
 * Uses setfacl to add recursive + default ACL entries, in the project's real
 * folder. Skips home directories to avoid slow recursive ACL on large trees.
 * Returns { ok: true }, or { ok: false, reason } when access was not granted.
 */
function grantProjectAccess(projectPath, linuxUser) {
  if (osUsers.isHomeDirectory(projectPath)) {
    console.log("[os-users] Skipping ACL for home directory: " + projectPath);
    return { ok: false, reason: HOME_SKIPPED };
  }
  if (!osUsers.isSafeLinuxUsername(linuxUser)) {
    console.error("[os-users] Invalid Linux username for ACL grant: " + linuxUser);
    return { ok: false, reason: "invalid Linux username" };
  }
  var cacheKey = aclCacheKey(projectPath, linuxUser);
  if (_aclGrantCache[cacheKey]) {
    return { ok: true };
  }
  try {
    // Existing files, then the default ACL so new files also inherit access.
    var stopped = setfaclInProject(projectPath, [
      ["-R", "-m", "u:" + linuxUser + ":rwX"],
      ["-R", "-d", "-m", "u:" + linuxUser + ":rwX"],
    ], true);
    if (stopped) {
      if (stopped.home) console.log("[os-users] Skipping ACL for home directory: " + projectPath);
      else console.error("[os-users] ACL access for " + linuxUser + " not granted on " + projectPath + ": " + stopped.reason);
      return { ok: false, reason: stopped.reason };
    }
    _aclGrantCache[cacheKey] = true;
    console.log("[os-users] Granted ACL access for " + linuxUser + " on " + projectPath);
    return { ok: true };
  } catch (e) {
    delete _aclGrantCache[cacheKey];
    return setfaclFailure(e, "grant ACL access for " + linuxUser + " on " + projectPath);
  }
}

/**
 * Revoke a Linux user's ACL access from a project directory, in its real
 * folder. A home directory is skipped only when it is the project's own path.
 * Returns { ok: true }, or { ok: false, reason } when access was not revoked.
 */
function revokeProjectAccess(projectPath, linuxUser) {
  if (osUsers.isHomeDirectory(projectPath)) {
    console.log("[os-users] Skipping ACL revoke for home directory: " + projectPath);
    return { ok: false, reason: HOME_SKIPPED };
  }
  if (!osUsers.isSafeLinuxUsername(linuxUser)) {
    console.error("[os-users] Invalid Linux username for ACL revoke: " + linuxUser);
    return { ok: false, reason: "invalid Linux username" };
  }
  var cacheKey = aclCacheKey(projectPath, linuxUser);
  try {
    var stopped = setfaclInProject(projectPath, [
      ["-R", "-x", "u:" + linuxUser],
      ["-R", "-d", "-x", "u:" + linuxUser],
    ]);
    if (stopped) {
      console.error("[os-users] ACL access for " + linuxUser + " was not changed on " + projectPath + ": " + stopped.reason);
      return { ok: false, reason: stopped.reason };
    }
    delete _aclGrantCache[cacheKey];
    console.log("[os-users] Revoked ACL access for " + linuxUser + " on " + projectPath);
    return { ok: true };
  } catch (e) {
    return setfaclFailure(e, "revoke ACL access for " + linuxUser + " on " + projectPath);
  }
}

/**
 * Grant ACL access on a project directory to ALL users with linuxUser mappings.
 * Used when a project becomes public.
 * usersModule: the users.js module (getAllUsers, etc.)
 * Every account is tried. Returns { ok: true }, or the result of the first
 * grant that did not work.
 */
function grantAllUsersAccess(projectPath, usersModule) {
  var allUsers = usersModule.getAllUsers();
  var result = { ok: true };
  for (var i = 0; i < allUsers.length; i++) {
    if (allUsers[i].linuxUser) {
      var granted = grantProjectAccess(projectPath, allUsers[i].linuxUser);
      if (result.ok) result = granted;
    }
  }
  return result;
}

module.exports = {
  grantProjectAccess: grantProjectAccess,
  revokeProjectAccess: revokeProjectAccess,
  grantAllUsersAccess: grantAllUsersAccess,
};
