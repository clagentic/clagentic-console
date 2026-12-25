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

// Refused for a path that a project that is there has the name of. There now:
// the config's projects and the running worktrees.
function nameRefusal(cwd, cfg, relay) {
  var here = ((cfg && cfg.projects) || []).concat(relay.getProjects()).map(function (p) { return p.path; });
  if (here.indexOf(cwd) !== -1) return null;
  var name = storedName(cwd);
  return here.some(function (p) { return storedName(p) === name; }) ? TAKEN : null;
}

// Whether a session stored under the name is not `ownerId`'s own. One without an
// owner, with an unreadable first line or in a folder that cannot be listed is
// nobody's own.
function othersStored(cwd, ownerId) {
  var base = path.join(config.CONFIG_DIR, "sessions");
  var dir = path.join(base, utils.resolveEncodedDir(base, cwd));
  var files;
  try { files = fs.readdirSync(dir); } catch (e) { return e.code !== "ENOENT"; }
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
  if (((cfg && cfg.projects) || []).some(function (p) { return p.path === cwd; })) return null;
  var taken = nameRefusal(cwd, cfg, relay);
  if (taken) return taken;
  if (!users.isMultiUser() || users.getAllUsers().length < 2) return null;
  var ordinary = person && person.role !== "admin";
  var running = relay.getProjects().find(function (p) { return p.path === cwd; });
  if (running) {
    // A running worktree goes with the project it belongs to. Required here
    // because daemon-projects requires this module.
    if (!ordinary || require("./daemon-projects").getProjectAccessRecord(cfg, running.slug).ownerId === person.id) return null;
  } else if (!othersStored(cwd, person && person.id)) {
    return null;
  } else if (!ordinary) {
    console.log("[project] " + cwd + " holds sessions of an earlier project or of other people; they appear in it.");
    return null;
  }
  return TAKEN + " An administrator can add it.";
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

module.exports = { nameRefusal: nameRefusal, refusal: refusal, logSharedNames: logSharedNames };
