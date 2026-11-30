'use strict';

// build-identity.js — what build is this process running, and is it still the
// build installed on disk?
//
// An install replaces the package's files. A running Node process keeps what
// it already loaded, so "adopted" means two things must both hold: the sha the
// process recorded at startup equals the sha of the installed build, and the
// installed files are byte-for-byte what the process started from. The second
// half is what tells an identical reinstall (same sha, same bytes, new inodes)
// apart from a genuinely different build with an unchanged sha.
//
// The kernel's "(deleted)" mapping marker is NOT part of this decision: an
// identical reinstall unlinks the native module the daemon keeps mapped, so
// that marker appears and never clears, although nothing the daemon runs
// differs from what is installed.

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');

// This module must not require another lib/ module: the daemon loads it first
// so the loaded identity is captured before any other lib code is read from
// disk. An install landing between those reads would otherwise label old
// cached code with the new tree's identity.

// A file absent or half-written during an install is expected and means
// "unknown, not stale". Anything else (permissions, I/O, a bug) is not, so it is
// journaled with the path and surfaced to the verdict instead of vanishing.
function isExpectedReadFailure(err, allowParse) {
  return !!err && (err.code === 'ENOENT' || (allowParse && err instanceof SyntaxError));
}

function describeFailure(what, target, err) {
  var message = what + ' ' + target + ': ' + (err && err.message ? err.message : String(err));
  try { console.error('[build-identity] ' + message); } catch (_) { /* a closed stdio must not mask the verdict */ }
  return message;
}

/** @returns {{sha: ?string, error: ?string}} error is set only for an unexpected failure */
function readInstalledBuildSha(buildShaPath) {
  try {
    var parsed = JSON.parse(fs.readFileSync(buildShaPath, 'utf8'));
    return { sha: parsed && typeof parsed.sha === 'string' ? parsed.sha : null, error: null };
  } catch (err) {
    if (isExpectedReadFailure(err, true)) return { sha: null, error: null };
    return { sha: null, error: describeFailure('could not read the build identity at', buildShaPath, err) };
  }
}

var STATES = { ADOPTED: 'adopted', STALE: 'stale', INCONCLUSIVE: 'inconclusive' };

/**
 * Walks `dir` and calls fn(absPath, relPath) for every regular file, in a
 * stable order. Symlinks and special files are not content of the build.
 */
function walkFiles(dir, relBase, fn) {
  var entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    var abs = path.join(dir, entry.name);
    var rel = relBase ? relBase + '/' + entry.name : entry.name;
    if (entry.isDirectory()) walkFiles(abs, rel, fn);
    else if (entry.isFile()) fn(abs, rel);
  }
}

// lib/build-sha.json is the build's identity, compared by sha on its own. It also
// carries a `writtenAt` timestamp that prepack rewrites on every pack, so two
// packs of the same commit differ in exactly this file. Hashing it would make
// every same-sha reinstall look like a different build.
var IDENTITY_FILE = 'lib/build-sha.json';

/**
 * A hasher over one package root (the directory holding lib/ and
 * package.json). `hash()` returns a hex digest of every file under lib/ (except
 * the identity file above) plus package.json, or null when the tree cannot be read right now (an install in
 * progress removes files mid-walk). Per-file digests are remembered by
 * (inode, size, mtime), so a poll re-reads only files an install replaced.
 *
 * Known limit: a same-size rewrite of a file in place (same inode) that lands in
 * the same filesystem timestamp tick as the previous hash() keeps the same
 * key, so the old digest is reused. Real installs replace files with new
 * inodes and are unaffected.
 *
 * `dirs` names the package directories walked (default: lib only). The release
 * directory (lib/release-dir.js) also hashes bin/, which an install replaces too.
 */
function createTreeHasher(packageRoot, dirs) {
  var walked = dirs && dirs.length ? dirs : ['lib'];
  var known = new Map(); // abs path -> { key, digest }
  var lastError = null; // set only when the last hash() failed for a reason an install does not explain

  function fileDigest(abs) {
    var st = fs.statSync(abs);
    // ctime moves on any in-place rewrite even when mtime is restored with
    // utimes, so a same-size rewrite cannot reuse the old digest.
    var key = st.dev + ':' + st.ino + ':' + st.size + ':' + st.mtimeMs + ':' + st.ctimeMs;
    var cached = known.get(abs);
    if (cached && cached.key === key) return cached.digest;
    var digest = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    known.set(abs, { key: key, digest: digest });
    return digest;
  }

  function hash() {
    lastError = null;
    try {
      var outer = crypto.createHash('sha256');
      var seen = new Set();
      var add = function (abs, rel) {
        seen.add(abs);
        outer.update(rel + '\0' + fileDigest(abs) + '\n');
      };
      walked.forEach(function (dirName) {
        walkFiles(path.join(packageRoot, dirName), dirName, function (abs, rel) {
          if (rel !== IDENTITY_FILE) add(abs, rel);
        });
      });
      add(path.join(packageRoot, 'package.json'), 'package.json');
      // Files that left the tree must not keep their remembered digest.
      known.forEach(function (_v, abs) { if (!seen.has(abs)) known.delete(abs); });
      return outer.digest('hex');
    } catch (err) {
      if (!isExpectedReadFailure(err, false)) {
        lastError = describeFailure('could not hash the installed tree under', packageRoot, err);
      }
      return null;
    }
  }

  return { hash: hash, lastError: function () { return lastError; } };
}

/**
 * Pure comparison of what the process loaded against what is installed.
 * Exactly one of adopted / stale / inconclusive, never a guess: a missing
 * piece on either side is inconclusive with the reason, not stale.
 *
 * @param {{sha: ?string, contentHash: ?string}} loaded
 * @param {{sha: ?string, contentHash: ?string}} installed
 */
function assessBuild(loaded, installed) {
  var l = loaded || {};
  var i = installed || {};
  var base = {
    loadedBuildSha: l.sha || null,
    installedBuildSha: i.sha || null,
    loadedContentHash: l.contentHash || null,
    installedContentHash: i.contentHash || null,
  };
  function result(state, reason, detail) {
    return Object.assign({ state: state, reason: reason, detail: detail }, base);
  }
  if (!l.sha) {
    return result(STATES.INCONCLUSIVE, 'no-loaded-sha',
      l.shaError || 'this process has no embedded build sha (a checkout that never ran npm pack)');
  }
  if (!i.sha) {
    return result(STATES.INCONCLUSIVE, 'no-installed-sha',
      i.shaError || 'the installed build-sha.json is missing or unreadable');
  }
  // A partial install can change build-sha.json before the files are whole, so
  // an unreadable tree is inconclusive whatever the shas say.
  if (!l.contentHash || !i.contentHash) {
    return result(STATES.INCONCLUSIVE, 'hash-unavailable',
      l.hashError || i.hashError || 'the installed files could not be read to compare their content');
  }
  if (l.sha !== i.sha) {
    return result(STATES.STALE, 'sha', 'the installed build (' + i.sha + ') is not the one this process loaded (' + l.sha + ')');
  }
  if (l.contentHash !== i.contentHash) {
    // Same build id on both sides: a restart would load the build already
    // running, so this is never offered. It is not "adopted" either (the files
    // do differ), so it is reported as inconclusive, which the monitor journals
    // and no client is told about.
    return result(STATES.INCONCLUSIVE, 'same-sha-content-differs',
      'the installed files differ from the ones this process loaded, although both report build ' + l.sha +
      '; a restart would load the same build id, so none is offered');
  }
  return result(STATES.ADOPTED, 'identical', 'the installed build is the one this process loaded');
}

/**
 * Captures the running build once, at startup, and reads the installed one on
 * demand. `libDir` is the lib/ directory this process was loaded from.
 *
 * `opts.installedRoot` is the installed package directory when this process runs
 * from a release-directory copy (lib/release-dir.js): the loaded build is read
 * from the copy, the installed one from the package an install replaces. Without
 * it the process runs from the installed package and both are the same tree.
 */
function createBuildIdentity(libDir, opts) {
  var packageRoot = path.resolve(libDir, '..');
  var installedRoot = (opts && opts.installedRoot) || packageRoot;
  var loadedHasher = createTreeHasher(packageRoot);
  var installedHasher = installedRoot === packageRoot ? loadedHasher : createTreeHasher(installedRoot);
  function snapshot(root, hasher) {
    var s = readInstalledBuildSha(path.join(root, 'lib', 'build-sha.json'));
    var contentHash = hasher.hash();
    return { sha: s.sha, shaError: s.error, contentHash: contentHash, hashError: contentHash ? null : hasher.lastError() };
  }
  var loaded = snapshot(packageRoot, loadedHasher);

  function readInstalled() {
    return snapshot(installedRoot, installedHasher);
  }

  return {
    loaded: loaded,
    readInstalled: readInstalled,
    assess: function () { return assessBuild(loaded, readInstalled()); },
  };
}

module.exports = {
  STATES: STATES,
  assessBuild: assessBuild,
  createBuildIdentity: createBuildIdentity,
  createTreeHasher: createTreeHasher,
};
