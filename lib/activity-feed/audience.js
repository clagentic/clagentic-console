"use strict";

// Who may see an item. The one answer, asked at send time for each viewer and
// each item, so a change after the item was raised (the session changed owner,
// the project was closed to the viewer) holds from the next message on.
//
//   1. an item of a project is for a viewer who may use that project
//      (lib/project-access.js: the same check every message passes);
//   2. then the push audience rule (lib/push-audience.js): an owned session's
//      items go to its owner alone, an ownerless one to the admins in a
//      multi-user install and to the one person otherwise. An item the type
//      fixes to the admins ignores the session.
//
// deps:
//   projectAccess      { canAccess(userId, slug, proof) -> boolean }
//   isMultiUser        function() -> boolean (defaults to the users store)
//   listAdmins         function() -> string[] (defaults to the users store)
//   ownerOf(slug, sessionId) -> { found: boolean, ownerId: ?string }
//                      the session's owner now; absent or not found, the owner
//                      the item was raised with stands.

var { audienceFor } = require("../push-audience");

function createAudience(deps) {
  var projectAccess = deps.projectAccess || null;

  function ownerNow(item) {
    if (item.audience.admins) return null;
    if (item.followsOwner && item.slug && item.sessionId && typeof deps.ownerOf === "function") {
      var live = null;
      try {
        live = deps.ownerOf(item.slug, item.sessionId);
      } catch (e) {
        process.stderr.write("[activity-feed] owner lookup failed for " + item.slug + ": " + (e && e.message ? e.message : e) + "\n");
      }
      if (live && live.found === true) return live.ownerId || null;
    }
    return item.audience.ownerId;
  }

  /** @returns {{kind: "owner"|"admins"|"broadcast", userIds: string[]}} */
  function audienceOf(item) {
    return audienceFor(ownerNow(item), deps.isMultiUser, deps.listAdmins);
  }

  /**
   * @param {object} item
   * @param {{userId: ?string, proof: {authenticated: boolean}}} viewer a
   *   connection's user and its proof of sign-in.
   */
  function canSee(item, viewer) {
    if (!viewer) return false;
    var userId = viewer.userId || null;
    var proof = viewer.proof || { authenticated: false };
    if (item.slug) {
      if (!projectAccess || projectAccess.canAccess(userId, item.slug, proof) !== true) return false;
    } else if (!userId && proof.authenticated !== true) {
      return false;
    }
    var aud = audienceOf(item);
    if (aud.kind === "broadcast") return true;
    return !!userId && aud.userIds.indexOf(userId) !== -1;
  }

  return { canSee: canSee, audienceOf: audienceOf };
}

module.exports = { createAudience: createAudience };
