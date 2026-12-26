// console-home-migrate.js — the one-time copy of an old console home into
// console/, and the second look at a home an earlier version copied. The copy
// runs when the configuration is loaded; the second look reads the whole old
// home, so it runs only when the console starts.
//
// The copy changes nothing in the old folder: a rollback to an older release
// must still find it. The marker console/.migrated holds what is known, so that a later
// start neither copies the home again (which would bring back what was deleted
// since) nor searches it again.
//
// In os-users mode a file of the old external-triggers/ folder is brought over
// only when nobody but the console's account or root could have put it there:
// its copy belongs to the console and no longer shows who wrote it.
//
// The marker's list of relinks (links under console/ that lead into the old
// place) is the one list that may be absent: that means not looked for yet, so
// nothing but a search or a first copy writes it.

var crypto = require("crypto");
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
// A trigger sends a prompt, so its file is brought over at most once: the
// console puts a handled one away under another name, and a missing name must
// not read as a file that never came.
var TRIGGERS = "external-triggers";
var CONFIG_FILES = ["daemon.json", "daemon-dev.json"];

// Link failures that mean "this filesystem has no hard links".
// Some systems answer EACCES; the rename that follows decides.
var NO_HARD_LINK = ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EACCES", "EXDEV", "EISDIR"];
var LISTS = ["failed", "kept", "onlyOld", "newer", "unread"];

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

function within(dir, file) {
  return file === dir || file.indexOf(dir + path.sep) === 0;
}

// The place of target in the home, when it lies under one of the console's own
// names there; otherwise null. The home is given by its path and by its real
// path, which differ when it is reached through a link.
function ownInHome(oldDir, root, target) {
  var home = [oldDir, root].filter(function (dir) { return within(dir, target); })[0];
  if (!home) return null;
  var rel = path.relative(home, target);
  return isOwn(rel) ? rel : null;
}

// The text the copy of a link needs. A target under one of the console's own
// names is led to its copy; anything else, another program's folder in the home
// included, stays where it is. The copy lies one folder deeper than the
// original, so a relative text is kept only when it stays among the own names.
function linkText(fsImpl, oldDir, newDir, src) {
  var text = fsImpl.readlinkSync(src);
  var root = fsImpl.realpathSync(oldDir);
  if (path.isAbsolute(text)) {
    var rel = ownInHome(oldDir, root, path.resolve(text));
    return rel ? path.join(newDir, rel) : text;
  }
  var at = fsImpl.realpathSync(path.dirname(src));
  var target = path.resolve(at, text);
  if (!ownInHome(root, root, target)) return target;
  var walked = path.relative(root, at).split(path.sep).filter(Boolean);
  var leaves = text.split(/[\\/]+/).some(function (part) {
    if (part === "..") return walked.pop() === undefined;
    if (!part || part === ".") return false;
    walked.push(part);
    return !isOwn(walked[0]);
  });
  return leaves ? path.relative(at, target) || "." : text;
}

// Where a link under console/ leads, as a path in the home, when it still leads
// to the console's own files in the old place and the old place has a link at
// the same path; otherwise null. An earlier version turned relative links into
// such ones.
function oldPlaceTarget(fsImpl, oldDir, newDir, rel) {
  var src = path.join(oldDir, rel);
  var dst = path.join(newDir, rel);
  if (!present(fsImpl, src) || !fsImpl.lstatSync(src).isSymbolicLink()) return null;
  if (!present(fsImpl, dst) || !fsImpl.lstatSync(dst).isSymbolicLink()) return null;
  var target = path.resolve(fsImpl.realpathSync(path.dirname(dst)), fsImpl.readlinkSync(dst));
  return ownInHome(oldDir, fsImpl.realpathSync(oldDir), target);
}

// Whether the way to a path goes through a link under console/ that itself still
// leads into the old place. A command that led another link there would break
// with the old files, or lead that link back to itself.
function goesThroughOld(fsImpl, oldDir, newDir, file) {
  var root = fsImpl.realpathSync(oldDir);
  var homes = [newDir, fsImpl.realpathSync(newDir)];
  function underConsole(p) {
    return homes.filter(function (dir) { return within(dir, p); })[0];
  }
  var at = underConsole(file);
  if (!at) return false;
  var parts = path.relative(at, file).split(path.sep);
  // Links under console/ that lead round in a circle end nowhere either.
  var followed = 0;
  while (parts.length) {
    at = path.join(at, parts.shift());
    if (!fsImpl.lstatSync(at).isSymbolicLink()) continue;
    var to = path.resolve(fsImpl.realpathSync(path.dirname(at)), fsImpl.readlinkSync(at));
    if (ownInHome(oldDir, root, to) !== null || ++followed > 40) return true;
    var home = underConsole(to);
    if (!home) return false;
    parts = path.relative(home, to).split(path.sep).filter(Boolean).concat(parts);
    at = home;
  }
  return false;
}

// The text that sets anew a link under console/ which leads to target in the old
// place, or null while there is none that works without the old files. A link to
// the old link of its own path is led where that one leads.
function relinkText(fsImpl, oldDir, newDir, rel, target) {
  var dst = path.join(newDir, rel);
  var text = target === rel
    ? linkText(fsImpl, oldDir, newDir, path.join(oldDir, rel))
    : path.join(newDir, target);
  var leadsTo = path.resolve(path.dirname(dst), text);
  if (!fsImpl.existsSync(leadsTo) || goesThroughOld(fsImpl, oldDir, newDir, leadsTo)) return null;
  return text;
}

function noteRelink(ctx, rel, st) {
  if (st.isSymbolicLink() && oldPlaceTarget(ctx.fs, ctx.oldDir, ctx.newDir, rel) !== null) ctx.relinks.push(rel);
}

// The id in a trigger file, or null when there is none to go by.
function triggerId(fsImpl, file) {
  try {
    var id = JSON.parse(fsImpl.readFileSync(file, "utf8")).id;
    // The id names a file in processed/, so it must be a plain file name.
    return typeof id === "string" && id && path.basename(id) === id && Buffer.byteLength(id) < 250 ? id : null;
  } catch (e) {
    if (e.code && e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    return null;
  }
}

// Whether the console has already put away or expired the trigger of this file.
// A handled one is archived under its id, an expired one under its file name.
function handledBefore(ctx, rel, src) {
  if (path.dirname(rel) !== TRIGGERS || path.extname(rel) !== ".json") return false;
  var id = triggerId(ctx.fs, src);
  if (!id) return false;
  var dir = path.join(ctx.newDir, TRIGGERS);
  return present(ctx.fs, path.join(dir, "processed", id + ".json")) ||
    triggerId(ctx.fs, path.join(dir, "expired", path.basename(rel))) === id;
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

// Whether this trigger file, as it is now, has been brought over before.
function broughtOver(ctx, rel, st) {
  return ctx.triggers[rel] === st.size + " " + st.mtimeMs;
}

function remember(ctx, rel, st) {
  if (rel.indexOf(TRIGGERS + path.sep) !== 0 || path.extname(rel) !== ".json") return;
  ctx.triggers[rel] = st.size + " " + st.mtimeMs;
}

function isTrigger(rel) {
  return rel === TRIGGERS || rel.indexOf(TRIGGERS + path.sep) === 0;
}

// Whether os-users mode is on for this home, by the configuration where it now
// is: under console/, or still only in the old place before the first copy. One
// that cannot be read counts as on.
function osUsersOn(fsImpl, oldDir, newDir) {
  return CONFIG_FILES.some(function (name) {
    var dirs = [newDir, oldDir];
    for (var i = 0; i < dirs.length; i++) {
      try {
        var config = JSON.parse(fsImpl.readFileSync(path.join(dirs[i], name), "utf8"));
        return !!(config && config.osUsers);
      } catch (e) {
        if (e.code !== "ENOENT") return true;
      }
    }
    return false;
  });
}

// Read when the first trigger file is met. Windows has no os-users mode.
function vetsTriggers(ctx) {
  if (ctx.vets === undefined) {
    ctx.vets = process.platform !== "win32" && (ctx.osUsers || osUsersOn(ctx.fs, ctx.oldDir, ctx.newDir));
  }
  return ctx.vets;
}

// What lets an account other than the console's or root write here, or null.
function otherWriter(st) {
  if (st.uid !== 0 && st.uid !== process.geteuid()) return "belongs to another account";
  return st.mode & 0o022 ? "can be written by its group or others" : null;
}

// A file of the old external-triggers/ folder as { st, data }, judged on the
// open file that is then copied, or { why } it is left where it is.
function vetTrigger(ctx, rel, src, st) {
  if (st.isSymbolicLink()) return { why: "it is a symbolic link" };
  for (var dir = path.dirname(rel); dir !== "."; dir = path.dirname(dir)) {
    var at = path.join(ctx.oldDir, dir);
    var folder = ctx.fs.lstatSync(at);
    // The console's own redirect of the old folder leads to its own files.
    if (folder.isSymbolicLink() && pointsInto(ctx, at)) continue;
    var problem = folder.isSymbolicLink() ? "is a symbolic link" : otherWriter(folder);
    if (problem) return { why: "its folder " + dir + " " + problem };
  }
  var fd = ctx.fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    var opened = ctx.fs.fstatSync(fd);
    var refusal = opened.isFile() ? otherWriter(opened) : "is not a file";
    return refusal ? { why: "it " + refusal } : { st: opened, data: ctx.fs.readFileSync(fd) };
  } finally {
    ctx.fs.closeSync(fd);
  }
}

// A name of its own, short whatever the file beside it is called. The random
// part keeps apart two processes that share a home and have the same process id.
function tmpIn(dir) {
  return path.join(dir, TMP_TAG + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
}

// The file gets its own name only when it is whole, so that a start ended in
// the middle leaves nothing that looks finished. Returns false when a file
// appeared under that name in the meantime; it is never replaced. `data`, when
// given, is what was read of src and is written in place of copying it.
function copyFile(ctx, src, srcStat, dst, data) {
  var fsImpl = ctx.fs;
  var tmp = tmpIn(path.dirname(dst));
  try {
    if (data) fsImpl.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    else fsImpl.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
    var size = fsImpl.statSync(tmp).size;
    if (size !== srcStat.size) {
      throw new Error("the copy is " + size + " bytes long, the file " + srcStat.size);
    }
    fsImpl.utimesSync(tmp, srcStat.atimeMs / 1000, srcStat.mtimeMs / 1000);
    fsImpl.chmodSync(tmp, copyMode(ctx, dst, srcStat));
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
    if (broughtOver(ctx, rel, st)) return;
    var vetted = null;
    if (isTrigger(rel) && vetsTriggers(ctx)) {
      vetted = vetTrigger(ctx, rel, src, st);
      if (vetted.why) {
        ctx.left.push({ path: rel, reason: vetted.why });
        return;
      }
      st = vetted.st;
    }
    var there = statOrNull(fsImpl, "lstatSync", dst);
    if (there) {
      if (there.isDirectory()) throw new Error("console/ has a folder where this file should be");
      if (st.isFile() && sameContent(fsImpl, src, dst)) remember(ctx, rel, st);
      else if (NOT_MISSED.indexOf(rel) === -1 && isNewer(fsImpl, src, st, dst)) ctx.newer.push(rel);
      noteRelink(ctx, rel, st);
      return;
    }
    if (handledBefore(ctx, rel, src)) {
      remember(ctx, rel, st);
      return;
    }
    if (st.isSymbolicLink()) {
      var text = linkText(fsImpl, ctx.oldDir, ctx.newDir, src);
      try {
        fsImpl.symlinkSync(text, dst);
      } catch (e) {
        if (e.code === "EEXIST") return;
        throw e;
      }
      try { fsImpl.lutimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000); } catch (_) { /* the link itself is copied */ }
      ctx.copied.push(rel);
      remember(ctx, rel, st);
    } else if (copyFile(ctx, src, st, dst, vetted && vetted.data)) {
      ctx.copied.push(rel);
      remember(ctx, rel, st);
    }
  } catch (e) {
    ctx.failed.push({ path: rel, reason: e.message });
  }
}

// An entry directly in console/ is closed to group and others, whatever the old
// one was. What lies below such an entry keeps its mode.
function copyMode(ctx, dst, srcStat) {
  return srcStat.mode & (path.dirname(dst) === ctx.newDir ? 0o700 : 0o7777);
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
  if (!created) return;
  // The files are copied by now. Calling the folder failed would copy it again
  // later, and bring back what was deleted in between.
  try {
    fsImpl.chmodSync(dst, copyMode(ctx, dst, st));
    fsImpl.utimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000);
  } catch (e) {
    ctx.unset.push({ path: rel, reason: e.message });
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
    if (name === TRIGGERS) return;
    walk(ctx, name, function (rel, src, st) {
      var dst = path.join(ctx.newDir, rel);
      if (!present(ctx.fs, dst)) onlyOld.push(rel);
      else if (isNewer(ctx.fs, src, st, dst)) ctx.newer.push(rel);
      noteRelink(ctx, rel, st);
    });
  });
  // Never told and never copied from here, but one that is already in both
  // places must not be brought over again once it has been handled.
  walk({ fs: ctx.fs, oldDir: ctx.oldDir, newDir: ctx.newDir, failed: [] }, TRIGGERS, function (rel, src, st) {
    var dst = path.join(ctx.newDir, rel);
    if (st.isFile() && present(ctx.fs, dst) && sameContent(ctx.fs, src, dst)) remember(ctx, rel, st);
    noteRelink(ctx, rel, st);
  });
  return onlyOld;
}

// The second look for a home searched before links into the old place were
// looked for. What the marker already says is kept.
function searchLinks(ctx) {
  CONSOLE_NAMES.forEach(function (name) {
    walk(ctx, name, function (rel, src, st) { noteRelink(ctx, rel, st); });
  });
  var latest = readMarker(ctx.fs, ctx.newDir);
  latest.relinks = ctx.relinks;
  ctx.failed.forEach(function (f) {
    if (latest.unread.indexOf(f.path) === -1) latest.unread.push(f.path);
  });
  writeMarker(ctx.newDir, latest, ctx.fs);
}

function readMarker(fsImpl, newDir) {
  var text;
  try {
    text = fsImpl.readFileSync(path.join(newDir, MARKER), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  var data;
  try {
    data = JSON.parse(text);
  } catch (_) { /* an earlier version wrote an empty marker */ }
  if (!data || !(data.version >= MARKER_VERSION)) return { version: 1 };
  LISTS.forEach(function (name) { if (!Array.isArray(data[name])) data[name] = []; });
  if (!data.triggers || typeof data.triggers !== "object") data.triggers = {};
  if (!Array.isArray(data.relinks)) delete data.relinks;
  return data;
}

/**
 * Write the marker of this version. Without arguments it says that the home has
 * nothing left to copy, to look for or to tell.
 *
 * @param {string} newDir  The console/ folder.
 * @param {object} [known]  { failed, kept, onlyOld, newer, unread, relinks },
 *                          lists of relative paths, and { triggers }, what was
 *                          brought over. Without relinks, the links into the old
 *                          place are still to be looked for.
 * @param {object} [fsImpl] fs-like, for tests.
 */
function writeMarker(newDir, known, fsImpl) {
  var fsUse = fsImpl || fs;
  var data = Object.assign({ version: MARKER_VERSION, failed: [], kept: [], onlyOld: [], newer: [], unread: [], triggers: {} },
    known || { relinks: [] });
  var marker = path.join(newDir, MARKER);
  var tmp = tmpIn(newDir);
  fsUse.writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600 });
  fsUse.renameSync(tmp, marker);
}

function listed(items) {
  var shown = items.slice(0, LIST_LIMIT).join(", ");
  return items.length > LIST_LIMIT ? shown + " and " + (items.length - LIST_LIMIT) + " more" : shown;
}

function files(n) {
  return n + (n === 1 ? " file" : " files");
}

// Whether a failed path is the console's to try again.
function isOwn(rel) {
  var top = rel.split(path.sep)[0];
  return CONSOLE_NAMES.indexOf(top) !== -1 || NOT_MISSED.indexOf(top) !== -1;
}

// One line for each of the first few failures, then how many more there are.
function failureLines(failures) {
  var lines = failures.slice(0, LIST_LIMIT).map(function (f) { return "[config]   " + f.path + ": " + f.reason; });
  if (failures.length > LIST_LIMIT) lines.push("[config]   and " + (failures.length - LIST_LIMIT) + " more");
  return lines;
}

// What to say about the trigger files left in the old place, each as
// { path, reason }.
function leftLines(oldDir, newDir, left) {
  if (!left.length) return [];
  return ["[config] Clagentic: Console did not bring these over from " + oldDir + ". In os-users mode it takes a " +
    "trigger file only when no account but its own or root could have written it:"]
    .concat(failureLines(left), ["[config] They stay where they are. Read each one, and copy those you want " +
      "carried out into " + path.join(newDir, TRIGGERS) + "."]);
}

function copyLines(ctx) {
  var lines = [];
  function named(heading, failures) {
    if (!failures.length) return;
    lines.push("[config] Clagentic: Console could not copy the following from " + ctx.oldDir + heading);
    lines = lines.concat(failureLines(failures));
  }
  if (ctx.copied.length) {
    lines.push("[config] Clagentic: Console copied " + files(ctx.copied.length) + " from " + ctx.oldDir + " into " + ctx.newDir + ".");
  }
  named(". Keep the old files; these are tried again at the next start:",
    ctx.failed.filter(function (f) { return isOwn(f.path); }));
  named(". They are not the console's own and are not tried again:",
    ctx.failed.filter(function (f) { return !isOwn(f.path); }));
  if (ctx.newer.length) {
    lines.push("[config] " + files(ctx.newer.length) + " in " + ctx.oldDir + " differ from the one under console/, " +
      "which was kept: " + listed(ctx.newer) + ". Keep the old files until you have compared them.");
  }
  if (ctx.unset.length) {
    lines.push("[config] Clagentic: Console copied these folders but could not set their mode or times:");
    lines = lines.concat(failureLines(ctx.unset));
  }
  lines = lines.concat(leftLines(ctx.oldDir, ctx.newDir, ctx.left));
  if (ctx.copied.length && !ctx.failed.length && !ctx.left.length && !ctx.newer.length && !ctx.relinks.length && !ctx.unsearched) {
    lines.push("[config] The console's old files in " + ctx.oldDir + " can be cleaned up when you have verified " +
      "the result. Keep console/ and the folders of other programs.");
  }
  return lines;
}

function newContext(opts) {
  return {
    fs: opts.fs || fs,
    oldDir: path.resolve(opts.oldDir),
    newDir: path.resolve(opts.newDir),
    copied: [],
    failed: [],
    newer: [],
    unset: [],
    left: [],
    osUsers: !!opts.osUsers,
    relinks: [],
    unsearched: false,
    triggers: {},
  };
}

// Whether a link noted earlier still leads into the old place. One that cannot
// be looked at counts as still doing so.
function stillRelink(ctx, rel) {
  try {
    return oldPlaceTarget(ctx.fs, ctx.oldDir, ctx.newDir, rel) !== null;
  } catch (e) {
    return true;
  }
}

/**
 * Bring a console home up to date: the whole copy once, then only what failed.
 * A home an earlier version copied is left alone (see searchEarlierCopy).
 *
 * @param {object} opts
 * @param {string} opts.oldDir   The old home folder.
 * @param {string} opts.newDir   The console/ folder inside it.
 * @param {object} [opts.fs]     fs-like, for tests.
 * @param {boolean} [opts.osUsers]  os-users mode is on, whatever is saved.
 * @param {function} [opts.log]  Takes one line. Defaults to standard error, so
 *                               that a command printing JSON stays JSON.
 * @returns {{action: string, copied: number, failed: string[], newer: string[],
 *            left: {path: string, reason: string}[]}}
 */
function migrateConsoleHome(opts) {
  var fsImpl = opts.fs || fs;
  var log = opts.log || function (line) { console.error(line); };
  var ctx = newContext(opts);
  function report(action) {
    return {
      action: action,
      copied: ctx.copied.length,
      failed: ctx.failed.map(function (f) { return f.path; }),
      newer: ctx.newer,
      left: ctx.left,
    };
  }

  if (!fsImpl.existsSync(ctx.oldDir)) return report("none");
  var marker = readMarker(fsImpl, ctx.newDir);
  if (marker && marker.triggers) ctx.triggers = marker.triggers;
  function save(known) {
    writeMarker(ctx.newDir, Object.assign({ triggers: ctx.triggers }, known), fsImpl);
  }
  function retryList() {
    return report().failed.filter(isOwn);
  }

  if (!marker) {
    fsImpl.mkdirSync(ctx.newDir, { recursive: true, mode: 0o700 });
    fsImpl.readdirSync(ctx.oldDir).forEach(function (name) {
      if (path.join(ctx.oldDir, name) !== ctx.newDir) copyEntry(ctx, name);
    });
    copyLines(ctx).forEach(log);
    save({ failed: retryList(), kept: ctx.newer, relinks: ctx.relinks });
    return report("copied");
  }

  if (marker.version < MARKER_VERSION || !marker.failed.length) return report("none");

  marker.failed.forEach(function (rel) {
    var src = path.join(ctx.oldDir, rel);
    var dst = path.join(ctx.newDir, rel);
    try {
      if (!present(fsImpl, src)) return;
      fsImpl.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      // The console may have written its own file since the copy failed.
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
  marker.kept.forEach(function (rel) {
    var src = path.join(ctx.oldDir, rel);
    var dst = path.join(ctx.newDir, rel);
    try {
      if (fsImpl.existsSync(src) && fsImpl.existsSync(dst) && !sameContent(fsImpl, src, dst)) ctx.newer.push(rel);
    } catch (e) {
      // Not comparable now: it stays one to compare.
      ctx.newer.push(rel);
    }
  });
  // Every list the marker had is kept. An absent list of relinks stays absent,
  // and with it unknown whether the old files can go.
  var relinks = marker.relinks && marker.relinks.concat(ctx.relinks.filter(function (rel) {
    return marker.relinks.indexOf(rel) === -1;
  }));
  ctx.unsearched = !relinks;
  ctx.relinks = (relinks || []).filter(function (rel) { return stillRelink(ctx, rel); });
  copyLines(ctx).forEach(log);
  save({
    failed: retryList(), kept: ctx.newer,
    onlyOld: marker.onlyOld, newer: marker.newer, unread: marker.unread, relinks: relinks,
  });
  return report("retried");
}

/**
 * The one look at a home an earlier version copied: what is still only in the
 * old place goes into the marker, for consoleHomeNotice. A marker without the
 * list of relinks gets that one look for links alone. Copies nothing. Does
 * nothing for any other home.
 *
 * @param {object} opts  { oldDir, newDir, fs }, the home and its console/ folder.
 * @returns {{searched: boolean}}
 */
function searchEarlierCopy(opts) {
  var ctx = newContext(opts);
  if (!ctx.fs.existsSync(ctx.oldDir)) return { searched: false };
  var marker = readMarker(ctx.fs, ctx.newDir);
  if (!marker) return { searched: false };
  if (marker.version >= MARKER_VERSION) {
    if (marker.relinks) return { searched: false };
    searchLinks(ctx);
    return { searched: true };
  }
  var onlyOld = search(ctx);
  var unread = ctx.failed.map(function (f) { return f.path; });
  writeMarker(ctx.newDir, {
    onlyOld: onlyOld, newer: ctx.newer, unread: unread, relinks: ctx.relinks, triggers: ctx.triggers,
  }, ctx.fs);
  return { searched: true };
}

/**
 * Bring over what the old external-triggers/ folder holds and console/ does not.
 * Safe to repeat: a trigger file is brought over at most once, which the marker
 * remembers. Without the marker of this version nothing is copied.
 *
 * @param {object} opts  { oldDir, newDir, fs, osUsers }, the home, its console/
 *                       folder, and whether os-users mode is on whatever is saved.
 * @returns {{copied: string[], failed: {path: string, reason: string}[],
 *            left: {path: string, reason: string}[]}}
 */
function bringTriggersOver(opts) {
  var fsImpl = opts.fs || fs;
  var newDir = path.resolve(opts.newDir);
  var marker = readMarker(fsImpl, newDir);
  if (!marker || marker.version < MARKER_VERSION) return { copied: [], failed: [], left: [] };
  var ctx = newContext(opts);
  if (!present(fsImpl, path.join(ctx.oldDir, TRIGGERS))) return { copied: [], failed: [], left: [] };
  ctx.triggers = Object.assign({}, marker.triggers);
  copyEntry(ctx, TRIGGERS);
  if (JSON.stringify(ctx.triggers) !== JSON.stringify(marker.triggers || {})) {
    // Read again, so that what another process wrote meanwhile is kept.
    var latest = readMarker(fsImpl, newDir);
    latest.triggers = Object.assign({}, latest.triggers, ctx.triggers);
    writeMarker(newDir, latest, fsImpl);
  }
  return { copied: ctx.copied, failed: ctx.failed, left: ctx.left };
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
    var st = statOrNull(fsImpl, "statSync", path.join(oldDir, name));
    if (st && st.isDirectory()) {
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

  // A path that cannot be looked at is listed as one to look at; it does not
  // take the rest of the message with it.
  var unread = [];
  function stillSo(rels, test) {
    return rels.filter(function (rel) {
      try {
        return test(rel, path.join(oldDir, rel), path.join(newDir, rel));
      } catch (e) {
        if (unread.indexOf(rel) === -1) unread.push(rel);
        return false;
      }
    });
  }
  var onlyOld = stillSo(marker.onlyOld, function (rel, src, dst) {
    return present(fsImpl, src) && !present(fsImpl, dst);
  });
  var newer = stillSo(marker.newer, function (rel, src, dst) {
    var st = statOrNull(fsImpl, "statSync", src);
    return !!st && isNewer(fsImpl, src, st, dst);
  });
  // A plain copy keeps the text of a link, which from console/ would not lead
  // out of the home any more: those links are made first, and the copy then
  // leaves them.
  var links = [];
  var platform = opts.platform || process.platform;
  var plain = platform === "win32" ? onlyOld : stillSo(onlyOld, function (rel, src, dst) {
    if (!fsImpl.lstatSync(src).isSymbolicLink()) return true;
    var text = linkText(fsImpl, oldDir, newDir, src);
    if (text === fsImpl.readlinkSync(src)) return true;
    links.push("mkdir -p " + shellQuote(path.dirname(dst)) + " && ln -sn " + shellQuote(text) + " " + shellQuote(dst));
    return false;
  });
  // A link is set anew only when what it is led to is there without the old
  // files. The command looks again, so that it replaces nothing but that link.
  var relinkCommands = [];
  var unset = [];
  var relinks = stillSo(marker.relinks || [], function (rel, src, dst) {
    var target = oldPlaceTarget(fsImpl, oldDir, newDir, rel);
    if (target === null) return false;
    if (platform !== "win32") {
      var text = relinkText(fsImpl, oldDir, newDir, rel, target);
      if (text === null) unset.push(rel);
      else {
        relinkCommands.push("[ \"$(readlink " + shellQuote(dst) + ")\" = " + shellQuote(fsImpl.readlinkSync(dst)) +
          " ] && ln -sfn " + shellQuote(text) + " " + shellQuote(dst));
      }
    }
    return true;
  });
  stillSo(marker.unread, function (rel, src) { return present(fsImpl, src); })
    .forEach(function (rel) { if (unread.indexOf(rel) === -1) unread.push(rel); });
  var leftFiles = onlyOld.length || newer.length || unread.length;
  if (!leftFiles && !relinks.length) return null;

  var lines = [leftFiles
    ? "Clagentic: Console: an earlier upgrade left files in " + oldDir + " that did not reach " + newDir + "."
    : "Clagentic: Console: links under " + newDir + " still lead into " + oldDir + "."];
  if (onlyOld.length) {
    lines.push("Only in the old place: " + files(onlyOld.length) + ", in: " + folders(onlyOld) + ".");
  }
  if (newer.length) {
    lines.push("Newer in the old place than under console/: " + files(newer.length) + ", in: " + folders(newer) +
      " (" + listed(newer) + ").");
  }
  if (relinks.length) {
    var one = relinks.length === 1;
    lines.push(relinks.length + (one ? " link" : " links") + " under console/ still " + (one ? "leads" : "lead") +
      " into the old place and " + (one ? "stops" : "stop") + " working when the old files are removed: " +
      listed(relinks) + ".");
    if (platform === "win32") {
      lines.push("No command is printed for links on Windows; make them anew yourself.");
    } else if (unset.length) {
      lines.push("No command is printed for " + listed(unset) + ": what each leads to is missing under console/, " +
        "or is there only through a link that still leads into the old place. " +
        "A later start prints one when that is no longer so.");
    }
  }
  if (unread.length) lines.push("Could not be checked, so look there yourself: " + listed(unread) + ".");
  lines.push("Nothing was copied or removed.");
  if (onlyOld.length) {
    var names = {};
    plain.forEach(function (rel) { names[rel.split(path.sep)[0]] = true; });
    var tops = Object.keys(names).sort();
    lines.push("To bring over what is only in the old place, stop the console (clagentic-console --shutdown) and run:");
    links.concat(tops.length ? bringOverCommands(oldDir, newDir, tops, platform, fsImpl) : [], relinkCommands)
      .forEach(function (cmd) { lines.push("  " + cmd); });
    lines.push("This never replaces a file under console/. A file you deleted since the upgrade comes back with it.");
  } else if (relinkCommands.length) {
    lines.push("To set links anew so that they no longer lead into the old place, stop the console " +
      "(clagentic-console --shutdown) and run:");
    relinkCommands.forEach(function (cmd) { lines.push("  " + cmd); });
  }
  if (newer.length) lines.push("The newer files are not replaced by any command here; compare them yourself.");
  if (leftFiles) lines.push("This message stays until those files are under console/ or gone from the old place.");
  if (relinks.length) {
    lines.push("A link is named until it no longer leads into the old place, or the old place no longer has it.");
  }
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
      // The copy of a link is there with or without a target.
      if (!present(ctx.fs, dst)) missing = rel;
    } else if (!ctx.fs.existsSync(dst) || !sameContent(ctx.fs, src, dst)) {
      missing = rel;
    }
  });
  return missing || (ctx.failed.length ? ctx.failed[0].path : null);
}

module.exports = {
  migrateConsoleHome: migrateConsoleHome,
  searchEarlierCopy: searchEarlierCopy,
  bringTriggersOver: bringTriggersOver,
  consoleHomeNotice: consoleHomeNotice,
  leftLines: leftLines,
  firstNotUnder: firstNotUnder,
  writeMarker: writeMarker,
  CONSOLE_NAMES: CONSOLE_NAMES,
  NOT_MISSED: NOT_MISSED,
};
