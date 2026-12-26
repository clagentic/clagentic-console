// project-shares.js — Who is given access to a project's folder in os-users
// mode, by whom, and who it is taken from.
//
// Every account shares its own files: setfacl runs as an account in the
// project's real folder and sets the entries of everybody who has access in
// one call, so the kernel leaves alone what belongs to somebody else.

var fs = require("fs");
var path = require("path");
var childProcess = require("child_process");
var linkRule = require("./link-rule");
var osUsers = require("./os-users");
var logText = require("./log-field").logText;
var logSwallowed = require("./log-swallowed").logSwallowed;

var RUN_LIMIT_MS = 30000;
var RUN_ANSWER_BYTES = 64 * 1024 * 1024;
var REFUSED = /^setfacl: (.*): (?:Operation not permitted|Permission denied)$/;
// An entry that went away while the run was under way: nothing to share.
var VANISHED = /^setfacl: .*: No such file or directory$/;
var NAMED_LEFT_OUT = 5;

// Who was given each project since the console started, with its real folder.
var _aclGrantCache = Object.create(null);
// The runs of a project that do not hold up the console, one after the other.
var queues = new Map();
// For each account name, the newest of what happened to it in a folder: given
// or taken away, with a running number.
var changes = new Map();
var changeCount = 0;
var hardLinksLookedAt = false;

// Named once for each start of the console.
function sayHardLinkSetting() {
  if (hardLinksLookedAt) return;
  hardLinksLookedAt = true;
  try {
    if (fs.readFileSync("/proc/sys/fs/protected_hardlinks", "utf8").trim() === "0") {
      console.warn("[os-users] fs.protected_hardlinks is 0 on this host; set it to 1.");
    }
  } catch (e) {
    logSwallowed("os-users", "reading fs.protected_hardlinks", e);
  }
}

function holds(folder, other) {
  return other === folder || other.indexOf(folder + path.sep) === 0;
}

function noteChange(name, folder, taken) {
  if (!changes.has(name)) changes.set(name, new Map());
  var change = { number: ++changeCount, taken: taken, failed: null };
  changes.get(name).set(folder, change);
  return change;
}

// Of what happened in the folders that hold `real`, the newest decides. What
// happened in a folder nested in one says nothing about the outer one.
function newestChange(real, name) {
  var newest = null;
  (changes.get(name) || new Map()).forEach(function (change, folder) {
    if (holds(folder, real) && (!newest || change.number > newest.number)) newest = change;
  });
  return newest;
}

function isRemoved(real, name) {
  var newest = newestChange(real, name);
  return !!newest && newest.taken;
}

function aclCacheKey(projectPath, linuxUser) {
  return path.resolve(projectPath) + "::" + linuxUser;
}

// Why a home directory is left out of an access grant or revoke.
var HOME_SKIPPED = "home directory, skipped";

// The accounts that have access to `project` (its ownerId, allowedUsers and
// visibility), by the user records `users` holds now.
function namesWithAccess(project, users) {
  var records = [project.ownerId].concat(project.allowedUsers || []).filter(Boolean)
    .map(function (id) { return users.findUserById(id); });
  if (project.visibility === "public") records = records.concat(users.getAllUsers());
  return Array.from(new Set(records.map(function (user) { return user && user.linuxUser; }).filter(Boolean)));
}

// Uid 0 and the console's own account: what belongs to them is shared by the
// console itself.
function keeperUids() {
  return [0, process.geteuid()];
}

// The project's real folder, found by the link rule and held open. Returns
// { folder: { fd, uid }, real, links }, or { reason } with nothing left open.
function openProject(projectPath) {
  var folder = null;
  try {
    var found = linkRule.followLinks(projectPath);
    folder = linkRule.openEntry(found.real, fs.constants.O_DIRECTORY);
    var refusal = linkRule.linkRefusal(found.links, folder.uid);
    if (!refusal) return { folder: folder, real: found.real, links: found.links };
    fs.closeSync(folder.fd);
    return { reason: refusal };
  } catch (e) {
    if (folder) fs.closeSync(folder.fd);
    return { reason: "the real folder cannot be established: " + e.message };
  }
}

// Logs a failed setfacl and returns it as a result. A start that fails with
// ENOENT is a missing program: the folder it starts in is held open. So is exit
// status 127 of a start that goes through another program.
function setfaclFailure(e, what) {
  if (e.code === "ENOENT" || e.status === 127 || e.code === 127) {
    console.error("[os-users] setfacl is not installed. ACL support is required for OS user isolation.");
    console.error("[os-users] Install it with: " + osUsers.getAclInstallCommand());
    return { ok: false, reason: "setfacl is not installed" };
  }
  // What setfacl says can hold the names of entries.
  var said = e.code === "ETIMEDOUT" || e.killed ? "setfacl did not end in " + RUN_LIMIT_MS / 1000 + " seconds"
    : logText(String(e.stderr || e.message || "").trim(), 500);
  console.error("[os-users] Failed to " + what + ": " + said);
  return { ok: false, reason: said };
}

var ENTRY_LINE = /^(default:)?(user|group|mask|other):([0-9]*):([r-])([w-])([x-])(\s*#effective:[r-][w-][x-])?$/;

// The access entries of `target` itself, as getfacl prints them with numbers,
// without the default ones: [{ kind, id, write }], `id` null for the unnamed
// ones. Throws when getfacl is missing, fails or answers something else.
function accessEntries(target, cwd) {
  var output;
  try {
    output = childProcess.execFileSync("getfacl", ["--numeric", "--omit-header", "--absolute-names", "--", target], {
      cwd: cwd,
      encoding: "utf8",
      timeout: RUN_LIMIT_MS,
      stdio: "pipe",
      env: Object.assign({}, process.env, { LC_ALL: "C" }),
    });
  } catch (e) {
    if (e.code === "ENOENT") throw new Error("getfacl is not installed");
    throw new Error("getfacl failed: " + String(e.stderr || e.message).trim().split("\n")[0]);
  }
  var entries = [];
  var understood = output.split("\n").every(function (line) {
    if (!line.trim() || line[0] === "#") return true;
    var found = ENTRY_LINE.exec(line.trim());
    if (found && !found[1]) entries.push({ kind: found[2], id: found[3] ? Number(found[3]) : null, write: found[5] === "w" });
    return !!found;
  });
  var unnamed = entries.filter(function (entry) { return entry.id === null; }).map(function (entry) { return entry.kind; });
  var named = entries.length > unnamed.length;
  if (!understood || ["user", "group", "other"].concat(named ? ["mask"] : []).some(function (kind) { return unnamed.indexOf(kind) === -1; })) {
    throw new Error("what getfacl answers is not understood");
  }
  return entries;
}

// Why no access is given behind one of `links`: a folder above it has an entry
// in force that lets a named account or group write, other than uid 0, the
// console's account or the link's owner; or that cannot be told. Undefined
// otherwise. A default entry gives nobody a right on its folder.
function linkEntryRefusal(links, real) {
  var remedy = ". Add the project by its real path: " + real;
  var read = new Map();
  for (var i = 0; i < links.length; i++) {
    var trusted = keeperUids().concat(links[i].uid);
    var folder = links[i].path;
    do {
      folder = path.dirname(folder);
      try {
        if (!read.has(folder)) read.set(folder, accessEntries(folder, "/"));
      } catch (e) {
        return "the link " + links[i].path + " cannot be checked, because " + e.message + remedy;
      }
      var entries = read.get(folder);
      var mask = entries.find(function (entry) { return entry.kind === "mask"; });
      var writes = entries.some(function (entry) {
        if (entry.id === null || !entry.write || !mask.write) return false;
        return entry.kind === "group" || trusted.indexOf(entry.id) === -1;
      });
      if (writes) return "the link " + links[i].path + " lies in " + folder + ", where an access entry lets another account write" + remedy;
    } while (folder !== path.dirname(folder));
  }
}

// The accounts behind `names`. A name that cannot be resolved gets no run.
// `known` holds those already looked up.
function resolvePeople(names, known) {
  var people = [];
  var missing = [];
  Array.from(new Set(names)).forEach(function (name) {
    if (!osUsers.isSafeLinuxUsername(name)) return missing.push({ name: name, reason: "invalid Linux username" });
    try {
      if (!known.has(name)) known.set(name, osUsers.resolveOsUserInfo(name));
      people.push({ name: name, uid: known.get(name).uid, info: known.get(name) });
    } catch (e) {
      missing.push({ name: name, reason: e.message });
    }
  });
  return { people: people, missing: missing };
}

// What one run is started with. `run.info` is null for the console's own
// account.
function command(run, folder, names) {
  var entries = names.map(function (name) { return "u:" + name + ":rwX,d:u:" + name + ":rwX"; }).join(",");
  var args = ["-R", "-m", entries, "."];
  var options = {
    cwd: "/proc/self/fd/" + folder.fd,
    encoding: "utf8",
    timeout: RUN_LIMIT_MS,
    killSignal: "SIGKILL",
    maxBuffer: RUN_ANSWER_BYTES,
    stdio: "pipe",
  };
  if (run.info) return osUsers.asUser(run.info, "setfacl", args, Object.assign(options, { env: { LC_ALL: "C" } }));
  options.env = Object.assign({}, process.env, { LC_ALL: "C" });
  return { command: "setfacl", args: args, options: options };
}

function failed(round, names, e) {
  var result = setfaclFailure(e, "grant ACL access for " + names.join(", ") + " on " + round.project);
  round.reason = round.reason || result.reason;
  round.notGiven.push({ names: names, reason: result.reason, unsure: names.length > 1 });
  names.forEach(function (name) { delete _aclGrantCache[aclCacheKey(round.project, name)]; });
}

// What the lines of a refused run mean: the entries it could not change that
// belong to an account without access, as [path, uid]. An entry of the run's own
// account that it cannot open goes to `round.closed`, and one that vanished is
// nobody's. Undefined when a line is something else or any other refusal of its
// own, the project's folder included; the console's own run knows vanished only.
function refusedEntries(round, run, lines) {
  if (!lines.length) return;
  var refused = [];
  var understood = lines.every(function (line) {
    if (VANISHED.test(line)) return true;
    var found = run.info && REFUSED.exec(line);
    if (!found) return false;
    var name = found[1].replace(/\\([0-7]{3})/g, function (all, code) { return String.fromCharCode(parseInt(code, 8)); });
    var uid;
    try {
      uid = fs.lstatSync("/proc/self/fd/" + round.folder.fd + "/" + name).uid;
    } catch (gone) {
      return gone.code === "ENOENT";
    }
    var own = name.replace(/^\.\//, "");
    if (uid === run.uid) return own !== "." && /Permission denied$/.test(line) && !!round.closed.add(own);
    if (!round.covered.has(uid)) refused.push([name.replace(/^\.\//, ""), uid]);
    return true;
  });
  if (understood) return refused;
}

// Takes the end of a run into `round`; `end` is { status, signal, stderr,
// error }, `error` for a run that could not be made or did not end in time.
// The lines it says decide, not the number it ends with: they are read after
// every end of its own. Returns false for a failed run.
function takeEnd(round, run, names, end) {
  if (end.error || end.signal) {
    failed(round, names, end.error || { message: "setfacl was ended by " + end.signal });
    return false;
  }
  var lines = String(end.stderr || "").split("\n").filter(Boolean);
  var refused = refusedEntries(round, run, lines);
  if (refused) {
    refused.forEach(function (entry) { round.leftOut.set(entry[0], entry[1]); });
    return true;
  }
  if (end.status === 0 && !lines.some(function (line) { return REFUSED.test(line); })) return true;
  failed(round, names, { status: end.status, stderr: end.stderr, message: "setfacl ended with status " + end.status });
  return false;
}

function accountName(uid) {
  try {
    return osUsers.resolveOsUserInfoByUid(uid, { primaryGroupOnly: true }).user;
  } catch (e) {
    return "uid " + uid;
  }
}

function logLeftOut(round) {
  if (round.closed.size) {
    console.warn("[os-users] Access on " + round.project + ": entries the account that owns them cannot open were left as they are: " +
      Array.from(round.closed).slice(0, NAMED_LEFT_OUT).map(function (name) { return logText(name); }).join(", "));
  }
  if (!round.leftOut.size) return;
  var named = leftOutOf(round).entries.map(function (entry) { return entry.name + " (" + entry.owner + ")"; });
  console.warn("[os-users] Access on " + round.project + ": " + round.leftOut.size +
    " entries belong to another account and were left as they are, for example " + named.join(", ") +
    ". To share one, give it to the project's owner with chown.");
}

function leftOutOf(round) {
  return {
    count: round.leftOut.size,
    entries: Array.from(round.leftOut).slice(0, NAMED_LEFT_OUT).map(function (entry) {
      return { name: logText(entry[0]), owner: accountName(entry[1]) };
    }),
  };
}

// The names a run of `round` sets entries for, asked when its turn comes. In a
// folder the console shares itself, its own run names only those who have no
// entry on the folder yet, so it is not repeated for a person.
function namesNow(round, run) {
  var people = resolvePeople(round.who().concat(round.session || []), round.known).people.filter(function (person) {
    return !isRemoved(round.real, person.name);
  });
  if (!run.info) {
    var entries = accessEntries(".", "/proc/self/fd/" + round.folder.fd);
    people = people.filter(function (person) {
      return !entries.some(function (entry) { return entry.kind === "user" && entry.id === person.uid; });
    });
  }
  return people.map(function (person) { return person.name; });
}

function runNow(round, run) {
  var names = [];
  try {
    names = namesNow(round, run);
    if (!names.length) return;
    var start = command(run, round.folder, names);
    var ran = childProcess.spawnSync(start.command, start.args, start.options);
    if (takeEnd(round, run, names, ran)) console.log("[os-users] Granted ACL access for " + names.join(", ") + " on " + round.project);
  } catch (e) {
    failed(round, names.length ? names : [round.session || "everybody"], e);
  }
}

function runLater(round, run) {
  return new Promise(function (resolve) {
    var names = [];
    function over() {
      // Access taken away while this run set it is taken away once more.
      names.filter(function (name) { return isRemoved(round.real, name); }).forEach(function (name) {
        try {
          removeEntries(round.folder, name);
        } catch (removal) {
          // Said to who took the access away, not to who gave it.
          newestChange(round.real, name).failed = setfaclFailure(removal, "revoke ACL access for " + name + " on " + round.project);
        }
      });
      resolve();
    }
    try {
      names = namesNow(round, run);
      // A person whose access has gone by now gets no run of their own.
      if (run.name && names.indexOf(run.name) === -1) return over();
      var start = command(run, round.folder, names);
      childProcess.execFile(start.command, start.args, start.options, function (e, stdout, stderr) {
        // A number is the status the run ended with itself.
        var broke = e && typeof e.code !== "number" && !e.signal ? e : null;
        takeEnd(round, run, names, {
          status: e ? e.code : 0,
          signal: e && !e.killed ? e.signal : null,
          stderr: stderr,
          error: e && e.killed ? e : broke,
        });
        over();
      });
    } catch (e) {
      failed(round, names, e);
      over();
    }
  });
}

// Why the console does not share a folder of uid 0 or of its own account:
// only one that no other account can rename or replace. Undefined when it does.
function keptFolderRefusal(folder, real) {
  if (keeperUids().indexOf(folder.uid) === -1) return;
  var why = linkRule.linkRefusal([{ path: real, uid: folder.uid }], folder.uid);
  if (why) {
    return why.replace(/^the link /, "the folder ") +
      ". Hand it to the project's owner (chown -R <account> " + real + ")";
  }
}

// The runs of one grant: the folder owner's, which the session or the act
// needs before it goes on, and one for each other person, or only for the
// person whose session starts.
function runsFor(folderUid, people, session) {
  var keepers = keeperUids();
  var first = { uid: folderUid, info: keepers.indexOf(folderUid) === -1 ? osUsers.resolveOsUserInfoByUid(folderUid) : null };
  var others = people.filter(function (person) {
    return keepers.indexOf(person.uid) === -1 && person.uid !== folderUid && (!session || person.name === session);
  });
  return { first: first, others: others };
}

// Adds to a result what only the console reads. It is left out when a result is
// compared or printed.
function carrying(result, key, value) {
  return Object.defineProperty(result, key, { value: value });
}

// Done; done with entries left out; or failed, with who got nothing and why.
function outcome(round) {
  if (round.reason) return carrying({ ok: false, reason: round.reason }, "notGiven", round.notGiven.slice());
  return round.leftOut.size ? { ok: true, leftOut: leftOutOf(round) } : { ok: true };
}

// `result.settled` resolves with the outcome of every run, also those that do
// not hold up the console.
function withSettled(result, settled) {
  return carrying(result, "settled", settled || Promise.resolve(result));
}

function share(projectPath, who, session) {
  function skipHome() {
    console.log("[os-users] Skipping ACL for home directory: " + projectPath);
    return withSettled(carrying({ ok: false, reason: HOME_SKIPPED }, "skipped", true));
  }
  function refuse(names, reason) {
    console.error("[os-users] ACL access for " + names.join(", ") + " not granted on " + projectPath + ": " + reason);
    return withSettled(carrying({ ok: false, reason: reason }, "notGiven", [{ names: names, reason: reason, unsure: names.length > 1 }]));
  }
  if (osUsers.isHomeDirectory(projectPath)) return skipHome();
  sayHardLinkSetting();

  var names, people;
  try {
    names = Array.from(new Set(who().concat(session || [])));
  } catch (e) {
    return refuse([session || "everybody"], "who has access cannot be told: " + e.message);
  }
  var known = new Map();
  var resolved = resolvePeople(names, known);
  people = resolved.people;
  var missing = resolved.missing.filter(function (m) { return !session || m.name === session; });
  if (!people.length && !missing.length) return withSettled({ ok: true });
  if (session && missing.length) return refuse([session], missing[0].reason);

  var opened = openProject(projectPath);
  if (opened.reason) return refuse(names, opened.reason);
  var folder = opened.folder;
  var round = { project: projectPath, real: opened.real, folder: folder, who: who, session: session, reason: null, notGiven: [], leftOut: new Map(), closed: new Set(), covered: new Set(), known: known };
  names.forEach(function (name) { noteChange(name, opened.real, false); });
  missing.forEach(function (m) {
    round.reason = m.name + ": " + m.reason;
    round.notGiven.push({ names: [m.name], reason: m.reason });
    console.error("[os-users] ACL access not granted to " + m.name + " on " + projectPath + ": " + m.reason);
  });
  var runs;
  try {
    if (osUsers.isHomeDirectory(opened.real)) {
      fs.closeSync(folder.fd);
      return skipHome();
    }
    // The folder judged here is the one held open for every run.
    var why = linkEntryRefusal(opened.links, opened.real) || keptFolderRefusal(folder, opened.real);
    if (why) {
      fs.closeSync(folder.fd);
      return refuse(names, why);
    }
    if (!people.length) {
      fs.closeSync(folder.fd);
      return withSettled(outcome(round));
    }
    runs = runsFor(folder.uid, people, session);
    var accounts = people.map(function (person) { return person.uid; }).concat(runs.first.uid)
      .filter(function (uid) { return keeperUids().indexOf(uid) === -1; });
    // In a folder the console shares itself, the files of uid 0 and of the
    // console's account are its own to share, at its one run.
    if (keeperUids().indexOf(folder.uid) !== -1) accounts = accounts.concat(keeperUids());
    accounts.forEach(function (uid) { round.covered.add(uid); });
  } catch (e) {
    fs.closeSync(folder.fd);
    return refuse(names, e.message);
  }

  runNow(round, runs.first);
  if (!round.reason) {
    (session ? [session] : people.map(function (p) { return p.name; })).forEach(function (name) {
      _aclGrantCache[aclCacheKey(projectPath, name)] = opened.real;
    });
  }
  var result = outcome(round);
  if (!runs.others.length) {
    logLeftOut(round);
    fs.closeSync(folder.fd);
    return withSettled(result);
  }
  var chain = queues.get(opened.real) || Promise.resolve();
  runs.others.forEach(function (run) {
    chain = chain.then(function () { return runLater(round, run); });
  });
  var settled = chain.then(function () {
    logLeftOut(round);
    fs.closeSync(folder.fd);
    return outcome(round);
  });
  queues.set(opened.real, settled);
  return withSettled(result, settled);
}

/**
 * Give access to a project's folder at an act: somebody is given access, or the
 * project is added, created, cloned, handed over or made public. `who` returns
 * the account names with access, and is asked again before each later run.
 * Home directories are left out.
 * Returns { ok: true }; { ok: true, leftOut: { count, entries: [{ name, owner }] } }
 * for entries of accounts without access, which were left as they are; or
 * { ok: false, reason }. `settled` resolves with the same for all runs.
 */
function grantProjectAccess(projectPath, who) {
  return share(projectPath, who, null);
}

/**
 * Give the person whose session starts access to the project, once for each
 * person and project while the console runs. `who` is as above; the person is
 * given access whether it names them or not.
 */
function grantSessionAccess(projectPath, linuxUser, who) {
  if (_aclGrantCache[aclCacheKey(projectPath, linuxUser)]) return withSettled({ ok: true });
  return share(projectPath, who, linuxUser);
}

/**
 * Revoke a Linux user's ACL access from a project directory, in its real
 * folder. A home directory is skipped only when it is the project's own path.
 * Returns { ok: true }, or { ok: false, reason } when access was not revoked.
 * `settled` resolves with the same once the runs that were under way for the
 * folder, and for the folders inside it, have ended.
 */
function revokeProjectAccess(projectPath, linuxUser) {
  if (osUsers.isHomeDirectory(projectPath)) {
    console.log("[os-users] Skipping ACL revoke for home directory: " + projectPath);
    return withSettled(carrying({ ok: false, reason: HOME_SKIPPED }, "skipped", true));
  }
  if (!osUsers.isSafeLinuxUsername(linuxUser)) {
    console.error("[os-users] Invalid Linux username for ACL revoke: " + linuxUser);
    return withSettled({ ok: false, reason: "invalid Linux username" });
  }
  delete _aclGrantCache[aclCacheKey(projectPath, linuxUser)];
  var opened = openProject(projectPath);
  var real = opened.real || path.resolve(projectPath);
  var change = noteChange(linuxUser, real, true);
  // Their entries below go too, so a project nested there gives them anew.
  Object.keys(_aclGrantCache).forEach(function (key) {
    if (key.endsWith("::" + linuxUser) && holds(real, _aclGrantCache[key])) delete _aclGrantCache[key];
  });
  var underWay = Promise.all(Array.from(queues).filter(function (q) { return holds(real, q[0]); }).map(function (q) { return q[1]; }));
  function done(result) {
    return withSettled(result, underWay.then(function () { return change.failed || result; }));
  }
  if (opened.reason) {
    console.error("[os-users] ACL access for " + linuxUser + " was not changed on " + projectPath + ": " + opened.reason);
    return done({ ok: false, reason: opened.reason });
  }
  try {
    removeEntries(opened.folder, linuxUser);
    console.log("[os-users] Revoked ACL access for " + linuxUser + " on " + projectPath);
    return done({ ok: true });
  } catch (e) {
    return done(setfaclFailure(e, "revoke ACL access for " + linuxUser + " on " + projectPath));
  } finally {
    fs.closeSync(opened.folder.fd);
  }
}

// Takes the person's entries away below the open folder, as the console.
function removeEntries(folder, linuxUser) {
  // The mask stays as it is (-n): working it out anew can open a file to others.
  [["-R", "-n", "-x", "u:" + linuxUser], ["-R", "-n", "-d", "-x", "u:" + linuxUser]].forEach(function (options) {
    childProcess.execFileSync("setfacl", options.concat("."), {
      cwd: "/proc/self/fd/" + folder.fd,
      encoding: "utf8",
      timeout: RUN_LIMIT_MS,
      stdio: "pipe",
    });
  });
}

module.exports = {
  namesWithAccess: namesWithAccess,
  grantProjectAccess: grantProjectAccess,
  grantSessionAccess: grantSessionAccess,
  revokeProjectAccess: revokeProjectAccess,
};
