// Running read-only git on behalf of a connected client.
//
// Client-supplied values never reach git unchecked: a revision must be a
// hex object name (so it cannot be read as an option), and a path must be
// project-relative (see project-file-scope.resolveGitPath).
//
// Who git runs as:
//   - in os-users mode, as the account of the person who asks, with that
//     account's own groups. The caller hands the account over; this module
//     never picks one for a person's request, and without one nothing starts.
//     Git's own check of who owns the folder stays on. The safe.directory
//     values of the person's and the system's git config are honoured, so a
//     folder of somebody else works once the person has trusted it; nothing
//     else of those two configs applies to a read;
//   - in os-users mode, the search for worktrees, which no person asks for,
//     runs as the account that owns the repository (see repositoryOwner);
//   - otherwise git runs as the daemon, as every other daemon action does.
//
// A repository's own config can name programs git will run. On every call
// fsmonitor, hooks, external diff and textconv are switched off; in os-users
// mode also signature display, fetching of missing objects, the filters the
// repository's config names and the working files of nested repositories (see
// each switch below). The console never passes a safe.directory value of its
// own.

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

// Also in os-users mode. Signature display starts the configured gpg program
// (log.showSignature exists from git 2.10); a diff of a nested repository is
// shown as its commit names only, never by a diff run inside it
// (diff.submodule exists from git 1.8.1). An older git ignores both.
var PERSON_CONFIG = [
  "-c", "log.showSignature=false",
  "-c", "diff.submodule=short",
];

// Subcommands that compare against working files. Not looking into the working
// files of nested repositories works from git 1.7.2.
var READS_WORKING_FILES = { status: true, diff: true };

// Environment of a read in os-users mode, beyond the account's own.
// GIT_NO_LAZY_FETCH stops the fetch of a missing object (from git 2.45; some
// distributions carry it earlier); an older git is stopped by allowing no
// protocol at all (GIT_ALLOW_PROTOCOL, from git 2.6.1, 2.5.4, 2.4.10 and
// 2.3.10). Messages stay in the C locale so that a refusal can be recognised.
var PERSON_ENV = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  LC_ALL: "C",
};

// What `git diff` says instead of refusing: it goes on as if there were no
// repository.
var OUTSIDE_REPOSITORY_RE = /Not a git repository/;

// What git says when it does not trust the owner of a folder, in its newer and
// its older wording.
var UNTRUSTED_RE = [
  /detected dubious ownership in repository at '(.*)'$/m,
  /unsafe repository \('(.*)' is owned by someone else\)/,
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
// rendering told not to run any external or textconv program. `config` holds
// further -c pairs and is given in os-users mode only.
function buildArgs(args, config) {
  var out = HARDENING_CONFIG.concat(config ? PERSON_CONFIG.concat(config) : []);
  if (!args.length) return out;
  out.push(args[0]);
  if (DIFF_RENDERING[args[0]] === true) out.push("--no-ext-diff", "--no-textconv");
  if (config && READS_WORKING_FILES[args[0]] === true) out.push("--ignore-submodules=dirty");
  return out.concat(args.slice(1));
}

// The word as a shell reads it back.
function shellWord(value) {
  if (/^[A-Za-z0-9_\/.@%+=:,-]+$/.test(value)) return value;
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

// `e` as a person should read it, when git refused a folder because it belongs
// to another account: why, what to do, and what doing it means. Any other
// error is returned as it is.
function explain(e) {
  var said = String((e && e.stderr) || "");
  for (var i = 0; i < UNTRUSTED_RE.length; i++) {
    var found = UNTRUSTED_RE[i].exec(said);
    if (!found) continue;
    var refusal = new Error("Git refused this folder because it belongs to another account. " +
      "Git works there once you trust it, by running this command as yourself:\n" +
      "git config --global --add safe.directory " + shellWord(found[1]) + "\n" +
      "Trusting the folder means trusting everybody who can write in it, because git then runs what its config names as you.",
      { cause: e });
    refusal.untrustedFolder = found[1];
    refusal.stderr = said;
    refusal.status = e.status;
    return refusal;
  }
  return e;
}

// Why a git call failed, in git's own words where it said any.
function failureText(e) {
  if (e && e.untrustedFolder) return e.message;
  var said = String((e && e.stderr) || "").trim();
  return said || String((e && e.message) || e);
}

// Whether `cwd` is known to have no repository, which is not a failure to show.
function hasNoRepository(cwd) {
  try {
    return rootAbove(followLinks(cwd).real) === null;
  } catch (e) {
    return false;
  }
}

// Whether git said that there is no commit yet, so that there is no history.
function hasNoCommits(e) {
  return /does not have any commits yet/.test(String((e && e.stderr) || ""));
}

// NUL-terminated output of `git config`; "" when it found nothing.
function nulList(raw) {
  var parts = String(raw || "").split("\0");
  parts.pop();
  return parts;
}

// The -c pairs that hand on the safe.directory values of the system's and then
// the person's git config, unchanged and in order (an empty value resets the
// list, as in git). Read as that person, outside any repository, so that a
// repository's config never counts. Git honours the values on the command line
// from 2.38.0; an older git keeps refusing a folder of somebody else in the
// reads, also after the person has trusted it.
function trustConfig(account, exec) {
  var out = [];
  ["--system", "--global"].forEach(function (scope) {
    var spec = require("./os-users").asUser(account, "git", ["config", scope, "--includes", "--null", "--get-all", "safe.directory"],
      { cwd: "/", encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], env: { LC_ALL: "C" } });
    var raw = "";
    try {
      raw = exec(spec.command, spec.args, spec.options);
    } catch (e) {
      // 1: no such value. A config file that does not exist has none either.
      if (e.status !== 1 && !/No such file or directory/.test(String(e.stderr || ""))) throw e;
    }
    nulList(raw).forEach(function (value) { out.push("-c", "safe.directory=" + value); });
  });
  return out;
}

// The -c pairs that switch off every filter the repository's config names.
// `list` runs `git config` in the repository. A name that cannot be written in
// a -c pair refuses the call.
function noFilterConfig(list) {
  var raw = "";
  try {
    raw = list(["config", "--null", "--name-only", "--get-regexp", "^filter\\."]);
  } catch (e) {
    if (e.status !== 1) throw e;
  }
  var names = new Set();
  nulList(raw).forEach(function (key) {
    // A filter's name can be empty (the attribute "filter=" selects it).
    var found = /^filter\.([\s\S]*)\.[^.]+$/.exec(key);
    if (found) names.add(found[1]);
  });
  var out = [];
  names.forEach(function (name) {
    if (/[=\n]/.test(name)) throw new Error("Git was not run: the repository's config names a filter that cannot be switched off: " + name);
    // An empty command starts nothing (filter.<name>.process exists from git
    // 2.11), and a filter that is not required may be left out.
    out.push("-c", "filter." + name + ".clean=", "-c", "filter." + name + ".smudge=",
      "-c", "filter." + name + ".process=", "-c", "filter." + name + ".required=false");
  });
  return out;
}

// One read in os-users mode, as o.account, or as the repository's owner when
// o.asOwner is set.
function runAsAccount(args, o, execOpts, gitEnv) {
  var exec = o.exec || childProcess.execFileSync;
  var env = Object.assign({}, gitEnv, PERSON_ENV);
  var options = Object.assign({}, execOpts, { env: env });
  function start(argv) {
    // Both ways start through the shared as-account helper, so the account's
    // supplementary groups are set and none of the daemon's survive.
    var spec = o.asOwner
      ? ownerSpawnSpec(o.cwd, "git", argv, options)
      : require("./os-users").asUser(o.account, "git", argv, options);
    return exec(spec.command, spec.args, spec.options);
  }
  var config = [];
  try {
    config = o.asOwner ? [] : trustConfig(o.account, exec);
    if (READS_WORKING_FILES[args[0]] === true) {
      var trusted = config;
      config = config.concat(noFilterConfig(function (listArgs) {
        return start(HARDENING_CONFIG.concat(trusted, listArgs));
      }));
    }
    return start(buildArgs(args, config));
  } catch (e) {
    // The advice is for a person; the worktree search has none.
    if (o.asOwner) throw e;
    var said = String((e && e.stderr) || "");
    if (args[0] !== "diff" || !OUTSIDE_REPOSITORY_RE.test(said)) throw explain(e);
    // Its usage text is never shown: ask once with a call that refuses.
    try {
      start(buildArgs(["rev-parse", "--git-dir"], config));
    } catch (refused) {
      throw explain(refused);
    }
    throw Object.assign(new Error("Git could not make the diff", { cause: e }), { status: e.status });
  }
}

// args: git argv after the binary name
// o: { cwd, osUsers, account, asOwner, timeoutMs, exec }
//   account: os-users mode, the resolved account of the person who asks (see
//   os-users resolveOsUserInfo). asOwner: the search for worktrees only.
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
  if (o.osUsers) return runAsAccount(args, o, execOpts, gitEnv);
  var exec = o.exec || childProcess.execFileSync;
  return exec("git", buildArgs(args), execOpts);
}

module.exports = {
  isCommitHash: isCommitHash,
  findRepositoryRoot: findRepositoryRoot,
  repositoryOwner: repositoryOwner,
  ownerSpawnSpec: ownerSpawnSpec,
  buildArgs: buildArgs,
  explain: explain,
  failureText: failureText,
  hasNoRepository: hasNoRepository,
  hasNoCommits: hasNoCommits,
  runGit: runGit,
};
