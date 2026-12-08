import { iconHtml, refreshIcons } from './icons.js';
import { escapeHtml } from './utils.js';
import { closeSidebar } from './sidebar.js';
import { closeTerminal } from './terminal.js';
import { initFileIcons, getFileIconSvg, getFolderIconSvg } from './fileicons.js';
import { clearPendingNavigate as _clearPendingNavigate } from './pending-navigate.js';
import { registerHandlers } from './message-registry.js';
import {
  isHistoryVisible,
  hasHistoryEntries,
  resetHistoryState,
  beginFileHistory,
  toggleHistoryPanel,
} from './filebrowser-history.js';
import {
  currentContent,
  currentFilePath,
  isInlineDiffActive,
  endInlineDiff,
  markRefreshPending,
  resetViewerState,
  initViewerControls,
  showFileContent,
  showInlineDiff,
} from './filebrowser-viewer.js';

var ctx;
// filebrowser-history.js reaches the private ctx only through these accessors.
export function getFileViewerEl() { return ctx.fileViewerEl; }
export function getMessagesEl() { return ctx.messagesEl; }
export function getActiveSessionId() { return ctx.activeSessionId; }
export function sendToServer(msg) {
  if (ctx.ws && ctx.connected) ctx.ws.send(JSON.stringify(msg));
}
var showDropHint = function () {};
var treeData = Object.create(null);  // path -> { loaded, children }
// pendingNavigate state delegated to ./pending-navigate.js (DOM-free, testable)
// The viewer state (currentContent, currentFilePath, ...) is owned by
// filebrowser-viewer.js; this module reads it as live bindings.

export function initFileBrowser(_ctx) {
  ctx = _ctx;

  // Load material file icons in background
  initFileIcons().then(function () {
    // Re-render tree if already loaded, so file icons appear
    if (treeData["."] && treeData["."].loaded) {
      renderTree();
    }
  });

  // --- Keyboard navigation ---
  // Arrow keys move a "keyboard focus" ring through visible tree items,
  // Enter activates (opens a file or toggles a folder), Left/Right
  // collapses/expands folders and ascends/descends into them. The tree
  // gets a tabindex so it can receive focus and keydown events.
  if (ctx.fileTreeEl) {
    ctx.fileTreeEl.setAttribute('tabindex', '0');
    ctx.fileTreeEl.addEventListener('keydown', handleTreeKeyDown);
    // When the user clicks any tree row, promote it to keyboard focus
    // as well so subsequent arrow keys continue from that position.
    ctx.fileTreeEl.addEventListener('click', function (e) {
      var row = e.target && e.target.closest && e.target.closest('.file-tree-item');
      if (row) setKbFocus(row);
    });
  }

  // Search input <-> tree keyboard bridge:
  //   Enter in the search box drops focus back onto the tree and
  //   highlights the first visible result so the user can keep
  //   navigating with arrows. ArrowDown does the same for convenience.
  var searchInput = document.getElementById('fb-search-input');
  if (searchInput) {
    searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === 'ArrowDown') {
        e.preventDefault();
        focusFileTree();
        var items = getVisibleTreeItems();
        if (items.length) setKbFocus(items[0]);
      }
    });
  }

  // --- Drag-and-drop file paths into message input ---
  var inputEl = document.getElementById("input");
  var dropHintEl = null;
  var dropHintTimer = null;

  showDropHint = function () {
    if (!inputEl) return;
    if (!dropHintEl) {
      dropHintEl = document.createElement("div");
      dropHintEl.className = "fb-drop-hint";
      dropHintEl.textContent = "Drop here to insert file path";
      inputEl.parentElement.style.position = "relative";
      inputEl.parentElement.appendChild(dropHintEl);
    }
    dropHintEl.classList.add("visible");
    clearTimeout(dropHintTimer);
    // Auto-hide after drag ends without drop
    dropHintTimer = setTimeout(function () { hideDropHint(); }, 3000);
  }

  function hideDropHint() {
    clearTimeout(dropHintTimer);
    if (dropHintEl) dropHintEl.classList.remove("visible");
  }

  if (inputEl) {
    inputEl.addEventListener("dragover", function (e) {
      if (e.dataTransfer.types.indexOf("text/plain") !== -1) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        inputEl.classList.add("drop-target");
      }
    });
    inputEl.addEventListener("dragleave", function () {
      inputEl.classList.remove("drop-target");
    });
    inputEl.addEventListener("drop", function (e) {
      inputEl.classList.remove("drop-target");
      hideDropHint();
      var filePath = e.dataTransfer.getData("text/plain");
      if (!filePath) return;
      e.preventDefault();
      var cursorPos = inputEl.selectionStart || 0;
      var before = inputEl.value.substring(0, cursorPos);
      var after = inputEl.value.substring(cursorPos);
      var prefix = before.length > 0 && before[before.length - 1] !== " " && before[before.length - 1] !== "\n" ? " " : "";
      var suffix = after.length > 0 && after[0] !== " " && after[0] !== "\n" ? " " : "";
      inputEl.value = before + prefix + filePath + suffix + after;
      var newPos = cursorPos + prefix.length + filePath.length + suffix.length;
      inputEl.setSelectionRange(newPos, newPos);
      inputEl.focus();
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Hide hint when drag ends anywhere on the page
    document.addEventListener("dragend", function () {
      inputEl.classList.remove("drop-target");
      hideDropHint();
    });
  }

  // Close button
  document.getElementById("file-viewer-close").addEventListener("click", function () {
    closeFileViewer();
  });

  // Fullscreen toggle
  document.getElementById("file-viewer-fullscreen").addEventListener("click", function () {
    var isFs = ctx.fileViewerEl.classList.toggle("panel-fullscreen");
    var icon = this.querySelector("[data-lucide]");
    if (icon) {
      icon.setAttribute("data-lucide", isFs ? "minimize-2" : "maximize-2");
      refreshIcons();
    }
  });

  // Copy, markdown render toggle and PDF export buttons
  initViewerControls();

  // History button
  document.getElementById("file-viewer-history").addEventListener("click", function () {
    if (!hasHistoryEntries()) return;
    endInlineDiff();
    ctx.fileViewerEl.classList.remove("file-viewer-wide");
    toggleHistoryPanel();
  });

  // File viewer refresh button
  var viewerRefreshBtn = document.getElementById("file-viewer-refresh");
  if (viewerRefreshBtn) {
    viewerRefreshBtn.addEventListener("click", function () {
      if (!currentFilePath) return;
      viewerRefreshBtn.classList.add("spinning");
      setTimeout(function () { viewerRefreshBtn.classList.remove("spinning"); }, 500);
      requestFileContent(currentFilePath);
    });
  }

  // Refresh button
  var refreshBtn = document.getElementById("file-panel-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () {
      refreshBtn.classList.add("spinning");
      setTimeout(function () { refreshBtn.classList.remove("spinning"); }, 500);
      refreshTree();
    });
  }

  // ESC to close
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !ctx.fileViewerEl.classList.contains("hidden")) {
      closeFileViewer();
    }
  });

  // --- File search ---
  var fbSearchInput = document.getElementById("fb-search-input");
  var searchDebounce = null;

  if (fbSearchInput) {
    fbSearchInput.addEventListener("input", function () {
      var q = fbSearchInput.value.trim();
      if (searchDebounce) clearTimeout(searchDebounce);
      if (!q) {
        renderTree();
        restoreExpanded({});
        return;
      }
      searchDebounce = setTimeout(function () {
        if (ctx.ws && ctx.connected) {
          ctx.ws.send(JSON.stringify({ type: "fs_search", query: q }));
        }
      }, 200);
    });
    fbSearchInput.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && fbSearchInput.value) {
        e.stopPropagation();
        fbSearchInput.value = "";
        renderTree();
        restoreExpanded({});
      }
    });
  }
}

// --- Keyboard navigation helpers ---

var _kbFocused = null;

export function focusFileTree() {
  if (!ctx || !ctx.fileTreeEl) return;
  ctx.fileTreeEl.focus();
  if (!_kbFocused) {
    var first = ctx.fileTreeEl.querySelector('.file-tree-item');
    if (first) setKbFocus(first);
  }
}

function setKbFocus(el) {
  if (_kbFocused && _kbFocused !== el) _kbFocused.classList.remove('fb-kb-focus');
  _kbFocused = el || null;
  if (el) {
    el.classList.add('fb-kb-focus');
    if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }
}

function isDirRow(row) {
  // Folder rows carry the chevron; file rows use a spacer instead.
  return !!(row && row.querySelector && row.querySelector('.file-tree-chevron'));
}

function getVisibleTreeItems() {
  if (!ctx || !ctx.fileTreeEl) return [];
  var all = ctx.fileTreeEl.querySelectorAll('.file-tree-item');
  var out = [];
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    // Skip anything nested inside a hidden .file-tree-children subtree.
    var hidden = false;
    var p = el.parentNode;
    while (p && p !== ctx.fileTreeEl) {
      if (p.classList && p.classList.contains('file-tree-children') && p.classList.contains('hidden')) {
        hidden = true;
        break;
      }
      p = p.parentNode;
    }
    if (!hidden) out.push(el);
  }
  return out;
}

function moveKbFocus(delta) {
  var items = getVisibleTreeItems();
  if (items.length === 0) return;
  var idx = _kbFocused ? items.indexOf(_kbFocused) : -1;
  if (idx === -1) {
    idx = delta > 0 ? 0 : items.length - 1;
  } else {
    idx = Math.max(0, Math.min(items.length - 1, idx + delta));
  }
  setKbFocus(items[idx]);
}

function kbExpandOrDescend() {
  if (!_kbFocused) return;
  if (!isDirRow(_kbFocused)) return;
  if (!_kbFocused.classList.contains('expanded')) {
    _kbFocused.click(); // triggers the existing expand handler
    return;
  }
  // Already expanded — move focus to first child.
  var children = _kbFocused.nextElementSibling;
  if (children && children.classList.contains('file-tree-children')) {
    var first = children.querySelector('.file-tree-item');
    if (first) setKbFocus(first);
  }
}

function kbCollapseOrAscend() {
  if (!_kbFocused) return;
  if (isDirRow(_kbFocused) && _kbFocused.classList.contains('expanded')) {
    _kbFocused.click(); // triggers existing collapse handler
    return;
  }
  // On a file or a collapsed folder — move focus to the parent folder.
  var container = _kbFocused.parentNode;
  if (container && container.classList && container.classList.contains('file-tree-children')) {
    var parentRow = container.previousElementSibling;
    if (parentRow && parentRow.classList && parentRow.classList.contains('file-tree-item')) {
      setKbFocus(parentRow);
    }
  }
}

function kbActivate() {
  if (_kbFocused) _kbFocused.click();
}

function handleTreeKeyDown(e) {
  // Any arrow key with an empty tree (e.g. "No files found" for a
  // search query) hands focus back to the search input so the user
  // can fix the query without clicking.
  var isArrow = e.key === 'ArrowDown' || e.key === 'ArrowUp'
             || e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  if (isArrow && getVisibleTreeItems().length === 0) {
    e.preventDefault();
    var emptySearch = document.getElementById('fb-search-input');
    if (emptySearch) {
      if (_kbFocused) _kbFocused.classList.remove('fb-kb-focus');
      _kbFocused = null;
      emptySearch.focus();
      try { emptySearch.select(); } catch (err) { /* ignore */ }
    }
    return;
  }

  if (e.key === 'ArrowDown') { e.preventDefault(); moveKbFocus(1); return; }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    // At the top of the visible tree, pressing Up hands focus to the
    // search box — a natural escape upward. Enter there brings focus
    // back to the tree (handled by the search input's keydown below).
    var items = getVisibleTreeItems();
    if (items.length && _kbFocused === items[0]) {
      var searchInput = document.getElementById('fb-search-input');
      if (searchInput) {
        if (_kbFocused) _kbFocused.classList.remove('fb-kb-focus');
        searchInput.focus();
        try { searchInput.select(); } catch (err) { /* ignore */ }
        return;
      }
    }
    moveKbFocus(-1);
    return;
  }
  if (e.key === 'ArrowRight'){ e.preventDefault(); kbExpandOrDescend(); return; }
  if (e.key === 'ArrowLeft') { e.preventDefault(); kbCollapseOrAscend(); return; }
  if (e.key === 'Enter')     { e.preventDefault(); kbActivate(); return; }
  if (e.key === 'Home')      { e.preventDefault(); var items3 = getVisibleTreeItems(); if (items3.length) setKbFocus(items3[0]); return; }
  if (e.key === 'End')       { e.preventDefault(); var items4 = getVisibleTreeItems(); if (items4.length) setKbFocus(items4[items4.length - 1]); return; }
}

// --- File watch helpers ---
function sendWatch(filePath) {
  if (ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "fs_watch", path: filePath }));
  }
}

function sendUnwatch() {
  if (ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "fs_unwatch" }));
  }
}

export function closeFileViewer() {
  sendUnwatch();
  endInlineDiff();
  ctx.fileViewerEl.classList.remove("file-viewer-wide");
  ctx.fileViewerEl.classList.remove("panel-fullscreen");
  ctx.fileViewerEl.classList.add("hidden");
  // Reset fullscreen icon
  var fsIcon = document.querySelector("#file-viewer-fullscreen [data-lucide]");
  if (fsIcon) {
    fsIcon.setAttribute("data-lucide", "maximize-2");
    refreshIcons();
  }
}

export function resetFileBrowser() {
  // Close viewer
  closeFileViewer();
  // Clear all cached state
  treeData = Object.create(null);
  resetViewerState();
  resetHistoryState();
  _clearPendingNavigate();
  pendingReadPath = null;
  pendingOpenMode = null;
  // Clear tree UI
  if (ctx && ctx.fileTreeEl) ctx.fileTreeEl.innerHTML = "";
  // Hide the file browser panel, show sessions panel
  var filesPanel = document.getElementById("sidebar-panel-files");
  var sessionsPanel = document.getElementById("sidebar-panel-sessions");
  var sessionsHeaderContent = document.getElementById("sessions-header-content");
  if (filesPanel) filesPanel.classList.add("hidden");
  if (sessionsPanel) sessionsPanel.classList.remove("hidden");
  if (sessionsHeaderContent) sessionsHeaderContent.classList.remove("hidden");
}

var pendingOpenMode = null; // { path, type: "diff", oldStr, newStr } or null
var pendingReadPath = null; // path of the in-flight fs_read request, for correlating the reply

export function openFile(filePath, opts) {
  if (!filePath) return;
  if (opts && opts.diff) {
    pendingOpenMode = { path: filePath, type: "diff", oldStr: opts.diff.oldStr, newStr: opts.diff.newStr };
  } else {
    pendingOpenMode = null;
  }
  requestFileContent(filePath);
}

export function loadRootDirectory() {
  if (treeData["."] && treeData["."].loaded) return;
  requestDirectory(".");
}

export function refreshTree() {
  // Collect currently expanded directory paths
  var expandedDirs = ["."];
  var expandedEls = ctx.fileTreeEl.querySelectorAll(".file-tree-item.expanded");
  for (var i = 0; i < expandedEls.length; i++) {
    var childEl = expandedEls[i].nextElementSibling;
    if (childEl && childEl.dataset.parentPath) {
      expandedDirs.push(childEl.dataset.parentPath);
    }
  }
  // Clear cache for expanded dirs and re-request them
  for (var j = 0; j < expandedDirs.length; j++) {
    delete treeData[expandedDirs[j]];
    requestDirectory(expandedDirs[j]);
  }
}

function requestDirectory(dirPath) {
  if (ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "fs_list", path: dirPath }));
  }
}

function requestFileContent(filePath) {
  pendingReadPath = filePath;
  if (ctx.ws && ctx.connected) {
    ctx.ws.send(JSON.stringify({ type: "fs_read", path: filePath }));
  }
}

export function refreshIfOpen(filePath) {
  if (!currentFilePath || ctx.fileViewerEl.classList.contains("hidden")) return;
  // Don't refresh while history panel or inline diff is showing
  if (isHistoryVisible() || isInlineDiffActive()) return;
  // Compare by suffix — tool paths are absolute, currentFilePath is relative
  if (filePath === currentFilePath || filePath.endsWith("/" + currentFilePath)) {
    markRefreshPending();
    requestFileContent(currentFilePath);
  }
}

// --- WS handlers ---

export function handleFsSearch(msg) {
  var entries = msg.entries || [];
  var query = (msg.query || "").trim().toLowerCase();
  if (!query) return;

  ctx.fileTreeEl.innerHTML = "";

  if (entries.length === 0) {
    ctx.fileTreeEl.innerHTML = '<div class="fb-search-empty">No files found</div>';
    return;
  }

  // Build a tree structure from flat search results
  // Keyed by file and directory names, so a file called "constructor" or
  // "__proto__" must not find an inherited entry.
  var tree = Object.create(null);
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    var parts = entry.path.split("/");
    var node = tree;
    for (var j = 0; j < parts.length; j++) {
      if (!node[parts[j]]) node[parts[j]] = Object.create(null);
      if (j === parts.length - 1) {
        node[parts[j]]._entry = entry;
      } else {
        node = node[parts[j]];
      }
    }
  }

  renderFilteredTree(ctx.fileTreeEl, tree, 0, query);
  refreshIcons();
}

function renderFilteredTree(container, tree, depth, query) {
  var keys = Object.keys(tree);
  var dirs = [];
  var files = [];
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] === "_entry") continue;
    var node = tree[keys[i]];
    var entry = node._entry;
    if (entry && entry.type === "file") {
      files.push(keys[i]);
    } else {
      dirs.push(keys[i]);
    }
  }
  dirs.sort(function (a, b) {
    var aH = a.charAt(0) === ".";
    var bH = b.charAt(0) === ".";
    if (aH !== bH) return aH ? 1 : -1;
    return a.localeCompare(b);
  });
  files.sort(function (a, b) {
    var aH = a.charAt(0) === ".";
    var bH = b.charAt(0) === ".";
    if (aH !== bH) return aH ? 1 : -1;
    return a.localeCompare(b);
  });

  var allKeys = dirs.concat(files);
  for (var k = 0; k < allKeys.length; k++) {
    var name = allKeys[k];
    var node = tree[name];
    var entry = node._entry;
    var isDir = !entry || entry.type === "dir";

    var row = document.createElement("div");
    row.className = "file-tree-item" + (isDir ? " expanded" : "");
    row.style.paddingLeft = (8 + depth * 16) + "px";
    if (entry) {
      row.draggable = true;
      row.dataset.path = entry.path;
      row.addEventListener("dragstart", function (e) {
        var cwd = ctx.cwd || "";
        var rel = this.dataset.path;
        var abs = cwd ? cwd.replace(/\/$/, "") + "/" + rel : rel;
        e.dataTransfer.setData("text/plain", abs);
        e.dataTransfer.effectAllowed = "copy";
      });
    }

    var nameHtml = highlightMatch(name, query);

    if (isDir) {
      row.innerHTML =
        '<span class="file-tree-chevron">' + iconHtml("chevron-right") + '</span>' +
        '<span class="file-tree-icon file-tree-folder-icon"></span>' +
        '<span class="file-tree-name">' + nameHtml + '</span>';

      (function (iconEl, n) {
        getFolderIconSvg(n, true, function (svg) { iconEl.innerHTML = svg; });
      })(row.querySelector(".file-tree-folder-icon"), name);

      var childContainer = document.createElement("div");
      childContainer.className = "file-tree-children";

      // Toggle expand/collapse on click
      (function (rowEl, childEl, folderName) {
        rowEl.addEventListener("click", function (e) {
          e.stopPropagation();
          var isExpanded = rowEl.classList.contains("expanded");
          rowEl.classList.toggle("expanded");
          childEl.classList.toggle("hidden", isExpanded);
          var folderIconEl = rowEl.querySelector(".file-tree-folder-icon");
          if (folderIconEl) {
            getFolderIconSvg(folderName, !isExpanded, function (svg) { folderIconEl.innerHTML = svg; });
          }
        });
      })(row, childContainer, name);

      container.appendChild(row);
      container.appendChild(childContainer);
      renderFilteredTree(childContainer, node, depth + 1, query);
    } else {
      row.innerHTML =
        '<span class="file-tree-spacer"></span>' +
        '<span class="file-tree-icon">' + getFileIconSvg(name) + '</span>' +
        '<span class="file-tree-name">' + nameHtml + '</span>';

      (function (filePath, rowEl) {
        rowEl.addEventListener("click", function (e) {
          e.stopPropagation();
          var prev = ctx.fileTreeEl.querySelector(".file-tree-item.active");
          if (prev) prev.classList.remove("active");
          rowEl.classList.add("active");
          requestFileContent(filePath);
          if (window.innerWidth <= 768) closeSidebar();
        });
      })(entry.path, row);

      container.appendChild(row);
    }
  }
}

function highlightMatch(text, query) {
  var lower = text.toLowerCase();
  var idx = lower.indexOf(query);
  if (idx === -1) return escapeHtml(text);
  return escapeHtml(text.substring(0, idx)) +
    '<mark>' + escapeHtml(text.substring(idx, idx + query.length)) + '</mark>' +
    escapeHtml(text.substring(idx + query.length));
}

export function handleFsList(msg) {
  var dirPath = msg.path || ".";
  treeData[dirPath] = { loaded: true, children: msg.entries || [] };

  if (msg.error) {
    if (dirPath === ".") {
      ctx.fileTreeEl.innerHTML = '<div class="file-tree-error">' + escapeHtml(msg.error) + '</div>';
    } else {
      var errEl = ctx.fileTreeEl.querySelector('.file-tree-children[data-parent-path="' + dirPath + '"]');
      if (errEl) {
        errEl.innerHTML = '<div class="file-tree-error">' + escapeHtml(msg.error) + '</div>';
      }
    }
    return;
  }

  // Root level
  if (dirPath === ".") {
    // Preserve expanded state across re-render
    var expandedSet = Object.create(null);
    var expandedEls = ctx.fileTreeEl.querySelectorAll(".file-tree-item.expanded");
    for (var ei = 0; ei < expandedEls.length; ei++) {
      var sib = expandedEls[ei].nextElementSibling;
      if (sib && sib.dataset.parentPath) expandedSet[sib.dataset.parentPath] = true;
    }
    renderTree();
    restoreExpanded(expandedSet);
    return;
  }

  // Sub-directory: re-render its child container
  var childEl = ctx.fileTreeEl.querySelector('.file-tree-children[data-parent-path="' + dirPath + '"]');
  if (childEl) {
    childEl.innerHTML = "";
    var depth = dirPath.split("/").length;
    renderEntries(childEl, treeData[dirPath].children, depth);
    refreshIcons();
  }
}

export function handleDirChanged(msg) {
  var dirPath = msg.path || ".";
  var oldData = treeData[dirPath];
  treeData[dirPath] = { loaded: true, children: msg.entries || [] };

  // Only re-render if the entries actually changed
  if (oldData && oldData.loaded) {
    var oldKeys = (oldData.children || []).map(function (e) { return e.name + ":" + e.type; }).sort().join(",");
    var newKeys = (msg.entries || []).map(function (e) { return e.name + ":" + e.type; }).sort().join(",");
    if (oldKeys === newKeys) return;
  }

  // Collect expanded directories before re-render
  var expandedSet = Object.create(null);
  var expandedEls = ctx.fileTreeEl.querySelectorAll(".file-tree-item.expanded");
  for (var i = 0; i < expandedEls.length; i++) {
    var sib = expandedEls[i].nextElementSibling;
    if (sib && sib.dataset.parentPath) expandedSet[sib.dataset.parentPath] = true;
  }

  if (dirPath === ".") {
    renderTree();
    // Restore expanded state
    restoreExpanded(expandedSet);
  } else {
    var childEl = ctx.fileTreeEl.querySelector('.file-tree-children[data-parent-path="' + dirPath + '"]');
    if (childEl && !childEl.classList.contains("hidden")) {
      childEl.innerHTML = "";
      var depth = dirPath.split("/").length;
      renderEntries(childEl, treeData[dirPath].children, depth);
      refreshIcons();
    }
  }
}

function restoreExpanded(expandedSet) {
  var containers = ctx.fileTreeEl.querySelectorAll(".file-tree-children");
  for (var i = 0; i < containers.length; i++) {
    var p = containers[i].dataset.parentPath;
    if (p && expandedSet[p] && treeData[p] && treeData[p].loaded) {
      containers[i].classList.remove("hidden");
      var row = containers[i].previousElementSibling;
      if (row) row.classList.add("expanded");
      containers[i].innerHTML = "";
      var depth = p.split("/").length;
      renderEntries(containers[i], treeData[p].children, depth);
    }
  }
  // Restore active file highlight
  if (currentFilePath && !ctx.fileViewerEl.classList.contains("hidden")) {
    var items = ctx.fileTreeEl.querySelectorAll(".file-tree-item");
    for (var j = 0; j < items.length; j++) {
      var nameEl = items[j].querySelector(".file-tree-name");
      if (nameEl && nameEl.textContent === currentFilePath.split("/").pop()) {
        items[j].classList.add("active");
        break;
      }
    }
  }
  refreshIcons();
}

export function handleFsRead(msg) {
  // Correlate against the in-flight request — a reply for a path we're no
  // longer waiting on (e.g. the user opened a different file, or the
  // request raced a fs_watch-triggered handleFileChanged) must be dropped
  // rather than silently applied to whatever is currently open.
  if (msg.path !== pendingReadPath) return;
  pendingReadPath = null;
  showFile(msg);
}

// --- Tree rendering ---

function renderTree() {
  var root = treeData["."];
  if (!root || !root.children || root.children.length === 0) {
    ctx.fileTreeEl.innerHTML = '<div class="file-tree-empty">No files</div>';
    return;
  }
  ctx.fileTreeEl.innerHTML = "";
  renderEntries(ctx.fileTreeEl, root.children, 0);
  refreshIcons();
}

function sortEntries(entries) {
  return entries.slice().sort(function (a, b) {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    var aH = a.name.charAt(0) === ".";
    var bH = b.name.charAt(0) === ".";
    if (aH !== bH) return aH ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

function renderEntries(container, entries, depth) {
  var sorted = sortEntries(entries);

  for (var i = 0; i < sorted.length; i++) {
    var entry = sorted[i];
    var row = document.createElement("div");
    row.className = "file-tree-item";
    row.style.paddingLeft = (8 + depth * 16) + "px";

    row.draggable = true;
    row.dataset.path = entry.path;
    row.addEventListener("dragstart", function (e) {
      var cwd = ctx.cwd || "";
      var rel = this.dataset.path;
      var abs = cwd ? cwd.replace(/\/$/, "") + "/" + rel : rel;
      e.dataTransfer.setData("text/plain", abs);
      e.dataTransfer.effectAllowed = "copy";
      showDropHint();
    });

    if (entry.type === "dir") {
      row.innerHTML =
        '<span class="file-tree-chevron">' + iconHtml("chevron-right") + '</span>' +
        '<span class="file-tree-icon file-tree-folder-icon"></span>' +
        '<span class="file-tree-name">' + escapeHtml(entry.name) + '</span>';

      // Async-load folder icon SVG
      (function (iconEl, name) {
        getFolderIconSvg(name, false, function (svg) {
          iconEl.innerHTML = svg;
        });
      })(row.querySelector(".file-tree-folder-icon"), entry.name);

      var childContainer = document.createElement("div");
      childContainer.className = "file-tree-children hidden";
      childContainer.dataset.parentPath = entry.path;

      (function (dirPath, childEl, rowEl, folderName) {
        rowEl.addEventListener("click", function (e) {
          e.stopPropagation();
          var isExpanded = rowEl.classList.contains("expanded");
          if (isExpanded) {
            rowEl.classList.remove("expanded");
            childEl.classList.add("hidden");
          } else {
            rowEl.classList.add("expanded");
            childEl.classList.remove("hidden");
            if (!treeData[dirPath] || !treeData[dirPath].loaded) {
              childEl.innerHTML = '<div class="file-tree-loading">Loading...</div>';
              requestDirectory(dirPath);
            } else {
              childEl.innerHTML = "";
              var d = dirPath.split("/").length;
              renderEntries(childEl, treeData[dirPath].children, d);
              refreshIcons();
            }
          }
          // Swap folder icon open/closed
          var folderIconEl = rowEl.querySelector(".file-tree-folder-icon");
          if (folderIconEl) {
            getFolderIconSvg(folderName, !isExpanded, function (svg) {
              folderIconEl.innerHTML = svg;
            });
          }
        });
      })(entry.path, childContainer, row, entry.name);

      container.appendChild(row);
      container.appendChild(childContainer);
    } else {
      var fileSvg = getFileIconSvg(entry.name);
      row.innerHTML =
        '<span class="file-tree-spacer"></span>' +
        '<span class="file-tree-icon">' + fileSvg + '</span>' +
        '<span class="file-tree-name">' + escapeHtml(entry.name) + '</span>';

      (function (filePath, rowEl) {
        rowEl.addEventListener("click", function (e) {
          e.stopPropagation();
          // Mark active
          var prev = ctx.fileTreeEl.querySelector(".file-tree-item.active");
          if (prev) prev.classList.remove("active");
          rowEl.classList.add("active");
          requestFileContent(filePath);
          // Mobile: close sidebar
          if (window.innerWidth <= 768) {
            closeSidebar();
          }
        });
      })(entry.path, row);

      container.appendChild(row);
    }
  }
}


// --- File viewer ---

// Opens a read result: the viewer renders it, then this sequences the panel,
// the file watch and the history request around it.
function showFile(msg) {
  var keepRenderState = showFileContent(msg);

  closeTerminal();
  ctx.fileViewerEl.classList.remove("hidden");
  sendWatch(msg.path);

  // If opened with a diff request, show full-file split diff in wide mode.
  // Guard against a stale pendingOpenMode meant for a different path (e.g.
  // the diff-open request was superseded by a plain openFile() before the
  // fs_read reply arrived).
  if (pendingOpenMode && pendingOpenMode.path === msg.path && pendingOpenMode.type === "diff" && currentContent != null) {
    var diffOpts = pendingOpenMode;
    pendingOpenMode = null;
    beginFileHistory(msg.path);
    showInlineDiff(diffOpts.oldStr, diffOpts.newStr);
    return;
  }
  pendingOpenMode = null;

  // Request edit history for this file (skip on auto-refresh)
  if (!keepRenderState) beginFileHistory(msg.path);
}

export function handleFileChanged(msg) {
  if (!msg.path || msg.path !== currentFilePath) return;
  if (ctx.fileViewerEl.classList.contains("hidden")) return;
  if (isHistoryVisible() || isInlineDiffActive()) return;
  if (msg.content === currentContent) return;

  var bodyEl = document.getElementById("file-viewer-body");
  var scrollPos = bodyEl ? bodyEl.scrollTop : 0;
  markRefreshPending();
  showFile(msg);
  if (bodyEl) bodyEl.scrollTop = scrollPos;
}

// --- WS message registry (lr-4e49 Part 2) ---
// Registers this module's own result/event handlers directly with the
// app-messages.js registry instead of app-messages.js importing and
// switch-casing them itself. Runs once at module load — app.js imports
// every domain module (including this one) before connect() opens the
// WebSocket, so registration always completes before any message can
// arrive (see lib/public/app.js).
// fs_read_result is NOT registered here even though handleFsRead lives in
// this module: the wire message is shared with the CLAUDE.md instructions
// editor in project-settings.js (msg.path === "CLAUDE.md" &&
// isProjectSettingsOpen() routes there instead). That routing decision
// needs both modules and stays a core case in app-messages.js.
registerHandlers({
  fs_list_result: handleFsList,
  fs_search_result: handleFsSearch,
  fs_file_changed: handleFileChanged,
  fs_dir_changed: handleDirChanged,
});
