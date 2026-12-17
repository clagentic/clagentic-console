"use strict";

// What every producer of a session's item states the same way: which project
// and session it belongs to and whose it is.

/**
 * The fields of an item of one session. Its audience is the session's owner,
 * and followsOwner has the feed read the owner again at send time.
 * @param {?string} slug
 * @param {{localId: (number|string), ownerId: ?string}} session
 */
function sessionScope(slug, session) {
  return {
    slug: slug || null,
    sessionId: session.localId,
    audience: { ownerId: session.ownerId || null },
    followsOwner: !!slug,
  };
}

/** A session's name as the transcript shows it, for an item's title. */
function sessionName(session) {
  return (session && (session.title || session.sessionName)) || "Session";
}

module.exports = { sessionScope: sessionScope, sessionName: sessionName };
