'use strict';

// release-dir.js — run the daemon from a private copy of the installed package.
//
// An install (npm install -g, install:local-test, the daemon's own self-update)
// replaces the package directory a running daemon was started from. Node reads
// modules and the server reads static files lazily, so a daemon left running on
// build A would start serving pieces of build B. Instead the daemon is started
// from a per-build copy under the product runtime root,
//
//   <console dir>/releases/<build-id>/
//
// so every later require and every static file read resolves inside a tree no
// install touches. The switch to a newer build is a restart: the new process
// copies the package that is installed then. The snapshot is taken by the
// starting process, so it works for every way a build gets installed.
//
// A release directory appears under its final name only whole: it is copied to
// a temporary name, checked against the installed tree's hash, marked complete
// and renamed. A directory without the marker is never run from.

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

// Handed from the starting CLI to the daemon it loads from the copy: the
// installed package directory, which the daemon compares itself against.
var INSTALLED_ROOT_ENV = 'CLAGENTIC_CONSOLE_INSTALLED_ROOT';
var COMPLETE_MARKER = '.release-complete';
var TMP_PREFIX = '.tmp-';
var RELEASES_DIR_NAME = 'releases';
// A temporary copy older than this belongs to a start that died; a younger one
// may be a concurrent start still copying.
var STALE_TMP_MS = 60 * 60 * 1000;
var COPY_ATTEMPTS = 2;
// Always copied: what the daemon loads that package.json's `files` does not list.
var ALWAYS_COPIED = ['package.json', 'node_modules', 'lib', 'bin'];

function releasesRootOf(consoleDir) {
  return path.join(consoleDir, RELEASES_DIR_NAME);
}

// Where `name` of the package at `root` lies. Without a node_modules of its own (npx) its libraries are in the one it lies in.
function sourceOf(root, name, fsx) {
  var own = path.join(root, name), holder = path.dirname(root).replace(/[\\/]@[^\\/]*$/, '');
  return name === 'node_modules' && !fsx.existsSync(own) && path.basename(holder) === name ? holder : own;
}

// The entries of the package a copy must carry: what npm ships (package.json
// `files`) plus package.json and the dependencies. Names that could leave the
// package directory are dropped.
function packageEntries(packageRoot, fsx) {
  var pkg = JSON.parse(fsx.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  var names = ALWAYS_COPIED.concat(Array.isArray(pkg.files) ? pkg.files : []);
  var seen = {};
  var out = [];
  names.forEach(function (raw) {
    var name = String(raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!name || path.isAbsolute(name) || name.split('/').indexOf('..') !== -1 || seen[name]) return;
    seen[name] = true;
    if (fsx.existsSync(sourceOf(packageRoot, name, fsx))) out.push(name);
  });
  return out;
}

function readSha(packageRoot, fsx) {
  try {
    var parsed = JSON.parse(fsx.readFileSync(path.join(packageRoot, 'lib', 'build-sha.json'), 'utf8'));
    if (parsed && typeof parsed.sha === 'string' && /^[0-9a-f]{7,64}$/i.test(parsed.sha)) return parsed.sha.slice(0, 12).toLowerCase();
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  return 'nosha';
}

// The entries the daemon executes or reads at startup are identified by
// content; the rest (the dependency tree is ~14k files) by name, size and
// executable bit, plus modification time when `withTimes`. Hashing every
// dependency byte cost seconds on every start, in front of every fatal-config
// check; a stat walk costs a fraction of that.
var CONTENT_ENTRIES = ['package.json', 'lib', 'bin'];

// path, kind, executable bit, symlink target and the identity above, for every
// entry materialise copies. A file that vanishes mid-walk (an install in
// progress) throws.
function fingerprint(root, entries, fsx, withTimes) {
  var outer = crypto.createHash('sha256');
  function walk(abs, rel, byContent) {
    var st = fsx.lstatSync(abs);
    if (st.isDirectory()) {
      outer.update(rel + '\0d\n');
      fsx.readdirSync(abs).sort().forEach(function (name) { walk(path.join(abs, name), rel + '/' + name, byContent); });
    } else if (st.isSymbolicLink()) {
      outer.update(rel + '\0l' + fsx.readlinkSync(abs) + '\n');
    } else if (st.isFile()) {
      var identity = byContent
        ? crypto.createHash('sha256').update(fsx.readFileSync(abs)).digest('hex')
        : st.size + (withTimes ? '@' + st.mtimeMs : '');
      outer.update(rel + '\0f' + ((st.mode & 0o111) ? 'x' : '-') + identity + '\n');
    } else {
      outer.update(rel + '\0o\n');
    }
  }
  entries.slice().sort().forEach(function (name) { walk(sourceOf(root, name, fsx), name, CONTENT_ENTRIES.indexOf(name) !== -1); });
  return outer.digest('hex');
}

// --- who is running from a release ---
// A release a live process runs from is never pruned, whatever the recency order
// says: a start that failed before replacing the running daemon must not let a
// later start remove the directory that daemon still loads modules from. Each
// owner is a `.owner-<pid>` file holding the pid and the process start time, so
// a reused pid or a crashed owner does not hold a release for ever.
var OWNER_PREFIX = '.owner-';

// Start time of `pid` (clock ticks since boot, /proc/<pid>/stat field 22), or null
// where it cannot be read (no /proc, or the process is gone).
function processStartTime(pid, fsx) {
  try {
    var stat = (fsx || fs).readFileSync('/proc/' + pid + '/stat', 'utf8');
    // The command name (field 2) may contain spaces and parentheses: split after the last ')'.
    var fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19] || null;
  } catch (_) {
    return null;
  }
}

function isLiveOwner(owner, fsx) {
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    // EPERM: the process exists under another user.
  }
  if (!owner.startTime) return true;
  var now = processStartTime(owner.pid, fsx);
  // Unreadable now: unknown, and holding a release too long is the safe error.
  return now === null || now === owner.startTime;
}

// An owner record is written to a temporary name and renamed into place, so a
// truncated `.owner-<pid>` cannot exist. The temporary prefix is not OWNER_PREFIX:
// leftovers of an interrupted write are never read as owners, and prune removes
// them. A record that exists yet does not parse (damage from outside) counts as
// live only for this grace period, then as dead.
var OWNER_TMP_PREFIX = '.ownertmp-';
var OWNER_GRACE_MS = 60 * 1000;

function readOwners(dir, fsx, nowMs) {
  var owners = [];
  fsx.readdirSync(dir).forEach(function (name) {
    if (name.indexOf(OWNER_PREFIX) !== 0) return;
    var file = path.join(dir, name);
    var parsed = null;
    try {
      parsed = JSON.parse(fsx.readFileSync(file, 'utf8'));
    } catch (_) {
      parsed = null; // unreadable or not JSON: handled as an unparsable record below
    }
    if (parsed && Number.isInteger(parsed.pid)) {
      owners.push({ file: name, pid: parsed.pid, startTime: parsed.startTime || null });
    } else {
      owners.push({ file: name, unparsable: true, young: (nowMs || Date.now()) - fsx.statSync(file).mtimeMs <= OWNER_GRACE_MS });
    }
  });
  return owners;
}

function ownerIsLive(owner, fsx) {
  return owner.unparsable ? owner.young : isLiveOwner(owner, fsx);
}

function isHeld(dir, fsx, nowMs) {
  return readOwners(dir, fsx, nowMs).some(function (o) { return ownerIsLive(o, fsx); });
}

// Temporary owner files left by a write that was interrupted; a younger one may
// be a write in progress.
function removeStaleOwnerTemps(dir, fsx, nowMs) {
  fsx.readdirSync(dir).forEach(function (name) {
    if (name.indexOf(OWNER_TMP_PREFIX) !== 0) return;
    var file = path.join(dir, name);
    if (nowMs - fsx.statSync(file).mtimeMs > OWNER_GRACE_MS) fsx.rmSync(file, { force: true });
  });
}

/**
 * Records that `pid` (default: this process) runs from `releaseDir`, and drops
 * owner files of processes that are gone.
 */
function recordOwner(releaseDir, o) {
  var fsx = (o && o.fs) || fs;
  var pid = (o && o.pid) || process.pid;
  readOwners(releaseDir, fsx).forEach(function (owner) {
    if (ownerIsLive(owner, fsx)) return;
    fsx.rmSync(path.join(releaseDir, owner.file), { force: true });
  });
  var tmp = path.join(releaseDir, OWNER_TMP_PREFIX + pid + '-' + crypto.randomBytes(4).toString('hex'));
  fsx.writeFileSync(tmp, JSON.stringify({ pid: pid, startTime: processStartTime(pid, fsx) }));
  fsx.renameSync(tmp, path.join(releaseDir, OWNER_PREFIX + pid));
}

function isComplete(dir, fsx) {
  return fsx.existsSync(path.join(dir, COMPLETE_MARKER));
}

function copyPackage(packageRoot, tmp, entries, fsx) {
  fsx.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  entries.forEach(function (name) {
    // verbatimSymlinks: a relative link (node_modules/.bin) must stay relative
    // inside the copy, not be rewritten to point back into the installed tree.
    fsx.cpSync(sourceOf(packageRoot, name, fsx), path.join(tmp, name), { recursive: true, verbatimSymlinks: true });
  });
}

/**
 * The release directory for the build installed at `packageRoot`, created if it
 * is not already there. Returns { dir, id, reused }. Throws when the root cannot
 * be written or the copy cannot be shown identical to the installed files.
 *
 * @param {object} o
 * @param {string} o.packageRoot  installed package directory
 * @param {string} o.releasesRoot where release directories live
 * @param {object} [o.fs]         fs-like (tests)
 * @param {function} [o.onCopy]   called once, before the first file is copied
 */
function materialise(o) {
  var fsx = o.fs || fs;
  var packageRoot = o.packageRoot;
  var releasesRoot = o.releasesRoot;
  fsx.mkdirSync(releasesRoot, { recursive: true, mode: 0o700 });

  var lastErr = null;
  var copyAnnounced = false;
  for (var attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
    var tmp = path.join(releasesRoot, TMP_PREFIX + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
    try {
      var entries = packageEntries(packageRoot, fsx);
      // The id covers every copied entry, dependencies included: two installs of
      // one version can resolve different transitive dependencies, and a release
      // reused across them would not be the installed build.
      var treeHash = fingerprint(packageRoot, entries, fsx, true);
      var id = readSha(packageRoot, fsx) + '-' + treeHash.slice(0, 16);
      var finalDir = path.join(releasesRoot, id);

      if (isComplete(finalDir, fsx)) {
        // Last start wins the recency order prune() keeps "the one before".
        var now = new Date();
        fsx.utimesSync(path.join(finalDir, COMPLETE_MARKER), now, now);
        return { dir: finalDir, id: id, reused: true };
      }

      if (!copyAnnounced && o.onCopy) o.onCopy();
      copyAnnounced = true;
      copyPackage(packageRoot, tmp, entries, fsx);
      // Every copied entry is checked, not only lib/ and bin/. An install that
      // landed mid-copy replaced files (new size or modification time), so the
      // installed tree no longer fingerprints as it did before the copy ...
      if (fingerprint(packageRoot, entries, fsx, true) !== treeHash) {
        throw new Error('the installed files changed while they were being copied');
      }
      // ... and the copy must hold every entry the installed tree does, with the
      // same kinds, sizes, executable bits and link targets (content for lib/ and bin/).
      if (fingerprint(tmp, entries, fsx, false) !== fingerprint(packageRoot, entries, fsx, false)) {
        throw new Error('the copy does not match the installed files');
      }
      fsx.writeFileSync(path.join(tmp, COMPLETE_MARKER), id + '\n');
      // A directory at the final name without the marker is a leftover, never run from.
      if (fsx.existsSync(finalDir) && !isComplete(finalDir, fsx)) fsx.rmSync(finalDir, { recursive: true, force: true });
      try {
        fsx.renameSync(tmp, finalDir);
      } catch (renameErr) {
        // A concurrent start finished the same build first.
        if (!isComplete(finalDir, fsx)) throw renameErr;
        fsx.rmSync(tmp, { recursive: true, force: true });
      }
      return { dir: finalDir, id: id, reused: false };
    } catch (err) {
      lastErr = err;
      fsx.rmSync(tmp, { recursive: true, force: true });
    }
  }
  throw lastErr;
}

/**
 * Removes release directories older than the running one and the one before it
 * (by last start) unless a live process runs from them (see recordOwner), and
 * temporary copies left by a start that died. Returns
 * { removed, failed } with directory names; a directory that cannot be removed
 * is reported, not fatal.
 */
function prune(o) {
  var fsx = o.fs || fs;
  var nowMs = o.now || Date.now();
  var keepName = path.basename(o.keepDir);
  var removed = [];
  var failed = [];
  var others = [];

  function remove(name) {
    try {
      fsx.rmSync(path.join(o.releasesRoot, name), { recursive: true, force: true });
      removed.push(name);
    } catch (err) {
      failed.push(name + ' (' + (err.code || err.message) + ')');
    }
  }

  fsx.readdirSync(o.releasesRoot, { withFileTypes: true }).forEach(function (entry) {
    if (!entry.isDirectory()) return;
    var abs = path.join(o.releasesRoot, entry.name);
    if (entry.name.charAt(0) !== '.' && isComplete(abs, fsx)) removeStaleOwnerTemps(abs, fsx, nowMs);
    if (entry.name === keepName) return;
    if (entry.name.indexOf(TMP_PREFIX) === 0) {
      if (nowMs - fsx.statSync(abs).mtimeMs > STALE_TMP_MS) remove(entry.name);
      return;
    }
    if (entry.name.charAt(0) === '.') return;
    if (!isComplete(abs, fsx)) return remove(entry.name);
    // A release a live process runs from stays, besides the two kept by recency.
    if (isHeld(abs, fsx, nowMs)) return;
    others.push({ name: entry.name, at: fsx.statSync(path.join(abs, COMPLETE_MARKER)).mtimeMs });
  });

  others.sort(function (a, b) { return b.at - a.at; });
  others.slice(1).forEach(function (r) { remove(r.name); });
  return { removed: removed, failed: failed };
}

/**
 * What `clagentic-console daemon` (and every other start of the production
 * daemon) runs: { script, installedRoot, releaseDir }. When the release root
 * cannot be prepared the daemon runs from the installed package, as it did
 * before, and says so once; it is never refused a start.
 *
 * @param {object} o
 * @param {string} o.packageRoot  installed package directory
 * @param {string} o.consoleDir   the product runtime directory
 * @param {function} [o.log]      one-line sink (default console.error)
 * @param {object} [o.fs]
 */
function resolveDaemonLaunch(o) {
  var log = o.log || function (line) { console.error(line); };
  var releasesRoot = releasesRootOf(o.consoleDir);
  var direct = { script: path.join(o.packageRoot, 'lib', 'daemon.js'), installedRoot: null, releaseDir: null };
  // Already a release copy: nothing to snapshot, and nesting copies would grow without bound.
  if (path.dirname(o.packageRoot) === releasesRoot) return direct;
  try {
    // A copy lacking a named library would not start: each has to be where it is copied from, and outside the package not as a link.
    var fsx = o.fs || fs, from = sourceOf(o.packageRoot, 'node_modules', fsx);
    Object.keys(JSON.parse(fsx.readFileSync(path.join(o.packageRoot, 'package.json'), 'utf8')).dependencies || {}).forEach(function (name) {
      var at = path.join(from, name);
      if (!fsx.existsSync(at) || (path.dirname(from) !== o.packageRoot && fsx.realpathSync(at) !== path.join(fsx.realpathSync(from), name))) throw new Error('the library ' + name + ' is not in ' + from);
    });
    var rel = materialise({
      packageRoot: o.packageRoot,
      releasesRoot: releasesRoot,
      fs: o.fs,
      // The copy takes long enough to look like a hang when nothing is said.
      onCopy: function () { log('[clagentic-console] Clagentic: Console is copying the installed build; this can take a while.'); },
    });
    // Recorded before pruning: this process (the daemon itself when started by
    // `bin/cli.js daemon`) holds the release against a concurrent start's prune.
    recordOwner(rel.dir, { fs: o.fs });
    var pruned = prune({ releasesRoot: releasesRoot, keepDir: rel.dir, fs: o.fs });
    if (pruned.failed.length) {
      log('[clagentic-console] Could not remove old release directories under ' + releasesRoot + ': ' + pruned.failed.join(', '));
    }
    return { script: path.join(rel.dir, 'lib', 'daemon.js'), installedRoot: o.packageRoot, releaseDir: rel.dir };
  } catch (err) {
    log('[clagentic-console] Cannot prepare a release directory under ' + releasesRoot + ' (' + (err.code || err.message) +
      '); running from the installed package directory, so an install will affect this process until it restarts.');
    return direct;
  }
}

/**
 * `env` with the installed-package variable set for a daemon started from a
 * release copy and removed otherwise, so a value inherited from an outer
 * daemon never points a direct start at the wrong tree.
 */
function withLaunchEnv(env, launch) {
  return applyLaunchEnv(Object.assign({}, env), launch);
}

// Same, in place: for process.env, which must stay the real environment object.
function applyLaunchEnv(target, launch) {
  delete target[INSTALLED_ROOT_ENV];
  if (launch.installedRoot) target[INSTALLED_ROOT_ENV] = launch.installedRoot;
  return target;
}

module.exports = {
  INSTALLED_ROOT_ENV: INSTALLED_ROOT_ENV,
  COMPLETE_MARKER: COMPLETE_MARKER,
  releasesRootOf: releasesRootOf,
  materialise: materialise,
  prune: prune,
  recordOwner: recordOwner,
  resolveDaemonLaunch: resolveDaemonLaunch,
  withLaunchEnv: withLaunchEnv,
  applyLaunchEnv: applyLaunchEnv,
};
