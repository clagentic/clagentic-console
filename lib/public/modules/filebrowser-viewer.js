// File content viewer: renders a read file (raw code with line numbers, rendered
// markdown, image or binary notice) and the inline diff opened from a tool call.
// The single owner of the viewer state below. It is a leaf module: it imports no
// other filebrowser module, so filebrowser.js (which sequences panel visibility,
// file watching and history around it) and filebrowser-history.js import it
// without a cycle. currentContent and currentFilePath are exported as live
// bindings (read-only to importers); every write goes through the functions here.
import { refreshIcons } from './icons.js';
import { escapeHtml, copyToClipboard } from './utils.js';
import { renderMarkdown, highlightCodeBlocks, renderMermaidBlocks, exportMarkdownAsPdf } from './markdown.js';
import { renderUnifiedDiff, renderSplitDiff } from './diff.js';

export var currentContent = null;  // last read file content for copy
export var currentFilePath = null;  // path of the currently viewed file
var isRendered = false;      // markdown render toggle state
var currentIsMarkdown = false;
var inlineDiffActive = false;
var pendingRefresh = false;  // the next showFileContent is an auto-refresh of the open file

function viewerEl() {
  return document.getElementById("file-viewer");
}

// --- State API used by filebrowser.js ---

export function isInlineDiffActive() {
  return inlineDiffActive;
}

export function endInlineDiff() {
  inlineDiffActive = false;
}

// The next showFileContent re-renders the open file in place (keeps the
// markdown render toggle) instead of opening it fresh.
export function markRefreshPending() {
  pendingRefresh = true;
}

// Full reset, for resetFileBrowser (project switch).
export function resetViewerState() {
  currentContent = null;
  currentFilePath = null;
  isRendered = false;
  currentIsMarkdown = false;
  inlineDiffActive = false;
}

// Wires the copy, markdown render toggle and PDF export buttons.
export function initViewerControls() {
  document.getElementById("file-viewer-copy").addEventListener("click", function () {
    if (currentContent) copyToClipboard(currentContent);
  });

  document.getElementById("file-viewer-render").addEventListener("click", function () {
    if (!currentContent || !currentIsMarkdown) return;
    isRendered = !isRendered;
    renderBody();
  });

  document.getElementById("file-viewer-pdf").addEventListener("click", function () {
    if (!isRendered || !currentIsMarkdown) return;
    var mdEl = document.querySelector(".file-viewer-markdown");
    if (!mdEl) return;
    var btn = document.getElementById("file-viewer-pdf");
    btn.disabled = true;
    exportMarkdownAsPdf(mdEl, currentFilePath).then(function () {
      btn.disabled = false;
    }).catch(function (err) {
      btn.disabled = false;
      console.error("PDF export failed:", err);
    });
  });
}

// The address is URL-encoded as the Markdown parser wrote it; the path asked for is the name itself.
function fileApiAddress(fileDir, address) {
  if (/^(http:\/\/|https:\/\/|data:|api\/file)/.test(address)) return address;
  var name = address;
  try { name = decodeURIComponent(address); } catch (e) { /* not an encoding (a lone %): it is the name */ }
  return "api/file?path=" + encodeURIComponent(fileDir + name);
}

function renderBody() {
  var bodyEl = document.getElementById("file-viewer-body");
  var renderBtn = document.getElementById("file-viewer-render");
  var pdfBtn = document.getElementById("file-viewer-pdf");

  if (isRendered) {
    bodyEl.innerHTML = '<div class="file-viewer-markdown">' + renderMarkdown(currentContent) + '</div>';
    // Relative picture addresses, in src and in each candidate of a srcset, are asked for by way of /api/file.
    var fileDir = currentFilePath ? currentFilePath.replace(/[^/]*$/, "") : "";
    bodyEl.querySelectorAll(".file-viewer-markdown img, .file-viewer-markdown source").forEach(function (el) {
      var src = el.getAttribute("src");
      if (src) el.setAttribute("src", fileApiAddress(fileDir, src));
      var srcset = el.getAttribute("srcset");
      // An address may hold commas (a data address does), but does not end in one.
      if (srcset) el.setAttribute("srcset", srcset.replace(/([^\s,](?:\S*[^\s,])?)([^,]*)/g, function (match, address, descriptor) {
        return fileApiAddress(fileDir, address) + descriptor;
      }));
    });
    highlightCodeBlocks(bodyEl);
    renderMermaidBlocks(bodyEl);
    renderBtn.classList.add("active");
    renderBtn.title = "Show raw";
    pdfBtn.classList.remove("hidden");
  } else {
    var pre = document.createElement("pre");
    var code = document.createElement("code");
    code.className = "language-markdown";
    code.textContent = currentContent;
    pre.appendChild(code);
    bodyEl.innerHTML = "";
    bodyEl.appendChild(pre);
    if (typeof hljs !== "undefined") {
      hljs.highlightElement(code);
    }
    renderBtn.classList.remove("active");
    renderBtn.title = "Render markdown";
    pdfBtn.classList.add("hidden");
  }
  refreshIcons();
}

// Renders a read result into the viewer body. Returns true when it was an
// in-place refresh of the same file, so the caller skips re-requesting history.
export function showFileContent(msg) {
  var pathEl = document.getElementById("file-viewer-path");
  var bodyEl = document.getElementById("file-viewer-body");
  var renderBtn = document.getElementById("file-viewer-render");

  pathEl.textContent = msg.path;
  var keepRenderState = pendingRefresh && msg.path === currentFilePath;
  pendingRefresh = false;
  currentContent = null;
  currentFilePath = msg.path;
  currentIsMarkdown = false;
  if (!keepRenderState) isRendered = false;
  renderBtn.classList.add("hidden");
  renderBtn.classList.remove("active");
  document.getElementById("file-viewer-pdf").classList.add("hidden");

  if (msg.error) {
    bodyEl.innerHTML = '<div class="file-tree-error">' + escapeHtml(msg.error) + '</div>';
  } else if (msg.binary) {
    if (msg.imageUrl) {
      bodyEl.innerHTML = '<div class="file-viewer-image"><img src="' + escapeHtml(msg.imageUrl) + '" alt="' + escapeHtml(msg.path) + '"></div>';
    } else {
      bodyEl.innerHTML = '<div class="file-viewer-binary">Binary file (' + formatSize(msg.size) + ')</div>';
    }
  } else {
    currentContent = msg.content;
    var ext = msg.path.split(".").pop().toLowerCase();
    currentIsMarkdown = (ext === "md" || ext === "mdx");

    if (currentIsMarkdown) {
      renderBtn.classList.remove("hidden");
      renderBtn.title = "Render markdown";
    }

    // Show raw by default, use renderBody for markdown toggle
    if (currentIsMarkdown) {
      renderBody();
    } else {
      renderCodeWithLineNumbers(bodyEl, msg.content, ext);
    }
  }

  refreshIcons();
  return keepRenderState;
}

export function showInlineDiff(oldStr, newStr) {
  var bodyEl = document.getElementById("file-viewer-body");
  inlineDiffActive = true;
  viewerEl().classList.add("file-viewer-wide");

  if (!currentContent) return;

  // Reconstruct full "before" file by replacing new_string with old_string
  var fileBefore = currentContent;
  var fileAfter = currentContent;
  if (newStr && oldStr != null) {
    var pos = currentContent.indexOf(newStr);
    if (pos >= 0) {
      fileBefore = currentContent.substring(0, pos) + oldStr + currentContent.substring(pos + newStr.length);
    }
  }

  var diffLang = currentLang();
  var viewMode = "split";

  function render() {
    bodyEl.innerHTML = "";

    // Top bar
    var topBar = document.createElement("div");
    topBar.className = "file-history-view-bar";

    var backBtn = document.createElement("button");
    backBtn.className = "file-history-compare-back";
    backBtn.textContent = "Back to file";
    backBtn.addEventListener("click", function () {
      inlineDiffActive = false;
      viewerEl().classList.remove("file-viewer-wide");
      rerenderFileContent();
    });
    topBar.appendChild(backBtn);

    var toggleWrap = document.createElement("div");
    toggleWrap.className = "file-history-view-toggle";

    var splitBtn = document.createElement("button");
    splitBtn.className = "file-history-toggle-btn" + (viewMode === "split" ? " active" : "");
    splitBtn.textContent = "Split";
    splitBtn.addEventListener("click", function () {
      viewMode = "split";
      render();
    });

    var unifiedBtn = document.createElement("button");
    unifiedBtn.className = "file-history-toggle-btn" + (viewMode === "unified" ? " active" : "");
    unifiedBtn.textContent = "Unified";
    unifiedBtn.addEventListener("click", function () {
      viewMode = "unified";
      render();
    });

    var sourceBtn = document.createElement("button");
    sourceBtn.className = "file-history-toggle-btn" + (viewMode === "source" ? " active" : "");
    sourceBtn.textContent = "Source";
    sourceBtn.addEventListener("click", function () {
      viewMode = "source";
      render();
    });

    toggleWrap.appendChild(splitBtn);
    toggleWrap.appendChild(unifiedBtn);
    toggleWrap.appendChild(sourceBtn);
    topBar.appendChild(toggleWrap);
    bodyEl.appendChild(topBar);

    if (viewMode === "source") {
      viewerEl().classList.remove("file-viewer-wide");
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
      viewerEl().classList.add("file-viewer-wide");

      // Full-file diff
      var diffWrap = document.createElement("div");
      diffWrap.className = "file-history-diff-full";

      if (viewMode === "split") {
        diffWrap.appendChild(renderSplitDiff(fileBefore, fileAfter, diffLang));
      } else {
        diffWrap.appendChild(renderUnifiedDiff(fileBefore, fileAfter, diffLang));
      }

      bodyEl.appendChild(diffWrap);

      // Scroll to first changed row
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

export function mapExtToLanguage(ext) {
  var map = {
    js: "javascript", ts: "typescript", jsx: "javascript", tsx: "typescript",
    py: "python", rb: "ruby", go: "go", rs: "rust", java: "java",
    css: "css", html: "xml", xml: "xml", json: "json", yaml: "yaml",
    yml: "yaml", md: "markdown", sh: "bash", bash: "bash", zsh: "bash",
    sql: "sql", c: "c", cpp: "cpp", h: "c", hpp: "cpp",
    cs: "csharp", swift: "swift", kt: "kotlin", vue: "xml", svelte: "xml"
  };
  return map[ext] || null;
}

export function currentLang() {
  if (!currentFilePath) return null;
  var ext = currentFilePath.split(".").pop().toLowerCase();
  return mapExtToLanguage(ext);
}

export function renderCodeWithLineNumbers(bodyEl, content, ext) {
  var lang = mapExtToLanguage(ext);
  var lines = content.split("\n");
  var lineCount = lines.length;

  var viewer = document.createElement("div");
  viewer.className = "file-viewer-code";

  var gutter = document.createElement("pre");
  gutter.className = "file-viewer-gutter";
  var nums = [];
  for (var i = 1; i <= lineCount; i++) nums.push(i);
  gutter.textContent = nums.join("\n");

  var codeWrap = document.createElement("pre");
  codeWrap.className = "file-viewer-code-content";
  var codeEl = document.createElement("code");
  if (lang) codeEl.className = "language-" + lang;
  codeEl.textContent = content;
  codeWrap.appendChild(codeEl);

  viewer.appendChild(gutter);
  viewer.appendChild(codeWrap);

  bodyEl.innerHTML = "";
  bodyEl.appendChild(viewer);

  if (typeof hljs !== "undefined" && lang) {
    hljs.highlightElement(codeEl);
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

// Leaves the history view and shows the plain file again; filebrowser-history.js
// calls it when the History button toggles the timeline off.
export function rerenderFileContent() {
  var historyBtn = document.getElementById("file-viewer-history");
  historyBtn.classList.remove("active");

  if (!currentContent || !currentFilePath) return;
  var bodyEl = document.getElementById("file-viewer-body");
  var ext = currentFilePath.split(".").pop().toLowerCase();

  if (currentIsMarkdown) {
    renderBody();
  } else {
    renderCodeWithLineNumbers(bodyEl, currentContent, ext);
  }
  refreshIcons();
}
