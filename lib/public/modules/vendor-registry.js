// vendor-registry.js - the agent registry as the server sent it, and the
// helpers every capability-gated control reads it through. Controls ask what
// the current agent can do (capabilityGate); nothing here or in a caller
// compares a vendor name. A control the agent cannot support is shown
// disabled with the one-line reason from the registry, never silently absent.

import { store } from './store.js';

// Names and avatars by vendor id, filled from the registry message. The two
// shipped agents are seeded only to cover the moment before that message
// arrives; the registry overrides them and adds every other agent.
export var VENDOR_NAMES = {
  claude: "Claude Code",
  codex: "Codex",
};
export var VENDOR_AVATARS = {
  claude: "/claude-code-avatar.png",
  codex: "/codex-avatar.png",
};

// What the registry message carries for the two shipped agents, seeded only for
// the moment before that message arrives (and for pages that never receive
// one). Once an agent is in the registry its own entry answers and nothing here
// is read. The first key is the agent assumed before any registry or session.
var SEED_VENDORS = {
  claude: {
    resumeCommand: "claude --resume {sessionId}",
    usage: { href: "https://claude.ai/settings/usage", title: "Check usage on claude.ai" },
    accentColor: "#cc785c",
    capabilities: {
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      costReporting: true,
      rateLimitScheduling: true,
      modelFamilyAliases: true,
    },
  },
  codex: {
    resumeCommand: "codex resume {sessionId}",
    usage: { href: "https://chatgpt.com/admin/usage", title: "Check usage on ChatGPT" },
    accentColor: "#10a37f",
    capabilities: {
      effortLevels: ["minimal", "low", "medium", "high", "xhigh"],
      costReporting: false,
      rateLimitScheduling: false,
      modelFamilyAliases: false,
    },
  },
};
var SEED_DEFAULT_VENDOR = Object.keys(SEED_VENDORS)[0];

function idsWhere(vendors, field) {
  return vendors.filter(function (v) { return v[field]; }).map(function (v) { return v.id; });
}

/**
 * Applies a vendor_registry message: names, avatars and the lists the picker
 * and the gated controls read.
 */
export function applyVendorRegistry(msg) {
  var vendors = Array.isArray(msg && msg.vendors) ? msg.vendors : [];
  vendors.forEach(function (v) {
    VENDOR_NAMES[v.id] = v.displayName;
    if (v.icon) VENDOR_AVATARS[v.id] = v.icon;
  });
  store.set({
    vendorRegistry: vendors,
    capabilityReasons: (msg && msg.reasons) || {},
    installedVendors: idsWhere(vendors, "installed"),
    availableVendors: idsWhere(vendors, "available"),
  });
}

/** The registry entry for an agent id, or null. */
export function vendorEntry(vendorId) {
  var vendors = store.get('vendorRegistry') || [];
  for (var i = 0; i < vendors.length; i++) {
    if (vendors[i].id === vendorId) return vendors[i];
  }
  return null;
}

/** The most preferred registered agent (the server sends them in order). */
export function defaultVendorId() {
  var vendors = store.get('vendorRegistry') || [];
  return vendors.length ? vendors[0].id : "";
}

/**
 * What an agent can do. The registry carries every agent's capabilities, so a
 * session on an agent other than the project default is gated on its own
 * agent. The capabilities the active session reported are the fallback for
 * the moment before the registry arrives.
 */
export function capabilitiesFor(vendorId) {
  var entry = vendorEntry(vendorId);
  if (entry) return entry.capabilities;
  return store.get('vendorCapabilities') || {};
}

/**
 * The agent the user is on: the one chosen or bound, else the registry's most
 * preferred, else the seeded default before any registry has arrived.
 */
export function activeVendorId() {
  return store.get('currentVendor') || defaultVendorId() || SEED_DEFAULT_VENDOR;
}

/** What the agent the user is on (chosen or bound) can do. */
export function currentCapabilities() {
  return capabilitiesFor(store.get('currentVendor') || defaultVendorId());
}

/**
 * One capability of an agent for a display that reads a value, not a gate. The
 * registry's own entry for that agent answers; before it has arrived the live
 * session's capabilities answer for the session's own agent only, and the seed
 * for that agent id otherwise. undefined when none knows the key.
 */
export function capabilityOf(vendorId, key) {
  var entry = vendorEntry(vendorId);
  if (entry && entry.capabilities && entry.capabilities[key] !== undefined) return entry.capabilities[key];
  var live = vendorId === store.get('currentVendor') ? store.get('vendorCapabilities') : null;
  if (live && live[key] !== undefined) return live[key];
  var seeded = SEED_VENDORS[vendorId];
  return seeded ? seeded.capabilities[key] : undefined;
}

// A registry field of an agent, from its entry or else the seed.
function vendorField(vendorId, field) {
  var entry = vendorEntry(vendorId);
  if (entry) return entry[field];
  var seeded = SEED_VENDORS[vendorId];
  return seeded ? seeded[field] : undefined;
}

/** The command that resumes a session in the agent's own CLI ("" if it has none). */
export function resumeCommandFor(vendorId, sessionId) {
  var template = vendorField(vendorId, "resumeCommand");
  return template ? template.replace("{sessionId}", sessionId) : "";
}

/**
 * Where the user checks an agent's usage: the avatar, name, link and tooltip
 * the usage displays show. null when the agent declares no usage page.
 */
export function usageMetaFor(vendorId) {
  var usage = vendorField(vendorId, "usage");
  if (!usage) return null;
  return {
    icon: VENDOR_AVATARS[vendorId] || "",
    alt: VENDOR_NAMES[vendorId] || vendorId,
    href: usage.href,
    title: usage.title,
  };
}

/** The agent's colour in the @mention menu ("" if it declares none). */
export function accentColorFor(vendorId) {
  return vendorField(vendorId, "accentColor") || "";
}

/**
 * The agents a plain @mention can reach: every registered agent, or the seeded
 * two before the registry arrives. Each is the id and display data the menu draws.
 */
export function mentionableVendors() {
  var registered = store.get('vendorRegistry') || [];
  var ids = registered.length ? registered.map(function (v) { return v.id; }) : Object.keys(SEED_VENDORS);
  return ids.map(function (id) {
    return { id: id, name: VENDOR_NAMES[id] || id, icon: VENDOR_AVATARS[id] || "", color: accentColorFor(id) };
  });
}

/**
 * Whether a control gated on one capability is usable, and when it is not, the
 * one line that says why.
 * @param {string} key  a capability of the YOKE ledger
 * @returns {{enabled: boolean, reason: string}}
 */
export function capabilityGate(key) {
  // The server's word on this session and this person comes first.
  var refusal = key === "fork" ? store.get('forkRefusal') : "";
  if (refusal) return { enabled: false, reason: refusal };
  return capabilityGateFor(store.get('currentVendor') || defaultVendorId(), key);
}

/**
 * The same gate for one agent's own capability, for a control on something that
 * belongs to an agent other than the one the user is on (a session in the list,
 * a row of the import picker). An agent the page has no record of is disabled
 * with the ledger's reason: an unknown answer is never an enabled control.
 * @param {string} vendorId
 * @param {string} key  a capability of the YOKE ledger
 * @returns {{enabled: boolean, reason: string}}
 */
export function capabilityGateFor(vendorId, key) {
  var value = capabilityOf(vendorId, key);
  // The agent the user is on, before the registry has arrived: what its live
  // session reported answers, as it always has for the current agent.
  if (value === undefined && !vendorEntry(vendorId) && vendorId === (store.get('currentVendor') || defaultVendorId())) {
    value = currentCapabilities()[key];
  }
  var enabled = Array.isArray(value) ? value.length > 0 : value === true;
  var reasons = store.get('capabilityReasons') || {};
  var entry = vendorEntry(vendorId);
  var own = entry && entry.capabilityReasons ? entry.capabilityReasons[key] : "";
  return { enabled: enabled, reason: enabled ? "" : (own || reasons[key] || "This agent does not support this.") };
}

function escapeAttr(text) {
  return String(text).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Attribute text for a button whose use depends on a capability: a plain title
 * when usable, otherwise marked aria-disabled with the reason in the title.
 * @param {string} key    capability
 * @param {string} label  what the control does
 */
export function gatedButtonAttrs(key, label) {
  return buttonAttrs(capabilityGate(key), label);
}

/** The same attribute text from a gate the caller has already asked. */
export function buttonAttrs(gate, label) {
  if (gate.enabled) return 'title="' + escapeAttr(label) + '"';
  // Not `disabled`, which would get no press to say why on.
  return 'title="' + escapeAttr(label + " (unavailable): " + gate.reason) + '" aria-disabled="true"';
}

// The server's word on a fork can change while the messages are on screen, so
// the fork controls already drawn follow it.
store.subscribe(['forkRefusal'], function () {
  if (typeof document === "undefined" || !document.querySelectorAll) return;
  var gate = capabilityGate("fork");
  Array.from(document.querySelectorAll(".msg-action-fork")).forEach(function (button) {
    button.disabled = !gate.enabled;
    button.title = gate.enabled ? "Fork" : "Fork (unavailable): " + gate.reason;
    button.setAttribute("aria-disabled", String(!gate.enabled));
  });
});

/** The command that signs in to an agent, from the registry ("" if unknown). */
export function loginCommandFor(vendorId) {
  var entry = vendorEntry(vendorId);
  return entry ? entry.loginCommand : "";
}

/**
 * One sentence on a vendor's CLI version and updates, from the registry's
 * `update` field: the version in use, whether updates are on (and why not), and
 * a pending update. A vendor with no updater reports only its version.
 */
function updateLine(update) {
  var parts = [update.version ? "Version " + update.version : "Version unknown"];
  if (update.updates) {
    parts.push(update.updates.enabled ? "updates on" : "updates off (" + (update.updates.reason || "turned off") + ")");
  }
  if (update.pending && update.pending.deferred) parts.push("update pending until no turn is running");
  return parts.join(", ");
}

/**
 * The picker's rows, one per registered agent.
 * An agent whose install lookup failed is not reported as missing: its row says
 * the check could not be made, with the failure class.
 * An agent that is not usable says why when its probe knows (not installed, too
 * old, an override that points nowhere); one that is usable says which binary
 * and version will run.
 * @returns {Array<{id: string, displayName: string, icon: string, installed: boolean, checkFailed: boolean, active: boolean, title: string}>}
 */
export function pickerRows(vendors, current) {
  return (vendors || []).map(function (v) {
    var checkFailed = !v.installed && !!v.probeFailure;
    var detail = v.installDetail || {};
    var title = v.displayName;
    if (checkFailed) title = v.displayName + ". Could not check: " + v.probeFailure + ". Use Re-check to try again.";
    else if (!v.installed && detail.reason) title = v.displayName + ". " + detail.reason;
    else if (!v.installed) title = v.displayName + " is not installed. " + v.installHint;
    else if (detail.version) title = v.displayName + " " + detail.version + (detail.path ? " (" + detail.path + ")" : "");
    if (v.installed && v.update) title += ". " + updateLine(v.update);
    return {
      id: v.id,
      displayName: v.displayName,
      icon: v.icon || "",
      installed: !!v.installed,
      checkFailed: checkFailed,
      active: v.id === current,
      title: title,
    };
  });
}
