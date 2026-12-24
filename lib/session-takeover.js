"use strict";

// session-takeover.js - how a session without an owner gets one on a console
// with several people. Its work runs as its owner, so nobody becomes that by
// looking at it or by writing into it: a message into it is held back and the
// page is told what taking it over would mean. The person then takes it over
// with a message of its own, and only while no turn runs in it.

// Whether writing into `session` asks first. `severalPeople` is
// project-browser.js's test; a caller without it serves one person.
function needsOwner(session, severalPeople) {
  return !session.ownerId && !!severalPeople && severalPeople();
}

/**
 * deps: {
 *   slug, osUsers, sm, sdk, clients, sendTo,
 *   severalPeople: fn()               (project-browser.js)
 *   scheduledInput                    the scheduled-input service, or null
 *   getSessionForWs: fn(ws)           the session on screen, if the person may read it
 *   canViewSession: fn(ws, session)
 * }
 */
function createSessionTakeover(deps) {
  var sm = deps.sm;

  function armed(session) {
    return deps.scheduledInput ? deps.scheduledInput.armedForSession(deps.slug, session) : [];
  }

  // The question. It names what is scheduled into the session, because that
  // runs as the new owner too.
  function ask(ws, session) {
    deps.sendTo(ws, {
      type: "session_unowned",
      localId: session.localId,
      processing: !!session.isProcessing,
      account: !!deps.osUsers,
      scheduled: armed(session),
    });
  }

  // Asked before anything is done with a message. True when it was held back.
  function holdsBack(ws, session) {
    if (!needsOwner(session, deps.severalPeople)) return false;
    ask(ws, session);
    return true;
  }

  return { holdsBack: holdsBack };
}

module.exports = { needsOwner: needsOwner, createSessionTakeover: createSessionTakeover };
