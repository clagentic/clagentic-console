// console-home-migrate.js — the one-time copy of an old console home into
// console/, and the second look at a home an earlier version copied.
//
// The old folder is never changed: a rollback to an older release must still
// find it. The marker console/.migrated holds what is known, so that a later
// start neither copies the home again (which would bring back what was deleted
// since) nor searches it again.

var fs = require("fs");
var path = require("path");

var MARKER = ".migrated";
var MARKER_VERSION = 2;
var TMP_TAG = ".migrate-tmp-";
var LIST_LIMIT = 10;

// What the console itself kept in the old folder. Anything else there may
// belong to another program and is never searched or mentioned. Logs and crash
// reports are left out: nobody misses one.
var CONSOLE_NAMES = [
  "sessions", "images", "avatars", "loops", "themes", "dm", "notes",
  "external-triggers", "certs", "agents", "context-sources",
  "users.json", "profile.json", "notifications.json", "user-presence.json",
  "daemon.json", "daemon-dev.json", "mcp.json", "audit.log",
  "auth-tokens.json", "auth-tokens-dev.json", "vapid.json", "push-subs.json",
  "mates", "mates.json", "mate-avatars",
  "email", "email-defaults", "email-audit.jsonl", ".email-salt",
];
var NOT_MISSED = ["daemon.log", "daemon-dev.log", "crash.json"];

// Link failures that mean "this filesystem has no hard links".
var NO_HARD_LINK = ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV", "EISDIR"];

function statOrNull(fsImpl, method, file) {
  try {
    return fsImpl[method](file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// Whether anything has this name, a link with no target included.
function present(fsImpl, file) {
  try {
    fsImpl.lstatSync(file);
    return true;
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return false;
    throw e;
  }
}

// A link into the new folder is the console's own redirect, not data.
function pointsInto(ctx, src) {
  var target = path.resolve(path.dirname(src), ctx.fs.readlinkSync(src));
  return target === ctx.newDir || target.indexOf(ctx.newDir + path.sep) === 0;
}

function sameContent(fsImpl, a, b) {
  var sa = fsImpl.statSync(a);
  var sb = fsImpl.statSync(b);
  if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
  return fsImpl.readFileSync(a).equals(fsImpl.readFileSync(b));
}

function isNewer(fsImpl, src, srcStat, dst) {
  if (!srcStat.isFile()) return false;
  var dstStat = statOrNull(fsImpl, "statSync", dst);
  if (!dstStat) return false;
  // Times carried over by a copy lose precision below a millisecond.
  if (srcStat.mtimeMs - dstStat.mtimeMs < 1) return false;
  return !sameContent(fsImpl, src, dst);
}

// The file gets its own name only when it is whole, so that a start ended in
// the middle leaves nothing that looks finished. Returns false when a file
// appeared under that name in the meantime; it is never replaced.
function copyFile(ctx, src, srcStat, dst) {
  var fsImpl = ctx.fs;
  var tmp = dst + TMP_TAG + process.pid;
  try { fsImpl.unlinkSync(tmp); } catch (e) { if (e.code !== "ENOENT") throw e; }
  try {
    fsImpl.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
    var size = fsImpl.statSync(tmp).size;
    if (size !== srcStat.size) {
      throw new Error("the copy is " + size + " bytes long, the file " + srcStat.size);
    }
    fsImpl.utimesSync(tmp, srcStat.atimeMs / 1000, srcStat.mtimeMs / 1000);
    fsImpl.chmodSync(tmp, srcStat.mode & 0o7777);
    try {
      fsImpl.linkSync(tmp, dst);
    } catch (e) {
      if (e.code === "EEXIST") return false;
      if (NO_HARD_LINK.indexOf(e.code) === -1) throw e;
      if (statOrNull(fsImpl, "lstatSync", dst)) return false;
      fsImpl.renameSync(tmp, dst);
    }
    return true;
  } finally {
    try { fsImpl.unlinkSync(tmp); } catch (_) { /* renamed into place, or never created */ }
  }
}

// Copy what lies at rel in the old folder and not in the new one. One failure
// does not stop the others.
function copyEntry(ctx, rel) {
  var fsImpl = ctx.fs;
  var src = path.join(ctx.oldDir, rel);
  var dst = path.join(ctx.newDir, rel);
  try {
    var st = fsImpl.lstatSync(src);
    if (st.isDirectory()) return copyFolder(ctx, rel, src, st, dst);
    if (!st.isFile() && !st.isSymbolicLink()) return;
    if (st.isSymbolicLink() && pointsInto(ctx, src)) return;
    var there = statOrNull(fsImpl, "lstatSync", dst);
    if (there) {
      if (there.isDirectory()) throw new Error("console/ has a folder where this file should be");
      if (NOT_MISSED.indexOf(rel) === -1 && isNewer(fsImpl, src, st, dst)) ctx.newer.push(rel);
      return;
    }
    if (st.isSymbolicLink()) {
      try {
        fsImpl.symlinkSync(fsImpl.readlinkSync(src), dst);
      } catch (e) {
        if (e.code === "EEXIST") return;
        throw e;
      }
      try { fsImpl.lutimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000); } catch (_) { /* the link itself is copied */ }
      ctx.copied++;
    } else if (copyFile(ctx, src, st, dst)) {
      ctx.copied++;
    }
  } catch (e) {
    ctx.failed.push({ path: rel, reason: e.message });
  }
}

function copyFolder(ctx, rel, src, st, dst) {
  var fsImpl = ctx.fs;
  var names = fsImpl.readdirSync(src);
  var created = false;
  try {
    fsImpl.mkdirSync(dst, { mode: 0o700 });
    created = true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    if (!fsImpl.statSync(dst).isDirectory()) throw new Error("console/ has a file where this folder should be");
  }
  names.forEach(function (name) { copyEntry(ctx, path.join(rel, name)); });
  if (created) {
    fsImpl.chmodSync(dst, st.mode & 0o7777);
    fsImpl.utimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000);
  }
}

// Every file, link included, that lies at rel under dir.
function walk(ctx, rel, visit) {
  var src = path.join(ctx.oldDir, rel);
  try {
    var st = statOrNull(ctx.fs, "lstatSync", src);
    if (!st) return;
    if (st.isDirectory()) {
      ctx.fs.readdirSync(src).forEach(function (name) { walk(ctx, path.join(rel, name), visit); });
    } else if (st.isFile() || (st.isSymbolicLink() && !pointsInto(ctx, src))) {
      visit(rel, src, st);
    }
  } catch (e) {
    ctx.failed.push({ path: rel, reason: e.message });
  }
}

// What a home copied by an earlier version still has only in the old folder, or
// newer there. Reads only.
function search(ctx) {
  var onlyOld = [];
  CONSOLE_NAMES.forEach(function (name) {
    walk(ctx, name, function (rel, src, st) {
      var dst = path.join(ctx.newDir, rel);
      if (!present(ctx.fs, dst)) onlyOld.push(rel);
      else if (isNewer(ctx.fs, src, st, dst)) ctx.newer.push(rel);
    });
  });
  return onlyOld;
}

function readMarker(fsImpl, newDir) {
  var text;
  try {
    text = fsImpl.readFileSync(path.join(newDir, MARKER), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  try {
    var data = JSON.parse(text);
    if (data && data.version >= MARKER_VERSION) return data;
  } catch (_) { /* an earlier version wrote an empty marker */ }
  return { version: 1 };
}

/**
 * Write the marker of this version. Without arguments it says that the home has
 * nothing left to copy and nothing to tell.
 *
 * @param {string} newDir  The console/ folder.
 * @param {object} [known]  { failed, kept, onlyOld, newer, unread }, lists of relative paths.
 * @param {object} [fsImpl] fs-like, for tests.
 */
function writeMarker(newDir, known, fsImpl) {
  var fsUse = fsImpl || fs;
  var data = Object.assign({ version: MARKER_VERSION, failed: [], kept: [], onlyOld: [], newer: [], unread: [] }, known);
  var marker = path.join(newDir, MARKER);
  var tmp = marker + TMP_TAG + process.pid;
  fsUse.writeFileSync(tmp, JSON.stringify(data) + "\n");
  fsUse.renameSync(tmp, marker);
}

function listed(items) {
  var shown = items.slice(0, LIST_LIMIT).join(", ");
  return items.length > LIST_LIMIT ? shown + " and " + (items.length - LIST_LIMIT) + " more" : shown;
}

function files(n) {
  return n + (n === 1 ? " file" : " files");
}

function copyLines(ctx) {
  var lines = [];
  if (ctx.copied) {
    lines.push("[config] Clagentic: Console copied " + files(ctx.copied) + " from " + ctx.oldDir + " into " + ctx.newDir + ".");
  }
  if (ctx.failed.length) {
    lines.push("[config] Clagentic: Console could not copy the following from " + ctx.oldDir +
      ". Keep the old files; these are tried again at the next start:");
    ctx.failed.forEach(function (f) { lines.push("[config]   " + f.path + ": " + f.reason); });
  }
  if (ctx.newer.length) {
    lines.push("[config] " + files(ctx.newer.length) + " in " + ctx.oldDir + " differ from the one under console/, " +
      "which was kept: " + listed(ctx.newer) + ". Keep the old files until you have compared them.");
  }
  if (ctx.copied && !ctx.failed.length && !ctx.newer.length) {
    lines.push("[config] The console's old files in " + ctx.oldDir + " can be cleaned up when you have verified " +
      "the result. Keep console/ and the folders of other programs.");
  }
  return lines;
}

/**
 * Bring a console home up to date. Does the whole copy once, tries again only
 * what failed, and looks once at a home an earlier version copied.
 *
 * @param {object} opts
 * @param {string} opts.oldDir   The old home folder.
 * @param {string} opts.newDir   The console/ folder inside it.
 * @param {object} [opts.fs]     fs-like, for tests.
 * @param {function} [opts.log]  Takes one line. Defaults to standard error, so
 *                               that a command printing JSON stays JSON.
 * @returns {{action: string, copied: number, failed: string[], newer: string[], onlyOld: string[]}}
 */
function migrateConsoleHome(opts) {
  var fsImpl = opts.fs || fs;
  var log = opts.log || function (line) { console.error(line); };
  var ctx = {
    fs: fsImpl,
    oldDir: path.resolve(opts.oldDir),
    newDir: path.resolve(opts.newDir),
    copied: 0,
    failed: [],
    newer: [],
  };
  var onlyOld = [];
  function report(action) {
    return {
      action: action,
      copied: ctx.copied,
      failed: ctx.failed.map(function (f) { return f.path; }),
      newer: ctx.newer,
      onlyOld: onlyOld,
    };
  }

  if (!fsImpl.existsSync(ctx.oldDir)) return report("none");
  var marker = readMarker(fsImpl, ctx.newDir);

  if (!marker) {
    fsImpl.mkdirSync(ctx.newDir, { recursive: true });
    fsImpl.readdirSync(ctx.oldDir).forEach(function (name) {
      if (path.join(ctx.oldDir, name) !== ctx.newDir) copyEntry(ctx, name);
    });
    copyLines(ctx).forEach(log);
    writeMarker(ctx.newDir, { failed: report().failed, kept: ctx.newer }, fsImpl);
    return report("copied");
  }

  if (marker.version < MARKER_VERSION) {
    onlyOld = search(ctx);
    writeMarker(ctx.newDir, { onlyOld: onlyOld, newer: ctx.newer, unread: report().failed }, fsImpl);
    return report("searched");
  }

  if (!marker.failed.length) return report("none");

  marker.failed.forEach(function (rel) {
    if (!statOrNull(fsImpl, "lstatSync", path.join(ctx.oldDir, rel))) return;
    var dst = path.join(ctx.newDir, rel);
    try {
      fsImpl.mkdirSync(path.dirname(dst), { recursive: true });
      // The console may have written its own file since the copy failed.
      var src = path.join(ctx.oldDir, rel);
      var there = statOrNull(fsImpl, "statSync", dst);
      if (there && there.isFile() && !sameContent(fsImpl, src, dst)) {
        ctx.newer.push(rel);
        return;
      }
    } catch (e) {
      ctx.failed.push({ path: rel, reason: e.message });
      return;
    }
    copyEntry(ctx, rel);
  });
  (marker.kept || []).forEach(function (rel) {
    var src = path.join(ctx.oldDir, rel);
    var dst = path.join(ctx.newDir, rel);
    if (fsImpl.existsSync(src) && fsImpl.existsSync(dst) && !sameContent(fsImpl, src, dst)) ctx.newer.push(rel);
  });
  copyLines(ctx).forEach(log);
  writeMarker(ctx.newDir, { failed: report().failed, kept: ctx.newer }, fsImpl);
  return report("retried");
}

function shellQuote(s) {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// Copy commands that never replace a file, for the given top-level names.
function bringOverCommands(oldDir, newDir, names, platform, fsImpl) {
  if (platform !== "win32") {
    return ["cp -Rpn " + names.map(function (n) { return shellQuote(path.join(oldDir, n)); }).join(" ") +
      " " + shellQuote(newDir + path.sep)];
  }
  return names.map(function (name) {
    var keep = " /XC /XN /XO";
    if (fsImpl.statSync(path.join(oldDir, name)).isDirectory()) {
      return "robocopy \"" + path.join(oldDir, name) + "\" \"" + path.join(newDir, name) + "\" /E" + keep;
    }
    return "robocopy \"" + oldDir + "\" \"" + newDir + "\" \"" + name + "\"" + keep;
  });
}

function folders(rels) {
  var seen = {};
  rels.forEach(function (rel) { seen[path.dirname(rel) === "." ? "the top of that folder" : path.dirname(rel)] = true; });
  return listed(Object.keys(seen).sort());
}

/**
 * The message about what an earlier copy left behind, checked against the disk
 * now. Null when there is nothing to say.
 *
 * @param {object} opts  { oldDir, newDir, fs, platform }
 * @returns {string|null}
 */
function consoleHomeNotice(opts) {
  var fsImpl = opts.fs || fs;
  var oldDir = path.resolve(opts.oldDir);
  var newDir = path.resolve(opts.newDir);
  var marker = readMarker(fsImpl, newDir);
  if (!marker || marker.version < MARKER_VERSION) return null;

  var onlyOld = (marker.onlyOld || []).filter(function (rel) {
    return present(fsImpl, path.join(oldDir, rel)) && !present(fsImpl, path.join(newDir, rel));
  });
  var newer = (marker.newer || []).filter(function (rel) {
    var src = path.join(oldDir, rel);
    var st = fsImpl.existsSync(src) && fsImpl.statSync(src);
    return !!st && isNewer(fsImpl, src, st, path.join(newDir, rel));
  });
  var unread = (marker.unread || []).filter(function (rel) { return present(fsImpl, path.join(oldDir, rel)); });
  if (!onlyOld.length && !newer.length && !unread.length) return null;

  var lines = ["Clagentic: Console: an earlier upgrade left files in " + oldDir + " that did not reach " + newDir + "."];
  if (onlyOld.length) {
    lines.push("Only in the old place: " + files(onlyOld.length) + ", in: " + folders(onlyOld) + ".");
  }
  if (newer.length) {
    lines.push("Newer in the old place than under console/: " + files(newer.length) + ", in: " + folders(newer) +
      " (" + listed(newer) + ").");
  }
  if (unread.length) lines.push("Could not be checked, so look there yourself: " + listed(unread) + ".");
  lines.push("Nothing was copied or removed.");
  if (onlyOld.length) {
    var names = {};
    onlyOld.forEach(function (rel) { names[rel.split(path.sep)[0]] = true; });
    lines.push("To bring over what is only in the old place, stop the console (clagentic-console --shutdown) and run:");
    bringOverCommands(oldDir, newDir, Object.keys(names).sort(), opts.platform || process.platform, fsImpl)
      .forEach(function (cmd) { lines.push("  " + cmd); });
    lines.push("This never replaces a file under console/. A file you deleted since the upgrade comes back with it.");
  }
  if (newer.length) lines.push("The newer files are not replaced by any command here; compare them yourself.");
  lines.push("This message stays until those files are under console/ or gone from the old place.");
  return lines.map(function (line) { return "[config] " + line; }).join("\n");
}

/**
 * The first file in oldDir that newDir does not hold with the same content, or
 * null when all of it is there.
 */
function firstNotUnder(oldDir, newDir, fsImpl) {
  var ctx = { fs: fsImpl || fs, oldDir: path.resolve(oldDir), newDir: path.resolve(newDir), failed: [] };
  var missing = null;
  walk(ctx, "", function (rel, src, st) {
    if (missing) return;
    var dst = path.join(ctx.newDir, rel);
    if (st.isSymbolicLink()) {
      if (!ctx.fs.existsSync(dst)) missing = rel;
    } else if (!ctx.fs.existsSync(dst) || !sameContent(ctx.fs, src, dst)) {
      missing = rel;
    }
  });
  return missing || (ctx.failed.length ? ctx.failed[0].path : null);
}

module.exports = {
  migrateConsoleHome: migrateConsoleHome,
  consoleHomeNotice: consoleHomeNotice,
  firstNotUnder: firstNotUnder,
  writeMarker: writeMarker,
  CONSOLE_NAMES: CONSOLE_NAMES,
};
