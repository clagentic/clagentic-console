// registry.js - the YOKE vendor registry. Each adapter module registers one
// descriptor; everything that needs to know which agents exist (adapter
// creation, install detection, the binary allowlist, the login command, the
// agent picker, default selection, capability gating) reads it from here, so
// adding an agent is registering one more descriptor and nothing else.

var iface = require("./interface");
var envOwnership = require("./env-ownership");

var _vendors = new Map();

function UnknownVendorError(vendor) {
  var err = new Error("[YOKE] Unknown adapter vendor: " + String(vendor));
  err.code = "YOKE_UNKNOWN_VENDOR";
  err.vendor = vendor;
  return err;
}

function DisallowedBinaryError(name) {
  var err = new Error("[YOKE] Disallowed binary name: " + String(name));
  err.code = "YOKE_DISALLOWED_BINARY";
  err.binary = name;
  return err;
}

function requireString(descriptor, field) {
  if (typeof descriptor[field] !== "string" || !descriptor[field]) {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' needs a non-empty string '" + field + "'");
  }
}

function requireFunction(descriptor, field) {
  if (typeof descriptor[field] !== "function") {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' needs a function '" + field + "'");
  }
}

function requireBoolean(descriptor, field) {
  if (typeof descriptor[field] !== "boolean") {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' needs a boolean '" + field + "'");
  }
}

function requireStringList(descriptor, field) {
  var value = descriptor[field];
  if (!Array.isArray(value) || value.some(function (v) { return typeof v !== "string" || !v; })) {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' needs '" + field + "' as an array of non-empty strings");
  }
}

function requireOptionalFeatures(descriptor) {
  var features = descriptor.optionalFeatures;
  if (features === undefined) return;
  var seen = Object.create(null);
  // Array.from, because every() skips the holes of a sparse list.
  var ok = Array.isArray(features) && Array.from(features).every(function (f) {
    if (!f || typeof f.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(f.id) || seen[f.id]) return false;
    seen[f.id] = true;
    return typeof f.label === "string" && !!f.label && typeof f.description === "string" && !!f.description &&
      typeof f.defaultOn === "boolean" && typeof f.variables === "function";
  });
  if (!ok) {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' optionalFeatures needs entries with a distinct id, label, description, boolean defaultOn and a function variables");
  }
}

var LOGIN_PATTERN_KEYS = ["url", "codePrompt", "userCode"];

// Each pattern must compile, because the browser compiles it and a bad one
// would otherwise only show as a panel that never appears.
function requireLoginPatterns(descriptor) {
  var patterns = descriptor.loginPatterns;
  var fail = function (why) {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' loginPatterns " + why);
  };
  if (!patterns || typeof patterns !== "object") fail("must be an object");
  if (typeof patterns.url !== "string" || !patterns.url) fail("needs a non-empty 'url' pattern");
  Object.keys(patterns).forEach(function (key) {
    if (LOGIN_PATTERN_KEYS.indexOf(key) === -1) fail("has an unknown key: " + key);
    if (typeof patterns[key] !== "string" || !patterns[key]) fail("'" + key + "' must be a non-empty string");
    try {
      new RegExp(patterns[key]);
    } catch (e) {
      fail("'" + key + "' is not a valid regular expression");
    }
  });
}

// The colour is written into a style attribute, so only a bare colour passes:
// a hex form, or rgb()/hsl() whose arguments are numbers (no ';', quote or url()).
var ACCENT_COLOR_PATTERN = /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})|(?:rgb|hsl)\(\s*\d+(?:\.\d+)?%?\s*(?:,\s*\d+(?:\.\d+)?%?\s*){2}\)|(?:rgb|hsl)\(\s*\d+(?:\.\d+)?%?(?:\s+\d+(?:\.\d+)?%?){2}\s*\))$/;

// The optional display fields the browser reads. An agent that omits one has the
// matching display left out (no resume line, no usage link), never a guess.
function requireDisplayFields(descriptor) {
  var fail = function (why) {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' " + why);
  };
  if (descriptor.resumeCommand !== undefined) {
    if (typeof descriptor.resumeCommand !== "string" || descriptor.resumeCommand.indexOf("{sessionId}") === -1) {
      fail("resumeCommand must be a string holding the {sessionId} placeholder");
    }
  }
  if (descriptor.usage !== undefined) {
    var usage = descriptor.usage;
    if (!usage || typeof usage !== "object" || typeof usage.href !== "string" || !usage.href ||
        typeof usage.title !== "string" || !usage.title) {
      fail("usage must be an object with a non-empty 'href' and 'title'");
    }
    var parsed = null;
    try {
      parsed = new URL(usage.href);
    } catch (e) {
      fail("usage.href must be an absolute http or https URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      fail("usage.href must be an absolute http or https URL");
    }
  }
  if (descriptor.accentColor !== undefined &&
      (typeof descriptor.accentColor !== "string" || !ACCENT_COLOR_PATTERN.test(descriptor.accentColor))) {
    fail("accentColor must be #rgb, #rrggbb, or rgb()/hsl() with numeric arguments");
  }
}

/** Whether the descriptor owns a variable name, by exact name or by prefix. */
function descriptorOwns(descriptor, name) {
  return envOwnership.owns({ names: descriptor.ownedEnvNames, prefixes: descriptor.ownedEnvPrefixes }, name);
}

/**
 * A credential group is a set of variables that work together (an access key
 * id and its secret). Owning part of one would let the rest leak from the
 * daemon's environment, so every prefix and name of every declared group must
 * be owned by the descriptor, by the same matcher that resolves ownership.
 * @returns {Array<{id: string, prefixes: string[], envNames: string[]}>} a copy of the groups
 */
function validateCredentialGroups(descriptor) {
  var groups = descriptor.credentialGroups === undefined ? [] : descriptor.credentialGroups;
  if (!Array.isArray(groups)) {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' needs 'credentialGroups' as an array");
  }
  return groups.map(function (group) {
    if (!group || typeof group.id !== "string" || !group.id) {
      throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' has a credential group without an id");
    }
    var prefixes = group.prefixes === undefined ? [] : group.prefixes;
    var names = group.envNames === undefined ? [] : group.envNames;
    requireStringList({ id: descriptor.id, prefixes: prefixes }, "prefixes");
    requireStringList({ id: descriptor.id, envNames: names }, "envNames");
    prefixes.forEach(function (prefix) {
      if (descriptor.ownedEnvPrefixes.indexOf(prefix) === -1) {
        throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' declares credential group '" + group.id
          + "' but does not own the " + prefix + " namespace; a credential set is owned whole");
      }
    });
    names.forEach(function (name) {
      if (!descriptorOwns(descriptor, name)) {
        throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' declares credential group '" + group.id
          + "' but does not own " + name + "; a credential set is owned whole");
      }
    });
    return { id: group.id, prefixes: prefixes.slice(), envNames: names.slice() };
  });
}

/**
 * Registers a vendor.
 *
 * Descriptor:
 *   id               string    the vendor id sessions are bound to ("claude")
 *   displayName      string    name shown to the user ("Claude Code")
 *   icon             string    optional URL path of the avatar image
 *   resumeCommand    optional string  the shell command that resumes a session in
 *                              the agent's own CLI, with {sessionId} where the id
 *                              goes ("claude --resume {sessionId}"). Absent: the
 *                              session info shows no resume line
 *   usage            optional {href, title}  where the user checks the agent's
 *                              usage, and the link's tooltip. Absent: no usage link
 *   accentColor      optional string  the agent's colour in the @mention menu
 *   priority         number    lower is preferred when choosing a default
 *   binaryNames      string[]  executables the install probe may look up; the
 *                              allowlist for lookups is the union over vendors
 *   probeInstalled   function(ctx) -> boolean | {installed, detail}; ctx.lookupBinary(name)
 *                    -> boolean, ctx.linuxUser (the OS user asked about, or null).
 *                    detail ({path, version, reason}) is shown beside the agent
 *   recheck          optional function(): forget what the probe remembered, so
 *                    the next probe looks again (a user installed or updated it)
 *   checkAuth        function(runtimeEnvOverlay, osUsers) -> boolean; the overlay is the
 *                    Settings variables of the runtime asked about, or null;
 *                    osUsers is true under os-users mode
 *   installHint      string    one line telling the user how to install it
 *   loginCommand     string    the one place the login command is written
 *   loginPatterns    optional {url, codePrompt?, userCode?}  regular expression
 *                    sources (no flags) the browser applies to the login
 *                    terminal's own output, so it can offer the sign-in link and
 *                    code entry. url matches the sign-in URL; codePrompt matches
 *                    the line asking the user to paste a code; userCode has one
 *                    capture group, the code the agent displays for the user to
 *                    enter on the sign-in page. Lines are joined with a newline
 *                    after hard-wrapped URLs are rejoined. Absent: no sign-in panel
 *   osUsersSupported boolean   can run under per-user OS isolation; when false the
 *                              agent is disabled, with a reason, in that mode
 *   needsRuntimeEnv  boolean   every entry point requires runtimeEnv
 *   perProjectRuntime, activityTokens
 *                    optional booleans (false when absent): adapter traits, how
 *                    the console drives the adapter (interface.js TRAITS). Never
 *                    resolved or overridden; read with traitOf.
 *   ownedEnvNames    string[]  exact environment variable names this agent reads
 *                              for its own endpoint and credentials
 *   ownedEnvPrefixes optional string[]  namespaces of variables this agent owns
 *                              whole ("AWS_"); every variable under one is owned
 *   credentialGroups optional {id, prefixes[], envNames[]}[]  variables that work
 *                              as one credential set; each prefix and name must
 *                              be owned by the descriptor
 *   nativeInstructionFiles string[]  project instruction files the agent reads
 *                              itself, so the console does not inject them again
 *   effectiveRuntimeEnv optional function(env, osUsers) -> env; the environment this
 *                              agent's CLI actually sees, given the composed one
 *                              (a file the CLI applies over it). Read only to
 *                              classify, never handed on
 *   optionalFeatures optional {id, label, description, defaultOn,
 *                              variables}[]  what a person can switch for this
 *                              agent's sessions (docs/guides/AGENT-FEATURES.md).
 *                              The console reads all but variables, which only
 *                              the agent's own start calls
 *   interruptMessage string    shown when the user stops a turn
 *   capabilityReasons optional object  capability key -> the line shown beside a
 *                              control this agent has disabled, in place of the
 *                              ledger's general one
 *   capabilities     object    the declared capabilities (interface.js ledger)
 *   createAdapter    function(opts) -> adapter
 *
 * @param {object} descriptor
 * @returns {object} the registered (frozen) descriptor, capabilities completed
 */
function register(descriptor) {
  if (!descriptor || typeof descriptor !== "object") {
    throw new Error("[YOKE] A vendor descriptor must be an object");
  }
  requireString(descriptor, "id");
  requireString(descriptor, "displayName");
  requireString(descriptor, "installHint");
  requireString(descriptor, "loginCommand");
  requireString(descriptor, "interruptMessage");
  requireStringList(descriptor, "binaryNames");
  requireStringList(descriptor, "ownedEnvNames");
  if (descriptor.ownedEnvPrefixes === undefined) descriptor = Object.assign({}, descriptor, { ownedEnvPrefixes: [] });
  requireStringList(descriptor, "ownedEnvPrefixes");
  requireStringList(descriptor, "nativeInstructionFiles");
  requireFunction(descriptor, "probeInstalled");
  requireFunction(descriptor, "checkAuth");
  requireFunction(descriptor, "createAdapter");
  if (descriptor.recheck !== undefined) requireFunction(descriptor, "recheck");
  if (descriptor.effectiveRuntimeEnv !== undefined) requireFunction(descriptor, "effectiveRuntimeEnv");
  requireBoolean(descriptor, "osUsersSupported");
  requireBoolean(descriptor, "needsRuntimeEnv");
  if (descriptor.loginPatterns !== undefined) requireLoginPatterns(descriptor);
  requireDisplayFields(descriptor);
  requireOptionalFeatures(descriptor);
  if (descriptor.capabilityReasons === undefined) descriptor = Object.assign({}, descriptor, { capabilityReasons: {} });
  Object.keys(descriptor.capabilityReasons).forEach(function (key) {
    if (!iface.isCapabilityKey(key) || typeof descriptor.capabilityReasons[key] !== "string" || !descriptor.capabilityReasons[key]) {
      throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' capabilityReasons needs a ledger key with a non-empty string: " + key);
    }
  });
  var traitDefaults = {};
  iface.TRAIT_KEYS.forEach(function (key) {
    if (descriptor[key] === undefined) traitDefaults[key] = false;
    else requireBoolean(descriptor, key);
  });
  if (Object.keys(traitDefaults).length) descriptor = Object.assign({}, descriptor, traitDefaults);
  if (typeof descriptor.priority !== "number") {
    throw new Error("[YOKE] Vendor descriptor '" + descriptor.id + "' needs a numeric 'priority'");
  }
  if (_vendors.has(descriptor.id)) {
    throw new Error("[YOKE] Vendor already registered: " + descriptor.id);
  }
  var credentialGroups = validateCredentialGroups(descriptor);
  iface.validateCapabilities(descriptor.capabilities, "vendor '" + descriptor.id + "'");

  var entry = Object.assign({}, descriptor, {
    credentialGroups: credentialGroups,
    // The agent's own list, not a copy of it: the one its start reads.
    optionalFeatures: descriptor.optionalFeatures || [],
    icon: descriptor.icon || "",
    binaryNames: descriptor.binaryNames.slice(),
    ownedEnvNames: descriptor.ownedEnvNames.slice(),
    ownedEnvPrefixes: descriptor.ownedEnvPrefixes.slice(),
    nativeInstructionFiles: descriptor.nativeInstructionFiles.slice(),
    capabilities: iface.completeCapabilities(descriptor.capabilities),
    capabilityReasons: Object.assign({}, descriptor.capabilityReasons),
  });
  _vendors.set(entry.id, entry);
  return entry;
}

/** Removes a vendor. Returns whether it was registered. */
function unregister(id) {
  return _vendors.delete(id);
}

function isKnown(id) {
  return typeof id === "string" && _vendors.has(id);
}

/** The descriptor for an id, or throws the named unknown-vendor error. */
function getVendor(id) {
  if (!isKnown(id)) throw UnknownVendorError(id);
  return _vendors.get(id);
}

/** All descriptors, preferred first. */
function list() {
  return Array.from(_vendors.values()).sort(function (a, b) {
    return a.priority - b.priority || (a.id < b.id ? -1 : 1);
  });
}

function ids() {
  return list().map(function (d) { return d.id; });
}

/**
 * The declared capabilities of a registered vendor (a copy). A declaration is
 * only the starting point: a session-facing decision reads the resolved set
 * (lib/session-capabilities.js), never this.
 */
function declaredCapabilities(id) {
  return iface.completeCapabilities(getVendor(id).capabilities);
}

/**
 * An adapter trait (interface.js TRAITS). A trait is a fact about the adapter,
 * so it is read from the descriptor and never resolved against a session. A
 * name that is not registered has no traits: false, never a throw, because the
 * name may come from a session or a client.
 */
function traitOf(id, key) {
  if (!iface.isTraitKey(key)) throw new Error("[YOKE] Unknown adapter trait: " + String(key));
  return isKnown(id) ? _vendors.get(id)[key] === true : false;
}

function loginCommandFor(id) {
  return getVendor(id).loginCommand;
}

function displayNameFor(id) {
  return getVendor(id).displayName;
}

/** Whether a registered vendor owns the environment variable name. */
function ownsEnvName(id, name) {
  return descriptorOwns(getVendor(id), name);
}

/** The id of the registered vendor that owns the variable name, or null. */
function ownerOfEnvName(name) {
  var all = list();
  for (var i = 0; i < all.length; i++) {
    if (descriptorOwns(all[i], name)) return all[i].id;
  }
  return null;
}

/**
 * A copy of env without the variables the vendor owns, so a session that is to
 * use its own endpoint and credentials does not inherit the daemon's.
 */
function withoutOwnedEnv(id, env) {
  var vendor = getVendor(id);
  var out = {};
  Object.keys(env || {}).forEach(function (name) {
    if (!descriptorOwns(vendor, name)) out[name] = env[name];
  });
  return out;
}

/** Executable names the install probe may look up. */
function binaryNames() {
  var names = [];
  list().forEach(function (d) {
    d.binaryNames.forEach(function (n) { if (names.indexOf(n) === -1) names.push(n); });
  });
  return names;
}

/** Throws the named error unless the name belongs to a registered vendor. */
function assertAllowedBinary(name) {
  if (binaryNames().indexOf(name) === -1) throw DisallowedBinaryError(name);
}

/**
 * The vendor a project starts on: the most preferred of the available ones,
 * or the most preferred registered vendor when none is available.
 * @param {string[]} availableIds
 */
function defaultVendorId(availableIds) {
  var all = ids();
  var avail = Array.isArray(availableIds) ? availableIds : [];
  for (var i = 0; i < all.length; i++) {
    if (avail.indexOf(all[i]) !== -1) return all[i];
  }
  return all[0] || null;
}

/**
 * The registry as the browser needs it: serializable, no functions.
 * @param {{installed: string[], available: string[], capabilities: ?object, probeFailures: ?object, details: ?object}} state
 *   details maps a vendor id to what its probe found: {path, version, reason}.
 *   probeFailures maps a vendor id to the class of an install lookup that
 *   failed, so the picker says it could not check instead of "not installed".
 *   capabilities, when given, maps a vendor id to what a live session has
 *   resolved for it; a vendor without an entry shows its declaration.
 */
function describeForClient(state) {
  var installed = (state && state.installed) || [];
  var available = (state && state.available) || [];
  var resolved = (state && state.capabilities) || {};
  var failures = (state && state.probeFailures) || {};
  var details = (state && state.details) || {};
  return list().map(function (d) {
    var live = Object.prototype.hasOwnProperty.call(resolved, d.id) ? resolved[d.id] : d.capabilities;
    return {
      installDetail: Object.prototype.hasOwnProperty.call(details, d.id) ? details[d.id] : null,
      id: d.id,
      displayName: d.displayName,
      icon: d.icon,
      installHint: d.installHint,
      loginCommand: d.loginCommand,
      loginPatterns: d.loginPatterns ? Object.assign({}, d.loginPatterns) : null,
      resumeCommand: d.resumeCommand || "",
      usage: d.usage ? Object.assign({}, d.usage) : null,
      accentColor: d.accentColor || "",
      optionalFeatures: d.optionalFeatures.map(function (f) {
        return { id: f.id, label: f.label, description: f.description, defaultOn: f.defaultOn };
      }),
      osUsersSupported: d.osUsersSupported,
      installed: installed.indexOf(d.id) !== -1,
      probeFailure: Object.prototype.hasOwnProperty.call(failures, d.id) ? failures[d.id] : null,
      available: available.indexOf(d.id) !== -1,
      capabilities: iface.completeCapabilities(live),
      capabilityReasons: Object.assign({}, d.capabilityReasons),
    };
  });
}

/**
 * Whether per-user OS isolation rules an agent out: it is on and the agent does
 * not support it. Fail-closed callers never create or start such an agent.
 * @param {string} id
 * @param {boolean} osUsers
 */
function disabledByOsUsers(id, osUsers) {
  return !!osUsers && getVendor(id).osUsersSupported !== true;
}

/** The reason shown for an agent that per-user OS isolation rules out. */
function osUsersReasonFor(id) {
  return getVendor(id).displayName + " is not yet isolated per OS user";
}

/** key -> the one line shown beside a control the agent cannot support. */
function capabilityReasons() {
  var out = {};
  iface.CAPABILITY_KEYS.forEach(function (key) { out[key] = iface.CAPABILITIES[key].reason; });
  return out;
}

module.exports = {
  register: register,
  unregister: unregister,
  isKnown: isKnown,
  get: getVendor,
  list: list,
  ids: ids,
  declaredCapabilities: declaredCapabilities,
  traitOf: traitOf,
  loginCommandFor: loginCommandFor,
  displayNameFor: displayNameFor,
  binaryNames: binaryNames,
  ownsEnvName: ownsEnvName,
  ownerOfEnvName: ownerOfEnvName,
  withoutOwnedEnv: withoutOwnedEnv,
  assertAllowedBinary: assertAllowedBinary,
  defaultVendorId: defaultVendorId,
  describeForClient: describeForClient,
  disabledByOsUsers: disabledByOsUsers,
  osUsersReasonFor: osUsersReasonFor,
  capabilityReasons: capabilityReasons,
};
