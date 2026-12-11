// sidebar-projects-menus.js - Project and folder context menus, folder and
// project rename, and the project and folder emoji pickers.
// Split out of sidebar-projects.js. The coordinator passes in a narrow access
// object, so this module has no import edge back to sidebar.js or
// sidebar-projects.js:
//   getProjects()                  - the current project list (read each call, never copied)
//   getFolderMeta()                - the folder meta (icons per folder name), read each call
//   newFolderName()                - a fresh unique folder name
//   openWorktreeModal(slug, name)  - open the Add Worktree dialog
//   canManageProjectAccess(slug)   - whether the Manage Access item is offered
//   showProjectAccessPopover(anchorEl, slug) - open the access popover

import { escapeHtml } from './utils.js';
import { iconHtml } from './icons.js';
import { openProjectSettings } from './project-settings.js';
import { canOpenProjectSettings } from './settings-access.js';
import { triggerShare } from './qrcode.js';
import { buildEmojiPicker } from './emoji-picker.js';
import { projectIconHtml } from './project-icon.js';
import { showOverlay } from './overlay.js';
import { store } from './store.js';
import { getWs } from './ws-ref.js';
import { closeUserCtxMenu } from './sidebar-users.js';
import { getCachedProjects } from './app-projects.js';
import { openAgentPickerForPreferred } from './agent-picker.js';
import { unreadSlugs, markProjectsRead } from './project-unread.js';

// --- Project context menu ---
var projectCtxMenu = null;

// --- Emoji picker ---
var emojiPickerEl = null;

// No initializer: app-projects.js (imported above) reaches sidebar-projects.js,
// which configures this module while it is still evaluating, and an
// initializer would run afterwards and wipe the configuration.
var access;

export function configureSidebarProjectsMenus(deps) {
  access = deps;
}

function projectList() {
  return access.getProjects();
}

function folderMeta() {
  return access.getFolderMeta();
}

function newFolderName() {
  return access.newFolderName();
}

function showWorktreeModal(slug, name) {
  access.openWorktreeModal(slug, name);
}

function canManageProjectAccess(slug) {
  return access.canManageProjectAccess(slug);
}

function showProjectAccessPopover(anchorEl, slug) {
  access.showProjectAccessPopover(anchorEl, slug);
}

// Whether a project or folder menu is open; the title-bar dropdown reads this to
// toggle its chevron.
export function isProjectCtxMenuOpen() {
  return !!(projectCtxMenu && projectCtxMenu.isOpen());
}

export function closeProjectCtxMenu() {
  if (projectCtxMenu) {
    projectCtxMenu.close();
    projectCtxMenu = null;
  }
}

export function showIconCtxMenu(anchorEl, slug, name) {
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

export function showProjectCtxMenu(anchorEl, slug, name, icon, position, opener) {
  closeProjectCtxMenu();
  if (closeUserCtxMenu) closeUserCtxMenu();
  closeEmojiPicker();

  var menu = document.createElement("div");
  menu.className = "project-ctx-menu";

  // --- Mark as read: another project's cross-project unread only ---
  var unreadHere = unreadSlugs(projectList(), store.get('currentSlug')).indexOf(slug) !== -1;
  if (unreadHere) {
    var markReadItem = document.createElement("button");
    markReadItem.className = "project-ctx-item";
    markReadItem.innerHTML = iconHtml("check-check") + " <span>Mark as read</span>";
    markReadItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      markProjectsRead([slug]);
    });
    menu.appendChild(markReadItem);
  }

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
  var projects = projectList();
  for (var cfi = 0; cfi < projects.length; cfi++) {
    if (projects[cfi].slug === slug) { currentFolder = projects[cfi].folderName || null; break; }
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
  for (var efi = 0; efi < projects.length; efi++) {
    var fn = projects[efi].folderName || null;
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
      var newName = newFolderName();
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
// viewport-clamp util (generalized from the original fix here): desktop is
// anchor-relative (right of the anchor, flipped left + four-edge clamped);
// mobile centers the picker in the viewport and clamps both axes — this is what
// icon-strip.css's mobile block expects (it no longer sets left/right itself, so
// there is nothing for these inline styles to fight).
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
export function showFolderCtxMenu(anchorEl, folderName) {
  closeProjectCtxMenu();
  closeEmojiPicker();

  var menu = document.createElement("div");
  menu.className = "project-ctx-menu";

  var folderUnread = unreadSlugs(projectList(), store.get('currentSlug'), folderName);
  if (folderUnread.length > 0) {
    var markFolderItem = document.createElement("button");
    markFolderItem.className = "project-ctx-item";
    markFolderItem.innerHTML = iconHtml("check-check") + " <span>Mark folder as read</span>";
    markFolderItem.addEventListener("click", function (e) {
      e.stopPropagation();
      closeProjectCtxMenu();
      markProjectsRead(folderUnread);
    });
    menu.appendChild(markFolderItem);
  }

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
      var projects = projectList();
      for (var di = 0; di < projects.length; di++) {
        if (projects[di].folderName === folderName) {
          ws.send(JSON.stringify({ type: "set_project_folder", slug: projects[di].slug, folderName: null }));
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
      var fmeta2 = folderMeta()[fn] || {};
      // LOCKED SCOPE: folder icons support custom :slug: images at parity with
      // project icons. projectIconHtml() routes custom icons to a safe <img> tag
      // and emoji to escaped text; the prior raw fmeta2.icon interpolation
      // showed ':slug:' as literal text.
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
export function startFolderInlineRename(folderName, labelEl) {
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
export function showProjectRename(slug, currentName) {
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
export function triggerFolderRename(folderName) {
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
