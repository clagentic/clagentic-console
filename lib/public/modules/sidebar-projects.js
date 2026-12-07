// sidebar-projects.js - Project icon strip, context menus, emoji picker, worktree modal (drag-and-drop lives in sidebar-projects-dnd.js)
// Extracted from sidebar.js (PR-36)

import { escapeHtml, showToast } from './utils.js';
import { iconHtml, refreshIcons } from './icons.js';
import { openProjectSettings } from './project-settings.js';
import { canOpenProjectSettings } from './settings-access.js';
import { triggerShare } from './qrcode.js';
import { parseEmojis } from './markdown.js';
import { buildEmojiPicker } from './emoji-picker.js';
import { renderProjectIcon, projectIconHtml } from './project-icon.js';
import { showOverlay } from './overlay.js';
import { store } from './store.js';
import { getWs } from './ws-ref.js';
import { showIconTooltip, hideIconTooltip, closeUserCtxMenu, getCurrentDmUserId } from './sidebar-users.js';
import { switchProject, openAddProjectModal, getCachedProjects } from './app-projects.js';
import { openAgentPickerForPreferred } from './agent-picker.js';
import { showHomeHub } from './app-home-hub.js';
import { sessionActivity, rollupActivity, indicatorClass } from './activity-state.js';
import { configureSidebarDnd, setupDragHandlers, setupFolderDragHandlers, setupFolderHeaderDrop } from './sidebar-projects-dnd.js';

// Set by initSidebarProjects(shell); this module does not import its
// coordinator (sidebar.js). A no-op until init runs.
var closeSidebar = function () {};

// --- Project state ---
var cachedProjectList = [];
var cachedCurrentSlug = null;

// --- Project context menu ---
var projectCtxMenu = null;

// --- Project Access Popover ---
var projectAccessPopover = null;

// --- Emoji picker ---
var emojiPickerEl = null;

// Drag-and-drop reads the project list and folder helpers through this narrow
// access object; the state it needs lives in sidebar-projects-dnd.js.
configureSidebarDnd({
  getProjects: function () { return cachedProjectList; },
  newFolderName: function () {
    var names = [];
    for (var ni = 0; ni < cachedProjectList.length; ni++) {
      var fn = cachedProjectList[ni].folderName;
      if (fn && names.indexOf(fn) === -1) names.push(fn);
    }
    return generateFolderName(names);
  },
  renameFolder: function (name) { triggerFolderRename(name); },
});

// --- Worktree folder collapse state (persisted in localStorage) ---
var wtCollapsed = {};
try {
  wtCollapsed = JSON.parse(localStorage.getItem("clagentic-wt-collapsed") || localStorage.getItem("clay-wt-collapsed") || "{}");
} catch (e) {}

// --- User folder collapse state (separate key, rebrand-safe) ---
var folderCollapsed = {};
try {
  folderCollapsed = JSON.parse(localStorage.getItem("console-folder-collapsed") || "{}");
} catch (e) {}

function setFolderCollapsed(name, collapsed) {
  folderCollapsed[name] = collapsed;
  try { localStorage.setItem("console-folder-collapsed", JSON.stringify(folderCollapsed)); } catch (e) {}
}

// --- Cached folder meta (icons per folder name) ---
var cachedFolderMeta = {};

export function initSidebarProjects(shell) {
  closeSidebar = shell.closeSidebar;

  // Initialize icon strip buttons
  var addBtn = document.getElementById("icon-strip-add");
  if (addBtn) {
    addBtn.addEventListener("click", function () {
      if (openAddProjectModal) {
        openAddProjectModal();
      } else {
        var modal = document.getElementById("add-project-modal");
        if (modal) modal.classList.remove("hidden");
      }
    });
    addBtn.addEventListener("mouseenter", function () { showIconTooltip(addBtn, "Add project"); });
    addBtn.addEventListener("mouseleave", hideIconTooltip);
  }

  var exploreBtn = document.getElementById("icon-strip-explore");
  if (exploreBtn) {
    exploreBtn.addEventListener("click", function () {
      var fileBrowserBtn = document.getElementById("file-browser-btn");
      if (fileBrowserBtn) fileBrowserBtn.click();
    });
    exploreBtn.addEventListener("mouseenter", function () { showIconTooltip(exploreBtn, "File browser"); });
    exploreBtn.addEventListener("mouseleave", hideIconTooltip);
  }

  // Tooltip + click for home icon
  var homeIcon = document.querySelector(".icon-strip-home");
  if (homeIcon) {
    homeIcon.addEventListener("mouseenter", function () { showIconTooltip(homeIcon, "Clagentic: Console"); });
    homeIcon.addEventListener("mouseleave", hideIconTooltip);
    homeIcon.addEventListener("click", function (e) {
      e.preventDefault();
      if (showHomeHub) showHomeHub();
    });
    homeIcon.style.cursor = "pointer";
  }

  // Chevron dropdown on project name
  var dropdownBtn = document.getElementById("title-bar-project-dropdown");
  if (dropdownBtn) {
    dropdownBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      var current = null;
      for (var i = 0; i < cachedProjectList.length; i++) {
        if (cachedProjectList[i].slug === cachedCurrentSlug) {
          current = cachedProjectList[i];
          break;
        }
      }
      if (!current) return;

      if (projectCtxMenu && projectCtxMenu.isOpen()) {
        closeProjectCtxMenu();
        dropdownBtn.classList.remove("open");
        return;
      }
      dropdownBtn.classList.add("open");
      showProjectCtxMenu(dropdownBtn, current.slug, current.name, current.icon, "below", dropdownBtn);
      var observer = new MutationObserver(function () {
        if (!projectCtxMenu || !projectCtxMenu.isOpen()) {
          dropdownBtn.classList.remove("open");
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true });
    });
  }

  return {
    renderIconStrip: renderIconStrip,
    renderProjectList: renderProjectList,
    updateBadge: updateProjectBadge,
  };
}

// --- Getters for cached state (used by mobile sheet in sidebar.js) ---
export function getCachedProjectList() { return cachedProjectList; }
export function getCachedCurrentSlug() { return cachedCurrentSlug; }
export function getCachedFolderMeta() { return cachedFolderMeta; }
export function isFolderCollapsed(name) { return !!folderCollapsed[name]; }
export function toggleFolderCollapsed(name) {
  var nowCollapsed = !folderCollapsed[name];
  setFolderCollapsed(name, nowCollapsed);
  return nowCollapsed;
}
export { showProjectCtxMenu, showFolderCtxMenu, groupByFolders, groupProjects };

function getProjectAbbrev(name) {
  if (!name) return "?";
  var words = name.replace(/[^a-zA-Z0-9\s]/g, "").trim().split(/\s+/);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return name.substring(0, 2).toUpperCase();
}

export { getProjectAbbrev };

// --- Project Access Popover ---

function closeProjectAccessPopover() {
  if (projectAccessPopover) {
    projectAccessPopover.close();
    projectAccessPopover = null;
  }
}

// Who is offered Manage Access for a project: the project's owner or an admin,
// never a worktree. The desktop project menu and the phone project sheet share it.
export function canManageProjectAccess(slug) {
  if (slug.indexOf("--") !== -1) return false;
  var isProjectOwner = store.get('myUserId') && store.get('currentProjectOwnerId') && store.get('myUserId') === store.get('currentProjectOwnerId');
  var isAdmin = store.get('permissions') && store.get('permissions').projectSettings !== false;
  return !!(isProjectOwner || isAdmin);
}

export function showProjectAccessPopover(anchorEl, slug) {
  closeProjectAccessPopover();

  // The shared close control is a child of the card, so the loaded content goes
  // in its own element: redrawing it never removes the control.
  var popover = document.createElement("div");
  popover.className = "project-access-body";
  popover.innerHTML = '<div class="project-access-loading">Loading...</div>';
  // 8px: the gap this popover has always kept from the project icon.
  projectAccessPopover = showOverlay({
    kind: "popover",
    className: "project-access-popover",
    content: popover,
    anchor: anchorEl,
    placement: "right",
    gap: 8,
    closeButton: true,
    closeLabel: "Close project access",
  });

  Promise.all([
    fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/access").then(function (r) { return r.json(); }),
    fetch("/api/admin/users").then(function (r) { return r.json(); }),
  ]).then(function (results) {
    var access = results[0];
    var usersData = results[1];
    if (access.error || usersData.error) {
      popover.innerHTML = '<div class="project-access-loading">Failed to load</div>';
      return;
    }
    renderAccessPopover(popover, slug, access, usersData.users || []);
  }).catch(function () {
    popover.innerHTML = '<div class="project-access-loading">Failed to load</div>';
  });
}

function renderAccessPopover(popover, slug, access, allUsers) {
  var visibility = access.visibility || "public";
  var allowedUsers = access.allowedUsers || [];
  var ownerId = access.ownerId;

  var selectableUsers = allUsers.filter(function (u) { return u.id !== ownerId; });

  var html = '';
  html += '<div class="project-access-header">';
  html += '<span class="project-access-title">Project Access</span>';
  html += '</div>';

  html += '<div class="project-access-section">';
  html += '<label class="project-access-label">Visibility</label>';
  html += '<div class="project-access-vis-row">';
  html += '<button class="project-access-vis-btn' + (visibility === "private" ? ' active' : '') + '" data-vis="private">';
  html += iconHtml("lock") + ' Private';
  html += '</button>';
  html += '<button class="project-access-vis-btn' + (visibility === "public" ? ' active' : '') + '" data-vis="public">';
  html += iconHtml("globe") + ' Public';
  html += '</button>';
  html += '</div>';
  html += '</div>';

  html += '<div class="project-access-section project-access-users-section"' + (visibility !== "private" ? ' style="display:none"' : '') + '>';
  html += '<label class="project-access-label">Allowed Users</label>';
  html += '<div class="project-access-user-list">';
  for (var i = 0; i < selectableUsers.length; i++) {
    var u = selectableUsers[i];
    var checked = allowedUsers.indexOf(u.id) !== -1 ? " checked" : "";
    html += '<label class="project-access-user-item">';
    html += '<input type="checkbox" data-uid="' + u.id + '"' + checked + '>';
    html += '<span>' + escapeHtml(u.displayName || u.username || u.id) + '</span>';
    html += '</label>';
  }
  if (selectableUsers.length === 0) {
    html += '<div class="project-access-empty">No other users</div>';
  }
  html += '</div>';
  html += '</div>';

  popover.innerHTML = html;
  refreshIcons();

  popover.querySelectorAll(".project-access-vis-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var newVis = btn.dataset.vis;
      var prevVis = visibility;
      var prevBtn = popover.querySelector(".project-access-vis-btn.active");
      popover.querySelectorAll(".project-access-vis-btn").forEach(function (b) { b.classList.remove("active"); });
      btn.classList.add("active");
      visibility = newVis;
      var usersSection = popover.querySelector(".project-access-users-section");
      if (usersSection) usersSection.style.display = newVis === "private" ? "" : "none";
      fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: newVis }),
      }).then(function (res) {
        if (!res.ok) throw new Error("Request failed: " + res.status);
      }).catch(function () {
        // Roll back the optimistic UI update so the popover reflects reality
        // instead of showing a visibility that was never actually applied.
        visibility = prevVis;
        popover.querySelectorAll(".project-access-vis-btn").forEach(function (b) { b.classList.remove("active"); });
        if (prevBtn) prevBtn.classList.add("active");
        if (usersSection) usersSection.style.display = prevVis === "private" ? "" : "none";
        showToast("Failed to update project visibility", "warn");
      });
    });
  });

  popover.querySelectorAll('.project-access-user-item input[type="checkbox"]').forEach(function (cb) {
    cb.addEventListener("change", function () {
      var selected = [];
      popover.querySelectorAll('.project-access-user-item input[type="checkbox"]:checked').forEach(function (c) {
        selected.push(c.dataset.uid);
      });
      // The browser already flipped this checkbox's checked state before
      // "change" fires — capture that as the optimistic value so a failed
      // request can be reverted below.
      var thisCb = cb;
      var wasChecked = !thisCb.checked;
      fetch("/api/admin/projects/" + encodeURIComponent(slug) + "/users", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowedUsers: selected }),
      }).then(function (res) {
        if (!res.ok) throw new Error("Request failed: " + res.status);
      }).catch(function () {
        thisCb.checked = wasChecked;
        showToast("Failed to update allowed users", "warn");
      });
    });
  });
}

// --- Project context menu ---

export function closeProjectCtxMenu() {
  if (projectCtxMenu) {
    projectCtxMenu.close();
    projectCtxMenu = null;
  }
}

function showIconCtxMenu(anchorEl, slug, name) {
  closeProjectCtxMenu();
  if (closeUserCtxMenu) closeUserCtxMenu();
  closeEmojiPicker();

  var menu = document.createElement("div");
  menu.className = "project-ctx-menu";

  var isWorktree = slug.indexOf("--") !== -1;

  var iconItem = document.createElement("button");
  iconItem.className = "project-ctx-item";
  iconItem.innerHTML = iconHtml("smile") + " <span>Set Icon</span>";
  iconItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    showEmojiPicker(slug, anchorEl);
  });
  menu.appendChild(iconItem);

  if (isWorktree) {
    var removeWtItem = document.createElement("button");
    removeWtItem.className = "project-ctx-item project-ctx-delete";
    removeWtItem.innerHTML = iconHtml("trash-2") + " <span>Remove Worktree</span>";
    removeWtItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      if (getWs() && store.get('connected')) {
        getWs().send(JSON.stringify({ type: "remove_project_check", slug: slug, name: name || slug }));
      }
    });
    menu.appendChild(removeWtItem);
  } else {
    var wtItem = document.createElement("button");
    wtItem.className = "project-ctx-item";
    wtItem.innerHTML = iconHtml("git-branch") + " <span>Add Worktree</span>";
    wtItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      showWorktreeModal(slug, name || slug);
    });
    menu.appendChild(wtItem);

    if (!store.get('permissions') || store.get('permissions').deleteProject !== false) {
      var sep = document.createElement("div");
      sep.className = "project-ctx-separator";
      menu.appendChild(sep);

      var deleteItem = document.createElement("button");
      deleteItem.className = "project-ctx-item project-ctx-delete";
      deleteItem.innerHTML = iconHtml("trash-2") + " <span>Remove Project</span>";
      deleteItem.addEventListener("click", function (e) {
        e.stopPropagation();
        closeProjectCtxMenu();
        if (getWs() && store.get('connected')) {
          getWs().send(JSON.stringify({ type: "remove_project_check", slug: slug, name: name || slug }));
        }
      });
      menu.appendChild(deleteItem);
    }
  }

  projectCtxMenu = showOverlay({ kind: "menu", el: menu, anchor: anchorEl, placement: "right" });
}

function showProjectCtxMenu(anchorEl, slug, name, icon, position, opener) {
  closeProjectCtxMenu();
  if (closeUserCtxMenu) closeUserCtxMenu();
  closeEmojiPicker();

  var menu = document.createElement("div");
  menu.className = "project-ctx-menu";

  // --- Set Icon ---
  var iconItem = document.createElement("button");
  iconItem.className = "project-ctx-item";
  iconItem.innerHTML = iconHtml("smile") + " <span>Set Icon</span>";
  iconItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    showEmojiPicker(slug, anchorEl);
  });
  menu.appendChild(iconItem);

  // --- Project Settings ---
  if (canOpenProjectSettings(store.get('permissions'))) {
    var settingsItem = document.createElement("button");
    settingsItem.className = "project-ctx-item";
    settingsItem.innerHTML = iconHtml("settings") + " <span>Project Settings</span>";
    settingsItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      openProjectSettings(slug, { slug: slug, name: name, icon: icon, projectOwnerId: store.get('currentProjectOwnerId'), ownerLocked: store.get('ownerLocked') });
    });
    menu.appendChild(settingsItem);
  }

  // --- Preferred agent ---
  if (!store.get('dmMode') && slug.indexOf("--") === -1) {
    var currentPreferred = null;
    var allProjs = getCachedProjects();
    for (var cpi = 0; cpi < allProjs.length; cpi++) {
      if (allProjs[cpi].slug === slug) { currentPreferred = allProjs[cpi].preferredAgent || null; break; }
    }
    var prefAgentItem = document.createElement("button");
    prefAgentItem.className = "project-ctx-item";
    prefAgentItem.innerHTML = iconHtml("bot") + " <span>" + (currentPreferred ? "Change preferred agent" : "Set preferred agent") + "</span>";
    prefAgentItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      openAgentPickerForPreferred(slug);
    });
    menu.appendChild(prefAgentItem);
    if (currentPreferred) {
      var clearPrefItem = document.createElement("button");
      clearPrefItem.className = "project-ctx-item";
      clearPrefItem.innerHTML = iconHtml("x-circle") + " <span>Clear preferred agent</span>";
      clearPrefItem.addEventListener("click", function (e) {
        e.stopPropagation();
        closeProjectCtxMenu();
        var ws = getWs();
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: "set_project_preferred_agent", slug: slug, agent: null }));
        }
      });
      menu.appendChild(clearPrefItem);
    }
  }

  var sep1 = document.createElement("div");
  sep1.className = "project-ctx-separator";
  menu.appendChild(sep1);

  // --- Share ---
  var shareItem = document.createElement("button");
  shareItem.className = "project-ctx-item";
  shareItem.innerHTML = iconHtml("share") + " <span>Share</span>";
  shareItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    triggerShare();
  });
  menu.appendChild(shareItem);

  // --- Manage Access ---
  if (canManageProjectAccess(slug)) {
    var accessItem = document.createElement("button");
    accessItem.className = "project-ctx-item";
    accessItem.innerHTML = iconHtml("users") + " <span>Manage Access</span>";
    accessItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      showProjectAccessPopover(anchorEl, slug);
    });
    menu.appendChild(accessItem);
  }

  var sep2 = document.createElement("div");
  sep2.className = "project-ctx-separator";
  menu.appendChild(sep2);

  // --- Folder management ---
  var currentFolder = null;
  for (var cfi = 0; cfi < cachedProjectList.length; cfi++) {
    if (cachedProjectList[cfi].slug === slug) { currentFolder = cachedProjectList[cfi].folderName || null; break; }
  }

  if (currentFolder) {
    // Remove from folder
    var rmFolderItem = document.createElement("button");
    rmFolderItem.className = "project-ctx-item";
    rmFolderItem.innerHTML = iconHtml("folder-minus") + " <span>Remove from folder</span>";
    (function (s) {
      rmFolderItem.addEventListener("click", function (e) {
        e.stopPropagation();
        closeProjectCtxMenu();
        var ws = getWs();
        if (ws && store.get('connected')) {
          ws.send(JSON.stringify({ type: "set_project_folder", slug: s, folderName: null }));
        }
      });
    })(slug);
    menu.appendChild(rmFolderItem);
  }

  // Move to folder (shows existing folders)
  var existingFolders = [];
  for (var efi = 0; efi < cachedProjectList.length; efi++) {
    var fn = cachedProjectList[efi].folderName || null;
    if (fn && fn !== currentFolder && existingFolders.indexOf(fn) === -1) existingFolders.push(fn);
  }
  if (existingFolders.length > 0) {
    var moveFolderItem = document.createElement("button");
    moveFolderItem.className = "project-ctx-item";
    moveFolderItem.innerHTML = iconHtml("folder-input") + " <span>Move to folder ▶</span>";
    (function (s, folders) {
      moveFolderItem.addEventListener("click", function (e) {
        e.stopPropagation();
        closeProjectCtxMenu();
        showMoveFolderMenu(anchorEl, s, folders, position, opener);
      });
    })(slug, existingFolders.slice());
    menu.appendChild(moveFolderItem);
  }

  var newFolderItem = document.createElement("button");
  newFolderItem.className = "project-ctx-item";
  newFolderItem.innerHTML = iconHtml("folder-plus") + " <span>New folder with this</span>";
  (function (s) {
    newFolderItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      var names = [];
      for (var ni = 0; ni < cachedProjectList.length; ni++) {
        if (cachedProjectList[ni].folderName && names.indexOf(cachedProjectList[ni].folderName) === -1) {
          names.push(cachedProjectList[ni].folderName);
        }
      }
      var newName = generateFolderName(names);
      var ws = getWs();
      if (ws && store.get('connected')) {
        ws.send(JSON.stringify({ type: "set_project_folder", slug: s, folderName: newName }));
      }
      setTimeout(function () { triggerFolderRename(newName); }, 300);
    });
  })(slug);
  menu.appendChild(newFolderItem);

  var sepFolder = document.createElement("div");
  sepFolder.className = "project-ctx-separator";
  menu.appendChild(sepFolder);

  // --- Add Worktree ---
  var wtItem = document.createElement("button");
  wtItem.className = "project-ctx-item";
  wtItem.innerHTML = iconHtml("git-branch") + " <span>Add Worktree</span>";
  wtItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    showWorktreeModal(slug, name || slug);
  });
  menu.appendChild(wtItem);

  if (!store.get('permissions') || store.get('permissions').deleteProject !== false) {
    var sep3 = document.createElement("div");
    sep3.className = "project-ctx-separator";
    menu.appendChild(sep3);

    var deleteItem = document.createElement("button");
    deleteItem.className = "project-ctx-item project-ctx-delete";
    deleteItem.innerHTML = iconHtml("trash-2") + " <span>Remove Project</span>";
    deleteItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      if (getWs() && store.get('connected')) {
        getWs().send(JSON.stringify({ type: "remove_project_check", slug: slug, name: name }));
      }
    });
    menu.appendChild(deleteItem);
  }

  projectCtxMenu = showOverlay(Object.assign({ kind: "menu", el: menu, anchor: anchorEl, opener: opener }, anchorPlacement(position)));
}

// "below" kept its original 4px gap; "right" keeps the shared default (6px).
function anchorPlacement(position) {
  return position === "below" ? { placement: "below", gap: 4 } : { placement: "right" };
}

// --- Emoji picker ---

// Open the picker as a popover anchored to an element. Placement is the shared
// viewport-clamp util (lr-a10a, generalized from the original lr-149e fix
// here): desktop is anchor-relative (right of the anchor, flipped left +
// four-edge clamped); mobile centers the picker in the viewport and clamps both
// axes — this is what icon-strip.css's mobile block expects (it no longer sets
// left/right itself, so there is nothing for these inline styles to fight).
function openEmojiPicker(picker, anchorEl) {
  emojiPickerEl = showOverlay({ kind: "popover", el: picker, anchor: anchorEl, placement: "right" });
}

function closeEmojiPicker() {
  if (emojiPickerEl) {
    emojiPickerEl.close();
    emojiPickerEl = null;
  }
}

export function showEmojiPicker(slug, anchorEl) {
  closeEmojiPicker();

  var picker = buildEmojiPicker({
    onSelect: function (emoji) {
      closeEmojiPicker();
      if (getWs() && store.get('connected')) {
        getWs().send(JSON.stringify({ type: "set_project_icon", slug: slug, icon: emoji }));
      }
    },
    onRemove: function () {
      closeEmojiPicker();
      if (getWs() && store.get('connected')) {
        getWs().send(JSON.stringify({ type: "set_project_icon", slug: slug, icon: null }));
      }
    },
  });

  openEmojiPicker(picker, anchorEl);
}

// --- Folder emoji picker ---
function showFolderEmojiPicker(folderName, anchorEl) {
  closeEmojiPicker();

  var picker = buildEmojiPicker({
    onSelect: function (emoji) {
      closeEmojiPicker();
      if (getWs() && store.get('connected')) {
        getWs().send(JSON.stringify({ type: "set_folder_icon", folderName: folderName, icon: emoji }));
      }
    },
    onRemove: function () {
      closeEmojiPicker();
      if (getWs() && store.get('connected')) {
        getWs().send(JSON.stringify({ type: "set_folder_icon", folderName: folderName, icon: null }));
      }
    },
  });

  openEmojiPicker(picker, anchorEl);
}

// --- Folder context menu ---
function showFolderCtxMenu(anchorEl, folderName) {
  closeProjectCtxMenu();
  closeEmojiPicker();

  var menu = document.createElement("div");
  menu.className = "project-ctx-menu";

  var iconItem = document.createElement("button");
  iconItem.className = "project-ctx-item";
  iconItem.innerHTML = iconHtml("smile") + " <span>Set Folder Icon</span>";
  iconItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    showFolderEmojiPicker(folderName, anchorEl);
  });
  menu.appendChild(iconItem);

  var renameItem = document.createElement("button");
  renameItem.className = "project-ctx-item";
  renameItem.innerHTML = iconHtml("pencil") + " <span>Rename Folder</span>";
  renameItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    triggerFolderRename(folderName);
  });
  menu.appendChild(renameItem);

  var sep = document.createElement("div");
  sep.className = "project-ctx-separator";
  menu.appendChild(sep);

  var dissolveItem = document.createElement("button");
  dissolveItem.className = "project-ctx-item project-ctx-delete";
  dissolveItem.innerHTML = iconHtml("folder-x") + " <span>Dissolve Folder</span>";
  dissolveItem.addEventListener("click", function (e) {
    e.stopPropagation();
    closeProjectCtxMenu();
    // Remove folder from all projects in it
    var ws = getWs();
    if (ws && store.get('connected')) {
      for (var di = 0; di < cachedProjectList.length; di++) {
        if (cachedProjectList[di].folderName === folderName) {
          ws.send(JSON.stringify({ type: "set_project_folder", slug: cachedProjectList[di].slug, folderName: null }));
        }
      }
    }
  });
  menu.appendChild(dissolveItem);

  projectCtxMenu = showOverlay({ kind: "menu", el: menu, anchor: anchorEl, placement: "right" });
}

// --- Move to folder submenu ---
function showMoveFolderMenu(anchorEl, slug, folders, position, opener) {
  closeProjectCtxMenu();
  var menu = document.createElement("div");
  menu.className = "project-ctx-menu";

  for (var i = 0; i < folders.length; i++) {
    (function (fn) {
      var item = document.createElement("button");
      item.className = "project-ctx-item";
      var fmeta2 = cachedFolderMeta[fn] || {};
      // LOCKED SCOPE (Andy, lr-a6da): folder icons support custom :slug: images
      // at parity with project icons. projectIconHtml() routes custom icons to
      // a safe <img> tag and emoji to escaped text; the prior raw fmeta2.icon
      // interpolation showed ':slug:' as literal text.
      var ficon = fmeta2.icon ? ('<span style="margin-right:4px">' + projectIconHtml(fmeta2.icon) + '</span>') : (iconHtml("folder") + " ");
      item.innerHTML = ficon + "<span>" + escapeHtml(fn) + "</span>";
      item.addEventListener("click", function (e) {
        e.stopPropagation();
        closeProjectCtxMenu();
        var ws = getWs();
        if (ws && store.get('connected')) {
          ws.send(JSON.stringify({ type: "set_project_folder", slug: slug, folderName: fn }));
        }
      });
      menu.appendChild(item);
    })(folders[i]);
  }

  projectCtxMenu = showOverlay(Object.assign({ kind: "menu", el: menu, anchor: anchorEl, opener: opener }, anchorPlacement(position)));
}

// --- Folder inline rename ---
function startFolderInlineRename(folderName, labelEl) {
  if (!labelEl) return;
  var original = labelEl.textContent;
  labelEl.contentEditable = "true";
  labelEl.focus();
  // Select all
  var range = document.createRange();
  range.selectNodeContents(labelEl);
  var sel = window.getSelection();
  if (sel) { sel.removeAllRanges(); sel.addRange(range); }

  var committed = false;
  function commit() {
    if (committed) return;
    committed = true;
    labelEl.contentEditable = "false";
    var newName = (labelEl.textContent || "").trim();
    if (!newName) { labelEl.textContent = original; return; }
    if (newName === folderName) return;
    var ws = getWs();
    if (ws && store.get('connected')) {
      ws.send(JSON.stringify({ type: "rename_project_folder", oldName: folderName, newName: newName }));
    }
  }
  function cancel() {
    if (committed) return;
    committed = true;
    labelEl.contentEditable = "false";
    labelEl.textContent = original;
  }
  labelEl.addEventListener("blur", commit, { once: true });
  labelEl.addEventListener("keydown", function (e) {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    if (e.key === "Escape") { e.preventDefault(); cancel(); }
  });
  labelEl.addEventListener("click", function (e) { e.stopPropagation(); });
}

// --- Rename prompt ---
function showProjectRename(slug, currentName) {
  var nameEl = document.getElementById("title-bar-project-name");
  if (!nameEl) return;

  var input = document.createElement("input");
  input.type = "text";
  input.className = "project-rename-input";
  input.value = currentName || "";

  var originalText = nameEl.textContent;
  nameEl.textContent = "";
  nameEl.appendChild(input);
  input.focus();
  input.select();

  var committed = false;

  function commitRename() {
    if (committed) return;
    committed = true;
    var newName = input.value.trim();
    if (newName && newName !== currentName && getWs() && store.get('connected')) {
      getWs().send(JSON.stringify({ type: "set_project_title", slug: slug, title: newName }));
      nameEl.textContent = newName;
    } else {
      nameEl.textContent = originalText;
    }
  }

  input.addEventListener("keydown", function (e) {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commitRename(); }
    if (e.key === "Escape") { e.preventDefault(); committed = true; nameEl.textContent = originalText; }
  });
  input.addEventListener("blur", commitRename);
  input.addEventListener("click", function (e) { e.stopPropagation(); });
}

// Trigger inline rename on a folder label by name
function triggerFolderRename(folderName) {
  var container = document.getElementById("icon-strip-projects");
  if (!container) return;
  var folderEls = container.querySelectorAll(".icon-strip-folder[data-folder-name]");
  for (var i = 0; i < folderEls.length; i++) {
    if (folderEls[i].dataset.folderName === folderName) {
      var labelEl = folderEls[i].querySelector(".icon-strip-folder-label");
      if (labelEl) startFolderInlineRename(folderName, labelEl);
      break;
    }
  }
}

// --- Worktree folder collapse ---

function setWtCollapsed(slug, collapsed) {
  wtCollapsed[slug] = collapsed;
  try { localStorage.setItem("clagentic-wt-collapsed", JSON.stringify(wtCollapsed)); } catch (e) {}
}

function groupProjects(projects) {
  var parents = [];
  var wtByParent = {};
  for (var i = 0; i < projects.length; i++) {
    var p = projects[i];
    if (p.isWorktree && p.parentSlug) {
      if (!wtByParent[p.parentSlug]) wtByParent[p.parentSlug] = [];
      wtByParent[p.parentSlug].push(p);
    } else {
      parents.push(p);
    }
  }
  return { parents: parents, wtByParent: wtByParent };
}

// Returns an ordered list of rendering units: folder objects and standalone projects.
// Each folder: { type:'folder', name, projects:[...] }
// Each standalone: { type:'project', project: p }
function groupByFolders(parents) {
  var units = [];
  var folderMap = {};   // folderName → { type:'folder', name, projects:[] }
  var folderOrder = []; // folder names in first-seen order

  for (var i = 0; i < parents.length; i++) {
    var p = parents[i];
    var fn = p.folderName || null;
    if (fn) {
      if (!folderMap[fn]) {
        folderMap[fn] = { type: 'folder', name: fn, projects: [] };
        folderOrder.push(fn);
      }
      folderMap[fn].projects.push(p);
    } else {
      units.push({ type: 'project', project: p });
    }
  }

  // Insert folder units at the position of the folder's first project
  // by rebuilding in insertion order
  var result = [];
  var foldersInserted = {};
  for (var j = 0; j < parents.length; j++) {
    var pp = parents[j];
    var pfn = pp.folderName || null;
    if (pfn) {
      if (!foldersInserted[pfn]) {
        foldersInserted[pfn] = true;
        result.push(folderMap[pfn]);
      }
    } else {
      result.push({ type: 'project', project: pp });
    }
  }
  return result;
}

// Auto-generate a unique folder name
function generateFolderName(existingFolderNames) {
  var base = "Folder";
  if (existingFolderNames.indexOf(base) === -1) return base;
  for (var i = 2; i < 100; i++) {
    var candidate = base + " " + i;
    if (existingFolderNames.indexOf(candidate) === -1) return candidate;
  }
  return base + " " + Date.now();
}

// --- Icon item creation ---

// activityOverride (optional): a raw project/rollup-shaped object to derive
// the dot from INSTEAD of p itself, without mutating p — see
// renderWorktreeGroup, which used to fold worktree processing state directly
// onto the shared project object in place (lr-66c118; same disease as the
// July phantom-badge bug, engram 7574673: a later read of p could no longer
// distinguish "this project is processing" from "some worktree was
// processing at last render").
function createIconItem(p, currentSlug, activityOverride) {
  var currentDmUserId = getCurrentDmUserId ? getCurrentDmUserId() : null;
  var el = document.createElement("a");
  var isActive = p.slug === currentSlug && !currentDmUserId;
  el.className = "icon-strip-item" + (isActive ? " active" : "");
  el.href = "/p/" + p.slug + "/";
  el.dataset.slug = p.slug;

  if (p.icon) {
    var emojiSpan = document.createElement("span");
    emojiSpan.className = "project-emoji";
    renderProjectIcon(p.icon, emojiSpan, parseEmojis);
    el.appendChild(emojiSpan);
  } else {
    el.appendChild(document.createTextNode(getProjectAbbrev(p.name)));
  }

  var pill = document.createElement("span");
  pill.className = "icon-strip-pill";
  el.appendChild(pill);

  var statusDot = document.createElement("span");
  statusDot.className = "icon-strip-status";
  // lr-66c118: project-level dot — only ever a processing/idle signal, never
  // alert (the project unread badge below owns that affordance) — ignoreUnread
  // so sessionActivity never derives an 'alert' tone here even though p (or
  // activityOverride) carries .unread for the badge above/below.
  var pActivityCls = indicatorClass(sessionActivity(activityOverride || p, null, { ignoreUnread: true }));
  if (pActivityCls) statusDot.classList.add(pActivityCls);
  el.appendChild(statusDot);

  var projectBadge = document.createElement("span");
  projectBadge.className = "icon-strip-project-badge";
  if (p.unread > 0 && !isActive) {
    projectBadge.textContent = p.unread > 99 ? "99+" : String(p.unread);
    projectBadge.classList.add("has-unread");
  }
  el.appendChild(projectBadge);

  if (p.pendingPermissions > 0 && !isActive) {
    el.classList.add("has-pending-perm");
  }

  (function (name, elem) {
    elem.addEventListener("mouseenter", function () { showIconTooltip(elem, name); });
    elem.addEventListener("mouseleave", hideIconTooltip);
  })(p.name, el);

  (function (slug) {
    el.addEventListener("click", function (e) {
      e.preventDefault();
      if (switchProject) switchProject(slug);
    });
  })(p.slug);

  return el;
}

// --- Worktree creation modal ---

// The open worktree modal, so a second request replaces it.
var worktreeModalHandle = null;

function showWorktreeModal(parentSlug, parentName) {
  if (worktreeModalHandle) worktreeModalHandle.close();

  // What goes inside the dialog; the scrim, card, layer and close control are the
  // shared overlay component's.
  var modal = document.createElement("div");

  var title = document.createElement("div");
  title.className = "wt-modal-title";
  title.textContent = "Add Worktree \u2014 " + parentName;
  modal.appendChild(title);

  var branchLabel = document.createElement("label");
  branchLabel.className = "wt-modal-label";
  branchLabel.textContent = "Branch name";
  modal.appendChild(branchLabel);

  var branchInput = document.createElement("input");
  branchInput.type = "text";
  branchInput.className = "wt-modal-input";
  branchInput.placeholder = "feat/my-feature";
  branchInput.autocomplete = "off";
  branchInput.spellcheck = false;
  modal.appendChild(branchInput);

  var baseLabel = document.createElement("label");
  baseLabel.className = "wt-modal-label";
  baseLabel.textContent = "Base branch";
  modal.appendChild(baseLabel);

  var baseSelect = document.createElement("select");
  baseSelect.className = "wt-modal-input";
  var defaultOpt = document.createElement("option");
  defaultOpt.value = "main";
  defaultOpt.textContent = "main";
  baseSelect.appendChild(defaultOpt);
  modal.appendChild(baseSelect);

  fetch("/p/" + parentSlug + "/api/branches")
    .then(function (res) { return res.json(); })
    .then(function (data) {
      baseSelect.innerHTML = "";
      var branches = data.branches || ["main"];
      var defBranch = data.defaultBranch || "main";
      for (var i = 0; i < branches.length; i++) {
        var opt = document.createElement("option");
        opt.value = branches[i];
        opt.textContent = branches[i];
        if (branches[i] === defBranch) opt.selected = true;
        baseSelect.appendChild(opt);
      }
    })
    .catch(function () {});

  var errorDiv = document.createElement("div");
  errorDiv.className = "wt-modal-error";
  modal.appendChild(errorDiv);

  var actions = document.createElement("div");
  actions.className = "wt-modal-actions";

  var cancelBtn = document.createElement("button");
  cancelBtn.className = "wt-modal-btn";
  cancelBtn.textContent = "Cancel";
  actions.appendChild(cancelBtn);

  var createBtn = document.createElement("button");
  createBtn.className = "wt-modal-btn primary";
  createBtn.textContent = "Create";
  actions.appendChild(createBtn);

  modal.appendChild(actions);

  // Tracks the message listener + timeout for the in-flight create_worktree
  // request, so a modal close (or a second create attempt) can tear down the
  // previous listener instead of leaking it. Without this, a stacked, never-
  // removed handler from an earlier attempt could still be listening when a
  // later, unrelated create_worktree_result arrives and fire a stale
  // switchProject() for a worktree the user is no longer creating.
  var pendingCreate = null; // { dirName, handler, timeoutId } or null

  function clearPendingCreate() {
    if (!pendingCreate) return;
    var ws = getWs();
    if (ws) ws.removeEventListener("message", pendingCreate.handler);
    clearTimeout(pendingCreate.timeoutId);
    pendingCreate = null;
  }

  // Closing, however it happens (Escape, the scrim, the close control, Cancel or a
  // finished create), tears down the in-flight request.
  var handle = showOverlay({
    kind: "modal",
    id: "wt-modal-container",
    dialogClass: "wt-modal",
    content: modal,
    onRemove: function () {
      clearPendingCreate();
      if (worktreeModalHandle === handle) worktreeModalHandle = null;
    },
  });
  worktreeModalHandle = handle;
  branchInput.focus();

  function closeModal() {
    clearPendingCreate();
    handle.close();
  }

  function doCreate() {
    var branch = branchInput.value.trim();
    var base = baseSelect.value.trim() || null;
    if (!branch) {
      errorDiv.textContent = "Branch name is required";
      errorDiv.classList.add("visible");
      return;
    }
    var ws = getWs();
    if (!ws || !store.get('connected')) {
      errorDiv.textContent = "Not connected — cannot create worktree";
      errorDiv.classList.add("visible");
      return;
    }
    // Discard any previous in-flight attempt before starting a new one.
    clearPendingCreate();

    var dirName = branch.replace(/\//g, "-");
    createBtn.disabled = true;
    createBtn.textContent = "Creating...";
    errorDiv.classList.remove("visible");

    ws.send(JSON.stringify({
      type: "create_worktree",
      branch: branch,
      dirName: dirName,
      baseBranch: base
    }));

    function onFailure(message) {
      clearPendingCreate();
      createBtn.disabled = false;
      createBtn.textContent = "Create";
      errorDiv.textContent = message;
      errorDiv.classList.add("visible");
    }

    var handler = function (event) {
      var msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (msg.type !== "create_worktree_result") return;
      // Correlate on dirName — drop replies for a superseded request.
      if (msg.dirName && msg.dirName !== dirName) return;
      clearPendingCreate();
      if (msg.ok) {
        closeModal();
        if (msg.slug && switchProject) switchProject(msg.slug);
      } else {
        onFailure(msg.error || "Failed to create worktree");
      }
    };
    var timeoutId = setTimeout(function () {
      onFailure("Timed out waiting for worktree creation");
    }, 30000);
    pendingCreate = { dirName: dirName, handler: handler, timeoutId: timeoutId };
    ws.addEventListener("message", handler);
  }

  cancelBtn.addEventListener("click", closeModal);
  createBtn.addEventListener("click", doCreate);
  branchInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") doCreate();
  });
  baseSelect.addEventListener("keydown", function (e) {
    if (e.key === "Enter") doCreate();
  });
}

// --- Render icon strip ---

export function renderIconStrip(projects, currentSlug, folderMeta) {
  cachedProjectList = projects;
  cachedCurrentSlug = currentSlug;
  if (folderMeta) cachedFolderMeta = folderMeta;

  var container = document.getElementById("icon-strip-projects");
  if (!container) return;
  container.innerHTML = "";

  var currentDmUserId = getCurrentDmUserId ? getCurrentDmUserId() : null;
  var grouped = groupProjects(projects);
  var units = groupByFolders(grouped.parents);

  for (var i = 0; i < units.length; i++) {
    var unit = units[i];

    if (unit.type === 'folder') {
      container.appendChild(renderUserFolder(unit, grouped.wtByParent, currentSlug, currentDmUserId));
      continue;
    }

    // Standalone project (no user folder)
    var p = unit.project;
    var worktrees = grouped.wtByParent[p.slug] || [];
    var hasWorktrees = worktrees.length > 0;

    if (!hasWorktrees) {
      var el = createIconItem(p, currentSlug);
      (function (slug, name, elem) {
        elem.addEventListener("contextmenu", function (e) {
          e.preventDefault();
          e.stopPropagation();
          showIconCtxMenu(elem, slug, name);
        });
      })(p.slug, p.name || p.slug, el);
      setupDragHandlers(el, p.slug);
      container.appendChild(el);
      continue;
    }

    // Worktree group for parent + worktrees
    container.appendChild(renderWorktreeGroup(p, worktrees, currentSlug, currentDmUserId));
  }

  // Update home icon active state
  var homeIcon = document.querySelector(".icon-strip-home");
  if (homeIcon) {
    if ((!currentSlug || projects.length === 0) && !currentDmUserId) {
      homeIcon.classList.add("active");
    } else {
      homeIcon.classList.remove("active");
    }
  }

  renderProjectList(projects, currentSlug);

  try { lucide.createIcons({ nodes: [container] }); } catch (e) {}
}

// Render a user-defined folder (contains multiple projects, each may have worktrees)
function renderUserFolder(unit, wtByParent, currentSlug, currentDmUserId) {
  var folderName = unit.name;
  var folderProjects = unit.projects;
  var fmeta = cachedFolderMeta[folderName] || {};
  var isCollapsed = !!folderCollapsed[folderName];

  // Aggregate state: unread sum, processing, active
  var totalUnread = 0;
  var folderActivityItems = [];
  var containsActive = false;
  for (var fi = 0; fi < folderProjects.length; fi++) {
    var fp = folderProjects[fi];
    totalUnread += fp.unread || 0;
    folderActivityItems.push(fp);
    if (fp.slug === currentSlug) containsActive = true;
    // Also check worktrees
    var fwt = wtByParent[fp.slug] || [];
    for (var fwi = 0; fwi < fwt.length; fwi++) {
      totalUnread += fwt[fwi].unread || 0;
      folderActivityItems.push(fwt[fwi]);
      if (fwt[fwi].slug === currentSlug) containsActive = true;
    }
  }
  // lr-66c118: replaces the open-coded anyProcessing OR-loop above. Project
  // dots never carry alert tone (see createIconItem) — ignoreUnread so this
  // stays isProcessing-only, matching, even though the raw items carry
  // .unread for totalUnread above.
  var folderActivityCls = indicatorClass(rollupActivity(folderActivityItems, null, { ignoreUnread: true }));

  var folderEl = document.createElement("div");
  folderEl.className = "icon-strip-folder" + (isCollapsed ? " collapsed" : "") + (containsActive && isCollapsed ? " contains-active" : "");
  folderEl.dataset.folderName = folderName;

  // Folder header pill — same 48px hit-box as project icons
  var headerEl = document.createElement("div");
  headerEl.className = "icon-strip-folder-header" + (containsActive && isCollapsed ? " active" : "");

  // Inner box: colored background pill (like project items) with emoji or folder icon
  var iconBox = document.createElement("span");
  iconBox.className = "icon-strip-folder-icon-box";
  if (fmeta.icon) {
    // LOCKED SCOPE (Andy, lr-a6da): folder icons support custom :slug: images
    // at parity with project icons. renderProjectIcon() routes custom icons to
    // <img> and emoji to text; the prior plain textContent assignment showed
    // ':slug:' as literal text.
    var emojiSpan = document.createElement("span");
    emojiSpan.className = "icon-strip-folder-emoji-main";
    renderProjectIcon(fmeta.icon, emojiSpan, parseEmojis);
    iconBox.appendChild(emojiSpan);
  } else {
    // Fallback: folder SVG icon
    iconBox.innerHTML = iconHtml("folder");
  }
  headerEl.appendChild(iconBox);

  // Folder label (inline-editable on double-click)
  var labelEl = document.createElement("span");
  labelEl.className = "icon-strip-folder-label";
  labelEl.textContent = folderName;
  labelEl.setAttribute("draggable", "false"); // prevent text drag from intercepting folder drag
  headerEl.appendChild(labelEl);

  // Processing dot
  var fStatusDot = document.createElement("span");
  fStatusDot.className = "icon-strip-status";
  if (folderActivityCls) fStatusDot.classList.add(folderActivityCls);
  headerEl.appendChild(fStatusDot);

  // Unread badge
  if (totalUnread > 0 && isCollapsed) {
    var fBadge = document.createElement("span");
    fBadge.className = "icon-strip-project-badge has-unread";
    fBadge.textContent = totalUnread > 99 ? "99+" : String(totalUnread);
    headerEl.appendChild(fBadge);
  }

  // Chevron toggle
  var chevron = document.createElement("span");
  chevron.className = "icon-strip-folder-chevron";
  chevron.innerHTML = iconHtml("chevron-down");
  headerEl.appendChild(chevron);

  // Click header → toggle collapse
  (function (fn, fEl) {
    headerEl.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var nowCollapsed = fEl.classList.toggle("collapsed");
      setFolderCollapsed(fn, nowCollapsed);
      renderIconStrip(cachedProjectList, cachedCurrentSlug, cachedFolderMeta);
    });
    // Double-click label → inline rename
    labelEl.addEventListener("dblclick", function (e) {
      e.stopPropagation();
      startFolderInlineRename(fn, labelEl);
    });
    headerEl.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      e.stopPropagation();
      showFolderCtxMenu(headerEl, fn);
    });
  })(folderName, folderEl);

  (function (fn) {
    headerEl.addEventListener("mouseenter", function () { showIconTooltip(headerEl, fn); });
    headerEl.addEventListener("mouseleave", hideIconTooltip);
  })(folderName);

  // Folder header: drop target for projects (add to folder) AND drag target for reordering folder
  setupFolderHeaderDrop(headerEl, folderName);

  // Wire up folder-level drag (moves the whole folder)
  setupFolderDragHandlers(headerEl, folderEl, folderName);

  folderEl.appendChild(headerEl);

  // Items container (hidden when collapsed)
  var itemsEl = document.createElement("div");
  itemsEl.className = "icon-strip-folder-items";

  for (var pi = 0; pi < folderProjects.length; pi++) {
    var fp2 = folderProjects[pi];
    var fWorktrees = wtByParent[fp2.slug] || [];
    if (fWorktrees.length > 0) {
      itemsEl.appendChild(renderWorktreeGroup(fp2, fWorktrees, currentSlug, currentDmUserId));
    } else {
      var pEl = createIconItem(fp2, currentSlug);
      pEl.classList.add("in-folder");
      (function (slug, name, elem) {
        elem.addEventListener("contextmenu", function (e) {
          e.preventDefault();
          e.stopPropagation();
          showIconCtxMenu(elem, slug, name);
        });
      })(fp2.slug, fp2.name || fp2.slug, pEl);
      setupDragHandlers(pEl, fp2.slug);
      itemsEl.appendChild(pEl);
    }
  }

  folderEl.appendChild(itemsEl);
  return folderEl;
}

// Render a worktree group (parent + worktrees, original logic extracted)
function renderWorktreeGroup(p, worktrees, currentSlug, currentDmUserId) {
  var folder = document.createElement("div");
  folder.className = "icon-strip-group";
  folder.dataset.parentSlug = p.slug;
  if (wtCollapsed[p.slug]) folder.classList.add("collapsed");

  // lr-66c118: replaces the prior in-place mutation of the shared project
  // object's processing flag (see createIconItem's activityOverride doc
  // comment for why that was wrong). activityOverride carries whichever raw
  // item (parent or a worktree) is the rollup's own winner, so
  // createIconItem's own sessionActivity() call still does the real
  // derivation — no double-derivation, no raw property read here.
  var worktreeGroupItems = [p].concat(worktrees);
  var worktreeWinner = worktreeGroupItems[0];
  for (var wpi = 1; wpi < worktreeGroupItems.length; wpi++) {
    if (sessionActivity(worktreeGroupItems[wpi], null, { ignoreUnread: true }).active) {
      worktreeWinner = worktreeGroupItems[wpi];
      break;
    }
  }
  var header = createIconItem(p, currentSlug, worktreeWinner);
  header.classList.add("folder-header");
  (function (slug, name, elem) {
    elem.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      e.stopPropagation();
      showIconCtxMenu(elem, slug, name);
    });
  })(p.slug, p.name || p.slug, header);
  setupDragHandlers(header, p.slug);

  var chevron = document.createElement("span");
  chevron.className = "icon-strip-group-chevron";
  chevron.innerHTML = '<i data-lucide="git-branch"></i>';
  (function (parentSlug, folderEl) {
    chevron.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var nowCollapsed = folderEl.classList.toggle("collapsed");
      setWtCollapsed(parentSlug, nowCollapsed);
    });
    chevron.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      e.stopPropagation();
    });
  })(p.slug, folder);
  chevron.setAttribute("data-tip", "Toggle worktrees");
  header.appendChild(chevron);
  folder.appendChild(header);

  var itemsContainer = document.createElement("div");
  itemsContainer.className = "icon-strip-group-items";

  for (var wi = 0; wi < worktrees.length; wi++) {
    (function (wt) {
      var wtEl = document.createElement("a");
      var isWtActive = wt.slug === currentSlug && !currentDmUserId;
      var isAccessible = wt.worktreeAccessible !== false;
      wtEl.className = "icon-strip-wt-item" + (isWtActive ? " active" : "") + (!isAccessible ? " wt-disabled" : "");
      wtEl.href = "/p/" + wt.slug + "/";
      wtEl.dataset.slug = wt.slug;

      if (wt.icon) {
        var wtEmoji = document.createElement("span");
        wtEmoji.className = "wt-branch-abbrev project-emoji";
        renderProjectIcon(wt.icon, wtEmoji, parseEmojis);
        wtEl.appendChild(wtEmoji);
      } else {
        var abbrev = document.createElement("span");
        abbrev.className = "wt-branch-abbrev";
        abbrev.textContent = getProjectAbbrev(wt.name);
        wtEl.appendChild(abbrev);
      }

      var wtStatus = document.createElement("span");
      wtStatus.className = "icon-strip-status";
      var wtActivityCls = indicatorClass(sessionActivity(wt, null, { ignoreUnread: true }));
      if (wtActivityCls) wtStatus.classList.add(wtActivityCls);
      wtEl.appendChild(wtStatus);

      var tooltipText = wt.name;
      if (!isAccessible) tooltipText += " (outside project path, cannot be accessed)";

      (function (text, elem) {
        elem.addEventListener("mouseenter", function () { showIconTooltip(elem, text); });
        elem.addEventListener("mouseleave", hideIconTooltip);
      })(tooltipText, wtEl);

      if (isAccessible) {
        (function (slug) {
          wtEl.addEventListener("click", function (e) {
            e.preventDefault();
            if (switchProject) switchProject(slug);
          });
        })(wt.slug);
      } else {
        wtEl.addEventListener("click", function (e) { e.preventDefault(); });
      }

      if (isAccessible) {
        (function (slug, name, elem) {
          elem.addEventListener("contextmenu", function (e) {
            e.preventDefault();
            e.stopPropagation();
            showIconCtxMenu(elem, slug, name);
          });
        })(wt.slug, wt.name, wtEl);
      } else {
        wtEl.addEventListener("contextmenu", function (e) {
          e.preventDefault();
          e.stopPropagation();
        });
      }

      if (wt.pendingPermissions > 0 && !isWtActive) wtEl.classList.add("has-pending-perm");

      itemsContainer.appendChild(wtEl);
    })(worktrees[wi]);
  }

  var hasWtPendingPerm = false;
  for (var wpi2 = 0; wpi2 < worktrees.length; wpi2++) {
    if (worktrees[wpi2].pendingPermissions > 0) { hasWtPendingPerm = true; break; }
  }
  if (hasWtPendingPerm) folder.classList.remove("collapsed");

  var addBtn = document.createElement("button");
  addBtn.className = "icon-strip-group-add";
  addBtn.textContent = "+";
  (function (parentSlug, parentName, btn) {
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      showWorktreeModal(parentSlug, parentName);
    });
    btn.addEventListener("mouseenter", function () { showIconTooltip(btn, "New worktree"); });
    btn.addEventListener("mouseleave", hideIconTooltip);
  })(p.slug, p.name, addBtn);
  itemsContainer.appendChild(addBtn);

  folder.appendChild(itemsContainer);
  return folder;
}

function renderProjectList(projects, currentSlug) {
  var list = document.getElementById("project-list");
  if (!list) return;
  list.innerHTML = "";

  var grouped = groupProjects(projects);

  for (var i = 0; i < grouped.parents.length; i++) {
    var p = grouped.parents[i];
    var worktrees = grouped.wtByParent[p.slug] || [];

    if (worktrees.length === 0) {
      list.appendChild(createMobileProjectItem(p, currentSlug, false));
      continue;
    }

    var folderDiv = document.createElement("div");
    folderDiv.className = "mobile-project-folder";
    if (wtCollapsed[p.slug]) folderDiv.classList.add("collapsed");

    var headerEl = createMobileProjectItem(p, currentSlug, false);
    var chevron = document.createElement("span");
    chevron.className = "mobile-folder-chevron";
    chevron.innerHTML = "&#9660;";
    (function (parentSlug, fDiv) {
      chevron.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        var nowCollapsed = fDiv.classList.toggle("collapsed");
        setWtCollapsed(parentSlug, nowCollapsed);
      });
    })(p.slug, folderDiv);
    headerEl.appendChild(chevron);
    folderDiv.appendChild(headerEl);

    var wtList = document.createElement("div");
    wtList.className = "mobile-folder-items";
    for (var wi = 0; wi < worktrees.length; wi++) {
      var isAccessible = worktrees[wi].worktreeAccessible !== false;
      var wtItem = createMobileProjectItem(worktrees[wi], currentSlug, true);
      if (!isAccessible) wtItem.classList.add("wt-disabled");
      if (!isAccessible) {
        wtItem.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); });
      }
      wtList.appendChild(wtItem);
    }
    folderDiv.appendChild(wtList);
    list.appendChild(folderDiv);
  }
}

function createMobileProjectItem(p, currentSlug, isWorktree) {
  var el = document.createElement("button");
  el.className = "mobile-project-item" + (p.slug === currentSlug ? " active" : "") + (isWorktree ? " wt-item" : "");

  var abbrev = document.createElement("span");
  abbrev.className = "mobile-project-abbrev";
  if (p.icon) {
    renderProjectIcon(p.icon, abbrev, parseEmojis);
  } else {
    abbrev.textContent = getProjectAbbrev(p.name);
  }
  el.appendChild(abbrev);

  var name = document.createElement("span");
  name.className = "mobile-project-name";
  name.textContent = p.name;
  el.appendChild(name);

  var mProjActivityCls = indicatorClass(sessionActivity(p, null, { ignoreUnread: true }));
  if (mProjActivityCls) {
    var dot = document.createElement("span");
    dot.className = "mobile-project-processing " + mProjActivityCls;
    el.appendChild(dot);
  }

  el.addEventListener("click", function () {
    if (switchProject) switchProject(p.slug);
    if (closeSidebar) closeSidebar();
  });

  return el;
}


export function updateProjectBadge(slug, count) {
  var icon = document.querySelector('.icon-strip-item[data-slug="' + slug + '"]');
  if (!icon) return;
  var badge = icon.querySelector(".icon-strip-project-badge");
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.add("has-unread");
  } else {
    badge.textContent = "";
    badge.classList.remove("has-unread");
  }
}

