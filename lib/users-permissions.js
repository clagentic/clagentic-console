// --- Per-user RBAC permissions (default values for regular users) ---
var DEFAULT_PERMISSIONS = {
  terminal: false,
  fileBrowser: true,
  createProject: true,
  deleteProject: false,
  skills: true,
  sessionDelete: false,
  scheduledTasks: false,
  projectSettings: false,
};

var ALL_PERMISSIONS = {
  terminal: true,
  fileBrowser: true,
  createProject: true,
  deleteProject: true,
  skills: true,
  sessionDelete: true,
  scheduledTasks: true,
  projectSettings: true,
};

function attachPermissions(deps) {
  var loadUsers = deps.loadUsers;
  var saveUsers = deps.saveUsers;
  var findUserById = deps.findUserById;

  // False for a user who has every permission whatever is stored: an
  // administrator, and in os-users mode a person with a Linux account (the OS
  // handles isolation).
  function storedPermissionsApply(user, osUsersMode) {
    if (osUsersMode && user && user.linuxUser) return false;
    return !(user && user.role === "admin");
  }

  function getEffectivePermissions(user, osUsersMode) {
    if (!storedPermissionsApply(user, osUsersMode)) return ALL_PERMISSIONS;
    // Merge stored permissions with defaults (handles missing keys for forward-compat)
    var stored = (user && user.permissions) || {};
    var result = {};
    var keys = Object.keys(DEFAULT_PERMISSIONS);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      result[k] = stored[k] !== undefined ? stored[k] : DEFAULT_PERMISSIONS[k];
    }
    return result;
  }

  function updateUserPermissions(userId, permissions) {
    var data = loadUsers();
    for (var i = 0; i < data.users.length; i++) {
      if (data.users[i].id === userId) {
        // Validate: only allow known permission keys with boolean values
        var clean = {};
        var keys = Object.keys(DEFAULT_PERMISSIONS);
        for (var j = 0; j < keys.length; j++) {
          var k = keys[j];
          clean[k] = permissions[k] === true;
        }
        data.users[i].permissions = clean;
        saveUsers(data);
        return { ok: true, permissions: clean };
      }
    }
    return { error: "User not found" };
  }

  // --- Project access helpers ---

  // knownUser, when the caller has just read the store, saves reading it again.
  function canAccessProject(userId, project, knownUser) {
    if (!project) return false;
    // Only an explicit "public" opens a project to every authenticated user.
    // A record with no (or an unrecognised) visibility is treated as private
    // so a missing field can never widen access.
    if (project.visibility === "public") return true;
    // Owner always has access to their own project
    if (project.ownerId && project.ownerId === userId) return true;
    // Private project -- check allowedUsers
    var allowed = project.allowedUsers || [];
    if (allowed.indexOf(userId) >= 0) return true;
    // Admin always has access. Checked last: it reads the user store, and
    // this runs for every message a connection sends.
    var user = knownUser || findUserById(userId);
    return !!(user && user.role === "admin");
  }

  function getAccessibleProjects(userId, projects) {
    if (!projects) return [];
    return projects.filter(function (p) {
      return canAccessProject(userId, p);
    });
  }

  // --- Session visibility helpers ---

  function canAccessSession(userId, session, project) {
    // Must have project access first
    if (!canAccessProject(userId, project)) return false;
    // Sessions without ownerId are legacy -- only admin can see them
    if (!session.ownerId) {
      var user = findUserById(userId);
      return !!(user && user.role === "admin");
    }
    // Owner can always see their own sessions
    if (session.ownerId === userId) return true;
    // Shared sessions are visible to all project members (default)
    if (!session.sessionVisibility || session.sessionVisibility === "shared") return true;
    // Private sessions are only visible to the owner
    return false;
  }

  return {
    storedPermissionsApply: storedPermissionsApply,
    getEffectivePermissions: getEffectivePermissions,
    updateUserPermissions: updateUserPermissions,
    canAccessProject: canAccessProject,
    getAccessibleProjects: getAccessibleProjects,
    canAccessSession: canAccessSession,
  };
}

module.exports = {
  DEFAULT_PERMISSIONS: DEFAULT_PERMISSIONS,
  ALL_PERMISSIONS: ALL_PERMISSIONS,
  attachPermissions: attachPermissions,
};
