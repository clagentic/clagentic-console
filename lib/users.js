var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var execFileSync = require("child_process").execFileSync;
var { CONFIG_DIR } = require("./config");
var { DEFAULT_AVATAR_COLOR } = require("./default-avatar-color");
var { attachAuth } = require("./users-auth");
var { DEFAULT_PERMISSIONS, ALL_PERMISSIONS, attachPermissions } = require("./users-permissions");
var { attachPreferences } = require("./users-preferences");
var signinPolicy = require("./external-signin/policy");

var USERS_FILE = path.join(CONFIG_DIR, "users.json");

// --- Default data ---

function defaultData() {
  return {
    multiUser: true,
    setupCode: null,
    users: [],
    invites: [],
    smtp: null,
  };
}

// --- Load / Save ---

function loadUsers() {
  // Synchronous shim: read from disk directly so existing sync callers keep working.
  // store.js is async-first; we fall back to synchronous fs here because the
  // entire users.js call graph is synchronous and converting all ~79 call sites
  // is a follow-up task (TODO(lr-b372): convert users.js callers to async).
  var raw;
  try {
    raw = fs.readFileSync(USERS_FILE, "utf8");
  } catch (e) {
    // ENOENT is the only case that legitimately means "no users yet" --
    // every other read failure (EACCES, transient I/O error under
    // contention, etc.) must not silently masquerade as an empty user set.
    if (e && e.code === "ENOENT") return defaultData();
    throw e;
  }
  // A parse failure on an existing file means the file is corrupt, not
  // absent. Swallowing this here previously caused findUserById() to return
  // null for every user (lr-ae85d5), surfacing downstream as a confusing
  // "ownerId is null" failure instead of a loud, diagnosable error.
  var data = JSON.parse(raw);
  // Ensure all required fields exist
  if (!data.users) data.users = [];
  if (!data.invites) data.invites = [];
  if (data.multiUser === undefined) data.multiUser = true;
  if (data.setupCode === undefined) data.setupCode = null;
  if (data.smtp === undefined) data.smtp = null;
  return data;
}

// For a caller to whom "no such user" ends something: a file that is missing,
// cannot be read, does not parse or holds no list of users throws here instead
// of reading as empty.
function readStoredUsers() {
  var data = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  if (!data || !Array.isArray(data.users)) throw new Error("the user file holds no list of users");
  return data;
}

function saveUsers(data) {
  // The only write path for users.json: synchronous and atomic, so callers can
  // immediately read back the saved state (e.g. findUserById after createUser
  // during /auth/setup). A second, queued writer sharing the temp file name
  // let a later rename put an older save back over a newer one.
  var tmpPath = USERS_FILE + ".tmp." + process.pid;
  try {
    fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true, mode: 0o700 });
    // An earlier temp file keeps its old mode when rewritten, so remove it first.
    fs.rmSync(tmpPath, { force: true });
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, USERS_FILE);
  } catch (e) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (cleanupErr) { /* the write error below is the one to report */ }
    process.stderr.write("[users] saveUsers sync write failed: " + (e && e.message ? e.message : e) + "\n");
  }
}

// --- User CRUD ---

function generateUserId() {
  return crypto.randomUUID();
}

function createUser(opts) {
  var refusal = signinPolicy.userCreationRefusal();
  if (refusal) return { error: refusal };
  var data = loadUsers();
  // Check username uniqueness
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].username.toLowerCase() === opts.username.toLowerCase()) {
      return { error: "This username is already taken" };
    }
  }
  // Check email uniqueness (when provided)
  if (opts.email) {
    for (var i = 0; i < data.users.length; i++) {
      if (data.users[i].email && data.users[i].email.toLowerCase() === opts.email.toLowerCase()) {
        return { error: "This email is already registered" };
      }
    }
  }
  var user = {
    id: generateUserId(),
    username: opts.username,
    email: opts.email || null,
    displayName: opts.displayName || opts.username,
    pinHash: auth.hashPin(opts.pin),
    role: opts.role || "user",
    mustChangePin: !!opts.mustChangePin,
    createdAt: Date.now(),
    linuxUser: opts.linuxUser || null,
    profile: opts.profile || {
      name: opts.displayName || opts.username,
      lang: "en-US",
      avatarColor: DEFAULT_AVATAR_COLOR,
      avatarStyle: "thumbs",
      avatarSeed: crypto.randomBytes(4).toString("hex"),
    },
  };
  data.users.push(user);
  saveUsers(data);

  return { ok: true, user: user };
}

function createAdmin(opts) {
  return createUser({
    username: opts.username,
    email: opts.email || null,
    displayName: opts.displayName,
    pin: opts.pin,
    role: "admin",
    profile: opts.profile,
  });
}

function findAdmin(data) {
  if (!data) data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].role === "admin") return data.users[i];
  }
  return null;
}

function hasAdmin() {
  return !!findAdmin();
}

// The daemon's mode, as stored with the users. An install that predates the
// flag, or whose file is absent, is multi-user (see loadUsers); only an
// explicit false marks a single-user install. A read error propagates so the
// caller can treat "mode unknown" as the stricter mode.
function isMultiUser() {
  return loadUsers().multiUser !== false;
}

function findUserById(id) {
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].id === id) return data.users[i];
  }
  return null;
}

function findUserByUsername(username) {
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].username.toLowerCase() === username.toLowerCase()) return data.users[i];
  }
  return null;
}

function findUserByEmail(email) {
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].email && data.users[i].email.toLowerCase() === email.toLowerCase()) return data.users[i];
  }
  return null;
}

function getAllUsers() {
  var data = loadUsers();
  return data.users.map(function (u) {
    return {
      id: u.id,
      username: u.username,
      email: u.email || null,
      displayName: u.displayName,
      role: u.role,
      createdAt: u.createdAt,
      profile: u.profile,
      linuxUser: u.linuxUser || null,
      permissions: u.permissions || null,
    };
  });
}

function getOtherUsers(excludeUserId) {
  return getAllUsers().filter(function (u) {
    return u.id !== excludeUserId;
  });
}

function removeUser(userId) {
  var data = loadUsers();
  var before = data.users.length;
  data.users = data.users.filter(function (u) { return u.id !== userId; });
  if (data.users.length === before) return { error: "User not found" };
  saveUsers(data);
  return { ok: true };
}

function updateUserProfile(userId, profile) {
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].id === userId) {
      data.users[i].profile = profile;
      saveUsers(data);
      return { ok: true, profile: profile };
    }
  }
  return { error: "User not found" };
}

function updateUserPin(userId, newPin) {
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].id === userId) {
      data.users[i].pinHash = auth.hashPin(newPin);
      data.users[i].mustChangePin = false;
      saveUsers(data);
      return { ok: true };
    }
  }
  return { error: "User not found" };
}

// Admin creates a user with a temporary PIN (must be changed on first login)
function createUserByAdmin(opts) {
  var tempPin = auth.generatePin();
  var result = createUser({
    username: opts.username,
    displayName: opts.displayName || opts.username,
    email: opts.email || null,
    pin: tempPin,
    role: opts.role || "user",
    mustChangePin: true,
  });
  if (result.error) return result;
  return { ok: true, user: result.user, tempPin: tempPin };
}

// --- External identity (external sign-in) ---
// The provider kind, the issuer or directory and the subject that bind a user
// to a sign-in at an identity provider. Matching never uses the email address.

function findUserByExternalIdentity(identity) {
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (signinPolicy.sameIdentity(data.users[i].externalIdentity, identity)) return data.users[i];
  }
  return null;
}

function setExternalIdentity(userId, identity) {
  if (!signinPolicy.isCompleteIdentity(identity)) return { error: "Incomplete external identity" };
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].id === userId) {
      data.users[i].externalIdentity = {
        provider: identity.provider,
        issuer: identity.issuer,
        subject: identity.subject,
      };
      saveUsers(data);
      return { ok: true };
    }
  }
  return { error: "User not found" };
}

// --- Linux user mapping (OS-level multi-user) ---

function updateLinuxUser(userId, linuxUsername) {
  // Allow null/empty to unset
  if (!linuxUsername) {
    var data = loadUsers();
    for (var i = 0; i < data.users.length; i++) {
      if (data.users[i].id === userId) {
        data.users[i].linuxUser = null;
        saveUsers(data);
        return { ok: true };
      }
    }
    return { error: "User not found" };
  }

  // Validate username format
  if (!/^[a-z_][a-z0-9_-]*$/.test(linuxUsername)) {
    return { error: "Invalid Linux username format" };
  }

  // Validate Linux user exists
  try {
    execFileSync("id", [linuxUsername], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
  } catch (e) {
    return { error: "Linux user '" + linuxUsername + "' does not exist" };
  }

  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].id === userId) {
      data.users[i].linuxUser = linuxUsername;
      saveUsers(data);
      return { ok: true };
    }
  }
  return { error: "User not found" };
}

// --- Invite links ---

function createInvite(createdByUserId, targetEmail) {
  var refusal = signinPolicy.userCreationRefusal();
  if (refusal) return { error: refusal };
  var data = loadUsers();
  var code = crypto.randomBytes(12).toString("hex");
  var invite = {
    code: code,
    createdBy: createdByUserId,
    createdAt: Date.now(),
    expiresAt: Date.now() + (24 * 60 * 60 * 1000), // 24 hours
    used: false,
  };
  if (targetEmail) invite.email = targetEmail;
  data.invites.push(invite);
  saveUsers(data);
  return invite;
}

function createUserWithoutPin(opts) {
  var refusal = signinPolicy.userCreationRefusal();
  if (refusal) return { error: refusal };
  var data = loadUsers();
  for (var i = 0; i < data.users.length; i++) {
    if (data.users[i].username.toLowerCase() === opts.username.toLowerCase()) {
      return { error: "This username is already taken" };
    }
  }
  if (opts.email) {
    for (var i = 0; i < data.users.length; i++) {
      if (data.users[i].email && data.users[i].email.toLowerCase() === opts.email.toLowerCase()) {
        return { error: "This email is already registered" };
      }
    }
  }
  var user = {
    id: generateUserId(),
    username: opts.username,
    email: opts.email || null,
    displayName: opts.displayName || opts.username,
    pinHash: null,
    role: opts.role || "user",
    createdAt: Date.now(),
    profile: opts.profile || {
      name: opts.displayName || opts.username,
      lang: "en-US",
      avatarColor: DEFAULT_AVATAR_COLOR,
      avatarStyle: "thumbs",
      avatarSeed: crypto.randomBytes(4).toString("hex"),
    },
  };
  data.users.push(user);
  saveUsers(data);

  return { ok: true, user: user };
}

// What an administrator is told about an invite that does not count.
var MAKER_GONE = "the person who made it no longer has an account";
var MAKER_NOT_ADMIN = "the person who made it is no longer an administrator";

// Why an invite does not count, or null. It counts only while the person who
// made it exists and may still invite, so it counts again if the role returns.
// An invite whose record names no maker, and a console with one user, have
// nobody to ask about.
function inviteMakerProblem(invite, data) {
  if (!invite.createdBy || data.multiUser === false) return null;
  var maker = data.users.find(function (u) { return u.id === invite.createdBy; });
  if (!maker) return MAKER_GONE;
  return maker.role === "admin" ? null : MAKER_NOT_ADMIN;
}

// Throws when the user file is there and cannot be read, so that a maker who
// cannot be read is not taken for one who is gone. The error of an invite that
// does not count is for a person without an account: it says only what to do.
function validateInvite(code) {
  var data;
  try {
    data = readStoredUsers();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    data = defaultData();
  }
  var invite = (data.invites || []).find(function (inv) { return inv.code === code; });
  if (!invite) return { valid: false, error: "Invite not found" };
  if (invite.used) return { valid: false, error: "Invite already used" };
  if (Date.now() > invite.expiresAt) return { valid: false, error: "Invite expired" };
  if (inviteMakerProblem(invite, data)) return { valid: false, error: "This invite link is no longer valid. Ask for a new one." };
  return { valid: true, invite: invite };
}

function markInviteUsed(code) {
  var data = loadUsers();
  for (var i = 0; i < data.invites.length; i++) {
    if (data.invites[i].code === code) {
      data.invites[i].used = true;
      saveUsers(data);
      return true;
    }
  }
  return false;
}

// Each invite, with `doesNotCount` saying why on one that does not.
function getInvites() {
  var data = loadUsers();
  return data.invites.map(function (inv) {
    var why = inviteMakerProblem(inv, data);
    return why ? Object.assign({ doesNotCount: why }, inv) : inv;
  });
}

function revokeInvite(code) {
  var data = loadUsers();
  var before = data.invites.length;
  data.invites = data.invites.filter(function (inv) {
    return inv.code !== code;
  });
  if (data.invites.length === before) return { error: "Invite not found" };
  saveUsers(data);
  return { ok: true };
}

function removeExpiredInvites() {
  var data = loadUsers();
  var now = Date.now();
  var before = data.invites.length;
  data.invites = data.invites.filter(function (inv) {
    return !inv.used && inv.expiresAt > now;
  });
  if (data.invites.length !== before) saveUsers(data);
}

// --- Wire extracted modules ---

var auth = attachAuth({ loadUsers: loadUsers, saveUsers: saveUsers, findAdmin: findAdmin });
var permissions = attachPermissions({ loadUsers: loadUsers, saveUsers: saveUsers, findUserById: findUserById });
var preferences = attachPreferences({ loadUsers: loadUsers, saveUsers: saveUsers });

// Alias auth functions
var getSetupCode = auth.getSetupCode;
var clearSetupCode = auth.clearSetupCode;
var validateSetupCode = auth.validateSetupCode;
var hashPin = auth.hashPin;
var generatePin = auth.generatePin;
var authenticateUser = auth.authenticateUser;
var verifyPin = auth.verifyPin;
var generateUserAuthToken = auth.generateUserAuthToken;
var parseAuthCookie = auth.parseAuthCookie;

// Alias permissions functions
var storedPermissionsApply = permissions.storedPermissionsApply;
var getEffectivePermissions = permissions.getEffectivePermissions;
var updateUserPermissions = permissions.updateUserPermissions;
var canAccessProject = permissions.canAccessProject;
var getAccessibleProjects = permissions.getAccessibleProjects;
var canAccessSession = permissions.canAccessSession;

// Alias preferences functions
var getDmFavorites = preferences.getDmFavorites;
var addDmFavorite = preferences.addDmFavorite;
var removeDmFavorite = preferences.removeDmFavorite;
var getDmHidden = preferences.getDmHidden;
var addDmHidden = preferences.addDmHidden;
var removeDmHidden = preferences.removeDmHidden;
var getChatWidth = preferences.getChatWidth;
var setChatWidth = preferences.setChatWidth;
var getSessionListAvatars = preferences.getSessionListAvatars;
var setSessionListAvatars = preferences.setSessionListAvatars;
var migrateAllChatLayouts = preferences.migrateAllChatLayouts;
var getThemeMode = preferences.getThemeMode;
var setThemeMode = preferences.setThemeMode;
var getThemeId = preferences.getThemeId;
var setThemeId = preferences.setThemeId;
var migrateAllThemePrefs = preferences.migrateAllThemePrefs;
var getAutoContinue = preferences.getAutoContinue;
var setAutoContinue = preferences.setAutoContinue;
var getToolPalettes = preferences.getToolPalettes;
var setToolPalette = preferences.setToolPalette;

module.exports = {
  USERS_FILE: USERS_FILE,
  loadUsers: loadUsers,
  readStoredUsers: readStoredUsers,
  saveUsers: saveUsers,
  getSetupCode: getSetupCode,
  clearSetupCode: clearSetupCode,
  validateSetupCode: validateSetupCode,
  hashPin: hashPin,
  verifyPin: verifyPin,
  createUser: createUser,
  createAdmin: createAdmin,
  findAdmin: findAdmin,
  hasAdmin: hasAdmin,
  isMultiUser: isMultiUser,
  findUserById: findUserById,
  findUserByUsername: findUserByUsername,
  findUserByEmail: findUserByEmail,
  authenticateUser: authenticateUser,
  getAllUsers: getAllUsers,
  removeUser: removeUser,
  updateUserProfile: updateUserProfile,
  updateUserPin: updateUserPin,
  generateUserAuthToken: generateUserAuthToken,
  parseAuthCookie: parseAuthCookie,
  createUserWithoutPin: createUserWithoutPin,
  createInvite: createInvite,
  validateInvite: validateInvite,
  markInviteUsed: markInviteUsed,
  revokeInvite: revokeInvite,
  getInvites: getInvites,
  canAccessProject: canAccessProject,
  getAccessibleProjects: getAccessibleProjects,
  canAccessSession: canAccessSession,
  updateLinuxUser: updateLinuxUser,
  generatePin: generatePin,
  createUserByAdmin: createUserByAdmin,
  findUserByExternalIdentity: findUserByExternalIdentity,
  setExternalIdentity: setExternalIdentity,
  DEFAULT_PERMISSIONS: DEFAULT_PERMISSIONS,
  storedPermissionsApply: storedPermissionsApply,
  getEffectivePermissions: getEffectivePermissions,
  updateUserPermissions: updateUserPermissions,
  getDmFavorites: getDmFavorites,
  addDmFavorite: addDmFavorite,
  removeDmFavorite: removeDmFavorite,
  getDmHidden: getDmHidden,
  addDmHidden: addDmHidden,
  removeDmHidden: removeDmHidden,
  getChatWidth: getChatWidth,
  setChatWidth: setChatWidth,
  getSessionListAvatars: getSessionListAvatars,
  setSessionListAvatars: setSessionListAvatars,
  migrateAllChatLayouts: migrateAllChatLayouts,
  getThemeMode: getThemeMode,
  setThemeMode: setThemeMode,
  getThemeId: getThemeId,
  setThemeId: setThemeId,
  migrateAllThemePrefs: migrateAllThemePrefs,
  getAutoContinue: getAutoContinue,
  setAutoContinue: setAutoContinue,
  getToolPalettes: getToolPalettes,
  setToolPalette: setToolPalette,
};
