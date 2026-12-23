// session-id.js - the one place a session id is checked before it becomes part
// of a file path. An id arrives from outside (a browser message, an injected
// input), so it is validated before any filesystem use and every path built from
// it is checked to stay inside the directory it is meant for.

var fs = require("fs");
var path = require("path");
var utils = require("./utils");

// Letters, digits, "_" and "-", not starting with a separator-like character.
var SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function isSafeSessionId(id) {
  return typeof id === "string" && SAFE_SESSION_ID.test(id);
}

// Returns <dir>/<id><ext>, throwing when the id is unsafe or the resolved path
// is not inside dir. The containment check is separate from the allowlist so a
// later loosening of the allowlist cannot reopen traversal.
function sessionPathWithin(dir, id, ext) {
  if (!isSafeSessionId(id)) {
    throw new Error("unsafe session id " + JSON.stringify(String(id).slice(0, 64)));
  }
  var root = path.resolve(dir);
  var full = path.resolve(root, id + ext);
  if (full.indexOf(root + path.sep) !== 0) {
    throw new Error("session path escapes its directory: " + JSON.stringify(String(id).slice(0, 64)));
  }
  return full;
}

// Claude cuts a longer folder name to this length and appends "-" and a hash of
// its own, so such a folder is found by how its name starts.
var CLAUDE_FOLDER_NAME_MAX = 200;

// The entries of `dir` that can be folders and whose name starts with `start`.
// Throws when `dir` is there and cannot be listed.
function foldersStarting(dir, start) {
  var entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return entries.filter(function (entry) { return !entry.isFile() && entry.name.indexOf(start) === 0; })
    .map(function (entry) { return entry.name; });
}

// Where a Claude conversation of the project at `cwd` can lie under `home`:
// first the folder Claude writes to, then older namings of it, the last of which
// is the one the copy into a person's account reads.
function conversationPathsIn(home, cwd, id) {
  var projects = path.join(home, ".claude", "projects");
  var written = utils.encodeCwd(cwd);
  var folders = [written, utils.legacyEncodeCwd(cwd), cwd.replace(/\//g, "-")];
  if (written.length > CLAUDE_FOLDER_NAME_MAX) {
    folders = folders.concat(foldersStarting(projects, written.slice(0, CLAUDE_FOLDER_NAME_MAX) + "-"));
  }
  return folders.map(function (folder) {
    return sessionPathWithin(path.join(projects, folder), id, ".jsonl");
  });
}

module.exports = {
  isSafeSessionId: isSafeSessionId,
  sessionPathWithin: sessionPathWithin,
  conversationPathsIn: conversationPathsIn,
};
