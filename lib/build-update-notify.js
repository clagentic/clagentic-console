"use strict";

// Raises and withdraws the build-update offer through the notification core.
// The offer is one notification for the console itself (no project, no
// session): the core collapses every repeat (the standing reconcile, a
// broadcast, a re-emit) into the one push and the feed's one item, and resolve
// closes the push on the phone and withdraws the item in every open page.

var { notifyFor } = require("./notify");

var TYPE = "build_update_offer";
var CONSOLE_TARGET = { slug: null, sessionId: null };

/**
 * @param {object} message the composed offer (build-update-offer.composeNotice).
 */
function offerContent(message) {
  return { title: "A newer build is installed", body: message.message };
}

/**
 * @param {{push: ?object, isMultiUser: ?function, listAdmins: ?function}} env
 * @param {object} message the composed offer.
 */
function showBuildOffer(env, message) {
  var text = offerContent(message);
  return notifyFor(env.push).notify(TYPE, CONSOLE_TARGET, {
    push: text,
    banner: Object.assign({}, text, {
      message: message.message,
      buildUpdate: message.buildUpdate,
      actionable: message.actionable,
    }),
  }, { isMultiUser: env.isMultiUser, listAdmins: env.listAdmins });
}

/** The build was adopted or the offer declined: close it everywhere. */
function resolveBuildOffer(env) {
  return notifyFor(env.push).resolve(CONSOLE_TARGET, {
    isMultiUser: env.isMultiUser,
    listAdmins: env.listAdmins,
  }, { type: TYPE });
}

/** The build pair an offer names: what a decline is compared against. */
function offerIdentity(buildUpdate) {
  if (!buildUpdate || typeof buildUpdate !== 'object') return null;
  return String(buildUpdate.loadedBuildSha) + ':' + String(buildUpdate.installedBuildSha);
}

/**
 * An admin declined the offer: the standing offer keeps quiet for its cooldown
 * and the offer is withdrawn everywhere (the phone's push and every feed). The
 * decline names the build pair the admin saw, and it withdraws only the offer
 * that still stands for that pair: a decline queued while offline for an earlier
 * offer must not withdraw a newer one the admin never saw.
 * @param {{declined: function(): void, current: function(): ?object}} standing lib/build-update-standing.js
 * @param {object} env the notify environment (push, isMultiUser, listAdmins).
 * @param {?string} identity the pair the decline names (offerIdentity of what was shown).
 * @returns {boolean} whether the offer was withdrawn.
 */
function declineBuildOffer(standing, env, identity) {
  var current = standing.current();
  var standingIdentity = current ? offerIdentity(current.buildUpdate) : null;
  if (!identity || standingIdentity !== identity) {
    console.warn('[build-update] ignored a decline for offer ' + String(identity) + ': ' +
      (standingIdentity ? 'offer ' + standingIdentity + ' stands' : 'no offer stands'));
    return false;
  }
  standing.declined();
  resolveBuildOffer(env);
  return true;
}

module.exports = {
  showBuildOffer: showBuildOffer, resolveBuildOffer: resolveBuildOffer, declineBuildOffer: declineBuildOffer,
  offerIdentity: offerIdentity, TYPE: TYPE,
};
