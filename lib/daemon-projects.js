/**
 * Daemon project helpers -- Worktree tracking, project filtering, config handlers.
 *
 * Extracted from daemon.js to keep module sizes manageable.
 */

var fs = require("fs");
var { scanWorktrees, isWorktree } = require("./worktree");
var storeName = require("./project-store-name");

var logged = new Set(); // named in the log once, not at every search

function logOnce(line) {
  if (!logged.has(line)) console.warn(line);
  logged.add(line);
}

// One that cannot be registered (a path too long for its stored name) is left
// out and everything else goes on. A project in the config stays there.
function registers(dir, add) {
  try { add(); return true; } catch (e) {
    logOnce("[daemon] Left out " + dir + ", it cannot be registered: " + e.message);
    return false;
  }
}

// --- Worktree tracking state ---
var worktreeRegistry = Object.create(null); // parentSlug -> [wtSlug, ...]
var worktreeTimers = Object.create(null); // parentSlug -> intervalId
var worktreeScanning = Object.create(null); // parentSlug -> boolean (mutex)
// Set when shutdown begins and never cleared: a rescan that fires from then on
// would re-add worktrees (and create adapters for them) to projects that were
// just destroyed, inside the shutdown's force-exit window.
var rescansStopped = false;
var worktreesSkipped = Object.create(null); // parentSlug -> paths left out by the last scan

// In os-users mode a worktree outside its project's folder is not made a
// project, so no session, file request or access grant is made for it. It is
// logged when it is first left out.
function worktreesToRegister(parentSlug, worktrees, config) {
  if (!config || !config.osUsers) return worktrees;
  var before = worktreesSkipped[parentSlug] || new Set();
  var skipped = new Set();
  var registered = worktreeRegistry[parentSlug] || [];
  var kept = worktrees.filter(function (wt) {
    // For the moment: a project made of it stays, and none is made.
    if (wt.unreadable) return registered.indexOf(parentSlug + "--" + wt.dirName) !== -1;
    if (wt.accessible !== false) return true;
    if (!before.has(wt.path)) console.log("[daemon] Skipped worktree outside the project folder:", wt.path);
    skipped.add(wt.path);
    return false;
  });
  worktreesSkipped[parentSlug] = skipped;
  return kept;
}

/**
 * Stop every worktree rescan timer and make any rescan or registration that
 * still arrives a no-op. Shutdown calls this before it destroys the projects.
 */
function stopWorktreeRescans() {
  rescansStopped = true;
  Object.keys(worktreeTimers).forEach(function (parentSlug) {
    clearInterval(worktreeTimers[parentSlug]);
    delete worktreeTimers[parentSlug];
  });
}

function isWorktreeSlug(slug) {
  return slug.indexOf("--") !== -1;
}

// Nobody is behind a found worktree, so only its name keeps it out. Stored
// sessions that are not the parent owner's are named in the log.
// An error here, such as a user file that cannot be read, leaves the worktree
// out until a later search.
function mayRegister(relay, wtPath, parentSlug, config) {
  var refused;
  try {
    var ownerId = config && getProjectAccessRecord(config, parentSlug).ownerId;
    refused = storeName.refusal(wtPath, config, relay, { id: ownerId, role: "admin" });
  } catch (e) {
    refused = "it could not be checked: " + e.message;
  }
  if (refused) logOnce("[daemon] Left out worktree " + wtPath + ": " + refused);
  return !refused;
}

/**
 * Scan a parent project for worktrees and register them with the relay server.
 * @param {object} relay - the relay server instance (has addProject, removeProject, etc.)
 * @param {string} parentPath - absolute path to parent project
 * @param {string} parentSlug - slug of parent project
 * @param {string} parentIcon - icon of parent project
 * @param {string} parentOwnerId - owner user ID
 * @param {object} [config] - daemon config; its osUsers is read each time a scan runs
 */
function scanAndRegisterWorktrees(relay, parentPath, parentSlug, parentIcon, parentOwnerId, config) {
  if (rescansStopped) return;
  // Nobody asks for this search, so in os-users mode it reads as the
  // repository's owner.
  var gitOpts = { osUsers: !!(config && config.osUsers), asOwner: true };
  var worktrees = scanWorktrees(parentPath, gitOpts);
  if (worktrees && worktrees.length === 0) return;
  var own = worktrees ? isWorktree(parentPath, gitOpts) : null;
  if (own) return clearInterval(worktreeTimers[parentSlug]);
  var asked = own === false;
  if (asked && !worktreeRegistry[parentSlug]) worktreeRegistry[parentSlug] = [];
  // The timer below starts even when all are left out here: the next one may
  // be inside.
  var usable = asked ? worktreesToRegister(parentSlug, worktrees, config) : [];
  for (var i = 0; i < usable.length; i++) {
    var wt = usable[i];
    var wtSlug = parentSlug + "--" + wt.dirName;
    var alreadyRegistered = false;
    for (var j = 0; j < worktreeRegistry[parentSlug].length; j++) {
      if (worktreeRegistry[parentSlug][j] === wtSlug) { alreadyRegistered = true; break; }
    }
    if (alreadyRegistered || !mayRegister(relay, wt.path, parentSlug, config)) continue;
    var wtMeta = { parentSlug: parentSlug, branch: wt.branch || wt.dirName, accessible: wt.accessible };
    if (!registers(wt.path, function () { relay.addProject(wt.path, wtSlug, wt.branch || wt.dirName, parentIcon, parentOwnerId, wtMeta); })) continue;
    worktreeRegistry[parentSlug].push(wtSlug);
    console.log("[daemon] Registered worktree:", wtSlug, "->", wt.path, wt.accessible ? "(accessible)" : "(inaccessible)");
  }
  if (!worktreeTimers[parentSlug]) {
    worktreeTimers[parentSlug] = setInterval(function () {
      // Until the first search is complete, it is made again from the start.
      (worktreeRegistry[parentSlug] ? rescanWorktrees : scanAndRegisterWorktrees)(relay, parentPath, parentSlug, parentIcon, parentOwnerId, config);
    }, 10000);
  }
}

/**
 * Rescan worktrees for a parent project, adding new and removing stale ones.
 * @param {object} relay - the relay server instance
 * @param {string} parentPath - absolute path to parent project
 * @param {string} parentSlug - slug of parent project
 * @param {string} parentIcon - icon of parent project
 * @param {string} parentOwnerId - owner user ID
 * @param {object} [config] - daemon config; its osUsers is read each time a scan runs
 */
function rescanWorktrees(relay, parentPath, parentSlug, parentIcon, parentOwnerId, config) {
  if (rescansStopped) return;
  if (worktreeScanning[parentSlug]) return;
  worktreeScanning[parentSlug] = true;
  try {
    // A registered worktree that is no longer usable is removed below; a
    // search that could not be made removes none.
    var scanned = scanWorktrees(parentPath, { osUsers: !!(config && config.osUsers), asOwner: true });
    if (!scanned) return;
    var discovered = worktreesToRegister(parentSlug, scanned, config);
    var changed = false;
    var existingSlugs = worktreeRegistry[parentSlug] || [];
    var discoveredNames = Object.create(null);
    for (var i = 0; i < discovered.length; i++) {
      discoveredNames[discovered[i].dirName] = discovered[i];
    }
    for (var di = 0; di < discovered.length; di++) {
      var wt = discovered[di];
      var wtSlug = parentSlug + "--" + wt.dirName;
      var found = false;
      for (var ei = 0; ei < existingSlugs.length; ei++) {
        if (existingSlugs[ei] === wtSlug) { found = true; break; }
      }
      if (!found && mayRegister(relay, wt.path, parentSlug, config)) {
        var wtMeta = { parentSlug: parentSlug, branch: wt.branch || wt.dirName, accessible: wt.accessible };
        if (!registers(wt.path, function () { relay.addProject(wt.path, wtSlug, wt.branch || wt.dirName, parentIcon, parentOwnerId, wtMeta); })) continue;
        if (!worktreeRegistry[parentSlug]) worktreeRegistry[parentSlug] = [];
        worktreeRegistry[parentSlug].push(wtSlug);
        console.log("[daemon] Rescan: added worktree:", wtSlug);
        changed = true;
      }
    }
    for (var si = existingSlugs.length - 1; si >= 0; si--) {
      var sSlug = existingSlugs[si];
      var dirName = sSlug.split("--").slice(1).join("--");
      if (!discoveredNames[dirName]) {
        relay.removeProject(sSlug);
        existingSlugs.splice(si, 1);
        console.log("[daemon] Rescan: removed stale worktree:", sSlug);
        changed = true;
      }
    }
    if (changed) {
      relay.broadcastAll({
        type: "projects_updated",
        projects: relay.getProjects(),
        projectCount: relay.getProjects().length,
      });
    }
  } catch (e) {
    console.warn("[daemon] Worktree search failed for " + parentSlug + ": " + e.message);
  } finally {
    worktreeScanning[parentSlug] = false;
  }
}

function cleanupWorktreesForParent(relay, parentSlug) {
  var wtSlugs = worktreeRegistry[parentSlug] || [];
  for (var i = 0; i < wtSlugs.length; i++) {
    relay.removeProject(wtSlugs[i]);
    console.log("[daemon] Cascade removed worktree:", wtSlugs[i]);
  }
  delete worktreeRegistry[parentSlug];
  delete worktreesSkipped[parentSlug];
  if (worktreeTimers[parentSlug]) {
    clearInterval(worktreeTimers[parentSlug]);
    delete worktreeTimers[parentSlug];
  }
}

/**
 * Filter removed projects by userId and existence.
 * @param {object} config - daemon config with removedProjects array
 * @param {string|null} userId - user ID to filter by (null for single-user mode)
 */
function getFilteredRemovedProjects(config, userId) {
  if (!config.removedProjects || config.removedProjects.length === 0) return [];
  return config.removedProjects.filter(function (rp) {
    if (userId && rp.userId && rp.userId !== userId) return false;
    if (!userId && rp.userId) return false;
    return fs.existsSync(rp.path);
  });
}

/**
 * The parent project's slug for a registered worktree slug, or null when the
 * slug is not a registered worktree. Worktrees inherit their parent's access.
 */
function getWorktreeParent(wtSlug) {
  var parents = Object.keys(worktreeRegistry);
  for (var i = 0; i < parents.length; i++) {
    if (worktreeRegistry[parents[i]].indexOf(wtSlug) !== -1) return parents[i];
  }
  return null;
}

/**
 * The access record for a project slug, as lib/server.js's access checks read
 * it: { slug, visibility, allowedUsers, ownerId }, or { error } when no
 * project has that slug. A worktree is not in config.projects, so it carries
 * its parent's record (a registered worktree whose parent is gone has none).
 * A project with no stored visibility is private in os-users mode and public
 * otherwise; lib/users-permissions.js treats anything not "public" as private.
 */
function getProjectAccessRecord(config, slug) {
  var accessSlug = getWorktreeParent(slug) || slug;
  var projects = config.projects || [];
  for (var i = 0; i < projects.length; i++) {
    if (projects[i].slug === accessSlug) {
      return {
        slug: slug,
        visibility: projects[i].visibility || (config.osUsers ? "private" : "public"),
        allowedUsers: projects[i].allowedUsers || [],
        ownerId: projects[i].ownerId || null,
      };
    }
  }
  return { error: "Project not found" };
}

/**
 * Register a worktree slug under a parent slug.
 * Used by daemon.js when creating worktrees directly.
 */
function registerWorktreeSlug(parentSlug, wtSlug) {
  if (!worktreeRegistry[parentSlug]) worktreeRegistry[parentSlug] = [];
  worktreeRegistry[parentSlug].push(wtSlug);
}

/**
 * Unregister a worktree slug from its parent.
 * Used by daemon.js when removing worktree projects directly.
 */
function unregisterWorktreeSlug(parentSlug, wtSlug) {
  if (worktreeRegistry[parentSlug]) {
    worktreeRegistry[parentSlug] = worktreeRegistry[parentSlug].filter(function (s) { return s !== wtSlug; });
  }
}

module.exports = {
  isWorktreeSlug: isWorktreeSlug,
  scanAndRegisterWorktrees: scanAndRegisterWorktrees,
  rescanWorktrees: rescanWorktrees,
  stopWorktreeRescans: stopWorktreeRescans,
  registers: registers,
  cleanupWorktreesForParent: cleanupWorktreesForParent,
  getFilteredRemovedProjects: getFilteredRemovedProjects,
  registerWorktreeSlug: registerWorktreeSlug,
  unregisterWorktreeSlug: unregisterWorktreeSlug,
  getWorktreeParent: getWorktreeParent,
  getProjectAccessRecord: getProjectAccessRecord,
};
