// project-settings.js — Project settings panel (profile, defaults, instructions, env)
import { refreshIcons } from './icons.js';
import { buildEmojiPicker } from './emoji-picker.js';
import { showToast } from './utils.js';
import { parseEmojis } from './markdown.js';
import { renderProjectIcon } from './project-icon.js';
import { pushOverlayState, popOverlayState } from './overlay-history.js';
import { closeFileViewer } from './filebrowser.js';
import { renderModelList, renderModeList, renderEffortBar, renderThinkingBar, renderBetaCard, renderCodexBars, codexDefaultPickerValues, codexInheritedValues, defaultPickerValues } from './settings-defaults.js';
import { capabilitiesFor, defaultVendorId } from './vendor-registry.js';
import { renderShadowNotice } from './env-shadow-notice.js';
import { store } from './store.js';
import { canOpenProjectSettings } from './settings-access.js';
import { mountSettingsBack } from './settings-nav.js';
import { initInstructionsPanel, openInstructionsPanel, showInstructionsOf, instructionsConnectionLost } from './instructions-panel.js';
import { registerHandlers } from './message-registry.js';
import { askBeforeTaking, changeOwnerQuestion } from './rights-questions.js';

var ctx = null;
var panelEl = null;
var navItems = null;
var sections = null;
var currentSlug = null;
var currentProject = null; // { slug, name, icon }
var openedProjects = {}; // slug -> project, to name one the panel has left

var currentPsSection = "profile";
var backBar = null;

// ===== Init =====
export function initProjectSettings(appCtx) {
  ctx = appCtx;
  panelEl = document.getElementById("project-settings");
  if (!panelEl) return;

  navItems = panelEl.querySelectorAll(".settings-nav-item");
  sections = panelEl.querySelectorAll(".ps-section");

  // Nav clicks
  for (var i = 0; i < navItems.length; i++) {
    navItems[i].addEventListener("click", function () {
      switchSection(this.dataset.section);
    });
  }

  // Phone: the Back bar stands in for the section list, which the shared
  // Settings list replaces there.
  backBar = mountSettingsBack(panelEl.querySelector(".project-settings-nav-inner"), {
    label: "Back to Settings",
    onBack: closeProjectSettings,
  });

  // Close button
  var closeBtn = document.getElementById("project-settings-close");
  if (closeBtn) {
    closeBtn.addEventListener("click", function () {
      closeProjectSettings();
    });
  }

  // ESC key
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (panelEl && !panelEl.classList.contains("hidden")) {
        closeProjectSettings();
      }
    }
  });

  // Profile: rename
  var renameBtn = document.getElementById("ps-rename-btn");
  var renameForm = document.getElementById("ps-rename-form");
  var renameInput = document.getElementById("ps-rename-input");
  var renameSave = document.getElementById("ps-rename-save");
  var renameCancel = document.getElementById("ps-rename-cancel");

  if (renameBtn) {
    renameBtn.addEventListener("click", function () {
      renameForm.classList.remove("hidden");
      renameInput.value = currentProject ? currentProject.name || "" : "";
      renameBtn.classList.add("hidden");
      renameInput.focus();
      renameInput.select();
    });
  }
  if (renameSave) {
    renameSave.addEventListener("click", function () { commitRename(); });
  }
  if (renameCancel) {
    renameCancel.addEventListener("click", function () { cancelRename(); });
  }
  if (renameInput) {
    renameInput.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); commitRename(); }
      if (e.key === "Escape") { e.preventDefault(); cancelRename(); }
    });
  }

  // Profile: icon
  var iconBtn = document.getElementById("ps-icon-btn");
  var iconRemoveBtn = document.getElementById("ps-icon-remove-btn");
  if (iconBtn) {
    iconBtn.addEventListener("click", function () {
      showPsEmojiPicker();
    });
  }
  if (iconRemoveBtn) {
    iconRemoveBtn.addEventListener("click", function () {
      if (ctx.ws && ctx.connected) {
        ctx.ws.send(JSON.stringify({ type: "set_project_icon", slug: currentSlug, icon: null }));
      }
      updateIconPreview(null);
    });
  }

  initInstructionsPanel(psSend, function (text) { showToast(text, "warn"); });

  // Environment: add button
  var envAddBtn = document.getElementById("ps-env-add-btn");
  if (envAddBtn) {
    envAddBtn.addEventListener("click", function () {
      addEnvRow("", "", true);
      autoSaveEnv();
    });
  }

  // Environment: tab switching
  var envTabs = panelEl.querySelectorAll(".ps-env-tab");
  var envTabContents = panelEl.querySelectorAll(".ps-env-tab-content");
  for (var ti = 0; ti < envTabs.length; ti++) {
    envTabs[ti].addEventListener("click", function () {
      var tab = this.dataset.tab;
      for (var a = 0; a < envTabs.length; a++) {
        envTabs[a].classList.toggle("active", envTabs[a].dataset.tab === tab);
      }
      for (var b = 0; b < envTabContents.length; b++) {
        envTabContents[b].classList.toggle("active", envTabContents[b].dataset.tab === tab);
      }
      if (tab === "shared") loadSharedEnv();
    });
  }

  // Environment: shared env add button
  var sharedEnvAddBtn = document.getElementById("ps-shared-env-add-btn");
  if (sharedEnvAddBtn) {
    sharedEnvAddBtn.addEventListener("click", function () {
      addSharedEnvRow("", "", true);
      autoSaveSharedEnv();
    });
  }

  // Owner: transfer
  var transferBtn = document.getElementById("ps-transfer-btn");
  if (transferBtn) {
    transferBtn.addEventListener("click", function () {
      showTransferForm();
    });
  }
  var transferSave = document.getElementById("ps-transfer-save");
  if (transferSave) {
    transferSave.addEventListener("click", function () {
      commitTransfer();
    });
  }
  var transferCancel = document.getElementById("ps-transfer-cancel");
  if (transferCancel) {
    transferCancel.addEventListener("click", function () {
      hideTransferForm();
    });
  }
}

// ===== Open / Close =====
// The one way into Project Settings. Every route (the project menu, the phone
// Settings list, a phone project action) passes the project-settings
// permission here; `section` opens on that section instead of the first.
export function openProjectSettings(slug, project, section) {
  if (!panelEl) return;
  if (!canOpenProjectSettings(store.get('permissions'))) return;
  if (!showInstructionsOf(slug, project.name || slug)) return;
  currentSlug = slug;
  currentProject = project;
  openedProjects[slug] = project;

  // Set nav title
  var navTitle = document.getElementById("ps-nav-title");
  if (navTitle) navTitle.textContent = project.name || slug;

  // Reset to the first section, or the one asked for
  switchSection(section || "profile");

  // Populate profile
  populateProfile();

  // Close file viewer if open (prevent split-screen)
  closeFileViewer();

  // Show panel
  pushOverlayState();
  panelEl.classList.remove("hidden");
  refreshIcons();
}

export function closeProjectSettings() {
  if (!panelEl) return;
  flushEnvSave();
  popOverlayState();
  panelEl.classList.add("hidden");
  closePsEmojiPicker();
}

export function isProjectSettingsOpen() {
  return panelEl && !panelEl.classList.contains("hidden");
}

export function refreshProjectSettingsModels() {
  if (!isProjectSettingsOpen()) return;
  var defaultsSection = panelEl && panelEl.querySelector('[data-section="defaults"].active');
  if (!defaultsSection) return;
  populateDefaults();
}

// ===== Section switching =====
function switchSection(name) {
  flushEnvSave();
  currentPsSection = name;

  for (var i = 0; i < navItems.length; i++) {
    var active = navItems[i].dataset.section === name;
    navItems[i].classList.toggle("active", active);
  }
  for (var j = 0; j < sections.length; j++) {
    var active2 = sections[j].dataset.section === name;
    sections[j].classList.toggle("active", active2);
  }

  syncBackTitle();

  // Lazy-load section data
  if (name === "defaults") populateDefaults();
  if (name === "instructions") openInstructionsPanel();
  if (name === "lite") loadLiteSection();
  if (name === "environment") {
    // Reset tabs to "project" tab
    var envTabs = panelEl.querySelectorAll(".ps-env-tab");
    var envTabContents = panelEl.querySelectorAll(".ps-env-tab-content");
    for (var t = 0; t < envTabs.length; t++) {
      envTabs[t].classList.toggle("active", envTabs[t].dataset.tab === "project");
    }
    for (var u = 0; u < envTabContents.length; u++) {
      envTabContents[u].classList.toggle("active", envTabContents[u].dataset.tab === "project");
    }
    loadEnvironment();
  }
}

// The phone Back bar names the open section; desktop does not show it.
function syncBackTitle() {
  if (!backBar) return;
  for (var i = 0; i < navItems.length; i++) {
    if (navItems[i].dataset.section === currentPsSection) backBar.setTitle(navItems[i].textContent.trim());
  }
}

// The one way a message about a project leaves the panel: targetSlug has the
// server handle it in that project, after checking the right to it.
function psSend(msg, slug) {
  if (!ctx.ws || ctx.ws.readyState !== 1) return false;
  ctx.ws.send(JSON.stringify(Object.assign({ targetSlug: slug || currentSlug }, msg)));
  return true;
}

// For a sender with no place of its own to say that nothing went out.
function psSendOrTell(msg, slug) {
  if (!psSend(msg, slug)) showToast("Not connected. Nothing was sent.", "warn");
}

function nameOf(slug) {
  var project = openedProjects[slug];
  return (project && project.name) || slug;
}

function setText(id, text) {
  var el = document.getElementById(id);
  if (el) el.textContent = text;
}

// The owner the page knows, and the one a hand-over changes, are those of the
// project the page is on.
function showsPageProject() {
  return currentSlug === store.get('currentSlug');
}

// ===== Profile =====
function populateProfile() {
  var nameEl = document.getElementById("ps-project-name");
  if (nameEl) nameEl.textContent = currentProject ? currentProject.name || "-" : "-";

  // Reset rename form
  var renameForm = document.getElementById("ps-rename-form");
  var renameBtn = document.getElementById("ps-rename-btn");
  if (renameForm) renameForm.classList.add("hidden");
  if (renameBtn) renameBtn.classList.remove("hidden");

  // Icon
  updateIconPreview(currentProject ? currentProject.icon : null);

  // Owner (only in multi-user mode)
  var ownerField = document.getElementById("ps-owner-field");
  if (ownerField) {
    var ownerId = currentProject ? currentProject.projectOwnerId : null;
    var isOwnerLocked = currentProject ? currentProject.ownerLocked : false;
    var isMultiUser = ctx.multiUser;
    if (isMultiUser) {
      ownerField.style.display = "";
      var ownerNameEl = document.getElementById("ps-owner-name");
      var transferBtn = document.getElementById("ps-transfer-btn");
      var ownerLockedHint = document.getElementById("ps-owner-locked-hint");
      if (transferBtn) transferBtn.style.display = "none";
      if (ownerLockedHint) {
        if (isOwnerLocked && showsPageProject()) { ownerLockedHint.classList.remove("hidden"); } else { ownerLockedHint.classList.add("hidden"); }
      }
      hideTransferForm();
      if (!showsPageProject()) {
        if (ownerNameEl) ownerNameEl.textContent = "Open this project to see or change its owner.";
        return;
      }
      var slug = currentSlug;
      // Fetch user list (only succeeds for admin)
      fetch("/api/admin/users").then(function (r) {
        if (!r.ok) throw new Error("not admin");
        return r.json();
      }).then(function (data) {
        // The panel may show another project by the time the list arrives.
        if (slug !== currentSlug) return;
        var users = data.users || [];
        // Show owner name
        if (ownerId) {
          var owner = null;
          for (var i = 0; i < users.length; i++) {
            if (users[i].id === ownerId) { owner = users[i]; break; }
          }
          if (ownerNameEl) ownerNameEl.textContent = owner ? (owner.displayName || owner.username) : ownerId;
        } else {
          if (ownerNameEl) ownerNameEl.textContent = "Not set";
        }
        // Admin can transfer unless ownership is locked (home directory projects)
        if (transferBtn && !isOwnerLocked) transferBtn.style.display = "";
      }).catch(function () {
        if (slug !== currentSlug) return;
        // Not admin, show owner name from limited info
        if (ownerId) {
          if (ownerNameEl) ownerNameEl.textContent = ownerId;
          // Project owner can also transfer unless locked
          if (!isOwnerLocked && ctx.myUserId && ctx.myUserId === ownerId && transferBtn) {
            transferBtn.style.display = "";
          }
        } else {
          if (ownerNameEl) ownerNameEl.textContent = "Not set";
        }
      });
    } else {
      ownerField.style.display = "none";
    }
  }
}

function commitRename() {
  var renameInput = document.getElementById("ps-rename-input");
  var nameEl = document.getElementById("ps-project-name");
  var newName = renameInput ? renameInput.value.trim() : "";
  if (newName && ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "set_project_title", slug: currentSlug, title: newName }));
    if (nameEl) nameEl.textContent = newName;
    if (currentProject) currentProject.name = newName;
    var navTitle = document.getElementById("ps-nav-title");
    if (navTitle) navTitle.textContent = newName;
  }
  cancelRename();
}

function cancelRename() {
  var renameForm = document.getElementById("ps-rename-form");
  var renameBtn = document.getElementById("ps-rename-btn");
  if (renameForm) renameForm.classList.add("hidden");
  if (renameBtn) renameBtn.classList.remove("hidden");
}

// ===== Owner transfer =====
function showTransferForm() {
  var form = document.getElementById("ps-transfer-form");
  var btn = document.getElementById("ps-transfer-btn");
  var select = document.getElementById("ps-transfer-select");
  if (!form || !select) return;

  // Fetch user list and populate select
  select.innerHTML = '<option value="">Loading...</option>';
  fetch("/api/admin/users").then(function (r) { return r.json(); }).then(function (data) {
    var users = data.users || [];
    select.innerHTML = "";
    for (var i = 0; i < users.length; i++) {
      var u = users[i];
      var opt = document.createElement("option");
      opt.value = u.id;
      opt.textContent = (u.displayName || u.username) + (u.linuxUser ? " (" + u.linuxUser + ")" : "");
      if (currentProject && u.id === currentProject.projectOwnerId) opt.selected = true;
      select.appendChild(opt);
    }
  }).catch(function () {
    select.innerHTML = '<option value="">Failed to load users</option>';
  });

  form.classList.remove("hidden");
  if (btn) btn.classList.add("hidden");
}

function hideTransferForm() {
  var form = document.getElementById("ps-transfer-form");
  var btn = document.getElementById("ps-transfer-btn");
  if (form) form.classList.add("hidden");
  if (btn) btn.classList.remove("hidden");
}

function commitTransfer() {
  var select = document.getElementById("ps-transfer-select");
  var userId = select ? select.value : "";
  if (!userId || !ctx.ws || !ctx.connected) return;
  // The page may have moved to another project since the panel was opened.
  if (!showsPageProject()) {
    populateProfile();
    return;
  }
  // The owner in force of the project this connection is on, which is the one
  // the message changes.
  var held = store.get('currentProjectOwnerId');
  var slug = currentSlug;
  var project = (currentProject && currentProject.name) || slug;
  function labelOf(id) {
    var option = Array.prototype.find.call(select.options, function (o) { return o.value === id; });
    return option ? option.textContent : null;
  }
  var from = held && userId !== held ? labelOf(held) : null;
  var to = labelOf(userId);
  function send() {
    if (!ctx.ws || !ctx.connected || slug !== store.get('currentSlug')) {
      showToast("Not connected. The owner was not changed.", "warn");
      return;
    }
    ctx.ws.send(JSON.stringify({ type: "transfer_project_owner", slug: slug, userId: userId }));
  }
  // With the form closed, the panel shows the owner in force.
  hideTransferForm();
  if (from) askBeforeTaking(changeOwnerQuestion(project, from, to), "Change owner", send);
  else send();
}

function updateIconPreview(icon) {
  var preview = document.getElementById("ps-icon-preview");
  var removeBtn = document.getElementById("ps-icon-remove-btn");
  if (preview) {
    renderProjectIcon(icon || null, preview, parseEmojis);
  }
  if (removeBtn) {
    removeBtn.classList.toggle("hidden", !icon);
  }
}

// ===== Emoji picker (inline in settings) =====
var psEmojiPickerEl = null;

function closePsEmojiPicker() {
  if (psEmojiPickerEl) {
    psEmojiPickerEl.remove();
    psEmojiPickerEl = null;
  }
}

function showPsEmojiPicker() {
  closePsEmojiPicker();

  var anchor = document.getElementById("ps-emoji-picker-anchor");
  if (!anchor) return;

  var picker = buildEmojiPicker({
    onSelect: function (emoji) {
      closePsEmojiPicker();
      if (ctx.ws && ctx.connected) {
        ctx.ws.send(JSON.stringify({ type: "set_project_icon", slug: currentSlug, icon: emoji }));
      }
      updateIconPreview(emoji);
    },
  });

  // Inline in the settings page, not a popover: it has the shared card chrome
  // but is not placed or tracked as a menu.
  picker.classList.add("overlay-card");
  picker.style.position = "relative";
  picker.style.left = "0";
  picker.style.top = "0";
  picker.style.marginTop = "8px";

  anchor.innerHTML = "";
  anchor.appendChild(picker);
  psEmojiPickerEl = picker;
}

// ===== Defaults =====
function psSendMsg(type, data) {
  psSendOrTell(Object.assign({ type: type }, data));
}

function psDefaultsOpts() {
  // Model, mode, effort, betas and thinking are the saved defaults, not the
  // viewed session's values (the saved mode overrides the fallback below).
  return Object.assign({
    models: ctx.currentModels || [],
    currentMode: ctx.currentMode || "default",
    capabilities: capabilitiesFor(defaultVendorId()),
    applyToRunning: true,
    sendMsg: psSendMsg,
    modelMsgType: "set_project_default_model",
    modeMsgType: "set_project_default_mode",
    effortMsgType: "set_project_default_effort",
    betasMsgType: "set_project_default_betas",
    thinkingMsgType: "set_project_default_thinking",
    scopeLabel: "Default for new sessions in this project",
    onModelSelect: function (model) {
      renderBetaCard("ps", Object.assign({}, psDefaultsOpts(), { overrideModel: model }));
    },
  }, defaultPickerValues(ctx.savedDefaults, "project"));
}

function populateDefaults() {
  // The page holds the defaults of its own project only.
  var elsewhere = !showsPageProject();
  var cards = panelEl.querySelectorAll('.ps-section[data-section="defaults"] .settings-card');
  for (var c = 0; c < cards.length; c++) cards[c].classList.toggle("hidden", elsewhere);
  var note = document.getElementById("ps-model-elsewhere");
  if (note) note.classList.toggle("hidden", !elsewhere);
  if (elsewhere) return;
  var opts = psDefaultsOpts();
  renderModelList("ps", opts);
  renderBetaCard("ps", opts);
  renderModeList("ps", opts);
  renderEffortBar("ps", opts);
  renderThinkingBar("ps", opts);
  renderCodexBars("ps", {
    sendMsg: psSendMsg,
    scopeLabel: opts.scopeLabel,
    codexValues: codexDefaultPickerValues(ctx.savedDefaults, "project"),
    inheritedValues: codexInheritedValues(ctx.savedDefaults),
    codexMsgTypes: { approval: "set_project_default_codex_approval", sandbox: "set_project_default_codex_sandbox", websearch: "set_project_default_codex_websearch" },
  });
}

// ===== Environment (key-value list) =====
var envSave = null; // typed and not sent yet: { slug, envrc, timer }
var envSent = []; // the project of each save the server has not answered

function loadEnvironment() {
  // Blank and without controls until this project's answer arrives.
  setText("ps-env-save-status", "");
  setText("ps-env-scope-hint", "");
  var notice = document.getElementById("ps-env-override-notice");
  if (notice) notice.classList.add("hidden");
  renderShadowNotice("ps-env-shadow-notice", []);
  var list = document.getElementById("ps-env-list");
  if (list) list.innerHTML = "";
  var addBtn = document.getElementById("ps-env-add-btn");
  if (addBtn) addBtn.disabled = true;

  psSendOrTell({ type: "get_project_env" });
}

export function handleProjectEnv(msg) {
  if (msg.slug !== currentSlug) return;
  var notice = document.getElementById("ps-env-override-notice");
  if (notice) notice.classList.toggle("hidden", !msg.hasEnvrc);
  renderShadowNotice("ps-env-shadow-notice", msg.shadowedKeys, msg.shadowConfigDirNote);

  // Say whom these variables reach: in multi-user mode only the project owner's
  // sessions get them, so no one else's runtime can be changed from here.
  var scopeHint = document.getElementById("ps-env-scope-hint");
  if (scopeHint) {
    if (msg.canEdit === false) {
      scopeHint.textContent = "Only the project owner or an administrator can view and change this project's variables. They apply only to the project owner's sessions; other users' sessions get the shared variables only. Applies to sessions started after saving.";
    } else if (msg.appliesTo === "owner") {
      scopeHint.textContent = "These variables apply only to sessions owned by the project owner. Other users' sessions in this project get the shared variables only. Applies to sessions started after saving.";
    } else {
      scopeHint.textContent = "These variables apply to every session in this project. Applies to sessions started after saving.";
    }
  }
  var addBtn = document.getElementById("ps-env-add-btn");
  if (addBtn) addBtn.disabled = msg.canEdit === false;

  // Parse envrc string into key-value pairs
  var list = document.getElementById("ps-env-list");
  if (!list) return;
  list.innerHTML = "";

  var pairs = parseEnvString(msg.envrc || "");
  for (var i = 0; i < pairs.length; i++) {
    addEnvRow(pairs[i].key, pairs[i].value, false);
  }
  refreshIcons();
}

// Check if text looks like env format: first line starts with a valid VAR_NAME=
export function looksLikeEnv(text) {
  var first = text.split("\n")[0].trim();
  if (first.indexOf("export ") === 0) first = first.substring(7);
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(first);
}

export function parseEnvString(str) {
  var pairs = [];
  if (!str) return pairs;
  var lines = str.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || line.charAt(0) === "#") continue;
    // Strip leading "export "
    if (line.indexOf("export ") === 0) line = line.substring(7);
    var eq = line.indexOf("=");
    if (eq === -1) continue;
    var key = line.substring(0, eq).trim();
    var val = line.substring(eq + 1).trim();
    // Strip surrounding quotes
    if ((val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') ||
        (val.charAt(0) === "'" && val.charAt(val.length - 1) === "'")) {
      val = val.substring(1, val.length - 1);
    }
    if (key) pairs.push({ key: key, value: val });
  }
  return pairs;
}

function buildEnvString() {
  var list = document.getElementById("ps-env-list");
  if (!list) return "";
  var rows = list.querySelectorAll(".ps-env-row");
  var lines = [];
  for (var i = 0; i < rows.length; i++) {
    var keyInput = rows[i].querySelector(".ps-env-key");
    var valInput = rows[i].querySelector(".ps-env-val");
    var key = keyInput ? keyInput.value.trim() : "";
    var val = valInput ? valInput.value : "";
    if (key) lines.push("export " + key + "=" + val);
  }
  return lines.join("\n");
}

function addEnvRow(key, value, focus) {
  var list = document.getElementById("ps-env-list");
  if (!list) return;

  var row = document.createElement("div");
  row.className = "ps-env-row";

  var keyInput = document.createElement("input");
  keyInput.type = "text";
  keyInput.className = "ps-env-key";
  keyInput.placeholder = "KEY";
  keyInput.value = key;
  keyInput.spellcheck = false;
  keyInput.autocomplete = "off";

  var valInput = document.createElement("input");
  valInput.type = "text";
  valInput.className = "ps-env-val";
  valInput.placeholder = "value";
  valInput.value = value;
  valInput.spellcheck = false;
  valInput.autocomplete = "off";

  var delBtn = document.createElement("button");
  delBtn.className = "ps-env-del";
  delBtn.title = "Remove";
  delBtn.innerHTML = '<i data-lucide="x"></i>';

  delBtn.addEventListener("click", function () {
    row.remove();
    autoSaveEnv();
  });

  // Auto-save on change
  keyInput.addEventListener("input", function () { autoSaveEnv(); });
  valInput.addEventListener("input", function () { autoSaveEnv(); });

  // Paste detection: if pasting KEY=VALUE content into key field, parse it
  keyInput.addEventListener("paste", function (e) {
    var text = (e.clipboardData || window.clipboardData).getData("text");
    if (text && looksLikeEnv(text)) {
      e.preventDefault();
      var pairs = parseEnvString(text);
      if (pairs.length > 0) {
        // Fill current row with first pair
        keyInput.value = pairs[0].key;
        valInput.value = pairs[0].value;
        // Add remaining as new rows
        for (var p = 1; p < pairs.length; p++) {
          addEnvRow(pairs[p].key, pairs[p].value, false);
        }
        autoSaveEnv();
      }
    }
  });

  // Also handle paste into value field
  valInput.addEventListener("paste", function (e) {
    var text = (e.clipboardData || window.clipboardData).getData("text");
    if (text && text.indexOf("\n") !== -1 && text.indexOf("=") !== -1) {
      e.preventDefault();
      var pairs = parseEnvString(text);
      if (pairs.length > 0) {
        keyInput.value = pairs[0].key;
        valInput.value = pairs[0].value;
        for (var p = 1; p < pairs.length; p++) {
          addEnvRow(pairs[p].key, pairs[p].value, false);
        }
        autoSaveEnv();
      }
    }
  });

  row.appendChild(keyInput);
  row.appendChild(valInput);
  row.appendChild(delBtn);
  list.appendChild(row);
  refreshIcons();

  if (focus) keyInput.focus();
}

// The project and the text are those of the moment of typing.
function autoSaveEnv() {
  if (envSave) clearTimeout(envSave.timer);
  envSave = { slug: currentSlug, envrc: buildEnvString(), timer: setTimeout(flushEnvSave, 800) };
}

function flushEnvSave() {
  if (!envSave) return;
  var save = envSave;
  envSave = null;
  clearTimeout(save.timer);
  if (!psSend({ type: "set_project_env", envrc: save.envrc }, save.slug)) {
    showToast("Not connected. The variables of " + nameOf(save.slug) + " were not saved.", "warn");
    return;
  }
  envSent.push(save.slug);
  // "Saved" or the reason it was refused is shown when the server answers.
  if (save.slug === currentSlug) setText("ps-env-save-status", "Saving...");
}

export function handleProjectEnvSaved(msg) {
  var here = msg.slug === currentSlug;
  var sentAt = envSent.indexOf(msg.slug);
  if (sentAt !== -1) envSent.splice(sentAt, 1);
  if (!msg.ok && (!here || !isProjectSettingsOpen())) {
    showToast("Variables of " + nameOf(msg.slug) + " not saved: " + (msg.error || "Failed to save"), "warn");
  }
  if (!here) return;
  if (msg.ok) renderShadowNotice("ps-env-shadow-notice", msg.shadowedKeys, msg.shadowConfigDirNote);
  var saveStatus = document.getElementById("ps-env-save-status");
  if (!saveStatus) return;
  if (msg.ok) {
    saveStatus.textContent = "Saved";
    setTimeout(function () { saveStatus.textContent = ""; }, 2000);
  } else {
    saveStatus.textContent = "Error: " + (msg.error || "Failed to save");
  }
}

// No answer comes over a lost connection: each unanswered save is told.
export function projectSettingsConnectionLost() {
  envSent.splice(0).forEach(function (slug) {
    showToast("Connection lost. Variables of " + nameOf(slug) + " may not have been saved.", "warn");
    if (slug === currentSlug) setText("ps-env-save-status", "");
  });
  instructionsConnectionLost();
}

// ===== Shared Environment (via tabs) =====
var sharedEnvSaveTimer = null;

function loadSharedEnv() {
  var saveStatus = document.getElementById("ps-shared-env-save-status");
  if (saveStatus) saveStatus.textContent = "";

  if (ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "get_shared_env" }));
  }
}

export function handleProjectSharedEnv(msg) {
  renderShadowNotice("ps-shared-env-shadow-notice", msg.shadowedKeys, msg.shadowConfigDirNote);
  var list = document.getElementById("ps-shared-env-list");
  if (!list) return;
  list.innerHTML = "";

  var pairs = parseEnvString(msg.envrc || "");
  for (var i = 0; i < pairs.length; i++) {
    addSharedEnvRow(pairs[i].key, pairs[i].value, false);
  }
  refreshIcons();
}

export function handleProjectSharedEnvSaved(msg) {
  if (msg.ok) renderShadowNotice("ps-shared-env-shadow-notice", msg.shadowedKeys, msg.shadowConfigDirNote);
  var saveStatus = document.getElementById("ps-shared-env-save-status");
  if (!saveStatus) return;
  if (msg.ok) {
    saveStatus.textContent = "Saved";
    setTimeout(function () { saveStatus.textContent = ""; }, 2000);
  } else {
    saveStatus.textContent = "Error: " + (msg.error || "Failed to save");
  }
}

function buildSharedEnvString() {
  var list = document.getElementById("ps-shared-env-list");
  if (!list) return "";
  var rows = list.querySelectorAll(".ps-env-row");
  var lines = [];
  for (var i = 0; i < rows.length; i++) {
    var keyInput = rows[i].querySelector(".ps-env-key");
    var valInput = rows[i].querySelector(".ps-env-val");
    var key = keyInput ? keyInput.value.trim() : "";
    var val = valInput ? valInput.value : "";
    if (key) lines.push("export " + key + "=" + val);
  }
  return lines.join("\n");
}

function addSharedEnvRow(key, value, focus) {
  var list = document.getElementById("ps-shared-env-list");
  if (!list) return;

  var row = document.createElement("div");
  row.className = "ps-env-row";

  var keyInput = document.createElement("input");
  keyInput.type = "text";
  keyInput.className = "ps-env-key";
  keyInput.placeholder = "KEY";
  keyInput.value = key;
  keyInput.spellcheck = false;
  keyInput.autocomplete = "off";

  var valInput = document.createElement("input");
  valInput.type = "text";
  valInput.className = "ps-env-val";
  valInput.placeholder = "value";
  valInput.value = value;
  valInput.spellcheck = false;
  valInput.autocomplete = "off";

  var delBtn = document.createElement("button");
  delBtn.className = "ps-env-del";
  delBtn.title = "Remove";
  delBtn.innerHTML = '<i data-lucide="x"></i>';

  delBtn.addEventListener("click", function () {
    row.remove();
    autoSaveSharedEnv();
  });

  keyInput.addEventListener("input", function () { autoSaveSharedEnv(); });
  valInput.addEventListener("input", function () { autoSaveSharedEnv(); });

  // Paste detection
  keyInput.addEventListener("paste", function (e) {
    var text = (e.clipboardData || window.clipboardData).getData("text");
    if (text && looksLikeEnv(text)) {
      e.preventDefault();
      var pairs = parseEnvString(text);
      if (pairs.length > 0) {
        keyInput.value = pairs[0].key;
        valInput.value = pairs[0].value;
        for (var p = 1; p < pairs.length; p++) {
          addSharedEnvRow(pairs[p].key, pairs[p].value, false);
        }
        autoSaveSharedEnv();
      }
    }
  });

  valInput.addEventListener("paste", function (e) {
    var text = (e.clipboardData || window.clipboardData).getData("text");
    if (text && text.indexOf("\n") !== -1 && text.indexOf("=") !== -1) {
      e.preventDefault();
      var pairs = parseEnvString(text);
      if (pairs.length > 0) {
        keyInput.value = pairs[0].key;
        valInput.value = pairs[0].value;
        for (var p = 1; p < pairs.length; p++) {
          addSharedEnvRow(pairs[p].key, pairs[p].value, false);
        }
        autoSaveSharedEnv();
      }
    }
  });

  row.appendChild(keyInput);
  row.appendChild(valInput);
  row.appendChild(delBtn);
  list.appendChild(row);
  refreshIcons();

  if (focus) keyInput.focus();
}

function autoSaveSharedEnv() {
  if (sharedEnvSaveTimer) clearTimeout(sharedEnvSaveTimer);
  sharedEnvSaveTimer = setTimeout(function () {
    var envrc = buildSharedEnvString();
    if (ctx.ws && ctx.connected) {
      ctx.ws.send(JSON.stringify({ type: "set_shared_env", envrc: envrc }));
      // "Saved" or the reason it was refused is shown when the server answers.
      var saveStatus = document.getElementById("ps-shared-env-save-status");
      if (saveStatus) saveStatus.textContent = "Saving...";
    }
  }, 800);
}

// ===== Update from external events =====
export function updateProjectSettingsIcon(icon) {
  if (currentProject) currentProject.icon = icon;
  updateIconPreview(icon);
}

export function updateProjectSettingsName(name) {
  if (currentProject) currentProject.name = name;
  var nameEl = document.getElementById("ps-project-name");
  if (nameEl) nameEl.textContent = name || "-";
  var navTitle = document.getElementById("ps-nav-title");
  if (navTitle) navTitle.textContent = name || "-";
}

export function handleProjectOwnerChanged(msg) {
  if (showsPageProject()) {
    if (currentProject) currentProject.projectOwnerId = msg.ownerId;
    var ownerNameEl = document.getElementById("ps-owner-name");
    if (ownerNameEl) ownerNameEl.textContent = msg.ownerName || msg.ownerId || "Not set";
  }
  showToast("Project ownership transferred to " + (msg.ownerName || "new owner"));
}

// ===== Clagentic: Lite section =====

/**
 * Show or hide the Lite nav entry and section based on whether Lite is installed.
 * Called from app.js when the /info response is received.
 */
export function updateLiteVisibility(liteInstalled) {
  var navItem = document.getElementById("ps-nav-lite");
  var section = document.getElementById("ps-section-lite");
  if (navItem) navItem.classList.toggle("hidden", !liteInstalled);
  if (section) section.classList.toggle("hidden", !liteInstalled);
}

function loadLiteSection() {
  // Blank and without controls until this project's answer arrives.
  setText("ps-lite-status-text", "-");
  setText("ps-lite-error", "");
  ["ps-lite-enroll-btn", "ps-lite-unenroll-btn"].forEach(function (id) {
    var btn = document.getElementById(id);
    if (btn) btn.classList.add("hidden");
  });
  psSendOrTell({ type: "get_lite_project_status" });
}

export function handleLiteProjectStatus(msg) {
  if (msg.slug !== currentSlug) return;
  var statusEl = document.getElementById("ps-lite-status-text");
  var enrollBtn = document.getElementById("ps-lite-enroll-btn");
  var unenrollBtn = document.getElementById("ps-lite-unenroll-btn");
  var errorEl = document.getElementById("ps-lite-error");

  if (statusEl) statusEl.textContent = msg.enrolled ? "Enrolled" : "Not enrolled";
  if (enrollBtn) enrollBtn.classList.toggle("hidden", !!msg.enrolled);
  if (unenrollBtn) unenrollBtn.classList.toggle("hidden", !msg.enrolled);
  if (errorEl) errorEl.textContent = "";
}

function liteFailed(action, msg) {
  if (msg.ok) return;
  var here = msg.slug === currentSlug;
  if (here) setText("ps-lite-error", msg.error || action + " failed");
  showToast("Lite " + action.toLowerCase() + " failed" + (here ? "" : " for " + nameOf(msg.slug)) + ": " + (msg.error || "unknown error"));
}

export function handleLiteEnrollResult(msg) {
  if (msg.confirm) return askToEnroll(msg);
  liteFailed("Enroll", msg);
}

// The server has something to say before it starts: nothing runs until a yes.
function askToEnroll(msg) {
  askBeforeTaking(msg.confirm + " Enroll " + nameOf(msg.slug) + "?", "Enroll", function () {
    psSendOrTell({ type: "lite_enroll_project", confirmed: true }, msg.slug);
  });
}

export function handleLiteUnenrollResult(msg) {
  liteFailed("Unenroll", msg);
}

export function initLiteButtons() {
  var enrollBtn = document.getElementById("ps-lite-enroll-btn");
  var unenrollBtn = document.getElementById("ps-lite-unenroll-btn");

  if (enrollBtn) {
    enrollBtn.addEventListener("click", function () {
      psSendOrTell({ type: "lite_enroll_project" });
    });
  }

  if (unenrollBtn) {
    unenrollBtn.addEventListener("click", function () {
      psSendOrTell({ type: "lite_unenroll_project" });
    });
  }
}

// A refusal names the message it refuses, and is that message's failed answer.
function refusedEnvSave(slug, error) { handleProjectEnvSaved({ slug: slug, ok: false, error: error }); }
function refusedLite(slug, error) { if (slug === currentSlug) setText("ps-lite-error", error); }
var REFUSED = {
  get_project_env: function (slug, error) { if (slug === currentSlug) setText("ps-env-save-status", "Error: " + error); },
  set_project_env: refusedEnvSave,
  get_lite_project_status: refusedLite,
  lite_enroll_project: function (slug, error) { handleLiteEnrollResult({ slug: slug, ok: false, error: error }); },
  lite_unenroll_project: function (slug, error) { handleLiteUnenrollResult({ slug: slug, ok: false, error: error }); },
};

registerHandlers({
  error: function (msg) {
    var refused = msg.refused;
    if (refused && Object.prototype.hasOwnProperty.call(REFUSED, refused.type)) REFUSED[refused.type](refused.slug, msg.text);
  },
});
