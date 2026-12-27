// app-panels.js - Config chip, usage panel, status panel, context panel
// Extracted from app.js (PR-30)

import { iconHtml, refreshIcons } from "./icons.js";
import { escapeHtml, showToast } from "./utils.js";
import { store } from './store.js';
import { getWs } from './ws-ref.js';
import { pickerRows, defaultVendorId, capabilityGate, currentCapabilities, capabilityOf, activeVendorId } from './vendor-registry.js';
import { renderVendorPicker } from './vendor-picker.js';
import { splitModelsByTier, renderScopeLabel, CODEX_CONTROLS, codexChoices } from './settings-defaults.js';
import { isSonnetModel } from './model-families.js';
import { hasContext1m, withContext1m } from './context-1m-beta.js';
import { modeOptions, unchosenModeNote } from './mode-options.js';
import { isNearingCompaction } from './compaction-state.js';
import { openInfoPanel } from './info-panel.js';
import { closeMenu, isMenuOpen } from './overlay-registry.js';
// Plain script shared with the daemon: the one list of getContextUsage() fields
// the console depends on. Importing it leaves it on globalThis.
import "../context-usage-shape.js";

var usageShape = globalThis.ClagenticContextUsageShape;
if (!usageShape) throw new Error("context-usage-shape.js did not load");

// --- Module-owned state (not in store) ---
// sessionUsage.context = last-turn context fill (lastStreamInputTokens) — not cumulative,
// just the most recent value. Correct for display without any accumulation issues.
var sessionUsage = { cost: 0, context: 0, output: 0, cacheWrite: 0, turns: 0 };
var contextData = { contextWindow: 0, maxOutputTokens: 0, model: "-", cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, turns: 0 };
var ctxPopoverEl = null;
var ctxHoverTimer = null;
var statusRefreshTimer = null;

// --- DOM refs ---
var configChipWrap = null;
var configChip = null;
var configChipLabel = null;
var configPopover = null;
var configModelList = null;
var configModeList = null;
var configEffortSection = null;
var configEffortBar = null;
var configBetaSection = null;
var configBeta1mBtn = null;
var configThinkingSection = null;
var configThinkingBar = null;
var configThinkingBudgetRow = null;
var configThinkingBudgetInput = null;
var configApprovalSection = null;
var configApprovalBar = null;
var configSandboxSection = null;
var configSandboxBar = null;
var configWebsearchSection = null;
var configWebsearchBar = null;

var usagePanel = null;
var usageCostEl = null;
var usageContextEl = null;
var usageOutputEl = null;
var usageCacheWriteEl = null;
var usageTurnsEl = null;

var statusPanel = null;
var statusPidEl = null;
var statusUptimeEl = null;
var statusRssEl = null;
var statusHeapUsedEl = null;
var statusHeapTotalEl = null;
var statusExternalEl = null;
var statusSessionsEl = null;
var statusProcessingEl = null;
var statusClientsEl = null;
var statusTerminalsEl = null;

var contextPanel = null;
var contextPanelClose = null;
var contextPanelMinimize = null;
var contextBarFill = null;
var contextBarPct = null;
var contextUsedEl = null;
var contextWindowEl = null;
var contextMaxOutputEl = null;
var contextInputEl = null;
var contextOutputEl = null;
var contextCacheReadEl = null;
var contextCacheWriteEl = null;
var contextModelEl = null;
var contextCostEl = null;
var contextTurnsEl = null;
var contextReasoningEl = null;
var contextMini = null;
var contextMiniFill = null;
var contextMiniLabel = null;

// --- Constants ---
var EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
var THINKING_OPTIONS = ["disabled", "adaptive", "budget"];
// Categories to hide from the legend (noise, not actionable)
var CTX_HIDDEN_CATS = { "Free space": 1, "Autocompact buffer": 1 };

// --- Non-store state accessors (module-owned, not in store) ---
export function getSessionUsage() { return sessionUsage; }
export function setSessionUsage(v) { sessionUsage = v; }
export function getContextData() { return contextData; }
export function setContextData(v) { contextData = v; }

// --- Internal helpers ---

function modelDisplayName(value, models) {
  if (!value) return "";
  if (models) {
    for (var i = 0; i < models.length; i++) {
      var m = models[i];
      if (typeof m === "string") { if (m === value) return m; }
      else if (m.value === value && m.displayName) return m.displayName;
    }
  }
  return value;
}

function effortDisplayName(value) {
  if (!value) return "";
  if (value === "xhigh") return "X-High";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function thinkingDisplayName(value) {
  if (value === "disabled") return "Off";
  if (value === "adaptive") return "Adaptive";
  if (value === "budget") return "Budget";
  return value || "Adaptive";
}

// isSonnetModel imported from ./model-families.js (lr-d91ecf) — the single
// shared family-detection module; this file used to carry its own private
// copy of the same substring check.

// effort, betas and thinking chosen in the popover apply to the viewed session
// only (set_effort / set_betas / set_thinking are session-scoped on the server).
var SESSION_SCOPE_LABEL = "This session only";

// Build one .config-radio-item button for a model entry (string or rich object).
function buildConfigModelItem(item, currentModel) {
  // Support both object { value, displayName } and plain string formats
  var value = typeof item === "string" ? item : (item.value || "");
  var label = typeof item === "string" ? item : (item.displayName || value);
  // lr-d3817f: retired entries are filtered out upstream (model-catalog.js's
  // filterSelectableCatalogModels) and never reach this function — no
  // disabled/retired-badge rendering here anymore. Deprecated (still-
  // runnable) entries still get a marker.
  var isDeprecated = !!(item && typeof item === "object" && item.isDeprecated);
  var btn = document.createElement("button");
  btn.className = "config-radio-item";
  if (value === currentModel) btn.classList.add("active");
  btn.dataset.model = value;
  btn.textContent = label;
  // Vendor-reported description as hover text; nothing when the vendor sent none.
  if (item && typeof item === "object" && typeof item.description === "string" && item.description) {
    btn.title = item.description;
  }
  // lr-f22787: same non-blocking "Catalog" marker as the settings picker
  // (settings-defaults.js buildModelItem) for entries sourced from the
  // release-time-generated catalog rather than the vendor's live list.
  if (item && typeof item === "object" && item.fromCatalog) {
    var catalogBadge = document.createElement("span");
    catalogBadge.className = "config-model-catalog-badge";
    catalogBadge.textContent = " (Catalog)";
    btn.appendChild(catalogBadge);
  }
  if (isDeprecated) {
    var deprecatedBadge = document.createElement("span");
    deprecatedBadge.className = "config-model-deprecated-badge";
    deprecatedBadge.textContent = " (Deprecated)";
    btn.appendChild(deprecatedBadge);
  }
  btn.addEventListener("click", function () {
    var model = this.dataset.model;
    sendSetModel(model);
  });
  return btn;
}

function sendSetModel(model) {
  var ws = getWs();
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: "set_model", model: model }));
  }
  configPopover.classList.add("hidden");
  configChip.classList.remove("active");
}

function rebuildModelList() {
  if (!configModelList) return;
  configModelList.innerHTML = "";
  var s = store.snap();
  var list = s.currentModels.length > 0 ? s.currentModels : (s.currentModel ? [{ value: s.currentModel, displayName: s.currentModel }] : []);

  // lr-e03635: same latest/older tiering as every other picker surface
  // (renderModelList in settings-defaults.js) — default to latest models,
  // with a collapsible "Older models" disclosure for the rest.
  var tiers = splitModelsByTier(list);

  for (var i = 0; i < tiers.latest.length; i++) {
    configModelList.appendChild(buildConfigModelItem(tiers.latest[i], s.currentModel));
  }

  // Empty-disclosure rule: absent, not present-and-empty.
  if (tiers.older.length > 0) {
    var toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "config-older-models-toggle";
    toggle.setAttribute("aria-expanded", "false");

    var toggleLabel = document.createElement("span");
    toggleLabel.textContent = "Older models";
    toggle.appendChild(toggleLabel);

    var chevron = document.createElement("i");
    chevron.setAttribute("data-lucide", "chevron-right");
    chevron.className = "settings-adv-chevron";
    toggle.appendChild(chevron);

    var body = document.createElement("div");
    body.className = "config-older-models-body hidden";
    for (var k = 0; k < tiers.older.length; k++) {
      body.appendChild(buildConfigModelItem(tiers.older[k], s.currentModel));
    }

    toggle.addEventListener("click", function () {
      var isOpen = !body.classList.contains("hidden");
      body.classList.toggle("hidden", isOpen);
      toggle.setAttribute("aria-expanded", String(!isOpen));
      chevron.style.transform = isOpen ? "" : "rotate(90deg)";
    });

    configModelList.appendChild(toggle);
    configModelList.appendChild(body);
  }

  refreshIcons(configModelList);
}

// A control the current agent cannot support stays in the popover, disabled,
// with the one-line reason from the registry.
function appendUnavailableNote(container, reason) {
  var note = document.createElement("div");
  note.className = "config-unavailable-note";
  note.setAttribute("aria-disabled", "true");
  note.textContent = reason;
  container.appendChild(note);
}

// The enriched entry for the session's selected model, or null when the list
// does not carry it (or carries bare strings).
function selectedModelEntry() {
  var s = store.snap();
  var models = s.currentModels || [];
  for (var i = 0; i < models.length; i++) {
    var m = models[i];
    if (m && typeof m === "object" && m.value === s.currentModel) return m;
  }
  return null;
}

function rebuildModeList() {
  if (!configModeList) return;
  configModeList.innerHTML = "";
  var modeGate = capabilityGate("permissionModes");
  if (!modeGate.enabled) {
    appendUnavailableNote(configModeList, modeGate.reason);
    return;
  }
  if (!store.get('currentModeChosen')) appendUnavailableNote(configModeList, unchosenModeNote(store.get('currentMode')));
  var options = modeOptions(currentCapabilities(), false, selectedModelEntry(), store.get('currentUnavailableModes'));
  for (var i = 0; i < options.length; i++) {
    var opt = options[i];
    var btn = document.createElement("button");
    btn.className = "config-radio-item config-mode-item";
    if (opt.value === store.get('currentMode')) btn.classList.add("active");
    btn.dataset.mode = opt.value;
    var labelEl = document.createElement("span");
    labelEl.className = "config-mode-label";
    labelEl.textContent = opt.label;
    var hintEl = document.createElement("span");
    hintEl.className = "config-mode-hint";
    hintEl.textContent = opt.hint;
    btn.appendChild(labelEl);
    btn.appendChild(hintEl);
    if (opt.disabled) {
      btn.disabled = true;
      btn.setAttribute("aria-disabled", "true");
      btn.title = opt.reason;
      hintEl.textContent = opt.reason;
    }
    btn.addEventListener("click", function () {
      if (this.disabled) return;
      var mode = this.dataset.mode;
      var ws = getWs();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "set_permission_mode", mode: mode }));
      }
      configPopover.classList.add("hidden");
      configChip.classList.remove("active");
    });
    configModeList.appendChild(btn);
  }
}

function rebuildEffortBar() {
  if (!configEffortBar || !configEffortSection) return;
  renderScopeLabel("config", SESSION_SCOPE_LABEL, "effort");
  var effortGate = capabilityGate("effort");
  if (!effortGate.enabled) {
    configEffortSection.style.display = "";
    configEffortBar.innerHTML = "";
    appendUnavailableNote(configEffortBar, effortGate.reason);
    return;
  }
  var supportsEffort = getModelSupportsEffort();
  if (!supportsEffort) {
    configEffortSection.style.display = "none";
    return;
  }
  configEffortSection.style.display = "";
  configEffortBar.innerHTML = "";
  var levels = getModelEffortLevels();
  for (var i = 0; i < levels.length; i++) {
    var level = levels[i];
    var btn = document.createElement("button");
    btn.className = "config-segment-btn";
    if (level === store.get('currentEffort')) btn.classList.add("active");
    btn.dataset.effort = level;
    btn.textContent = effortDisplayName(level);
    btn.addEventListener("click", function () {
      var effort = this.dataset.effort;
      var ws = getWs();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "set_effort", effort: effort }));
      }
      configPopover.classList.add("hidden");
      configChip.classList.remove("active");
    });
    configEffortBar.appendChild(btn);
  }
}

function rebuildBetaSection() {
  if (!configBetaSection || !configBeta1mBtn) return;
  renderScopeLabel("config", SESSION_SCOPE_LABEL, "beta");
  // Offered for Sonnet only, as in the Settings pages: no field the client
  // receives says which models take the 1M beta (see context-1m-beta.js).
  if (!isSonnetModel(store.get('currentModel'))) {
    configBetaSection.style.display = "none";
    return;
  }
  configBetaSection.style.display = "";
  var active = hasContext1m(store.get('currentBetas'));
  configBeta1mBtn.classList.toggle("active", active);
  configBeta1mBtn.setAttribute("aria-checked", active ? "true" : "false");
}

function rebuildThinkingSection() {
  if (!configThinkingBar || !configThinkingSection) return;
  renderScopeLabel("config", SESSION_SCOPE_LABEL, "thinking");
  configThinkingSection.style.display = "";
  configThinkingBar.innerHTML = "";
  var s = store.snap();
  for (var i = 0; i < THINKING_OPTIONS.length; i++) {
    var opt = THINKING_OPTIONS[i];
    var btn = document.createElement("button");
    btn.className = "config-segment-btn";
    if (opt === s.currentThinking) btn.classList.add("active");
    btn.dataset.thinking = opt;
    btn.textContent = thinkingDisplayName(opt);
    btn.addEventListener("click", function () {
      var thinking = this.dataset.thinking;
      var msg = { type: "set_thinking", thinking: thinking };
      if (thinking === "budget") {
        msg.budgetTokens = store.get('currentThinkingBudget');
      }
      var ws = getWs();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(msg));
      }
    });
    configThinkingBar.appendChild(btn);
  }
  // Show/hide budget input
  if (configThinkingBudgetRow) {
    configThinkingBudgetRow.style.display = s.currentThinking === "budget" ? "" : "none";
  }
  if (configThinkingBudgetInput) {
    configThinkingBudgetInput.value = s.currentThinkingBudget;
  }
}

function buildSegmentedBar(barEl, options, currentValue, msgType, msgKey) {
  if (!barEl) return;
  barEl.innerHTML = "";
  for (var i = 0; i < options.length; i++) {
    var opt = options[i];
    var btn = document.createElement("button");
    btn.className = "config-segment-btn";
    if (opt.value === currentValue) btn.classList.add("active");
    btn.dataset.val = opt.value;
    btn.textContent = opt.label;
    btn.addEventListener("click", function () {
      var val = this.dataset.val;
      var msg = { type: msgType };
      msg[msgKey] = val;
      var ws = getWs();
      if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
      configPopover.classList.add("hidden");
      configChip.classList.remove("active");
    });
    barEl.appendChild(btn);
  }
}

// APPROVAL, SANDBOX and WEB SEARCH are settings an agent either has or lacks
// (the executionPolicy capability). Unlike a parity control, an agent without
// them has nothing to show, so the sections are left out for it.
function rebuildCodexSections() {
  var s = store.snap();
  var hasPolicy = capabilityGate("executionPolicy").enabled;

  var sections = { approval: [configApprovalSection, configApprovalBar], sandbox: [configSandboxSection, configSandboxBar], websearch: [configWebsearchSection, configWebsearchBar] };
  CODEX_CONTROLS.forEach(function (c) {
    var section = sections[c.id][0];
    if (!section) return;
    section.style.display = hasPolicy ? "" : "none";
    if (!hasPolicy) return;
    // The values are the viewed session's own (codex_config), as for effort.
    renderScopeLabel("config", SESSION_SCOPE_LABEL, c.id);
    var saved = s.savedDefaults || {};
    var followed = (saved.project || {})[c.saved] || (saved.server || {})[c.saved];
    buildSegmentedBar(sections[c.id][1], codexChoices(c, followed), s[c.store], c.message, c.msgKey);
  });
}

function em(emoji) {
  return '<span class="ctx-emoji">' + emoji + '</span>';
}

// --- Exported functions ---

export function initPanels() {
  var $ = function (id) { return document.getElementById(id); };

  // Config chip DOM refs
  configChipWrap = $("config-chip-wrap");
  configChip = $("config-chip");
  configChipLabel = $("config-chip-label");
  configPopover = $("config-popover");
  configModelList = $("config-model-list");
  configModeList = $("config-mode-list");
  configEffortSection = $("config-effort-section");
  configEffortBar = $("config-effort-bar");
  configBetaSection = $("config-beta-section");
  configBeta1mBtn = $("config-beta-1m");
  configThinkingSection = $("config-thinking-section");
  configThinkingBar = $("config-thinking-bar");
  configThinkingBudgetRow = $("config-thinking-budget-row");
  configThinkingBudgetInput = $("config-thinking-budget");
  configApprovalSection = $("config-approval-section");
  configApprovalBar = $("config-approval-bar");
  configSandboxSection = $("config-sandbox-section");
  configSandboxBar = $("config-sandbox-bar");
  configWebsearchSection = $("config-websearch-section");
  configWebsearchBar = $("config-websearch-bar");

  // --- Agent picker, rendered from the registry ---
  // One button per registered agent. An agent that is not installed is shown
  // disabled with how to install it, and a Re-check button asks the server to
  // look again. Binding the session to an agent still happens at the first
  // message (set_vendor refuses a rebind).
  var vendorToggleWrap = $("vendor-toggle-wrap");

  function updateVendorToggle() {
    if (!vendorToggleWrap) return;
    var rows = pickerRows(store.get('vendorRegistry'), store.get('currentVendor') || defaultVendorId());
    renderVendorPicker(vendorToggleWrap, rows, {
      onSelect: onVendorClick,
      onRecheck: function () {
        var ws = getWs();
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "recheck_vendors" }));
      },
    });
  }

  function onVendorClick(vendor) {
    if (vendor === (store.get('currentVendor') || defaultVendorId())) return;
    var installed = store.get('installedVendors') || [];
    if (installed.indexOf(vendor) === -1) return;
    store.set({ currentVendor: vendor, currentModel: "", currentModels: [], vendorSelectionLocked: true });
    var ws = getWs();
    if (ws) ws.send(JSON.stringify({ type: "set_vendor", vendor: vendor }));
  }

  // --- Reactive UI sync ---
  store.subscribe(['availableVendors', 'installedVendors', 'vendorRegistry', 'currentVendor', 'richContextUsage', 'ctxPopoverVisible', 'currentModel', 'currentModels', 'currentMode', 'currentModeChosen', 'currentUnavailableModes', 'currentEffort', 'currentBetas', 'currentThinking', 'vendorCapabilities', 'sessionCompacting', 'codexApproval', 'codexSandbox', 'codexWebSearch', 'savedDefaults'], function (state, prev) {
    if (state.sessionCompacting !== prev.sessionCompacting) renderCompactingChip(state.sessionCompacting);
    // Agent picker state
    if (state.availableVendors !== prev.availableVendors ||
        state.installedVendors !== prev.installedVendors ||
        state.vendorRegistry !== prev.vendorRegistry ||
        state.currentVendor !== prev.currentVendor) {
      updateVendorToggle();
    }

    // richContextUsage changed -> update popover + panel
    if (state.richContextUsage !== prev.richContextUsage) {
      if (state.richContextUsage) {
        var hce = store.get('headerContextEl');
        if (hce) hce.removeAttribute("data-tip");
        if (state.ctxPopoverVisible) renderCtxPopover();
      } else {
        hideCtxPopover();
      }
      updateContextPanel();
    }
    // Vendor changed -> switch model list and current model to match
    if (state.currentVendor !== prev.currentVendor && state.currentVendor) {
      var ws = getWs();
      if (ws) ws.send(JSON.stringify({ type: "get_vendor_models", vendor: state.currentVendor }));
    }

    // config chip
    if (state.currentModel !== prev.currentModel ||
        state.currentModels !== prev.currentModels ||
        state.currentMode !== prev.currentMode ||
        state.currentModeChosen !== prev.currentModeChosen ||
        state.currentUnavailableModes !== prev.currentUnavailableModes ||
        state.currentEffort !== prev.currentEffort ||
        state.currentBetas !== prev.currentBetas ||
        state.currentThinking !== prev.currentThinking ||
        state.currentVendor !== prev.currentVendor ||
        state.vendorCapabilities !== prev.vendorCapabilities ||
        state.vendorRegistry !== prev.vendorRegistry ||
        state.codexApproval !== prev.codexApproval ||
        state.codexSandbox !== prev.codexSandbox ||
        state.codexWebSearch !== prev.codexWebSearch ||
        state.savedDefaults !== prev.savedDefaults) {
      updateConfigChip();
    }
    // Betas changed (e.g. context-1m toggled) -> repaint context panel so the
    // window size is re-resolved with the new beta state
    if (state.currentBetas !== prev.currentBetas) {
      if (contextData.input > 0) updateContextPanel();
    }
  });

  // Usage panel DOM refs
  usagePanel = $("usage-panel");
  usageCostEl = $("usage-cost");
  usageContextEl = $("usage-context");
  usageOutputEl = $("usage-output");
  usageCacheWriteEl = $("usage-cache-write");
  usageTurnsEl = $("usage-turns");

  // Status panel DOM refs
  statusPanel = $("status-panel");
  statusPidEl = $("status-pid");
  statusUptimeEl = $("status-uptime");
  statusRssEl = $("status-rss");
  statusHeapUsedEl = $("status-heap-used");
  statusHeapTotalEl = $("status-heap-total");
  statusExternalEl = $("status-external");
  statusSessionsEl = $("status-sessions");
  statusProcessingEl = $("status-processing");
  statusClientsEl = $("status-clients");
  statusTerminalsEl = $("status-terminals");

  // Context panel DOM refs
  contextPanel = $("context-panel");
  contextPanelClose = $("context-panel-close");
  contextPanelMinimize = $("context-panel-minimize");
  contextBarFill = $("context-bar-fill");
  contextBarPct = $("context-bar-pct");
  contextUsedEl = $("context-used");
  contextWindowEl = $("context-window");
  contextMaxOutputEl = $("context-max-output");
  contextInputEl = $("context-input");
  contextOutputEl = $("context-output");
  contextCacheReadEl = $("context-cache-read");
  contextCacheWriteEl = $("context-cache-write");
  contextModelEl = $("context-model");
  contextCostEl = $("context-cost");
  contextTurnsEl = $("context-turns");
  contextReasoningEl = $("context-reasoning");
  contextMini = $("context-mini");
  contextMiniFill = $("context-mini-fill");
  contextMiniLabel = $("context-mini-label");

  // --- Event listeners ---

  if (configThinkingBudgetInput) {
    configThinkingBudgetInput.addEventListener("change", function () {
      var val = parseInt(this.value, 10);
      if (isNaN(val) || val < 1024) val = 1024;
      if (val > 128000) val = 128000;
      store.set({ currentThinkingBudget: val });
      this.value = val;
      var ws = getWs();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "set_thinking", thinking: "budget", budgetTokens: val }));
      }
    });
  }

  if (configBeta1mBtn) {
    configBeta1mBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      var betas = store.get('currentBetas');
      var newBetas = withContext1m(betas, !hasContext1m(betas));
      var ws = getWs();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "set_betas", betas: newBetas }));
      }
    });
  }

  if (configChip) {
    configChip.addEventListener("click", function (e) {
      e.stopPropagation();
      var wasHidden = configPopover.classList.toggle("hidden");
      configChip.classList.toggle("active", !wasHidden);
    });
  }

  document.addEventListener("click", function (e) {
    if (configPopover && configChip && !configPopover.contains(e.target) && e.target !== configChip) {
      configPopover.classList.add("hidden");
      configChip.classList.remove("active");
    }
  });

  if (contextPanelClose) {
    contextPanelClose.addEventListener("click", function () {
      setContextView("off");
      applyContextView("off");
    });
  }

  if (contextPanelMinimize) {
    contextPanelMinimize.addEventListener("click", minimizeContext);
  }

  if (contextMini) {
    contextMini.addEventListener("click", expandContext);
  }

  // Restore context view on load
  applyContextView(getContextView());
}

// --- Config chip ---

export function updateConfigChip() {
  if (!configChipWrap || !configChip) return;
  configChipWrap.classList.remove("hidden");
  var s = store.snap();
  configChipLabel.textContent = modelDisplayName(s.currentModel, s.currentModels);
  rebuildModelList();
  rebuildModeList();
  rebuildEffortBar();

  // MODE is shown for every agent; one without permission modes shows it
  // disabled with the reason (see rebuildModeList).
  if (configModeList && configModeList.parentElement) configModeList.parentElement.style.display = "";
  // THINKING: driven by per-model supportsThinking flag (falls back to vendor check)
  rebuildThinkingSection();
  if (configThinkingSection) configThinkingSection.style.display = getModelSupportsThinking() ? "" : "none";
  // BETA section deprecated (1M context is now standard)
  renderScopeLabel("config", SESSION_SCOPE_LABEL, "beta");
  if (configBetaSection) configBetaSection.style.display = "none";
  // APPROVAL, SANDBOX, WEB SEARCH are Codex-only
  rebuildCodexSections();
}

export function getModelSupportsEffort() {
  var s = store.snap();
  if (!s.currentModels || s.currentModels.length === 0) return true; // assume yes if no info
  for (var i = 0; i < s.currentModels.length; i++) {
    if (s.currentModels[i].value === s.currentModel) {
      if (s.currentModels[i].supportsEffort === false) return false;
      return true;
    }
  }
  return true;
}

/**
 * Returns true if the currently selected model supports extended thinking.
 * Defaults to the agent's thinking capability when no model-level flag is
 * available.
 */
export function getModelSupportsThinking() {
  var s = store.snap();
  var defaultSupportsThinking = capabilityGate('thinking').enabled; // agent-level fallback
  if (!s.currentModels || s.currentModels.length === 0) return defaultSupportsThinking;
  for (var i = 0; i < s.currentModels.length; i++) {
    if (s.currentModels[i].value === s.currentModel) {
      if (Object.prototype.hasOwnProperty.call(s.currentModels[i], "supportsThinking")) {
        return !!s.currentModels[i].supportsThinking;
      }
      return defaultSupportsThinking;
    }
  }
  return defaultSupportsThinking;
}

export function getModelEffortLevels() {
  var s = store.snap();
  var declared = capabilityOf(activeVendorId(), "effortLevels");
  var defaultLevels = Array.isArray(declared) && declared.length > 0 ? declared : EFFORT_LEVELS;
  if (!s.currentModels || s.currentModels.length === 0) return defaultLevels;
  for (var i = 0; i < s.currentModels.length; i++) {
    if (s.currentModels[i].value === s.currentModel) {
      if (s.currentModels[i].supportedEffortLevels && s.currentModels[i].supportedEffortLevels.length > 0) {
        return s.currentModels[i].supportedEffortLevels;
      }
      return defaultLevels;
    }
  }
  return defaultLevels;
}

// --- Usage panel ---

// Whether the agent in use reports a cost. An agent nothing is known about
// shows the cost it was given, as before.
function reportsCost() {
  return capabilityOf(activeVendorId(), "costReporting") !== false;
}

export function formatTokens(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return String(n);
}

export function updateUsagePanel() {
  if (!usageCostEl) return;
  usageCostEl.textContent = (!reportsCost() || sessionUsage.cost == null)
    ? 'N/A'
    : '$' + sessionUsage.cost.toFixed(4);
  if (usageContextEl) {
    // Show current context fill (same source as the context bar) alongside window size
    var ctxWin = (contextData && contextData.contextWindow) ? contextData.contextWindow : 0;
    usageContextEl.textContent = sessionUsage.context > 0
      ? formatTokens(sessionUsage.context) + (ctxWin > 0 ? ' / ' + formatTokens(ctxWin) : '')
      : '-';
  }
  usageOutputEl.textContent = formatTokens(sessionUsage.output);
  usageCacheWriteEl.textContent = formatTokens(sessionUsage.cacheWrite);
  usageTurnsEl.textContent = String(sessionUsage.turns);
}

export function accumulateUsage(cost, usage, lastStreamInputTokens) {
  // cost: SDK total_cost_usd — cumulative running total; assign, never sum.
  if (cost != null) sessionUsage.cost = cost;
  if (usage) {
    // output_tokens: per-turn output — sum correctly.
    sessionUsage.output += usage.output_tokens || usage.outputTokens || 0;
    // cache_creation_input_tokens: new cache written this turn — sum correctly.
    sessionUsage.cacheWrite += usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || 0;
  }
  // context: current context window fill from the last message_start event.
  // This is the same value used by the context bar. Assign (not sum) — it represents
  // the current state of the context window, not a cumulative total.
  // Prefer lastStreamInputTokens (accurate per-call); fall back to input+cache_read+cache_creation
  // (lr-3af675: the three usage fields are disjoint and all occupy the window).
  if (lastStreamInputTokens) {
    sessionUsage.context = lastStreamInputTokens;
  } else if (usage) {
    var directIn = usage.input_tokens || usage.inputTokens || 0;
    var cacheIn = usage.cache_read_input_tokens || usage.cacheReadInputTokens || 0;
    var cacheCreate = usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || 0;
    if (directIn + cacheIn + cacheCreate > 0) sessionUsage.context = directIn + cacheIn + cacheCreate;
  }
  sessionUsage.turns++;
  if (!store.get('replayingHistory')) updateUsagePanel();
}

export function resetUsage() {
  sessionUsage = { cost: 0, context: 0, output: 0, cacheWrite: 0, turns: 0 };
  updateUsagePanel();
  if (usagePanel) closeMenu(usagePanel);
}

export function toggleUsagePanel() {
  if (!usagePanel) return;
  if (isMenuOpen(usagePanel)) {
    closeMenu(usagePanel);
    return;
  }
  openInfoPanel(usagePanel, { label: "Close usage" });
  refreshIcons();
}

// --- Status panel ---

export function formatBytes(n) {
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GB";
  if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " B";
}

export function formatUptime(seconds) {
  var d = Math.floor(seconds / 86400);
  var h = Math.floor((seconds % 86400) / 3600);
  var m = Math.floor((seconds % 3600) / 60);
  var s = Math.floor(seconds % 60);
  if (d > 0) return d + "d " + h + "h " + m + "m";
  if (h > 0) return h + "h " + m + "m " + s + "s";
  return m + "m " + s + "s";
}

export function updateStatusPanel(data) {
  if (!statusPidEl) return;
  statusPidEl.textContent = String(data.pid);
  statusUptimeEl.textContent = formatUptime(data.uptime);
  statusRssEl.textContent = formatBytes(data.memory.rss);
  statusHeapUsedEl.textContent = formatBytes(data.memory.heapUsed);
  statusHeapTotalEl.textContent = formatBytes(data.memory.heapTotal);
  statusExternalEl.textContent = formatBytes(data.memory.external);
  statusSessionsEl.textContent = String(data.sessions);
  statusProcessingEl.textContent = String(data.processing);
  statusClientsEl.textContent = String(data.clients);
  statusTerminalsEl.textContent = String(data.terminals);
}

export function requestProcessStats() {
  var ws = getWs();
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: "process_stats" }));
  }
}

export function toggleStatusPanel() {
  if (!statusPanel) return;
  if (isMenuOpen(statusPanel)) {
    closeMenu(statusPanel);
    return;
  }
  // The footer status line is the control that toggles it.
  openInfoPanel(statusPanel, {
    label: "Close status",
    opener: document.getElementById("footer-status"),
    onRemove: stopStatusRefresh,
  });
  requestProcessStats();
  stopStatusRefresh();
  statusRefreshTimer = setInterval(requestProcessStats, 5000);
  refreshIcons();
}

// Stats are polled only while the panel is open, however it was closed.
function stopStatusRefresh() {
  if (statusRefreshTimer) {
    clearInterval(statusRefreshTimer);
    statusRefreshTimer = null;
  }
}

// --- Context panel ---

/**
 * lr-3af675: vendor-first context-window resolution. The hardcoded
 * model-name -> window table (lib/model-context-windows.js) is gone — both
 * providers report their own context window, and that report is the only
 * value this function ever returns.
 *
 * vendorWindow: the window size as reported by the vendor for the CURRENT
 *   turn/session (Claude: modelUsage.contextWindow or getContextUsage()'s
 *   maxTokens; Codex: modelUsage.contextWindow, sourced from
 *   ThreadTokenUsage.modelContextWindow on thread/tokenUsage/updated —
 *   lr-872f94 — absent until the app-server reports one for the session).
 *
 * Returns the vendor-reported window, or 0 when none is available (no
 * completed turn yet, a resumed session before its first result, a daemon
 * restart, or a vendor that hasn't reported one). Callers MUST treat 0 as
 * "unknown" and render an indeterminate state — never substitute a guess.
 */
export function resolveContextWindow(vendorWindow) {
  return (typeof vendorWindow === "number" && vendorWindow > 0) ? vendorWindow : 0;
}

export function contextPctClass(pct) {
  return pct >= 85 ? " danger" : pct >= 60 ? " warn" : "";
}

/**
 * lr-3af675: the effective (used, window) pair the meter renders from.
 * Prefers the rich context-usage breakdown (store.richContextUsage) when
 * present — it is the freshest vendor read, including immediately after a
 * compaction re-read (see the 'status' handler re-fetch in
 * sdk-message-processor.js) — and falls back to the per-turn contextData
 * accumulated from 'result' events. Both sources are vendor-first; neither
 * ever substitutes a guessed window.
 *
 * Exported so every consumer of the meter (header bar, popover, panel, and
 * the tools.js clear-context label) reads the exact same (used, win) pair
 * instead of each recomputing its own view and risking disagreement.
 */
export function getEffectiveContextFill() {
  var rich = store.get('richContextUsage');
  if (rich && usageShape.hasType(rich.totalTokens, "number")) {
    var richWin = resolveContextWindow(rich.maxTokens);
    if (richWin > 0) return { used: rich.totalTokens, win: richWin };
  }
  return { used: contextData.input, win: resolveContextWindow(contextData.contextWindow) };
}

// The session view's compacting state: a chip in the header status area for
// exactly the span the server reports (compacting active true to false).
function renderCompactingChip(active) {
  var statusArea = document.querySelector(".title-bar-content .status");
  if (!statusArea) return;
  var chip = statusArea.querySelector(".header-compacting");
  if (!active) {
    if (chip) chip.remove();
    return;
  }
  if (chip) return;
  chip = document.createElement("span");
  chip.className = "header-compacting";
  chip.setAttribute("role", "status");
  // The icon stands for the words where the style sheet hides them from the eye.
  chip.innerHTML = iconHtml("minimize-2") + '<span class="header-compacting-words">Compacting context...</span>';
  statusArea.insertBefore(chip, statusArea.firstChild);
  refreshIcons();
}

export function updateContextPanel() {
  if (!contextUsedEl) return;
  var fill = getEffectiveContextFill();
  var used = fill.used;
  var win = fill.win;
  var pct = win > 0 ? Math.min(100, (used / win) * 100) : 0;
  var cls = contextPctClass(pct);
  // Panel bar
  contextBarFill.style.width = pct.toFixed(1) + "%";
  contextBarFill.className = "context-bar-fill" + cls;
  // lr-3af675: unknown window -> "-", never a fabricated "0%".
  contextBarPct.textContent = win > 0 ? pct.toFixed(0) + "%" : "-";
  // Mini bar
  if (contextMiniFill) {
    contextMiniFill.style.width = pct.toFixed(1) + "%";
    contextMiniFill.className = "context-mini-fill" + cls;
  }
  if (contextMiniLabel) {
    // lr-3af675: unknown window -> "-", never a fabricated "0%".
    contextMiniLabel.textContent = (win > 0 ? formatTokens(used) + "/" + formatTokens(win) : "-");
  }
  // Header bar
  if (pct > 0) {
    var statusArea = document.querySelector(".title-bar-content .status");
    var hCtxEl = store.get('headerContextEl');
    if (statusArea && !hCtxEl) {
      hCtxEl = document.createElement("div");
      hCtxEl.className = "header-context";
      hCtxEl.innerHTML = '<div class="header-context-bar"><div class="header-context-fill"></div></div><span class="header-context-label"></span><span class="header-context-nearing hidden">Nearing auto-compaction</span>';
      statusArea.insertBefore(hCtxEl, statusArea.firstChild);
      hCtxEl.addEventListener("mouseenter", function() {
        if (store.get('richContextUsage')) {
          showCtxPopover();
        }
      });
      hCtxEl.addEventListener("mouseleave", function() {
        ctxHoverTimer = setTimeout(hideCtxPopover, 120);
      });
      store.set({ headerContextEl: hCtxEl });
    }
    if (hCtxEl) {
      var hFill = hCtxEl.querySelector(".header-context-fill");
      var hLabel = hCtxEl.querySelector(".header-context-label");
      hFill.style.width = pct.toFixed(1) + "%";
      hFill.className = "header-context-fill" + cls;
      hLabel.textContent = pct.toFixed(0) + "%";
      var nearing = isNearingCompaction(store.get('richContextUsage'));
      hCtxEl.classList.toggle("nearing", nearing);
      hCtxEl.querySelector(".header-context-nearing").classList.toggle("hidden", !nearing);
      // Use data-tip as fallback when rich data is not yet loaded
      if (store.get('richContextUsage')) {
        hCtxEl.removeAttribute("data-tip");
      } else {
        hCtxEl.dataset.tip = "Context window " + pct.toFixed(0) + "% used (" + formatTokens(used) + " / " + formatTokens(win) + " tokens)";
      }
    }
  }
  contextUsedEl.textContent = formatTokens(used);
  contextWindowEl.textContent = win > 0 ? formatTokens(win) : "-";
  contextMaxOutputEl.textContent = contextData.maxOutputTokens > 0 ? formatTokens(contextData.maxOutputTokens) : "-";
  if (contextInputEl)     contextInputEl.textContent     = formatTokens(contextData.input);
  if (contextOutputEl)    contextOutputEl.textContent    = formatTokens(contextData.output);
  if (contextCacheReadEl)  contextCacheReadEl.textContent = formatTokens(contextData.cacheRead);
  if (contextCacheWriteEl) contextCacheWriteEl.textContent = formatTokens(contextData.cacheWrite);
  // lr-872f94: reasoning tokens are a real Codex-specific spend category
  // (thread/tokenUsage/updated's reasoningOutputTokens) that was previously
  // invisible to users. Row is hidden (not just "-") when a vendor hasn't
  // reported any, so Claude sessions don't show a permanently-zero row.
  if (contextReasoningEl) {
    var reasoningRow = contextReasoningEl.closest(".usage-row");
    if (contextData.reasoningOutput > 0) {
      contextReasoningEl.textContent = formatTokens(contextData.reasoningOutput);
      if (reasoningRow) reasoningRow.classList.remove("hidden");
    } else if (reasoningRow) {
      reasoningRow.classList.add("hidden");
    }
  }
  contextModelEl.textContent = contextData.model;
  contextCostEl.textContent = (!reportsCost() || contextData.cost == null)
    ? 'N/A'
    : '$' + contextData.cost.toFixed(4);
  contextTurnsEl.textContent = String(contextData.turns);
}

export function accumulateContext(cost, usage, modelUsage, lastStreamInputTokens) {
  // cost is the SDK's total_cost_usd -- a cumulative running total, not a delta.
  if (cost != null) contextData.cost = cost;
  // Use latest turn values (not cumulative) since each turn's input_tokens
  // already includes the full conversation context up to that point
  if (usage) {
    // Prefer per-call input_tokens from the last stream message_start event
    // when available -- result.usage.input_tokens sums all API calls in a turn,
    // inflating context usage when tools are involved.
    // Falls back to the summed value for setups that don't emit message_start.
    if (lastStreamInputTokens) {
      contextData.input = lastStreamInputTokens;
    } else {
      // lr-3af675: input_tokens, cache_read_input_tokens, and
      // cache_creation_input_tokens are disjoint and all three occupy the
      // context window -- cache_creation_input_tokens was previously
      // omitted here, under-reporting fill on cache-write-heavy turns.
      contextData.input = (usage.input_tokens || usage.inputTokens || 0)
          + (usage.cache_read_input_tokens || usage.cacheReadInputTokens || 0)
          + (usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || 0);
    }
    contextData.output = usage.output_tokens || usage.outputTokens || 0;
    contextData.cacheRead = usage.cache_read_input_tokens || usage.cacheReadInputTokens || 0;
    contextData.cacheWrite = usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || 0;
    // lr-872f94: Codex-specific reasoning token spend (previously discarded).
    // No cumulative concept here, matching the other per-turn fields above.
    contextData.reasoningOutput = usage.reasoning_output_tokens || usage.reasoningOutputTokens || 0;
  }
  contextData.turns++;
  if (modelUsage) {
    var models = Object.keys(modelUsage);
    if (models.length > 0) {
      var m = models[0];
      var mu = modelUsage[m];
      // Prefer the user-configured model name over the API-reported one
      // (e.g. CLI reports "claude-sonnet-4-6" even when running as opus[1m])
      var displayModel = store.get('currentModel') || m;
      contextData.model = displayModel;
      // lr-3af675: vendor-first, no hardcoded table. mu.contextWindow is the
      // vendor's own reported window for this model; resolveContextWindow no
      // longer does anything but validate it's a positive number. Absent a
      // vendor value, contextWindow stays 0 ("unknown") -- render blank, not
      // a guess.
      contextData.contextWindow = resolveContextWindow(mu.contextWindow);
      if (mu.maxOutputTokens) contextData.maxOutputTokens = mu.maxOutputTokens;
    }
  }
  if (!store.get('replayingHistory')) updateContextPanel();
}

// A mid-turn context figure (context_live). It writes the same contextData the
// turn's result writes, so every meter surface reads it through
// getEffectiveContextFill; the window is the vendor's or unknown, never a
// default. The turn-end result overwrites it.
export function applyLiveContext(used, vendorWindow) {
  if (typeof used !== "number" || !(used > 0)) return;
  contextData.input = used;
  contextData.contextWindow = resolveContextWindow(vendorWindow);
  if (!store.get('replayingHistory')) updateContextPanel();
}

// contextView: "off" | "mini" | "panel"
export function getContextView() {
  try { return localStorage.getItem("clagentic-context-view") || localStorage.getItem("clay-context-view") || "off"; } catch (e) { return "off"; }
}

export function setContextView(v) {
  try { localStorage.setItem("clagentic-context-view", v); } catch (e) {}
}

export function applyContextView(view) {
  if (contextPanel) contextPanel.classList.toggle("hidden", view !== "panel");
  if (contextMini) contextMini.classList.toggle("hidden", view !== "mini");
  if (view === "panel") refreshIcons();
}

export function resetContextData() {
  contextData = { contextWindow: 0, maxOutputTokens: 0, model: "-", cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, turns: 0 };
  store.set({ richContextUsage: null });
  // hideCtxPopover + updateContextPanel handled by store subscriber
}

export function resetContext() {
  resetContextData();
  // Keep view state, just reset data
  applyContextView(getContextView());
}

export function minimizeContext() {
  setContextView("mini");
  applyContextView("mini");
}

export function expandContext() {
  setContextView("panel");
  applyContextView("panel");
}

export function toggleContextPanel() {
  if (!contextPanel) return;
  var view = getContextView();
  if (view === "panel") {
    setContextView("mini");
    applyContextView("mini");
  } else {
    setContextView("panel");
    applyContextView("panel");
  }
}

// --- Rich context usage popover ---

export function ensureCtxPopover() {
  if (ctxPopoverEl) return;
  ctxPopoverEl = document.createElement("div");
  ctxPopoverEl.className = "context-usage-popover hidden";
  // Keep popover open when hovering over it
  ctxPopoverEl.addEventListener("mouseenter", function() {
    if (ctxHoverTimer) { clearTimeout(ctxHoverTimer); ctxHoverTimer = null; }
  });
  ctxPopoverEl.addEventListener("mouseleave", function() {
    hideCtxPopover();
  });
}

export function showCtxPopover() {
  var s = store.snap();
  if (!s.headerContextEl || !s.richContextUsage) return;
  if (ctxHoverTimer) { clearTimeout(ctxHoverTimer); ctxHoverTimer = null; }
  ensureCtxPopover();
  s.headerContextEl.appendChild(ctxPopoverEl);
  renderCtxPopover();
  ctxPopoverEl.classList.remove("hidden");
  store.set({ ctxPopoverVisible: true });
}

export function hideCtxPopover() {
  if (!ctxPopoverEl) return;
  ctxPopoverEl.classList.add("hidden");
  store.set({ ctxPopoverVisible: false });
}

export function renderCtxPopover() {
  var richContextUsage = store.get('richContextUsage');
  if (!ctxPopoverEl || !richContextUsage) return;
  var d = richContextUsage;
  // The SDK result is undocumented upstream, so each section is rendered only
  // when it arrived in the declared type; a missing or mistyped one is omitted,
  // never shown as a zero.
  var isNum = function (v) { return usageShape.hasType(v, "number"); };
  var cats = Array.isArray(d.categories) ? d.categories.filter(function (c) {
    return c && typeof c === "object" && typeof c.name === "string" && isNum(c.tokens);
  }) : [];
  var totalKnown = isNum(d.totalTokens);
  var total = totalKnown ? d.totalTokens : 0;
  // lr-3af675: vendor-first -- d.maxTokens is the SDK's own reported window
  // (already reflects any active beta, e.g. context-1m) and needs no local
  // override. resolveContextWindow now only validates it's a positive number.
  var max = resolveContextWindow(d.maxTokens);
  var showFill = max > 0 && totalKnown;
  var pct = showFill ? Math.min(100, (total / max) * 100) : 0;

  var html = "";

  // Header
  html += '<div class="ctx-pop-header">';
  html += '<span class="ctx-pop-model">' + escapeHtml((typeof d.model === "string" && d.model) || contextData.model || "-") + '</span>';
  // lr-3af675: unknown window -> "-", never a fabricated "0%"/0 denominator.
  html += '<span class="ctx-pop-pct">' + (showFill ? pct.toFixed(0) + '%' : '-');
  html += '<span class="ctx-pop-tokens">' + (totalKnown ? formatTokens(total) : '-') + ' / ' + (max > 0 ? formatTokens(max) : '-') + '</span>';
  html += '</span>';
  html += '</div>';

  // Category emoji map
  var CTX_EMOJI = {
    "System prompt": "\ud83d\udcdc", "System tools": "\ud83d\udee0\ufe0f",
    "Memory files": "\ud83d\udcc1", "Skills": "\u26a1", "Messages": "\ud83d\udcac",
    "MCP tools": "\ud83d\udd0c", "Agents": "\ud83e\udd16", "Deferred tools": "\ud83d\udce6"
  };

  // Stacked bar
  if (cats.length > 0 && max > 0) {
    html += '<div class="ctx-cat-bar">';
    for (var i = 0; i < cats.length; i++) {
      var cat = cats[i];
      if (cat.isDeferred || !cat.tokens || CTX_HIDDEN_CATS[cat.name]) continue;
      var w = Math.max(0.3, (cat.tokens / max) * 100);
      html += '<div style="width:' + w.toFixed(2) + '%;background:' + escapeHtml(typeof cat.color === "string" ? cat.color : "") + '"></div>';
    }
    html += '</div>';

    // Legend
    html += '<div class="ctx-cat-legend">';
    for (var j = 0; j < cats.length; j++) {
      var c = cats[j];
      if (c.isDeferred || !c.tokens || CTX_HIDDEN_CATS[c.name]) continue;
      var emoji = CTX_EMOJI[c.name] || "\ud83d\udcca";
      html += '<div class="ctx-cat-item">';
      html += '<span class="ctx-cat-name">' + em(emoji) + ' ' + escapeHtml(c.name) + '</span>';
      html += '<span class="ctx-cat-value">' + formatTokens(c.tokens) + '</span>';
      html += '</div>';
    }
    html += '</div>';
  }

  // Message breakdown
  var mb = usageShape.hasType(d.messageBreakdown, "object") ? d.messageBreakdown : null;
  if (mb) {
    html += '<div class="ctx-pop-divider"></div>';
    html += '<div class="ctx-pop-section-label">' + em("\ud83d\udcac") + ' Messages</div>';
    var mbRows = [
      ["userMessageTokens", "\ud83d\udc64", "User"],
      ["assistantMessageTokens", "\ud83e\udd16", "Assistant"],
      ["toolCallTokens", "\ud83d\udee0\ufe0f", "Tool calls"],
      ["toolResultTokens", "\ud83d\udccb", "Tool results"],
      ["attachmentTokens", "\ud83d\udcce", "Attachments"]
    ];
    for (var mbi = 0; mbi < mbRows.length; mbi++) {
      var mbVal = mb[mbRows[mbi][0]];
      if (isNum(mbVal) && mbVal > 0) {
        html += '<div class="ctx-pop-row"><span class="ctx-pop-row-label">' + em(mbRows[mbi][1]) + ' ' + mbRows[mbi][2] + '</span><span class="ctx-pop-row-value">' + formatTokens(mbVal) + '</span></div>';
      }
    }
  }

  // Memory files
  var mf = Array.isArray(d.memoryFiles) ? d.memoryFiles.filter(function (f) {
    return f && typeof f.path === "string" && isNum(f.tokens);
  }) : [];
  if (mf.length > 0) {
    html += '<div class="ctx-pop-divider"></div>';
    html += '<div class="ctx-pop-section-label">' + em("\ud83d\udcc1") + ' Memory Files</div>';
    var baseCount = {};
    for (var mc = 0; mc < mf.length; mc++) {
      var bn = mf[mc].path.split("/").pop() || mf[mc].path;
      baseCount[bn] = (baseCount[bn] || 0) + 1;
    }
    for (var mi = 0; mi < mf.length; mi++) {
      var fpath = mf[mi].path;
      var fname = fpath.split("/").pop() || fpath;
      if (baseCount[fname] > 1) {
        var parts = fpath.split("/");
        fname = parts.length >= 2 ? parts[parts.length - 2] + "/" + fname : fpath;
      }
      html += '<div class="ctx-pop-row"><span class="ctx-pop-row-label">' + em("\ud83d\udcc4") + ' ' + escapeHtml(fname) + '</span><span class="ctx-pop-row-value">' + formatTokens(mf[mi].tokens) + '</span></div>';
    }
  }

  // Auto-compact note
  if (d.isAutoCompactEnabled === true && isNum(d.autoCompactThreshold) && d.autoCompactThreshold > 0) {
    html += '<div class="ctx-pop-note">' + em("\u267b\ufe0f") + ' ' + (isNearingCompaction(d) ? 'Nearing auto-compaction' : 'Auto-compact') + ' at ' + formatTokens(d.autoCompactThreshold) + '</div>';
  }

  ctxPopoverEl.innerHTML = html;
}
