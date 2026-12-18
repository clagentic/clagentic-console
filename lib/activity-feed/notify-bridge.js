"use strict";

// The seam between the notification core (lib/notify/) and the feed.
//
// Every emitter calls the core's notify() and resolve(); the bridge wraps the
// core it hands them. The core runs first and unchanged, so the push (its tag,
// collapse, renotify and audience) and the in-app banner are exactly what they
// were, and what the core reports is what the bridge returns. The same call is
// then mirrored into the feed: notify() raises or replaces the item, resolve()
// withdraws the items of the targets it closes. A fault in the feed is logged
// and never reaches the emitter: a notification already sent stays sent.
//
// The core delivers the push only. What the page shows (the prompt banner, the
// tray row, the build-update offer) is the feed's item for the same call.

var target = require("../notify/target");
var items = require("./producers/notify-items");
var feedModule = require("./index");

function logFault(what, e) {
  process.stderr.write("[activity-feed] " + what + " failed: " + (e && e.message ? e.message : e) + "\n");
}

// The surfaces' content as the core reads it: { push, banner } or the push
// content itself.
function perSurface(content) {
  var c = content || {};
  if (c.push || c.banner) return { push: c.push || null, banner: c.banner || null };
  return { push: c, banner: null };
}

/**
 * @param {object} core the notification core (createNotifyCore).
 * @param {object} registry its type registry.
 * @param {function(): ?object} feedOf the installed feed, or null.
 * @returns {{notify: function, resolve: function}} the core's own surface.
 */
function bridgeCore(core, registry, feedOf) {
  function mirrorNotify(typeName, t, content, audience) {
    var feed = feedOf();
    var type = registry.get(typeName);
    var norm = target.makeTarget(t);
    if (!feed || !type || !norm) return;
    var spec = items.itemFor(typeName, type, norm, perSurface(content), audience);
    if (spec) feed.put(spec);
  }

  // The ids the core's resolve() closes for these targets: its own rule, read
  // again over the registered types.
  function closedIds(what, opts) {
    var onlyType = opts && opts.type ? opts.type : null;
    var all = [].concat(what).map(target.makeTarget).filter(Boolean);
    var norms = onlyType ? all : all.filter(function (n) { return n.sessionId; });
    var ids = [];
    norms.forEach(function (norm) {
      registry.names().forEach(function (name) {
        var type = registry.get(name);
        if (onlyType) {
          if (name !== onlyType) return;
        } else {
          if (!type.closeOnResolve) return;
          if ((type.collapse === "request") !== !!norm.requestId) return;
        }
        var id = items.itemIdFor(name, type.collapse, norm);
        if (id && ids.indexOf(id) === -1) ids.push(id);
      });
    });
    return { ids: ids, stale: onlyType ? [] : all.filter(function (n) { return !n.sessionId && n.requestId; }) };
  }

  function mirrorResolve(what, opts) {
    var feed = feedOf();
    if (!feed) return;
    var closed = closedIds(what, opts);
    closed.ids.forEach(function (id) { feed.drop(id); });
    // An answer for a prompt no session claims names only its request.
    closed.stale.forEach(function (n) { feed.dropPrompt(n.slug, n.requestId); });
  }

  return {
    notify: function (typeName, t, content, audience) {
      var payload = core.notify(typeName, t, content, audience);
      try { mirrorNotify(typeName, t, content, audience); } catch (e) { logFault("mirroring " + typeName, e); }
      return payload;
    },
    resolve: function (what, audience, opts) {
      var closing = core.resolve(what, audience, opts);
      try { mirrorResolve(what, opts); } catch (e) { logFault("mirroring a resolve", e); }
      // A target that names a request is a prompt settling: what recounts the
      // reminders about it follows the feed's prompt items. A session-level
      // close (a reminder closing itself) is not one.
      if (!(opts && opts.type) && [].concat(what).some(function (t) { return t && t.requestId; })) feedModule.promptStateChanged();
      return closing;
    },
  };
}

module.exports = { bridgeCore: bridgeCore };
