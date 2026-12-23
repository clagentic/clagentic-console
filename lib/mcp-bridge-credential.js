"use strict";

// mcp-bridge-credential.js - the credential the local MCP bridge child presents
// to the daemon. It is a random value per session, held in memory only, and
// stands for one project and one session of it. A session keeps its value for
// as long as the daemon runs, because an agent process that already has the
// conversation loaded keeps the value it was first given. The peer address of a
// request grants nothing: a reverse proxy on the same host makes every client
// look local.

var crypto = require("crypto");

var ENV_NAME = "CLAGENTIC_CONSOLE_MCP_BRIDGE_TOKEN";
var HEADER_NAME = "x-clagentic-console-mcp-bridge-token";

var _entries = new Set();        // { slug, session, digest }
var _bySession = new WeakMap();  // session -> { token, entry }

function digestOf(value) {
  return crypto.createHash("sha256").update(value).digest();
}

// A credential that stands for no session yet, for a conversation that has to
// be named before its session exists (a fork). It is refused until bound.
function reserve(slug) {
  var token = crypto.randomBytes(32).toString("hex");
  var entry = { slug: String(slug), session: null, digest: digestOf(token) };
  _entries.add(entry);
  return {
    token: token,
    bind: function (session) {
      forget(session);
      entry.session = session;
      _bySession.set(session, { token: token, entry: entry });
    },
    discard: function () { if (!entry.session) _entries.delete(entry); },
  };
}

function credentialFor(slug, session) {
  var held = _bySession.get(session);
  if (held) return held.token;
  var reserved = reserve(slug);
  reserved.bind(session);
  return reserved.token;
}

// The session of this project the presented value stands for, or null. Every
// entry is compared, digest against digest, so the time taken says nothing
// about which one, if any, matched.
function sessionFor(slug, presented) {
  if (typeof presented !== "string" || !presented) return null;
  var digest = digestOf(presented);
  var found = null;
  _entries.forEach(function (entry) {
    var same = crypto.timingSafeEqual(digest, entry.digest);
    if (same && entry.slug === slug) found = entry.session;
  });
  return found;
}

function forget(session) {
  var held = _bySession.get(session);
  if (!held) return;
  _entries.delete(held.entry);
  _bySession.delete(session);
}

module.exports = {
  ENV_NAME: ENV_NAME,
  HEADER_NAME: HEADER_NAME,
  reserve: reserve,
  credentialFor: credentialFor,
  sessionFor: sessionFor,
  forget: forget,
};
