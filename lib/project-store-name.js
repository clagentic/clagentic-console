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

// The projects that are there now: the config's, and the running worktrees.
function herePaths(cfg, relay) {
  return ((cfg && cfg.projects) || []).concat(relay.getProjects()).map(function (p) { return p.path; });
}

/** The refusal when another path of a project that is there has the name, else null. */
function nameRefusal(cwd, cfg, relay) {
  var here = herePaths(cfg, relay);
  if (here.indexOf(cwd) !== -1) return null;
  var name = storedName(cwd);
  return here.some(function (p) { return storedName(p) === name; }) ? TAKEN : null;
}

// Whether a session stored under the name is not `ownerId`'s own. One without an
// owner, or with an unreadable first line, is nobody's own.
function othersStored(cwd, ownerId) {
  var base = path.join(config.CONFIG_DIR, "sessions");
  var dir = path.join(base, utils.resolveEncodedDir(base, cwd));
  var files;
  try { files = fs.readdirSync(dir); } catch (e) { if (e.code === "ENOENT") return false; throw e; }
  return files.some(function (file) {
    if (!file.endsWith(".jsonl")) return false;
    try {
      var meta = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8").split("\n", 1)[0]);
      return !meta.ownerId || meta.ownerId !== ownerId;
    } catch (e) {
      return true;
    }
  });
}

/**
 * Why `cwd` may not become a project, or null. `person` is who asks, or null for
 * the command line.
 */
function refusal(cwd, cfg, relay, person) {
  if (herePaths(cfg, relay).indexOf(cwd) !== -1) return null;
  var taken = nameRefusal(cwd, cfg, relay);
  if (taken) return taken;
  if (!users.isMultiUser() || users.getAllUsers().length < 2 || !othersStored(cwd, person && person.id)) return null;
  if (person && person.role !== "admin") return TAKEN + " An administrator can add it.";
  console.log("[project] " + cwd + " holds sessions of an earlier project; they appear in it.");
  return null;
}

module.exports = { nameRefusal: nameRefusal, refusal: refusal };
