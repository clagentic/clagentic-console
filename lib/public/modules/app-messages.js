// app-messages.js - WebSocket message router
// Extracted from app.js (PR-23)
//
// lr-4e49 Part 2: this file used to be a single 185-case switch — every new
// message type had to edit it, making it a permanent merge hotspot. It is
// now a thin handler registry: `handlers[type]` maps a message type to an
// array of handler functions, populated either by the core registration
// call at the bottom of this file (message types with no better single
// owner, or with more than one consumer module already imported together
// here) or by a domain module calling registerHandlers() itself at its own
// module load time (see filebrowser.js, server-settings.js,
// app-history-replay.js). processMessage() looks up the array for
// msg.type and invokes each handler in registration order — this preserves
// the exact per-type call order the original switch cases had (e.g.
// process_stats: updateStatusPanel() before updateSettingsStats()).
//
// Ordering risk (called out in the split task): history_meta/prepend/done
// drive sticky-bottom scroll arming across a whole replay batch — the
// riskiest sequencing in this file. That block is extracted verbatim to
// app-history-replay.js; see the module comment there for why it stays
// self-contained and doesn't change call order.

import { store } from './store.js';
import { getWs, heard, wasRefused } from './ws-ref.js';
import { registerHandlers as registerMessageHandlers, dispatchMessage } from './message-registry.js';

// --- Leaf module imports ---
import { showToast } from './utils.js';
import { showOverlay } from './overlay.js';
import { refreshIcons, iconHtml } from './icons.js';
import { updatePageTitle } from './sidebar.js';
import { syncKeepAliveButton } from './keep-alive.js';
import { renderSessionList, updateSessionPresence, populateCliSessionList, handleSearchResults, updateSessionBadge } from './sidebar-sessions.js';
import { updateDmBadge, renderSidebarPresence, setMentionActive } from './sidebar-users.js';
import { refreshMobileChatSheet } from './sidebar-mobile.js';
import { handlePaletteSessionSwitch, setPaletteVersion } from './command-palette.js';
import { handleAgentsList, handleAgentFavoriteToggled } from './agent-picker.js';
import { handleProjectAgentsList, requestProjectAgents } from './at-agents.js';
import { handleFindInSessionResults } from './session-search.js';
import { handleInputSync, autoResize, resetAutoResize } from './input.js';
import { identifyDrafts, keepDraft, nameDraft, restoreDraft, ownDraft, discardDraft, takeLostAttachments, isPageLeaving } from './composer-drafts.js';
import { compactingFromSessionList } from './compaction-state.js';
import { startThinking, appendThinking, stopThinking, resetThinkingGroup, createToolItem, updateToolExecuting, updateToolResult, markAllToolsDone, closeToolGroup, removeToolFromGroup, resetToolState, getTools, getPlanContent, setPlanContent, renderPlanBanner, renderPlanCard, getTodoTools, handleTodoWrite, handleTaskCreate, handleTaskUpdate, applyDeadSessionTodoCompaction, isPlanFilePath, enableMainInput, addTurnMeta, applyPromptMessage, hasPendingPrompts, noteReportedSubagent } from './tools.js';
import { updateSubagentActivity, addSubagentToolEntry, markSubagentDone, initSubagentStop, updateSubagentProgress, updateSubagentTaskStatus } from './subagents.js';
import { showDoneNotification, playDoneSound, isNotifAlertEnabled, isNotifSoundEnabled } from './notifications.js';
import { handleNotificationPrefs, isSurfaceWanted } from './notification-prefs.js';
import { handleFsRead, refreshIfOpen } from './filebrowser.js';
import { refreshProjectSettingsModels, handleProjectEnv, handleProjectEnvSaved, handleProjectSharedEnv, handleProjectSharedEnvSaved, handleProjectOwnerChanged, updateLiteVisibility, handleLiteProjectStatus, handleLiteEnrollResult, handleLiteUnenrollResult } from './project-settings.js';
import { updateSettingsModels, updateSettingsStats, updateDaemonConfig, handleSharedEnv, handleSharedEnvSaved, updateSsLiteVisibility } from './server-settings.js';
import { offerCertificateGuide } from './playbook.js';
import { handleRenameCustomIconResult } from './custom-icons-settings.js';
import { handlePermissionSettings, handlePermissionModeApplied } from './permission-settings.js';
import { handlePromptExpirySettings } from './prompt-expiry-controls.js';
import {
  handlePromptRemindersResult, handlePromptRemindersChanged,
  handleOutboundRetentionResult, handleOutboundRetentionChanged,
} from './reminder-retention-controls.js';
import { handleShellResult, handleUserShellSettings, handleSessionShown, handleHistoryReplayed, handleMessageDelivered, handleQueuedMessageCancelled, handleQueuedMessageTracked, handleQueuedMessageSendNow } from './user-shell.js';
import { handleSessionUnowned, handleSessionHasOwner, handleTakeoverRefused, handleTakeoverSessionShown, handleTakeoverTurnEnded } from './session-takeover.js';
import { handleTermList, handleTermCreated, sendTerminalCommand, markLoginTerminal, handleTermOutput, handleTermResized, handleTermExited, handleTermClosed, handleTermError } from './terminal.js';
import { consumePendingTerm } from './pending-term-request.js';
import { updateTerminalList,handleContextSourcesState } from './context-sources.js';
import { handleNotesList, handleNoteCreated, handleNoteUpdated, handleNoteDeleted } from './sticky-notes.js';
import { handleSkillInstalled, handleSkillUninstalled } from './skills.js';
import { applyVendorRegistry, defaultVendorId } from './vendor-registry.js';
import { vendorStateForSwitch, sessionVendorMap, isForeignModelInfo } from './session-vendor-state.js';
import { showRewindModal, onRewindComplete, setRewindMode, onRewindError, clearPendingRewindUuid, addRewindButton, sessionOwnerMap } from './rewind.js';
import { checkAdminAccess } from './admin.js';
import { showImageModal, sendExtensionCommand, handleMcpToolCallMessage } from './app-misc.js';
import { handleMcpServersState } from './mcp-ui.js';
import { handleLoopRegistryUpdated, handleLoopRerunStarted, handleScheduleRunStarted, handleScheduleRunFinished, handleLoopScheduled, isSchedulerOpen, enterCraftingMode, exitCraftingMode, handleLoopRegistryFiles } from './scheduler.js';

// --- App module imports ---
import { injectedFromMessage } from './injected-label.js';
import { scrollToBottom, addToMessages, addUserMessage, addSystemMessage, appendDelta, finalizeAssistantBlock, addConflictMessage, addContextOverflowMessage, showSuggestionChips } from './app-rendering.js';
import { startUrgentBlink, stopUrgentBlink, blinkSessionDot, updateCrossProjectBlink, reconcileActivityFooter } from './app-favicon.js';
import { observeBuildInfo } from './app-connection.js';
import { getModelEffortLevels, accumulateUsage, setSessionUsage, updateUsagePanel, accumulateContext, applyLiveContext, updateContextPanel, renderCtxPopover, updateStatusPanel } from './app-panels.js';
import { updateProjectList, resetClientState, showUpdateAvailable, handleRemoveProjectCheckResult, handleRemoveProjectResult, handleBrowseDirResult, handleAddProjectResult, handleCloneProgress, projectTitle } from './app-projects.js';
import { showFileAccess } from './file-access-notice.js';
import { updateHistorySentinel, prependOlderHistory } from './app-header.js';
import { setSessionActor } from './session-actor.js';
import { hideHomeHub, handleHubSchedules, handleHubRecentSessions } from './app-home-hub.js';
import { openDm, enterDmMode, exitDmMode, appendDmMessage, showDmTypingIndicator } from './app-dm.js';
import { failScheduledRequests, completeScheduledRequest } from './scheduled-outbox.js';
import { handleRateLimitEvent, updateRateLimitUsage, applyScheduledInputList, handleFastModeState, restoreRateLimitStateForSession, forgetSessionRateLimitState } from './app-rate-limit.js';
import { handleRemoteCursorMove, handleRemoteCursorLeave, handleRemoteSelection, clearRemoteCursors } from './app-cursors.js';
import { handlePersonSettingMessage } from './person-setting.js';
import { showLoopBanner, updateLoopBanner, updateLoopInputVisibility, updateLoopPendingBanner, showRalphApprovalBar, updateRalphApprovalStatus, openRalphPreviewModal, showExecModal, updateExecModalStatus } from './app-loop-ui.js';
import { handleSkillInstallWs } from './app-skills-install.js';
import { handleScheduleFormAsked, handleScheduleFormResent, handleScheduleFormResult } from './scheduler-config.js';
import { handleWizardResult } from './app-loop-wizard.js';
import { showLoopTextConfirm } from './loop-text-confirm.js';
import { handleSessionGrants } from './session-grants.js';
import { handleBackgroundTasks, resetBackgroundTasks } from './background-tasks-panel.js';
import { handleSessionMcpState, handleSessionExtensibilityState, resetSessionRuntime } from './session-runtime-panel.js';
import { handleSubagentList, handleSubagentTranscript } from './subagent-view.js';
import { handleActivitySnapshot, handleActivityChanged } from './activity-feed-store.js';
import { handleMentionStart, handleMentionActivity, handleMentionStream, handleMentionDone, handleMentionError, renderMentionUser, renderMentionResponse, renderUserMention } from './mention.js';
import { handleTeamState, handleTeamMemberUpdate, handleTeamTaskUpdate, handleTeamMessage as handleTeamMsg, handleTeamGone } from './team-panel.js';
import { handleTeamTraffic, handleTeamTrafficChanged } from './agent-messages.js';
import { handleAgentRoster, handleAgentRosterChanged, handleAgentAvatarSetResult } from './agent-roster.js';
import { addDiagnostic, retractDiagnostics } from './diagnostics.js';
import { settleBuildUpdateRequest } from './build-offer.js';
import { handleHistoryMeta, handleHistoryDone } from './app-history-replay.js';
import { setCurrentHistoryIndex } from './message-window.js';
import { shouldApplyActivityEdge } from './activity-latch.js';
import { deriveSessionListProcessing } from './activity-state.js';

// --- DOM refs (cached once, stable for page lifetime) ---
var messagesEl = document.getElementById("messages");
var headerTitleEl = document.getElementById("header-title");
var inputEl = document.getElementById("input");
var connectOverlay = document.getElementById("connect-overlay");

// --- Handler registry ---
// The registry itself lives in message-registry.js, a leaf module, so domain
// modules register into it without importing this router (no import cycle, and
// no dependence on module evaluation order). registerHandlers stays exported
// here as the same function for callers that already import it from this file.
export function registerHandlers(map) {
  registerMessageHandlers(map);
}

export function processMessage(msg) {
  // A page that is loading itself anew takes nothing in.
  if (isPageLeaving()) return;
  // Preserve original timestamp from history replay
  store.set({ currentMsgTs: msg._ts || null });

  // A node this message adds is filed under the history entry it came from, so
  // the message window can page it back in after evicting it.
  setCurrentHistoryIndex(msg._hidx);
  try {
    dispatchMessage(msg);
  } finally {
    setCurrentHistoryIndex(null);
  }
}

// The urgent "Input needed" alert is on exactly while some prompt, of any
// kind, still awaits the operator. It is derived from every prompt's state,
// never from the message that arrived last: settling one of two open prompts
// must leave the alert on for the other, and a turn ending must not hide a
// sub-agent prompt that outlives the turn.
function syncUrgentBlink() {
  if (hasPendingPrompts()) startUrgentBlink();
  else stopUrgentBlink();
}

// Every operator-prompt message, of every kind and in either the current or
// an older recorded shape, renders through one path (tools.js -> prompts.js).
function handlePromptMessage(msg) {
  if (applyPromptMessage(msg)) syncUrgentBlink();
}

// --- Core handlers ---
// Message types with no single better-fit domain module, or whose original
// case body already called into more than one module and needs both
// imports together (process_stats, shared_env_result, set_shared_env_result,
// daemon_config). See filebrowser.js / server-settings.js /
// app-history-replay.js for the handlers those modules register themselves.
registerHandlers({
  history_meta: function (msg) {
    handleHistoryMeta(msg, updateHistorySentinel);
  },

  history_prepend: function (msg) {
    prependOlderHistory(msg.items, msg.meta);
  },

  history_done: function (msg) {
    handleHistoryDone(msg);
    handleHistoryReplayed();
    // Said here so that the line stands under the history.
    if (takeLostAttachments()) addSystemMessage("The pictures or files attached to this text were not kept. Attach them again.", false);
  },

  info: function (msg) {
    if (msg.text && !msg.project && !msg.cwd) {
      addSystemMessage(msg.text, false);
      return;
    }
    store.set({ projectName: msg.project || msg.cwd });
    if (msg.cwd) store.set({ cwd: msg.cwd });
    if (msg.slug) store.set({ currentSlug: msg.slug });
    if (msg.userId !== undefined) identifyDrafts(msg);
    try { var _is = store.snap(); localStorage.setItem("clagentic-project-name-" + (_is.currentSlug || "default"), _is.projectName); } catch (e) {}
    headerTitleEl.textContent = store.get('projectName');
    var tbProjectName = document.getElementById("title-bar-project-name");
    if (tbProjectName) tbProjectName.textContent = msg.title || store.get('projectName');
    updatePageTitle();
    observeBuildInfo(msg);
    if (msg.version) {
      setPaletteVersion(msg.version);
      var serverVersionEl = document.getElementById("settings-server-version");
      if (serverVersionEl) serverVersionEl.textContent = msg.version;
    }
    if (msg.projectOwnerId !== undefined) store.set({ currentProjectOwnerId: msg.projectOwnerId });
    if (msg.ownerLocked !== undefined) store.set({ ownerLocked: !!msg.ownerLocked });
    if (msg.osUsers !== undefined) store.set({ isOsUsers: !!msg.osUsers });
    if (msg.lanHost) window.__lanHost = msg.lanHost;
    if (msg.hasCaCert) offerCertificateGuide();
    updateProjectList(msg);
    if (msg.liteInstalled !== undefined) {
      updateLiteVisibility(!!msg.liteInstalled);
      updateSsLiteVisibility(!!msg.liteInstalled);
    }
  },

  update_available: function (msg) {
    // The settings button is for the admin who asked; the banner and the push
    // reach admins through the notification core (update_available).
    checkAdminAccess().then(function (isAdmin) {
      if (!isAdmin) return;
      showUpdateAvailable(msg);
    });
  },

  up_to_date: function (msg) {
    var utdBtn = document.getElementById("settings-update-check");
    if (utdBtn) {
      utdBtn.innerHTML = "";
      var utdIcon = document.createElement("i");
      utdIcon.setAttribute("data-lucide", "check");
      utdBtn.appendChild(utdIcon);
      utdBtn.appendChild(document.createTextNode(" Up to date (v" + msg.version + ")"));
      utdBtn.disabled = true;
      refreshIcons();
      setTimeout(function () {
        utdBtn.innerHTML = "";
        var rwIcon = document.createElement("i");
        rwIcon.setAttribute("data-lucide", "refresh-cw");
        utdBtn.appendChild(rwIcon);
        utdBtn.appendChild(document.createTextNode(" Check for updates"));
        utdBtn.disabled = false;
        utdBtn.classList.remove("settings-btn-update-available");
        refreshIcons();
      }, 3000);
    }
  },

  update_started: function (msg) {
    var updNowBtn = document.getElementById("update-now");
    if (updNowBtn) {
      updNowBtn.innerHTML = '<i data-lucide="loader"></i> Updating...';
      updNowBtn.disabled = true;
      refreshIcons();
      var spinIcon = updNowBtn.querySelector(".lucide");
      if (spinIcon) spinIcon.classList.add("icon-spin-inline");
    }
    // Block the entire screen with the connect overlay
    connectOverlay.classList.remove("hidden");
  },

  update_failed: function (msg) {
    connectOverlay.classList.add("hidden");
    document.querySelectorAll("#update-now, .notif-banner-update-now").forEach(function (btn) {
      if (btn.textContent.indexOf("Updating...") === -1) return;
      btn.textContent = "Update now";
      btn.disabled = false;
    });
    // Stays until closed: it says what the person has to do.
    var text = document.createElement("div");
    text.className = "overlay-text";
    text.textContent = msg.error;
    showOverlay({ kind: "toast", severity: "error", content: text });
  },

  slash_commands: function (msg) {
    // Backward compat: server sends {name,desc,type}[] since lr-1c7f;
    // older server versions may still send string[].
    // What the agent reports is kept whole, built-ins included: the palette
    // prefers it to the console's fallback list (slash-palette.js).
    var enriched = (msg.commands || []).map(function (cmd) {
      if (typeof cmd === "string") return { name: cmd, desc: "", type: "skill" };
      return cmd;
    });
    store.set({ slashCommands: enriched });
  },

  model_info: function (msg) {
    // Drop stale model_info from a vendor that doesn't match the active
    // session's vendor. On high-latency connections, the server's default-
    // adapter model_info can arrive after session_switched has already
    // bound the session to a different vendor. Applying it would replace
    // currentModels with the wrong vendor's list and trigger app-panels
    // to request models for the "wrong" vendor, which feeds back into a
    // ping-pong loop of vendor flapping. See issue #336.
    // A model_info that names its session is also that session's alone: it must
    // not set the vendor or models of a browser on another session.
    if (isForeignModelInfo(msg, {
      currentVendor: store.get('currentVendor'),
      activeSessionId: store.get('activeSessionId'),
    })) return;

    var _modelVal = msg.model;
    if (_modelVal && typeof _modelVal === "object") _modelVal = _modelVal.value || _modelVal.displayName || "";
    var _miUpdate = { currentModels: msg.models || [] };
    if (Object.prototype.hasOwnProperty.call(msg, "model")) {
      if (store.get('vendorSelectionLocked') && store.get('currentModel')) {
        // Keep the user's existing selection; only update models list
      } else {
        _miUpdate.currentModel = _modelVal || "";
      }
    } else {
      _miUpdate.currentModel = store.get('currentModel');
    }
    if (msg.vendor && !store.get('vendorSelectionLocked')) _miUpdate.currentVendor = msg.vendor;
    if (msg.availableVendors) _miUpdate.availableVendors = msg.availableVendors;
    store.set(_miUpdate);
    updateSettingsModels(_modelVal, msg.models || []);
    refreshProjectSettingsModels();
  },

  vendor_registry: function (msg) {
    applyVendorRegistry(msg);
  },

  permission_settings: handlePermissionSettings,
  prompt_expiry_settings: handlePromptExpirySettings,
  set_prompt_reminders_result: handlePromptRemindersResult,
  prompt_reminders_changed: handlePromptRemindersChanged,
  set_outbound_retention_days_result: handleOutboundRetentionResult,
  outbound_retention_changed: handleOutboundRetentionChanged,
  shell_result: handleShellResult,
  message_delivered: handleMessageDelivered,
  queued_message_cancelled: handleQueuedMessageCancelled,
  queued_message_tracked: handleQueuedMessageTracked,
  queued_message_send_now: handleQueuedMessageSendNow,
  session_unowned: handleSessionUnowned,
  session_has_owner: handleSessionHasOwner,
  session_takeover_refused: handleTakeoverRefused,
  user_shell_settings: handleUserShellSettings,
  permission_mode_applied: handlePermissionModeApplied,

  config_state: function (msg) {
    var _cs = {};
    if (msg.model) _cs.currentModel = msg.model;
    if ("mode" in msg) Object.assign(_cs, { currentMode: msg.mode, currentModeChosen: msg.modeChosen });
    if (msg.unavailableModes && typeof msg.unavailableModes === "object") _cs.currentUnavailableModes = msg.unavailableModes;
    if (msg.effort) _cs.currentEffort = msg.effort;
    if (msg.betas) _cs.currentBetas = msg.betas;
    if (msg.thinking) _cs.currentThinking = msg.thinking;
    if (msg.thinkingBudget) _cs.currentThinkingBudget = msg.thinkingBudget;
    store.set(_cs);
    // Validate effort against current model's supported levels
    var _csRead = store.snap();
    if (_csRead.currentModels.length > 0) {
      var levels = getModelEffortLevels();
      var effortValid = false;
      for (var ei = 0; ei < levels.length; ei++) {
        if (levels[ei] === _csRead.currentEffort) { effortValid = true; break; }
      }
      if (!effortValid) store.set({ currentEffort: "medium" });
    }
  },

  saved_defaults: function (msg) {
    store.set({ savedDefaults: { server: msg.server || {}, project: msg.project || {} } });
    // An open Settings page redraws its default pickers from what it was just told.
    updateSettingsModels(store.get('currentModel'), store.get('currentModels'));
    refreshProjectSettingsModels();
  },

  codex_config: function (msg) {
    store.set({
      codexApproval: msg.approval,
      codexSandbox: msg.sandbox,
      codexWebSearch: msg.webSearch,
    });
  },

  client_count: function (msg) {
    // Sidebar presence: current project's online users
    if (msg.users) {
      renderSidebarPresence(msg.users);
    }
    // Non-multi-user mode: simple count in topbar
    if (!msg.users) {
      var countEl = document.getElementById("client-count");
      var countTextEl = document.getElementById("client-count-text");
      if (countEl && countTextEl) {
        if (msg.count > 1) {
          countTextEl.textContent = msg.count + " connected";
          countEl.classList.remove("hidden");
        } else {
          countEl.classList.add("hidden");
        }
      }
    }
  },

  toast: function (msg) {
    showToast(msg.message, msg.level, msg.detail);
  },

  skill_installed: function (msg) {
    handleSkillInstalled(msg);
    if (msg.success) { var _kis = Object.assign({}, store.get('knownInstalledSkills')); _kis[msg.skill] = true; store.set({ knownInstalledSkills: _kis }); }
    handleSkillInstallWs(msg);
  },

  skill_uninstalled: function (msg) {
    handleSkillUninstalled(msg);
    if (msg.success) { var _kis2 = Object.assign({}, store.get('knownInstalledSkills')); delete _kis2[msg.skill]; store.set({ knownInstalledSkills: _kis2 }); }
  },

  loop_registry_updated: handleLoopRegistryUpdated,
  loop_rerun_started: handleLoopRerunStarted,
  schedule_run_started: handleScheduleRunStarted,
  schedule_run_finished: handleScheduleRunFinished,
  loop_scheduled: handleLoopScheduled,

  schedule_move_result: function (msg) {
    if (msg.ok) {
      showToast("Task moved", "success");
    } else {
      showToast(msg.error || "Failed to move task", "error");
    }
  },

  remove_project_check_result: handleRemoveProjectCheckResult,
  hub_schedules: handleHubSchedules,
  hub_recent_sessions: handleHubRecentSessions,

  input_sync: function (msg) {
    if (!store.get('dmMode')) handleInputSync(msg.text);
  },

  session_deleted: function (msg) {
    // lr-0827ba (review follow-up): a session was actually deleted (not
    // merely switched away from) — prune its per-session rate-limit /
    // scheduled-message arming state, canceling any background reset
    // timer, instead of leaking it forever. session_list alone never
    // told the client WHICH id(s) disappeared, so nothing could target
    // this cleanup before this message existed.
    (msg.ids || []).forEach(function (deletedId) {
      forgetSessionRateLimitState(deletedId);
    });
  },

  my_permissions: function (msg) {
    store.set({ permissions: msg.permissions, importRefusal: msg.importRefusal || "" });
  },

  session_list: function (msg) {
    renderSessionList(msg.sessions || []);
    // What the header falls back to when the page holds no vendor of its own.
    store.set({ sessionVendors: sessionVendorMap(msg.sessions), sessionOwners: sessionOwnerMap(msg.sessions) });
    syncKeepAliveButton(msg.sessions || []);
    handlePaletteSessionSwitch();
    // lr-5edd64: 'processing' (the transcript footer's field) is now a pure
    // PROJECTION of server-authoritative per-session state — nothing writes
    // it independently anymore (see activity-latch.js's header comment for
    // what this replaced). session_list already carries per-session
    // isProcessing to EVERY client regardless of which session that client
    // has focused (lib/sessions.js broadcastSessionList/mapSessionForClient
    // is not scoped by ws._clagenticActiveSession the way status/done/
    // auth_required sends are) — this is what makes re-deriving here, on
    // every list broadcast, correct for a session whose activity edge this
    // client's own WS connection never received (lr-5edd64 comment
    // #3, candidate 1: the server-side ws._clagenticActiveSession send filter,
    // not the client-side latch, was dropping the edge before it ever
    // arrived). The other query/snapshot half of the projection is
    // session_switched (below), covering reconnect/switch/hydration.
    // Bounded to the entry matching activeSessionId; store.set() and the
    // footer's own subscriber both already no-op on an unchanged value
    // (lr-9bcd7b's changed-flag bounding), so this cannot introduce a
    // spurious render on every roster broadcast.
    //
    // { ignoreUnread: true } (review finding 2, lr-5edd64 8th recurrence):
    // the transcript footer is a "a turn is running" indicator, not an
    // unread-alert surface — it has no unread badge affordance of its own,
    // unlike the sidebar/hub dots this same sessionActivity() call also
    // drives. Without this, sessionActivity()'s alert>processing precedence
    // (activity-state.js's LOCKED rule) makes .active true whenever
    // unread>0 REGARDLESS of isProcessing, so a session with isProcessing
    // false and unread>0 pins the footer on with no turn running — the
    // exact "processing dot when idle" symptom this task's operator
    // report described. session_switched's own projection (below) reads
    // sessionIsProcessing directly, which is already immune to this
    // conflation; this call site now matches it. This narrows
    // activity-state.js's documented ignoreUnread contract ("session-level
    // dots never set this" — see its header) for this ONE session-level
    // consumer, since the footer is a processing indicator, not a dot with
    // its own alert affordance; see that header comment for the updated
    // contract.
    // Derivation itself lives in activity-state.js's deriveSessionListProcessing
    // (extracted, not inlined here) specifically so a test can import and
    // exercise this exact production logic directly — app-messages.js is
    // not importable under plain Node (see that function's own doc comment
    // for why), so leaving this inline would leave only a hand-copied
    // reimplementation testable, not the shipped code.
    var _compaction = compactingFromSessionList(msg.sessions || [], store.get('activeSessionId'));
    if (_compaction.found) store.set({ sessionCompacting: _compaction.compacting });
    var _projection = deriveSessionListProcessing(msg.sessions || [], store.get('activeSessionId'));
    if (_projection.found) {
      store.set({ processing: _projection.active });
      // lr-5edd64 (9th recurrence): reconcile the footer's DOM ref
      // unconditionally, not only when store.set() actually changed the
      // value — see app-favicon.js's reconcileActivityFooter() doc for why
      // an unchanged-but-still-true value can otherwise leave a ref nulled
      // by resetClientState() permanently unrepaired.
      reconcileActivityFooter();
    }
    // Drain pending hub cross-project session switch (set by handleHubRecentSessions
    // when switching to a session in a different project). Fires here because
    // session_list is the first reliable post-connect message that guarantees
    // the WS is open and the session roster is populated.
    try {
      var _pendingHubSess = sessionStorage.getItem("pending-hub-session");
      if (_pendingHubSess) {
        sessionStorage.removeItem("pending-hub-session");
        var _phWs = getWs();
        if (_phWs && _phWs.readyState === 1) {
          _phWs.send(JSON.stringify({ type: "switch_session", id: parseInt(_pendingHubSess, 10) }));
        }
      }
    } catch (e) {}
  },

  agents_list: handleAgentsList,
  agent_favorite_toggled: handleAgentFavoriteToggled,
  project_agents_list: handleProjectAgentsList,

  session_presence: function (msg) {
    updateSessionPresence(msg.presence || {});
  },

  cursor_move: handleRemoteCursorMove,
  cursor_leave: handleRemoteCursorLeave,
  text_select: handleRemoteSelection,

  session_io: function (msg) {
    blinkSessionDot(msg.id);
  },

  session_unread: function (msg) {
    updateSessionBadge(msg.id, msg.count);
  },

  search_results: handleSearchResults,

  search_content_results: function (msg) {
    if (msg.source === "find_in_session") {
      handleFindInSessionResults(msg);
    }
  },

  cli_session_list: function (msg) {
    populateCliSessionList(msg.sessions || []);
  },

  session_identity: function (msg) {
    if (msg.id === store.get('activeSessionId')) setSessionActor(msg.actor);
  },

  session_switched: function (msg) {
    // Prefetch project agents so the @ menu is ready without a round-trip
    // the first time the user types @. Best-effort; at-agents.js handles
    // an empty list gracefully.
    requestProjectAgents();
    // A redraw is the session on screen sent anew, to a person who did not ask
    // for it: the home view, what is attached and the focus stay as they are.
    if (!msg.redraw) hideHomeHub();
    // Clear any stale replay indicator from a prior interrupted switch
    var replayLoadingEl = document.getElementById("replay-loading");
    if (replayLoadingEl) replayLoadingEl.classList.add("hidden");
    // Put away the outgoing session's draft. A redraw leaves it: it answers nothing
    // this page asked for.
    var _prev = store.snap(), _prevSid = _prev.activeSessionId, _own = ownDraft(), _carry = wasRefused() && _prevSid !== msg.id && !(_own && inputEl.value.includes(_own));
    if (!msg.redraw) { if (_carry) discardDraft(); else keepDraft(); }
    // Reconcile the footer's edge-latch field from the server-authoritative
    // snapshot on every session switch/hydration, not only
    // sessionIsProcessing. 'processing' (the field app-favicon.js's
    // initActivityFooter subscribes to) was a pure client-local edge latch
    // with no reconciliation path — missing a single 1->0 done edge (e.g. a
    // cross-session race, see the session-scoping fix in the status/done/
    // auth_required handlers below) left it stuck true forever.
    // session_switched now always carries msg.isProcessing
    // (project-connection.js's hydration path previously omitted it —
    // sessions.js's own switchSession() send already had it).
    store.set({ sessionCompacting: !!msg.compacting, activeSessionId: msg.id, cliSessionId: msg.cliSessionId || null, vendorCapabilities: msg.capabilities || {}, forkRefusal: msg.forkRefusal || "", sessionIsProcessing: !!msg.isProcessing, currentMode: msg.mode || null, currentModeChosen: !!msg.modeChosen });
    // The next session's actor, if it has one, comes in its own message.
    setSessionActor(null);
    if (!msg.redraw) heard(msg.id);
    var putBackHeld = handleTakeoverSessionShown(msg);
    // NOTE: the 'processing' projection itself is applied further down,
    // AFTER resetClientState() (review finding 1, lr-5edd64 8th
    // recurrence) — see the comment down there for why the ordering
    // matters. Do not move this store.set({ processing: ... }) back up
    // here without re-reading that comment.
    // Sessions with history have their vendor structurally bound to the session
    // and locked, so a late-arriving default-adapter model_info can't flip the
    // UI back (issue #336). A brand-new session without a vendor keeps the
    // visitor's own pre-message choice (carried across the reset below), else
    // nothing is imposed (null). A vendor the server could not read shows none.
    var _boundVendor = vendorStateForSwitch(msg, {
      currentVendor: store.get('currentVendor'),
      vendorSelectionLocked: store.get('vendorSelectionLocked'),
      sameSession: _prevSid === msg.id,
    }, defaultVendorId());
    if (_boundVendor) store.set(_boundVendor);
    // Show vendor toggle only for new sessions (no history).
    // Agent sessions are Claude Code-only — hide the toggle entirely so
    // the user cannot switch an agent session to Codex (which has no
    // equivalent agent identity API and would silently drop the persona).
    var _vtw = document.getElementById("vendor-toggle-wrap");
    if (_vtw) {
      if (msg.agentName) {
        _vtw.classList.add("hidden");
      } else if (msg.hasHistory) {
        _vtw.classList.remove("hidden"); _vtw.classList.add("locked");
      } else {
        _vtw.classList.remove("locked"); _vtw.classList.remove("hidden");
      }
    }
    // Session presence is now tracked server-side (user-presence.json)
    clearRemoteCursors();
    if (!putBackHeld && (msg.redraw || !_prevSid || _carry || _prevSid === msg.id && _prev.cliSessionId === store.get('cliSessionId'))) resetClientState(true); else resetClientState();
    // The named agent this session is cast as, for the assistant's header. Set
    // after the reset, which clears it for a project switch.
    store.set({ currentAgentName: msg.agentName || null });
    // The server sends the session's task list right after this message.
    resetBackgroundTasks();
    resetSessionRuntime();
    // The vendor settled above belongs to this session, but the reset wipes it
    // (it is also the project-switch reset): apply it again, or the header
    // falls back to a default vendor and a model_info for another session can
    // set it.
    if (_boundVendor) store.set(_boundVendor);
    // Re-derive 'processing' from sessionIsProcessing (set above), NOT from
    // a second raw msg.isProcessing read — this file's CI invariant test
    // locks .isProcessing reads to exactly the one documented site above,
    // so every switch/reconnect/hydration re-derives 'processing' from that
    // already-read, already-reconciled value instead of trusting whatever
    // the client-local latch happened to be left at.
    //
    // Applied HERE, AFTER resetClientState(), not right after
    // sessionIsProcessing is set above (review finding 1, lr-5edd64 8th
    // recurrence): resetClientState() calls setActivityEl(null), nulling the
    // footer widget's DOM ref, and wipes the transcript DOM outright. Running
    // the projection after the reset means the incoming session's own
    // transcript DOM already exists by the time the footer is (re)rendered.
    //
    // The render call itself is UNCONDITIONAL (lr-5edd64, 9th recurrence —
    // BLOCKING review finding on PR #410 + the trace), not left to
    // initActivityFooter's ['processing'] value-change subscriber: on a
    // true->true session switch (outgoing session processing, incoming
    // session also processing) store.set() below does not change the value,
    // so a value-change subscriber alone would never fire and the ref
    // resetClientState() just nulled would never get repaired — stuck OFF
    // forever, the exact inverse of the stuck-ON failure this redesign
    // exists to close (see finding 1's fix above, which fixed false->true
    // and left true->true broken this same way). reconcileActivityFooter()
    // renders unconditionally from current store.processing instead of
    // depending on a transition firing — see its doc comment in
    // app-favicon.js. This does not defeat lr-9bcd7b's changed-flag
    // bounding on store.set()/the subscriber, which still exists and still
    // suppresses spurious renders on unrelated store updates.
    store.set({ processing: store.get('sessionIsProcessing') });
    reconcileActivityFooter();
    // lr-0827ba: redraw the incoming session's own armed rate-limit /
    // scheduled-message state (arming happens per-session in the
    // background regardless of focus — see rate-limit-state.js) instead
    // of relying on chat-history replay to happen to repaint it.
    restoreRateLimitStateForSession(store.get('activeSessionId'));

    updateLoopInputVisibility(msg.loop);
    // Restore input area visibility (may have been hidden by auth_required)
    var inputAreaSw = document.getElementById("input-area");
    if (inputAreaSw) inputAreaSw.classList.remove("hidden");
    // Restore draft for incoming session. An open direct message keeps the composer.
    if (msg.redraw || store.get('dmMode')) nameDraft(msg.id, msg.cliSessionId);
    else restoreDraft(msg.id, msg.cliSessionId, _prevSid && !_carry ? "" : inputEl.value, _carry || !_prevSid, !putBackHeld);
    // Queued chat of a session left behind, or of a page that was reloaded, comes
    // back to the composer in front of the draft.
    handleSessionShown(inputEl);
    if (putBackHeld) putBackHeld();
    keepDraft();
    // Reset the autoResize line-count cache before the rAF so the skip-
    // guard never freezes the textarea at the outgoing session's height.
    resetAutoResize();
    // Defer autoResize to next frame — avoids a forced synchronous layout
    // read (scrollHeight) immediately after the DOM write (value =).
    requestAnimationFrame(function () { autoResize(); });
    if (!msg.redraw && !("ontouchstart" in window)) {
      inputEl.focus();
    }
  },

  session_id: function (msg) {
    if (store.get('replayingHistory')) return;
    store.set({ cliSessionId: msg.cliSessionId });
    nameDraft(store.get('activeSessionId'), msg.cliSessionId);
  },

  message_uuid: function (msg) {
    var uuidTarget;
    if (msg.messageType === "user") {
      var allUsers = messagesEl.querySelectorAll(".msg-user:not([data-uuid])");
      if (allUsers.length > 0) uuidTarget = allUsers[allUsers.length - 1];
    } else {
      var allAssistants = messagesEl.querySelectorAll(".msg-assistant:not([data-uuid])");
      if (allAssistants.length > 0) uuidTarget = allAssistants[allAssistants.length - 1];
    }
    if (uuidTarget) {
      uuidTarget.dataset.uuid = msg.uuid;
      if (msg.messageType === "user") addRewindButton(uuidTarget);
    }
    store.get('messageUuidMap').push({ uuid: msg.uuid, type: msg.messageType });
  },

  user_message: function (msg) {
    if (msg._internal) return;
    resetThinkingGroup();
    if (msg.planContent) {
      setPlanContent(msg.planContent);
      renderPlanCard(msg.planContent);
      addUserMessage("Execute the following plan. Do NOT re-enter plan mode — just implement it step by step.", msg.images || null, msg.pastes || null, msg.from, msg.fromName);
    } else {
      // Injected input names its sender; it never takes the local user's place.
      addUserMessage(msg.text, msg.images || null, msg.pastes || null, msg.from, msg.fromName, injectedFromMessage(msg), !!msg.sentMidTurn);
    }
  },

  plan_content: function (msg) {
    setPlanContent(msg.content || "");
    renderPlanCard(msg.content || "");
  },

  context_preview: function (msg) {
    // Show a Context Card with tab screenshot between user message and assistant response
    if (msg.tab) {
      var card = document.createElement("div");
      card.className = "context-card";

      // Header
      var header = document.createElement("div");
      header.className = "context-card-header";
      var icon = document.createElement("span");
      icon.className = "context-card-icon";
      icon.innerHTML = iconHtml("globe");
      header.appendChild(icon);
      var label = document.createElement("span");
      label.textContent = "Viewing tab";
      header.appendChild(label);
      card.appendChild(header);

      // Screenshot
      if (msg.tab.screenshotUrl) {
        var img = document.createElement("img");
        img.className = "context-card-screenshot";
        img.src = msg.tab.screenshotUrl;
        img.loading = "lazy";
        img.addEventListener("click", function () { showImageModal(this.src); });
        card.appendChild(img);
      }

      // Meta: title + domain
      var tabTitle = msg.tab.title || "";
      var tabDomain = "";
      try { tabDomain = new URL(msg.tab.url).hostname; } catch (e) {}
      if (tabTitle || tabDomain) {
        var meta = document.createElement("div");
        meta.className = "context-card-meta";
        if (msg.tab.favIconUrl) {
          var fav = document.createElement("img");
          fav.className = "context-card-favicon";
          fav.src = msg.tab.favIconUrl;
          fav.width = 14;
          fav.height = 14;
          fav.onerror = function () { this.style.display = "none"; };
          meta.appendChild(fav);
        }
        var titleEl = document.createElement("span");
        titleEl.className = "context-card-title";
        titleEl.textContent = tabTitle;
        meta.appendChild(titleEl);
        if (tabDomain) {
          var domainEl = document.createElement("span");
          domainEl.className = "context-card-domain";
          domainEl.textContent = tabDomain;
          meta.appendChild(domainEl);
        }
        card.appendChild(meta);
      }

      messagesEl.appendChild(card);
      scrollToBottom();
    }
  },

  status: function (msg) {
    // lr-5edd64: this handler no longer writes 'processing' (the transcript
    // footer's field) — that is now a pure projection derived from
    // session_list/session_switched (see those handlers). Session-scoping
    // still gates the OTHER, non-render side effects below (sessionIsProcessing
    // for dead-session-todo-compaction, and the pre-thinking-dots clear),
    // mirroring the lr-0827ba pattern already used by scheduled_message_*
    // handlers (msg.localId == null || msg.localId === activeSessionId) —
    // a background session's status:"processing" must not touch state
    // scoped to the FOCUSED session. msg.localId is always populated
    // server-side (see sessions.js stampActivityLocalId / project.js
    // sendToSession); a missing localId (e.g. an older server) falls back
    // to applying unconditionally, same as before this fix.
    if (msg.status === "processing") {
      if (shouldApplyActivityEdge(msg.localId, store.get('activeSessionId'))) {
        // Session became live — undo any dead-session todo compaction
        // applied at history_done time.
        store.set({ sessionIsProcessing: true });
        applyDeadSessionTodoCompaction();
      }
    }
  },

  // lr-66c118: setActivity("thinking"/"compacting") re-raise removed here.
  // setActivity collapses to ONE optimistic raise (input.js, on send) — the
  // widget's job is to bridge the gap before the FIRST real server signal
  // arrives; once real streaming UI exists (thinking block, tool items,
  // delta text) that IS the activity indicator, so re-raising the bubble
  // widget mid-turn only risked stacking it on top of the real UI.
  // lr-3af675: the context meter itself no longer needs anything here either
  // — the server re-reads vendor usage on the compacting -> not-compacting
  // transition and pushes a fresh 'context_usage' message (see the 'status'
  // handler in sdk-message-processor.js), which the context_usage handler
  // below already applies to the meter.
  // The sidebar follows the compacting flag on the session list entry; this
  // drives the session view's own state for the span the server reports.
  compacting: function (msg) {
    // History replays recorded events; only the live span, or the session list
    // entry, says whether compaction is running now.
    if (!store.get('replayingHistory')) store.set({ sessionCompacting: !!msg.active });
  },

  thinking_start: function (msg) {
    startThinking();
  },

  thinking_delta: function (msg) {
    if (typeof msg.text === "string") appendThinking(msg.text);
  },

  thinking_stop: function (msg) {
    stopThinking(msg.duration);
  },

  delta: function (msg) {
    if (typeof msg.text !== "string") return;
    stopThinking();
    resetThinkingGroup();
    // lr-66c118: the setActivity clear-call removed here (was gated on
    // hasActiveSubagents() per lr-1317b8 Defect 2 — that gate is now moot,
    // there is nothing left to clear here). setActivity collapses to ONE
    // optimistic raise (input.js); real streaming text arriving is itself
    // the strongest possible "not idle" signal, so there is no risk of a
    // stuck indicator from removing this clear.
    appendDelta(msg.text);
  },

  tool_start: function (msg) {
    stopThinking();
    markAllToolsDone();
    if (msg.name === "EnterPlanMode") {
      renderPlanBanner("enter");
      getTools()[msg.id] = { el: null, name: msg.name, input: null, done: true, hidden: true };
    } else if (msg.name === "ExitPlanMode") {
      if (getPlanContent()) {
        renderPlanCard(getPlanContent());
      }
      renderPlanBanner("exit");
      getTools()[msg.id] = { el: null, name: msg.name, input: null, done: true, hidden: true };
    } else if (msg.name === "ask_user_questions") {
      getTools()[msg.id] = { el: null, name: msg.name, input: null, done: true, hidden: true };
    } else if (getTodoTools()[msg.name]) {
      getTools()[msg.id] = { el: null, name: msg.name, input: null, done: true, hidden: true };
    } else {
      createToolItem(msg.id, msg.name);
    }
  },

  tool_executing: function (msg) {
    if (msg.name === "AskUserQuestion" && msg.input && msg.input.questions) {
      // The question card replaces the tool item; it is the ask_user prompt
      // whose id is this tool call's id.
      var askTool = getTools()[msg.id];
      if (askTool) {
        if (askTool.el) askTool.el.style.display = "none";
        askTool.done = true;
        removeToolFromGroup(msg.id);
      }
      handlePromptMessage(msg);
    } else if (msg.name === "Write" && msg.input && isPlanFilePath(msg.input.file_path)) {
      setPlanContent(msg.input.content || "");
      updateToolExecuting(msg.id, msg.name, msg.input);
    } else if (msg.name === "Edit" && msg.input && isPlanFilePath(msg.input.file_path)) {
      var pc = getPlanContent() || "";
      if (msg.input.old_string && pc.indexOf(msg.input.old_string) !== -1) {
        if (msg.input.replace_all) {
          setPlanContent(pc.split(msg.input.old_string).join(msg.input.new_string || ""));
        } else {
          setPlanContent(pc.replace(msg.input.old_string, msg.input.new_string || ""));
        }
      }
      updateToolExecuting(msg.id, msg.name, msg.input);
    } else if (msg.name === "TodoWrite") {
      handleTodoWrite(msg.input);
    } else if (msg.name === "TaskCreate") {
      handleTaskCreate(msg.input);
    } else if (msg.name === "TaskUpdate") {
      handleTaskUpdate(msg.input);
    } else if (getTodoTools()[msg.name]) {
      // TaskList, TaskGet - silently skip
    } else {
      var t = getTools()[msg.id];
      if (t && t.hidden) return;
      updateToolExecuting(msg.id, msg.name, msg.input);
    }
  },

  tool_result: function (msg) {
    var tr = getTools()[msg.id];
    if (tr && tr.hidden) return; // skip hidden plan tools
    // Always call updateToolResult for Edit (to show diff from input), or when content exists
    if (msg.content != null || msg.images || (tr && tr.name === "Edit" && tr.input && tr.input.old_string)) {
      updateToolResult(msg.id, msg.content || "", msg.is_error || false, msg.images);
    }
    // Refresh file browser if an Edit/Write tool modified the open file
    if (!msg.is_error && tr && (tr.name === "Edit" || tr.name === "Write") && tr.input && tr.input.file_path) {
      refreshIfOpen(tr.input.file_path);
    }
  },

  prompt_request: handlePromptMessage,
  prompt_pending: handlePromptMessage,
  prompt_resolved: handlePromptMessage,
  prompt_cancel: handlePromptMessage,

  // Older recorded shapes of the same prompt events (lib/ws-schema.js).
  ask_user_answered: handlePromptMessage,
  permission_request: handlePromptMessage,
  permission_request_pending: handlePromptMessage,
  permission_cancel: handlePromptMessage,
  permission_resolved: handlePromptMessage,
  elicitation_request: handlePromptMessage,
  elicitation_resolved: handlePromptMessage,

  slash_command_result: function (msg) {
    finalizeAssistantBlock();
    var cmdBlock = document.createElement("div");
    cmdBlock.className = "assistant-block";
    cmdBlock.style.maxWidth = "var(--content-width)";
    cmdBlock.style.margin = "12px auto";
    cmdBlock.style.padding = "0 20px";
    var pre = document.createElement("pre");
    pre.style.cssText = "background:var(--code-bg);border:1px solid var(--border-subtle);border-radius:10px;padding:12px 14px;font-family:'SF Mono',Menlo,Monaco,monospace;font-size:12px;line-height:1.55;color:var(--text-secondary);white-space:pre-wrap;word-break:break-word;max-height:400px;overflow-y:auto;margin:0";
    pre.textContent = msg.text;
    cmdBlock.appendChild(pre);
    addToMessages(cmdBlock);
    scrollToBottom();
  },

  subagent_activity: function (msg) {
    updateSubagentActivity(msg.parentToolId, msg.text);
  },

  subagent_tool: function (msg) {
    addSubagentToolEntry(msg.parentToolId, msg.toolName, msg.toolId, msg.text);
  },

  subagent_done: function (msg) {
    markSubagentDone(msg.parentToolId, msg.status, msg.summary, msg.usage);
  },

  task_started: function (msg) {
    noteReportedSubagent(msg.parentToolId, msg.subagentType);
    initSubagentStop(msg.parentToolId, msg.taskId);
  },

  task_progress: function (msg) {
    noteReportedSubagent(msg.parentToolId, msg.subagentType);
    updateSubagentProgress(msg.parentToolId, msg.usage, msg.lastToolName, msg.summary);
  },

  task_updated: function (msg) {
    updateSubagentTaskStatus(msg.parentToolId, msg.patch);
  },

  result: function (msg) {
    // lr-66c118: the lr-255e hasActiveSubagents()-gated setActivity clear
    // call is removed — setActivity collapses to ONE optimistic raise
    // (input.js) with no manual clears anywhere. The subagent-liveness
    // tracking itself (activeSubagentToolIds, markSubagentDone) is untouched
    // and still governs the real per-tool subagent UI.
    stopThinking();
    markAllToolsDone();
    closeToolGroup();
    finalizeAssistantBlock();
    addTurnMeta(msg.cost, msg.duration);
    accumulateUsage(msg.cost, msg.usage, msg.lastStreamInputTokens);
    accumulateContext(msg.cost, msg.usage, msg.modelUsage, msg.lastStreamInputTokens);
  },

  context_live: function (msg) {
    // Live only: ignored while history replays, so a replay never shows a
    // mid-turn figure after the turn's own.
    if (store.get('replayingHistory')) return;
    applyLiveContext(msg.used, msg.window);
  },

  context_usage: function (msg) {
    // A non-object payload has no fields any renderer could read.
    if (msg.data && typeof msg.data === 'object' && !store.get('replayingHistory')) {
      store.set({ richContextUsage: msg.data });
      // UI sync handled by store subscriber in app-panels.js
    }
  },

  // lr-5edd64: this handler no longer writes 'processing' — it is now a
  // pure projection derived from session_list/session_switched (see those
  // handlers). Every cleanup call below is unconditional: it targets
  // DOM/tool state for whatever session this client's own WS connection is
  // bound to server-side (ws._clagenticActiveSession), so it is never
  // cross-session — there was no other session-scoped state to guard here
  // once the store-wide latch write is gone.
  done: function (msg) {
    // lr-66c118: the setActivity clear call is removed here too — see the
    // 'result' handler above. resetToolState() below still clears all
    // per-turn tool tracking (including subagent liveness) unconditionally.
    stopThinking();
    markAllToolsDone();
    closeToolGroup();
    finalizeAssistantBlock();
    // Re-enable input unless this is one of the loop's own sessions (coder/judge).
    // A loop running in a separate session must not suppress input here.
    var _doneLoopSid = store.get('loopCurrentSessionId');
    if (!store.get('loopActive') || !_doneLoopSid || store.get('activeSessionId') !== _doneLoopSid) {
      enableMainInput();
    }
    resetToolState();
    syncUrgentBlink();
    handleTakeoverTurnEnded();
    if (document.hidden) {
      if (isNotifAlertEnabled() && !window._pushSubscription && isSurfaceWanted("banner", "turn_done")) showDoneNotification();
      if (isNotifSoundEnabled() && isSurfaceWanted("sound", "turn_done")) playDoneSound();
    }
  },

  stderr: function (msg) {
    addSystemMessage(msg.text, false);
  },

  // lr-66c118: setActivity clear calls removed below (error,
  // process_conflict, context_overflow, auth_required) — setActivity
  // collapses to ONE optimistic raise (input.js) with no manual clears.
  error: function (msg) {
    // Only an error that names its request frees a row; any other error is not
    // about a scheduled request.
    failScheduledRequests(msg.text, msg.requestId);
    addSystemMessage(msg.text, true);
  },

  system_info: function (msg) {
    addSystemMessage(msg.text, false);
  },

  sdk_notification: function (msg) {
    addSystemMessage(msg.text, false);
  },

  process_conflict: function (msg) {
    addConflictMessage(msg);
  },

  context_overflow: function (msg) {
    addContextOverflowMessage(msg);
  },

  // lr-5edd64: no longer session-scope-guards a 'processing' write here —
  // that field is now a pure projection (see session_list/session_switched
  // handlers), and nothing else in this handler was gated by the guard.
  auth_required: function (msg) {
    stopThinking();
    markAllToolsDone();
    closeToolGroup();
    appendDelta((msg.text || "Authentication required.") + "\n");
    var _authLoopSid = store.get('loopCurrentSessionId');
    if (!store.get('loopActive') || !_authLoopSid || store.get('activeSessionId') !== _authLoopSid) {
      enableMainInput();
    }
  },

  rate_limit: handleRateLimitEvent,
  rate_limit_usage: updateRateLimitUsage,

  // The session's armed scheduled inputs, in full, after every change. This is
  // the only source of the bubbles, the panel list and the clock button; msg.localId
  // names the session, which may not be the one on screen (lr-0827ba).
  scheduled_input_list: applyScheduledInputList,

  // The answer to a Fire now or Cancel that carried a requestId: frees the row
  // that sent it, which a list push cannot do for a recurring schedule.
  scheduled_request_result: function (msg) {
    completeScheduledRequest(msg.requestId);
  },

  // The original scheduled-message names, still sent for a browser running an
  // older client; this client takes its state from scheduled_input_list alone.
  scheduled_message_queued: function () {},

  scheduled_message_sent: function () {},

  scheduled_message_cancelled: function () {},

  auto_continue_scheduled: function (msg) {
    // Scheduler auto-continue, just show info
  },

  // No longer sent; a history recorded earlier may replay it.
  auto_continue_fired: function () {},

  prompt_suggestion: function (msg) {
    showSuggestionChips(msg.suggestion);
  },

  fast_mode_state: function (msg) {
    handleFastModeState(msg.state);
  },

  process_killed: function (msg) {
    addSystemMessage("Process " + msg.pid + " has been terminated. You can retry your message now.", false);
  },

  rewind_preview_result: function (msg) {
    showRewindModal(msg);
  },

  rewind_complete: function (msg) {
    onRewindComplete();
    setRewindMode(false);
    var rewindText = "Rewound to earlier point. Files have been restored.";
    if (msg.mode === "chat") rewindText = "Conversation rewound to earlier point.";
    else if (msg.mode === "files") rewindText = "Files restored to earlier point.";
    addSystemMessage(rewindText, false);
  },

  rewind_error: function (msg) {
    onRewindError();
    clearPendingRewindUuid();
    addSystemMessage(msg.text || "Rewind failed.", true);
  },

  fork_complete: function (msg) {
    addSystemMessage("Session forked successfully.");
  },

  fs_read_result: handleFsRead,

  // Nothing in the client sends fs_write now (the Instructions panel saves
  // through instructions_write); a late answer is accepted and ignored.
  fs_write_result: function () {},
  project_env_result: handleProjectEnv,
  set_project_env_result: handleProjectEnvSaved,

  shared_env_result: function (msg) {
    handleSharedEnv(msg);
    handleProjectSharedEnv(msg);
  },

  set_shared_env_result: function (msg) {
    handleSharedEnvSaved(msg);
    handleProjectSharedEnvSaved(msg);
  },

  term_list: function (msg) {
    handleTermList(msg);
    updateTerminalList(msg.terminals);
  },

  context_sources_state: handleContextSourcesState,

  extension_command: function (msg) {
    sendExtensionCommand(msg.command, msg.args, msg.requestId);
  },

  mcp_tool_call: handleMcpToolCallMessage,
  mcp_servers_state: handleMcpServersState,

  term_created: function (msg) {
    handleTermCreated(msg);
    var pending = consumePendingTerm(store, msg);
    if (pending) {
      if (pending.vendor) markLoginTerminal(msg.id, pending.vendor);
      // Small delay to let terminal initialize
      setTimeout(function() {
        sendTerminalCommand(pending.command);
      }, 300);
    }
  },

  term_output: handleTermOutput,
  term_resized: handleTermResized,
  term_exited: handleTermExited,
  term_closed: handleTermClosed,
  term_error: handleTermError,

  notes_list: handleNotesList,
  note_created: handleNoteCreated,
  note_updated: handleNoteUpdated,
  note_deleted: handleNoteDeleted,

  process_stats: function (msg) {
    updateStatusPanel(msg);
    updateSettingsStats(msg);
  },

  browse_dir_result: handleBrowseDirResult,
  add_project_result: handleAddProjectResult,
  project_file_access: function (msg) { showFileAccess(msg.fileAccess, projectTitle(msg.slug)); },
  clone_project_progress: handleCloneProgress,
  remove_project_result: handleRemoveProjectResult,

  reorder_projects_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to reorder projects", "error");
    }
  },

  set_project_title_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to rename project", "error");
    }
  },

  set_project_icon_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to set icon", "error");
    }
  },

  set_project_preferred_agent_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to set preferred agent", "error");
    }
  },

  set_project_folder_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to move project to folder", "error");
    }
  },

  rename_project_folder_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to rename folder", "error");
    }
  },

  set_folder_icon_result: function (msg) {
    if (!msg.ok) {
      showToast(msg.error || "Failed to set folder icon", "error");
    }
  },

  projects_updated: updateProjectList,
  rename_custom_icon_result: handleRenameCustomIconResult,

  project_owner_changed: function (msg) {
    store.set({ currentProjectOwnerId: msg.ownerId });
    handleProjectOwnerChanged(msg);
  },

  // --- DM ---
  dm_history: function (msg) {
    enterDmMode(msg.dmKey, msg.targetUser, msg.messages);
  },

  dm_message: function (msg) {
    if (store.get('dmMode') && msg.dmKey === store.get('dmKey')) {
      showDmTypingIndicator(false); // hide typing when message arrives
      appendDmMessage(msg.message);
      scrollToBottom();
    } else if (msg.message) {
      // DM notification when not in that DM
      var fromId = msg.message.from;
      if (fromId && fromId !== store.get('myUserId')) {
        var _du = Object.assign({}, store.get('dmUnread'));
        _du[fromId] = (_du[fromId] || 0) + 1;
        store.set({ dmUnread: _du });
        // renderUserStrip is handled by the store subscriber
        updateDmBadge(fromId, _du[fromId]);
      }
    }
  },

  dm_typing: function (msg) {
    if (store.get('dmMode') && msg.dmKey === store.get('dmKey')) {
      showDmTypingIndicator(msg.typing);
    }
  },

  dm_list: function (msg) {
    // Could be used for DM list view later
  },

  dm_favorites_updated: function (msg) {
    // Track users explicitly removed from favorites
    var _cdf = store.get('cachedDmFavorites');
    if (_cdf && msg.dmFavorites) {
      for (var ri = 0; ri < _cdf.length; ri++) {
        if (msg.dmFavorites.indexOf(_cdf[ri]) === -1) {
          store.get('dmRemovedUsers')[_cdf[ri]] = true;
        }
      }
    }
    // Clear removed flag for users being added back
    if (msg.dmFavorites) {
      for (var ai = 0; ai < msg.dmFavorites.length; ai++) {
        delete store.get('dmRemovedUsers')[msg.dmFavorites[ai]];
      }
    }
    store.set({ cachedDmFavorites: msg.dmFavorites || [] });
    // renderUserStrip is handled by the store subscriber
  },

  // --- @Mention ---
  mention_start: handleMentionStart,
  mention_activity: handleMentionActivity,
  mention_stream: handleMentionStream,
  mention_done: handleMentionDone,

  mention_error: function (msg) {
    handleMentionError(msg);
    if (msg.error) showToast("@Mention: " + msg.error, "error");
  },

  mention_user: function (msg) {
    // Finalize current assistant block so mention renders in correct DOM position
    finalizeAssistantBlock();
    renderMentionUser(msg);
  },

  mention_response: function (msg) {
    finalizeAssistantBlock();
    renderMentionResponse(msg);
  },

  user_mention: function (msg) {
    // User-to-user side conversation entry. Renders for any session viewer
    // (sender's other tabs and the mentioned user, if they are watching the
    // session). On the sender's own tab, the server uses sendToSessionOthers
    // so we never get a duplicate here.
    finalizeAssistantBlock();
    renderUserMention(msg);
  },

  user_mention_error: function (msg) {
    if (msg.error) showToast("@Mention: " + msg.error, "error");
  },

  // --- Team activity ---
  team_state: handleTeamState,
  team_member_update: handleTeamMemberUpdate,
  team_task_update: handleTeamTaskUpdate,
  team_message: handleTeamMsg,
  team_gone: handleTeamGone,
  team_traffic: handleTeamTraffic,
  team_traffic_changed: handleTeamTrafficChanged,
  agent_roster: handleAgentRoster,
  agent_roster_changed: handleAgentRosterChanged,
  agent_avatar_set_result: handleAgentAvatarSetResult,

  diagnostic: function (msg) {
    // Diagnostic events from CLI stderr and the settings preflight, kept in the
    // Diagnostics panel; the render path must not assume CLI origin.
    addDiagnostic(msg);
  },

  diagnostic_retract: function (msg) {
    retractDiagnostics(msg.source);
  },

  restart_for_build_update_result: settleBuildUpdateRequest,

  daemon_config: function (msg) {
    if (msg.config && msg.config.headless) store.set({ isHeadlessMode: true });
    updateDaemonConfig(msg.config);
  },

  daemon_config_changed: updateDaemonConfig,

  lite_project_status: handleLiteProjectStatus,
  lite_enroll_result: handleLiteEnrollResult,
  lite_unenroll_result: handleLiteUnenrollResult,

  // --- Ralph Loop ---
  loop_available: function (msg) {
    store.set({ loopAvailable: msg.available, loopActive: msg.active, loopIteration: msg.iteration || 0, loopMaxIterations: msg.maxIterations || 20, loopBannerName: msg.name || null });

    var _la = store.snap();
    if (_la.loopActive) {
      showLoopBanner(true);
      if (_la.loopIteration > 0) {
        updateLoopBanner(_la.loopIteration, _la.loopMaxIterations, "running");
      }
      // Only lock input if this session is actually a loop session (singleTurn).
      // Other sessions in the project must not be locked by a loop running elsewhere.
      updateLoopInputVisibility(null);
    }
  },

  loop_started: function (msg) {
    store.set({ loopActive: true, ralphPhase: "executing", loopIteration: 0, loopMaxIterations: msg.maxIterations, loopBannerName: msg.name || null });
    showLoopBanner(true);

    var _lbn = store.get('loopBannerName');
    addSystemMessage((_lbn || "Loop") + " started (max " + msg.maxIterations + " iterations)", false);
    // Do not lock the input here — loop_iteration carries the session ID and will
    // lock only the actual coder/judge session when it becomes active.
  },

  loop_iteration: function (msg) {
    store.set({ loopIteration: msg.iteration, loopMaxIterations: msg.maxIterations, loopCurrentSessionId: msg.sessionId || null });
    updateLoopBanner(msg.iteration, msg.maxIterations, "running");

    var _libn = store.get('loopBannerName');
    addSystemMessage((_libn || "Loop") + " iteration #" + msg.iteration + " started", false);
    // lr-e31b: The composer stays enabled (not locked) while viewing the
    // loop's own session — updateLoopInputVisibility() already switched
    // it into queue mode so a human message is queued for the next
    // iteration boundary rather than dropped or blocked outright.
    //
    // lr-fd38ac follow-up: loopCurrentSessionId (set just above) is what
    // makes updateLoopInputVisibility()'s gate condition
    // (loopCurrentSessionId === activeSessionId) newly true when a
    // client is already viewing the loop's new session — the
    // session_switched broadcast that forced every client onto this
    // session fired earlier with loop: null (session.loop is assigned
    // server-side only after createSession() returns; see
    // project-loop.js runNextIteration()), so that call armed nothing.
    // The re-invocation itself lives in app-loop-ui.js's reactive
    // store.subscribe(), keyed on loopActive/loopCurrentSessionId, so
    // every writer of those two fields (this handler, loop_judging,
    // loop_finished) gets the re-check for free instead of each call
    // site having to remember to do it.
  },

  loop_judging: function (msg) {
    var _ljs = store.snap();
    store.set({ loopCurrentSessionId: msg.sessionId || _ljs.loopCurrentSessionId });
    updateLoopBanner(_ljs.loopIteration, _ljs.loopMaxIterations, "judging");
    addSystemMessage("Judging iteration #" + msg.iteration + "...", false);
    // lr-e31b: composer stays enabled in queue mode (see loop_iteration above).
    // lr-fd38ac follow-up: same re-arm requirement as loop_iteration —
    // loopCurrentSessionId changes to the judge session here, and the
    // reactive subscriber in app-loop-ui.js re-checks the gate.
  },

  loop_verdict: function (msg) {
    addSystemMessage("Judge: " + msg.verdict.toUpperCase() + " - " + (msg.summary || ""), false);
  },

  loop_stopping: function (msg) {
    var _lss = store.snap();
    updateLoopBanner(_lss.loopIteration, _lss.loopMaxIterations, "stopping");
  },

  loop_finished: function (msg) {
    var _lfbn = store.get('loopBannerName');
    store.set({ loopActive: false, ralphPhase: "done", loopBannerName: null, loopCurrentSessionId: null });
    showLoopBanner(false);

    enableMainInput();
    updateLoopInputVisibility(null);
    var loopLabel = _lfbn || "Loop";
    var finishMsg = msg.reason === "pass"
      ? loopLabel + " completed successfully after " + msg.iterations + " iteration(s)."
      : msg.reason === "max_iterations"
        ? loopLabel + " reached maximum iterations (" + msg.iterations + ")."
        : msg.reason === "stopped"
          ? loopLabel + " stopped."
          : loopLabel + " ended with error.";
    addSystemMessage(finishMsg, false);
  },

  loop_error: function (msg) {
    addSystemMessage((store.get('loopBannerName') || "Loop") + " error: " + msg.text, true);
  },

  // lr-e31b: server-confirmed queue of human messages awaiting delivery
  // at the next loop iteration boundary.
  loop_pending_messages: function (msg) {
    store.set({ loopPendingMessages: msg.messages || [] });
    updateLoopPendingBanner();
  },

  loop_message_error: function (msg) {
    addSystemMessage((store.get('loopBannerName') || "Loop") + ": " + msg.text, true);
  },

  // --- Ralph Wizard / Crafting ---
  ralph_phase: function (msg) {
    var _rps = { ralphPhase: msg.phase || "idle" };
    if (msg.craftingSessionId) _rps.ralphCraftingSessionId = msg.craftingSessionId;
    if (msg.source !== undefined) _rps.ralphCraftingSource = msg.source;
    store.set(_rps);
    if (msg.wizardData) store.set({ wizardData: msg.wizardData });
  },

  ralph_crafting_started: function (msg) {
    store.set({ ralphPhase: "crafting", ralphCraftingSessionId: msg.sessionId || store.get('activeSessionId'), ralphCraftingSource: msg.source || null });

    if (msg.source !== "ralph") {
      // Task sessions open in the scheduler calendar window
      enterCraftingMode(msg.sessionId, msg.taskId);
    }
    // Ralph crafting sessions show in session list as part of the loop group
  },

  ralph_files_status: function (msg) {
    store.set({ ralphFilesReady: {
      promptReady: msg.promptReady,
      judgeReady: msg.judgeReady,
      bothReady: msg.bothReady,
    } });
    if (msg.bothReady) {
      var _rfs = store.snap();
      if (_rfs.ralphPhase === "crafting" || _rfs.ralphPhase === "approval") {
        store.set({ ralphPhase: "approval" });
        if (_rfs.ralphCraftingSource !== "ralph" || isSchedulerOpen()) {
          // Task crafting in scheduler: switch from crafting chat to detail view showing files
          exitCraftingMode(msg.taskId);
        } else {
          showRalphApprovalBar(true);
          // Auto-show execution modal (one-time) for Ralph source
          if (!store.get('execModalShown') && _rfs.ralphCraftingSource === "ralph") {
            showExecModal();
          }
        }
      }
    }
    updateRalphApprovalStatus();
    updateExecModalStatus();
  },

  loop_registry_files_content: handleLoopRegistryFiles,

  loop_text_confirm: function (msg) {
    handleScheduleFormAsked(msg.request);
    showLoopTextConfirm(msg, handleScheduleFormResent);
  },

  loop_form_result: function (msg) {
    if (msg.request === "ralph_wizard_complete") handleWizardResult(msg);
    else handleScheduleFormResult(msg);
  },

  ralph_files_content: function (msg) {
    store.set({ ralphPreviewContent: { prompt: msg.prompt || "", judge: msg.judge || "" } });
    openRalphPreviewModal();
  },

  loop_registry_error: function (msg) {
    addSystemMessage("Error: " + msg.text, true);
  },

  session_grants: handleSessionGrants,

  // --- Background tasks and subagents ---
  background_tasks: handleBackgroundTasks,
  subagent_list: handleSubagentList,
  subagent_transcript: handleSubagentTranscript,

  // --- A live session's MCP servers, plugins, output styles and hooks ---
  session_mcp_state: handleSessionMcpState,
  session_extensibility_state: handleSessionExtensibilityState,

  // --- Notification preferences ---
  person_setting: handlePersonSettingMessage,
  notification_prefs: handleNotificationPrefs,

  // --- The activity feed: the indicator, the tray and the prompt banners ---
  activity_snapshot: handleActivitySnapshot,
  activity_changed: handleActivityChanged,
});
