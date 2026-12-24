import { escapeHtml } from './utils.js';
import { iconHtml, refreshIcons } from './icons.js';
import { capabilityGate, buttonAttrs } from './vendor-registry.js';
import { store } from './store.js';
import { showOverlay } from './overlay.js';

var ctx;
var rewindMode = false;
var pendingRewindUuid = null;
var rewindPreviewInFlight = false;
var rewindExecuting = false;
var rewindBannerEl = null;
var rewindScrollHandler = null;
var rewindHandle = null;
var rewindModal, rewindSummary, rewindFilesList, rewindConfirmBtn, rewindCancelBtn, rewindModeOptions, rewindRefusal;
var cachedPreview = null;

var NOT_YOURS = "Only the owner of this session, or somebody who may delete sessions, can rewind it.";

/** The owner of each listed session, by session id. */
export function sessionOwnerMap(sessions) {
  var map = {};
  (sessions || []).forEach(function (s) { if (s && s.ownerId) map[s.id] = s.ownerId; });
  return map;
}

/**
 * Whether the rewind controls are usable, and when not, the one line that says
 * why. The agent's own reason comes first. A page without a signed-in user has
 * nobody to tell apart; the server decides every request again.
 */
export function rewindGate() {
  var agent = capabilityGate("rewind");
  var me = store.get('myUserId');
  if (!agent.enabled || !me) return agent;
  var permissions = store.get('permissions');
  if (permissions && permissions.sessionDelete) return agent;
  if ((store.get('sessionOwners') || {})[store.get('activeSessionId')] === me) return agent;
  return { enabled: false, reason: NOT_YOURS };
}

/** Attribute text for the rewind button of a message's action bar. */
export function rewindButtonAttrs() {
  return buttonAttrs(rewindGate(), "Rewind");
}

function setControl(el, gate, label) {
  el.title = gate.enabled ? label : label + " (unavailable): " + gate.reason;
  el.setAttribute("aria-disabled", String(!gate.enabled));
}

// The open confirmation says why in its own text: a title needs a pointer.
function setConfirm(gate) {
  setControl(rewindConfirmBtn, gate, "Rewind");
  rewindConfirmBtn.disabled = !gate.enabled;
  rewindRefusal.textContent = gate.reason;
  rewindRefusal.hidden = gate.enabled;
}

// Brings every fork and rewind control on the page up to what holds now.
function refreshActionControls() {
  var gate = rewindGate();
  var fork = capabilityGate("fork");
  Array.prototype.forEach.call(ctx.messagesEl.querySelectorAll(".msg-action-fork"), function (btn) {
    setControl(btn, fork, "Fork");
  });
  Array.prototype.forEach.call(ctx.messagesEl.querySelectorAll(".msg-user-rewind-btn"), function (btn) {
    setControl(btn, gate, btn.classList.contains("msg-action-btn") ? "Rewind" : "Rewind to here");
  });
  setConfirm(gate);
  if (!gate.enabled && rewindMode) setRewindMode(false);
}

export function setRewindMode(on) {
  rewindMode = on;
  var appEl = ctx.$("app");
  if (on) {
    appEl.classList.add("rewind-mode");
    if (!rewindBannerEl) {
      rewindBannerEl = document.createElement("div");
      rewindBannerEl.className = "rewind-mode-banner";
      rewindBannerEl.innerHTML =
        '<i data-lucide="rotate-ccw"></i>' +
        '<span class="rewind-banner-text">Select a message to rewind to</span>' +
        '<button class="rewind-exit-btn" title="Exit rewind mode"><i data-lucide="x"></i></button>';
      rewindBannerEl.querySelector(".rewind-exit-btn").addEventListener("click", function() {
        setRewindMode(false);
      });
      ctx.$("app").appendChild(rewindBannerEl);
      refreshIcons();
    }
    buildRewindTimeline();
  } else {
    appEl.classList.remove("rewind-mode");
    if (rewindBannerEl) {
      rewindBannerEl.remove();
      rewindBannerEl = null;
    }
    removeRewindTimeline();
  }
}

export function isRewindMode() {
  return rewindMode;
}

export function getPendingRewindUuid() {
  return pendingRewindUuid;
}

export function clearPendingRewindUuid() {
  pendingRewindUuid = null;
}

export function onRewindComplete() {
  rewindExecuting = false;
  rewindPreviewInFlight = false;
  pendingRewindUuid = null;
}

export function onRewindError() {
  rewindExecuting = false;
  rewindPreviewInFlight = false;
}

function initiateRewind(uuid) {
  if (ctx.processing) {
    ctx.addSystemMessage("Cannot rewind while processing. Stop the current operation first.", true);
    return;
  }
  if (!uuid) {
    ctx.addSystemMessage("No rewind point found for this turn.", true);
    return;
  }
  if (rewindPreviewInFlight) {
    // Debounce: ignore clicks while a preview is already in flight
    return;
  }
  if (rewindExecuting) {
    ctx.addSystemMessage("Rewind already in progress.", true);
    return;
  }
  pendingRewindUuid = uuid;
  rewindPreviewInFlight = true;
  if (ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "rewind_preview", uuid: uuid }));
  }
}

function getSelectedMode() {
  if (!rewindModeOptions) return "both";
  var checked = rewindModeOptions.querySelector('input[name="rewind-mode"]:checked');
  return checked ? checked.value : "both";
}

function updateSummaryForMode() {
  if (!cachedPreview) return;
  var mode = getSelectedMode();
  var fileCount = cachedPreview.fileCount;
  var insertions = cachedPreview.insertions;
  var deletions = cachedPreview.deletions;

  if (mode === "chat") {
    rewindSummary.textContent = "Conversation will be rewound. Files will not be changed.";
    rewindFilesList.style.display = "none";
  } else if (fileCount > 0) {
    var summary = fileCount + " file" + (fileCount !== 1 ? "s" : "") + " will be restored.";
    if (insertions || deletions) summary += " (+" + insertions + " / -" + deletions + " lines)";
    if (mode === "files") summary += " Conversation will not be changed.";
    rewindSummary.textContent = summary;
    rewindFilesList.style.display = "";
  } else {
    if (mode === "files") {
      rewindSummary.textContent = "No file changes to restore.";
    } else {
      rewindSummary.textContent = "No file changes to restore. Conversation will be rewound.";
    }
    rewindFilesList.style.display = "none";
  }
}

export function showRewindModal(data) {
  rewindPreviewInFlight = false;

  // Ignore stale preview results that don't match current pending UUID
  if (data.uuid && pendingRewindUuid && data.uuid !== pendingRewindUuid) {
    return;
  }
  // Ignore if a rewind is already executing
  if (rewindExecuting) {
    return;
  }

  var p = data.preview || data;
  var filePaths = p.filesChanged || p.filePaths || p.files || [];
  var fileCount = filePaths.length;
  var insertions = p.insertions || 0;
  var deletions = p.deletions || 0;

  cachedPreview = { fileCount: fileCount, insertions: insertions, deletions: deletions };

  // Reset radio to default
  if (rewindModeOptions) {
    var defaultRadio = rewindModeOptions.querySelector('input[value="both"]');
    if (defaultRadio) defaultRadio.checked = true;
  }

  if (fileCount > 0) {
    var summary = fileCount + " file" + (fileCount !== 1 ? "s" : "") + " will be restored.";
    if (insertions || deletions) summary += " (+" + insertions + " / -" + deletions + " lines)";
    rewindSummary.textContent = summary;
  } else {
    rewindSummary.textContent = "No file changes to restore. Conversation will be rewound.";
  }

  var diffs = data.diffs || {};
  rewindFilesList.innerHTML = "";
  if (filePaths.length > 0) {
    rewindFilesList.style.display = "";
    for (var i = 0; i < filePaths.length; i++) {
      var fp = filePaths[i];
      var section = document.createElement("div");
      section.className = "rewind-file-section expanded";

      var header = document.createElement("div");
      header.className = "rewind-file-header";
      header.innerHTML = '<span class="rewind-file-chevron"><i data-lucide="chevron-right"></i></span>';

      var pathSpan = document.createElement("span");
      pathSpan.className = "rewind-file-path";
      pathSpan.textContent = fp;
      pathSpan.title = fp;
      header.appendChild(pathSpan);

      header.addEventListener("click", function(sec) {
        return function() { sec.classList.toggle("expanded"); };
      }(section));

      section.appendChild(header);

      var diffContainer = document.createElement("div");
      diffContainer.className = "rewind-file-diff";
      var diffText = diffs[fp];
      if (diffText) {
        diffContainer.appendChild(renderDiffPre(diffText));
      } else {
        var noDiff = document.createElement("div");
        noDiff.className = "rewind-no-diff";
        noDiff.textContent = "No diff available (file may be untracked)";
        diffContainer.appendChild(noDiff);
      }
      section.appendChild(diffContainer);

      rewindFilesList.appendChild(section);
    }
    refreshIcons();
  } else {
    rewindFilesList.style.display = "none";
  }

  setConfirm(rewindGate());
  rewindHandle = showOverlay({ kind: "modal", el: rewindModal, onRemove: resetRewindState });
}

export function hideRewindModal() {
  if (rewindHandle && rewindHandle.isOpen()) rewindHandle.close();
  else resetRewindState();
}

// Runs when the modal closes, however (a button, Escape, the scrim or the close control).
function resetRewindState() {
  pendingRewindUuid = null;
  rewindPreviewInFlight = false;
}

export function renderDiffPre(text) {
  var pre = document.createElement("pre");
  pre.className = "diff-content";
  var lines = text.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var span = document.createElement("span");
    if (line.startsWith("@@")) {
      span.className = "diff-hunk";
    } else if (line.startsWith("---") || line.startsWith("+++")) {
      span.className = "diff-file-header";
    } else if (line.startsWith("+")) {
      span.className = "diff-add";
    } else if (line.startsWith("-")) {
      span.className = "diff-del";
    } else {
      span.className = "diff-ctx";
    }
    span.textContent = line;
    pre.appendChild(span);
    if (i < lines.length - 1) pre.appendChild(document.createTextNode("\n"));
  }
  return pre;
}

// --- Rewind timeline ---
function buildRewindTimeline() {
  removeRewindTimeline();

  var userMsgs = ctx.messagesEl.querySelectorAll(".msg-user[data-uuid]");
  if (userMsgs.length === 0) return;

  var timeline = document.createElement("div");
  timeline.className = "rewind-timeline";
  timeline.id = "rewind-timeline";

  var track = document.createElement("div");
  track.className = "rewind-timeline-track";

  var viewport = document.createElement("div");
  viewport.className = "rewind-timeline-viewport";
  track.appendChild(viewport);

  for (var i = 0; i < userMsgs.length; i++) {
    var msg = userMsgs[i];
    var pct = userMsgs.length === 1 ? 50 : 6 + (i / (userMsgs.length - 1)) * 88;

    var bubble = msg.querySelector(".bubble");
    var msgText = bubble ? bubble.textContent.trim() : "";
    if (msgText.length > 18) msgText = msgText.substring(0, 18) + "\u2026";

    var marker = document.createElement("div");
    marker.className = "rewind-timeline-marker";
    marker.innerHTML = '<i data-lucide="message-square"></i><span class="marker-text">' + escapeHtml(msgText) + '</span>';
    marker.style.top = pct + "%";
    marker.dataset.uuid = msg.dataset.uuid;
    marker.dataset.offsetTop = msg.offsetTop;

    (function(targetMsg, markerEl) {
      markerEl.addEventListener("click", function() {
        targetMsg.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    })(msg, marker);

    track.appendChild(marker);
  }

  timeline.appendChild(track);

  // Position timeline to align with messages area
  var appEl = ctx.$("app");
  var titleBarEl = document.querySelector(".title-bar-content");
  var inputAreaEl = ctx.$("input-area");
  var appRect = appEl.getBoundingClientRect();
  var titleBarRect = titleBarEl ? titleBarEl.getBoundingClientRect() : { bottom: appRect.top };
  var inputRect = inputAreaEl.getBoundingClientRect();

  timeline.style.top = "4px";
  timeline.style.bottom = (appRect.bottom - inputRect.top + 4) + "px";

  appEl.appendChild(timeline);
  refreshIcons();

  rewindScrollHandler = function() { updateTimelineViewport(track, viewport); };
  ctx.messagesEl.addEventListener("scroll", rewindScrollHandler);
  updateTimelineViewport(track, viewport);
}

function updateTimelineViewport(track, viewport) {
  if (!track) return;
  var scrollH = ctx.messagesEl.scrollHeight;
  var viewH = ctx.messagesEl.clientHeight;
  if (scrollH <= viewH) {
    viewport.style.top = "0";
    viewport.style.height = "100%";
  } else {
    var viewTop = ctx.messagesEl.scrollTop / scrollH;
    var viewBot = (ctx.messagesEl.scrollTop + viewH) / scrollH;
    viewport.style.top = (viewTop * 100) + "%";
    viewport.style.height = ((viewBot - viewTop) * 100) + "%";
  }

  var markers = track.querySelectorAll(".rewind-timeline-marker");
  var vTop = ctx.messagesEl.scrollTop;
  var vBot = vTop + viewH;

  for (var i = 0; i < markers.length; i++) {
    var msgTop = parseInt(markers[i].dataset.offsetTop, 10);
    if (msgTop >= vTop && msgTop <= vBot) {
      markers[i].classList.add("in-view");
    } else {
      markers[i].classList.remove("in-view");
    }
  }
}

function removeRewindTimeline() {
  var existing = document.getElementById("rewind-timeline");
  if (existing) existing.remove();
  if (rewindScrollHandler) {
    ctx.messagesEl.removeEventListener("scroll", rewindScrollHandler);
    rewindScrollHandler = null;
  }
}

export function addRewindButton(msgEl) {
  if (msgEl.querySelector(".msg-user-rewind-btn")) return;
  var btn = document.createElement("button");
  btn.className = "msg-user-rewind-btn";
  btn.type = "button";
  setControl(btn, rewindGate(), "Rewind to here");
  btn.innerHTML = iconHtml("rotate-ccw");
  msgEl.appendChild(btn);
  refreshIcons();
}

export function initRewind(_ctx) {
  ctx = _ctx;

  rewindModal = ctx.$("rewind-modal");
  rewindSummary = ctx.$("rewind-summary");
  rewindFilesList = ctx.$("rewind-files-list");
  rewindConfirmBtn = ctx.$("rewind-confirm");
  rewindCancelBtn = ctx.$("rewind-cancel");
  rewindModeOptions = ctx.$("rewind-mode-options");
  rewindRefusal = ctx.$("rewind-refusal");

  store.subscribe(["myUserId", "permissions", "sessionOwners", "activeSessionId",
    "currentVendor", "vendorRegistry", "vendorCapabilities", "capabilityReasons", "forkRefusal"], refreshActionControls);

  // A press on an action that is off says why. It is stopped on the way down,
  // so no handler on the list, here or elsewhere, acts on it.
  ctx.messagesEl.addEventListener("click", function(e) {
    var btn = e.target.closest(".msg-action-fork, .msg-user-rewind-btn");
    if (!btn) return;
    var gate = btn.classList.contains("msg-action-fork") ? capabilityGate("fork") : rewindGate();
    if (gate.enabled) return;
    e.stopPropagation();
    ctx.addSystemMessage(gate.reason, true);
  }, true);

  // Update summary when rewind mode radio changes
  if (rewindModeOptions) {
    rewindModeOptions.addEventListener("change", updateSummaryForMode);
  }

  // Click on rewind icon to rewind
  ctx.messagesEl.addEventListener("click", function(e) {
    var btn = e.target.closest(".msg-user-rewind-btn");
    if (!btn) return;
    var msgEl = btn.closest(".msg-user[data-uuid]");
    if (msgEl) initiateRewind(msgEl.dataset.uuid);
  });

  rewindConfirmBtn.addEventListener("click", function() {
    if (rewindExecuting) return;
    if (pendingRewindUuid && ctx.ws && ctx.connected) {
      rewindExecuting = true;
      var mode = getSelectedMode();
      ctx.ws.send(JSON.stringify({ type: "rewind_execute", uuid: pendingRewindUuid, mode: mode }));
    }
    hideRewindModal();
  });

  rewindCancelBtn.addEventListener("click", hideRewindModal);
}
