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

/**
 * An admin declined the offer: the standing offer keeps quiet for its cooldown
 * and the offer is withdrawn everywhere (the phone's push and every feed).
 * @param {{declined: function(): void}} standing lib/build-update-standing.js
 * @param {object} env the notify environment (push, isMultiUser, listAdmins).
 */
function declineBuildOffer(standing, env) {
  standing.declined();
  return resolveBuildOffer(env);
}

module.exports = { showBuildOffer: showBuildOffer, resolveBuildOffer: resolveBuildOffer, declineBuildOffer: declineBuildOffer, TYPE: TYPE };
