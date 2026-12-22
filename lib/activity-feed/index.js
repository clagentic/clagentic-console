"use strict";

// The activity feed: one server-side registry of everything the console is
// doing, waiting on or has done (prompts, background tasks, scheduled inputs,
// external triggers, finished turns, direct messages and mentions, loops and the
// console's own notices), with a per-viewer audience, a snapshot on connect,
// coalesced updates and per-user acks that survive a restart.
//
// createActivityFeed(deps) builds one (lib/activity-feed/wire.js supplies the
// daemon's deps). install() makes it the one the host files reach through
// current(); with none installed current() is a feed that does nothing, so a
// producer hook is always one call and a bare test context needs no setup.
//
// The producers' hooks never throw into the host: a fault is logged and the
// host carries on.

var { createStore } = require("./store");
var { createAcks } = require("./acks");
var { createAudience } = require("./audience");
var { createFanout } = require("./fanout");
var { createWsHandler } = require("./ws");
var { createTaskProducer } = require("./producers/tasks");
var { createScheduleProducer } = require("./producers/schedules");
var { createTriggerProducer } = require("./producers/triggers");
var { createTurnProducer } = require("./producers/turns");
var { createReclaimProducer } = require("./producers/reclaim");

// What the host files call, and what the no-op feed answers to each.
var HOOKS = {
  tasksChanged: undefined,
  scheduleEvent: undefined,
  schedulesRestored: undefined,
  triggerDelivered: undefined,
  automatedTurnEnded: undefined,
  sessionReclaimed: undefined,
  restartInterrupted: undefined,
};

function guarded(name, fallback, fn) {
  return function () {
    try {
      return fn.apply(null, arguments);
    } catch (e) {
      process.stderr.write("[activity-feed] " + name + " failed: " + (e && e.message ? e.message : e) + "\n");
      return fallback;
    }
  };
}

/**
 * @param {object} deps
 * @param {function(function)} deps.forEachConnection fn(ws, { userId, proof }).
 * @param {object} deps.projectAccess lib/project-access.js (canAccess).
 * @param {function(): boolean} [deps.isMultiUser]
 * @param {function(): string[]} [deps.listAdmins]
 * @param {function(string, string): {found: boolean, ownerId: ?string}} [deps.ownerOf]
 * @param {function(string, object): ?object} [deps.scheduleSessionOf] the live
 *   session a scheduled-input record names.
 * @param {function(): number} [deps.now]
 * @param {string} [deps.itemsFile] store file (tests).
 * @param {string} [deps.acksFile] store file (tests).
 * @param {function(object): Promise} [deps.persistItems] (tests).
 * @param {function(object): Promise} [deps.persistAcks] (tests).
 */
function createActivityFeed(deps) {
  var now = deps.now || Date.now;
  var store = createStore({ file: deps.itemsFile, now: now, persist: deps.persistItems });
  var acks = createAcks({ file: deps.acksFile, now: now, persist: deps.persistAcks });
  var audience = createAudience(deps);
  var fanout = createFanout({ store: store, acks: acks, audience: audience, forEachConnection: deps.forEachConnection, now: now });
  var wsHandler = createWsHandler({
    store: store,
    acks: acks,
    audience: audience,
    fanout: fanout,
    viewerOf: deps.viewerOf || function (socket) {
      return { userId: socket._clagenticUser ? socket._clagenticUser.id : null, proof: { authenticated: socket._clagenticAuthenticated === true } };
    },
  });

  /** Holds the item and tells the viewers who may see it. Returns the item. */
  function put(spec) {
    var held = store.put(spec);
    if (!held) return null;
    if (held.changed) fanout.markChanged(held.item.id);
    held.trimmed.forEach(function (id) { fanout.markRemoved(id); });
    return held.item;
  }

  function drop(id) {
    var gone = store.remove(id);
    if (gone) fanout.markRemoved(id);
    return !!gone;
  }

  // The prompts of one request, when only its request id is known.
  function dropPrompt(slug, requestId) {
    if (!slug || !requestId) return;
    store.list(function (item) {
      return item.source === "prompt" && item.slug === slug && item.requestId === requestId;
    }).forEach(function (item) { drop(item.id); });
  }

  // A project that is removed leaves nothing live behind it: what its sessions
  // had running, scheduled or waiting is gone with it.
  function projectClosed(slug) {
    store.list(function (item) { return item.slug === slug; }).forEach(function (item) { drop(item.id); });
  }

  var feed = {
    put: put,
    drop: drop,
    dropPrompt: dropPrompt,
    projectClosed: projectClosed,
    list: store.list,
    get: store.get,
    // Per item, which users it was delivered to or withdrawn from (read-only).
    deliveryReadout: fanout.deliveryReadout,
    handleMessage: guarded("handleMessage", false, wsHandler.handleMessage),
    connect: guarded("connect", undefined, wsHandler.connect),
    // Writes what is pending and delivers what is coalesced, now.
    flush: function () {
      fanout.flush();
      return Promise.all([store.flush(), acks.flush()]);
    },
    // Ends the feed: it stops being the installed one and its pending delivery
    // is dropped (the daemon is shutting down).
    stop: function () {
      uninstall(feed);
      fanout.stop();
      return Promise.all([store.flush(), acks.flush()]);
    },
  };

  [
    createTaskProducer(feed),
    createScheduleProducer(feed, { sessionOf: deps.scheduleSessionOf }),
    createTriggerProducer(feed),
    createTurnProducer(feed),
    createReclaimProducer(feed),
  ].forEach(function (producer) {
    Object.keys(producer).forEach(function (name) { feed[name] = guarded(name, HOOKS[name], producer[name]); });
  });
  return feed;
}

// --- The installed feed ---

var installed = null;

function installedFeed() {
  return installed;
}

var NOOP = Object.freeze(Object.assign({
  put: function () { return null; },
  drop: function () { return false; },
  dropPrompt: function () {},
  list: function () { return []; },
  get: function () { return null; },
  deliveryReadout: function () { return []; },
  handleMessage: function () { return false; },
  connect: function () {},
  flush: function () { return Promise.resolve(); },
  stop: function () { return Promise.resolve(); },
}, Object.keys(HOOKS).reduce(function (out, name) {
  out[name] = function () { return HOOKS[name]; };
  return out;
}, {})));

/** Makes the feed the one the host files reach. */
function install(feed) {
  installed = feed;
}

/** Removes the feed if it is the installed one (a later feed stays). */
function uninstall(feed) {
  if (installed === feed) installed = null;
}

/** The installed feed, or one that does nothing. */
function current() {
  return installed || NOOP;
}

// --- Prompt state ---
//
// What waits on a person (the feed's prompt items) is what the prompt reminders
// recount: when a prompt settles, or a session's reminders are switched, the
// reminders are reconciled at once instead of at the next tick. The listeners
// are the feed's, not a feed instance's: a reminder sweep does not depend on
// which feed is installed.

var promptListeners = [];

/**
 * @param {function(): void} fn called when prompt state changed.
 * @returns {function(): void} removes the listener.
 */
function onPromptStateChanged(fn) {
  promptListeners.push(fn);
  return function () { promptListeners = promptListeners.filter(function (l) { return l !== fn; }); };
}

/** A prompt settled or a session's reminders were switched. Never throws. */
function promptStateChanged() {
  promptListeners.slice().forEach(function (fn) {
    try {
      fn();
    } catch (e) {
      process.stderr.write("[activity-feed] a prompt listener failed: " + (e && e.message ? e.message : e) + "\n");
    }
  });
}

module.exports = {
  createActivityFeed: createActivityFeed,
  install: install,
  uninstall: uninstall,
  current: current,
  installed: installedFeed,
  onPromptStateChanged: onPromptStateChanged,
  promptStateChanged: promptStateChanged,
};
