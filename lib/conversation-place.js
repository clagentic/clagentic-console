// conversation-place.js - the one place that says where a Claude conversation of
// a project lies under a home folder. The copy into a person's account, the
// readers and the look for a taken id all go by it.
//
// It also runs in a person's own process (lib/account-conversations.js), so it
// requires nothing that acts when loaded.

var fs = require("fs");
var path = require("path");
var utils = require("./utils");
var { sessionPathWithin } = require("./session-id");

// Claude cuts a longer folder name to this length and appends "-" and a hash of
// the path, so such a folder is also found by how its name starts.
var FOLDER_NAME_MAX = 200;

// Claude names the folder by the path it runs in: every link resolved.
function resolvedCwd(cwd) {
  try {
    return fs.realpathSync(cwd).normalize("NFC");
  } catch (e) {
    return path.resolve(cwd).normalize("NFC");
  }
}

function hashOf(text) {
  var hash = 0;
  for (var i = 0; i < text.length; i++) hash = (hash << 5) - hash + text.charCodeAt(i) | 0;
  return Math.abs(hash).toString(36);
}

/**
 * The folder names of the project at `cwd`:
 *   written  the one Claude writes to
 *   starts   for a long path, how the name of any folder Claude may have cut
 *            for it begins
 *   older    other namings under which a conversation may still lie
 */
function folderNames(cwd) {
  var resolved = resolvedCwd(cwd);
  var full = utils.encodeCwd(resolved);
  var written = full.length > FOLDER_NAME_MAX ? full.slice(0, FOLDER_NAME_MAX) + "-" + hashOf(resolved) : full;
  var starts = [];
  var older = [];
  [resolved, cwd].forEach(function (from) {
    var encoded = utils.encodeCwd(from);
    if (encoded.length > FOLDER_NAME_MAX) starts.push(encoded.slice(0, FOLDER_NAME_MAX) + "-");
    older.push(encoded, utils.legacyEncodeCwd(from), from.replace(/\//g, "-"));
  });
  function others(name, i, all) { return name !== written && all.indexOf(name) === i; }
  return { written: written, starts: starts.filter(others), older: older.filter(others) };
}

function projectsDir(home) {
  return path.join(home, ".claude", "projects");
}

// The entries of `dir` that can be folders and whose name starts with one of
// `starts`. Throws when `dir` is there and cannot be listed.
function foldersStarting(dir, starts) {
  if (starts.length === 0) return [];
  var entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return entries.filter(function (entry) {
    return !entry.isFile() && starts.some(function (start) { return entry.name.indexOf(start) === 0; });
  }).map(function (entry) { return entry.name; });
}

/**
 * The folders under `home` that can hold a conversation of the project: those
 * Claude reads for it first, then those of older namings.
 * @returns {{agent: string[], older: string[]}} absolute paths
 */
function foldersIn(home, cwd) {
  var names = folderNames(cwd);
  var projects = projectsDir(home);
  function inProjects(name) { return path.join(projects, name); }
  var cut = foldersStarting(projects, names.starts).filter(function (name) { return name !== names.written; });
  return {
    agent: [names.written].concat(cut).map(inProjects),
    older: names.older.filter(function (name) { return cut.indexOf(name) === -1; }).map(inProjects),
  };
}

/** Every file a conversation of this id can be. Throws for an unsafe id. */
function conversationPaths(home, cwd, id) {
  var folders = foldersIn(home, cwd);
  return folders.agent.concat(folders.older).map(function (folder) {
    return sessionPathWithin(folder, id, ".jsonl");
  });
}

/** The first of those files that is there, or null. */
function findConversation(home, cwd, id) {
  return conversationPaths(home, cwd, id).filter(function (file) {
    try {
      return fs.statSync(file).isFile();
    } catch (e) {
      return false;
    }
  })[0] || null;
}

module.exports = {
  resolvedCwd: resolvedCwd,
  folderNames: folderNames,
  foldersIn: foldersIn,
  conversationPaths: conversationPaths,
  findConversation: findConversation,
};
