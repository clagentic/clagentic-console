// file-access-report.js — What is told, in os-users mode, when the access to a
// project's files did not follow a change of who has access to the project:
// who can still open them, who did not get them and which files were left as
// they are. Built from what project-shares.js returns.

// People with the same reason stand in one entry, each person once.
function byReason() {
  var entries = new Map();
  var seen = new Set();
  return {
    add: function (reason, person) {
      if (seen.has(person)) return;
      seen.add(person);
      if (!entries.has(reason)) entries.set(reason, []);
      entries.get(reason).push(person);
    },
    list: function () {
      return Array.from(entries, function (entry) { return { people: entry[1], reason: entry[0] }; });
    },
  };
}

// deps: users (lib/users.js), access(slug) -> the project's access record.
function createFileAccessReport(deps) {
  var users = deps.users;

  // A person by their display name with the Linux account, as the pages name them.
  function label(linuxUser, known) {
    var user = known || users.getAllUsers().find(function (u) { return u.linuxUser === linuxUser; });
    return user ? (user.displayName || user.username) + " (" + linuxUser + ")" : linuxUser;
  }

  // `grant` is the result of the run that gives, if one was made; `removals`
  // are [{ user, result }]. Undefined when there is nothing to say.
  function describe(slug, grant, removals) {
    var record = deps.access(slug);
    var kept = byReason();
    var notGiven = byReason();
    removals.forEach(function (removal) {
      var result = removal.result;
      // Somebody who may still open the project has not kept anything.
      if (result.ok || result.skipped || users.canAccessProject(removal.user.id, record, removal.user)) return;
      kept.add(result.reason, label(removal.user.linuxUser, removal.user));
    });
    ((grant && grant.notGiven) || []).forEach(function (failure) {
      failure.names.forEach(function (name) { notGiven.add(failure.reason, label(name)); });
    });
    var told = {};
    if (kept.list().length) told.kept = kept.list();
    if (notGiven.list().length) told.notGiven = notGiven.list();
    if (grant && grant.leftOut) told.leftOut = grant.leftOut;
    if (Object.keys(told).length) return told;
  }

  // The answer of a callback that changed who has access.
  function answer(slug, grant, removals) {
    var told = describe(slug, grant, removals || []);
    return told ? { ok: true, fileAccess: told } : { ok: true };
  }

  return { answer: answer };
}

module.exports = { createFileAccessReport: createFileAccessReport };
