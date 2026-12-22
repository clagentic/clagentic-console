// Running read-only git on behalf of a connected client.
//
// Client-supplied values never reach git unchecked: a revision must be a
// hex object name (so it cannot be read as an option), and a path must be
// project-relative (see project-file-scope.resolveGitPath).
//
// A repository's own config can name programs git will run (textconv,
// diff.external, core.fsmonitor, hooks). Those must only ever run with the
// authority of whoever owns the repository, never with a viewer's:
//   - in os-users mode git runs as the account that owns the repository, with
//     that account's own groups, not as the connection's user (see
//     repositoryOwner). Who may look at the repository is settled by the access
//     gate before a handler runs;
//   - otherwise git runs as the daemon, as every other daemon action does;
//   - on every call the config-driven programs are switched off, and only
//     committed blobs are read, so no clean/smudge or textconv filter runs
//     over working-tree content.
// No safe.directory override is ever passed: a repository whose owner git
// does not trust is refused by git itself.

var fs = require("fs");
var path = require("path");
var childProcess = require("child_process");

var COMMIT_HASH_RE = /^[0-9a-fA-F]{4,64}$/;

// Config that would otherwise let a repository run a program.
var HARDENING_CONFIG = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "diff.external=",
];

// Subcommands that render diffs, and so consult textconv and external drivers.
var DIFF_RENDERING = { diff: true, show: true, log: true };

// As many links as the kernel follows in one path.
var MAX_LINKS = 40;

// Project folder -> the reason last logged for not starting git there, until git
// starts there again.
var loggedRefusals = new Map();

function isCommitHash(value) {
  return typeof value === "string" && COMMIT_HASH_RE.test(value);
}

// Where `p` really is, and each link that was followed to get there. A part
// that does not exist is kept as written. Throws when that cannot be told.
function followLinks(p) {
  var full = path.resolve(p);
  var real = path.parse(full).root;
  var rest = full.slice(real.length).split(path.sep);
  var links = [];
  while (rest.length) {
    var name = rest.shift();
    if (!name || name === ".") continue;
    if (name === "..") {
      real = path.dirname(real);
      continue;
    }
    var next = path.join(real, name);
    var st = null;
    try {
      st = fs.lstatSync(next);
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
    if (!st || !st.isSymbolicLink()) {
      real = next;
      continue;
    }
    if (links.length >= MAX_LINKS) throw new Error("Too many links in " + full);
    links.push({ path: next, uid: st.uid });
    var target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) real = path.parse(target).root;
    rest = target.split(path.sep).concat(rest);
  }
  return { real: real, links: links };
}

// The nearest ancestor of `dir`, itself included, that holds a `.git` entry.
// Null when there is none. Throws when that cannot be told.
function rootAbove(dir) {
  for (;;) {
    try {
      fs.statSync(path.join(dir, ".git"));
      return dir;
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
    var parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The directory holding the `.git` entry (a directory, or the file a worktree
// or submodule uses) that git would discover from `cwd`: the search starts at
// the folder `cwd` really is, as git's does. Null when there is none. A project
// can live in a subdirectory of its repository, so `cwd/.git` alone is not the
// repository.
function findRepositoryRoot(cwd) {
  try {
    return rootAbove(followLinks(cwd).real);
  } catch (e) {
    return null;
  }
}

function unknownOwner(detail, cause) {
  return new Error("Cannot determine the repository owner" + (detail ? ": " + detail : ""), { cause: cause });
}

// The owner of the entry at `real`, a path without links, read from the opened
// entry so that it is the owner of what is at that path.
function entryOwner(real) {
  var flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  var fd = fs.openSync(real, flags);
  try {
    if (fs.readlinkSync("/proc/self/fd/" + fd) !== real) throw new Error(real + " changed while it was read");
    return fs.fstatSync(fd).uid;
  } finally {
    fs.closeSync(fd);
  }
}

// The account that owns the repository containing `cwd`, resolved (see
// os-users resolveOsUserInfoByUid). It is the owner of the real `.git` entry. A
// `.git` file decides by its own owner: the folder it names is left to git,
// which runs as that account and makes its own check there.
//
// The folder that holds `.git` belongs to the same account as the entry, as git
// itself requires of a repository; for a `.git` that is a link, the folder that
// holds the link.
//
// A link on the way to the entry, in the project's path or `.git` itself, is
// followed when it belongs to uid 0, to the console's own account or to the
// repository's owner. Throws when the owner cannot be established: an
// unreadable or missing repository is refused, never run as someone else.
function repositoryOwner(cwd) {
  var folder, root, entry, uid, holder;
  try {
    folder = followLinks(cwd);
    root = rootAbove(folder.real);
  } catch (e) {
    throw unknownOwner(null, e);
  }
  // No repository here or above: refused like any other, and marked because it
  // is not a fault.
  if (!root) throw Object.assign(unknownOwner(), { noRepository: true });
  try {
    entry = followLinks(path.join(root, ".git"));
    uid = entryOwner(entry.real);
    holder = entryOwner(root);
  } catch (e) {
    throw unknownOwner(null, e);
  }
  if (holder !== uid) throw unknownOwner("the folder " + root + " and its .git " + entry.real + " belong to different accounts");
  var trusted = [0, process.geteuid(), uid];
  folder.links.concat(entry.links).forEach(function (link) {
    if (trusted.indexOf(link.uid) === -1) throw unknownOwner("the link " + link.path + " belongs to another account");
  });
  return require("./os-users").resolveOsUserInfoByUid(uid);
}

// The command, argv and options that start `command` as the owner of the
// repository containing `cwd`, through the shared as-account helper (so the
// owner's groups are set and none of the daemon's survive). Throws when the
// owner cannot be established or its account cannot be run as, and logs why
// once for the folder: again only when the reason changes, or after git has
// started there. A folder without a repository is not logged.
function ownerSpawnSpec(cwd, command, argv, options) {
  var folder = path.resolve(cwd);
  var spec;
  try {
    spec = require("./os-users").asUser(repositoryOwner(folder), command, argv, options);
  } catch (e) {
    if (!e.noRepository && loggedRefusals.get(folder) !== e.message) {
      loggedRefusals.set(folder, e.message);
      console.error("[project-git] Git was not started for " + folder + ": " + e.message);
    }
    throw e;
  }
  loggedRefusals.delete(folder);
  return spec;
}

// The full argv for one call: hardening before the subcommand, and diff
// rendering told not to run any external or textconv program.
function buildArgs(args) {
  var out = HARDENING_CONFIG.slice();
  if (!args.length) return out;
  out.push(args[0]);
  if (DIFF_RENDERING[args[0]] === true) out.push("--no-ext-diff", "--no-textconv");
  return out.concat(args.slice(1));
}

// args: git argv after the binary name
// o: { cwd, osUsers, timeoutMs, exec }
//   exec replaces child_process.execFileSync (tests observe the identity used).
function runGit(args, o) {
  var gitEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  var execOpts = {
    cwd: o.cwd,
    encoding: "utf8",
    timeout: o.timeoutMs || 5000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: Object.assign({ PATH: process.env.PATH, HOME: process.env.HOME }, gitEnv),
  };
  var command = "git";
  var argv = buildArgs(args);
  if (o.osUsers) {
    // Started through the shared as-account helper, so the repository owner's
    // supplementary groups are set and none of the daemon's survive. Its
    // environment is the helper's per-account one plus the git switches above.
    var spec = ownerSpawnSpec(o.cwd, command, argv, Object.assign({}, execOpts, { env: gitEnv }));
    command = spec.command;
    argv = spec.args;
    execOpts = spec.options;
  }
  var exec = o.exec || childProcess.execFileSync;
  return exec(command, argv, execOpts);
}

module.exports = {
  isCommitHash: isCommitHash,
  findRepositoryRoot: findRepositoryRoot,
  repositoryOwner: repositoryOwner,
  ownerSpawnSpec: ownerSpawnSpec,
  buildArgs: buildArgs,
  runGit: runGit,
};
