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
    if (fsx.existsSync(path.join(packageRoot, name))) out.push(name);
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

// One digest over every entry materialise copies: path, kind, executable bit,
// file content, symlink target. The build id and the check that a copy equals
// the installed tree use the same digest, so what is verified is exactly what
// is copied. A file that vanishes mid-walk (an install in progress) throws.
function digestEntries(root, entries, fsx) {
  var outer = crypto.createHash('sha256');
  function walk(abs, rel) {
    var st = fsx.lstatSync(abs);
    if (st.isDirectory()) {
      outer.update(rel + '\0d\n');
      fsx.readdirSync(abs).sort().forEach(function (name) { walk(path.join(abs, name), rel + '/' + name); });
    } else if (st.isSymbolicLink()) {
      outer.update(rel + '\0l' + fsx.readlinkSync(abs) + '\n');
    } else if (st.isFile()) {
      var content = crypto.createHash('sha256').update(fsx.readFileSync(abs)).digest('hex');
      outer.update(rel + '\0f' + ((st.mode & 0o111) ? 'x' : '-') + content + '\n');
    } else {
      outer.update(rel + '\0o\n');
    }
  }
  entries.slice().sort().forEach(function (name) { walk(path.join(root, name), name); });
  return outer.digest('hex');
}

function isComplete(dir, fsx) {
  return fsx.existsSync(path.join(dir, COMPLETE_MARKER));
}

function copyPackage(packageRoot, tmp, entries, fsx) {
  fsx.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  entries.forEach(function (name) {
    // verbatimSymlinks: a relative link (node_modules/.bin) must stay relative
    // inside the copy, not be rewritten to point back into the installed tree.
    fsx.cpSync(path.join(packageRoot, name), path.join(tmp, name), { recursive: true, verbatimSymlinks: true });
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
 */
function materialise(o) {
  var fsx = o.fs || fs;
  var packageRoot = o.packageRoot;
  var releasesRoot = o.releasesRoot;
  fsx.mkdirSync(releasesRoot, { recursive: true, mode: 0o700 });

  var lastErr = null;
  for (var attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
    var tmp = path.join(releasesRoot, TMP_PREFIX + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
    try {
      var entries = packageEntries(packageRoot, fsx);
      // The id covers every copied entry, dependencies included: two installs of
      // one version can resolve different transitive dependencies, and a release
      // reused across them would not be the installed build.
      var treeHash = digestEntries(packageRoot, entries, fsx);
      var id = readSha(packageRoot, fsx) + '-' + treeHash.slice(0, 16);
      var finalDir = path.join(releasesRoot, id);

      if (isComplete(finalDir, fsx)) {
        // Last start wins the recency order prune() keeps "the one before".
        var now = new Date();
        fsx.utimesSync(path.join(finalDir, COMPLETE_MARKER), now, now);
        return { dir: finalDir, id: id, reused: true };
      }

      copyPackage(packageRoot, tmp, entries, fsx);
      // An install that landed mid-copy leaves a mixed tree in any entry, not
      // only lib/ and bin/; the digests differ.
      if (digestEntries(tmp, entries, fsx) !== treeHash) {
        throw new Error('the installed files changed while they were being copied');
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
 * (by last start), and temporary copies left by a start that died. Returns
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
    if (!entry.isDirectory() || entry.name === keepName) return;
    var abs = path.join(o.releasesRoot, entry.name);
    if (entry.name.indexOf(TMP_PREFIX) === 0) {
      if (nowMs - fsx.statSync(abs).mtimeMs > STALE_TMP_MS) remove(entry.name);
      return;
    }
    if (entry.name.charAt(0) === '.') return;
    if (!isComplete(abs, fsx)) return remove(entry.name);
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
    var rel = materialise({ packageRoot: o.packageRoot, releasesRoot: releasesRoot, fs: o.fs });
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
  resolveDaemonLaunch: resolveDaemonLaunch,
  withLaunchEnv: withLaunchEnv,
  applyLaunchEnv: applyLaunchEnv,
};
