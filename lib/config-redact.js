"use strict";

// The redaction for text an SDK or a server produces (error messages, tool
// metadata) on its way to a websocket client. Free-text configuration (a
// command line, a hook command or prompt, a plugin path) is not redacted: it is
// not sent at all. A client may be a reader of the session who is not the
// account that owns the configuration, so a credential written in a URL, a
// command line or a header must not reach it.
//
//   safeOrigin(url)    scheme://host[:port] and nothing else
//   redactText(text)   the text with URLs cut to their origin and token-like
//                      values masked
//   redactDeep(value)  redactText over every string of a JSON-shaped value

var MASK = "[redacted]";

// A key= pair whose key names a credential: the value after the = is masked.
var SECRET_PAIR = /([A-Za-z0-9_.-]*(?:token|secret|key|password|passwd|pwd|auth|credential|cookie)[A-Za-z0-9_.-]*)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"']+)/gi;
var BEARER = /\b(bearer|basic)(\s+)([^\s"']+)/gi;
// A credential flag: the value after it, space or = separated, is masked. A
// following flag is not taken for the value.
var CREDENTIAL_FLAG = /(--(?:token|api-key|apikey|password|secret|auth)[A-Za-z0-9_-]*)(\s+|=)(?!-)("[^"]*"|'[^']*'|[^\s"']+)/gi;
// An Authorization header (-H or --header "Authorization: ..."): the scheme and
// the value go.
var AUTH_HEADER = /(\bauthorization\s*:\s*)(?:(?:bearer|basic|token)\s+)?[^\s"']+/gi;
var JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
// Credentials that carry a well-known prefix are masked at a shorter length.
var PREFIXED = /\b(?:sk|pk|ghp|gho|ghs|ghu|github_pat|glpat|xox[abprs]|AKIA|ASIA)[-_A-Za-z0-9]{12,}/g;
var LONG_RUN = /[A-Za-z0-9_+\/=-]{32,}/g;
var URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
var TRAILING_PUNCT = /[.,;:!?)\]}]+$/;

/** The address of a remote endpoint without credentials, path or query. */
function safeOrigin(raw) {
  try {
    var u = new URL(raw);
    if (!u.host) return "";
    return u.protocol + "//" + u.host;
  } catch (e) {
    return "";
  }
}

// A URL in text, cut to its origin; with keepPath, to its origin and path (the
// userinfo, query and fragment still go).
function urlReducer(keepPath) {
  return function (match) {
    var trail = (TRAILING_PUNCT.exec(match) || [""])[0];
    var core = trail ? match.slice(0, match.length - trail.length) : match;
    // A bare scheme ("https://") names no host and carries nothing.
    if (/:\/\/$/.test(core)) return match;
    var origin = safeOrigin(core);
    if (!origin) return "[url]" + trail;
    if (!keepPath) return origin + trail;
    try { return origin + new URL(core).pathname + trail; } catch (e) { return origin + trail; }
  };
}

// A long run is a token when it mixes letters and digits; a long path or word
// of letters alone is left readable.
function maskLongRun(run) {
  return /[0-9]/.test(run) && /[A-Za-z]/.test(run) ? MASK : run;
}

// Every "Bearer <value>" and "Basic <value>" is masked whatever the value holds:
// a credential must not depend on its characters.
function maskScheme(match, scheme, space) {
  return scheme + space + MASK;
}

/**
 * @param {*} text any value; a non-string yields ""
 * @param {{keepPath: ?boolean}} [opts] keepPath: URLs keep their path, for data
 *   whose path is meaningful (a resource URI) rather than configuration
 */
function redactText(text, opts) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(URL_IN_TEXT, urlReducer(!!(opts && opts.keepPath)))
    .replace(AUTH_HEADER, "$1" + MASK)
    .replace(BEARER, maskScheme)
    .replace(CREDENTIAL_FLAG, "$1$2" + MASK)
    .replace(SECRET_PAIR, "$1$2" + MASK)
    .replace(JWT, MASK)
    .replace(PREFIXED, MASK)
    .replace(LONG_RUN, maskLongRun);
}

var MAX_DEPTH = 8;

/** A copy of a JSON-shaped value with every string redacted (opts as redactText). */
function redactDeep(value, opts, depth) {
  var d = depth || 0;
  if (typeof value === "string") return redactText(value, opts);
  if (!value || typeof value !== "object" || d >= MAX_DEPTH) {
    return typeof value === "number" || typeof value === "boolean" ? value : null;
  }
  if (Array.isArray(value)) return value.map(function (v) { return redactDeep(v, opts, d + 1); });
  var out = {};
  Object.keys(value).forEach(function (k) {
    if (k !== "__proto__") out[k] = redactDeep(value[k], opts, d + 1);
  });
  return out;
}

module.exports = { safeOrigin: safeOrigin, redactText: redactText, redactDeep: redactDeep, MASK: MASK };
