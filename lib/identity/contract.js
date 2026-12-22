"use strict";

// Constants of the published Identity Assertion contract (version 2.2.0). The
// console implements the contract from its text, a JWS library and the vendored
// conformance vectors; it shares no code with any issuer.

var CONTRACT_VERSION = "2.2.0";

// The assertion majors (`cia`). An assertion carries the lowest one that can say
// what it claims, and each has its own origin vocabulary.
var BASE_MAJOR = 1;
var LATEST_MAJOR = 2;

// The origin of a session a person drives: major 2 only, always workload-grade,
// and never evidence that a person is present at a turn.
var DRIVEN_ORIGIN = "driven";

// What the console delivers a session's assertion through.
var IDENTITY_DIR_ENV = "CLAGENTIC_IDENTITY_DIR";
var IDENTITY_FILE = "identity.jwt";
var IDENTITY_TMP_DIR = "tmp";

var MAX_LIFETIME_SECONDS = 43200;
var MAX_FILE_BYTES = 16384;
var MAX_JWKS_BYTES = 65536;

var ALGORITHMS = Object.freeze(["EdDSA", "ES256"]);
var GRADES = Object.freeze(["workload", "harness"]);

var BASE_ORIGINS = Object.freeze(["human", "scheduled", "loop", "trigger", "agent"]);
var ORIGINS_BY_MAJOR = new Map([
  [BASE_MAJOR, BASE_ORIGINS],
  [LATEST_MAJOR, Object.freeze(BASE_ORIGINS.concat(DRIVEN_ORIGIN))],
]);

// The origins an assertion of this `cia` may carry, or null for a `cia` the
// console does not support (anything that is not one of the numbers above).
function originsOf(major) {
  return ORIGINS_BY_MAJOR.get(major) || null;
}

var ACTOR_PATTERN = /^(agent|runtime):[A-Za-z0-9._-]{1,128}$/;
var SUBJECT_PATTERN = /^(human|agent|runtime):[A-Za-z0-9._-]{1,128}$/;
var ROLE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
var NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

// RegExp.prototype.test coerces its argument to a string, so null, true or 5
// would pass for the names "null", "true" and "5". Every check of a name against
// one of the patterns above goes through here instead.
function matches(pattern, value) {
  return typeof value === "string" && pattern.test(value);
}

// The names providers record on a session. "declared" is the record of a
// session that has no assertion: the console says what it did, nothing is signed.
var PROVIDERS = Object.freeze({
  GATEKEEPER: "gatekeeper",
  JWKS_SELF: "jwks-self",
  DECLARED: "declared",
});

module.exports = {
  CONTRACT_VERSION: CONTRACT_VERSION,
  BASE_MAJOR: BASE_MAJOR,
  LATEST_MAJOR: LATEST_MAJOR,
  DRIVEN_ORIGIN: DRIVEN_ORIGIN,
  IDENTITY_DIR_ENV: IDENTITY_DIR_ENV,
  IDENTITY_FILE: IDENTITY_FILE,
  IDENTITY_TMP_DIR: IDENTITY_TMP_DIR,
  MAX_LIFETIME_SECONDS: MAX_LIFETIME_SECONDS,
  MAX_FILE_BYTES: MAX_FILE_BYTES,
  MAX_JWKS_BYTES: MAX_JWKS_BYTES,
  ALGORITHMS: ALGORITHMS,
  GRADES: GRADES,
  originsOf: originsOf,
  ACTOR_PATTERN: ACTOR_PATTERN,
  SUBJECT_PATTERN: SUBJECT_PATTERN,
  ROLE_PATTERN: ROLE_PATTERN,
  NAME_PATTERN: NAME_PATTERN,
  matches: matches,
  PROVIDERS: PROVIDERS,
};
