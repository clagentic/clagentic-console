"use strict";

// Which instruction files a project's agent loads, and where each one lives.
//
// This module only decides names and containment: it never answers for access
// (lib/project-instructions.js runs the file policy first) and holds no client
// state. Every file it lists is resolved with lib/project-file-scope.js
// safePath, so a name, an @import or a symlink that leaves the allowed roots is
// listed as "not accessible" by its written name and is never statted past the
// containment check or read.
//
// Allowed roots: the project directory, and (for a caller who owns it) the
// agent's user directory (~/.claude).

var fs = require("fs");
var path = require("path");
var { safePath } = require("./project-file-scope");
var { encodeCwd } = require("./utils");
var { folderNames, resolvedCwd } = require("./conversation-place");

var MAX_IMPORT_DEPTH = 4;
var MAX_LISTED = 80;
var MAX_MEMORY_FILES = 100;
var MAX_TOKEN_LENGTH = 300;
var MEMORY_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

var NOT_ACCESSIBLE = "Not accessible: outside the project or the agent's user directory, or not found";
var OWNER_ONLY = "Only the account that owns this file can read or change it";

// Files only Claude loads, beside the ones its descriptor names.
var CLAUDE_PROJECT_EXTRAS = ["CLAUDE.local.md"];

// An import is written @path in a CLAUDE.md. Code spans and fenced blocks are
// examples, not imports. A bare @name is a mention, so a path needs a slash or
// an extension.
function parseImports(content) {
  var text = String(content || "").replace(/```[\s\S]*?(```|$)/g, "").replace(/`[^`\n]*`/g, "");
  var found = [];
  var re = /(^|[\s(])@(\S+)/g;
  var m;
  while ((m = re.exec(text))) {
    var token = m[2].replace(/[.,;:!?)\]}'"]+$/, "");
    if (!token || token.length > MAX_TOKEN_LENGTH || token.indexOf("\0") !== -1) continue;
    if (!/[\/.]/.test(token)) continue;
    if (found.indexOf(token) === -1) found.push(token);
  }
  return found;
}

// Resolve `rel` (a "/" path) under `root`. { abs, exists, mkdir } when the file
// is inside the root, or does not exist yet and every missing piece would be
// created under a directory that is inside it; null for anything else (an
// escaping or dangling symlink, a directory, a path outside the root).
function resolveInRoot(root, rel, opts) {
  if (opts && opts.rootMissing) return { abs: path.join(root, rel), exists: false, mkdir: true };
  var real = safePath(root, rel);
  if (real) {
    try {
      return fs.statSync(real).isFile() ? { abs: real, exists: true, mkdir: false } : null;
    } catch (e) {
      return null;
    }
  }
  // Something is there but did not resolve inside the root: an escaping or
  // dangling symlink. Never a file to create.
  try {
    fs.lstatSync(path.join(root, rel));
    return null;
  } catch (e) {
    if (e.code !== "ENOENT") return null;
  }
  var parts = rel.split("/");
  for (var n = parts.length - 1; n >= 0; n--) {
    var sub = parts.slice(0, n).join("/") || ".";
    var hit = safePath(root, sub);
    if (hit) {
      try {
        if (!fs.statSync(hit).isDirectory()) return null;
      } catch (e) {
        return null;
      }
      return { abs: path.join.apply(path, [hit].concat(parts.slice(n))), exists: false, mkdir: n < parts.length - 1 };
    }
    // A piece that exists but did not resolve reached outside the root.
    try {
      fs.lstatSync(path.join(root, sub));
      return null;
    } catch (e) {
      if (e.code !== "ENOENT") return null;
    }
  }
  return null;
}

// The agent's user directory as a root: its real path when it exists, else
// marked missing so the first save creates it.
function userRoot(claudeDir) {
  try {
    return { root: fs.realpathSync(claudeDir), missing: false };
  } catch (e) {
    return e.code === "ENOENT" ? { root: claudeDir, missing: true } : null;
  }
}

// A listed name with no id: nothing can be requested for it.
function blocked(label, scope, shown, reason) {
  return { id: null, label: label, scope: scope, path: shown, exists: false, accessible: false, writable: false, reason: reason };
}

function fileEntry(id, label, scope, shown, resolved) {
  if (!resolved) return blocked(label, scope, shown, NOT_ACCESSIBLE);
  return {
    id: id, label: label, scope: scope, path: shown, exists: resolved.exists, accessible: true, writable: true,
    abs: resolved.abs, mkdir: resolved.mkdir,
  };
}

function toPosix(rel) {
  return rel.split(path.sep).join("/");
}

// Where an import written `token` points, or null when it cannot name a file
// the caller may reach. A "~/" import needs the owner's home.
function importTarget(token, importerDir, home) {
  if (token.slice(0, 2) === "~/") return home ? path.join(home, token.slice(2)) : null;
  return path.resolve(importerDir, token);
}

// env:
//   cwd           the project directory
//   vendor        the agent id
//   projectFiles  instruction files the agent reads natively (its descriptor)
//   claude        whether Claude-only entries apply
//   user          { home } when the caller owns the user directory, else null
//   userDenied    the caller does not own it (listed as such, never read)
//   readText(abs) the file's text, or null when it is not readable text
//   listDir(abs)  [{ name, isDir }]
//   memoryRoot(folder) the folder whose memory Claude uses when run in `folder`
// Returns entries: { id, label, scope, path, exists, accessible, writable,
// reason?, abs?, mkdir? }. `abs` and `mkdir` stay on the server.
function listInstructionFiles(env) {
  var entries = [];
  var seen = new Set();
  var seeds = [];

  function add(entry) {
    if (entries.length < MAX_LISTED) entries.push(entry);
    else entries.truncated = true;
    if (entry.abs) seen.add(entry.abs);
    return entry;
  }
  function isFull() {
    return entries.length >= MAX_LISTED;
  }

  var projectNames = env.projectFiles.slice();
  if (env.claude) {
    CLAUDE_PROJECT_EXTRAS.forEach(function (name) {
      if (projectNames.indexOf(name) === -1) projectNames.push(name);
    });
  }
  projectNames.forEach(function (name) {
    var e = add(fileEntry("project:" + name, name, "project", name, resolveInRoot(env.cwd, name)));
    if (e.accessible && e.exists && env.claude) seeds.push({ abs: e.abs, depth: 0 });
  });

  var roots = [{ name: "project", root: env.cwd, shown: "" }];
  var uRoot = null;

  if (env.claude && env.user) {
    var claudeDir = path.join(env.user.home, ".claude");
    uRoot = userRoot(claudeDir);
    if (uRoot) {
      var opts = { rootMissing: uRoot.missing };
      var ue = add(fileEntry("user:CLAUDE.md", "CLAUDE.md (your user instructions)", "user", "~/.claude/CLAUDE.md", resolveInRoot(uRoot.root, "CLAUDE.md", opts)));
      if (ue.accessible && ue.exists) seeds.push({ abs: ue.abs, depth: 0 });
      if (!uRoot.missing) roots.push({ name: "user", root: uRoot.root, shown: "~/.claude/" });
      listMemory(env, uRoot, opts, add);
    }
  } else if (env.claude && env.userDenied) {
    add(blocked("CLAUDE.md (user instructions)", "user", "~/.claude/CLAUDE.md", OWNER_ONLY));
    add(blocked("Auto-memory", "memory", "memory/", OWNER_ONLY));
  }

  if (env.claude) {
    if (listImports(env, seeds, roots, seen, add, isFull)) entries.truncated = true;
  }
  return entries;
}

// The memory files in one folder of the user directory. A folder that is not
// there, or that the caller cannot list, has none.
function memoryNames(env, uRoot, memRel) {
  var memDir = uRoot.missing ? null : safePath(uRoot.root, memRel);
  if (!memDir) return [];
  try {
    return env.listDir(memDir).filter(function (it) {
      return !it.isDir && MEMORY_FILE.test(it.name);
    }).map(function (it) { return it.name; });
  } catch (e) {
    return [];
  }
}

// The auto-memory directory of this project, where Claude reads it:
// ~/.claude/projects/<folder name of the repository>/memory.
function listMemory(env, uRoot, opts, add) {
  var here = resolvedCwd(env.cwd);
  var root = resolvedCwd(env.memoryRoot(here));
  var memRel = "projects/" + folderNames(root).written + "/memory";
  var shared = root === here ? "" : " (repository memory, shared by its folders and worktrees)";
  var names = memoryNames(env, uRoot, memRel);
  if (names.indexOf("MEMORY.md") === -1) names.unshift("MEMORY.md");
  names.sort(function (a, b) { return a === "MEMORY.md" ? -1 : b === "MEMORY.md" ? 1 : a < b ? -1 : 1; });
  names.slice(0, MAX_MEMORY_FILES).forEach(function (name) {
    add(fileEntry("memory:" + name, name + shared, "memory", "memory/" + name, resolveInRoot(uRoot.root, memRel + "/" + name, opts)));
  });
  // Files under the name of the registered path are named, and left as they are.
  var oldRel = "projects/" + encodeCwd(env.cwd) + "/memory";
  if (oldRel !== memRel && memoryNames(env, uRoot, oldRel).length) {
    var shown = "~/.claude/" + oldRel;
    add(blocked("Not read by Claude: " + shown, "memory", shown, "Claude does not read memory in this folder. Nothing was changed."));
  }
}

// Breadth-first over the @imports of the files read so far. Stops queueing and
// reading once the list is full, so a wide import fan-out costs a bounded number
// of reads; true when it stopped with files still unread.
function listImports(env, seeds, roots, seen, add, isFull) {
  var home = env.user ? env.user.home : null;
  var unreachable = new Set();
  var queue = seeds.slice();
  var stopped = false;
  while (queue.length) {
    if (isFull()) return true;
    var seed = queue.shift();
    var text = env.readText(seed.abs);
    if (text === null) continue;
    parseImports(text).forEach(function (token) {
      if (isFull()) {
        stopped = true;
        return;
      }
      var target = importTarget(token, path.dirname(seed.abs), home);
      var hit = null;
      for (var i = 0; target && i < roots.length && !hit; i++) {
        var real = safePath(roots[i].root, target);
        var info = real ? resolveInRoot(roots[i].root, toPosix(path.relative(roots[i].root, real))) : null;
        if (info) hit = { root: roots[i], info: info };
      }
      if (!hit) {
        if (!unreachable.has(token)) {
          unreachable.add(token);
          add(blocked(token, "import", token, NOT_ACCESSIBLE));
        }
        return;
      }
      if (seen.has(hit.info.abs)) return;
      var rel = toPosix(path.relative(hit.root.root, hit.info.abs));
      var e = add(fileEntry("import:" + hit.root.name + ":" + rel, token, "import", hit.root.shown + rel, hit.info));
      if (e.accessible && seed.depth < MAX_IMPORT_DEPTH) queue.push({ abs: e.abs, depth: seed.depth + 1 });
    });
  }
  return stopped;
}

module.exports = {
  listInstructionFiles: listInstructionFiles,
  parseImports: parseImports,
  resolveInRoot: resolveInRoot,
  OWNER_ONLY: OWNER_ONLY,
  NOT_ACCESSIBLE: NOT_ACCESSIBLE,
};
