// file-access-report.js — What is told, in os-users mode, when the access to a
// project's files did not follow a change of who has access to the project:
// who can still open them, who did not get them and which files were left as
// they are. Built from what project-shares.js returns.

var logSwallowed = require("./log-swallowed").logSwallowed;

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

// What `all` says that `said` did not.
function added(all, said) {
  if (!all) return;
  var more = {};
  ["kept", "notGiven"].forEach(function (key) {
    var before = new Set(((said && said[key]) || []).reduce(function (people, entry) { return people.concat(entry.people); }, []));
    var rest = (all[key] || []).map(function (entry) {
      return { people: entry.people.filter(function (person) { return !before.has(person); }), reason: entry.reason };
    }).filter(function (entry) { return entry.people.length; });
    if (rest.length) more[key] = rest;
  });
  if (all.leftOut && !(said && said.leftOut && said.leftOut.count >= all.leftOut.count)) more.leftOut = all.leftOut;
  if (Object.keys(more).length) return more;
}

// Sends what the later runs added to the person who made the change, on their
// open pages. `send(userId, msg)` reaches those.
function tellLater(result, send, userId, slug) {
  if (!result || !result.later || !send) return;
  result.later.then(function (fileAccess) {
    if (fileAccess) send(userId, { type: "project_file_access", slug: slug, fileAccess: fileAccess });
  }).catch(function (e) {
    logSwallowed("os-users", "telling what did not follow on " + slug, e);
  });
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

  // The answer of a callback that changed who has access. `later` resolves with
  // what the runs that do not hold up the console add to it, if anything.
  function answer(slug, grant, removals) {
    removals = removals || [];
    var told = describe(slug, grant, removals);
    var result = told ? { ok: true, fileAccess: told } : { ok: true };
    var runs = [grant].concat(removals.map(function (removal) { return removal.result; }));
    if (!runs.some(Boolean)) return result;
    result.later = Promise.all(runs.map(function (run) { return run && run.settled; })).then(function (ends) {
      var removed = removals.map(function (removal, i) { return { user: removal.user, result: ends[i + 1] }; });
      return added(describe(slug, ends[0], removed), told);
    });
    return result;
  }

  return { answer: answer };
}

module.exports = { createFileAccessReport: createFileAccessReport, tellLater: tellLater };
