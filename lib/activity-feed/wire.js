"use strict";

// The daemon's one call: builds the feed from the server's own parts (its
// project table, the project access answer, the live connections) and installs
// it, so the producers' hooks across lib/ reach it.

var activityFeed = require("./index");
var { authOf } = require("../project-access");
var usersModule = require("../users");
var scheduleRecords = require("../scheduled-input/records");

/**
 * @param {object} o
 * @param {Map<string, object>} o.projects slug -> project context (sm, forEachClient).
 * @param {object} o.projectAccess lib/project-access.js (canAccess).
 * @param {function(): boolean} [o.isMultiUser]
 * @param {function(): string[]} [o.listAdmins]
 * @returns {object} the installed feed.
 */
function wireActivityFeed(o) {
  var projects = o.projects;

  // The mode that cannot be read counts as multi-user, the stricter one.
  function multiUser() {
    try {
      return (o.isMultiUser || usersModule.isMultiUser)() !== false;
    } catch (e) {
      // Fail closed, and say so: a broken lookup would otherwise hide items
      // from a single-user install without a trace.
      process.stderr.write("activity-feed: could not read the install mode, treating it as multi-user: " + (e && e.message) + "\n");
      return true;
    }
  }

  function viewerOf(ws) {
    return { userId: ws._clagenticUser ? ws._clagenticUser.id : null, proof: authOf(ws) };
  }

  function forEachConnection(fn) {
    projects.forEach(function (ctx) {
      if (typeof ctx.forEachClient !== "function") return;
      ctx.forEachClient(function (ws) {
        if (ws.readyState === 1) fn(ws, viewerOf(ws));
      });
    });
  }

  function sessionManagerOf(slug) {
    var ctx = projects.get(slug);
    return ctx && ctx.sm ? ctx.sm : null;
  }

  var feed = activityFeed.createActivityFeed({
    forEachConnection: forEachConnection,
    viewerOf: viewerOf,
    projectAccess: o.projectAccess,
    isMultiUser: o.isMultiUser,
    listAdmins: o.listAdmins,
    // The owner of a session now, so an item follows a change of owner.
    ownerOf: function (slug, sessionId) {
      var sm = sessionManagerOf(slug);
      var session = sm ? sm.sessions.get(Number(sessionId)) : null;
      return session ? { found: true, ownerId: session.ownerId || null } : { found: false, ownerId: null };
    },
    // Whether the user may see the session, the check every message about it
    // passes (canAccessSession). A person without an account is the one person
    // of a single-user install; null when the session is gone.
    sessionAccessOf: function (slug, sessionId, userId) {
      var sm = sessionManagerOf(slug);
      var session = sm ? sm.sessions.get(Number(sessionId)) : null;
      if (!session) return null;
      if (!userId) return !multiUser();
      // The project check is done by audience.canSee before this call, and
      // canAccessSession enforces a private session's visibility from the session
      // itself, so the project-level visibility passed here only stands for "the
      // project was already cleared".
      return usersModule.canAccessSession(userId, session, { visibility: "public" });
    },
    scheduleSessionOf: function (slug, record) {
      var sm = sessionManagerOf(slug);
      return sm ? scheduleRecords.liveSessionById(sm, record.sessionId) : null;
    },
  });
  activityFeed.install(feed);
  return feed;
}

module.exports = { wireActivityFeed: wireActivityFeed };
