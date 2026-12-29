import { escapeHtml, copyToClipboard } from './utils.js';
import { iconHtml, refreshIcons } from './icons.js';
import { renderMarkdown, highlightCodeBlocks, renderMermaidBlocks } from './markdown.js';
import { renderPatchDiff } from './diff.js';
import { openFile } from './filebrowser.js';
import {
  renderEditDiff, renderPatchDiffBlock, isDiffContent, getLanguageFromPath,
  parseLineNumberedContent, isImagePath,
} from './tools-diff.js';
import { store } from './store.js';
import { createPromptController } from './prompts.js';
import { isAgentDispatchTool } from './agent-dispatch-tool.js';
import { createAgentAvatar } from './agent-avatar.js';
import { assistantIdentity, composerPlaceholder } from './assistant-identity.js';
import { listedVendor } from './session-vendor-state.js';
import {
  initTodoWidget, saveTodoState, restoreTodoState, resetTodoState,
  handleTodoWrite, handleTaskCreate, handleTaskUpdate, applyDeadSessionTodoCompaction,
} from './todo-widget.js';
import { initSubagents, resetSubagentState } from './subagents.js';

export { handleTodoWrite, handleTaskCreate, handleTaskUpdate, applyDeadSessionTodoCompaction };

var SUBAGENT_AVATAR_SIZE = 16;

var ctx;

// During history replay, individual tool renders (todos, file edits, command
// outputs) must not auto-scroll. The history_done handler arms sticky-bottom
// which pins the viewport to the true bottom after the whole replay settles.
// Per-tool scroll calls during replay fight that and re-anchor the user to
// whichever tool widget grew last (commonly the todo widget).
function maybeScrollToBottom() {
  if (store.get('replayingHistory')) return;
  if (ctx && ctx.scrollToBottom) ctx.scrollToBottom();
}

// --- Plan mode state ---
var inPlanMode = false;
var planContent = null;
var currentPlanCardEl = null;

// --- Tool tracking ---
var tools = {};
var currentThinking = null;
var thinkingGroup = null; // { el, count, totalDuration }

// --- Tool group tracking ---
var currentToolGroup = null;
var toolGroupCounter = 0;
var toolGroups = {};

// --- Tool helpers ---
var PLAN_MODE_TOOLS = { EnterPlanMode: 1, ExitPlanMode: 1 };
var TODO_TOOLS = { TodoWrite: 1, TaskCreate: 1, TaskUpdate: 1, TaskList: 1, TaskGet: 1 };
var HIDDEN_RESULT_TOOLS = { EnterPlanMode: 1, ExitPlanMode: 1, TaskCreate: 1, TaskUpdate: 1, TaskList: 1, TaskGet: 1, TodoWrite: 1 };

// --- Tool group helpers ---
function closeToolGroup() {
  if (currentToolGroup) {
    currentToolGroup.closed = true;
  }
  currentToolGroup = null;
}

function findToolGroup(groupId) {
  return toolGroups[groupId] || null;
}

function toolGroupSummary(group) {
  var names = group.toolNames;
  var count = names.length;
  var allDone = group.doneCount >= count;

  // Count by tool name
  var counts = {};
  for (var i = 0; i < names.length; i++) {
    counts[names[i]] = (counts[names[i]] || 0) + 1;
  }
  var uniqueNames = Object.keys(counts);
  // A group mixing "Task" and "Agent" dispatches is still one kind of tool.
  var dispatchKinds = uniqueNames.filter(isAgentDispatchTool);
  if (dispatchKinds.length > 1 && dispatchKinds.length === uniqueNames.length) {
    var dispatchTotal = 0;
    dispatchKinds.forEach(function (k) { dispatchTotal += counts[k]; });
    uniqueNames = ["Task"];
    counts = { Task: dispatchTotal };
  }

  if (uniqueNames.length === 1) {
    var name = uniqueNames[0];
    // Read the count under the name it was tallied with, then pick the label
    // family: an Agent-only group has no "Task" entry in counts.
    var n = counts[name];
    if (isAgentDispatchTool(name)) name = "Task";
    if (allDone) {
      switch (name) {
        case "Read": return "Read " + n + " file" + (n > 1 ? "s" : "");
        case "Edit": return "Edited " + n + " file" + (n > 1 ? "s" : "");
        case "Write": return "Wrote " + n + " file" + (n > 1 ? "s" : "");
        case "Bash": return "Ran " + n + " command" + (n > 1 ? "s" : "");
        case "Grep": return "Searched " + n + " pattern" + (n > 1 ? "s" : "");
        case "Glob": return "Found " + n + " pattern" + (n > 1 ? "s" : "");
        case "Task": return "Ran " + n + " task" + (n > 1 ? "s" : "");
        case "WebSearch": return "Ran " + n + " web lookup" + (n > 1 ? "s" : "");
        case "WebFetch": return "Fetched " + n + " URL" + (n > 1 ? "s" : "");
        default: return "Ran " + n + " tool" + (n > 1 ? "s" : "");
      }
    }
    switch (name) {
      case "Read": return "Reading " + n + " file" + (n > 1 ? "s" : "") + "...";
      case "Edit": return "Editing " + n + " file" + (n > 1 ? "s" : "") + "...";
      case "Write": return "Writing " + n + " file" + (n > 1 ? "s" : "") + "...";
      case "Bash": return "Running " + n + " command" + (n > 1 ? "s" : "") + "...";
      case "Grep": return "Searching " + n + " pattern" + (n > 1 ? "s" : "") + "...";
      case "Glob": return "Finding " + n + " pattern" + (n > 1 ? "s" : "") + "...";
      case "Task": return "Running " + n + " task" + (n > 1 ? "s" : "") + "...";
      case "WebSearch": return "Running " + n + " web lookup" + (n > 1 ? "s" : "") + "...";
      case "WebFetch": return "Fetching " + n + " URL" + (n > 1 ? "s" : "") + "...";
      default: return "Running " + n + " tool" + (n > 1 ? "s" : "") + "...";
    }
  }

  // Mixed tools
  if (allDone) return "Ran " + count + " tools";
  return "Running " + count + " tools...";
}

function updateToolGroupHeader(group) {
  if (!group || !group.el) return;
  var label = group.el.querySelector(".tool-group-label");
  if (label) label.textContent = toolGroupSummary(group);

  var allDone = group.doneCount >= group.toolCount;
  var statusIcon = group.el.querySelector(".tool-group-status-icon");
  var bullet = group.el.querySelector(".tool-group-bullet");

  if (allDone) {
    group.el.classList.add("done");
    if (group.errorCount > 0) {
      statusIcon.innerHTML = '<span class="err-icon">' + iconHtml("alert-triangle") + '</span>';
      if (bullet) bullet.classList.add("error");
    } else {
      statusIcon.innerHTML = '<span class="check">' + iconHtml("check") + '</span>';
    }
    refreshIcons(group.el);
  }

  // Show group header only when 2+ visible tools
  var header = group.el.querySelector(".tool-group-header");
  if (group.toolCount >= 2) {
    header.style.display = "";
    // When 2+ tools, ensure collapsed by default (unless user already toggled)
    if (!group.userToggled && !group.el.classList.contains("expanded-by-user")) {
      group.el.classList.add("collapsed");
    }
  } else {
    header.style.display = "none";
    group.el.classList.remove("collapsed");
  }
}

function isPlanFile(filePath) {
  return filePath && filePath.indexOf(".claude/plans/") !== -1;
}

export function toolSummary(name, input) {
  if (!input || typeof input !== "object") return "";
  if (isAgentDispatchTool(name)) return input.description || "";
  switch (name) {
    case "Read": return shortPath(input.file_path);
    case "Edit": return shortPath(input.file_path);
    case "Write": return shortPath(input.file_path);
    case "Bash": return (input.command || "").substring(0, 80);
    case "Glob": return input.pattern || "";
    case "Grep": return (input.pattern || "") + (input.path ? " in " + shortPath(input.path) : "");
    case "WebFetch": return input.url || "";
    case "WebSearch": return input.query || (input.pattern ? '"' + input.pattern + '"' + (input.url ? " in " + input.url : "") : input.url || "");
    case "EnterPlanMode": return "";
    case "ExitPlanMode": return "";
    default: return JSON.stringify(input).substring(0, 60);
  }
}

export function toolActivityText(name, input) {
  if (name === "Bash" && input && input.description) return input.description;
  if (name === "Read" && input && input.file_path) return "Reading " + shortPath(input.file_path);
  if (name === "Edit" && input && input.file_path) return "Editing " + shortPath(input.file_path);
  if (name === "Write" && input && input.file_path) return "Writing " + shortPath(input.file_path);
  if (name === "Grep" && input && input.pattern) return "Searching for " + input.pattern;
  if (name === "Glob" && input && input.pattern) return "Finding " + input.pattern;
  if (name === "WebSearch" && input && input.query) return "Searching: " + input.query;
  if (name === "WebSearch" && input && input.pattern) return "Finding in page: " + input.pattern;
  if (name === "WebSearch" && input && input.url) return "Opening " + input.url;
  if (name === "WebFetch") return "Fetching URL...";
  if (isAgentDispatchTool(name) && input && input.description) return input.description;
  if (name === "EnterPlanMode") return "Entering plan mode...";
  if (name === "ExitPlanMode") return "Finalizing the plan...";
  return "Running " + name + "...";
}

function shortPath(p) {
  if (!p) return "";
  var parts = p.split("/");
  return parts.length > 3 ? ".../" + parts.slice(-3).join("/") : p;
}

export function disableMainInput() {
  ctx.inputEl.disabled = true;
  ctx.inputEl.placeholder = "Answer the question above to continue...";
}

export function enableMainInput() {
  ctx.inputEl.disabled = false;
  ctx.inputEl.placeholder = composerPlaceholder(function (k) { return store.get(k); });
}

// --- Operator prompts (permission, plan, AskUserQuestion, elicitation) ---

// Cards are drawn and kept in line with the server's state by one
// controller (prompts.js). Its state is not cleared by resetToolState: an
// older-history page resets tool state after newer pages already delivered
// the outcomes it needs. Cleared on session switch.
var prompts = createPromptController({
  place: function (container, focusSelector) {
    ctx.finalizeAssistantBlock();
    stopThinking();
    closeToolGroup();
    ctx.addToMessages(container);
    refreshIcons(container);
    maybeScrollToBottom();
    if (focusSelector) {
      setTimeout(function () {
        var target = container.querySelector(focusSelector);
        if (target) target.focus();
      }, 50);
    }
  },
  send: function (payload) {
    if (!(ctx.ws && ctx.connected)) return false;
    ctx.ws.send(JSON.stringify(payload));
    return true;
  },
  toolSummary: toolSummary,
  vendorIdentity: vendorIdentity,
  getContextPercent: function () { return ctx.getContextPercent ? ctx.getContextPercent() : 0; },
  getPlanContent: function () { return planContent; },
  setMainInputDisabled: function (disabled) {
    if (!ctx.inputEl) return;
    if (disabled) disableMainInput();
    else enableMainInput();
  },
  contains: function (el) {
    return !(ctx.messagesEl && typeof ctx.messagesEl.contains === "function") || ctx.messagesEl.contains(el);
  },
  findInTranscript: function (requestId) {
    return ctx && ctx.messagesEl ? ctx.messagesEl.querySelector('[data-request-id="' + requestId + '"]') : null;
  },
});

/**
 * Apply one prompt message of any kind, live or replayed (including the
 * per-kind messages of older history). Returns the prompt's effective state,
 * or null for a message that is not about a prompt.
 */
export function applyPromptMessage(msg) {
  return prompts.apply(msg);
}

export function clearPromptStates() {
  prompts.clear();
}

/** Whether any prompt, of any kind, is still awaiting the operator. */
export function hasPendingPrompts() {
  return prompts.hasPending();
}

/** Return every card awaiting a server confirmation to its answerable state. */
export function restoreUnconfirmedPrompts(message) {
  prompts.restoreUnconfirmed(message);
}

// The card's speaker: the vendor the request names, else the one the session
// list records for the active session, else a neutral identity with no avatar.
// Never a vendor that nothing says the session runs on.
function vendorIdentity(vendor) {
  var identity = assistantIdentity(vendor, null, listedVendor(store.get('sessionVendors'), store.get('activeSessionId')));
  return { name: identity.name, avatar: identity.avatarUrl };
}

// --- Plan mode rendering ---
export function renderPlanBanner(type) {
  ctx.finalizeAssistantBlock();
  stopThinking();
  closeToolGroup();

  var el = document.createElement("div");
  el.className = "plan-banner";

  if (type === "enter") {
    inPlanMode = true;
    planContent = null;
    currentPlanCardEl = null;
    el.innerHTML =
      '<span class="plan-banner-icon">' + iconHtml("map") + '</span>' +
      '<span class="plan-banner-text">Entered plan mode</span>' +
      '<span class="plan-banner-hint">Exploring codebase and designing implementation...</span>';
    el.classList.add("plan-enter");
  } else {
    inPlanMode = false;
    el.innerHTML =
      '<span class="plan-banner-icon">' + iconHtml("check-circle") + '</span>' +
      '<span class="plan-banner-text">Plan ready for review</span>';
    el.classList.add("plan-exit");
  }

  ctx.addToMessages(el);
  refreshIcons(el);
  maybeScrollToBottom();
  return el;
}

export function renderPlanCard(content) {
  ctx.finalizeAssistantBlock();
  closeToolGroup();
  planContent = content;

  var el = currentPlanCardEl && currentPlanCardEl.isConnected ? currentPlanCardEl : null;
  var header;
  var body;
  var isNew = !el;
  if (!el) {
    el = document.createElement("div");
    el.className = "plan-card";

    header = document.createElement("div");
    header.className = "plan-card-header";
    header.innerHTML =
      '<span class="plan-card-icon">' + iconHtml("file-text") + '</span>' +
      '<span class="plan-card-title">Implementation Plan</span>' +
      '<button class="plan-card-copy" title="Copy plan">' + iconHtml("copy") + '</button>' +
      '<span class="plan-card-chevron">' + iconHtml("chevron-down") + '</span>';

    body = document.createElement("div");
    body.className = "plan-card-body";

    header.addEventListener("click", function () {
      el.classList.toggle("collapsed");
    });

    el.appendChild(header);
    el.appendChild(body);
    ctx.addToMessages(el);
    currentPlanCardEl = el;
  } else {
    header = el.querySelector(".plan-card-header");
    body = el.querySelector(".plan-card-body");
  }

  body.innerHTML = renderMarkdown(content);
  highlightCodeBlocks(body);
  renderMermaidBlocks(body);

  var copyBtn = header.querySelector(".plan-card-copy");
  if (copyBtn) {
    copyBtn.onclick = function (e) {
      e.stopPropagation();
      copyToClipboard(content).then(function () {
        copyBtn.innerHTML = iconHtml("check");
        refreshIcons(copyBtn);
        setTimeout(function () {
          copyBtn.innerHTML = iconHtml("copy");
          refreshIcons(copyBtn);
        }, 1500);
      });
    };
  }

  refreshIcons(el);
  if (isNew) maybeScrollToBottom();
  return el;
}

// --- Thinking ---
export function startThinking() {
  ctx.finalizeAssistantBlock();

  // Reuse existing thinking group if consecutive
  if (thinkingGroup && thinkingGroup.el.classList.contains("done")) {
    var el = thinkingGroup.el;
    el.classList.remove("done");
    el.querySelector(".thinking-content").textContent = "";
    currentThinking = { el: el, fullText: "", startTime: Date.now() };
    refreshIcons(el);
    maybeScrollToBottom();
    return;
  }

  var el = document.createElement("div");
  el.className = "thinking-item";

  el.innerHTML =
    '<div class="thinking-header">' +
    '<span class="thinking-chevron">' + iconHtml("chevron-right") + '</span>' +
    '<span class="thinking-label">Thinking</span>' +
    '<span class="thinking-duration"></span>' +
    '<span class="thinking-spinner">' + iconHtml("loader", "icon-spin") + '</span>' +
    '</div>' +
    '<div class="thinking-content"></div>';

  el.querySelector(".thinking-header").addEventListener("click", function () {
    el.classList.toggle("expanded");
  });

  ctx.addToMessages(el);
  refreshIcons(el);
  maybeScrollToBottom();
  thinkingGroup = { el: el, count: 0, totalDuration: 0 };
  currentThinking = { el: el, fullText: "", startTime: Date.now() };
}

export function appendThinking(text) {
  if (!currentThinking) return;
  currentThinking.fullText += text;
  currentThinking.el.querySelector(".thinking-content").textContent = currentThinking.fullText;
  maybeScrollToBottom();
}

export function stopThinking(duration) {
  if (!currentThinking) return;
  var secs = typeof duration === "number" ? duration : (Date.now() - currentThinking.startTime) / 1000;
  currentThinking.el.classList.add("done");
  if (thinkingGroup && thinkingGroup.el === currentThinking.el) {
    thinkingGroup.count++;
    thinkingGroup.totalDuration += secs;
    currentThinking.el.querySelector(".thinking-duration").textContent = " " + thinkingGroup.totalDuration.toFixed(1) + "s";
  } else {
    currentThinking.el.querySelector(".thinking-duration").textContent = " " + secs.toFixed(1) + "s";
  }
  // If no thinking text was streamed (e.g. Codex reasoning items arrive
  // with encrypted/hidden content, or Claude without extended-thinking),
  // the expand affordance is misleading because there's nothing inside.
  // Strip the chevron and the click handler so the header reads as a
  // plain label.
  var hasContent = !!(currentThinking.fullText && currentThinking.fullText.length > 0);
  if (!hasContent) {
    currentThinking.el.classList.add("empty");
    var chev = currentThinking.el.querySelector(".thinking-chevron");
    if (chev) chev.style.display = "none";
    var hdr = currentThinking.el.querySelector(".thinking-header");
    if (hdr) {
      hdr.style.cursor = "default";
      // Replace click listener by cloning the node (cheapest way to strip listeners).
      var clone = hdr.cloneNode(true);
      hdr.parentNode.replaceChild(clone, hdr);
    }
  }
  currentThinking = null;
}

export function resetThinkingGroup() {
  thinkingGroup = null;
}

// --- Tool items ---
export function createToolItem(id, name) {
  ctx.finalizeAssistantBlock();
  stopThinking();

  // Group management: create new group or reuse existing open group
  if (!currentToolGroup || currentToolGroup.closed) {
    toolGroupCounter++;
    var groupEl = document.createElement("div");
    groupEl.className = "tool-group";
    groupEl.dataset.groupId = "g" + toolGroupCounter;

    var toolGroupInner =
      '<div class="tool-group-header" style="display:none">' +
      '<span class="tool-group-chevron">' + iconHtml("chevron-right") + '</span>' +
      '<span class="tool-group-bullet"></span>' +
      '<span class="tool-group-label">Running...</span>' +
      '<span class="tool-group-status-icon">' + iconHtml("loader", "icon-spin") + '</span>' +
      '</div>' +
      '<div class="tool-group-items"></div>';

    groupEl.innerHTML = toolGroupInner;

    groupEl.querySelector(".tool-group-header").addEventListener("click", function () {
      groupEl.classList.toggle("collapsed");
      if (currentToolGroup) currentToolGroup.userToggled = true;
    });

    ctx.addToMessages(groupEl);
    refreshIcons(groupEl);

    currentToolGroup = {
      el: groupEl,
      id: "g" + toolGroupCounter,
      toolNames: [],
      toolCount: 0,
      doneCount: 0,
      errorCount: 0,
      closed: false,
    };
    toolGroups[currentToolGroup.id] = currentToolGroup;
  }

  var el = document.createElement("div");
  el.className = "tool-item";
  el.dataset.toolId = id;
  el.innerHTML =
    '<div class="tool-header">' +
    '<span class="tool-chevron">' + iconHtml("chevron-right") + '</span>' +
    '<span class="tool-bullet"></span>' +
    '<span class="tool-name"></span>' +
    '<span class="tool-desc"></span>' +
    '<span class="tool-status-icon">' + iconHtml("loader", "icon-spin") + '</span>' +
    '</div>' +
    '<div class="tool-subtitle">' +
    '<span class="tool-connector">&#9492;</span>' +
    '<span class="tool-subtitle-text">Running...</span>' +
    '</div>';

  el.querySelector(".tool-name").textContent = name;

  // Append to group instead of messages directly
  currentToolGroup.el.querySelector(".tool-group-items").appendChild(el);
  currentToolGroup.toolNames.push(name);
  currentToolGroup.toolCount++;
  updateToolGroupHeader(currentToolGroup);

  refreshIcons(el);
  maybeScrollToBottom();

  tools[id] = { el: el, name: name, input: null, done: false, groupId: currentToolGroup.id };
}

// A Task or Agent dispatch is labelled with the sub-agent it starts: its avatar
// from the shared resolver (agent-avatar.js), then the subagent_type the call
// names as given, or for a call that names none the one the SDK reports.
function addSubagentLabel(tool, descEl, name, input) {
  if (!isAgentDispatchTool(name) || !input || tool.el.querySelector(".tool-agent")) return;
  var kind = (typeof input.subagent_type === "string" && input.subagent_type) || tool.reportedAgent;
  if (!kind) return;
  var label = document.createElement("span");
  label.className = "tool-agent";
  label.appendChild(createAgentAvatar(kind, SUBAGENT_AVATAR_SIZE, "tool-agent-avatar"));
  var text = document.createElement("span");
  text.className = "tool-agent-name";
  text.textContent = kind;
  label.appendChild(text);
  descEl.parentNode.insertBefore(label, descEl);
}

export function noteReportedSubagent(toolId, subagentType) {
  var tool = tools[toolId];
  if (!tool || !subagentType) return;
  tool.reportedAgent = subagentType;
  // Before the input is in, whether the call named a kind is not yet known.
  if (tool.input) addSubagentLabel(tool, tool.el.querySelector(".tool-desc"), tool.name, tool.input);
}

export function updateToolExecuting(id, name, input) {
  var tool = tools[id];
  if (!tool) return;

  tool.input = input;
  var descEl = tool.el.querySelector(".tool-desc");
  descEl.textContent = toolSummary(name, input);
  addSubagentLabel(tool, descEl, name, input);

  // Make file path clickable for Read/Edit/Write tools
  var filePath = input && input.file_path;
  if (filePath && (name === "Read" || name === "Edit" || name === "Write")) {
    descEl.classList.add("tool-desc-link");
    descEl.dataset.filePath = filePath;
    descEl.insertAdjacentHTML("beforeend", '<span class="tool-desc-link-icon">' + iconHtml("external-link") + '</span>');
    refreshIcons(descEl);
    (function (toolName, toolInput) {
      descEl.onclick = function (e) {
        e.stopPropagation();
        if (toolName === "Edit" && toolInput && (toolInput.old_string || toolInput.new_string)) {
          openFile(filePath, { diff: { oldStr: toolInput.old_string || "", newStr: toolInput.new_string || "" } });
        } else {
          openFile(filePath);
        }
      };
    })(name, input);
  }

  var subtitleText = tool.el.querySelector(".tool-subtitle-text");
  if (subtitleText) subtitleText.textContent = toolActivityText(name, input);

  maybeScrollToBottom();
}

export function updateToolResult(id, content, isError, images) {
  var tool = tools[id];
  if (!tool) return;

  var subtitleText = tool.el.querySelector(".tool-subtitle-text");
  if (subtitleText && tool.input) {
    subtitleText.textContent = toolActivityText(tool.name, tool.input);
  }

  var resultBlock = document.createElement("div");
  var displayContent = content || "(no output)";
  displayContent = displayContent.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (displayContent.length > 10000) displayContent = displayContent.substring(0, 10000) + "\n... (truncated)";

  var hasEditDiff = !isError && tool.name === "Edit" && tool.input && tool.input.old_string && tool.input.new_string;
  var expandByDefault = hasEditDiff || (!isError && tool.name === "Edit" && isDiffContent(displayContent));
  if (expandByDefault) {
    resultBlock.className = "tool-result-block";
    tool.el.classList.add("expanded");
  } else {
    resultBlock.className = "tool-result-block collapsed";
  }

  if (hasEditDiff) {
    resultBlock.appendChild(renderEditDiff(tool.input.old_string, tool.input.new_string, tool.input.file_path));
  } else if (!isError && isDiffContent(displayContent)) {
    var patchFilePath = tool.input && tool.input.file_path ? tool.input.file_path : null;
    if (patchFilePath) {
      resultBlock.appendChild(renderPatchDiffBlock(displayContent, patchFilePath));
    } else {
      resultBlock.appendChild(renderPatchDiff(displayContent, null));
    }
  } else if (!isError && tool.name === "Read" && tool.input && tool.input.file_path && isImagePath(tool.input.file_path)) {
    // Image file: show inline preview
    var imgWrap = document.createElement("div");
    imgWrap.className = "tool-result-image";
    var img = document.createElement("img");
    if (images && images.length > 0) {
      img.src = "data:" + images[0].mediaType + ";base64," + images[0].data;
    } else {
      img.src = "api/file?path=" + encodeURIComponent(tool.input.file_path);
    }
    img.alt = tool.input.file_path.split("/").pop();
    img.draggable = false;
    img.addEventListener("click", function (e) {
      e.stopPropagation();
      e.preventDefault();
      if (ctx.showImageModal) ctx.showImageModal(this.src);
    });
    imgWrap.appendChild(img);
    resultBlock.appendChild(imgWrap);
    resultBlock.className = "tool-result-block";
    tool.el.classList.add("expanded");
  } else if (!isError && tool.name === "Read" && tool.input && tool.input.file_path) {
    var parsed = parseLineNumberedContent(displayContent);
    if (parsed) {
      var lang = getLanguageFromPath(tool.input.file_path);
      var viewer = document.createElement("div");
      viewer.className = "code-viewer";

      var gutter = document.createElement("pre");
      gutter.className = "code-gutter";
      gutter.textContent = parsed.numbers.join("\n");

      var codeBlock = document.createElement("pre");
      codeBlock.className = "code-content";
      var codeText = parsed.code.join("\n");

      if (lang) {
        try {
          var highlighted = hljs.highlight(codeText, { language: lang });
          var codeEl = document.createElement("code");
          codeEl.className = "hljs language-" + lang;
          codeEl.innerHTML = highlighted.value;
          codeBlock.appendChild(codeEl);
        } catch (e) {
          codeBlock.textContent = codeText;
        }
      } else {
        codeBlock.textContent = codeText;
      }

      viewer.appendChild(gutter);
      viewer.appendChild(codeBlock);

      // Sync vertical scroll between gutter and code
      viewer.addEventListener("scroll", function () {
        gutter.scrollTop = viewer.scrollTop;
        codeBlock.scrollTop = viewer.scrollTop;
      });

      resultBlock.appendChild(viewer);
    } else {
      var pre = document.createElement("pre");
      pre.textContent = displayContent;
      resultBlock.appendChild(pre);
    }
  } else {
    var pre = document.createElement("pre");
    if (isError) pre.className = "is-error";
    pre.textContent = displayContent;
    resultBlock.appendChild(pre);
  }
  tool.el.appendChild(resultBlock);

  tool.el.querySelector(".tool-header").addEventListener("click", function () {
    resultBlock.classList.toggle("collapsed");
    tool.el.classList.toggle("expanded");
  });

  markToolDone(id, isError);
  maybeScrollToBottom();
}

export function markToolDone(id, isError) {
  var tool = tools[id];
  if (!tool || tool.done) return;

  tool.done = true;
  if (!tool.el) return; // hidden tool (plan mode)

  tool.el.classList.add("done");
  if (isError) tool.el.classList.add("error");

  var icon = tool.el.querySelector(".tool-status-icon");
  if (isError) {
    icon.innerHTML = '<span class="err-icon">' + iconHtml("alert-triangle") + '</span>';
  } else {
    icon.innerHTML = '<span class="check">' + iconHtml("check") + '</span>';
  }
  refreshIcons(icon);

  // Update group state
  if (tool.groupId) {
    var group = findToolGroup(tool.groupId);
    if (group) {
      group.doneCount++;
      if (isError) group.errorCount++;
      updateToolGroupHeader(group);
    }
  }
}

export function markAllToolsDone() {
  for (var id in tools) {
    if (tools.hasOwnProperty(id) && !tools[id].done) {
      markToolDone(id, false);
    }
  }
}

var _lastCumulativeCost = 0;

export function resetTurnMetaCost() {
  _lastCumulativeCost = 0;
}

export function addTurnMeta(cost, duration) {
  closeToolGroup();
  var div = document.createElement("div");
  div.className = "turn-meta";
  div.dataset.turn = ctx.turnCounter;
  var parts = [];
  if (cost != null) {
    // cost is cumulative total_cost_usd from the SDK.
    // When the SDK session restarts, total_cost_usd resets to 0 so cost
    // can drop below _lastCumulativeCost.  In that case the entire cost
    // value IS the delta for this turn (fresh SDK session).
    var delta = cost - _lastCumulativeCost;
    if (delta < 0) delta = cost;
    _lastCumulativeCost = cost;
    var deltaStr = delta > 0 ? "+$" + delta.toFixed(4) : "$0.0000";
    parts.push(deltaStr + " \u2192 $" + cost.toFixed(4));
  }
  if (duration != null) parts.push((duration / 1000).toFixed(1) + "s");
  if (parts.length) {
    div.textContent = parts.join(" \u00b7 ");
    ctx.addToMessages(div);
    maybeScrollToBottom();
  }
}

// --- Tool group exports ---
export { closeToolGroup };

function toolCardsIn(root) {
  var cards = root.querySelectorAll ? root.querySelectorAll("[data-tool-id]") : [];
  var list = Array.prototype.slice.call(cards);
  if (root.dataset && root.dataset.toolId) list.push(root);
  return list;
}

// Whether `root` holds output still being written: a tool with no result yet,
// or the thinking block being streamed. Results and deltas write through the
// card, so a node holding one must stay attached until it finishes.
export function hasInFlightTool(root) {
  if (currentThinking && currentThinking.el === root) return true;
  var list = toolCardsIn(root);
  for (var i = 0; i < list.length; i++) {
    var tool = tools[list[i].dataset.toolId];
    if (tool && !tool.done) return true;
  }
  return false;
}

// Releases the finished tool records held for cards inside `root`, which the
// message window is about to drop. A record still running stays, so its result
// has somewhere to land. Without this the records would keep every dropped card
// alive in memory.
export function forgetToolsIn(root) {
  var list = toolCardsIn(root);
  for (var i = 0; i < list.length; i++) {
    var id = list[i].dataset.toolId;
    if (tools.hasOwnProperty(id) && tools[id].done) delete tools[id];
  }
  for (var gid in toolGroups) {
    if (toolGroups.hasOwnProperty(gid) && toolGroups[gid].el === root && toolGroups[gid].closed) delete toolGroups[gid];
  }
}

export function removeToolFromGroup(toolId) {
  var tool = tools[toolId];
  if (!tool || !tool.groupId) return;
  var group = findToolGroup(tool.groupId);
  if (!group) return;
  group.toolCount--;
  // Remove tool name from the names array (remove first occurrence)
  var idx = group.toolNames.indexOf(tool.name);
  if (idx !== -1) group.toolNames.splice(idx, 1);
  if (tool.done) group.doneCount--;
  updateToolGroupHeader(group);
}

// Expose state getters and reset
export function getTools() { return tools; }
export function isInPlanMode() { return inPlanMode; }
export function getPlanContent() { return planContent; }
export function setPlanContent(c) { planContent = c; }
export function isPlanFilePath(fp) { return isPlanFile(fp); }
export function getPlanModeTools() { return PLAN_MODE_TOOLS; }
export function getTodoTools() { return TODO_TOOLS; }
export function getHiddenResultTools() { return HIDDEN_RESULT_TOOLS; }

export function saveToolState() {
  return {
    tools: tools,
    currentThinking: currentThinking,
    todo: saveTodoState(),
    inPlanMode: inPlanMode,
    planContent: planContent,
    currentPlanCardEl: currentPlanCardEl,
    currentToolGroup: currentToolGroup,
    toolGroupCounter: toolGroupCounter,
    toolGroups: toolGroups,
    lastCumulativeCost: _lastCumulativeCost,
  };
}

export function restoreToolState(saved) {
  tools = saved.tools;
  currentThinking = saved.currentThinking;
  restoreTodoState(saved.todo || {});
  inPlanMode = saved.inPlanMode;
  planContent = saved.planContent;
  currentPlanCardEl = saved.currentPlanCardEl || null;
  currentToolGroup = saved.currentToolGroup;
  toolGroupCounter = saved.toolGroupCounter;
  toolGroups = saved.toolGroups;
  _lastCumulativeCost = saved.lastCumulativeCost || 0;
}

export function resetToolState() {
  tools = {};
  currentThinking = null;
  thinkingGroup = null;
  inPlanMode = false;
  planContent = null;
  currentPlanCardEl = null;
  resetTodoState();
  currentToolGroup = null;
  toolGroupCounter = 0;
  toolGroups = {};
  resetSubagentState();
  // NOTE: do NOT reset _lastCumulativeCost here — it must persist across
  // turns so addTurnMeta can compute per-turn deltas.  It is only cleared
  // on new conversation via resetTurnMetaCost().
}

export function initTools(_ctx) {
  ctx = _ctx;
  initTodoWidget({
    addToMessages: function (el) { ctx.addToMessages(el); },
    scrollToBottom: maybeScrollToBottom,
  });
  initSubagents({
    ctx: ctx,
    getTool: function (id) { return tools[id]; },
    scrollToBottom: maybeScrollToBottom,
  });
}

