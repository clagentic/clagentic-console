"use strict";

// rights.js - whether a person may still have what is open or running in their
// name, read from the stores as they are now. The answer is "yes", "no" or
// "unknown". Only "no" ends anything. "unknown", a store that cannot be read,
// refuses a new request and leaves what runs alone.

var NO_TURN = "This session takes no new messages because its owner no longer has access to this project. To go on, start a session of your own.";
var UNCHECKED_TURN = "Nothing was started because the access of this session's owner could not be checked. The reason is in the log of the console.";

// How every reason that is about a text's author begins; a list tells by it.
var AUTHOR_SUBJECT = "its author";
var AUTHOR_REASONS = {
  deleted: AUTHOR_SUBJECT + " no longer has a user account.",
  project: AUTHOR_SUBJECT + " no longer has access to this project.",
  session: AUTHOR_SUBJECT + " may no longer read this session.",
  unchecked: "the access of " + AUTHOR_SUBJECT + " could not be checked.",
};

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
      var data = users.readStoredUsers();
      return data.multiUser === false ? { single: true } : { users: data.users };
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

  // Why a session of this owner takes no turn, as { text, unknown }, or null
  // when it may. `unknown` is a check that could not be made, not a loss.
  function turnRefusal(slug, ownerId) {
    if (!ownerId) return null;
    var may = ask(ownerId, slug).may;
    if (may === "yes") return null;
    return may === "no" ? { text: NO_TURN, unknown: false } : { text: UNCHECKED_TURN, unknown: true };
  }

  // Why a loop or schedule of this person does not run, or null when it does.
  // One without a person has nobody to ask about.
  function scheduleRefusal(slug, personId) {
    if (!personId) return null;
    var answer = ask(personId, slug, "scheduledTasks");
    if (answer.may === "yes") return null;
    return SCHEDULE_REASONS[answer.may === "no" ? answer.why : "unchecked"];
  }

  // The same for a whole list, from one read of the user file. A list refuses
  // nothing, so it names only a known loss.
  function scheduleLosses(slug) {
    var snap = snapshot();
    return function (personId) {
      if (!personId) return null;
      var answer = judge(snap, personId, slug, "scheduledTasks");
      return answer.may === "no" ? SCHEDULE_REASONS[answer.why] : null;
    };
  }

  // Whether this person may remove or rename a loop of `personId`, cancel its
  // draft or delete its group: the loop's person, the project's owner or an
  // administrator. A loop without a person, or whose person is gone, is left to
  // the last two. "unknown" is a store that cannot be read.
  function overLoop(userId, slug, personId) {
    var snap = snapshot();
    var answer = judge(snap, userId, slug);
    if (answer.may !== "yes" || !answer.user) return answer.may;
    if (answer.user.role === "admin" || personId === userId) return "yes";
    try {
      var access = projectAccess.resolve(slug);
      if (!access) return "unknown";
      return access.ownerId === userId ? "yes" : "no";
    } catch (e) {
      console.error("[rights] the owner of " + slug + " could not be read: " + messageOf(e));
      return "unknown";
    }
  }

  // Whether this person is known to be able to read a session of this project,
  // and has `permission` when one is named. Anything else is false.
  function readsSession(userId, slug, session, permission) {
    var answer = ask(userId, slug, permission);
    if (answer.may !== "yes") return false;
    if (!answer.user) return true;
    try {
      return users.canAccessSession(userId, session, { visibility: "public" });
    } catch (e) {
      console.error("[rights] access to a session could not be checked: " + messageOf(e));
      return false;
    }
  }

  // Why a scheduled text of this author is not sent, as { text, unknown }, or
  // null when it is. A text without an author has nobody to ask about, and a
  // session that is not held is asked about by project alone.
  function authorRefusal(slug, authorId, session) {
    if (!authorId) return null;
    var answer = ask(authorId, slug);
    var why = answer.may === "no" ? answer.why : answer.may === "unknown" ? "unchecked" : null;
    if (!why && session && answer.user) {
      try {
        if (!users.canAccessSession(authorId, session, { visibility: "public" })) why = "session";
      } catch (e) {
        console.error("[rights] access to a session could not be checked: " + messageOf(e));
        why = "unchecked";
      }
    }
    return why ? { text: AUTHOR_REASONS[why], unknown: why === "unchecked" } : null;
  }

  // Whether this person may cancel a scheduled text of a session, or send it at
  // once: its author, the session's owner or an administrator.
  function mayChangeScheduled(userId, slug, session, authorId) {
    var answer = ask(userId, slug);
    if (answer.may !== "yes") return false;
    if (!answer.user || answer.user.role === "admin") return true;
    return session.ownerId === userId || authorId === userId;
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
    scheduleLosses: scheduleLosses,
    overLoop: overLoop,
    readsSession: readsSession,
    authorRefusal: authorRefusal,
    mayChangeScheduled: mayChangeScheduled,
    look: look,
    disconnect: disconnect,
  };
}

module.exports = { createRights: createRights, AUTHOR_SUBJECT: AUTHOR_SUBJECT };
