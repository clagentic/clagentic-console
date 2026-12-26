// sidebar-mobile.js - Mobile sheet overlays, tab bar, and mobile-specific rendering
// Extracted from sidebar.js (PR-38)

import { mateAvatarUrl } from './avatar.js';
import { escapeHtml } from './utils.js';
import { iconHtml, refreshIcons } from './icons.js';
import { getSessionTools } from './tool-palette.js';
import { parseEmojis } from './markdown.js';
import { renderProjectIcon } from './project-icon.js';
import { openCommandPalette } from './command-palette.js';
import { openAgentPicker, openAgentPickerForPreferred } from './agent-picker.js';
import { openProjectSettings } from './project-settings.js';
import { canOpenProjectSettings } from './settings-access.js';
import { openSettingsHub } from './settings-hub.js';
import {
  getCachedSessions,
  getDateGroup,
  openResumePicker,
  importControlGate,
  showSessionCtxMenu,
  compactingBadgeHtml,
  privateIndicatorHtml
} from './sidebar-sessions.js';
import {
  getCachedProjectList,
  getCachedCurrentSlug,
  getProjectAbbrev,
  getCachedFolderMeta,
  isFolderCollapsed,
  toggleFolderCollapsed,
  groupByFolders,
  groupProjects
} from './sidebar-projects.js';
import { showProjectAccessPopover, canManageProjectAccess } from './sidebar-project-access.js';
import { showProjectCtxMenu, showFolderCtxMenu, showEmojiPicker } from './sidebar-projects-menus.js';
import {
  getCurrentDmUserId,
  getCachedDmFavorites,
  getCachedDmUnread,
  getCachedDmRemovedUsers
} from './sidebar-users.js';
import { sessionActivity, rollupActivity, indicatorClass } from './activity-state.js';
import { sessionListAvatarsEnabled, onSessionListAvatarsChange, createSessionAgentAvatar } from './session-list-avatars.js';
import { splitArchived, isArchivedOpen, createArchivedToggle, sendSessionArchive } from './session-archive.js';

import { store } from './store.js';
import { capabilityGate, markControl } from './vendor-registry.js';
import { getWs } from './ws-ref.js';
import { dismissOverlayPanels, closeSidebar } from './sidebar.js';
import { switchProject, getCachedProjects, openAddProjectModal } from './app-projects.js';
import { openDm } from './app-dm.js';
import { showHomeHub, hideHomeHub, isHomeHubVisible } from './app-home-hub.js';
import { openTerminal } from './terminal.js';
import { loadRootDirectory } from './filebrowser.js';
import { renderTeamSections } from './team-view.js';
import { showNavSheet, closeNavSheet, navSheetType, wireNavTabs, NAV_SHEET_EXIT_MS } from './mobile-nav-sheet.js';
import { unreadSlugs, markProjectsRead } from './project-unread.js';
import { showActionSheet } from './mobile-action-sheet.js';
import { showNeedsCount } from './activity-indicator.js';
import { showOverlay } from './overlay.js';

// --- Mobile state ---
var mobileChatSheetOpen = false;
var expandedMobileLoopGroups = new Set();
var expandedMobileLoopRuns = new Set();

// The open phone chat list repaints when "Avatars in session list" changes, as
// the desktop sidebar and Recent Sessions do.
onSessionListAvatarsChange(function () { refreshMobileChatSheet(); });

// The More sheet's Import CLI row presses the palette tile, and is off with it,
// the reason written in the row because a phone shows no title.
function markImportRow(row) {
  if (!row) return;
  var gate = importControlGate();
  markControl(row, gate, "Import CLI");
  var label = row.querySelector(".mobile-more-item-label");
  label.textContent = "Import CLI";
  if (gate.enabled) return;
  var why = document.createElement("span");
  why.className = "mobile-more-item-reason";
  why.textContent = gate.reason;
  label.appendChild(why);
}

store.subscribe(['importRefusal'], function () { markImportRow(document.getElementById("mobile-more-import")); });

export function openMobileSheet(type) {
  var sheet = document.getElementById("mobile-sheet");
  if (!sheet) return;

  var titleEl = sheet.querySelector(".mobile-sheet-title");
  var listEl = sheet.querySelector(".mobile-sheet-list");
  if (!titleEl || !listEl) return;

  // Return file tree to sidebar before clearing (prevents destroying it)
  if (sheet.classList.contains("sheet-files")) {
    var prevFileTree = document.getElementById("file-tree");
    var prevPanel = document.getElementById("sidebar-panel-files");
    if (prevFileTree && prevPanel) prevPanel.appendChild(prevFileTree);
  }
  listEl.innerHTML = "";
  sheet.classList.remove("sheet-files");

  if (type === "projects") {
    titleEl.textContent = "Projects";
    renderSheetProjects(listEl);
  } else if (type === "sessions") {
    titleEl.textContent = "Chat";
    renderSheetSessions(listEl);
  } else if (type === "files") {
    titleEl.textContent = "Files";
    sheet.classList.add("sheet-files");
    var fileTree = document.getElementById("file-tree");
    if (fileTree) {
      listEl.appendChild(fileTree);
      fileTree.classList.remove("hidden");
    }
    loadRootDirectory();
  } else if (type === "team") {
    titleEl.textContent = "Team";
    renderSheetTeam(listEl);
  } else if (type === "more") {
    titleEl.textContent = "More";
    renderSheetMore(listEl);
  }

  // Opens the sheet, or keeps it open and changes what it shows (a nav button
  // while another nav sheet is open): mobile-nav-sheet.js.
  showNavSheet(type, { onClose: onMobileSheetClosed });
  // Always start at the top so the header actions are immediately visible
  if (listEl) listEl.scrollTop = 0;
  refreshIcons();
}

// Duration must match the .closing animation in mobile-nav.css
var SHEET_CLOSE_MS = NAV_SHEET_EXIT_MS;

// The sheet closed, whether by a nav button, the close control, Escape, the
// scrim or a drag.
function onMobileSheetClosed(sheet) {
  mobileChatSheetOpen = false;

  // Return file tree to sidebar if it was moved
  if (sheet.classList.contains("sheet-files")) {
    var fileTree = document.getElementById("file-tree");
    var sidebarFilesPanel = document.getElementById("sidebar-panel-files");
    if (fileTree && sidebarFilesPanel) {
      sidebarFilesPanel.appendChild(fileTree);
    }
  }
  // After the slide-down, unless the sheet was opened again meanwhile.
  setTimeout(function () {
    if (sheet.classList.contains("hidden")) sheet.classList.remove("sheet-files");
  }, SHEET_CLOSE_MS);
}

function closeMobileSheet() {
  closeNavSheet();
}

// Close the sheet and run fn after the close animation completes.
// Use this for session/project switches so the history replay flood
// doesn't begin while the sheet slide-down is still animating.
export function closeMobileSheetThen(fn) {
  var sheet = document.getElementById("mobile-sheet");
  if (!sheet || sheet.classList.contains("hidden")) {
    // Already closed — run immediately
    if (fn) fn();
    return;
  }
  closeMobileSheet();
  setTimeout(fn, SHEET_CLOSE_MS);
}

function renderSheetProjects(listEl, projectsOverride) {
  // Sheet header: [Mark all as read] + [+] button
  var header = document.createElement("div");
  header.className = "mobile-projects-header";
  // Same total as the Projects tab badge; hidden when that badge is.
  var unreadAll = unreadSlugs(projectsOverride || getCachedProjectList());
  if (unreadAll.length > 0) {
    var markAllBtn = document.createElement("button");
    markAllBtn.className = "mobile-projects-mark-read-btn";
    markAllBtn.textContent = "Mark all as read";
    markAllBtn.addEventListener("click", function () { markProjectsRead(unreadAll); });
    header.appendChild(markAllBtn);
  }
  var addBtn = document.createElement("button");
  addBtn.className = "mobile-projects-add-btn";
  addBtn.innerHTML = '<i data-lucide="plus"></i>';
  addBtn.title = "New Project";
  addBtn.addEventListener("click", function () {
    closeMobileSheet();
    setTimeout(function () {
      openAddProjectModal();
    }, 250);
  });
  header.appendChild(addBtn);
  listEl.appendChild(header);

  var projects = projectsOverride || getCachedProjectList();
  var folderMeta = getCachedFolderMeta();
  // Use live store value — getCachedCurrentSlug() lags until renderIconStrip() fires,
  // which causes stale badge/active state when the sheet opens right after a switch.
  var currentSlug = store.get('currentSlug') || getCachedCurrentSlug();

  // Group projects in desktop order: folders appear at the position of their
  // first member, not sorted to the top. Strip worktrees (mobile doesn't show
  // them as separate rows), then use the same groupByFolders() as the desktop
  // icon strip so order always matches.
  var grouped = groupProjects(projects);
  var units = groupByFolders(grouped.parents);

  function renderProjectRow(p, indent) {
    var el = document.createElement("button");
    el.className = "mobile-project-item" + (p.slug === currentSlug ? " active" : "") + (indent ? " mobile-project-item-indent" : "");

    var abbrev = document.createElement("span");
    abbrev.className = "mobile-project-abbrev";
    if (p.icon) {
      renderProjectIcon(p.icon, abbrev, parseEmojis);
    } else {
      abbrev.textContent = getProjectAbbrev(p.name);
    }
    el.appendChild(abbrev);

    var nameSpan = document.createElement("span");
    nameSpan.className = "mobile-project-name";
    nameSpan.textContent = p.name;
    el.appendChild(nameSpan);

    var rowActivityCls = indicatorClass(sessionActivity(p, null, { ignoreUnread: true }));
    if (rowActivityCls) {
      var dot = document.createElement("span");
      dot.className = "mobile-project-processing " + rowActivityCls;
      el.appendChild(dot);
    }
    if (p.unread > 0 && p.slug !== currentSlug) {
      var mBadge = document.createElement("span");
      mBadge.className = "mobile-project-unread";
      mBadge.textContent = p.unread > 99 ? "99+" : String(p.unread);
      el.appendChild(mBadge);
    }

    el.addEventListener("click", function () {
      if (p.slug !== getCachedCurrentSlug()) {
        // Different project — switch first, then open Chat sheet once WS confirms
        if (switchProject) switchProject(p.slug);
      }
      // Open Chat sheet for this project (active or just switched)
      openMobileSheet("sessions");
    });

    // Long-press → project context menu
    (function (proj, rowEl) {
      var lpt = null;
      rowEl.addEventListener("touchstart", function (e) {
        lpt = setTimeout(function () {
          lpt = null;
          showProjectCtxMenu(rowEl, proj.slug, proj.name, proj.icon, "below");
        }, 500);
      }, { passive: true });
      rowEl.addEventListener("touchend", function () { if (lpt) { clearTimeout(lpt); lpt = null; } });
      rowEl.addEventListener("touchmove", function () { if (lpt) { clearTimeout(lpt); lpt = null; } });
      rowEl.addEventListener("contextmenu", function (e) {
        e.preventDefault();
        showProjectCtxMenu(rowEl, proj.slug, proj.name, proj.icon, "below");
      });
    })(p, el);

    return el;
  }

  function renderFolderSection(fn, folderProjects) {
    var meta = folderMeta[fn] || {};
    var collapsed = isFolderCollapsed(fn);
    var isActiveFolder = !collapsed && folderProjects.some(function (fp) { return fp.slug === currentSlug; });
    // Aggregate unread + processing from the project list.
    // Exclude the currently-active project from unread so switching into a
    // project inside a folder clears its contribution to the folder badge.
    var totalUnread = 0;
    for (var fai = 0; fai < folderProjects.length; fai++) {
      if (folderProjects[fai].slug !== currentSlug) {
        totalUnread += (folderProjects[fai].unread || 0);
      }
    }
    // lr-66c118: replaces the open-coded anyProcessing OR-loop above.
    var folderRowActivityCls = indicatorClass(rollupActivity(folderProjects, null, { ignoreUnread: true }));

    // Folder header row
    var headerEl = document.createElement("button");
    headerEl.className = "mobile-folder-header" + (isActiveFolder ? " active" : "");

    var iconWrap = document.createElement("span");
    iconWrap.className = "mobile-folder-icon-wrap";
    iconWrap.innerHTML = '<i data-lucide="folder"></i>';
    if (meta.icon) {
      var overlay = document.createElement("span");
      overlay.className = "mobile-folder-emoji-overlay";
      renderProjectIcon(meta.icon, overlay, parseEmojis);
      iconWrap.appendChild(overlay);
    }
    headerEl.appendChild(iconWrap);

    var fnLabel = document.createElement("span");
    fnLabel.className = "mobile-folder-name";
    fnLabel.textContent = fn;
    headerEl.appendChild(fnLabel);

    var chevron = document.createElement("span");
    chevron.className = "mobile-folder-chevron" + (collapsed ? "" : " open");
    chevron.innerHTML = '<i data-lucide="chevron-right"></i>';
    headerEl.appendChild(chevron);

    if (folderRowActivityCls) {
      var fdot = document.createElement("span");
      fdot.className = "mobile-project-processing " + folderRowActivityCls;
      headerEl.appendChild(fdot);
    }
    if (totalUnread > 0) {
      var fbadge = document.createElement("span");
      fbadge.className = "mobile-project-unread";
      fbadge.textContent = totalUnread > 99 ? "99+" : String(totalUnread);
      headerEl.appendChild(fbadge);
    }

    listEl.appendChild(headerEl);

    // Children container
    var childrenEl = document.createElement("div");
    childrenEl.className = "mobile-folder-children" + (collapsed ? " hidden" : "");
    for (var fi = 0; fi < folderProjects.length; fi++) {
      childrenEl.appendChild(renderProjectRow(folderProjects[fi], true));
    }
    listEl.appendChild(childrenEl);

    // Toggle on click
    headerEl.addEventListener("click", function () {
      var nowCollapsed = toggleFolderCollapsed(fn);
      chevron.className = "mobile-folder-chevron" + (nowCollapsed ? "" : " open");
      if (nowCollapsed) {
        childrenEl.classList.add("hidden");
      } else {
        childrenEl.classList.remove("hidden");
      }
    });

    // Long-press → folder context menu
    (function (fName, fEl) {
      var lpt = null;
      fEl.addEventListener("touchstart", function (e) {
        lpt = setTimeout(function () {
          lpt = null;
          showFolderCtxMenu(fEl, fName);
        }, 500);
      }, { passive: true });
      fEl.addEventListener("touchend", function () { if (lpt) { clearTimeout(lpt); lpt = null; } });
      fEl.addEventListener("touchmove", function () { if (lpt) { clearTimeout(lpt); lpt = null; } });
      fEl.addEventListener("contextmenu", function (e) {
        e.preventDefault();
        showFolderCtxMenu(fEl, fName);
      });
    })(fn, headerEl);
  }

  // Render in desktop order: folders at position of their first member
  for (var ui = 0; ui < units.length; ui++) {
    var unit = units[ui];
    if (unit.type === 'folder') {
      renderFolderSection(unit.name, unit.projects);
    } else {
      listEl.appendChild(renderProjectRow(unit.project, false));
    }
  }
}

function renderSheetSessions(listEl) {
  // --- Project header (display only) + [⋯] action button ---
  // Use store.get('currentSlug') directly — getCachedCurrentSlug() is stale
  // until renderIconStrip() runs, which may not have happened yet after a
  // project switch (causing the header to show the previous project's icon/name).
  var currentProject = null;
  var liveSlug = store.get('currentSlug') || getCachedCurrentSlug();
  for (var pi = 0; pi < getCachedProjectList().length; pi++) {
    if (getCachedProjectList()[pi].slug === liveSlug) {
      currentProject = getCachedProjectList()[pi];
      break;
    }
  }

  var chatHeader = document.createElement("div");
  chatHeader.className = "mobile-chat-project-header";

  if (currentProject) {
    // Icon + name are a button that opens the project action sheet
    var projHeaderBtn = document.createElement("button");
    projHeaderBtn.className = "mobile-chat-project-titlearea";
    projHeaderBtn.title = "Switch project";
    projHeaderBtn.addEventListener("click", function () {
      openMobileSheet("projects");
    });

    var projIcon = document.createElement("span");
    projIcon.className = "mobile-chat-project-icon";
    if (currentProject.icon) {
      renderProjectIcon(currentProject.icon, projIcon, parseEmojis);
    } else {
      projIcon.textContent = getProjectAbbrev(currentProject.name);
    }
    projHeaderBtn.appendChild(projIcon);

    var projName = document.createElement("span");
    projName.className = "mobile-chat-project-name";
    projName.textContent = currentProject.name;
    projHeaderBtn.appendChild(projName);

    chatHeader.appendChild(projHeaderBtn);
  }

  // [⋯] button → project action mini-sheet
  var moreBtn = document.createElement("button");
  moreBtn.className = "mobile-chat-project-more";
  moreBtn.innerHTML = '<i data-lucide="ellipsis"></i>';
  moreBtn.title = "Project actions";
  moreBtn.addEventListener("click", function () {
    showChatProjectActionSheet(currentProject, moreBtn);
  });
  chatHeader.appendChild(moreBtn);

  listEl.appendChild(chatHeader);

  // --- Session list ---
  var sessionListEl = document.createElement("div");
  sessionListEl.className = "mobile-chat-session-list";
  listEl.appendChild(sessionListEl);

  // Track that chat sheet is open
  mobileChatSheetOpen = true;

  // Render sessions for current project
  renderMobileSessionsInto(sessionListEl);
  refreshIcons();
}

// Show a mini action sheet for current project actions (replaces old chips + context menu)
// anchorEl: the visible control the picker and the access popover hang from.
function showChatProjectActionSheet(proj, anchorEl) {
  var actions = [];

  function addAction(icon, label, handler) {
    actions.push({ icon: icon, label: label, handler: handler });
  }

  if (proj) {
    if (canOpenProjectSettings(store.get('permissions'))) {
      addAction("settings", "Project Settings", function () {
        setTimeout(function () {
          openProjectSettings(proj.slug, {
            slug: proj.slug, name: proj.name, icon: proj.icon,
            projectOwnerId: store.get('currentProjectOwnerId'),
            ownerLocked: store.get('ownerLocked')
          });
        }, 250);
      });
    }

    // Anchored to the visible "..." button: the icon strip is hidden on a phone.
    addAction("smile", "Set Icon", function () {
      setTimeout(function () { showEmojiPicker(proj.slug, anchorEl); }, 250);
    });

    addAction("bot", "Set Preferred Agent", function () {
      setTimeout(function () { openAgentPickerForPreferred(proj.slug); }, 250);
    });

    // Manage Access: multi-user only, and the same owner/admin gate as the
    // desktop project menu; it opens the same access popover.
    if (store.get('isMultiUser') && canManageProjectAccess(proj.slug)) {
      addAction("users", "Manage Access", function () {
        setTimeout(function () { showProjectAccessPopover(anchorEl, proj.slug); }, 250);
      });
    }
  }

  showActionSheet({ actions: actions });
}

// Rename from the phone list. The desktop rename edits the desktop list in place,
// which a phone does not show, and the open list is rebuilt on every session
// update, so a dialog is used: it survives the rebuild.
function promptMobileSessionRename(sessionId, currentTitle) {
  var handle = null;
  var input = document.createElement("input");
  input.type = "text";
  input.className = "session-rename-input";
  input.value = currentTitle || "New Session";
  input.setAttribute("aria-label", "Session name");

  var cancel = document.createElement("button");
  cancel.className = "confirm-btn confirm-cancel";
  cancel.textContent = "Cancel";
  var save = document.createElement("button");
  save.className = "confirm-btn confirm-ok";
  save.textContent = "Rename";
  var actions = document.createElement("div");
  actions.className = "confirm-actions";
  actions.appendChild(cancel);
  actions.appendChild(save);

  var text = document.createElement("div");
  text.className = "confirm-text";
  text.textContent = "Rename session";

  function commit() {
    var newTitle = input.value.trim();
    handle.close();
    if (newTitle && newTitle !== currentTitle && getWs() && store.get('connected')) {
      getWs().send(JSON.stringify({ type: "rename_session", id: sessionId, title: newTitle }));
    }
  }
  cancel.addEventListener("click", function () { handle.close(); });
  save.addEventListener("click", commit);
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
  });

  handle = showOverlay({ kind: "modal", content: [text, input, actions], closeLabel: "Cancel" });
  input.focus();
  input.select();
}

// Helper: create a mobile session row: the session button plus its actions
// control. The control is a sibling, not a child, because a button cannot hold a
// button.
function createMobileSessionItem(s) {
  var row = document.createElement("div");
  row.className = "mobile-session-row";
  row.appendChild(createMobileSessionButton(s));

  var actionsBtn = document.createElement("button");
  actionsBtn.className = "mobile-session-row-actions";
  actionsBtn.title = "Session actions";
  actionsBtn.setAttribute("aria-label", "Session actions");
  actionsBtn.innerHTML = iconHtml("ellipsis");
  actionsBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    showSessionCtxMenu(actionsBtn, s.id, s.title, s.cliSessionId, s, {
      onRename: promptMobileSessionRename,
      opener: actionsBtn
    });
  });
  row.appendChild(actionsBtn);
  return row;
}

function createMobileSessionButton(s) {
  var el = document.createElement("button");
  el.className = "mobile-session-item" + (s.active ? " active" : "");

  // With avatars on, the agent's avatar leads the row, before the processing dot.
  if (s.agentName && sessionListAvatarsEnabled()) {
    el.appendChild(createSessionAgentAvatar(s.agentName));
  }

  // Processing dot (left side, before title)
  var msiActivityState = sessionActivity(s, store.get('myUserId'));
  var msiActivityCls = indicatorClass(msiActivityState);
  if (msiActivityCls) {
    var dot = document.createElement("span");
    dot.className = "mobile-session-processing " + msiActivityCls;
    dot.title = msiActivityState.label;
    el.appendChild(dot);
  }

  // The same compacting and private indicators the desktop row draws, in the
  // same order.
  el.insertAdjacentHTML("beforeend", compactingBadgeHtml(s) + privateIndicatorHtml(s));

  // lr-7db0 — agent badge for sessions cast as a named agent. Icon-only with
  // the agent name in `title`, matching desktop sidebar-sessions.js. Built as
  // a span via innerHTML to reuse iconHtml() the same way desktop does, then
  // appended before the title node so the agent name does not leak into the
  // text node (mobile reads .textContent for window-title sync).
  if (s.agentName && !sessionListAvatarsEnabled()) {
    var agentBadge = document.createElement("span");
    agentBadge.className = "session-agent-badge";
    agentBadge.title = "Agent: " + s.agentName;
    agentBadge.innerHTML = iconHtml("bot");
    el.appendChild(agentBadge);
  }

  if (s.keepAlive) {
    var pinBadge = document.createElement("span");
    pinBadge.className = "session-keepalive-badge";
    pinBadge.title = "Kept alive: not ended when idle";
    pinBadge.innerHTML = iconHtml("pin");
    el.appendChild(pinBadge);
  }

  var titleSpan = document.createElement("span");
  titleSpan.className = "mobile-session-title";
  titleSpan.appendChild(document.createTextNode(s.title || "New Session"));
  el.appendChild(titleSpan);

  // Unread badge (right side)
  if (s.unread > 0 && !s.active) {
    var badge = document.createElement("span");
    badge.className = "mobile-session-unread";
    badge.textContent = s.unread > 99 ? "99+" : String(s.unread);
    el.appendChild(badge);
  }

  (function (id) {
    el.addEventListener("click", function () {
      if (dismissOverlayPanels) dismissOverlayPanels();
      closeMobileSheetThen(function () {
        if (getWs() && store.get('connected')) {
          getWs().send(JSON.stringify({ type: "switch_session", id: id }));
        }
      });
    });
  })(s.id);

  return el;
}

// Helper: create a mobile loop child element (individual session inside a group)
function createMobileLoopChild(s) {
  var el = document.createElement("button");
  el.className = "mobile-loop-child" + (s.active ? " active" : "");

  var mlcActivityCls = indicatorClass(sessionActivity(s, store.get('myUserId')));
  if (mlcActivityCls) {
    var dot = document.createElement("span");
    dot.className = "mobile-session-processing " + mlcActivityCls;
    el.appendChild(dot);
  }

  var textSpan = document.createElement("span");
  textSpan.className = "mobile-session-title";
  if (s.loop) {
    var isRalphChild = s.loop.source === "ralph";
    var roleName = s.loop.role === "crafting" ? "Crafting" : s.loop.role === "judge" ? "Judge" : (isRalphChild ? "Coder" : "Run");
    var iterSuffix = s.loop.role === "crafting" ? "" : " #" + s.loop.iteration;
    var roleCls = s.loop.role === "crafting" ? " crafting" : (!isRalphChild ? " scheduled" : "");
    var badge = document.createElement("span");
    badge.className = "mobile-loop-role-badge" + roleCls;
    badge.textContent = roleName + iterSuffix;
    textSpan.appendChild(badge);
  }
  el.appendChild(textSpan);

  (function (id) {
    el.addEventListener("click", function () {
      if (dismissOverlayPanels) dismissOverlayPanels();
      closeMobileSheetThen(function () {
        if (getWs() && store.get('connected')) {
          getWs().send(JSON.stringify({ type: "switch_session", id: id }));
        }
      });
    });
  })(s.id);

  return el;
}

// Helper: create a mobile loop run sub-group (collapsible time group)
function createMobileLoopRun(parentGk, startedAtKey, sessions, isRalph) {
  var runGk = parentGk + ":" + startedAtKey;
  var expanded = expandedMobileLoopRuns.has(runGk);
  var startedAt = Number(startedAtKey);
  var timeLabel = startedAt ? new Date(startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Unknown";

  var hasActive = false;
  var latestSession = sessions[0];
  for (var i = 0; i < sessions.length; i++) {
    if (sessions[i].active) hasActive = true;
    if ((sessions[i].lastActivity || 0) > (latestSession.lastActivity || 0)) {
      latestSession = sessions[i];
    }
  }
  // lr-66c118: replaces the open-coded anyProcessing OR-loop above.
  var runRowActivityCls = indicatorClass(rollupActivity(sessions, store.get('myUserId')));

  var wrapper = document.createElement("div");
  wrapper.className = "mobile-loop-run-wrapper";

  var header = document.createElement("button");
  header.className = "mobile-loop-run" + (hasActive ? " active" : "") + (expanded ? " expanded" : "") + (isRalph ? "" : " scheduled");

  var chevron = document.createElement("span");
  chevron.className = "mobile-loop-chevron";
  chevron.innerHTML = iconHtml("chevron-right");
  header.appendChild(chevron);

  var label = document.createElement("span");
  label.className = "mobile-loop-run-time";
  var labelHtml = "";
  if (runRowActivityCls) {
    labelHtml += '<span class="mobile-session-processing ' + runRowActivityCls + '"></span> ';
  }
  labelHtml += escapeHtml(timeLabel);
  label.innerHTML = labelHtml;
  header.appendChild(label);

  var countBadge = document.createElement("span");
  countBadge.className = "mobile-loop-count" + (isRalph ? "" : " scheduled");
  countBadge.textContent = String(sessions.length);
  header.appendChild(countBadge);

  header.addEventListener("click", (function (rk) {
    return function (e) {
      e.stopPropagation();
      if (expandedMobileLoopRuns.has(rk)) {
        expandedMobileLoopRuns.delete(rk);
      } else {
        expandedMobileLoopRuns.add(rk);
      }
      refreshMobileChatSheet();
    };
  })(runGk));

  wrapper.appendChild(header);

  if (expanded) {
    var childContainer = document.createElement("div");
    childContainer.className = "mobile-loop-children";
    for (var k = 0; k < sessions.length; k++) {
      childContainer.appendChild(createMobileLoopChild(sessions[k]));
    }
    wrapper.appendChild(childContainer);
  }

  return wrapper;
}

// Helper: create a mobile loop group element (collapsible group header)
function createMobileLoopGroup(loopId, children, groupKey) {
  var gk = groupKey || loopId;

  // Sub-group children by startedAt (each run)
  var runMap = {};
  for (var i = 0; i < children.length; i++) {
    var runKey = String(children[i].loop && children[i].loop.startedAt || 0);
    if (!runMap[runKey]) runMap[runKey] = [];
    runMap[runKey].push(children[i]);
  }
  var runKeys = Object.keys(runMap);

  // Sort each run's children by iteration then role
  for (var ri = 0; ri < runKeys.length; ri++) {
    runMap[runKeys[ri]].sort(function (a, b) {
      var ai = (a.loop && a.loop.iteration) || 0;
      var bi = (b.loop && b.loop.iteration) || 0;
      if (ai !== bi) return ai - bi;
      var ar = (a.loop && a.loop.role === "judge") ? 1 : 0;
      var br = (b.loop && b.loop.role === "judge") ? 1 : 0;
      return ar - br;
    });
  }

  // Sort runs by startedAt descending (newest first)
  runKeys.sort(function (a, b) { return Number(b) - Number(a); });

  var expanded = expandedMobileLoopGroups.has(gk);
  var hasActive = false;
  var latestSession = children[0];
  for (var ci = 0; ci < children.length; ci++) {
    if (children[ci].active) hasActive = true;
    if ((children[ci].lastActivity || 0) > (latestSession.lastActivity || 0)) {
      latestSession = children[ci];
    }
  }
  // lr-66c118: replaces the open-coded anyProcessing OR-loop above.
  var groupRowActivityCls = indicatorClass(rollupActivity(children, store.get('myUserId')));

  var loopName = (children[0].loop && children[0].loop.name) || "Loop";
  var isRalph = children[0].loop && children[0].loop.source === "ralph";
  var isCrafting = false;
  for (var j = 0; j < children.length; j++) {
    if (children[j].loop && children[j].loop.role === "crafting") isCrafting = true;
  }
  var runCount = runKeys.length;

  var wrapper = document.createElement("div");
  wrapper.className = "mobile-loop-wrapper";

  // Group header row
  var header = document.createElement("button");
  header.className = "mobile-loop-group" + (hasActive ? " active" : "") + (expanded ? " expanded" : "") + (isRalph ? "" : " scheduled");

  var chevron = document.createElement("span");
  chevron.className = "mobile-loop-chevron";
  chevron.innerHTML = iconHtml("chevron-right");
  header.appendChild(chevron);

  var iconSpan = document.createElement("span");
  var groupIcon = isRalph ? "repeat" : "calendar-clock";
  iconSpan.className = "mobile-loop-icon" + (isRalph ? "" : " scheduled");
  iconSpan.innerHTML = iconHtml(groupIcon);
  header.appendChild(iconSpan);

  if (groupRowActivityCls) {
    var dot = document.createElement("span");
    dot.className = "mobile-session-processing " + groupRowActivityCls;
    header.appendChild(dot);
  }

  var nameSpan = document.createElement("span");
  nameSpan.className = "mobile-loop-name";
  nameSpan.textContent = loopName;
  header.appendChild(nameSpan);

  if (isCrafting && children.length === 1) {
    var craftBadge = document.createElement("span");
    craftBadge.className = "mobile-loop-badge crafting";
    craftBadge.textContent = "Crafting";
    header.appendChild(craftBadge);
  } else {
    var countBadge = document.createElement("span");
    countBadge.className = "mobile-loop-count" + (isRalph ? "" : " scheduled");
    var countLabel = runCount === 1 ? String(children.length) : runCount + (runCount === 1 ? " run" : " runs");
    countBadge.textContent = countLabel;
    header.appendChild(countBadge);
  }

  // Chevron toggles expansion
  header.addEventListener("click", (function (lid) {
    return function (e) {
      e.stopPropagation();
      if (expandedMobileLoopGroups.has(lid)) {
        expandedMobileLoopGroups.delete(lid);
      } else {
        expandedMobileLoopGroups.add(lid);
      }
      refreshMobileChatSheet();
    };
  })(gk));

  wrapper.appendChild(header);

  // Expanded: show runs
  if (expanded) {
    var childContainer = document.createElement("div");
    childContainer.className = "mobile-loop-children";

    if (runCount === 1) {
      var singleRun = runMap[runKeys[0]];
      for (var sk = 0; sk < singleRun.length; sk++) {
        childContainer.appendChild(createMobileLoopChild(singleRun[sk]));
      }
    } else {
      for (var rk = 0; rk < runKeys.length; rk++) {
        childContainer.appendChild(createMobileLoopRun(gk, runKeys[rk], runMap[runKeys[rk]], isRalph));
      }
    }

    wrapper.appendChild(childContainer);
  }

  return wrapper;
}

function renderMateMobileActions(container) {
  var newSessionBtn = document.createElement("button");
  newSessionBtn.className = "mobile-session-new";
  newSessionBtn.innerHTML = '<i data-lucide="plus" style="width:16px;height:16px"></i> New session';
  newSessionBtn.addEventListener("click", function () {
    if (getWs() && store.get('connected')) {
      getWs().send(JSON.stringify({ type: "new_session" }));
    }
    closeMobileSheet();
  });
  container.appendChild(newSessionBtn);

  // removed: mates — no mate session list

  refreshIcons();
}

// Helper: render sorted sessions into a container with date groups (with loop session grouping)
function renderMobileSessionsInto(container) {
  // Action grid: 2-column layout for the top action buttons
  var actionGrid = document.createElement("div");
  actionGrid.className = "mobile-session-actions";

  var isDmMode = store.get('dmMode');
  // Agent Chat needs the agent to take a named identity (the agentInjection
  // capability); otherwise the entry stays visible, disabled, with the reason.
  var agentGate = capabilityGate('agentInjection');

  // Row 1: New session
  var newBtn = document.createElement("button");
  newBtn.className = "mobile-session-new";
  newBtn.innerHTML = '<i data-lucide="plus" style="width:16px;height:16px"></i> New session';
  newBtn.addEventListener("click", function () {
    if (getWs() && store.get('connected')) {
      getWs().send(JSON.stringify({ type: "new_session" }));
    }
    closeMobileSheet();
  });
  actionGrid.appendChild(newBtn);

  // Row 2: Agent chat (full picker) — hidden in dmMode, disabled when the
  // agent cannot take a named identity
  if (!isDmMode) {
    var agentBtn = document.createElement("button");
    agentBtn.className = "mobile-session-new";
    agentBtn.innerHTML = '<i data-lucide="message-circle-plus" style="width:16px;height:16px"></i> Agent chat';
    if (!agentGate.enabled) {
      agentBtn.disabled = true;
      agentBtn.title = agentGate.reason;
    }
    agentBtn.addEventListener("click", function () {
      closeMobileSheet();
      setTimeout(function () { openAgentPicker(); }, 250);
    });
    actionGrid.appendChild(agentBtn);
  }

  // Row 3 (optional): preferred agent quick-launch — only when set, no placeholder
  if (!isDmMode) {
    var currentSlugMobile = store.get('currentSlug');
    var preferredAgentMobile = null;
    if (currentSlugMobile) {
      var allProjsMobile = getCachedProjects();
      for (var mpai = 0; mpai < allProjsMobile.length; mpai++) {
        if (allProjsMobile[mpai].slug === currentSlugMobile) {
          preferredAgentMobile = allProjsMobile[mpai].preferredAgent || null;
          break;
        }
      }
    }
    if (preferredAgentMobile) {
      var prefBtn = document.createElement("button");
      prefBtn.className = "mobile-session-new";
      prefBtn.innerHTML = '<i data-lucide="bot" style="width:16px;height:16px"></i> ' + escapeHtml(preferredAgentMobile.name);
      if (!agentGate.enabled) {
        prefBtn.disabled = true;
        prefBtn.title = agentGate.reason;
      }
      prefBtn.addEventListener("click", function () {
        closeMobileSheet();
        setTimeout(function () {
          var ws = getWs();
          if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({
              type: "new_session",
              agentName: preferredAgentMobile.name,
              agentKind: preferredAgentMobile.kind,
              agentPluginName: preferredAgentMobile.pluginName || null,
            }));
          }
        }, 250);
      });
      actionGrid.appendChild(prefBtn);
    }
  }

  container.appendChild(actionGrid);

  // Partition: loop sessions vs normal sessions (same logic as desktop renderSessionList)
  var split = splitArchived(getCachedSessions());
  var sessions = split.main;
  var archivedSessions = split.archived.slice().sort(function (a, b) { return (b.lastActivity || 0) - (a.lastActivity || 0); });
  var loopGroups = {};
  var normalSessions = [];
  for (var i = 0; i < sessions.length; i++) {
    var s = sessions[i];
    if (s.loop && s.loop.loopId && s.loop.role === "crafting" && s.loop.source !== "ralph") {
      continue;
    } else if (s.loop && s.loop.loopId) {
      var startedAt = s.loop.startedAt || 0;
      var dateStr = startedAt ? new Date(startedAt).toISOString().slice(0, 10) : "unknown";
      var groupKey = s.loop.loopId + ":" + dateStr;
      if (!loopGroups[groupKey]) loopGroups[groupKey] = [];
      loopGroups[groupKey].push(s);
    } else {
      normalSessions.push(s);
    }
  }

  // Build virtual items
  var items = [];
  for (var j = 0; j < normalSessions.length; j++) {
    items.push({ type: "session", data: normalSessions[j], lastActivity: normalSessions[j].lastActivity || 0 });
  }
  var groupKeys = Object.keys(loopGroups);
  for (var k = 0; k < groupKeys.length; k++) {
    var gk = groupKeys[k];
    var children = loopGroups[gk];
    var realLoopId = children[0].loop.loopId;
    var maxActivity = 0;
    for (var m = 0; m < children.length; m++) {
      var act = children[m].lastActivity || 0;
      if (act > maxActivity) maxActivity = act;
    }
    items.push({ type: "loop", loopId: realLoopId, groupKey: gk, children: children, lastActivity: maxActivity });
  }

  // Sort by lastActivity descending
  items.sort(function (a, b) {
    var aBookmarked = !!(a.type === "loop" ? false : a.data && a.data.bookmarked);
    var bBookmarked = !!(b.type === "loop" ? false : b.data && b.data.bookmarked);
    if (aBookmarked !== bBookmarked) return aBookmarked ? -1 : 1;
    return (b.lastActivity || 0) - (a.lastActivity || 0);
  });

  var bookmarkedItems = [];
  var regularItems = [];
  for (var n = 0; n < items.length; n++) {
    var item = items[n];
    if (item.type === "session" && item.data && item.data.bookmarked) {
      bookmarkedItems.push(item);
    } else {
      regularItems.push(item);
    }
  }

  if (bookmarkedItems.length > 0) {
    var bookmarkedHeader = document.createElement("div");
    bookmarkedHeader.className = "mobile-sheet-group";
    bookmarkedHeader.textContent = "Favorites";
    container.appendChild(bookmarkedHeader);

    for (var bi = 0; bi < bookmarkedItems.length; bi++) {
      container.appendChild(createMobileSessionItem(bookmarkedItems[bi].data));
    }

    // Thin rule separating favorites from the rest of the session list
    if (regularItems.length > 0) {
      var favDivider = document.createElement("hr");
      favDivider.className = "mobile-sheet-divider";
      container.appendChild(favDivider);
    }
  }

  var currentGroup = "";
  for (var ri = 0; ri < regularItems.length; ri++) {
    var item = regularItems[ri];
    var group = getDateGroup(item.lastActivity || 0);
    if (group !== currentGroup) {
      currentGroup = group;
      if (group !== "Today") {
        var header = document.createElement("div");
        header.className = "mobile-sheet-group";
        header.textContent = group;
        container.appendChild(header);
      }
    }
    if (item.type === "loop") {
      container.appendChild(createMobileLoopGroup(item.loopId, item.children, item.groupKey));
    } else {
      container.appendChild(createMobileSessionItem(item.data));
    }
  }

  // Archived sessions: a visible toggle; open, each row has an Unarchive button.
  if (archivedSessions.length > 0) {
    container.appendChild(createArchivedToggle(archivedSessions.length, "mobile-archived-toggle", refreshMobileChatSheet));
    if (isArchivedOpen()) {
      archivedSessions.forEach(function (a) {
        var row = createMobileSessionItem(a);
        var restore = document.createElement("button");
        restore.className = "session-unarchive-btn";
        restore.textContent = "Unarchive";
        restore.addEventListener("click", function (e) {
          e.stopPropagation();
          sendSessionArchive(a.id, false);
        });
        row.appendChild(restore);
        container.appendChild(row);
      });
    }
  }
}

// Refresh mobile chat sheet when session data updates (called from renderSessionList)
export function refreshMobileChatSheet() {
  if (!mobileChatSheetOpen) return;
  var sheet = document.getElementById("mobile-sheet");
  if (!sheet || sheet.classList.contains("hidden")) {
    mobileChatSheetOpen = false;
    return;
  }
  var sessionListEl = sheet.querySelector(".mobile-chat-session-list");
  if (!sessionListEl) return;

  // Update chips: active state and processing dots
  var chips = sheet.querySelectorAll(".mobile-chat-chip");
  for (var i = 0; i < chips.length; i++) {
    var chip = chips[i];
    chip.classList.remove("active");

    // Update active state
    var isDmActive = !!getCurrentDmUserId();
    if (chip.dataset.type === "project" && chip.dataset.slug === getCachedCurrentSlug() && !isDmActive) {
      chip.classList.add("active");
    } else if (chip.dataset.type === "mate" && chip.dataset.mateId === getCurrentDmUserId()) {
      chip.classList.add("active");
    }

    // Update processing dot: same class as icon strip
    var statusDot = chip.querySelector(".icon-strip-status");
    if (statusDot) {
      var chipProject = null;
      var allProjects = getCachedProjects() || [];
      var lookupSlug = chip.dataset.type === "mate" ? ("mate-" + chip.dataset.mateId) : chip.dataset.slug;
      for (var pi = 0; pi < allProjects.length; pi++) {
        if (allProjects[pi].slug === lookupSlug) {
          chipProject = allProjects[pi];
          break;
        }
      }
      // lr-66c118: chip dot is project-level — isProcessing-only (no alert
      // tone here, matching every other project-level dot in this module).
      statusDot.classList.remove("processing", "alert", "other");
      var chipActivityCls = indicatorClass(sessionActivity(chipProject, null, { ignoreUnread: true }));
      if (chipActivityCls) statusDot.classList.add(chipActivityCls);
    }
  }

  // Re-render sessions for current context
  sessionListEl.innerHTML = "";
  if (getCurrentDmUserId()) {
    renderMateMobileActions(sessionListEl);
  } else {
    renderMobileSessionsInto(sessionListEl);
  }

  refreshIcons();
}

function renderSheetTeam(listEl) {
  renderTeamSections(listEl);
}

function renderSheetMore(listEl) {
  function addDivider() {
    var hr = document.createElement("div");
    hr.className = "mobile-sheet-divider";
    listEl.appendChild(hr);
  }

  // A counted row carries the shared count badge on its icon.
  function addItem(icon, label, handler, counted) {
    var btn = document.createElement("button");
    btn.className = "mobile-more-item";
    var mark = '<i data-lucide="' + icon + '"></i>';
    if (counted) mark = '<span class="count-badge-anchor">' + mark + '<span class="count-badge hidden" aria-hidden="true"></span></span>';
    btn.innerHTML = mark + '<span class="mobile-more-item-label">' + label + '</span>';
    btn.addEventListener("click", handler);
    listEl.appendChild(btn);
    return btn;
  }

  // A tool with a button elsewhere in the page is that button, pressed once the
  // sheet has gone.
  function pressAfterClose(id) {
    closeMobileSheet();
    var btn = document.getElementById(id);
    if (btn) setTimeout(function () { btn.click(); }, 250);
  }

  // --- Section 1: Tools (driven from SESSION_TOOLS registry) ---
  // File browser and terminal need special mobile handlers; everything
  // else is proxied through the palette button ID.
  addItem("folder-tree", "Files", function () {
    closeMobileSheet();
    setTimeout(function () { openMobileSheet("files"); }, 250);
  });
  addItem("square-terminal", "Terminal", function () {
    closeMobileSheet();
    openTerminal();
  });
  var sessionTools = getSessionTools();
  var SPECIAL_IDS = { "file-browser-btn": true, "terminal-sidebar-btn": true };
  for (var ti = 0; ti < sessionTools.length; ti++) {
    (function (tool) {
      if (SPECIAL_IDS[tool.id]) return;
      var isImport = tool.id === "import-cli-btn";
      var row = addItem(tool.icon, tool.label, function () {
        if (isImport && !importControlGate().enabled) return;
        pressAfterClose(tool.id);
      });
      if (isImport) {
        row.id = "mobile-more-import";
        markImportRow(row);
      }
    })(sessionTools[ti]);
  }

  // Their header buttons are in the top bar, which a phone does not show.
  var activityItem = addItem("inbox", "Activity", function () { pressAfterClose("activity-btn"); }, true);
  activityItem.id = "mobile-more-activity";
  showNeedsCount(activityItem, "Activity");
  addItem("activity", "Diagnostics", function () { pressAfterClose("diagnostics-panel-btn"); });

  addDivider();

  // --- Section 2: Settings ---
  // One entry. Every setting, the user's, the project's and the server's, is
  // reached from the Settings list it opens; none is edited in this sheet.
  var settingsItem = addItem("settings", "Settings", function () {
    closeMobileSheet();
    openSettingsHub();
  });
  settingsItem.insertAdjacentHTML("beforeend", '<i data-lucide="chevron-right"></i>');

  // --- Section 3: App ---
  if (!document.documentElement.classList.contains("pwa-standalone")) {
    addDivider();
    addItem("smartphone", "Open as app", function () {
      closeMobileSheet();
      var installPill = document.getElementById("pwa-install-pill");
      if (installPill) setTimeout(function () { installPill.click(); }, 250);
    });
  }
}

export function initSidebarMobile() {

  // The close control, the scrim and Escape close the sheet through the shared
  // overlay component (mobile-nav-sheet.js).
  var mobileSheet = document.getElementById("mobile-sheet");
  if (mobileSheet) {
    var sheetBackdrop = mobileSheet.querySelector(".overlay-modal-backdrop");

    // --- Drag to dismiss sheet ---
    var sheetHandle = mobileSheet.querySelector(".mobile-sheet-handle");
    var sheetContent = mobileSheet.querySelector(".mobile-sheet-content");
    if (sheetHandle && sheetContent) {
      var dragStartY = 0;
      var dragging = false;

      sheetHandle.addEventListener("touchstart", function (e) {
        dragStartY = e.touches[0].clientY;
        dragging = true;
        sheetContent.style.transition = "none";
      }, { passive: true });

      mobileSheet.addEventListener("touchmove", function (e) {
        if (!dragging) return;
        var deltaY = e.touches[0].clientY - dragStartY;
        if (deltaY < 0) deltaY = 0;
        sheetContent.style.transform = "translateY(" + deltaY + "px)";
        if (sheetBackdrop) {
          var opacity = Math.max(0, 1 - deltaY / (sheetContent.offsetHeight * 0.5));
          sheetBackdrop.style.opacity = opacity;
        }
      }, { passive: true });

      mobileSheet.addEventListener("touchend", function () {
        if (!dragging) return;
        dragging = false;
        var currentY = parseFloat(sheetContent.style.transform.replace(/[^0-9.-]/g, "")) || 0;
        var threshold = sheetContent.offsetHeight * 0.3;

        if (currentY > threshold) {
          sheetContent.style.transition = "transform 0.22s ease-in";
          sheetContent.style.transform = "translateY(100%)";
          if (sheetBackdrop) {
            sheetBackdrop.style.transition = "opacity 0.22s ease-in";
            sheetBackdrop.style.opacity = "0";
          }
          setTimeout(function () {
            sheetContent.style.transition = "";
            sheetContent.style.transform = "";
            if (sheetBackdrop) {
              sheetBackdrop.style.transition = "";
              sheetBackdrop.style.opacity = "";
            }
            // Close without animation since we already animated
            closeNavSheet({ immediate: true });
          }, 230);
        } else {
          sheetContent.style.transition = "transform 0.2s ease-out";
          sheetContent.style.transform = "translateY(0)";
          if (sheetBackdrop) {
            sheetBackdrop.style.transition = "opacity 0.2s ease-out";
            sheetBackdrop.style.opacity = "";
          }
          setTimeout(function () {
            sheetContent.style.transition = "";
            sheetContent.style.transform = "";
            if (sheetBackdrop) {
              sheetBackdrop.style.transition = "";
              sheetBackdrop.style.opacity = "";
            }
          }, 200);
        }
      }, { passive: true });
    }
  }

  // --- Mobile tab bar ---
  var mobileTabBar = document.getElementById("mobile-tab-bar");
  var mobileTabs = mobileTabBar ? mobileTabBar.querySelectorAll(".mobile-tab") : [];
  var mobileHomeBtn = document.getElementById("mobile-home-btn");

  function setMobileTabActive(tabName) {
    for (var i = 0; i < mobileTabs.length; i++) {
      if (mobileTabs[i].dataset.tab === tabName) {
        mobileTabs[i].classList.add("active");
      } else {
        mobileTabs[i].classList.remove("active");
      }
    }
    if (mobileHomeBtn) {
      if (tabName === "home") {
        mobileHomeBtn.classList.add("active");
      } else {
        mobileHomeBtn.classList.remove("active");
      }
    }
  }

  // One rule for every nav sheet: the open sheet's button closes it, another
  // button switches to its own sheet.
  wireNavTabs(mobileTabs, {
    open: function (type, tabName) {
      openMobileSheet(type);
      setMobileTabActive(tabName);
    },
    close: closeMobileSheet,
  });

  if (mobileHomeBtn) {
    mobileHomeBtn.addEventListener("click", function () {
      // The nav stays in view under a sheet, so the full-screen view replaces it.
      closeMobileSheet();
      closeSidebar();
      if (isHomeHubVisible()) {
        hideHomeHub();
        setMobileTabActive(null);
      } else {
        setMobileTabActive("home");
        showHomeHub();
      }
    });
  }

  // Re-render the mobile session action grid when vendor changes so the Agent
  // Chat button enables/disables correctly when the user switches vendors
  // while the mobile sheet is already open.
  store.subscribe(['currentVendor', 'vendorRegistry'], function (state, prev) {
    if ((state.currentVendor !== prev.currentVendor || state.vendorRegistry !== prev.vendorRegistry) && mobileChatSheetOpen) {
      refreshMobileChatSheet();
    }
  });
}

// Update the Projects tab unread badge with total across all projects
export function updateMobileProjectsTabBadge(projects) {
  var badge = document.querySelector("#mob-tab-projects .mobile-tab-projects-badge");
  if (!badge) return;
  var total = 0;
  for (var i = 0; i < projects.length; i++) {
    total += (projects[i].unread || 0);
  }
  if (total > 0) {
    badge.textContent = total > 99 ? "99+" : String(total);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
  refreshMobileProjectsSheet(projects);
}

// The open Projects sheet is built once per open, so a project-list broadcast
// (including the one after a mark-as-read) repaints it in place.
function refreshMobileProjectsSheet(projects) {
  if (navSheetType() !== "projects") return;
  var listEl = document.querySelector("#mobile-sheet .mobile-sheet-list");
  if (!listEl) return;
  var scrollTop = listEl.scrollTop;
  listEl.innerHTML = "";
  renderSheetProjects(listEl, projects);
  listEl.scrollTop = scrollTop;
  refreshIcons();
}
