"use strict";

// The notification core: the one place that turns a target and a message into a
// push, collapses repeats, and closes a push when its prompt resolves.
// Emitters call notify() and resolve() and keep no tag, route or dedupe logic.
// The core delivers the push. What a page shows for the same call (a prompt's
// banner, a tray row) is the activity feed's item, mirrored by the bridge that
// wraps this core (lib/activity-feed/notify-bridge.js).
//
// The core keeps no memory of what it showed. Every tag is derived from the
// type's collapse rule and the target alone (payload.tagFor), so resolve() can
// name the tags to close from the target it is given, in any process: a close
// still works after a daemon restart.

var target = require("./target");
var payloads = require("./payload");
var { pushForSession } = require("../push-audience");

/**
 * @param {object} deps
 * @param {object} deps.registry a type registry (type-registry.js).
 * @param {?object} deps.push the push module (sendPush, sendPushToUser).
 */
function createNotifyCore(deps) {
  var registry = deps.registry;
  var push = deps.push || null;

  function audienceOf(audience) {
    return {
      ownerId: audience && audience.ownerId || null,
      isMultiUser: audience && audience.isMultiUser,
      listAdmins: audience && audience.listAdmins,
      isOnline: audience && typeof audience.isOnline === "function" ? audience.isOnline : null,
    };
  }

  function isOnline(aud) {
    if (!aud.isOnline || !aud.ownerId) return false;
    try {
      return aud.isOnline(aud.ownerId) === true;
    } catch (e) {
      // A presence reader that fails counts as offline: a push too many beats
      // a message nobody sees.
      return false;
    }
  }

  // A type with a fixed audience ignores the owner the emitter names: the
  // admins (or the one person of a single-user install) are the recipients.
  function audienceForType(type, aud) {
    if (type.audience !== "admins") return aud;
    return Object.assign({}, aud, { ownerId: null });
  }

  function perSurface(content) {
    var c = content || {};
    if (c.push || c.banner) return { push: c.push || null, banner: c.banner || null };
    return { push: c, banner: null };
  }

  function deliver(audience, payload) {
    return pushForSession(push, audience.ownerId, payload, audience.isMultiUser, audience.listAdmins);
  }

  /**
   * Shows (or replaces) the push for a target.
   * @param {string} typeName a registered type.
   * @param {{slug: ?string, sessionId: ?(number|string), requestId: ?string}} t
   * @param {{push: ?object, banner: ?object}|object} content what each surface
   *   shows. push: the push text ({title, body}, or what the type's format
   *   reads). banner: the page's text and data for the same notification; the
   *   core only reads its text when there is no push content, and the feed's
   *   bridge builds the item from it. A surface without content is not
   *   delivered to. A content naming neither key is the push content itself.
   * @param {{ownerId: ?string, isMultiUser: ?function, listAdmins: ?function, isOnline: ?function}} [audience]
   *   who the notification belongs to (the session's owner; for a message, its
   *   recipient); the push audience rules (lib/push-audience.js) decide the
   *   recipients from it. The mode, admin and presence readers are optional; the
   *   presence reader (userId -> boolean) is used only by types that skip the
   *   push for an online person.
   * @returns {?object} the payload built, or null when no push was delivered.
   */
  function notify(typeName, t, content, audience) {
    var type = registry.get(typeName);
    if (!type) throw new Error("unregistered notification type: " + typeName);
    var norm = target.makeTarget(t);
    if (!norm) throw new Error("invalid notification target for " + typeName);
    if (type.collapse === "request" && !norm.requestId) {
      throw new Error("notification type " + typeName + " needs a requestId");
    }
    var bySurface = perSurface(content);
    var aud = audienceForType(type, audienceOf(audience));
    var payload = payloads.buildPayload(type, norm, bySurface.push || bySurface.banner);
    var skipPush = type.pushUnlessOnline && isOnline(aud);
    if (push && bySurface.push && !skipPush) {
      deliver(aud, payload);
      return payload;
    }
    return null;
  }

  // The close-on-resolve types the targets' resolve reaches, grouped by
  // notification category: a close push follows the preference of the
  // notification it closes, and types of one category share a preference, so
  // one push per category carries all its tags.
  function closeGroups(norms, onlyType) {
    var groups = Object.create(null);
    var order = [];
    norms.forEach(function (norm) {
      registry.names().forEach(function (name) {
        var type = registry.get(name);
        if (onlyType) {
          if (name !== onlyType) return;
        } else {
          if (!type.closeOnResolve) return;
          // With a request named, that prompt's request-level notifications;
          // without one, the session-level ones.
          if ((type.collapse === "request") !== !!norm.requestId) return;
        }
        var key = type.category || name;
        if (!groups[key]) {
          groups[key] = { type: type, tags: [] };
          order.push(key);
        }
        var tag = payloads.tagFor(type, norm);
        if (groups[key].tags.indexOf(tag) === -1) groups[key].tags.push(tag);
      });
    });
    return order.map(function (key) { return groups[key]; });
  }

  /**
   * Closes the push shown for a target, on every device in its audience.
   * @param {object|object[]} what a target { slug, sessionId, requestId }, or a
   *   list of them (a prompt known by more than one id). With a requestId it
   *   closes that prompt's request-level notifications; without one (a session
   *   whose prompts all settled) it closes the session-level ones. A target
   *   without a session id closes no push.
   * @param {{ownerId: ?string, isMultiUser: ?function, listAdmins: ?function}} [audience]
   *   the same audience the notification was sent to.
   * @param {{type: ?string}} [opts] type: close only that registered type's
   *   notification at the target, whether or not the type closes with a
   *   prompt. This is how a system notification (no session, no prompt) is
   *   closed: its target is the console itself.
   * @returns {number} how many close pushes were sent.
   */
  function resolve(what, audience, opts) {
    var onlyType = opts && opts.type ? opts.type : null;
    if (onlyType && !registry.get(onlyType)) throw new Error("unregistered notification type: " + onlyType);
    var all = [].concat(what).map(target.makeTarget).filter(Boolean);
    var norms = onlyType ? all : all.filter(function (n) { return n.sessionId; });
    var groups = closeGroups(norms, onlyType);
    if (!push) return 0;
    var aud = audienceOf(audience);
    groups.forEach(function (g) {
      deliver(audienceForType(g.type, aud), payloads.buildClose(g.type, g.tags));
    });
    return groups.length;
  }

  return { notify: notify, resolve: resolve };
}

module.exports = { createNotifyCore: createNotifyCore };
