// os-users.js — Shared utility for resolving Linux OS user information and for
// starting every process the daemon runs as another account.
// Used by sdk-bridge.js (worker spawning), terminal-manager.js, and project.js (file ops).
//
// Every child started as an account goes through asUser(): uid, gid, the
// account's supplementary groups and a minimal per-user environment. A caller
// never sets uid/gid on a spawn itself.

var fs = require("fs");
var path = require("path");
var execFileSync = require("child_process").execFileSync;
var _aclGrantCache = Object.create(null);
var audit = require("./audit");
var logSwallowed = require("./log-swallowed").logSwallowed;
var buildUserEnv = require("./build-user-env").buildUserEnv;
var linkRule = require("./link-rule");

// Named refusals. A caller tells them apart by `code`; none of them is ever
// answered by running as the daemon account instead.
var ERR = {
  INVALID: "OS_USER_INVALID",
  NOT_FOUND: "OS_USER_NOT_FOUND",
  LOOKUP_FAILED: "OS_USER_LOOKUP_FAILED",
  UNMAPPED: "OS_USER_UNMAPPED",
  RECORD_MISSING: "OS_USER_RECORD_MISSING",
  ACCOUNT_GONE: "OS_USER_ACCOUNT_GONE",
  GROUPS_UNAVAILABLE: "OS_GROUPS_UNAVAILABLE",
  INFO_INCOMPLETE: "OS_USER_INFO_INCOMPLETE",
};

class OsUserError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OsUserError";
    this.code = code;
  }
}

function aclCacheKey(projectPath, linuxUser) {
  return path.resolve(projectPath) + "::" + linuxUser;
}

function isSafeLinuxUsername(username) {
  return typeof username === "string" && /^[a-z_][a-z0-9_-]*[$]?$/.test(username);
}

// The passwd line for a name or a numeric uid. getent exits 2 when the key is
// not in the database; any other failure (getent missing, a timeout, a broken
// name service) is a lookup failure, never "no such user".
function passwdParts(key, label) {
  var output;
  try {
    output = execFileSync("getent", ["passwd", String(key)], { encoding: "utf8", timeout: 5000, stdio: "pipe" }).trim();
  } catch (e) {
    if (e && e.status === 2) throw new OsUserError(ERR.NOT_FOUND, "No Linux account named " + label);
    throw new OsUserError(ERR.LOOKUP_FAILED, "Looking up the Linux account " + label + " failed: " + String((e && e.message) || e).split("\n")[0]);
  }
  // getent passwd format: username:x:uid:gid:gecos:home:shell
  var parts = output.split(":");
  if (parts.length < 7) throw new OsUserError(ERR.LOOKUP_FAILED, "Unexpected getent output for user " + label);
  return parts;
}

// The gids an account belongs to beyond the gid it runs with. `id -G` answers
// from the same name service the account was found in.
function supplementaryGroups(user, runGid) {
  var output;
  try {
    output = execFileSync("id", ["-G", user], { encoding: "utf8", timeout: 5000, stdio: "pipe" }).trim();
  } catch (e) {
    throw new OsUserError(ERR.LOOKUP_FAILED, "Looking up the groups of " + user + " failed: " + String((e && e.message) || e).split("\n")[0]);
  }
  var groups = [];
  var gids = output.split(/\s+/).filter(Boolean);
  for (var i = 0; i < gids.length; i++) {
    var g = parseInt(gids[i], 10);
    if (!Number.isInteger(g)) throw new OsUserError(ERR.LOOKUP_FAILED, "Unexpected group list for " + user);
    if (g !== runGid && groups.indexOf(g) === -1) groups.push(g);
  }
  return groups;
}

/**
 * Resolve Linux user info from username via getent passwd.
 * Returns { uid, gid, home, user, shell, groups } or throws an OsUserError:
 * OS_USER_INVALID for a name that is not a user name, OS_USER_NOT_FOUND when
 * the account does not exist, OS_USER_LOOKUP_FAILED for any other failure.
 * `groups` holds the account's supplementary gids (its primary gid excluded).
 */
function resolveOsUserInfo(username) {
  if (!isSafeLinuxUsername(username)) throw new OsUserError(ERR.INVALID, "Invalid Linux username");
  var parts = passwdParts(username, username);
  var gid = parseInt(parts[3], 10);
  return {
    uid: parseInt(parts[2], 10),
    gid: gid,
    home: parts[5],
    user: parts[0],
    shell: parts[6] || "/bin/bash",
    groups: supplementaryGroups(parts[0], gid),
  };
}

/**
 * The identity to run a child as for a uid that is already known (the owner of a
 * repository): the account's primary group and its supplementary groups, both
 * from the account database. A uid without an entry there has the group of the
 * same number and no others. A lookup that fails for any reason other than "no
 * such uid" is surfaced.
 *
 * `primaryGroupOnly` leaves the supplementary groups out, for a process that is
 * to have none.
 */
function resolveOsUserInfoByUid(uid, options) {
  var parts;
  try {
    parts = passwdParts(uid, "with uid " + uid);
  } catch (e) {
    if (e.code !== ERR.NOT_FOUND) throw e;
    return { uid: uid, gid: uid, home: "/", user: String(uid), shell: "/bin/sh", groups: [] };
  }
  var gid = parseInt(parts[3], 10);
  var groups = options && options.primaryGroupOnly ? [] : supplementaryGroups(parts[0], gid);
  return { uid: uid, gid: gid, home: parts[5], user: parts[0], shell: parts[6] || "/bin/bash", groups: groups };
}

function findOnPath(name) {
  var dirs = String(process.env.PATH || "").split(path.delimiter);
  for (var i = 0; i < dirs.length; i++) {
    if (!dirs[i]) continue;
    var candidate = path.join(dirs[i], name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (e) {
      // not in this directory
    }
  }
  return null;
}

// Supplementary groups of the daemon's own process, primary gid excluded.
function daemonExtraGroups() {
  if (typeof process.getgroups !== "function") return [];
  var egid = typeof process.getegid === "function" ? process.getegid() : -1;
  return process.getgroups().filter(function (g) { return g !== egid; });
}

/**
 * The one way to start a process as an account. Returns what to hand to a
 * child_process call: { command, args, options }.
 *
 * - uid, gid and the account's supplementary groups are set on the child, and
 *   none of the daemon's own groups survive.
 * - The environment is buildUserEnv(info) plus options.env, which holds
 *   explicit additions only; the daemon's environment is never inherited.
 * - An account with supplementary groups starts through `setpriv
 *   --groups=<its gids>` (the list the name service gave for the account, which
 *   is what initgroups would set, without a second lookup at exec time). When
 *   setpriv is not on the host the spawn is refused with
 *   OS_GROUPS_UNAVAILABLE rather than run without the groups. An account with
 *   none beyond its primary group starts with the plain uid/gid options.
 * - An account that is the daemon's own uid and gid starts with the plain
 *   uid/gid options, with no wrapper.
 * - `inheritsDaemonGroups` is for a spawner that does not reset the group list
 *   itself (a pty child): it then always starts through setpriv, so the
 *   daemon's groups are cleared, unless the daemon has none.
 *
 * info: from resolveOsUserInfo (uid, gid, user, groups are required).
 */
function asUser(info, command, args, options, flags) {
  if (!info || !Number.isInteger(info.uid) || !Number.isInteger(info.gid) || typeof info.user !== "string" || !info.user || !Array.isArray(info.groups)) {
    throw new OsUserError(ERR.INFO_INCOMPLETE, "The Linux account is not fully resolved, so nothing was started as it");
  }
  var opts = Object.assign({}, options);
  var env = buildUserEnv(info);
  if (opts.env) Object.assign(env, opts.env);
  opts.env = env;
  delete opts.uid;
  delete opts.gid;

  // The daemon's own account: there is no identity to switch to and no group
  // to add or drop (a process cannot set groups it is not privileged for), so
  // it starts with the plain uid/gid options.
  var isDaemonAccount = typeof process.geteuid === "function" && typeof process.getegid === "function" &&
    info.uid === process.geteuid() && info.gid === process.getegid();
  var needsGroups = info.groups.length > 0;
  var viaSetpriv = !isDaemonAccount && (needsGroups || !!(flags && flags.inheritsDaemonGroups && daemonExtraGroups().length > 0));
  if (!viaSetpriv) {
    opts.uid = info.uid;
    opts.gid = info.gid;
    return { command: command, args: args || [], options: opts };
  }
  var setpriv = findOnPath("setpriv");
  if (!setpriv) {
    throw new OsUserError(ERR.GROUPS_UNAVAILABLE,
      "Cannot start a process as " + info.user + " with its supplementary groups: setpriv is not installed on this host, so nothing was started");
  }
  var wrapped = [
    "--reuid=" + info.uid,
    "--regid=" + info.gid,
    needsGroups ? "--groups=" + info.groups.join(",") : "--clear-groups",
    "--",
    command,
  ].concat(args || []);
  return { command: setpriv, args: wrapped, options: opts };
}

/**
 * The Linux account a session or request owner runs as. Null when there is no
 * owner or os-users mode is off (those keep their current behaviour). An owner
 * that is set but has no user record, no mapped account, or whose account no
 * longer exists is refused with a named reason, never answered with null.
 *
 * findUserById(id) -> user record or null.
 * Returns { linuxUser, info } (info as resolveOsUserInfo).
 */
function resolveOwnerAccount(o) {
  if (!o.osUsers || !o.ownerId) return null;
  var user = o.findUserById(o.ownerId);
  if (!user) {
    throw new OsUserError(ERR.RECORD_MISSING, "The owner of this session no longer has a user record, so nothing was started");
  }
  return resolveUserAccount(user);
}

/**
 * The account a user record maps to, resolved, or a named refusal: no mapping
 * (OS_USER_UNMAPPED), an account that no longer exists (OS_USER_ACCOUNT_GONE),
 * a lookup that failed another way (OS_USER_LOOKUP_FAILED).
 * Returns { linuxUser, info }.
 */
function resolveUserAccount(user) {
  if (!user.linuxUser) {
    throw new OsUserError(ERR.UNMAPPED, "No Linux account is mapped to this user, so nothing was started");
  }
  try {
    return { linuxUser: user.linuxUser, info: resolveOsUserInfo(user.linuxUser) };
  } catch (e) {
    if (e.code === ERR.NOT_FOUND) {
      throw new OsUserError(ERR.ACCOUNT_GONE, "The Linux account " + user.linuxUser + " no longer exists, so nothing was started");
    }
    throw e;
  }
}

// The work of one file operation. It is handed to the account's process as
// source, so it uses nothing but its own arguments.
function fileWork(fs, path, request) {
  if (request.op === "list") {
    var entries = fs.readdirSync(request.dir, { withFileTypes: true });
    var result = [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var stat;
      try { stat = fs.statSync(path.join(request.dir, e.name)); } catch (err) { continue; }
      result.push({ name: e.name, isDir: e.isDirectory(), size: stat.size, mtime: stat.mtimeMs });
    }
    return result;
  }
  if (request.op === "stat") {
    var st = fs.statSync(request.file);
    return { size: st.size, isDir: st.isDirectory(), mtime: st.mtimeMs };
  }
  if (request.op === "read") {
    var read = { size: fs.statSync(request.file).size };
    if (request.readContent) read.content = fs.readFileSync(request.file, "utf8");
    return read;
  }
  if (request.op === "read_binary") return fs.readFileSync(request.file).toString("base64");
  // write; with mkdir, the missing parent directories are created first.
  if (request.mkdir) fs.mkdirSync(path.dirname(request.file), { recursive: true });
  fs.writeFileSync(request.file, request.content || "", "utf8");
  return { ok: true };
}

var FILE_OPS = ["list", "read", "write", "stat", "read_binary"];

// What the process of an account runs for every file operation: the request
// comes on standard input, and the answer holds either `result` or `failed`.
var FILE_SCRIPT = [
  fileWork.toString(),
  "var fs = require('fs');",
  "var request = JSON.parse(fs.readFileSync(0, 'utf8'));",
  "var answer;",
  "try { answer = { result: fileWork(fs, require('path'), request) }; }",
  "catch (e) { answer = { failed: { code: e.code, message: e.message } }; }",
  "process.stdout.write(JSON.stringify(answer));",
].join("\n");

// Limits of a script run as an account: how long it may run, and how much a
// file operation may answer.
var SCRIPT_LIMIT_MS = 10000;
var FILE_ANSWER_BYTES = 50 * 1024 * 1024;

// How the process of an account failed: its own first words, or else how it
// ended.
function howItFailed(e) {
  if (e.code === "ETIMEDOUT") return "it did not end in time";
  if (e.code === "ENOBUFS") return "it answered with too much";
  if (e.name === "SyntaxError") return "its answer could not be understood";
  var said = String(e.stderr || "").trim().split("\n")[0];
  if (said) return said;
  if (e.signal) return "it was ended by " + e.signal;
  if (typeof e.status === "number") return "it ended with status " + e.status;
  return "it could not be run (" + e.code + ")";
}

// Runs `script` with node as the account, from "/" and for a limited time.
// Returns { value }, what `read` makes of the output, or { failed: why }. Throws
// what asUser() throws when nothing can be started.
function runScriptAsUser(info, script, args, options, read) {
  var run = asUser(info, process.execPath, ["-e", script].concat(args), Object.assign({
    cwd: "/",
    encoding: "utf8",
    timeout: SCRIPT_LIMIT_MS,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "pipe"],
  }, options));
  try {
    return { value: read(execFileSync(run.command, run.args, run.options)) };
  } catch (e) {
    return { failed: howItFailed(e) };
  }
}

function parseFileAnswer(output) {
  var answer = JSON.parse(output);
  if (!answer || (!answer.failed && answer.result === undefined)) throw new SyntaxError("not an answer");
  return answer;
}

/**
 * Run a file system operation as a specific OS user via a helper subprocess.
 * op: "list", "read", "write", "stat", "read_binary"
 * args: operation-specific arguments
 * osUserInfo: from resolveOsUserInfo
 * Returns the result object or throws; a failed operation throws with the
 * system's code and message.
 */
function fsAsUser(op, args, osUserInfo) {
  if (FILE_OPS.indexOf(op) === -1) throw new Error("Unknown fsAsUser operation: " + op);
  var ran = runScriptAsUser(osUserInfo, FILE_SCRIPT, [], {
    input: JSON.stringify(Object.assign({}, args, { op: op })),
    maxBuffer: FILE_ANSWER_BYTES,
  }, parseFileAnswer);
  if (ran.failed) throw new Error("The file operation failed: " + ran.failed + ".");
  var answer = ran.value;
  if (answer.failed) throw Object.assign(new Error(answer.failed.message), { code: answer.failed.code });
  return op === "read_binary" ? { buffer: Buffer.from(answer.result, "base64") } : answer.result;
}

// The source of a script that calls `work` with `modules` and then the script's
// arguments, writes what it returns as JSON, and says why in one line when it
// fails. `work` is handed over as source, so it uses nothing but its arguments.
function accountScript(work, modules) {
  var given = modules.map(function (name) { return "require('" + name + "')"; }).join(", ");
  return [
    work.toString(),
    "try { process.stdout.write(JSON.stringify(" + work.name + "(" + given + ", ...process.argv.slice(1)))); }",
    "catch (e) { process.stderr.write(e.message); process.exitCode = 1; }",
  ].join("\n");
}

// Makes a session's folder and, when `target` is named, writes a copy of the
// conversation under that name, unless something has the name already. The copy
// is taken from the first of `kept.older` that is there, else from what comes on
// standard input when `kept.input` says so; none is made when one of `kept.has`
// or a folder of the project whose name starts with one of `kept.starts` holds
// the conversation already. An unfinished copy of an earlier start is replaced.
function sessionFolderWork(fs, path, dir, target, keptJson) {
  fs.mkdirSync(dir, { recursive: true });
  if (!target) return false;
  var kept = JSON.parse(keptJson);
  function there(file) {
    try { fs.lstatSync(file); return true; } catch (e) { return false; }
  }
  var cut = [];
  if (kept.starts.length) {
    var projects = path.dirname(dir);
    cut = fs.readdirSync(projects)
      .filter(function (name) { return kept.starts.some(function (start) { return name.indexOf(start) === 0; }); })
      .map(function (name) { return path.join(projects, name, path.basename(target)); });
  }
  if (kept.has.concat(cut).some(there)) return false;
  var older = kept.older.filter(there)[0];
  if (!older && !kept.input) return false;
  var from = older ? fs.openSync(older, "r") : 0;
  var part = target + ".part";
  fs.rmSync(part, { recursive: true, force: true });
  var out = fs.openSync(part, "wx", 0o600);
  try {
    var chunk = Buffer.alloc(1024 * 1024);
    var length;
    while ((length = fs.readSync(from, chunk, 0, chunk.length, null)) > 0) fs.writeFileSync(out, chunk.subarray(0, length));
    fs.closeSync(out);
    // A link gives the whole file its name and replaces nothing.
    try {
      fs.linkSync(part, target);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      return false;
    }
    return true;
  } finally {
    fs.unlinkSync(part);
    if (older) fs.closeSync(from);
  }
}

var SESSION_FOLDER_SCRIPT = accountScript(sessionFolderWork, ["fs", "path"]);

// Whether there is an entry of any kind at `p`. Only a look: what is then done
// about it is done by the account's own process.
function hasEntry(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    return false;
  }
}

function isFolder(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    return false;
  }
}

/**
 * Makes the folder `dir` for a session as the account, and copies the file
 * `conversation` of the console's account into it unless the name is taken. No
 * process is started when both are there.
 * @param {object} info from resolveOsUserInfo
 * @param {string} dir the folder, in the account's home
 * @param {?string} conversation the file to copy; it need not exist
 * @returns {{copied: boolean}|{failed: string, copyNeeded: boolean}}
 */
function setUpSessionFolder(info, dir, conversation, kept) {
  var has = (kept && kept.has) || [];
  var older = (kept && kept.older) || [];
  var source = "ignore";
  var target = "";
  var from = conversation && fs.existsSync(conversation) ? conversation : null;
  if (from || older.some(hasEntry)) target = path.join(dir, (kept && kept.name) || path.basename(from));
  if (target && has.concat(target).some(hasEntry)) target = "";
  if (!target && isFolder(dir)) return { copied: false };
  // The account's process reads the console's file through this open handle.
  var copyNeeded = !!target;
  try {
    if (copyNeeded && from) source = fs.openSync(from, "r");
    var request = JSON.stringify({ has: has, starts: (kept && kept.starts) || [], older: older, input: source !== "ignore" });
    var ran = runScriptAsUser(info, SESSION_FOLDER_SCRIPT, [dir, target, request], { stdio: [source, "pipe", "pipe"] }, JSON.parse);
    return ran.failed ? { failed: ran.failed, copyNeeded: copyNeeded } : { copied: ran.value };
  } catch (e) {
    return { failed: e.message, copyNeeded: copyNeeded };
  } finally {
    if (source !== "ignore") fs.closeSync(source);
  }
}

// Adds `line` to the shell file in `home`, unless it is in it: .zshrc when there
// is one, otherwise .bashrc.
function shellFileWork(fs, path, home, line) {
  var file = path.join(home, ".zshrc");
  if (!fs.existsSync(file)) file = path.join(home, ".bashrc");
  var existing = "";
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (existing.indexOf(line) !== -1) return { file: file, added: false };
  fs.appendFileSync(file, (existing && !/\n$/.test(existing) ? "\n" : "") + line + "\n");
  return { file: file, added: true };
}

var SHELL_FILE_SCRIPT = accountScript(shellFileWork, ["fs", "path"]);

// What the owning account's process runs, with the folders as its arguments. It
// empties each one and removes it. A parent the account may not change keeps the
// empty folder, which the console then takes away.
var REMOVE_AS_OWNER = [
  "var fs = require('fs'), path = require('path');",
  "process.argv.slice(1).forEach(function (dir) {",
  "  function say(e) { process.exitCode = 1; console.error('[os-users] Removing ' + dir + ': ' + e.message); }",
  "  try {",
  "    if (!fs.lstatSync(dir).isDirectory()) return;",
  "    fs.readdirSync(dir).forEach(function (name) {",
  "      try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch (e) { say(e); }",
  "    });",
  "  } catch (e) { say(e); return; }",
  "  try { fs.rmdirSync(dir); } catch (e) { if (['EACCES', 'EPERM', 'ENOTEMPTY'].indexOf(e.code) === -1) say(e); }",
  "});",
].join(" ");

// How much error output of that process is read before it is ended.
var REMOVAL_ERROR_BYTES = 64 * 1024;

/**
 * Removes folders, each by the account it belongs to. A folder of the console's
 * own account is removed here, and a link is removed as a link. A folder of
 * another account is emptied and removed by a process of that account, one
 * process per account, with the account's own primary group and with its error
 * output logged here; a console that does not run as root leaves it. Never
 * throws: what stays is logged by name.
 * @param {string[]} dirs absolute paths
 * @param {number} limitMs how long each account's process may run before it is ended
 * @returns {string[]} the ones that are gone
 */
function removeFolders(dirs, limitMs) {
  var gone = [];
  var byAccount = new Map();
  var self = typeof process.geteuid === "function" ? process.geteuid() : null;

  function left(dir, reason) {
    console.error("[os-users] Left the folder " + dir + ": " + reason);
  }
  function failed(dir, e) {
    if (e.code === "ENOENT") gone.push(dir);
    else left(dir, e.message);
  }

  dirs.forEach(function (dir) {
    try {
      var st = fs.lstatSync(dir);
      if (!st.isDirectory()) {
        fs.unlinkSync(dir);
      } else if (self === null || st.uid === self) {
        fs.rmSync(dir, { recursive: true, force: true });
      } else if (self !== 0) {
        left(dir, "it belongs to uid " + st.uid + " and the console does not run as root");
        return;
      } else {
        if (!byAccount.has(st.uid)) byAccount.set(st.uid, []);
        byAccount.get(st.uid).push(dir);
        return;
      }
      gone.push(dir);
    } catch (e) {
      failed(dir, e);
    }
  });

  byAccount.forEach(function (owned, uid) {
    try {
      var info = resolveOsUserInfoByUid(uid, { primaryGroupOnly: true });
      var run = asUser(info, process.execPath, ["-e", REMOVE_AS_OWNER].concat(owned), {
        cwd: "/",
        // The process gets no output handle of the console.
        stdio: ["ignore", "ignore", "pipe"],
        encoding: "utf8",
        maxBuffer: REMOVAL_ERROR_BYTES,
        timeout: limitMs,
        // The limit holds for a process that is stopped or ignores SIGTERM too.
        killSignal: "SIGKILL",
      });
      execFileSync(run.command, run.args, run.options);
    } catch (e) {
      var report = String(e.stderr || "").trim();
      if (report) console.error("[os-users] Folder removal as uid " + uid + " reported: " + report);
      // Ended or never started (e.code), or failed without a word.
      if (!report || e.code) logSwallowed("os-users", "folder removal as uid " + uid, e);
    }
    owned.forEach(function (dir) {
      try {
        fs.rmdirSync(dir);
        gone.push(dir);
      } catch (e) {
        failed(dir, e);
      }
    });
  });

  return gone;
}

/**
 * Detect the Linux distribution family for package manager guidance.
 * Returns "debian", "rhel", "alpine", "suse", "arch", or "unknown".
 */
function detectDistroFamily() {
  try {
    var release = fs.readFileSync("/etc/os-release", "utf8");
    var idLike = "";
    var id = "";
    var lines = release.split("\n");
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf("ID_LIKE=") === 0) idLike = lines[i].substring(8).replace(/"/g, "").toLowerCase();
      if (lines[i].indexOf("ID=") === 0 && lines[i].indexOf("ID_LIKE=") !== 0) id = lines[i].substring(3).replace(/"/g, "").toLowerCase();
    }
    var all = id + " " + idLike;
    if (all.indexOf("debian") !== -1 || all.indexOf("ubuntu") !== -1) return "debian";
    if (all.indexOf("rhel") !== -1 || all.indexOf("centos") !== -1 || all.indexOf("fedora") !== -1 || all.indexOf("amzn") !== -1 || all.indexOf("amazon") !== -1) return "rhel";
    if (all.indexOf("alpine") !== -1) return "alpine";
    if (all.indexOf("suse") !== -1 || all.indexOf("opensuse") !== -1) return "suse";
    if (all.indexOf("arch") !== -1 || all.indexOf("manjaro") !== -1) return "arch";
    return "unknown";
  } catch (e) {
    return "unknown";
  }
}

/**
 * Build a user-friendly install command for the ACL package based on distro.
 */
function getAclInstallCommand() {
  var distro = detectDistroFamily();
  switch (distro) {
    case "debian": return "sudo apt install -y acl";
    case "rhel": return "sudo yum install -y acl";
    case "alpine": return "sudo apk add acl";
    case "suse": return "sudo zypper install -y acl";
    case "arch": return "sudo pacman -S --noconfirm acl";
    default: return "Install the 'acl' package using your distribution's package manager (apt, yum, apk, etc.)";
  }
}

/**
 * Check if setfacl is available on the system.
 * Returns { available: true } or { available: false, installCmd: "..." }.
 */
function checkAclSupport() {
  try {
    execFileSync("which", ["setfacl"], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
    return { available: true };
  } catch (e) {
    return { available: false, installCmd: getAclInstallCommand() };
  }
}

// Why a home directory is left out of an access grant or revoke.
var HOME_SKIPPED = "home directory, skipped";

/**
 * Check if a path is a user's home directory (e.g. /home/chad, /root).
 * Running recursive setfacl on a home dir is dangerous and slow.
 */
function isHomeDirectory(dirPath) {
  var resolved = path.resolve(dirPath);
  // /root
  if (resolved === "/root") return true;
  // /home/username (exactly two levels)
  var parts = resolved.split("/");
  if (parts.length === 3 && parts[0] === "" && parts[1] === "home" && parts[2]) return true;
  return false;
}

/**
 * Whether a project's ownership is locked: os-users mode and a working
 * directory under /home/<user>/. `osUsers` is the mode flag (a boolean).
 */
function isOwnerLockedProject(osUsers, cwd) {
  return !!osUsers && typeof cwd === "string" && /^\/home\/[^/]+\//.test(cwd);
}

// The real path of `p`, resolving symlinks in the part that exists and keeping
// the rest as typed (a path being typed need not exist yet). Null when the
// path cannot be resolved, so a caller refuses instead of guessing.
function realpathThroughMissing(p) {
  var current = path.resolve(p);
  var tail = [];
  for (;;) {
    try {
      var real = fs.realpathSync(current);
      return tail.length ? path.join.apply(path, [real].concat(tail.reverse())) : real;
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") return null;
      var parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Whether `absPath` is the Linux user's home directory or inside it, after
 * symlinks and '..' are resolved. A path or home that cannot be resolved is
 * not inside.
 */
function isInsideOwnHome(absPath, linuxUser) {
  if (!isSafeLinuxUsername(linuxUser)) return false;
  var home = realpathThroughMissing(module.exports.getLinuxUserHome(linuxUser));
  var target = realpathThroughMissing(absPath);
  if (!home || !target || home === path.parse(home).root) return false;
  return target === home || target.indexOf(home + path.sep) === 0;
}

// Runs setfacl once for each of `calls` (its options) in the project's real
// folder, which is found by the link rule and held open from that check until
// the last call is over. Returns null after the calls. When nothing was
// started, returns why as { reason }, with `home` set for a home directory,
// which is left out only when `skipHome` is set. An error of setfacl is thrown.
function setfaclInProject(projectPath, calls, skipHome) {
  var folder = null;
  try {
    try {
      var found = linkRule.followLinks(projectPath);
      folder = linkRule.openEntry(found.real, fs.constants.O_DIRECTORY);
      var refusal = linkRule.linkRefusal(found.links, folder.uid);
      if (refusal) return { reason: refusal };
      if (skipHome && isHomeDirectory(found.real)) return { home: true, reason: HOME_SKIPPED };
    } catch (e) {
      return { reason: "the real folder cannot be established: " + e.message };
    }
    calls.forEach(function (options) {
      execFileSync("setfacl", options.concat("."), {
        cwd: "/proc/self/fd/" + folder.fd,
        encoding: "utf8",
        timeout: 30000,
        stdio: "pipe",
      });
    });
    return null;
  } finally {
    if (folder) fs.closeSync(folder.fd);
  }
}

// Logs a failed setfacl and returns it as a result. A start that fails with
// ENOENT is a missing program: the folder it starts in is held open.
function setfaclFailure(e, what) {
  if (e.code === "ENOENT") {
    console.error("[os-users] setfacl is not installed. ACL support is required for OS user isolation.");
    console.error("[os-users] Install it with: " + getAclInstallCommand());
    return { ok: false, reason: "setfacl is not installed" };
  }
  var errMsg = (e.stderr || e.message || "").toString();
  console.error("[os-users] Failed to " + what + ": " + errMsg);
  return { ok: false, reason: errMsg.trim() };
}

/**
 * Grant a Linux user ACL access (rwX) to a project directory.
 * Uses setfacl to add recursive + default ACL entries, in the project's real
 * folder. Skips home directories to avoid slow recursive ACL on large trees.
 * Returns { ok: true }, or { ok: false, reason } when access was not granted.
 */
function grantProjectAccess(projectPath, linuxUser) {
  if (isHomeDirectory(projectPath)) {
    console.log("[os-users] Skipping ACL for home directory: " + projectPath);
    return { ok: false, reason: HOME_SKIPPED };
  }
  if (!isSafeLinuxUsername(linuxUser)) {
    console.error("[os-users] Invalid Linux username for ACL grant: " + linuxUser);
    return { ok: false, reason: "invalid Linux username" };
  }
  var cacheKey = aclCacheKey(projectPath, linuxUser);
  if (_aclGrantCache[cacheKey]) {
    return { ok: true };
  }
  try {
    // Existing files, then the default ACL so new files also inherit access.
    var stopped = setfaclInProject(projectPath, [
      ["-R", "-m", "u:" + linuxUser + ":rwX"],
      ["-R", "-d", "-m", "u:" + linuxUser + ":rwX"],
    ], true);
    if (stopped) {
      if (stopped.home) console.log("[os-users] Skipping ACL for home directory: " + projectPath);
      else console.error("[os-users] ACL access for " + linuxUser + " not granted on " + projectPath + ": " + stopped.reason);
      return { ok: false, reason: stopped.reason };
    }
    _aclGrantCache[cacheKey] = true;
    console.log("[os-users] Granted ACL access for " + linuxUser + " on " + projectPath);
    return { ok: true };
  } catch (e) {
    delete _aclGrantCache[cacheKey];
    return setfaclFailure(e, "grant ACL access for " + linuxUser + " on " + projectPath);
  }
}

/**
 * Revoke a Linux user's ACL access from a project directory, in its real
 * folder. A home directory is skipped only when it is the project's own path.
 * Returns { ok: true }, or { ok: false, reason } when access was not revoked.
 */
function revokeProjectAccess(projectPath, linuxUser) {
  if (isHomeDirectory(projectPath)) {
    console.log("[os-users] Skipping ACL revoke for home directory: " + projectPath);
    return { ok: false, reason: HOME_SKIPPED };
  }
  if (!isSafeLinuxUsername(linuxUser)) {
    console.error("[os-users] Invalid Linux username for ACL revoke: " + linuxUser);
    return { ok: false, reason: "invalid Linux username" };
  }
  var cacheKey = aclCacheKey(projectPath, linuxUser);
  try {
    var stopped = setfaclInProject(projectPath, [
      ["-R", "-x", "u:" + linuxUser],
      ["-R", "-d", "-x", "u:" + linuxUser],
    ]);
    if (stopped) {
      console.error("[os-users] ACL access for " + linuxUser + " was not changed on " + projectPath + ": " + stopped.reason);
      return { ok: false, reason: stopped.reason };
    }
    delete _aclGrantCache[cacheKey];
    console.log("[os-users] Revoked ACL access for " + linuxUser + " on " + projectPath);
    return { ok: true };
  } catch (e) {
    return setfaclFailure(e, "revoke ACL access for " + linuxUser + " on " + projectPath);
  }
}

/**
 * Sanitize a Clagentic: Console username into a valid Linux username.
 * Prefixes with "clay-", lowercases, replaces invalid chars with hyphens.
 * Linux usernames: start with [a-z_], then [a-z0-9_-], max 32 chars.
 */
function toLinuxUsername(clayUsername) {
  var sanitized = clayUsername.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  // Remove leading hyphens/digits after prefix
  sanitized = sanitized.replace(/^[-0-9]+/, "");
  if (!sanitized) sanitized = "user";
  var name = "clay-" + sanitized;
  // Truncate to 32 chars (Linux limit)
  if (name.length > 32) name = name.substring(0, 32);
  // Remove trailing hyphens
  name = name.replace(/-+$/, "");
  return name;
}

/**
 * Ensure linger is enabled for a Linux user so systemd creates /run/user/<uid>.
 * Required for CLI tools like gcloud and gh that need XDG_RUNTIME_DIR.
 */
function ensureLinger(username) {
  try {
    if (!isSafeLinuxUsername(username)) throw new Error("Invalid Linux username");
    var uid = execFileSync("id", ["-u", username], { encoding: "utf8", timeout: 5000, stdio: "pipe" }).trim();
    var lingerFile = "/var/lib/systemd/linger/" + username;
    if (fs.existsSync(lingerFile)) return;
    execFileSync("loginctl", ["enable-linger", username], {
      encoding: "utf8",
      timeout: 10000,
      stdio: "pipe",
    });
    console.log("[os-users] Enabled linger for " + username + " (uid " + uid + ")");
  } catch (e) {
    console.warn("[os-users] Failed to enable linger for " + username + ": " + (e.stderr || e.message || "").trim());
  }
}

/**
 * Check if a Linux user already exists.
 */
function linuxUserExists(username) {
  try {
    if (!isSafeLinuxUsername(username)) return false;
    execFileSync("id", [username], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
    return true;
  } catch (e) {
    return false;
  }
}

function getLinuxUserHome(username) {
  try {
    if (!isSafeLinuxUsername(username)) return "/home/" + (username || "");
    var line = execFileSync("getent", ["passwd", username], { encoding: "utf8", timeout: 5000, stdio: "pipe" }).trim();
    var parts = line.split(":");
    return parts[5] || "/home/" + username;
  } catch (e) {
    return "/home/" + username;
  }
}

function getLinuxUserUid(username) {
  try {
    if (!isSafeLinuxUsername(username)) return null;
    var uid = execFileSync("id", ["-u", username], { encoding: "utf8", timeout: 5000, stdio: "pipe" }).trim();
    return parseInt(uid, 10);
  } catch (e) {
    return null;
  }
}

/**
 * Install Claude CLI for a Linux user account.
 * Downloads and runs the install script, then ensures PATH is configured.
 * Non-fatal: logs errors but does not throw.
 */
function installClaudeCli(linuxName) {
  try {
    if (!isSafeLinuxUsername(linuxName)) throw new Error("Invalid Linux username");
    // Download and run the Claude CLI install script as the target user
    execFileSync("su", ["-", linuxName, "-c", "curl -fsSL https://claude.ai/install.sh | bash"], {
      encoding: "utf8",
      timeout: 60000,
      stdio: "pipe",
    });
    console.log("[os-users] Claude CLI installed for " + linuxName);
  } catch (e) {
    var msg = (e.stderr || e.message || "").trim();
    console.error("[os-users] Failed to install Claude CLI for " + linuxName + ": " + msg);
    return;
  }

  // Append PATH export to the user's shell config if not already present
  try {
    var userInfo = resolveOsUserInfo(linuxName);
    var exportLine = 'export PATH="$HOME/.local/bin:$PATH"';
    var ran = runScriptAsUser(userInfo, SHELL_FILE_SCRIPT, [userInfo.home || ("/home/" + linuxName), exportLine], {}, JSON.parse);
    if (ran.failed) {
      console.error("[os-users] Failed to configure PATH for " + linuxName + ": " + ran.failed);
    } else if (ran.value.added) {
      console.log("[os-users] PATH export appended to " + ran.value.file + " for " + linuxName);
    } else {
      console.log("[os-users] PATH already configured in " + ran.value.file + " for " + linuxName);
    }
  } catch (e) {
    console.error("[os-users] Failed to configure PATH for " + linuxName + ": " + e.message);
  }
}

// The longest name an account gets, how many names are tried for one person,
// and useradd's exit status for a user or group name that is in use.
var ACCOUNT_NAME_MAX = 32;
var ACCOUNT_NAME_TRIES = 100;
var USERADD_NAME_IN_USE = 9;

// `base` for the first try, then `base` with the number of the try behind it.
function numberedName(base, n) {
  if (n === 1) return base;
  var suffix = "-" + n;
  return base.slice(0, ACCOUNT_NAME_MAX - suffix.length).replace(/-+$/, "") + suffix;
}

// The folder useradd puts a new home folder in.
function newHomesFolder() {
  var settings = "";
  try {
    settings = fs.readFileSync("/etc/default/useradd", "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  var set = settings.match(/^HOME=["']?([^"'\n]+)/m);
  return set ? set[1].trim() : "/home";
}

// Why `name` cannot be given to a new account, or null. useradd refuses a name
// that an account or a group has, but it takes a home folder that is there as
// it is, and it does not know who is mapped to a name.
function whyNameIsTaken(name, mapped, homes) {
  if (mapped.has(name)) return "another user is mapped to it";
  if (linuxUserExists(name)) return "an account of that name exists and no user is mapped to it";
  try {
    execFileSync("getent", ["group", name], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
    return "a group of that name exists";
  } catch (e) {
    // Not found. After any other failure useradd still decides.
  }
  try {
    fs.lstatSync(path.join(homes, name));
    return "a home folder of that name exists";
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return null;
}

// The account names users are mapped to, apart from the one of `clayUsername`,
// which is returned as `own`.
function mappedAccounts(clayUsername) {
  var all;
  try {
    all = require("./users").getAllUsers();
  } catch (e) {
    throw new Error("the user file cannot be read (" + (e.code || e.name) + ")");
  }
  var found = { own: null, others: new Set() };
  all.forEach(function (user) {
    if (user.username.toLowerCase() === clayUsername.toLowerCase()) found.own = user.linuxUser;
    else if (user.linuxUser) found.others.add(user.linuxUser);
  });
  return found;
}

// Whether the account is there. A lookup that fails is thrown, not answered.
function hasAccount(name) {
  try {
    passwdParts(name, name);
    return true;
  } catch (e) {
    if (e.code !== ERR.NOT_FOUND) throw e;
    return false;
  }
}

/**
 * Makes a new Linux account with a home folder for a user: under the name
 * toLinuxUsername() gives, or under that name with a number when it is taken.
 * A user whose mapped account is there keeps it.
 * Returns { ok: true, linuxUser, created } or { error: "..." }.
 */
function createLinuxAccount(clayUsername) {
  var base = toLinuxUsername(clayUsername);
  var name = base;
  try {
    var mapped = mappedAccounts(clayUsername);
    if (mapped.own && hasAccount(mapped.own)) return { ok: true, linuxUser: mapped.own, created: false };
    var homes = newHomesFolder();
    var taken = [];
    for (var n = 1; n <= ACCOUNT_NAME_TRIES; n++) {
      name = numberedName(base, n);
      var why = whyNameIsTaken(name, mapped.others, homes);
      if (!why) {
        try {
          execFileSync("useradd", ["-m", "-s", "/bin/bash", name], {
            encoding: "utf8",
            timeout: 15000,
            stdio: "pipe",
          });
          if (taken.length) {
            console.log("[os-users] " + JSON.stringify(clayUsername) + " gets the Linux account " + name + ". Not free: " + taken.join(", "));
          }
          return { ok: true, linuxUser: name, created: true };
        } catch (e) {
          if (e.status !== USERADD_NAME_IN_USE) throw e;
          why = "useradd says it is in use";
        }
      }
      taken.push(name + " (" + why + ")");
    }
    throw new Error("no free name from " + base + " to " + name);
  } catch (e) {
    var msg = (e.stderr || e.message || "").trim();
    console.error("[os-users] Failed to provision Linux user " + name + ": " + msg);
    return { error: "Failed to create Linux user " + name + ": " + msg };
  }
}

/**
 * Provision a Linux user account for a Clagentic: Console user: the account,
 * linger and the Claude CLI.
 * Returns { ok: true, linuxUser: "clay-xxx" } or { error: "..." }.
 */
function provisionLinuxUser(clayUsername) {
  var account = createLinuxAccount(clayUsername);
  if (account.error) return account;
  var linuxName = account.linuxUser;
  if (account.created) {
    ensureLinger(linuxName);
    console.log("[os-users] Provisioned Linux user: " + linuxName + " (username: " + JSON.stringify(clayUsername) + ")");
    installClaudeCli(linuxName);
    audit.log("osuser.create", {
      actorId: "system",
      metadata: { username: clayUsername, linuxUser: linuxName },
    });
  }
  return { ok: true, linuxUser: linuxName };
}

// Names the users who are mapped to one account. Nothing is changed.
function reportSharedAccounts(users) {
  var byAccount = new Map();
  users.forEach(function (user) {
    if (!user.linuxUser) return;
    if (!byAccount.has(user.linuxUser)) byAccount.set(user.linuxUser, []);
    byAccount.get(user.linuxUser).push(JSON.stringify(user.username));
  });
  byAccount.forEach(function (names, account) {
    if (names.length < 2) return;
    console.warn("[os-users] The Linux account " + account + " is mapped to more than one user: " + names.join(", ") +
      ". Nothing was changed. An administrator can give one of them another account on the user page.");
  });
}

/**
 * Provision Linux accounts for all users that don't have one yet.
 * usersModule: the users.js module (getAllUsers, updateLinuxUser, etc.)
 * Returns { provisioned: [...], skipped: [...], errors: [...] }.
 */
function provisionAllUsers(usersModule) {
  var users = usersModule.getAllUsers();
  var result = { provisioned: [], skipped: [], errors: [] };
  // The start of the console is what calls this, so this is said once per start.
  reportSharedAccounts(users);

  for (var i = 0; i < users.length; i++) {
    var user = users[i];
    if (user.linuxUser) {
      // Already mapped, verify the Linux user still exists
      if (linuxUserExists(user.linuxUser)) {
        // Ensure Claude CLI is installed for existing users
        var cliPath = "/home/" + user.linuxUser + "/.local/bin/claude";
        if (!fs.existsSync(cliPath)) {
          console.log("[os-users] Claude CLI missing for " + user.linuxUser + ", installing...");
          installClaudeCli(user.linuxUser);
        }
        // Ensure linger is enabled for existing users
        ensureLinger(user.linuxUser);
        result.skipped.push({ id: user.id, username: user.username, linuxUser: user.linuxUser });
        continue;
      }
      // Linux user was deleted externally, re-provision
      console.log("[os-users] Linux user " + user.linuxUser + " no longer exists, re-provisioning for " + JSON.stringify(user.username));
    }

    var provision = provisionLinuxUser(user.username);
    if (provision.ok) {
      // Update the user record with the Linux username
      var data = usersModule.loadUsers();
      for (var j = 0; j < data.users.length; j++) {
        if (data.users[j].id === user.id) {
          data.users[j].linuxUser = provision.linuxUser;
          usersModule.saveUsers(data);
          break;
        }
      }
      result.provisioned.push({ id: user.id, username: user.username, linuxUser: provision.linuxUser });
    } else {
      result.errors.push({ id: user.id, username: user.username, error: provision.error });
    }
  }

  return result;
}

/**
 * Grant ACL access on a project directory to ALL users with linuxUser mappings.
 * Used when a project becomes public.
 * usersModule: the users.js module (getAllUsers, etc.)
 * Every account is tried. Returns { ok: true }, or the result of the first
 * grant that did not work.
 */
function grantAllUsersAccess(projectPath, usersModule) {
  var allUsers = usersModule.getAllUsers();
  var result = { ok: true };
  for (var i = 0; i < allUsers.length; i++) {
    if (allUsers[i].linuxUser) {
      var granted = grantProjectAccess(projectPath, allUsers[i].linuxUser);
      if (result.ok) result = granted;
    }
  }
  return result;
}

/**
 * Deactivate (lock) a Linux user account.
 * The account and home directory are preserved, but login is disabled.
 */
function deactivateLinuxUser(linuxUsername) {
  try {
    if (!isSafeLinuxUsername(linuxUsername)) throw new Error("Invalid Linux username");
    execFileSync("usermod", ["-L", linuxUsername], { encoding: "utf8", timeout: 5000, stdio: "pipe" });
    console.log("[os-users] Deactivated Linux user: " + linuxUsername);
    return { ok: true };
  } catch (e) {
    var msg = (e.stderr || e.message || "").trim();
    console.error("[os-users] Failed to deactivate Linux user " + linuxUsername + ": " + msg);
    return { error: "Failed to deactivate Linux user " + linuxUsername + ": " + msg };
  }
}

/**
 * Ensure the shared projects directory exists. `dir` defaults to the
 * os-users-mode directory from the shared resolver, which prefers an existing
 * legacy directory and never moves it.
 */
function ensureProjectsDir(dir) {
  dir = dir || require("./projects-dir").resolveProjectsDir({ config: { osUsers: true }, realHome: "" }).dir;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o711 });
  } else {
    // Tighten permissions if directory already exists (prevent listing by other users)
    try { fs.chmodSync(dir, 0o711); } catch (e) {}
  }
}

module.exports = {
  OsUserError: OsUserError,
  OS_USER_ERROR: ERR,
  checkAclSupport: checkAclSupport,
  resolveOsUserInfo: resolveOsUserInfo,
  resolveOsUserInfoByUid: resolveOsUserInfoByUid,
  resolveOwnerAccount: resolveOwnerAccount,
  resolveUserAccount: resolveUserAccount,
  asUser: asUser,
  howItFailed: howItFailed,
  fsAsUser: fsAsUser,
  setUpSessionFolder: setUpSessionFolder,
  removeFolders: removeFolders,
  grantProjectAccess: grantProjectAccess,
  revokeProjectAccess: revokeProjectAccess,
  linuxUserExists: linuxUserExists,
  createLinuxAccount: createLinuxAccount,
  provisionLinuxUser: provisionLinuxUser,
  provisionAllUsers: provisionAllUsers,
  grantAllUsersAccess: grantAllUsersAccess,
  deactivateLinuxUser: deactivateLinuxUser,
  ensureProjectsDir: ensureProjectsDir,
  isHomeDirectory: isHomeDirectory,
  isOwnerLockedProject: isOwnerLockedProject,
  isInsideOwnHome: isInsideOwnHome,
  getLinuxUserHome: getLinuxUserHome,
  getLinuxUserUid: getLinuxUserUid,
};

