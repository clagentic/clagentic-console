// file-access-report.js — What is told, in os-users mode, when the access to a
// project's files did not follow a change of who has access to the project:
// who can still open them, who did not get them and which files were left as
// they are. Built from what project-shares.js returns.

var logSwallowed = require("./log-swallowed").logSwallowed;

// A failure that names nobody counts once for each reason.
function keyOf(pair) { return pair[0] || "\n" + pair[1]; }

// The field: people with the same reason in one entry, each once, without what
// `said` already names. Undefined when there is nothing to say.
function field(found, said) {
  var told = {};
  ["kept", "notGiven"].forEach(function (key) {
    var seen = new Set((said ? said[key] : []).map(keyOf));
    var byReason = new Map();
    found[key].forEach(function (pair) {
      if (seen.has(keyOf(pair))) return;
      seen.add(keyOf(pair));
      byReason.set(pair[1], (byReason.get(pair[1]) || []).concat(pair[0] || []));
    });
    if (byReason.size) told[key] = Array.from(byReason, function (entry) { return { people: entry[1], reason: entry[0] }; });
  });
  if (found.leftOut && !(said && said.leftOut && said.leftOut.count >= found.leftOut.count)) told.leftOut = found.leftOut;
  if (Object.keys(told).length) return told;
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
  // are [{ user, result }]; the people are [name, reason].
  function find(slug, grant, removals) {
    var record = deps.access(slug);
    // Somebody who may still open the project has not kept anything.
    var kept = removals.filter(function (removal) {
      return !removal.result.ok && !removal.result.skipped && !users.canAccessProject(removal.user.id, record, removal.user);
    }).map(function (removal) { return [label(removal.user.linuxUser, removal.user), removal.result.reason]; });
    var notGiven = [];
    ((grant && grant.notGiven) || []).forEach(function (failure) {
      // Some of several may have access all the same, so none of them is named.
      if (failure.unsure) return notGiven.push([null, failure.reason]);
      failure.names.forEach(function (name) { notGiven.push([label(name), failure.reason]); });
    });
    return { kept: kept, notGiven: notGiven, leftOut: grant && grant.leftOut };
  }

  // The answer of a callback that changed who has access. `later` resolves with
  // what the runs that do not hold up the console add to it, if anything.
  function answer(slug, grant, removals) {
    removals = removals || [];
    var runs = [grant].concat(removals.map(function (removal) { return removal.result; }));
    if (!runs.some(Boolean)) return { ok: true };
    // The change is saved by now, so it is answered ok whatever happens here.
    try {
      var found = find(slug, grant, removals);
      var later = Promise.all(runs.map(function (run) { return run && run.settled; })).then(function (ends) {
        var removed = removals.map(function (removal, i) { return { user: removal.user, result: ends[i + 1] }; });
        return field(find(slug, ends[0], removed), found);
      });
      var told = field(found);
      return told ? { ok: true, fileAccess: told, later: later } : { ok: true, later: later };
    } catch (e) {
      logSwallowed("os-users", "looking up what did not follow on " + slug, e);
      return { ok: true };
    }
  }

  return { answer: answer, label: function (linuxUser) { return label(linuxUser); } };
}

module.exports = { createFileAccessReport: createFileAccessReport, tellLater: tellLater };
