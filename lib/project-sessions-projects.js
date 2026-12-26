var fs = require("fs");
var path = require("path");
var osUsersLib = require("./os-users");
var { tellLater } = require("./file-access-report");
var { createProjectRemovalGate, REFUSAL_TEXT: REMOVAL_REFUSAL_TEXT } = require("./project-removal-gate");
var { REFUSAL_TEXT: SETTINGS_REFUSAL_TEXT } = require("./project-settings-gate");
var { LOOP_NOW_YOURS } = require("./project-loop");

var CREATE_REFUSAL_TEXT = "You do not have permission to create projects";

// One path segment: letters, digits, _ . @ - with no leading dot or dash.
var WORKTREE_DIRNAME_RE = /^[a-zA-Z0-9_@][a-zA-Z0-9_.@-]*$/;

/**
 * Attach project management: directory browsing, add, create, clone and
 * worktree creation, removal, ordering, titles, icons, folders, schedule moves
 * and ownership transfer.
 *
 * ctx fields:
 *   cwd, slug, osUsers, send, sendTo, opts, usersModule, projectAccess,
 *   settingsGate, getScheduleCount, moveScheduleToProject,
 *   moveAllSchedulesToProject, getHubSchedules, broadcastHubSchedules,
 *   onCreateWorktree, IGNORED_DIRS, getProjectOwnerId, setProjectOwnerId
 */
function attachProjectManagement(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var opts = ctx.opts;
  var usersModule = ctx.usersModule;
  var projectAccess = ctx.projectAccess;
  var settingsGate = ctx.settingsGate;
  var getScheduleCount = ctx.getScheduleCount;
  var moveScheduleToProject = ctx.moveScheduleToProject;
  var moveAllSchedulesToProject = ctx.moveAllSchedulesToProject;
  var getHubSchedules = ctx.getHubSchedules;
  var onCreateWorktree = ctx.onCreateWorktree;
  var IGNORED_DIRS = ctx.IGNORED_DIRS;
  var getProjectOwnerId = ctx.getProjectOwnerId;
  var setProjectOwnerId = ctx.setProjectOwnerId;

  // The rule for the slugs remove_project, remove_project_check and moveTasksTo name.
  var removalGate = createProjectRemovalGate({ projectAccess: projectAccess });

  // The slugs of every project in a folder, or none when the server cannot say
  // (the gate then refuses a non-administrator).
  function folderMembers(folderName) {
    if (typeof opts.getFolderProjectSlugs !== "function" || typeof folderName !== "string") return [];
    return opts.getFolderProjectSlugs(folderName);
  }

  // Whether the caller may reach the project a message body names. A project
  // context built without a resolver is the single-user unit harness: it lets
  // through a connection with no user, or an administrator.
  function mayReach(ws, targetSlug) {
    if (typeof targetSlug !== "string" || !targetSlug) return false;
    if (!projectAccess) return !ws._clagenticUser || ws._clagenticUser.role === "admin";
    var principal = projectAccess.principalFor(ws._clagenticUser, projectAccess.authOf(ws));
    if (!principal) return false;
    if (principal.admin) return true;
    return projectAccess.canAccess(principal.id, targetSlug, projectAccess.authOf(ws));
  }

  function mayCreateProjects(ws) {
    return !ws._clagenticUser || !!usersModule.getEffectivePermissions(ws._clagenticUser, osUsers).createProject;
  }

  function parentOwnerId() {
    return getProjectOwnerId ? getProjectOwnerId() : null;
  }

  function userIdOf(ws) {
    return ws._clagenticUser ? ws._clagenticUser.id : null;
  }

  // A move makes the schedules the mover's; in os-users mode that changes whose
  // account they run as, and the mover is told.
  function sayLoopsNowYours(ws, moveResult) {
    if (osUsers && moveResult && moveResult.changedPerson) sendTo(ws, { type: "toast", level: "info", message: LOOP_NOW_YOURS });
  }

  // The answer to add, create and clone, with what there is to say about the
  // project's files.
  function sayAdded(ws, result, fields) {
    tellLater(result, opts.sendToUser, userIdOf(ws), result.slug);
    var reply = Object.assign({ type: "add_project_result", ok: result.ok, slug: result.slug, error: result.error }, fields);
    if (result.fileAccess) reply.fileAccess = result.fileAccess;
    sendTo(ws, reply);
  }

  function handleProjectMessage(ws, msg) {
    if (msg.type === "transfer_project_owner") {
      // Home directory projects: ownership is permanently locked
      if (osUsersLib.isOwnerLockedProject(osUsers, cwd)) {
        sendTo(ws, { type: "error", text: "Cannot transfer ownership of home directory projects." });
        return true;
      }
      var projectOwnerId = getProjectOwnerId();
      var isAdmin = ws._clagenticUser && ws._clagenticUser.role === "admin";
      var isProjectOwner = ws._clagenticUser && projectOwnerId && ws._clagenticUser.id === projectOwnerId;
      if (!ws._clagenticUser || (!isAdmin && !isProjectOwner)) {
        sendTo(ws, { type: "error", text: "Only project owners or admins can transfer ownership." });
        return true;
      }
      var targetUser = msg.userId ? usersModule.findUserById(msg.userId) : null;
      if (!targetUser) {
        sendTo(ws, { type: "error", text: "User not found." });
        return true;
      }
      setProjectOwnerId(targetUser.id);
      // Persist via daemon callback
      var handed = opts.onProjectOwnerChanged && opts.onProjectOwnerChanged(slug, targetUser.id);
      // To the person who made the change alone, before their pages can be
      // closed by the look at rights.
      if (handed && handed.fileAccess) sendTo(ws, { type: "project_file_access", slug: slug, fileAccess: handed.fileAccess });
      tellLater(handed, opts.sendToUser, userIdOf(ws), slug);
      // Before the announcement, which the previous owner may not be sent.
      if (opts.rights) opts.rights.look();
      send({ type: "project_owner_changed", ownerId: targetUser.id, ownerName: targetUser.displayName || targetUser.username });
      return true;
    }

    // --- Browse directories (for add-project autocomplete) ---
    if (msg.type === "browse_dir") {
      var rawPath = (msg.path || "").replace(/^~/, require("./config").REAL_HOME);
      var absTarget = path.resolve(rawPath);
      // Multi-user mode: non-admins can only browse their home directory
      if (osUsers && ws._clagenticUser && ws._clagenticUser.role !== "admin") {
        if (!ws._clagenticUser.linuxUser || !osUsersLib.isInsideOwnHome(absTarget, ws._clagenticUser.linuxUser)) {
          sendTo(ws, { type: "browse_dir_result", path: msg.path, entries: [], error: "Access restricted to your home directory" });
          return true;
        }
      }
      var parentDir, prefix;
      try {
        var stat = fs.statSync(absTarget);
        if (stat.isDirectory()) {
          // Input is an existing directory -- list its children
          parentDir = absTarget;
          prefix = "";
        } else {
          parentDir = path.dirname(absTarget);
          prefix = path.basename(absTarget).toLowerCase();
        }
      } catch (e) {
        // Path doesn't exist -- list parent and filter by typed prefix
        parentDir = path.dirname(absTarget);
        prefix = path.basename(absTarget).toLowerCase();
      }
      try {
        var dirItems = fs.readdirSync(parentDir, { withFileTypes: true });
        var dirEntries = [];
        for (var di = 0; di < dirItems.length; di++) {
          var d = dirItems[di];
          if (!d.isDirectory()) continue;
          if (d.name.charAt(0) === ".") continue;
          if (IGNORED_DIRS.has(d.name)) continue;
          if (prefix && !d.name.toLowerCase().startsWith(prefix)) continue;
          dirEntries.push({ name: d.name, path: path.join(parentDir, d.name) });
        }
        dirEntries.sort(function (a, b) { return a.name.localeCompare(b.name); });
        sendTo(ws, { type: "browse_dir_result", path: msg.path, entries: dirEntries });
      } catch (e) {
        sendTo(ws, { type: "browse_dir_result", path: msg.path, entries: [], error: e.message });
      }
      return true;
    }

    // --- Add, create or clone a project: the createProject permission ---
    if (msg.type === "add_project" || msg.type === "create_project" || msg.type === "clone_project") {
      if (ws._clagenticUser) {
        var cpPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!cpPerms.createProject) {
          sendTo(ws, { type: "add_project_result", ok: false, error: CREATE_REFUSAL_TEXT });
          return true;
        }
      }
    }

    // --- Add project from web UI ---
    if (msg.type === "add_project") {
      var addPath = (msg.path || "").replace(/^~/, require("./config").REAL_HOME);
      var addAbs = path.resolve(addPath);
      // os-users mode: normal users restricted to their own home directory
      if (osUsers && ws._clagenticUser && ws._clagenticUser.role !== "admin") {
        if (!ws._clagenticUser.linuxUser) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "No Linux user assigned" });
          return true;
        }
        if (!osUsersLib.isInsideOwnHome(addAbs, ws._clagenticUser.linuxUser)) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "Path not allowed. You can only add directories under " + osUsersLib.getLinuxUserHome(ws._clagenticUser.linuxUser) });
          return true;
        }
      }
      try {
        var addStat = fs.statSync(addAbs);
        if (!addStat.isDirectory()) {
          sendTo(ws, { type: "add_project_result", ok: false, error: "Not a directory" });
          return true;
        }
      } catch (e) {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Directory not found" });
        return true;
      }
      if (typeof opts.onAddProject === "function") {
        var result = opts.onAddProject(addAbs, ws._clagenticUser);
        sayAdded(ws, result, { existing: result.existing });
      } else {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Create new empty project ---
    if (msg.type === "create_project") {
      var createName = (msg.name || "").trim();
      if (!createName || !/^[a-zA-Z0-9_-]+$/.test(createName)) {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Invalid name. Use only letters, numbers, dashes, and underscores." });
        return true;
      }
      if (typeof opts.onCreateProject === "function") {
        var createResult = opts.onCreateProject(createName, ws._clagenticUser);
        sayAdded(ws, createResult);
      } else {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Clone project from GitHub ---
    if (msg.type === "clone_project") {
      var cloneUrl = (msg.url || "").trim();
      if (!cloneUrl || (!/^https?:\/\//.test(cloneUrl) && !/^git@/.test(cloneUrl))) {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Invalid URL. Use https:// or git@ format." });
        return true;
      }
      sendTo(ws, { type: "clone_project_progress", status: "cloning" });
      if (typeof opts.onCloneProject === "function") {
        opts.onCloneProject(cloneUrl, ws._clagenticUser, function (cloneResult) {
          sayAdded(ws, cloneResult);
        });
      } else {
        sendTo(ws, { type: "add_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Create worktree from web UI ---
    // Gates, in order: the createProject permission (a worktree is a project entry,
    // as for add/create/clone), a valid branch, owner-or-admin of the parent (the
    // worktree is registered under the parent's owner; the project-settings rule),
    // and a dirName that is one path segment. Every refusal echoes the dirName the
    // client sent: the client correlates replies on it.
    if (msg.type === "create_worktree") {
      var wtBranch = (msg.branch || "").trim();
      var wtDirName = (msg.dirName || "").trim() || wtBranch.replace(/\//g, "-");
      if (!mayCreateProjects(ws)) {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: msg.dirName, error: CREATE_REFUSAL_TEXT });
        return true;
      }
      if (!wtBranch || !/^[a-zA-Z0-9_\/.@-]+$/.test(wtBranch)) {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: msg.dirName, error: "Invalid branch name" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, slug, parentOwnerId())) {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: msg.dirName, error: SETTINGS_REFUSAL_TEXT });
        return true;
      }
      if (!WORKTREE_DIRNAME_RE.test(wtDirName) || wtDirName.indexOf("..") !== -1) {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: msg.dirName, error: "Invalid directory name" });
        return true;
      }
      var wtBase = (msg.baseBranch || "").trim() || null;
      if (typeof onCreateWorktree === "function") {
        var wtResult = onCreateWorktree(slug, wtBranch, wtDirName, wtBase, userIdOf(ws));
        sendTo(ws, { type: "create_worktree_result", ok: wtResult.ok, dirName: wtDirName, slug: wtResult.slug, error: wtResult.error });
      } else {
        sendTo(ws, { type: "create_worktree_result", ok: false, dirName: wtDirName, error: "Not supported" });
      }
      return true;
    }

    // --- Pre-check: does the project have tasks/schedules? ---
    if (msg.type === "remove_project_check") {
      var checkSlug = msg.slug;
      if (!checkSlug) {
        sendTo(ws, { type: "remove_project_check_result", slug: checkSlug, name: msg.name || checkSlug, count: 0 });
        return true;
      }
      // The answer carries a schedule count and a name, so a caller who may not
      // remove the project is told only that the request is refused.
      if (removalGate.refuse(ws, msg.type, checkSlug)) {
        sendTo(ws, { type: "error", text: REMOVAL_REFUSAL_TEXT });
        return true;
      }
      var schedCount = getScheduleCount(checkSlug);
      var checked = { type: "remove_project_check_result", slug: checkSlug, name: msg.name || checkSlug, count: schedCount };
      var stillOpen = opts.onGetProjectKeptAccess && opts.onGetProjectKeptAccess(checkSlug);
      if (stillOpen) checked.stillOpen = stillOpen;
      sendTo(ws, checked);
      return true;
    }

    // --- Remove project from web UI ---
    if (msg.type === "remove_project") {
      if (ws._clagenticUser) {
        var dpPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!dpPerms.deleteProject) {
          sendTo(ws, { type: "remove_project_result", ok: false, error: "You do not have permission to delete projects" });
          return true;
        }
      }
      var removeSlug = msg.slug;
      if (!removeSlug) {
        sendTo(ws, { type: "remove_project_result", ok: false, error: "Missing slug" });
        return true;
      }
      // Both slugs come from the message body: the project removed and the
      // project that receives its tasks are judged before anything changes.
      if (removalGate.refuse(ws, msg.type, removeSlug, msg.moveTasksTo)) {
        sendTo(ws, { type: "remove_project_result", ok: false, error: REMOVAL_REFUSAL_TEXT });
        return true;
      }
      // If client chose to move tasks to another project before removing
      if (msg.moveTasksTo) {
        var movedAll = moveAllSchedulesToProject(removeSlug, msg.moveTasksTo, userIdOf(ws));
        if (movedAll && !movedAll.ok) {
          sendTo(ws, { type: "remove_project_result", ok: false, error: movedAll.error });
          return true;
        }
        sayLoopsNowYours(ws, movedAll);
      }
      if (typeof opts.onRemoveProject === "function") {
        // onRemoveProject is synchronous (git worktree remove runs via
        // execFileSync) — call it first and forward its actual result.
        // Previously this sent {ok:true} unconditionally before calling
        // onRemoveProject, so a real failure (e.g. dirty/locked worktree
        // returned by removeWorktree) was silently discarded: the client
        // was told removal succeeded while the worktree stayed on disk
        // (lr-fc2818).
        var removeResult = opts.onRemoveProject(removeSlug, userIdOf(ws)) || {};
        sendTo(ws, { type: "remove_project_result", ok: removeResult.ok !== false, slug: removeSlug, error: removeResult.error });
      } else {
        sendTo(ws, { type: "remove_project_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Move a single schedule to another project ---
    if (msg.type === "schedule_move") {
      if (ws._clagenticUser) {
        var schMovePerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!schMovePerms.scheduledTasks) {
          sendTo(ws, { type: "error", text: "Scheduled tasks access is not permitted" });
          return true;
        }
      }
      // fromSlug and toSlug come from the message body; the connection's own
      // access check does not cover them.
      if (!mayReach(ws, msg.fromSlug) || !mayReach(ws, msg.toSlug)) {
        console.warn("[project-sessions-projects] refused schedule_move: caller cannot reach both projects");
        sendTo(ws, { type: "schedule_move_result", ok: false, error: "Project not found or access denied" });
        return true;
      }
      var moveResult = moveScheduleToProject(msg.recordId, msg.fromSlug, msg.toSlug, userIdOf(ws));
      sayLoopsNowYours(ws, moveResult);
      if (moveResult.ok) {
        // Re-broadcast updated records to this project's clients
        if (typeof ctx.broadcastHubSchedules === "function") ctx.broadcastHubSchedules();
        else send({ type: "loop_registry_updated", records: getHubSchedules(null) });
      }
      sendTo(ws, { type: "schedule_move_result", ok: moveResult.ok, error: moveResult.error });
      return true;
    }

    // --- Reorder projects ---
    if (msg.type === "reorder_projects") {
      var slugs = msg.slugs;
      if (!Array.isArray(slugs) || slugs.length === 0) {
        sendTo(ws, { type: "reorder_projects_result", ok: false, error: "Missing slugs" });
        return true;
      }
      if (typeof opts.onReorderProjects === "function") {
        var reorderResult = opts.onReorderProjects(slugs);
        sendTo(ws, { type: "reorder_projects_result", ok: reorderResult.ok, error: reorderResult.error });
      } else {
        sendTo(ws, { type: "reorder_projects_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project title (rename) ---
    if (msg.type === "set_project_title") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_title_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectTitle === "function") {
        var titleResult = opts.onSetProjectTitle(msg.slug, msg.title || null);
        sendTo(ws, { type: "set_project_title_result", ok: titleResult.ok, slug: msg.slug, error: titleResult.error });
      } else {
        sendTo(ws, { type: "set_project_title_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project icon (emoji) ---
    if (msg.type === "set_project_icon") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_icon_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectIcon === "function") {
        var iconResult = opts.onSetProjectIcon(msg.slug, msg.icon || null);
        sendTo(ws, { type: "set_project_icon_result", ok: iconResult.ok, slug: msg.slug, error: iconResult.error });
      } else {
        sendTo(ws, { type: "set_project_icon_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project preferred agent ---
    if (msg.type === "set_project_preferred_agent") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_preferred_agent_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectPreferredAgent === "function") {
        // agent is null to clear, or { name, kind, pluginName } to set
        var agentVal = msg.agent || null;
        var paResult = opts.onSetProjectPreferredAgent(msg.slug, agentVal);
        sendTo(ws, { type: "set_project_preferred_agent_result", ok: paResult.ok, slug: msg.slug, error: paResult.error });
      } else {
        sendTo(ws, { type: "set_project_preferred_agent_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set project folder ---
    if (msg.type === "set_project_folder") {
      if (!msg.slug) {
        sendTo(ws, { type: "set_project_folder_result", ok: false, error: "Missing slug" });
        return true;
      }
      if (settingsGate.refuse(ws, msg.type, msg.slug)) return true;
      if (typeof opts.onSetProjectFolder === "function") {
        var folderResult = opts.onSetProjectFolder(msg.slug, msg.folderName || null);
        sendTo(ws, { type: "set_project_folder_result", ok: folderResult.ok, slug: msg.slug, error: folderResult.error });
      } else {
        sendTo(ws, { type: "set_project_folder_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Rename project folder ---
    if (msg.type === "rename_project_folder") {
      if (!msg.oldName || !msg.newName) {
        sendTo(ws, { type: "rename_project_folder_result", ok: false, error: "Missing oldName or newName" });
        return true;
      }
      if (settingsGate.refuseFolder(ws, msg.type, msg.oldName, folderMembers(msg.oldName))) return true;
      if (typeof opts.onRenameProjectFolder === "function") {
        var renameResult = opts.onRenameProjectFolder(msg.oldName, msg.newName);
        sendTo(ws, { type: "rename_project_folder_result", ok: renameResult.ok, error: renameResult.error });
      } else {
        sendTo(ws, { type: "rename_project_folder_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Set folder icon ---
    if (msg.type === "set_folder_icon") {
      if (!msg.folderName) {
        sendTo(ws, { type: "set_folder_icon_result", ok: false, error: "Missing folderName" });
        return true;
      }
      if (settingsGate.refuseFolder(ws, msg.type, msg.folderName, folderMembers(msg.folderName))) return true;
      if (typeof opts.onSetFolderIcon === "function") {
        var fIconResult = opts.onSetFolderIcon(msg.folderName, msg.icon || null);
        sendTo(ws, { type: "set_folder_icon_result", ok: fIconResult.ok, error: fIconResult.error });
      } else {
        sendTo(ws, { type: "set_folder_icon_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    // --- Rename a custom-icon upload (lr-d1d9) ---
    // Auth parity with the picker's POST/DELETE /api/custom-emoji HTTP routes:
    // no admin gate, no ownership model. Every WS connection reaching this
    // handler already passed the upgrade-time isRequestAuthed() check in
    // server.js, so no additional per-message auth check is needed here —
    // same posture as the neighboring set_project_icon / set_folder_icon ops.
    if (msg.type === "rename_custom_icon") {
      if (!msg.oldSlug || !msg.newSlug) {
        sendTo(ws, { type: "rename_custom_icon_result", ok: false, error: "Missing oldSlug or newSlug" });
        return true;
      }
      if (typeof opts.onRenameCustomIcon === "function") {
        var renameIconResult = opts.onRenameCustomIcon(msg.oldSlug, msg.newSlug);
        sendTo(ws, {
          type: "rename_custom_icon_result",
          ok: renameIconResult.ok,
          oldSlug: msg.oldSlug,
          newSlug: renameIconResult.slug || msg.newSlug,
          error: renameIconResult.error,
        });
      } else {
        sendTo(ws, { type: "rename_custom_icon_result", ok: false, error: "Not supported" });
      }
      return true;
    }

    return false;
  }

  return { handleProjectMessage: handleProjectMessage };
}

module.exports = { attachProjectManagement: attachProjectManagement };
