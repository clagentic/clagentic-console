// settings-defaults.js — Shared rendering for model/mode/effort/thinking controls
// Used by both server-settings.js and project-settings.js

import { refreshIcons } from './icons.js';
import { isSonnetModel } from './model-families.js';
import { capabilityModeOptions } from './mode-options.js';
import { hasContext1m, withContext1m } from './context-1m-beta.js';

export var MODE_OPTIONS = [
  { value: "default", label: "Default", desc: "Claude asks for permission before running tools and editing files." },
  { value: "plan", label: "Plan", desc: "Claude creates a plan first and asks for approval before making changes." },
  { value: "acceptEdits", label: "Auto-accept edits", desc: "File edits are applied automatically. Claude still asks before running commands." },
];

export var EFFORT_LEVELS = [
  { value: "low", desc: "Quick, concise responses. Best for simple questions." },
  { value: "medium", desc: "Balanced responses with moderate reasoning. Good for most tasks." },
  { value: "high", desc: "Thorough responses with deeper analysis. Good for complex tasks." },
  { value: "max", desc: "Maximum reasoning depth. Best for the most difficult problems." },
];

export var THINKING_OPTIONS = [
  { value: "disabled", label: "Off", desc: "Disable extended thinking." },
  { value: "adaptive", label: "Adaptive", desc: "Claude decides when to use extended thinking." },
  { value: "budget", label: "Budget", desc: "Set a token budget for extended thinking." },
];

export var MODEL_DESCRIPTIONS = {
  // Claude families
  "default": "Automatically selects the best model for the task.",
  "sonnet": "Fast and capable. Great balance of speed and intelligence.",
  "haiku": "Fastest model. Best for quick tasks and simple questions.",
  "opus": "Highly capable. Best for complex reasoning and analysis.",
  "fable": "Anthropic's most capable model. Best for the hardest problems.",
  // Codex/OpenAI families
  "gpt-5.5": "Latest GPT-5.5. Frontier model for complex coding and agentic workflows.",
  "gpt-5.4": "GPT-5.4. Strong reasoning and agentic coding.",
  "gpt-5.4-mini": "Faster, lighter GPT-5.4 variant. Great for most coding tasks.",
  "gpt-5.3-codex": "GPT-5.3 Codex. Strong at agentic coding and tool use.",
  "gpt-5.3-codex-spark": "Lean GPT-5.3 Codex. Optimized for speed.",
  "gpt-5.2": "GPT-5.2. Solid all-around performance.",
};

export function getModelDesc(model) {
  if (!model) return "";
  var lower = (model.value || model).toLowerCase();
  // Exact match first to avoid "gpt-5.4" matching "gpt-5.4-mini"
  if (MODEL_DESCRIPTIONS[lower]) return MODEL_DESCRIPTIONS[lower];
  // Substring match for family names (e.g. "sonnet", "opus", "haiku")
  // Sort keys longest-first so more-specific keys win (gpt-5.3-codex-spark > gpt-5.3-codex)
  var keys = Object.keys(MODEL_DESCRIPTIONS).sort(function(a, b) { return b.length - a.length; });
  for (var i = 0; i < keys.length; i++) {
    if (lower.indexOf(keys[i]) !== -1) return MODEL_DESCRIPTIONS[keys[i]];
  }
  return "";
}

// isSonnetModel re-exported from ./model-families.js (lr-d91ecf) — the
// single shared family-detection module also consumed by app-panels.js.
// Re-exported (not just imported) because server-settings.js imports it
// from this module directly.
export { isSonnetModel };

/**
 * What a Settings default picker shows: the saved defaults the server sent
 * (saved_defaults), never the viewed session's values. The server page shows
 * the server's; the project page shows the project's, and the server's for what
 * the project has not set (what a new session there starts with). Thinking and
 * its budget come from the same level.
 * @param {?{server: object, project: object}} saved
 * @param {"server"|"project"} level
 */
export function defaultPickerValues(saved, level) {
  var server = (saved && saved.server) || {};
  var project = level === "project" ? ((saved && saved.project) || {}) : {};
  var thinkingFrom = project.thinking ? project : server;
  return {
    currentModel: project.model || server.model || "",
    currentMode: project.mode || server.mode || "default",
    currentEffort: project.effort || server.effort || "medium",
    currentBetas: (project.betas && project.betas.length > 0 && project.betas) || server.betas || [],
    currentThinking: thinkingFrom.thinking || "adaptive",
    currentThinkingBudget: (thinkingFrom.thinking && thinkingFrom.thinkingBudget) || 10000,
  };
}

// The Codex approval policy, sandbox and web search. One list drives the
// session popover and both Settings pages: `id` names the picker elements
// (`${prefix}-${id}-bar` / `-scope`), `message` is the session message type
// and `msgKey` its field, `saved` the field of saved_defaults, `store` the
// client store key of the viewed session's value (codex_config), `fallback`
// what a new session starts with when no default is saved.
export var CODEX_CONTROLS = [
  {
    id: "approval", title: "Approval", message: "set_codex_approval", msgKey: "approval", saved: "codexApproval", store: "codexApproval", fallback: "on-request",
    hint: "When Codex asks before it runs a command or edits a file. Auto never asks; Ask asks on request.",
    options: [{ value: "never", label: "Auto" }, { value: "on-request", label: "Ask" }],
  },
  {
    id: "sandbox", title: "Sandbox", message: "set_codex_sandbox", msgKey: "sandbox", saved: "codexSandbox", store: "codexSandbox", fallback: "workspace-write",
    hint: "What Codex may touch on disk. Full Access removes the filesystem guardrails.",
    options: [{ value: "read-only", label: "Read Only" }, { value: "workspace-write", label: "Workspace" }, { value: "danger-full-access", label: "Full Access" }],
  },
  {
    id: "websearch", title: "Web search", message: "set_codex_websearch", msgKey: "webSearch", saved: "codexWebSearch", store: "codexWebSearch", fallback: "live",
    hint: "Whether Codex may search the web: off, cached results, or live.",
    options: [{ value: "disabled", label: "Off" }, { value: "cached", label: "Cached" }, { value: "live", label: "Live" }],
  },
];

/**
 * What the Codex default pickers show. The server page shows the server's saved
 * value, else what a new session starts with. The project page shows the
 * project's own saved value, or "" (the inherit choice) when it has none: the
 * project then follows the server's default (see codexInheritedValues).
 * @returns {{approval: string, sandbox: string, websearch: string}} by control id.
 */
export function codexDefaultPickerValues(saved, level) {
  var server = (saved && saved.server) || {};
  var project = (saved && saved.project) || {};
  var out = {};
  CODEX_CONTROLS.forEach(function (c) {
    out[c.id] = level === "project" ? (project[c.saved] || "") : (server[c.saved] || c.fallback);
  });
  return out;
}

/**
 * What a project follows when it has no default of its own: the server's saved
 * value, else what a new session starts with.
 * @returns {{approval: string, sandbox: string, websearch: string}} by control id.
 */
export function codexInheritedValues(saved) {
  var server = (saved && saved.server) || {};
  var out = {};
  CODEX_CONTROLS.forEach(function (c) { out[c.id] = server[c.saved] || c.fallback; });
  return out;
}

/**
 * Render the Codex default pickers of a Settings page into
 * `${prefix}-codex-${id}-bar`. opts: { codexValues (by control id),
 * codexMsgTypes (by control id, the default's message type), scopeLabel, sendMsg,
 * inheritedValues (by control id; given on the project page, which adds an
 * "Inherit" choice first, naming what it follows, that clears the project's own
 * default) }.
 */
export function renderCodexBars(prefix, opts) {
  CODEX_CONTROLS.forEach(function (c) {
    var bar = document.getElementById(prefix + "-codex-" + c.id + "-bar");
    if (!bar) return;
    renderScopeLabel(prefix, opts.scopeLabel, "codex-" + c.id);
    var current = (opts.codexValues || {})[c.id];
    bar.innerHTML = "";
    var choices = c.options;
    if (opts.inheritedValues) {
      var followed = c.options.filter(function (opt) { return opt.value === opts.inheritedValues[c.id]; })[0];
      choices = [{ value: "", label: "Inherit" + (followed ? " (" + followed.label + ")" : "") }].concat(c.options);
    }
    choices.forEach(function (opt) {
      var btn = document.createElement("button");
      btn.className = "settings-btn-option" + (opt.value === current ? " active" : "");
      btn.textContent = opt.label;
      btn.addEventListener("click", function () {
        var data = {};
        data[c.msgKey] = opt.value;
        opts.sendMsg(opts.codexMsgTypes[c.id], data);
        var btns = bar.querySelectorAll(".settings-btn-option");
        for (var j = 0; j < btns.length; j++) btns[j].classList.remove("active");
        btn.classList.add("active");
      });
      bar.appendChild(btn);
    });
  });
}

// --- Render functions ---
// Each takes an element ID prefix (e.g. "ss" or "ps"), a send function, and state getters.

// lr-db0437: every model/mode picker surface must state the scope it
// applies to ("This session only" / "Default for new sessions in this
// project" / "Server default" / loop-scoped) — model-scope honesty was the
// point of this task, not just the plumbing fix. Single shared renderer so
// each surface (session chip, project settings, server settings, Ralph-loop,
// scheduler) gets identical markup/behavior; each call site just passes its
// own static scope string via opts.scopeLabel.
//
// The label element is `${prefix}-${field}-scope`; field defaults to "model" and
// is "effort", "thinking" or "beta" for those pickers, so every picker states
// its scope through this one helper (a surface without the element shows none).
export function renderScopeLabel(prefix, scopeLabel, field) {
  var el = document.getElementById(prefix + "-" + (field || "model") + "-scope");
  if (!el) return;
  if (scopeLabel) {
    el.textContent = scopeLabel;
    el.style.display = "";
  } else {
    el.style.display = "none";
  }
}

// lr-e03635: split a models array into { latest, older } tiers.
//
// Both vendor adapters attach isLatest per model at the source (Codex from
// model/list's "upgrade" field, Claude from runtime ID version-ordering — see
// lib/yoke/adapters/claude.js deriveClaudeLatestTiers). A model with no
// isLatest field at all (an older/unenriched shape) is treated as latest —
// never hidden by a field it doesn't carry.
//
// Single shared partition function so every picker surface (renderModelList
// below and app-panels.js's session-chip rebuildModelList) applies identical
// tiering logic.
export function splitModelsByTier(models) {
  var latest = [];
  var older = [];
  for (var i = 0; i < (models || []).length; i++) {
    var m = models[i];
    var isLatest = (m && typeof m === "object") ? (m.isLatest !== false) : true;
    if (isLatest) latest.push(m);
    else older.push(m);
  }
  return { latest: latest, older: older };
}

// Build one `.settings-model-item` row. Shared by the always-visible latest
// list and the collapsible older-models body so both render identically.
function buildModelItem(m, currentModel, listEl, opts) {
  var value = m.value || "";
  var label = m.displayName || value;
  var item = document.createElement("div");
  // lr-d3817f: a retired catalog entry is filtered out entirely upstream
  // (model-catalog.js's filterSelectableCatalogModels) and never reaches
  // this function — there is no isRetired/disabled row rendering here
  // anymore. Only deprecated (still-runnable) entries carry a marker.
  item.className = "settings-model-item" + (value === currentModel ? " active" : "");
  item.dataset.model = value;

  var nameSpan = document.createElement("span");
  nameSpan.className = "settings-model-name";
  nameSpan.textContent = label;
  item.appendChild(nameSpan);

  // lr-f22787: entries sourced from the release-time-generated catalog
  // (not the vendor's live enumeration) get a small non-blocking marker —
  // shown, never hidden, so the operator can still pick an older version
  // while knowing it wasn't independently confirmed by this session's live
  // vendor check.
  if (m && m.fromCatalog) {
    var catalogBadge = document.createElement("span");
    catalogBadge.className = "settings-model-catalog-badge";
    catalogBadge.textContent = "Catalog";
    item.appendChild(catalogBadge);
  }

  // lr-f22787: deprecated (not retired) entries still run — marker only,
  // no disabling. Retired entries never reach this function (lr-d3817f).
  if (m && m.isDeprecated) {
    var deprecatedBadge = document.createElement("span");
    deprecatedBadge.className = "settings-model-deprecated-badge";
    deprecatedBadge.textContent = "Deprecated";
    item.appendChild(deprecatedBadge);
  }

  var vendorDesc = m && typeof m.description === "string" ? m.description : "";
  var desc = vendorDesc || getModelDesc(value);
  if (desc) {
    var descSpan = document.createElement("span");
    descSpan.className = "settings-model-desc";
    descSpan.textContent = desc;
    item.appendChild(descSpan);
  }

  item.addEventListener("click", function () {
    opts.sendMsg(opts.modelMsgType, { model: value });
    var items = listEl.querySelectorAll(".settings-model-item");
    for (var j = 0; j < items.length; j++) items[j].classList.remove("active");
    item.classList.add("active");
    if (opts.onModelSelect) opts.onModelSelect(value);
  });

  return item;
}

/**
 * Render model list into `${prefix}-model-list`
 * @param {string} prefix - Element ID prefix
 * @param {object} opts - { models, currentModel, sendMsg, onModelSelect, scopeLabel }
 */
export function renderModelList(prefix, opts) {
  var listEl = document.getElementById(prefix + "-model-list");
  if (!listEl) return;

  renderScopeLabel(prefix, opts.scopeLabel);

  var models = opts.models || [];
  var currentModel = opts.currentModel || "";

  listEl.innerHTML = "";
  if (models.length === 0) {
    listEl.innerHTML = '<div style="font-size:13px;color:var(--text-dimmer);">No models available</div>';
    return;
  }

  var tiers = splitModelsByTier(models);

  for (var i = 0; i < tiers.latest.length; i++) {
    listEl.appendChild(buildModelItem(tiers.latest[i], currentModel, listEl, opts));
  }

  // lr-e03635: empty-disclosure rule — if the vendor reports no older
  // models, the disclosure must be ABSENT, not present-and-empty.
  if (tiers.older.length > 0) {
    // Reuse the existing in-section collapsible "Advanced" disclosure pattern
    // (aria-expanded toggle + hidden body) rather than inventing a new one —
    // see lib/public/index.html's settings-advanced-memory-toggle/-body for
    // the reference implementation this mirrors.
    var toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "settings-older-models-toggle";
    toggle.setAttribute("aria-expanded", "false");

    var toggleLabel = document.createElement("span");
    toggleLabel.textContent = "Older models";
    toggle.appendChild(toggleLabel);

    var chevron = document.createElement("i");
    chevron.setAttribute("data-lucide", "chevron-right");
    chevron.className = "settings-adv-chevron";
    toggle.appendChild(chevron);

    var body = document.createElement("div");
    body.className = "settings-older-models-body hidden";

    for (var k = 0; k < tiers.older.length; k++) {
      body.appendChild(buildModelItem(tiers.older[k], currentModel, listEl, opts));
    }

    toggle.addEventListener("click", function () {
      var isOpen = !body.classList.contains("hidden");
      body.classList.toggle("hidden", isOpen);
      toggle.setAttribute("aria-expanded", String(!isOpen));
      chevron.style.transform = isOpen ? "" : "rotate(90deg)";
    });

    listEl.appendChild(toggle);
    listEl.appendChild(body);
  }

  refreshIcons(listEl);
}

/**
 * Render mode list into `${prefix}-mode-list`.
 *
 * opts.capabilities (an agent's capabilities) adds Don't ask and Auto when that
 * agent declares them; without it the list is the three base modes. A picker
 * for a default also names `${prefix}-mode-apply` (opts.applyToRunning): the
 * "Apply to running sessions" choice, sent with the pick and then cleared, so
 * it is off again for the next change.
 */
export function renderModeList(prefix, opts) {
  var listEl = document.getElementById(prefix + "-mode-list");
  if (!listEl) return;

  var currentMode = opts.currentMode || "default";
  listEl.innerHTML = "";
  var modes = MODE_OPTIONS.concat(capabilityModeOptions(opts.capabilities));

  for (var i = 0; i < modes.length; i++) {
    (function (opt) {
      var item = document.createElement("div");
      item.className = "settings-model-item" + (opt.value === currentMode ? " active" : "");

      var nameSpan = document.createElement("span");
      nameSpan.className = "settings-model-name";
      nameSpan.textContent = opt.label;
      item.appendChild(nameSpan);

      var descSpan = document.createElement("span");
      descSpan.className = "settings-model-desc";
      descSpan.textContent = opt.desc;
      item.appendChild(descSpan);

      item.addEventListener("click", function () {
        var data = { mode: opt.value };
        var applyEl = opts.applyToRunning ? document.getElementById(prefix + "-mode-apply") : null;
        if (applyEl && applyEl.checked) {
          data.applyToRunning = true;
          applyEl.checked = false;
        }
        opts.sendMsg(opts.modeMsgType, data);
        var items = listEl.querySelectorAll(".settings-model-item");
        for (var j = 0; j < items.length; j++) items[j].classList.remove("active");
        item.classList.add("active");
      });

      listEl.appendChild(item);
    })(modes[i]);
  }
}

/**
 * Render effort bar into `${prefix}-effort-bar`
 */
export function renderEffortBar(prefix, opts) {
  var bar = document.getElementById(prefix + "-effort-bar");
  if (!bar) return;

  var currentEffort = opts.currentEffort || "medium";
  renderScopeLabel(prefix, opts.scopeLabel, "effort");
  bar.innerHTML = "";

  for (var i = 0; i < EFFORT_LEVELS.length; i++) {
    (function (lvl) {
      var btn = document.createElement("button");
      btn.className = "settings-btn-option" + (lvl.value === currentEffort ? " active" : "");
      btn.textContent = lvl.value.charAt(0).toUpperCase() + lvl.value.slice(1);
      btn.title = lvl.desc;
      btn.addEventListener("click", function () {
        opts.sendMsg(opts.effortMsgType, { effort: lvl.value });
        var btns = bar.querySelectorAll(".settings-btn-option");
        for (var j = 0; j < btns.length; j++) btns[j].classList.remove("active");
        btn.classList.add("active");
      });
      bar.appendChild(btn);
    })(EFFORT_LEVELS[i]);
  }
}

/**
 * Render thinking bar into `${prefix}-thinking-bar`
 */
export function renderThinkingBar(prefix, opts) {
  var bar = document.getElementById(prefix + "-thinking-bar");
  if (!bar) return;

  var currentThinking = opts.currentThinking || "adaptive";
  var currentBudget = opts.currentThinkingBudget || 10000;
  var budgetRow = document.getElementById(prefix + "-thinking-budget-row");
  var budgetInput = document.getElementById(prefix + "-thinking-budget");
  // A default picker (Settings) names its own message type; the loop pickers
  // keep the session type, which they intercept locally.
  var thinkingMsgType = opts.thinkingMsgType || "set_thinking";
  renderScopeLabel(prefix, opts.scopeLabel, "thinking");
  bar.innerHTML = "";

  for (var i = 0; i < THINKING_OPTIONS.length; i++) {
    (function (opt) {
      var btn = document.createElement("button");
      btn.className = "settings-btn-option" + (opt.value === currentThinking ? " active" : "");
      btn.textContent = opt.label;
      btn.title = opt.desc;
      btn.addEventListener("click", function () {
        var msg = { thinking: opt.value };
        if (opt.value === "budget") {
          msg.budgetTokens = budgetInput ? parseInt(budgetInput.value, 10) || 10000 : 10000;
        }
        opts.sendMsg(thinkingMsgType, msg);
        var btns = bar.querySelectorAll(".settings-btn-option");
        for (var j = 0; j < btns.length; j++) btns[j].classList.remove("active");
        btn.classList.add("active");
        if (budgetRow) budgetRow.style.display = opt.value === "budget" ? "" : "none";
      });
      bar.appendChild(btn);
    })(THINKING_OPTIONS[i]);
  }

  if (budgetRow) budgetRow.style.display = currentThinking === "budget" ? "" : "none";
  if (budgetInput) {
    budgetInput.value = currentBudget;
    budgetInput.addEventListener("change", function () {
      var val = Math.max(1024, Math.min(128000, parseInt(this.value, 10) || 10000));
      this.value = val;
      opts.sendMsg(thinkingMsgType, { thinking: "budget", budgetTokens: val });
    });
  }
}

/**
 * Update beta card visibility and bind toggle
 */
export function renderBetaCard(prefix, opts) {
  var model = opts.overrideModel || opts.currentModel || "";
  var card = document.getElementById(prefix + "-beta-card");
  renderScopeLabel(prefix, opts.scopeLabel, "beta");
  if (card) {
    // The card is offered for Sonnet only because nothing the client receives
    // says which models take the 1M beta: the model list carries no beta or
    // context-window support field (see context-1m-beta.js). The family test is
    // the fallback, to be replaced by a vendor-reported flag when one exists.
    card.style.display = isSonnetModel(model) ? "" : "none";
  }

  var toggle = document.getElementById(prefix + "-beta-1m");
  if (toggle) {
    toggle.checked = hasContext1m(opts.currentBetas);
    toggle.onchange = function () {
      opts.sendMsg(opts.betasMsgType || "set_betas", { betas: withContext1m(opts.currentBetas, this.checked) });
    };
  }
}
