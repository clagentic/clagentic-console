"use strict";

// Who a checked assertion says is acting, for the pages that show a session.
// Only names that match the contract's patterns, the origin, the provider and
// the grade: never the token, its directory or any other claim. The console
// does not check the signature, so nothing here says more than who states it.

var contract = require("./contract");

var CHAIN_MAX = 8;

// The acting party is the outermost `act` and `sub` is whom it acts for; each
// nested `act` is an earlier actor. Without `act` the subject acts for itself.
// null when no name is usable.
function actorOf(claims, provider) {
  var actors = [];
  var cut = false;
  for (var act = claims.act; act && typeof act === "object"; act = act.act) {
    if (actors.length === CHAIN_MAX) { cut = true; break; }
    if (contract.matches(contract.ACTOR_PATTERN, act.sub)) actors.push(act.sub);
  }
  var subject = contract.matches(contract.SUBJECT_PATTERN, claims.sub) ? claims.sub : "";
  var actor = actors[0] || subject;
  if (!actor) return null;
  return {
    actor: actor,
    onBehalfOf: actors.length ? subject : "",
    via: actors.slice(1),
    cut: cut,
    origin: claims.origin,
    provider: contract.matches(contract.NAME_PATTERN, provider) ? provider : "",
    grade: claims.grade,
  };
}

// actor null takes back what a page was shown.
function identityMessage(session) {
  return { type: "session_identity", id: session.localId, actor: session.identityActor || null };
}

module.exports = { actorOf: actorOf, identityMessage: identityMessage };
