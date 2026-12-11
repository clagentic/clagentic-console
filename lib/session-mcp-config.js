"use strict";

// The MCP server a user adds to one live session, checked before it is handed
// to the agent. Only the process-based kinds are accepted (stdio, sse, http); an
// in-process server is something the console itself registers, never a client.
// The result is a fresh object built field by field, so nothing a client sent
// beyond these fields reaches the agent.

var NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
var ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
var HEADER_KEY_RE = /^[A-Za-z0-9-]{1,128}$/;
var MAX_TEXT = 2048;
var MAX_ARGS = 64;
var MAX_PAIRS = 64;

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function textOk(v) {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT && v.indexOf("\0") === -1;
}

// A string-to-string map with keys the pattern allows; null when it is not one.
function pairs(raw, keyRe) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) return null;
  var keys = Object.keys(raw);
  if (keys.length > MAX_PAIRS) return null;
  var out = {};
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (!keyRe.test(k) || typeof raw[k] !== "string" || raw[k].length > MAX_TEXT || raw[k].indexOf("\0") !== -1) return null;
    out[k] = raw[k];
  }
  return out;
}

/**
 * @param {*} name the server's name
 * @param {*} raw the configuration the client sent
 * @returns {{config: object}|{error: string}}
 */
function validateServer(name, raw) {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    return { error: "A server name is 1 to 64 letters, digits, dots, dashes or underscores." };
  }
  if (!isPlainObject(raw)) return { error: "The server needs a configuration." };
  var type = raw.type === undefined ? "stdio" : raw.type;

  if (type === "stdio") {
    if (!textOk(raw.command)) return { error: "A stdio server needs a command." };
    var args = raw.args === undefined ? [] : raw.args;
    if (!Array.isArray(args) || args.length > MAX_ARGS || !args.every(function (a) { return typeof a === "string" && a.length <= MAX_TEXT && a.indexOf("\0") === -1; })) {
      return { error: "The command's arguments must be a list of text." };
    }
    var env = pairs(raw.env, ENV_KEY_RE);
    if (env === null) return { error: "The environment must be names and text values." };
    return { config: { type: "stdio", command: raw.command, args: args.slice(), env: env } };
  }

  if (type === "sse" || type === "http") {
    var url;
    try { url = new URL(raw.url); } catch (e) { return { error: "The server needs a valid URL." }; }
    if (!textOk(raw.url) || (url.protocol !== "http:" && url.protocol !== "https:")) {
      return { error: "The URL must start with http:// or https://." };
    }
    var headers = pairs(raw.headers, HEADER_KEY_RE);
    if (headers === null) return { error: "The headers must be names and text values." };
    return { config: { type: type, url: raw.url, headers: headers } };
  }

  return { error: "The server type must be stdio, sse or http." };
}

module.exports = { validateServer: validateServer };
