"use strict";

// What the console knows of a live session's plugins and output style, and the
// MCP servers the user added to that session. The session's init message starts
// the first (it is re-sent every turn, so it follows the CLI), and a reload or a
// selection through the query handle updates it. The server set belongs to one
// query, since the CLI forgets it when the query ends: it is keyed by the handle,
// never by the session, so a new query starts with none.

var addedByQuery = new WeakMap();

function viewOf(session) {
  if (!session.runtimeView) {
    session.runtimeView = { plugins: null, pluginErrors: [], outputStyle: null, styles: null };
  }
  return session.runtimeView;
}

/** Records what a turn's init message says the session was started with. */
function recordInit(session, parsed) {
  if (!session || !parsed) return;
  var view = viewOf(session);
  if (Array.isArray(parsed.plugins)) view.plugins = parsed.plugins;
  if (Array.isArray(parsed.pluginErrors)) view.pluginErrors = parsed.pluginErrors;
  if (typeof parsed.outputStyle === "string" && parsed.outputStyle) view.outputStyle = parsed.outputStyle;
}

/** The recorded view; a field is null until the session has reported it. */
function read(session) {
  return viewOf(session);
}

/** Merges what a reload or a selection learned. */
function update(session, patch) {
  var view = viewOf(session);
  Object.keys(patch).forEach(function (key) {
    if (key === "plugins" || key === "pluginErrors" || key === "outputStyle" || key === "styles") view[key] = patch[key];
  });
}

/**
 * The servers added to this query's session, name to configuration, as the
 * console last sent them. The CLI removes only what it is not sent again, so
 * every change is made on this whole set.
 * @param {object} query the session's query handle
 * @returns {Object<string, object>}
 */
function addedServers(query) {
  var set = addedByQuery.get(query);
  if (!set) {
    set = Object.create(null);
    addedByQuery.set(query, set);
  }
  return set;
}

/** Replaces the recorded set (after the CLI took the change). */
function replaceAddedServers(query, next) {
  var set = Object.create(null);
  Object.keys(next).forEach(function (name) { set[name] = next[name]; });
  addedByQuery.set(query, set);
}

module.exports = {
  recordInit: recordInit,
  read: read,
  update: update,
  addedServers: addedServers,
  replaceAddedServers: replaceAddedServers,
};
