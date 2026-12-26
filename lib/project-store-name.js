// Why a path may not become a project. What is stored for a project is named
// after its path (encodeCwd), and two paths can give one name.

var fs = require("fs");
var path = require("path");
var utils = require("./utils");
var users = require("./users");
var config = require("./config");

var TAKEN = "That name is too close to one that is already in use. Choose another one.";

// macOS and Windows do not tell upper and lower case apart in a file name.
function storedName(p) {
  var name = utils.encodeCwd(p);
  return process.platform === "darwin" || process.platform === "win32" ? name.toLowerCase() : name;
}

// There now: the config's projects and the running worktrees. Git writes a path
// its own way on some systems, so paths are compared resolved.
function pathsThere(cfg, relay) {
  return ((cfg && cfg.projects) || []).concat(relay.getProjects()).map(function (p) { return path.resolve(p.path); });
}

function isProject(cwd, cfg, relay) {
  return pathsThere(cfg, relay).indexOf(path.resolve(cwd)) !== -1;
}

function nameRefusal(cwd, cfg, relay) {
  if (isProject(cwd, cfg, relay)) return null;
  var here = pathsThere(cfg, relay);
  var name = storedName(path.resolve(cwd));
  return here.some(function (p) { return storedName(p) === name; }) ? TAKEN : null;
}

// A session file's first line: 64 KB of it, up to 1 MB when it has not ended.
function firstLine(file) {
  var fd = fs.openSync(file, "r");
  try {
    for (var size of [65536, 1048576]) {
      var buf = Buffer.allocUnsafe(size);
      var text = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, size, 0));
      if (text.indexOf("\n") !== -1 || fs.fstatSync(fd).size <= size) return text.split("\n", 1)[0];
    }
    throw new Error("no end of line");
  } finally { fs.closeSync(fd); }
}

// Whether a stored session is not `ownerId`'s own. Without an owner, unreadable
// or in a folder that cannot be listed, it is nobody's own.
function othersStored(cwd, ownerId) {
  var base = path.join(config.CONFIG_DIR, "sessions");
  var dir = path.join(base, utils.resolveEncodedDir(base, cwd));
  var files;
  try { files = fs.readdirSync(dir); } catch (e) { return e.code !== "ENOENT"; }
  return files.some(function (file) {
    if (!file.endsWith(".jsonl")) return false;
    try {
      var meta = JSON.parse(firstLine(path.join(dir, file)));
      return !meta.ownerId || meta.ownerId !== ownerId;
    } catch (e) {
      return true;
    }
  });
}

/** Why `cwd` may not become a project, or null. `person` null: the command line. */
function refusal(cwd, cfg, relay, person) {
  var at = path.resolve(cwd);
  if (((cfg && cfg.projects) || []).some(function (p) { return path.resolve(p.path) === at; })) return null;
  var taken = nameRefusal(cwd, cfg, relay);
  if (taken) return taken;
  if (!users.isMultiUser() || users.getAllUsers().length < 2) return null;
  var ordinary = person && person.role !== "admin";
  var running = relay.getProjects().find(function (p) { return path.resolve(p.path) === at; });
  // A running worktree goes with its project. Required here: daemon-projects requires this module.
  var mayAdd = running ? !ordinary || require("./daemon-projects").getProjectAccessRecord(cfg, running.slug).ownerId === person.id
    : !othersStored(cwd, person && person.id);
  if (mayAdd) return null;
  if (ordinary) return TAKEN + " An administrator can add it.";
  console.log("[project] " + cwd + " holds sessions of an earlier project or of other people; they appear in it.");
  return null;
}

/** Names in the log each pair of projects that share a stored name. */
function logSharedNames(projects) {
  projects.forEach(function (a, i) {
    projects.slice(i + 1).forEach(function (b) {
      if (a.path === b.path || storedName(a.path) !== storedName(b.path)) return;
      console.warn("[daemon] Two projects share one stored name: " + a.path + " and " + b.path);
    });
  });
}

module.exports = { TAKEN: TAKEN, isProject: isProject, nameRefusal: nameRefusal, refusal: refusal, logSharedNames: logSharedNames };
