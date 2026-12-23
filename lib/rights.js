"use strict";

// rights.js - whether a person may still have what is open or running in their
// name, read from the stores as they are now. The answer is "yes", "no" or
// "unknown". Only "no" ends anything. "unknown", a store that cannot be read,
// refuses a new request and leaves what runs alone.

var NO_TURN = "This session takes no new messages because its owner no longer has access to this project. To go on, start a session of your own.";
var UNCHECKED_TURN = "Nothing was started because the access of this session's owner could not be checked. The reason is in the log of the console.";

var SCHEDULE_REASONS = {
  deleted: "its person no longer has a user account.",
  project: "its person no longer has access to this project.",
  permission: "its person may no longer use scheduled tasks.",
  unchecked: "the access of its person could not be checked.",
};

function messageOf(e) {
  return e && e.message ? e.message : String(e);
}

// o: { users, projectAccess, osUsers, projects: Map(slug -> project context) }
function createRights(o) {
  var users = o.users;
  var projectAccess = o.projectAccess;

  // One read of the user file, or null when nothing can be told from it.
  function snapshot() {
    try {
      if (!projectAccess.isMultiUser()) return { single: true };
      return { users: users.readStoredUsers().users };
    } catch (e) {
      console.error("[rights] the user file cannot be read, so nothing that runs is ended: " + messageOf(e));
      return null;
    }
  }

  // { may, why?, user? } for a person on a project, and for one permission when
  // it is named. A slug of null asks only whether the person exists.
  function judge(snap, userId, slug, permission) {
    if (!snap) return { may: "unknown" };
    if (snap.single || !userId) return { may: "yes" };
    var user = snap.users.find(function (u) { return u.id === userId; });
    if (!user) return { may: "no", why: "deleted" };
    try {
      if (slug) {
        var access = projectAccess.resolve(slug);
        if (!access) {
          console.error("[rights] the access record of " + slug + " cannot be read, so nothing that runs there is ended");
          return { may: "unknown" };
        }
        if (!users.canAccessProject(userId, access, user)) return { may: "no", why: "project", user: user };
      }
      if (permission && !users.getEffectivePermissions(user, o.osUsers)[permission]) return { may: "no", why: "permission", user: user };
    } catch (e) {
      console.error("[rights] access could not be checked, so nothing that runs is ended: " + messageOf(e));
      return { may: "unknown" };
    }
    return { may: "yes", user: user };
  }

  function ask(userId, slug, permission) {
    return judge(snapshot(), userId, slug, permission);
  }

  // Why a session of this owner takes no turn, or null when it may.
  function turnRefusal(slug, ownerId) {
    if (!ownerId) return null;
    var may = ask(ownerId, slug).may;
    if (may === "yes") return null;
    return may === "no" ? NO_TURN : UNCHECKED_TURN;
  }

  // Why a loop or schedule of this person does not run, or null when it does.
  // One without a person has nobody to ask about. knownOnly leaves out "could
  // not be checked", for a list, which refuses nothing.
  function scheduleRefusal(slug, personId, knownOnly) {
    if (!personId) return null;
    var answer = ask(personId, slug, "scheduledTasks");
    if (answer.may === "yes" || (knownOnly && answer.may !== "no")) return null;
    return SCHEDULE_REASONS[answer.may === "no" ? answer.why : "unchecked"];
  }

  // Every project takes its connections out before any project acts, so that
  // nothing sent while acting reaches a connection that is about to close.
  function eachProject(cut) {
    var finishers = [];
    o.projects.forEach(function (project, slug) {
      try {
        finishers.push({ slug: slug, finish: cut(project) });
      } catch (e) {
        console.error("[rights] " + slug + ": could not look at what is open: " + messageOf(e));
      }
    });
    finishers.forEach(function (f) {
      try {
        f.finish();
      } catch (e) {
        console.error("[rights] " + f.slug + ": could not end what is open: " + messageOf(e));
      }
    });
  }

  // Looks at everything open or running and ends what its person has no right
  // to any more. Called after every change of rights; it needs no knowledge of
  // what changed.
  function look() {
    var snap = snapshot();
    if (!snap || snap.single) return;
    var answer = function (userId, slug, permission) { return judge(snap, userId, slug, permission); };
    eachProject(function (project) { return project.cutRights(answer); });
  }

  // Closes every open connection of one person, whose rights are unchanged.
  function disconnect(userId) {
    eachProject(function (project) { return project.cutUser(userId); });
  }

  return {
    ask: ask,
    turnRefusal: turnRefusal,
    scheduleRefusal: scheduleRefusal,
    look: look,
    disconnect: disconnect,
  };
}

module.exports = { createRights: createRights };
