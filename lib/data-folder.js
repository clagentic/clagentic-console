"use strict";
// data-folder.js — who may reach what in the console's data folder.
//
// The folder is owner-only. In os-users mode other accounts may also pass
// through it, never list it: the programs run for a person load the console's
// program files from a folder inside it. Every other entry is closed by its own
// mode before that right is given, and each writer makes its entries closed.
//
// The folder above becomes passable with it. It is shared with other programs,
// so there only the console's own names are touched.

var fs = require("fs");
var path = require("path");
var consoleHome = require("./console-home-migrate");
var releaseDir = require("./release-dir");

var PASS = 0o001;
var CLOSED_TO_OTHERS = 0o077;

// The mode the data folder is set to: owner-only, keeping in os-users mode the
// right to pass where it is there without a right to list.
function folderMode(current, osUsers) {
  return 0o700 | (osUsers && (current & 0o007) === PASS ? PASS : 0);
}

function isPassable(dir) {
  try {
    return (fs.statSync(dir).mode & PASS) !== 0;
  } catch (e) {
    return false;
  }
}

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// Sets the mode and looks again: some file systems accept a change and keep the
// mode they had. `keep` are bits for group and others that may stay.
function closeMode(file, st, keep, look) {
  var open = CLOSED_TO_OTHERS & ~keep;
  fs.chmodSync(file, st.mode & 0o7777 & ~open);
  if (look(file).mode & open) throw new Error("its mode did not change");
}

// Whether other accounts reach what a link leads to, once `opened` can be passed
// through. A link that leads nowhere reaches nothing.
function leadsToOpen(link, opened) {
  var target;
  try {
    target = fs.realpathSync(link);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ELOOP" || e.code === "ENOTDIR") return false;
    throw e;
  }
  if (!(fs.statSync(target).mode & 0o007)) return false;
  for (var dir = path.dirname(target); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (opened.indexOf(dir) === -1 && !isPassable(dir)) return false;
  }
  return true;
}

// The folders that can be passed through once the way is open.
function openedBy(dataDir, homeDir) {
  var out = [fs.realpathSync(homeDir)];
  for (var dir = fs.realpathSync(dataDir); dir !== path.dirname(dir); dir = path.dirname(dir)) out.push(dir);
  return out;
}

function entriesOf(o) {
  var programs = path.basename(releaseDir.releasesRootOf(o.dataDir));
  var mine = fs.readdirSync(o.dataDir).map(function (name) {
    return { file: path.join(o.dataDir, name), keep: name === programs ? PASS : 0 };
  });
  var above = consoleHome.CONSOLE_NAMES.concat(consoleHome.NOT_MISSED).map(function (name) {
    return { file: path.join(o.homeDir, name), keep: 0 };
  });
  return above.concat(mine);
}

/*
 * Closes to group and others what must be closed before other accounts may pass
 * through the data folder. Nothing is moved, renamed or removed, and a link is
 * not followed to change what it leads to.
 *
 * Returns what could not be closed, as { path, reason }.
 */
function closeForPassing(o) {
  var failures = [];
  // An entry that is gone by now, such as the temporary file of a write that has
  // just been renamed, is open to nobody.
  function failed(file, e) { if (e.code !== "ENOENT") failures.push({ path: file, reason: e.message }); }
  try {
    // Set even when nothing changes: a folder whose mode cannot be set could not
    // be shut either. Its entries are closed all the same, and matter most then.
    closeMode(o.dataDir, fs.statSync(o.dataDir), PASS, fs.statSync);
  } catch (e) {
    failed(o.dataDir, e);
  }
  var entries;
  try {
    entries = entriesOf(o);
  } catch (e) {
    failed(o.dataDir, e);
    return failures;
  }
  var links = [];
  entries.forEach(function (entry) {
    try {
      var st = lstatOrNull(entry.file);
      if (!st) return;
      if (st.isSymbolicLink()) links.push(entry.file);
      else if (st.mode & CLOSED_TO_OTHERS & ~entry.keep) closeMode(entry.file, st, entry.keep, fs.lstatSync);
    } catch (e) {
      failed(entry.file, e);
    }
  });
  // Links last: what they lead to may be one of the entries closed above.
  links.forEach(function (link) {
    try {
      if (leadsToOpen(link, openedBy(o.dataDir, o.homeDir))) {
        failed(link, new Error("it is a link to something other accounts can reach"));
      }
    } catch (e) {
      failed(link, e);
    }
  });
  return failures;
}

/**
 * Closes what must be closed before other accounts may pass through the data
 * folder. When something cannot be, each entry is reported in a line and the
 * right to pass is taken away. Never throws.
 *
 * @param {object} o  { dataDir, homeDir }
 * @param {function(string)} report  takes one log line
 * @returns {boolean} whether the way may be opened
 */
function closeOrShut(o, report) {
  var failures = closeForPassing(o);
  if (!failures.length) return true;
  failures.forEach(function (f) {
    report("The console's data folder stays shut to other accounts, because of " + f.path + ": " + f.reason +
      ". Close it to group and others (chmod go=), or move it away.");
  });
  try {
    fs.chmodSync(o.dataDir, fs.statSync(o.dataDir).mode & 0o700);
  } catch (e) {
    report("Could not take away the right to pass through " + o.dataDir + ": " + e.message);
  }
  return false;
}

module.exports = {
  folderMode: folderMode,
  isPassable: isPassable,
  closeOrShut: closeOrShut,
};
