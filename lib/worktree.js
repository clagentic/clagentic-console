var { execFileSync } = require("child_process");
var fs = require("fs");
var path = require("path");
var projectGit = require("./project-git");
var osUsersLib = require("./os-users");

// Every function below takes a trailing `opts` of { osUsers, account, asOwner }
// (default off). With osUsers on, each git process runs as `account`, the
// resolved account of the person who asks, and without one nothing starts:
// reads through projectGit.runGit, and `worktree add` and `worktree remove`
// through the shared as-account helper with that person's whole git config, as
// in a terminal. `asOwner` is for the search for worktrees, which no person
// asks for, and reads as the account that owns the repository. A failure keeps
// each caller's existing failure shape.

// A read-only git call in `cwd`. Off: the daemon's own execFileSync call.
function readGit(args, cwd, opts) {
  if (opts && opts.osUsers) {
    return projectGit.runGit(args, { cwd: cwd, osUsers: true, account: opts.account, asOwner: opts.asOwner, timeoutMs: 5000 });
  }
  return projectGit.startGit("git " + args[0], execFileSync, "git", args, {
    cwd: cwd, encoding: "utf8", timeout: 5000, stdio: ["pipe", "pipe", "pipe"],
  });
}

// A git call that changes the repository (worktree add and remove) in `cwd`.
function writeGit(args, cwd, opts) {
  var execOpts = { cwd: cwd, encoding: "utf8", timeout: 15000, stdio: ["pipe", "pipe", "pipe"] };
  if (opts && opts.osUsers) {
    // Messages stay in the C locale so that a refusal can be recognised.
    // Ordinary end: ended hard, git leaves a registered and locked worktree.
    var spec = osUsersLib.asUser(opts.account, "git", args,
      Object.assign({ killSignal: "SIGTERM" }, execOpts, { env: { LC_ALL: "", LC_MESSAGES: "C", LANGUAGE: "C" } }));
    try {
      return projectGit.startGit("git " + args[0], execFileSync, spec.command, spec.args, spec.options);
    } catch (e) {
      throw projectGit.explain(e);
    }
  }
  return projectGit.startGit("git " + args[0], execFileSync, "git", args, execOpts);
}

// Parse `git worktree list --porcelain` output into structured objects
function parseWorktreeOutput(output) {
  var worktrees = [];
  var current = null;
  var lines = output.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (line.indexOf("worktree ") === 0) {
      if (current) worktrees.push(current);
      current = { path: line.slice(9), branch: null, bare: false, detached: false };
    } else if (line.indexOf("branch ") === 0 && current) {
      // refs/heads/feat/login -> feat/login
      var ref = line.slice(7);
      var headsIdx = ref.indexOf("refs/heads/");
      current.branch = headsIdx === 0 ? ref.slice(11) : ref;
    } else if (line === "bare" && current) {
      current.bare = true;
    } else if (line === "detached" && current) {
      current.detached = true;
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

// Check if a given path is itself a worktree (not the main working tree)
function isWorktree(projectPath, opts) {
  try {
    var gitDir = readGit(["rev-parse", "--git-dir"], projectPath, opts).trim();
    var commonDir = readGit(["rev-parse", "--git-common-dir"], projectPath, opts).trim();
    var absGit = path.resolve(projectPath, gitDir);
    var absCommon = path.resolve(projectPath, commonDir);
    return absGit !== absCommon;
  } catch (e) {
    return opts && opts.asOwner ? null : false; // the search takes null as not known
  }
}

// The folder `p` really is, links followed. A part that does not exist is taken
// as typed. Null when it cannot be resolved, and for a path with "..", which
// does not say where it leads without the links before it.
function realFolder(p) {
  if (p.split(/[\\/]/).indexOf("..") !== -1) return null;
  return osUsersLib.realpathThroughMissing(p);
}

// Whether `real` lies inside `realParent`, both results of realFolder.
function liesInside(realParent, real) {
  return realParent !== null && real !== null && real.indexOf(realParent + path.sep) === 0;
}

// The main repository's top for `folder`, a resolved path, else `folder`: also
// for a bare main repository, a submodule, and when git gives no answer.
function memoryRoot(folder, opts) {
  try {
    var main = parseWorktreeOutput(readGit(["worktree", "list", "--porcelain"], folder, opts))[0];
    return !main.bare && fs.existsSync(path.join(main.path, ".git")) ? main.path : folder;
  } catch (e) {
    return folder;
  }
}

// Whether the folder is certainly not there: no entry of that name, and the
// nearest entry above it is a folder, so no broken link is on the way.
function isGone(folder) {
  for (var at = folder; ; at = path.dirname(at)) {
    try {
      fs.lstatSync(at);
      break;
    } catch (e) {
      if (e.code !== "ENOENT") return false;
    }
  }
  try { return at !== folder && fs.statSync(at).isDirectory(); } catch (e) { return false; }
}

var failures = new Set(); // each is in the log once

// Scan worktrees for a given project path
// Returns array of { path, branch, bare, detached, accessible }
// accessible = true if the folder the worktree really is lies inside the folder
// parentPath really is. Null when the search could not be made, which says
// nothing about what there is.
function scanWorktrees(projectPath, opts) {
  var resolvedParent = path.resolve(projectPath);
  var realParent = realFolder(resolvedParent);
  try {
    // Git would pass such a link and take a repository above it.
    projectGit.rootAbove(fs.realpathSync(resolvedParent), true);
    var output = readGit(["worktree", "list", "--porcelain"], resolvedParent, opts);
    var all = parseWorktreeOutput(output);
    // Filter out bare worktrees and the main worktree itself
    var results = [];
    for (var i = 0; i < all.length; i++) {
      var wt = all[i];
      if (wt.bare) continue;
      var realWt = realFolder(wt.path);
      // Git names real folders, so a project reached through a link is found
      // among its own worktrees by where it leads.
      if (path.resolve(wt.path) === resolvedParent || (realWt !== null && realWt === realParent)) continue;
      wt.accessible = liesInside(realParent, realWt);
      // The folder cannot be looked at, so nothing is known about where it is.
      wt.unreadable = realWt === null && osUsersLib.realpathThroughMissing(wt.path) === null;
      wt.dirName = path.basename(wt.path);
      results.push(wt);
    }
    return results;
  } catch (e) {
    if (!e.brokenLink && (isGone(resolvedParent) || fs.existsSync(resolvedParent) && projectGit.hasNoRepository(resolvedParent))) return [];
    var line = "[daemon] Worktree search failed for " + resolvedParent + ", its worktrees are left as they are: " + e.message;
    if (!failures.has(line)) console.warn(line);
    failures.add(line);
    return null;
  }
}

// Create a new worktree inside the parent project directory
// Returns { ok, path, error }
function createWorktree(projectPath, branchName, dirName, baseBranch, opts) {
  var resolvedParent = path.resolve(projectPath);
  var wtPath = path.join(resolvedParent, dirName || branchName);
  var base = baseBranch || "main";
  // Git would follow a link of that name, and the app registers what it makes.
  if (opts && opts.osUsers && !liesInside(realFolder(resolvedParent), realFolder(wtPath))) {
    return { ok: false, error: "That directory name leads outside the project folder" };
  }
  // Try creating with -b (new branch)
  try {
    writeGit(["worktree", "add", wtPath, "-b", branchName, base], resolvedParent, opts);
    return { ok: true, path: wtPath };
  } catch (e) {
    // Branch may already exist, try without -b
    try {
      writeGit(["worktree", "add", wtPath, branchName], resolvedParent, opts);
      return { ok: true, path: wtPath };
    } catch (e2) {
      // After a time limit, or with no branch to fall back on, the first words say why.
      var told = e.code === "ETIMEDOUT" || /invalid reference/.test(String(e2.stderr)) ? e : e2;
      var why = opts && opts.osUsers ? projectGit.failureText(told) : told.message;
      return { ok: false, error: why || "Failed to create worktree" };
    }
  }
}

// Resolve the actual registered path for a worktree identified by dirName
// (the leaf directory name, i.e. path.basename of the worktree's git-registered
// path -- see scanWorktrees()'s wt.dirName). Blindly reconstructing
// path.join(parentPath, dirName) is only correct when the worktree lives
// directly inside parentPath; a worktree registered elsewhere (e.g. created
// via `git worktree add ../sibling -b x` outside the app, or nested under a
// subdirectory) has a basename that does not round-trip back to its real
// path, and git then rejects the reconstructed path as "not a valid working
// tree" (lr-76fbc3). Matching against `git worktree list --porcelain` finds
// the actual registered path regardless of where it lives on disk.
//
// Matching on basename alone is not safe: two DIFFERENT parents can each
// register a worktree with the same leaf dirName (e.g. ./feat and
// ../sibling/feat), and `git worktree list` for either parent's repo returns
// BOTH entries (worktrees are tracked per-repository, not per-caller-cwd).
// Picking the first basename match would silently remove whichever one
// happens to sort first -- a wrong-target deletion is worse than the
// original "not a valid working tree" failure it replaced. So we bind the
// match to the caller's actual parent identity: first look for an entry
// whose resolved path is registered directly under resolvedParent (the
// expected common case); only fall back to a basename-only match when that
// yields exactly one candidate anywhere. If more than one candidate remains
// after both passes, the match is genuinely ambiguous -- refuse to guess and
// return null so the caller surfaces {ok:false,error} instead of resolving
// to a possibly-wrong path (PR #365 review).
//
// Returns the resolved absolute path, or null if no worktree with that
// dirName can be unambiguously resolved under parentPath.
function resolveWorktreePath(resolvedParent, worktreeDirName, opts) {
  try {
    var output = readGit(["worktree", "list", "--porcelain"], resolvedParent, opts);
    var all = parseWorktreeOutput(output);
    var underParent = [];
    var basenameMatches = [];
    for (var i = 0; i < all.length; i++) {
      var wt = all[i];
      if (wt.bare) continue;
      if (path.basename(wt.path) !== worktreeDirName) continue;
      var resolvedWt = path.resolve(wt.path);
      basenameMatches.push(resolvedWt);
      if (resolvedWt === path.join(resolvedParent, worktreeDirName)) {
        underParent.push(resolvedWt);
      }
    }
    // Preferred: exactly one entry registered directly under this parent.
    if (underParent.length === 1) return underParent[0];
    if (underParent.length > 1) return null; // should be impossible; refuse to guess
    // Fallback: no entry lives directly under the parent (e.g. the
    // lr-76fbc3 "registered elsewhere on disk" case) -- only safe when the
    // basename identifies a single worktree across the whole repo.
    if (basenameMatches.length === 1) return basenameMatches[0];
    return null; // zero or ambiguous multiple matches -- caller surfaces an error
  } catch (e) {
    // fall through to null -- caller falls back to the naive join
  }
  return null;
}

// Remove a worktree
// Returns { ok, error }
function removeWorktree(projectPath, worktreeDirName, opts) {
  var resolvedParent = path.resolve(projectPath);
  // Resolve against what git actually registered rather than assuming the
  // worktree lives directly inside resolvedParent (lr-76fbc3), and bind that
  // resolution to THIS parent so a same-basename worktree under a different
  // parent is never matched (PR #365 review). Fall back to the naive join
  // only if resolveWorktreePath found no unambiguous match -- that join is
  // always scoped to resolvedParent, so it can only ever point at a path
  // under the caller's own parent directory (never at another parent's
  // worktree); if nothing is registered there git rejects it and the real
  // error is surfaced to the caller below.
  var wtPath = resolveWorktreePath(resolvedParent, worktreeDirName, opts) || path.join(resolvedParent, worktreeDirName);
  // Try normal remove first
  try {
    writeGit(["worktree", "remove", wtPath], resolvedParent, opts);
    return { ok: true };
  } catch (e) {
    if (e.untrustedFolder || e.inWords) return { ok: false, error: e.message };
    // Only git's own words are matched: another error may name a path that
    // happens to contain them.
    var gitSaid = String(e.stderr || "");
    // If dirty, report to user
    if (gitSaid.indexOf("modified") !== -1 || gitSaid.indexOf("untracked") !== -1) {
      return { ok: false, error: "Worktree has uncommitted changes. Commit or discard them first." };
    }
    if (gitSaid.indexOf("locked") !== -1) {
      return { ok: false, error: "Worktree is locked. Unlock it first with: git worktree unlock" };
    }
    return { ok: false, error: gitSaid || e.message || "Failed to remove worktree" };
  }
}

module.exports = { scanWorktrees: scanWorktrees, createWorktree: createWorktree, removeWorktree: removeWorktree, isWorktree: isWorktree, memoryRoot: memoryRoot };
