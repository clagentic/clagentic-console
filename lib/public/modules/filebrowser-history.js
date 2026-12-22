// File edit history for the file viewer: timeline, compare, view-at-commit and
// go-to-chat. The single owner of the history state below; filebrowser.js uses
// only the exported functions. currentContent and currentFilePath are read as
// live bindings from filebrowser-viewer.js, and the viewer element, message pane,
// active session and socket send go through its narrow accessors, at call time.
import { iconHtml, refreshIcons } from './icons.js';
import { relativeTime } from './utils.js';
import { renderUnifiedDiff, renderSplitDiff } from './diff.js';
import { setPendingNavigate as _setPendingNavigate } from './pending-navigate.js';
import { registerHandlers } from './message-registry.js';
import { VENDOR_NAMES, activeVendorId } from './vendor-registry.js';
import {
  getFileViewerEl,
  getMessagesEl,
  getActiveSessionId,
  sendToServer,
  closeFileViewer,
} from './filebrowser.js';
import {
  currentContent,
  currentFilePath,
  currentLang,
  mapExtToLanguage,
  renderCodeWithLineNumbers,
  rerenderFileContent,
} from './filebrowser-viewer.js';

var historyVisible = false;
var currentHistoryEntries = [];
var historyError = null;     // why git's history could not be read, or null
var selectedEntries = [];    // up to 2 selected for compare
var compareMode = false;
var gitDiffCache = Object.create(null);       // hash -> diff text
var fileAtCache = Object.create(null);        // hash:path -> file content
var pendingFileAt = null;    // { hash, path, cb } for the in-flight fs_file_at request, or null

// A commit hash alone does not name file content: one commit holds many files.
// Hashes are hex, so the first colon always splits hash from path.
function fileAtKey(hash, path) {
  return hash + ":" + path;
}

// --- State API used by filebrowser.js ---

export function isHistoryVisible() {
  return historyVisible;
}

export function hasHistoryEntries() {
  return currentHistoryEntries.length > 0 || historyError !== null;
}

// Per-file reset: what a newly opened file starts from. An in-flight
// fs_file_at request is left alone, as it always was on a file switch.
function clearHistoryView() {
  historyVisible = false;
  compareMode = false;
  selectedEntries = [];
  currentHistoryEntries = [];
  historyError = null;
  gitDiffCache = Object.create(null);
  fileAtCache = Object.create(null);
}

// Full reset, for resetFileBrowser (project switch).
export function resetHistoryState() {
  clearHistoryView();
  pendingFileAt = null;
}

// Called by showFileContent for a freshly opened file: drop the previous
// file's history, hide the History button until the new entries arrive, and
// ask the server for them.
export function beginFileHistory(filePath) {
  clearHistoryView();
  var historyBtn = document.getElementById("file-viewer-history");
  historyBtn.classList.add("hidden");
  historyBtn.classList.remove("active");
  requestFileHistory(filePath);
}

// History button: switch between the timeline and the plain file view.
export function toggleHistoryPanel() {
  historyVisible = !historyVisible;
  compareMode = false;
  selectedEntries = [];
  if (historyVisible) {
    renderHistoryPanel();
    // Ask again after a failure, so that a fixed cause shows its result.
    if (historyError !== null) requestFileHistory(currentFilePath);
  } else {
    rerenderFileContent();
  }
}

// --- File edit history ---

function requestFileHistory(filePath) {
  sendToServer({ type: "fs_file_history", path: filePath });
}

export function handleFileHistory(msg) {
  // Drop replies for a file that is no longer open — otherwise a slow
  // fs_file_history_result for the previous file can land after the user
  // has already switched to a different one and get applied to it.
  if (msg.path !== currentFilePath) return;
  currentHistoryEntries = msg.entries || [];
  historyError = msg.gitError || null;
  var historyBtn = document.getElementById("file-viewer-history");

  if (hasHistoryEntries() && currentContent !== null) {
    historyBtn.classList.remove("hidden");
  } else {
    historyBtn.classList.add("hidden");
    historyVisible = false;
  }

  if (historyVisible && !compareMode) {
    renderHistoryPanel();
  }
}

export function handleGitDiff(msg) {
  if (msg.hash && msg.diff !== undefined && !msg.error) {
    var key = msg.hash2 ? msg.hash + ".." + msg.hash2 : msg.hash;
    gitDiffCache[key] = msg.diff;
  }
}

function requestFileAt(path, hash) {
  sendToServer({ type: "fs_file_at", path: path, hash: hash });
}

export function handleFileAt(msg) {
  if (msg.hash && msg.path && msg.content !== undefined && !msg.error) {
    fileAtCache[fileAtKey(msg.hash, msg.path)] = msg.content;
  }
  // Only resolve the pending callback if this reply matches the hash and path
  // it is waiting on — otherwise a reply for an earlier, superseded request
  // (another compare entry, or another file at the same commit) would resolve
  // the wrong callback with the wrong content.
  if (pendingFileAt && pendingFileAt.hash === msg.hash && pendingFileAt.path === msg.path) {
    var cb = pendingFileAt.cb;
    pendingFileAt = null;
    cb(msg);
  }
}

function isEntrySelected(entry) {
  for (var i = 0; i < selectedEntries.length; i++) {
    if (selectedEntries[i] === entry) return i + 1;
  }
  return 0;
}

function toggleSelect(entry) {
  var idx = -1;
  for (var i = 0; i < selectedEntries.length; i++) {
    if (selectedEntries[i] === entry) { idx = i; break; }
  }
  if (idx >= 0) {
    selectedEntries.splice(idx, 1);
  } else {
    if (selectedEntries.length >= 2) selectedEntries.shift();
    selectedEntries.push(entry);
  }
  var bodyEl = document.getElementById("file-viewer-body");
  var scrollPos = bodyEl ? bodyEl.scrollTop : 0;
  renderHistoryPanel();
  if (bodyEl) {
    if (selectedEntries.length === 2) {
      // Both slots filled: scroll compare bar into view
      requestAnimationFrame(function () {
        var compareBtn = bodyEl.querySelector(".file-history-compare-btn");
        if (compareBtn) {
          compareBtn.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    } else {
      // Restore scroll position
      bodyEl.scrollTop = scrollPos;
    }
  }
}

function renderHistoryPanel() {
  var bodyEl = document.getElementById("file-viewer-body");
  var historyBtn = document.getElementById("file-viewer-history");
  historyBtn.classList.add("active");

  bodyEl.innerHTML = "";

  var panel = document.createElement("div");
  panel.className = "file-history-panel";

  // Header
  var header = document.createElement("div");
  header.className = "file-history-header";

  var headerTitle = document.createElement("span");
  headerTitle.textContent = "History (" + currentHistoryEntries.length + ")";
  header.appendChild(headerTitle);

  panel.appendChild(header);

  if (historyError !== null) {
    panel.appendChild(errorNote("Git history could not be read", historyError));
  }

  // Compare bar
  var compareBar = document.createElement("div");
  compareBar.className = "file-history-compare-bar-slots";

  var compareLabel = document.createElement("span");
  compareLabel.className = "compare-bar-label";
  compareLabel.innerHTML = iconHtml("arrow-left-right") + " Compare";
  compareBar.appendChild(compareLabel);

  var slotsRow = document.createElement("div");
  slotsRow.className = "compare-slots-row";

  var slotA = document.createElement("div");
  slotA.className = "file-history-compare-slot";
  if (selectedEntries.length >= 1) {
    slotA.classList.add("filled");
    slotA.innerHTML = '<span class="compare-slot-num">A</span><span class="compare-slot-text"></span><button class="compare-slot-clear">×</button>';
    slotA.querySelector(".compare-slot-text").textContent = shortEntryLabel(selectedEntries[0]);
    slotA.querySelector(".compare-slot-clear").addEventListener("click", function () {
      selectedEntries.splice(0, 1);
      renderHistoryPanel();
    });
  } else {
    slotA.innerHTML = '<span class="compare-slot-num">A</span><span class="compare-slot-placeholder">Select entry below</span>';
  }

  var arrowSpan = document.createElement("span");
  arrowSpan.className = "compare-slot-arrow";
  arrowSpan.innerHTML = iconHtml("arrow-right");

  var slotB = document.createElement("div");
  slotB.className = "file-history-compare-slot";
  if (selectedEntries.length >= 2) {
    slotB.classList.add("filled");
    slotB.innerHTML = '<span class="compare-slot-num">B</span><span class="compare-slot-text"></span><button class="compare-slot-clear">×</button>';
    slotB.querySelector(".compare-slot-text").textContent = shortEntryLabel(selectedEntries[1]);
    slotB.querySelector(".compare-slot-clear").addEventListener("click", function () {
      selectedEntries.splice(1, 1);
      renderHistoryPanel();
    });
  } else {
    slotB.innerHTML = '<span class="compare-slot-num">B</span><span class="compare-slot-placeholder">Select entry below</span>';
  }

  slotsRow.appendChild(slotA);
  slotsRow.appendChild(arrowSpan);
  slotsRow.appendChild(slotB);

  if (selectedEntries.length === 2) {
    var compareBtn = document.createElement("button");
    compareBtn.className = "file-history-compare-btn";
    compareBtn.innerHTML = iconHtml("arrow-left-right") + " Compare";
    compareBtn.addEventListener("click", function () {
      compareMode = true;
      renderCompareView();
    });
    slotsRow.appendChild(compareBtn);
  }

  compareBar.appendChild(slotsRow);
  panel.appendChild(compareBar);

  var list = document.createElement("div");
  list.className = "file-history-list";

  for (var i = 0; i < currentHistoryEntries.length; i++) {
    var item = currentHistoryEntries[i];
    var entry = document.createElement("div");
    entry.className = "file-history-entry";
    if (item.source === "git") entry.classList.add("git-entry");

    var selNum = isEntrySelected(item);
    if (selNum) {
      entry.classList.add("selected");
      entry.dataset.selectNum = selNum;
    }

    // Header row
    var entryHeader = document.createElement("div");
    entryHeader.className = "file-history-entry-header";

    var titleSpan = document.createElement("span");
    titleSpan.className = "file-history-title";

    if (item.source === "git") {
      titleSpan.textContent = item.message || "No message";
    } else {
      // Use assistant's pre-edit reasoning as title (explains what the agent is doing)
      titleSpan.textContent = item.assistantSnippet || item.toolName + " " + (currentFilePath || "").split("/").pop();
    }
    entryHeader.appendChild(titleSpan);

    var badge = document.createElement("span");
    badge.className = "file-history-badge";
    if (item.source === "git") {
      badge.classList.add("badge-commit");
      badge.textContent = "Git Commit";
    } else {
      badge.textContent = (VENDOR_NAMES[activeVendorId()] || activeVendorId()) + " " + (item.toolName === "Write" ? "Write" : "Edit");
    }
    entryHeader.appendChild(badge);

    entry.appendChild(entryHeader);

    // Subtitle: code-based summary for Edit entries
    if (item.source === "session" && item.toolName === "Edit" && (item.old_string || item.new_string)) {
      var codeSummary = editCodeSummary(item.old_string || "", item.new_string || "");
      if (codeSummary) {
        var subtitleEl = document.createElement("div");
        subtitleEl.className = "file-history-code-subtitle";
        subtitleEl.textContent = codeSummary;
        entry.appendChild(subtitleEl);
      }
    }

    // Meta line
    if (item.source === "git") {
      var sub = document.createElement("div");
      sub.className = "file-history-meta";
      sub.textContent = item.hash.substring(0, 7) + " by " + (item.author || "unknown") + (item.timestamp ? ", " + relativeTime(item.timestamp) : "");
      entry.appendChild(sub);
    } else {
      var sessionMeta = document.createElement("div");
      sessionMeta.className = "file-history-meta";
      var shortSession = (item.sessionTitle || "Untitled");
      if (shortSession.length > 20) shortSession = shortSession.substring(0, 20) + "...";
      sessionMeta.textContent = shortSession;
      entry.appendChild(sessionMeta);
    }

    // Diff preview for session edits (inline unified)
    if (item.source === "session") {
      var diffContainer = document.createElement("div");
      diffContainer.className = "file-history-diff diff-compact";

      if (item.toolName === "Edit" && (item.old_string || item.new_string)) {
        var unifiedEl = renderUnifiedDiff(item.old_string || "", item.new_string || "", currentLang());
        diffContainer.appendChild(unifiedEl);
      } else {
        var writeBadge = document.createElement("div");
        writeBadge.className = "file-history-write-badge";
        writeBadge.textContent = "Full file write";
        diffContainer.appendChild(writeBadge);
      }
      entry.appendChild(diffContainer);
    }

    // Action buttons row
    var actions = document.createElement("div");
    actions.className = "file-history-actions";

    // View diff / View file button (both git and session)
    (function (itemData) {
      var hasEditDiff = itemData.source === "session" && itemData.toolName === "Edit" && (itemData.old_string || itemData.new_string);
      var viewBtn = document.createElement("button");
      viewBtn.className = "file-history-action-btn";
      viewBtn.textContent = hasEditDiff ? "View diff" : "View file";
      viewBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        viewEntryFile(itemData);
      });
      actions.appendChild(viewBtn);

      // Navigate to conversation link (session only)
      if (itemData.source === "session" && itemData.assistantUuid && itemData.sessionLocalId) {
        var navBtn = document.createElement("button");
        navBtn.className = "file-history-action-btn file-history-nav-btn";
        navBtn.textContent = "Go to chat";
        navBtn.addEventListener("click", function (e) {
          e.stopPropagation();
          navigateToEdit(itemData);
        });
        actions.appendChild(navBtn);
      }
    })(item);

    entry.appendChild(actions);

    // Click handler: always toggle selection
    (function (itemData, entryEl) {
      entryEl.addEventListener("click", function () {
        toggleSelect(itemData);
      });
    })(item, entry);

    list.appendChild(entry);
  }

  panel.appendChild(list);
  bodyEl.appendChild(panel);
  refreshIcons();
}

function renderCompareView() {
  var bodyEl = document.getElementById("file-viewer-body");
  bodyEl.innerHTML = "";
  getFileViewerEl().classList.add("file-viewer-wide");

  var wrapper = document.createElement("div");
  wrapper.className = "file-history-compare-view";

  // Back button
  var backBar = document.createElement("div");
  backBar.className = "file-history-compare-bar";

  var backBtn = document.createElement("button");
  backBtn.className = "file-history-compare-back";
  backBtn.textContent = "Back to timeline";
  backBtn.addEventListener("click", function () {
    compareMode = false;
    getFileViewerEl().classList.remove("file-viewer-wide");
    renderHistoryPanel();
  });
  backBar.appendChild(backBtn);
  wrapper.appendChild(backBar);

  var a = selectedEntries[0];
  var b = selectedEntries[1];

  // Loading state while fetching
  var loadingEl = document.createElement("div");
  loadingEl.className = "file-history-write-badge";
  loadingEl.textContent = "Loading...";
  wrapper.appendChild(loadingEl);
  bodyEl.appendChild(wrapper);

  // A = "before" state of entry A, B = "after" state of entry B
  resolveEntryContentBefore(a, function (contentA, errorA) {
    resolveEntryContent(b, function (contentB, errorB) {
      loadingEl.remove();
      if (errorA || errorB) {
        wrapper.appendChild(errorNote("The file could not be read", errorA || errorB));
        return;
      }
      renderCompareDiff(wrapper, a, contentA, b, contentB);
    });
  });
}

// The file's content at a commit, from the cache or an fs_file_at request.
// filePath is the name the file had at that commit: across a rename it is not
// the open file's current name.
function resolveFileAtCommit(hash, filePath, cb) {
  var key = fileAtKey(hash, filePath);
  if (fileAtCache[key] !== undefined) {
    cb(fileAtCache[key]);
    return;
  }
  pendingFileAt = {
    hash: hash,
    path: filePath,
    cb: function (msg) {
      // A failed read is not cached, so asking again can succeed.
      cb(fileAtCache[key] || "", msg.error || null);
    },
  };
  requestFileAt(filePath, hash);
}

// The file with an edit's old text put back. A deletion has no new text to
// find, so its position is unknown: the removed text leads the file.
function fileBeforeEdit(fileAfter, oldStr, newStr) {
  if (!newStr) {
    var sep = !fileAfter || oldStr.endsWith("\n") ? "" : "\n";
    return oldStr + sep + fileAfter;
  }
  var pos = fileAfter.indexOf(newStr);
  if (pos < 0) return fileAfter;
  return fileAfter.substring(0, pos) + oldStr + fileAfter.substring(pos + newStr.length);
}

function resolveEntryContent(entry, cb) {
  if (entry.source === "git") {
    resolveFileAtCommit(entry.hash, entry.path || currentFilePath, cb);
    return;
  }
  // Session edit: reconstruct full file with the edit applied
  if (entry.toolName === "Edit" && entry.new_string != null && currentContent) {
    var pos = currentContent.indexOf(entry.new_string);
    if (pos >= 0 && entry.old_string != null) {
      // Return full file with new_string in place (current state contains it)
      cb(currentContent);
    } else {
      cb(currentContent || "");
    }
    return;
  }
  // Write or fallback: use current file content (best approximation)
  cb(currentContent || "");
}

// Reconstruct the full file as it was BEFORE this edit was applied
function resolveEntryContentBefore(entry, cb) {
  if (entry.source === "git") {
    // The parent commit's version; a root commit has no before side.
    if (!entry.parent) {
      cb("");
      return;
    }
    resolveFileAtCommit(entry.parent, entry.parentPath || currentFilePath, cb);
    return;
  }
  if (entry.toolName === "Edit" && entry.new_string != null && entry.old_string != null && currentContent != null) {
    cb(fileBeforeEdit(currentContent, entry.old_string, entry.new_string));
    return;
  }
  cb(currentContent || "");
}

// The Split / Unified / Source switch shared by the compare and view-file diffs.
function buildViewToggle(current, onPick) {
  var wrap = document.createElement("div");
  wrap.className = "file-history-view-toggle";
  [["split", "Split"], ["unified", "Unified"], ["source", "Source"]].forEach(function (m) {
    var btn = document.createElement("button");
    btn.className = "file-history-toggle-btn" + (current === m[0] ? " active" : "");
    btn.textContent = m[1];
    btn.addEventListener("click", function () { onPick(m[0]); });
    wrap.appendChild(btn);
  });
  return wrap;
}

function renderCompareDiff(container, a, contentA, b, contentB) {
  var viewMode = "split";

  function render() {
    // Remove previous diff content (keep back bar)
    var old = container.querySelector(".file-history-compare-content");
    if (old) old.remove();

    var content = document.createElement("div");
    content.className = "file-history-compare-content";

    // Label bar with toggle
    var labelBar = document.createElement("div");
    labelBar.className = "file-history-view-bar";

    var labelText = document.createElement("span");
    labelText.className = "file-history-split-label";
    labelText.style.flex = "1";
    labelText.textContent = describeEntry(a) + "  vs  " + describeEntry(b);
    labelBar.appendChild(labelText);

    labelBar.appendChild(buildViewToggle(viewMode, function (mode) {
      viewMode = mode;
      render();
    }));
    content.appendChild(labelBar);

    var diffLang = currentLang();

    if (viewMode === "source") {
      getFileViewerEl().classList.remove("file-viewer-wide");
      var sourceWrap = document.createElement("div");
      sourceWrap.className = "file-history-diff-full";
      var ext = currentFilePath ? currentFilePath.split(".").pop().toLowerCase() : "";
      var lang = mapExtToLanguage(ext);
      var pre = document.createElement("pre");
      pre.className = "file-viewer-code-content";
      var codeEl = document.createElement("code");
      if (lang) codeEl.className = "language-" + lang;
      codeEl.textContent = contentB;
      pre.appendChild(codeEl);
      sourceWrap.appendChild(pre);
      content.appendChild(sourceWrap);
      container.appendChild(content);
      if (typeof hljs !== "undefined" && lang) {
        hljs.highlightElement(codeEl);
      }
    } else {
      getFileViewerEl().classList.add("file-viewer-wide");

      // Diff content
      var diffWrap = document.createElement("div");
      diffWrap.className = "file-history-diff-full";

      if (viewMode === "split") {
        diffWrap.appendChild(renderSplitDiff(contentA, contentB, diffLang));
      } else {
        diffWrap.appendChild(renderUnifiedDiff(contentA, contentB, diffLang));
      }

      content.appendChild(diffWrap);
      container.appendChild(content);

      // Scroll to first change
      requestAnimationFrame(function () {
        var firstChange = diffWrap.querySelector(".diff-row-change, .diff-row-add, .diff-row-remove");
        if (firstChange) {
          firstChange.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    }
  }

  render();
}

function editCodeSummary(oldStr, newStr) {
  // Find the first meaningful added or changed line to use as a subtitle
  var oldLines = oldStr ? oldStr.split("\n") : [];
  var newLines = newStr ? newStr.split("\n") : [];
  var oldSet = Object.create(null);
  for (var i = 0; i < oldLines.length; i++) {
    var trimmed = oldLines[i].trim();
    if (trimmed) oldSet[trimmed] = true;
  }
  // Find first new line not in old
  for (var j = 0; j < newLines.length; j++) {
    var line = newLines[j].trim();
    if (line && !oldSet[line] && line.length > 2) {
      if (line.length > 80) line = line.substring(0, 80) + "...";
      return "+ " + line;
    }
  }
  // Fallback: find first removed line
  var newSet = Object.create(null);
  for (var k = 0; k < newLines.length; k++) {
    var t = newLines[k].trim();
    if (t) newSet[t] = true;
  }
  for (var l = 0; l < oldLines.length; l++) {
    var oLine = oldLines[l].trim();
    if (oLine && !newSet[oLine] && oLine.length > 2) {
      if (oLine.length > 80) oLine = oLine.substring(0, 80) + "...";
      return "- " + oLine;
    }
  }
  return null;
}

function describeEntry(entry) {
  if (entry.source === "git") return entry.hash.substring(0, 7) + " " + (entry.message || "").substring(0, 40);
  return (entry.sessionTitle || "Untitled") + " (" + (entry.toolName || "Edit") + ")";
}

function shortEntryLabel(entry) {
  if (entry.source === "git") {
    var msg = (entry.message || "").substring(0, 24);
    if ((entry.message || "").length > 24) msg += "...";
    return entry.hash.substring(0, 7) + " " + msg;
  }
  return (entry.assistantSnippet || entry.toolName || "Edit").substring(0, 30);
}

function viewEntryFile(entry) {
  var viewerEl = getFileViewerEl();
  var bodyEl = document.getElementById("file-viewer-body");
  bodyEl.innerHTML = '<div class="file-history-write-badge">Loading...</div>';

  // The side-by-side diff does not fit the default file pane width.
  viewerEl.classList.add("file-viewer-wide");

  // For session edits with old/new, show diff. For git or Write, show file content.
  var hasEditDiff = entry.source === "session" && entry.toolName === "Edit" && (entry.old_string || entry.new_string);

  if (hasEditDiff) {
    renderViewFileDiff(entry);
  } else {
    resolveEntryContent(entry, function (content, error) {
      renderViewFileContent(entry, content, error);
    });
  }
}

function renderViewFileDiff(entry) {
  var bodyEl = document.getElementById("file-viewer-body");

  // Reconstruct full before/after files
  var oldStr = entry.old_string || "";
  var newStr = entry.new_string || "";
  var fileAfter = currentContent || "";
  var fileBefore = fileBeforeEdit(fileAfter, oldStr, newStr);

  var diffLang = currentLang();
  var viewMode = "split";

  function render() {
    bodyEl.innerHTML = "";

    // Top bar: back + toggle
    var topBar = document.createElement("div");
    topBar.className = "file-history-view-bar";

    var backBtn = document.createElement("button");
    backBtn.className = "file-history-compare-back";
    backBtn.textContent = "Back to timeline";
    backBtn.addEventListener("click", function () {
      getFileViewerEl().classList.remove("file-viewer-wide");
      renderHistoryPanel();
    });
    topBar.appendChild(backBtn);

    topBar.appendChild(buildViewToggle(viewMode, function (mode) {
      viewMode = mode;
      render();
    }));
    bodyEl.appendChild(topBar);

    // Label
    var label = document.createElement("div");
    label.className = "file-history-split-label";
    label.textContent = describeEntry(entry);
    bodyEl.appendChild(label);

    if (viewMode === "source") {
      getFileViewerEl().classList.remove("file-viewer-wide");
      var sourceWrap = document.createElement("div");
      sourceWrap.className = "file-history-diff-full";
      var ext = currentFilePath ? currentFilePath.split(".").pop().toLowerCase() : "";
      var lang = mapExtToLanguage(ext);
      var pre = document.createElement("pre");
      pre.className = "file-viewer-code-content";
      var codeEl = document.createElement("code");
      if (lang) codeEl.className = "language-" + lang;
      codeEl.textContent = fileAfter;
      pre.appendChild(codeEl);
      sourceWrap.appendChild(pre);
      bodyEl.appendChild(sourceWrap);
      if (typeof hljs !== "undefined" && lang) {
        hljs.highlightElement(codeEl);
      }
    } else {
      getFileViewerEl().classList.add("file-viewer-wide");

      var diffWrap = document.createElement("div");
      diffWrap.className = "file-history-diff-full";

      if (viewMode === "split") {
        diffWrap.appendChild(renderSplitDiff(fileBefore, fileAfter, diffLang));
      } else {
        diffWrap.appendChild(renderUnifiedDiff(fileBefore, fileAfter, diffLang));
      }

      bodyEl.appendChild(diffWrap);

      // Scroll to first change
      requestAnimationFrame(function () {
        var firstChange = diffWrap.querySelector(".diff-row-change, .diff-row-add, .diff-row-remove");
        if (firstChange) {
          firstChange.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    }
  }

  render();
}

// Why git gave no result, shown where the result would be.
function errorNote(what, reason) {
  var note = document.createElement("div");
  note.className = "file-history-write-badge file-history-error";
  note.textContent = what + ": " + reason;
  return note;
}

function renderViewFileContent(entry, content, error) {
  var bodyEl = document.getElementById("file-viewer-body");
  bodyEl.innerHTML = "";

  // Back bar
  var topBar = document.createElement("div");
  topBar.className = "file-history-view-bar";
  var backBtn = document.createElement("button");
  backBtn.className = "file-history-compare-back";
  backBtn.textContent = "Back to timeline";
  backBtn.addEventListener("click", function () {
    getFileViewerEl().classList.remove("file-viewer-wide");
    renderHistoryPanel();
  });
  topBar.appendChild(backBtn);
  bodyEl.appendChild(topBar);

  // Label
  var label = document.createElement("div");
  label.className = "file-history-split-label";
  label.textContent = describeEntry(entry);
  bodyEl.appendChild(label);

  if (error) {
    bodyEl.appendChild(errorNote("The file could not be read", error));
    return;
  }

  // Code with line numbers
  var codeContainer = document.createElement("div");
  codeContainer.className = "file-history-split-code";
  codeContainer.style.flex = "1";
  codeContainer.style.overflow = "hidden";
  var ext = (currentFilePath || "").split(".").pop().toLowerCase();
  renderCodeWithLineNumbers(codeContainer, content, ext);
  bodyEl.appendChild(codeContainer);
}

function navigateToEdit(edit) {
  // If already in the same session, scroll directly without replaying history
  if (getActiveSessionId() === edit.sessionLocalId) {
    scrollToToolElement(edit.toolId, edit.assistantUuid);
    if (window.innerWidth <= 768) closeFileViewer();
    return;
  }

  _setPendingNavigate({
    sessionLocalId: edit.sessionLocalId,
    assistantUuid: edit.assistantUuid,
    toolId: edit.toolId,
  });

  sendToServer({ type: "switch_session", id: edit.sessionLocalId });

  // Close file viewer on mobile
  if (window.innerWidth <= 768) {
    closeFileViewer();
  }
}

function scrollToToolElement(toolId, assistantUuid) {
  requestAnimationFrame(function () {
    var messagesEl = getMessagesEl();
    var target = toolId ? messagesEl.querySelector('[data-tool-id="' + toolId + '"]') : null;
    if (!target && assistantUuid) {
      target = messagesEl.querySelector('[data-uuid="' + assistantUuid + '"]');
    }
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.classList.add("message-blink");
      setTimeout(function () { target.classList.remove("message-blink"); }, 2000);
    }
  });
}

// Registers the history result handlers directly with the app-messages.js
// registry. Runs once at module load, before connect() opens the WebSocket
// (app.js imports filebrowser.js, which imports this module).
registerHandlers({
  fs_file_history_result: handleFileHistory,
  fs_git_diff_result: handleGitDiff,
  fs_file_at_result: handleFileAt,
});
