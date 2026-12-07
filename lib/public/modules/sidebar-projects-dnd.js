// sidebar-projects-dnd.js - Drag-and-drop for the project icon strip: project
// reorder, hover-to-merge into a folder, whole-folder reorder, folder-header
// drop targets and the trash zone.
// Split out of sidebar-projects.js. The coordinator passes in a narrow access
// object, so this module has no import edge back to sidebar.js or
// sidebar-projects.js:
//   getProjects()        - the current project list (read each call, never copied)
//   newFolderName()      - a fresh unique folder name for a merge
//   renameFolder(name)   - start inline rename on a folder label

import { iconHtml, refreshIcons } from './icons.js';
import { store } from './store.js';
import { getWs } from './ws-ref.js';
import { showIconTooltip, hideIconTooltip } from './sidebar-users.js';

// --- Drag-and-drop state ---
var draggedSlug = null;
var draggedEl = null;
var mergeTimer = null;       // timer for hover-to-merge
var mergePendingEl = null;   // target element awaiting merge
var draggedFolderName = null; // set when dragging a whole folder group

var access = null;

export function configureSidebarDnd(deps) {
  access = deps;
}

function projectList() {
  return access.getProjects();
}

function showTrashZone() {
  var addBtn = document.getElementById("icon-strip-add");
  if (!addBtn) return;
  addBtn.style.display = "none";

  var existing = document.getElementById("icon-strip-trash");
  if (existing) existing.remove();

  var trash = document.createElement("div");
  trash.id = "icon-strip-trash";
  trash.className = "icon-strip-trash";
  trash.innerHTML = iconHtml("trash-2");
  addBtn.parentNode.insertBefore(trash, addBtn.nextSibling);
  refreshIcons();

  trash.addEventListener("mouseenter", function () { showIconTooltip(trash, "Remove project"); });
  trash.addEventListener("mouseleave", hideIconTooltip);

  trash.addEventListener("dragover", function (e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    trash.classList.add("drag-hover");
  });
  trash.addEventListener("dragleave", function () {
    trash.classList.remove("drag-hover");
  });
  trash.addEventListener("drop", function (e) {
    e.preventDefault();
    trash.classList.remove("drag-hover");
    var slug = e.dataTransfer.getData("text/plain");
    if (slug && getWs() && store.get('connected')) {
      getWs().send(JSON.stringify({ type: "remove_project_check", slug: slug }));
    }
  });
}

function hideTrashZone() {
  var trash = document.getElementById("icon-strip-trash");
  if (trash) trash.remove();
  var addBtn = document.getElementById("icon-strip-add");
  if (addBtn) addBtn.style.display = "";
}

function clearDragIndicators() {
  var items = document.querySelectorAll(".icon-strip-item.drag-over-above, .icon-strip-item.drag-over-below");
  for (var i = 0; i < items.length; i++) {
    items[i].classList.remove("drag-over-above", "drag-over-below");
  }
}

export function setupDragHandlers(el, slug) {
  el.setAttribute("draggable", "true");

  el.addEventListener("dragstart", function (e) {
    draggedSlug = slug;
    draggedEl = el;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", slug);

    var ghost = document.createElement("div");
    ghost.textContent = el.textContent.trim().split("\n")[0];
    ghost.style.cssText = "position:fixed;left:-200px;top:-200px;width:38px;height:38px;border-radius:12px;" +
      "background:var(--accent);color:var(--on-accent);display:flex;align-items:center;justify-content:center;" +
      "font-size:15px;font-weight:600;pointer-events:none;z-index:-1;";
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 19, 19);
    setTimeout(function () { ghost.remove(); }, 0);

    setTimeout(function () { el.classList.add("dragging"); }, 0);
    hideIconTooltip();
    showTrashZone();
  });

  el.addEventListener("dragover", function (e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";

    // A whole folder is being dragged — show above/below only, no merge
    if (draggedFolderName) {
      var rect0 = el.getBoundingClientRect();
      var pct0 = (e.clientY - rect0.top) / rect0.height;
      clearFolderDragIndicators();
      clearDragIndicators();
      if (pct0 < 0.5) {
        el.classList.add("drag-over-above");
      } else {
        el.classList.add("drag-over-below");
      }
      return;
    }

    if (!draggedSlug || draggedSlug === slug) return;

    var rect = el.getBoundingClientRect();
    var relY = e.clientY - rect.top;
    var pct = relY / rect.height;

    // Suppress merge zone entirely when the target item is inside a folder.
    // Folders only have one level — merging within a folder makes no sense.
    // Reorder-only (above/below) applies whether the dragged item is in the
    // same folder, a different folder, or no folder at all.
    var targetInFolder = el.classList.contains("in-folder");
    var allowMerge = !targetInFolder;

    var zone = (allowMerge && pct >= 0.25 && pct <= 0.75) ? "merge"
             : pct < 0.5 ? "above" : "below";

    if (zone === "merge") {
      // Start merge timer if not already pending on this element
      if (mergePendingEl !== el) {
        clearMergeTimer();
        mergePendingEl = el;
        el.classList.add("drag-over-merge");
        clearDragIndicators();
        mergeTimer = setTimeout(function () {
          // Timer elapsed — keep merge state active, drop will handle it
          mergeTimer = null;
        }, 500);
      }
    } else {
      if (mergePendingEl === el) clearMergeTimer();
      clearDragIndicators();
      if (zone === "above") {
        el.classList.add("drag-over-above");
      } else {
        el.classList.add("drag-over-below");
      }
    }
  });

  el.addEventListener("dragleave", function (e) {
    // Ignore leaves that go to a child element — those are internal transitions
    // and would falsely cancel the merge/reorder state mid-hover.
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    if (mergePendingEl === el) clearMergeTimer();
    el.classList.remove("drag-over-above", "drag-over-below", "drag-over-merge");
  });

  el.addEventListener("drop", function (e) {
    e.preventDefault();

    // Folder reorder: whole folder dropped onto a standalone project item
    if (draggedFolderName) {
      var insertAfterItem = e.clientY >= el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
      clearDragIndicators();
      clearFolderDragIndicators();
      reorderWithFolder(draggedFolderName, slug, insertAfterItem);
      return;
    }

    var wasMerge = el.classList.contains("drag-over-merge");
    clearDragIndicators();
    if (mergePendingEl === el) clearMergeTimer();
    if (!draggedSlug || draggedSlug === slug) return;

    var projects = projectList();
    if (wasMerge) {
      // Merge: put both projects in a folder
      var targetProject = null;
      var draggedProject = null;
      for (var mi = 0; mi < projects.length; mi++) {
        if (projects[mi].slug === slug) targetProject = projects[mi];
        if (projects[mi].slug === draggedSlug) draggedProject = projects[mi];
      }
      if (!targetProject || !draggedProject) return;

      // If target already has a folder, add dragged to it
      var targetFolder = targetProject.folderName || null;
      if (targetFolder) {
        if (getWs() && store.get('connected')) {
          getWs().send(JSON.stringify({ type: "set_project_folder", slug: draggedSlug, folderName: targetFolder }));
        }
      } else {
        // Create a new folder for both
        var newFolderName = access.newFolderName();
        var ws = getWs();
        if (ws && store.get('connected')) {
          ws.send(JSON.stringify({ type: "set_project_folder", slug: slug, folderName: newFolderName }));
          ws.send(JSON.stringify({ type: "set_project_folder", slug: draggedSlug, folderName: newFolderName }));
        }
        // Trigger inline rename after a tick (folder will render after WS round-trip)
        setTimeout(function () { access.renameFolder(newFolderName); }, 300);
      }
      return;
    }

    // Reorder (above/below)
    var rect = el.getBoundingClientRect();
    var midY = rect.top + rect.height / 2;
    var insertBefore = e.clientY < midY;

    // Detect folder exit: dragged item is in a folder but target item is not
    // (or is in a different folder). Strip the folder membership first.
    // Named distinctly from the module-level `draggedFolderName` (set when a
    // whole folder is dragged) — a `var` here previously shared that name and
    // hoisted to the top of this same drop handler, so the whole-folder-drop
    // check earlier in this function (`if (draggedFolderName)`) always read
    // this local's initial `undefined`/`null` instead of the module state,
    // silently disabling folder drag-and-drop reorder onto a project item.
    var draggedItemFolderName = null;
    for (var dfi = 0; dfi < projects.length; dfi++) {
      if (projects[dfi].slug === draggedSlug) {
        draggedItemFolderName = projects[dfi].folderName || null;
        break;
      }
    }
    var targetFolderName2 = null;
    for (var tfi = 0; tfi < projects.length; tfi++) {
      if (projects[tfi].slug === slug) {
        targetFolderName2 = projects[tfi].folderName || null;
        break;
      }
    }
    var ws2 = getWs();
    if (draggedItemFolderName && draggedItemFolderName !== targetFolderName2) {
      // Leaving a folder — clear folder membership before reordering
      if (ws2 && store.get('connected')) {
        ws2.send(JSON.stringify({ type: "set_project_folder", slug: draggedSlug, folderName: null }));
      }
    } else if (!draggedItemFolderName && targetFolderName2) {
      // Entering a folder — add dragged item to the target's folder
      if (ws2 && store.get('connected')) {
        ws2.send(JSON.stringify({ type: "set_project_folder", slug: draggedSlug, folderName: targetFolderName2 }));
      }
    }

    var container = document.getElementById("icon-strip-projects");
    // Collect all project items regardless of nesting depth (includes in-folder items)
    var items = container.querySelectorAll(".icon-strip-item");
    var slugs = [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].dataset.slug !== draggedSlug) {
        slugs.push(items[i].dataset.slug);
      }
    }
    var targetIdx = slugs.indexOf(slug);
    if (!insertBefore) targetIdx++;
    slugs.splice(targetIdx, 0, draggedSlug);

    if (ws2 && store.get('connected')) {
      ws2.send(JSON.stringify({ type: "reorder_projects", slugs: slugs }));
    }
  });

  el.addEventListener("dragend", function () {
    el.classList.remove("dragging");
    clearDragIndicators();
    clearFolderDragIndicators();
    clearMergeTimer();
    draggedSlug = null;
    draggedEl = null;
    hideTrashZone();
  });
}

function clearMergeTimer() {
  if (mergeTimer) { clearTimeout(mergeTimer); mergeTimer = null; }
  if (mergePendingEl) {
    mergePendingEl.classList.remove("drag-over-merge");
    mergePendingEl = null;
  }
}

function clearFolderDragIndicators() {
  var els = document.querySelectorAll(".icon-strip-folder-header.drag-over-above, .icon-strip-folder-header.drag-over-below");
  for (var i = 0; i < els.length; i++) {
    els[i].classList.remove("drag-over-above", "drag-over-below");
  }
}

// Drag handlers for a folder group (dragging the whole folder to reorder)
export function setupFolderDragHandlers(headerEl, folderEl, folderName) {
  headerEl.setAttribute("draggable", "true");

  headerEl.addEventListener("dragstart", function (e) {
    // Only treat as folder drag if click started on the header itself (not a child button)
    draggedFolderName = folderName;
    draggedEl = folderEl;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", "folder:" + folderName);

    var ghost = document.createElement("div");
    ghost.textContent = folderName;
    ghost.style.cssText = "position:fixed;left:-200px;top:-200px;width:38px;height:38px;border-radius:12px;" +
      "background:var(--accent);color:var(--on-accent);display:flex;align-items:center;justify-content:center;" +
      "font-size:13px;font-weight:600;pointer-events:none;z-index:-1;";
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 19, 19);
    setTimeout(function () { ghost.remove(); }, 0);

    setTimeout(function () { folderEl.classList.add("dragging"); }, 0);
    hideIconTooltip();
  });

  headerEl.addEventListener("dragend", function () {
    folderEl.classList.remove("dragging");
    clearFolderDragIndicators();
    clearDragIndicators();
    draggedFolderName = null;
    draggedEl = null;
  });
}

// Folder header: drop target for projects (add to folder) AND drag target for reordering folder
export function setupFolderHeaderDrop(headerEl, fn) {
  headerEl.addEventListener("dragover", function (e) {
    if (!draggedFolderName && !draggedSlug) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";

    if (draggedFolderName) {
      // A folder is being dragged — show above/below reorder indicator
      if (draggedFolderName === fn) return; // can't drop on itself
      var rect = headerEl.getBoundingClientRect();
      var pct = (e.clientY - rect.top) / rect.height;
      clearFolderDragIndicators();
      clearDragIndicators();
      if (pct < 0.5) {
        headerEl.classList.add("drag-over-above");
      } else {
        headerEl.classList.add("drag-over-below");
      }
    } else {
      // A project is being dragged — highlight folder for add-to-folder
      // Don't show add highlight if this project is already in this folder
      var projects = projectList();
      var alreadyInCheck = false;
      for (var ai = 0; ai < projects.length; ai++) {
        if (projects[ai].slug === draggedSlug && projects[ai].folderName === fn) {
          alreadyInCheck = true; break;
        }
      }
      if (!alreadyInCheck) headerEl.classList.add("drag-over-folder");
    }
  });
  headerEl.addEventListener("dragleave", function (e) {
    if (e.relatedTarget && headerEl.contains(e.relatedTarget)) return;
    headerEl.classList.remove("drag-over-folder", "drag-over-above", "drag-over-below");
  });
  headerEl.addEventListener("drop", function (e) {
    e.preventDefault();
    e.stopPropagation();
    var wasBelow = headerEl.classList.contains("drag-over-below");
    headerEl.classList.remove("drag-over-folder", "drag-over-above", "drag-over-below");
    clearFolderDragIndicators();

    var projects = projectList();
    if (draggedFolderName && draggedFolderName !== fn) {
      // Reorder folder: move dragged folder before/after this folder
      // Find first slug that belongs to this target folder
      var firstTargetSlug = null;
      for (var ti = 0; ti < projects.length; ti++) {
        if (projects[ti].folderName === fn) { firstTargetSlug = projects[ti].slug; break; }
      }
      if (firstTargetSlug) reorderWithFolder(draggedFolderName, firstTargetSlug, wasBelow);
      return;
    }

    if (!draggedSlug) return;
    // Project dropped on folder header — add to folder
    var alreadyIn = false;
    for (var ci = 0; ci < projects.length; ci++) {
      if (projects[ci].slug === draggedSlug && projects[ci].folderName === fn) {
        alreadyIn = true; break;
      }
    }
    if (!alreadyIn) {
      var ws = getWs();
      if (ws && store.get('connected')) {
        ws.send(JSON.stringify({ type: "set_project_folder", slug: draggedSlug, folderName: fn }));
      }
    }
  });
}

// Reorder the full project list by moving a folder's slugs as a block.
// insertBeforeSlug: the slug (or folder sentinel "folder:<name>") before which to insert.
// insertAfter: if true, insert after that slug instead.
function reorderWithFolder(folderName, targetSlug, insertAfter) {
  var projects = projectList();
  // Collect all slugs in order from the DOM
  var container = document.getElementById("icon-strip-projects");
  var items = container.querySelectorAll(".icon-strip-item");
  var allSlugs = [];
  for (var i = 0; i < items.length; i++) {
    allSlugs.push(items[i].dataset.slug);
  }

  // Partition into folder slugs and the rest
  var folderSlugs = [];
  var otherSlugs = [];
  for (var j = 0; j < allSlugs.length; j++) {
    var s = allSlugs[j];
    var inFolder = false;
    for (var k = 0; k < projects.length; k++) {
      if (projects[k].slug === s && projects[k].folderName === folderName) {
        inFolder = true; break;
      }
    }
    if (inFolder) folderSlugs.push(s);
    else otherSlugs.push(s);
  }

  // Find insertion point in otherSlugs based on targetSlug
  var insertIdx = otherSlugs.indexOf(targetSlug);
  if (insertIdx === -1) {
    // Target might be in a different folder — find any slug from that folder
    for (var li = 0; li < projects.length; li++) {
      if (projects[li].folderName === targetSlug) {
        // targetSlug is actually a folder name; find its first slug in otherSlugs
        var firstFolderSlug = otherSlugs.find ? otherSlugs.find(function (sl) {
          for (var m = 0; m < projects.length; m++) {
            if (projects[m].slug === sl && projects[m].folderName === targetSlug) return true;
          }
          return false;
        }) : null;
        if (firstFolderSlug) insertIdx = otherSlugs.indexOf(firstFolderSlug);
        break;
      }
    }
  }
  if (insertIdx === -1) insertIdx = otherSlugs.length; // fallback: append
  if (insertAfter) insertIdx++;

  // Splice folder slugs in at the insertion point
  var result = otherSlugs.slice(0, insertIdx).concat(folderSlugs).concat(otherSlugs.slice(insertIdx));

  var ws = getWs();
  if (ws && store.get('connected')) {
    ws.send(JSON.stringify({ type: "reorder_projects", slugs: result }));
  }
}
