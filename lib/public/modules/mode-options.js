// mode-options.js - the permission modes the config chip offers, with their
// labels and one-line hints. Import-free so it can be exercised without the
// frontend module graph.
//
// Default, Plan and Accept edits are offered whenever the session's agent
// declares permission modes at all (the caller gates on that capability); an
// agent that declares none is shown no mode list. Don't ask and Auto exist only
// in Claude Code: they are offered for a session whose vendor declares them in
// capabilities.permissionModes, so a vendor that does not (Codex, or one whose
// capabilities are not known yet) never shows them. A mode the vendor reports
// unavailable, or refused for the session, stays listed but disabled, with the
// vendor's reason. Bypass permissions is
// offered when the daemon allows it. Labels and hints follow the Claude Agent
// SDK's PermissionMode definitions; only one label contains the word "auto",
// so the picker never shows two kinds of auto.

var BASE_MODES = [
  { value: "default", label: "Default", hint: "Asks before each action that needs permission." },
  { value: "plan", label: "Plan", hint: "Plans only and makes no changes until you approve the plan." },
  { value: "acceptEdits", label: "Accept edits", hint: "Approves file edits automatically and asks for everything else." },
];

var CAPABILITY_MODES = [
  { value: "dontAsk", label: "Don’t ask (deny)", hint: "Never asks. Denies any action that is not already approved." },
  { value: "auto", label: "Auto (model decides)", hint: "A model approves or denies each action and asks you only when it cannot decide." },
];

var FULL_AUTO = { value: "bypassPermissions", label: "Bypass permissions", hint: "Skips permission checks and approves every action." };

// Where nobody chose a mode. `running` is the mode Claude named, if it has.
export function unchosenModeNote(running) {
  return running ? "Not chosen here: this is the mode Claude runs in, from its own settings or set by a loop."
    : "Not chosen here: Claude's own settings decide. The mode shows once Claude has started.";
}

// Why a mode is shown disabled, by mode value: the vendor's own word for it.
// `selectedModel` carries the pre-click signal (the vendor reporting
// supportsAutoMode false for the model); `unavailableModes` is what the session
// recorded when the vendor refused the mode, { mode: refusal text }. A mode the
// vendor has said nothing against has no entry.
function unavailableReasons(selectedModel, unavailableModes) {
  var reasons = {};
  if (selectedModel && typeof selectedModel === "object" && selectedModel.supportsAutoMode === false) {
    reasons.auto = "The selected model does not support Auto mode.";
  }
  if (unavailableModes && typeof unavailableModes === "object") {
    Object.keys(unavailableModes).forEach(function (mode) {
      var text = unavailableModes[mode];
      if (typeof text === "string" && text) reasons[mode] = text;
    });
  }
  return reasons;
}

function withAvailability(option, reasons) {
  var reason = Object.prototype.hasOwnProperty.call(reasons, option.value) ? reasons[option.value] : "";
  return Object.assign({}, option, { disabled: !!reason, reason: reason });
}

/**
 * The modes only some agents run (Don't ask, Auto), for the settings pages'
 * default-mode picker, which lists the base modes with its own wording: those
 * of them the agent declares, with the hint under the picker's `desc` name. A
 * mode the vendor reports unavailable before the click (per-model
 * supportsAutoMode false) is listed disabled with its reason. A default is no
 * session's own choice, so a refusal one session recorded never reaches it.
 * @param {?object} capabilities - the agent's capabilities.
 * @param {?object} selectedModel - an enriched model the picker is shown for.
 * @returns {{value: string, label: string, desc: string, disabled: boolean, reason: string}[]}
 */
export function capabilityModeOptions(capabilities, selectedModel) {
  var declared = capabilities && Array.isArray(capabilities.permissionModes) ? capabilities.permissionModes : [];
  var reasons = unavailableReasons(selectedModel, null);
  return CAPABILITY_MODES.filter(function (m) {
    return declared.indexOf(m.value) !== -1;
  }).map(function (m) {
    var o = withAvailability(m, reasons);
    return { value: o.value, label: o.label, desc: o.hint, disabled: o.disabled, reason: o.reason };
  });
}

/**
 * @param {?object} capabilities - the session vendor's capabilities.
 * @param {boolean} fullAutoEnabled
 * @param {?object} selectedModel - the session's selected enriched model. Auto
 *   is disabled when the vendor reported supportsAutoMode false for it; true,
 *   absent or non-boolean keeps the capability-declared behaviour.
 * @param {?object} unavailableModes - { mode: refusal text }: modes the vendor
 *   refused for this session, kept disabled with that text.
 * @returns {{value: string, label: string, hint: string, disabled: boolean, reason: string}[]}
 */
export function modeOptions(capabilities, fullAutoEnabled, selectedModel, unavailableModes) {
  var declared = capabilities && Array.isArray(capabilities.permissionModes) ? capabilities.permissionModes : [];
  var reasons = unavailableReasons(selectedModel, unavailableModes);
  var options = BASE_MODES.slice();
  CAPABILITY_MODES.forEach(function (m) {
    if (declared.indexOf(m.value) !== -1) options.push(m);
  });
  if (fullAutoEnabled) options.push(FULL_AUTO);
  return options.map(function (o) { return withAvailability(o, reasons); });
}
