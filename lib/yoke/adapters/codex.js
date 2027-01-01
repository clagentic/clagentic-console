// YOKE Codex Adapter
// -------------------
// Implements the YOKE interface using codex app-server protocol.
// Bidirectional JSON-RPC over stdin/stdout enables interactive approval flows.

var path = require("path");
var fs = require("fs");
var { CodexAppServer } = require("../codex-app-server");
var mcpBridgeCredential = require("../../mcp-bridge-credential");
var { discoverWorkflows } = require("../../sdk-workflow-discovery");
var { discoverSkillsWithMeta, collectSkillDirs, skillWants, skillsIn, dirsOf } = require("../../sdk-skill-discovery");
var personFiles = require("../../person-files");
var codexLocalImage = require("../codex-local-image");
var codexEvents = require("./codex-events");
var runtimeEnv = require("../../runtime-env");
var codexCapabilities = require("./codex-capabilities").codexCapabilities;
var codexProtocol = require("../codex-protocol");
var codexAccess = require("../codex-access");
var codexVersion = require("../codex-version");
var codexBinary = require("../codex-binary");
var userShellModule = require("./codex-user-shell");
var { sendTurnInterrupt } = require("./codex-turn-interrupt");
var vendorCatalog = require("../../vendor-catalog").defaultCatalog;
var createUserShellRunner = userShellModule.createUserShellRunner;
var refusedResult = userShellModule.refusedResult;
var OTHER_DIRECTORY = "Not run: this Codex session runs commands only in its own working directory.";
var STOP_UNCONFIRMED = "Codex did not confirm the stop. The turn may still be running; its output is not shown. It ends when the other work in that Codex process is done. Press Stop to ask again.";
var PROCESS_ENDED = "The Codex process ended before the turn did.";

// --- Skill discovery ---
// Finds the skills of both agents: the user's and the project's .claude/skills
// and .agents/skills (sdk-skill-discovery.js owns where they live and how a
// directory entry is contained). Codex takes a skill as an input item carrying
// the path of its SKILL.md, so a $<skill-name> in the user's text is matched
// against this list whichever agent's directory the skill sits in.
//
// homeOverride: optional. On a shared multi-user daemon, the caller resolves
// the SESSION OWNER's home (os-users.getLinuxUserHome(linuxUser)) and passes
// it here so the global skills dir is the invoking user's own, not the daemon
// process's REAL_HOME. Falls back to REAL_HOME (config.js) / os.homedir() when
// absent — single-user case, unchanged.
function discoverSkillFiles(cwd, homeOverride) {
  var globalHome = homeOverride;
  if (!globalHome) {
    try { globalHome = require("../../config").REAL_HOME; } catch (e) { globalHome = require("os").homedir(); }
  }
  // A session of this agent reads .agents/skills natively, so a same-named
  // skill there beats the one in .claude/skills.
  return skillFilesIn(collectSkillDirs(cwd, globalHome, true));
}

// The same for a person in os-users mode: what that account may read of its own
// home's and the project's skills.
function discoverSkillFilesAs(person, cwd) {
  var wants = skillWants(cwd, person.home, true);
  return personFiles.readAs(person, "skill lists", wants).then(function(answers) {
    return skillFilesIn(dirsOf(skillsIn(wants, answers)));
  });
}

function skillFilesIn(dirs) {
  var skills = Object.create(null);
  Object.keys(dirs).forEach(function(name) {
    skills[name] = path.join(dirs[name], "SKILL.md");
  });
  return skills;
}

// lr-3ccc78 — resolve a linuxUser into its home directory for skill
// discovery. Mirrors sdk-bridge.js's resolveEffectiveHome; duplicated here
// (rather than imported) because the two modules deliberately do not share
// runtime state — os-users is the only cross-module dependency needed, and
// it is already a peer-module import pattern used elsewhere in this file.
function resolveLinuxUserHome(linuxUser) {
  if (!linuxUser) return null;
  try {
    var home = require("../../os-users").getLinuxUserHome(linuxUser);
    return home || null;
  } catch (e) {
    return null;
  }
}

// Whether a text names a skill at all.
var SKILL_REF_RE = /\$[a-zA-Z0-9_-]/;

// Parse user text for $<skill-name> references.
// Returns { text, skills: [{ name, path }] }
function parseSkillRefs(text, availableSkills) {
  if (typeof text !== "string") return { text: text, skills: [] };
  var skills = [];
  var seen = Object.create(null);
  var re = /\$([a-zA-Z0-9_-]+)/g;
  var match;
  while ((match = re.exec(text)) !== null) {
    var name = match[1];
    if (seen[name]) continue;
    if (availableSkills[name]) {
      seen[name] = true;
      skills.push({ name: name, path: availableSkills[name] });
    }
  }
  return { text: text, skills: skills };
}

// --- Event flattening ---
// Converts app-server JSON-RPC notifications into flat objects with a yokeType field.
//
// App-server events use slash notation (item/started) and camelCase item types.
// We normalize to the same YOKE event format used by the rest of the system.
//
// Server -> Client notifications:
//   thread/started     -> { params: { thread } }
//   turn/started       -> { params: {} }
//   turn/completed     -> { params: { usage } }
//   turn/failed        -> { params: { error } }
//   item/started       -> { params: { item } }
//   item/updated       -> { params: { item } }
//   item/completed     -> { params: { item } }
//   item/agentMessage/delta -> { params: { itemId, delta } }
//
// Item types (camelCase in app-server):
//   agentMessage       -> text response
//   reasoning          -> thinking
//   commandExecution   -> bash/shell
//   fileChange         -> file edits
//   mcpToolCall        -> MCP tool
//   webSearch          -> web search
//   error              -> error

var _uuidCounter = 0;
function generateUuid() {
  var ts = Date.now().toString(36);
  var cnt = (++_uuidCounter).toString(36);
  var rnd = Math.random().toString(36).substring(2, 8);
  return "codex-" + ts + "-" + cnt + "-" + rnd;
}

function waitMs(ms) {
  return new Promise(function(resolve) {
    setTimeout(resolve, ms);
  });
}

function waitForProcessExit(proc, timeoutMs) {
  return new Promise(function(resolve) {
    if (!proc) {
      resolve(true);
      return;
    }

    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve(true);
      return;
    }

    var done = false;
    var timer = null;

    function cleanup() {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      proc.removeListener("exit", onDone);
      proc.removeListener("close", onDone);
    }

    function onDone() {
      cleanup();
      resolve(true);
    }

    proc.once("exit", onDone);
    proc.once("close", onDone);

    timer = setTimeout(function() {
      cleanup();
      resolve(false);
    }, timeoutMs || 5000);
  });
}

function codexError(code, message) {
  var err = new Error("[yoke/codex] " + message);
  err.code = code;
  return err;
}

function createShutdownError() {
  var err = new Error("Codex adapter is shutting down, retry shortly");
  err.code = "CODEX_ADAPTER_SHUTTING_DOWN";
  return err;
}

function normalizePlanStatus(status) {
  if (status === "inProgress") return "in_progress";
  if (status === "completed") return "completed";
  return "pending";
}

function extractPromptSuggestion(params) {
  if (!params) return "";
  if (typeof params.suggestion === "string") return params.suggestion;
  if (typeof params.promptSuggestion === "string") return params.promptSuggestion;
  if (typeof params.suggestedPrompt === "string") return params.suggestedPrompt;
  if (Array.isArray(params.suggestions) && typeof params.suggestions[0] === "string") return params.suggestions[0];
  if (Array.isArray(params.promptSuggestions) && typeof params.promptSuggestions[0] === "string") return params.promptSuggestions[0];
  if (Array.isArray(params.followUpSuggestions) && typeof params.followUpSuggestions[0] === "string") return params.followUpSuggestions[0];
  return "";
}

function latestLimits(state) {
  return state.serverNotices ? state.serverNotices.latestLimits() : null;
}

// The thread a notification or server request is about, or null for one about
// the server or the account.
function threadNamedBy(params) {
  return params.threadId || (params.thread && params.thread.id) || params.conversationId || null;
}

// Notifications held for one thread while a query does not know which thread is
// its own. Its own has no turn yet, so it says little; another may stream.
var MAX_HELD_PER_THREAD = 200;

function flattenEvent(notification, state) {
  var events = [];
  var method = notification.method;
  var params = notification.params || {};


  if (method === "thread/started") {
    state.threadId = params.thread ? params.thread.id : (params.threadId || null);
    return events;
  }

  if (method === "turn/started") {
    state.turnStarted = true;
    var userUuid = generateUuid();
    var turnStart = { yokeType: "turn_start", uuid: userUuid, messageType: "user" };
    // The app-server's own id for the turn, and the console's id for the message
    // that started it: together they join a message to the Codex rollout. The
    // turn id rides every turn_start, whoever started the turn: a rewind or fork
    // names its cut point by it.
    var startedTurn = params.turn && params.turn.id ? params.turn.id : params.turnId;
    // The turn a steer must name (turn/steer's expectedTurnId); cleared when it ends.
    state.activeTurnId = startedTurn ? String(startedTurn) : null;
    if (startedTurn) turnStart.turnId = String(startedTurn);
    if (startedTurn && state.currentMessageId) turnStart.messageId = state.currentMessageId;
    events.push(turnStart);
    return events;
  }

  // A retried error is a warning and the turn goes on. A final one is shown by
  // the failed turn that follows it, so it is only kept until that turn ends.
  if (method === "error") {
    var errorText = (params.error && params.error.message) || "";
    if (params.willRetry) {
      var retried = codexEvents.diagnostic("warning", errorText);
      if (retried) events.push(retried);
    } else if (errorText) {
      state.turnErrors[params.turnId] = params.error;
    }
    return events;
  }

  if (codexEvents.isNotice(method)) {
    var notice = codexEvents.noticeEvent(method, params);
    if (notice) events.push(notice);
    return events;
  }

  if (method === "turn/completed") {
    var completedTurn = params.turn && params.turn.id ? params.turn.id : params.turnId;
    state.activeTurnId = null;
    var finalError = state.turnErrors[completedTurn];
    delete state.turnErrors[completedTurn];
    if (params.turn && params.turn.status === "failed") {
      var turnError = codexEvents.mergeKnown(finalError, params.turn.error);
      return codexEvents.failedTurnEvents(turnError, latestLimits(state), state.threadId);
    }
    var unreported = codexEvents.diagnostic("warning", finalError && finalError.message);
    if (unreported) events.push(unreported);
    // lr-872f94 — schema-verified (`codex app-server generate-json-schema`,
    // codex-cli 0.124.0): TurnCompletedNotification is { threadId, turn },
    // and Turn carries no usage field at all. params.usage/params.status
    // were already always undefined on the real wire protocol; the actual
    // token breakdown and status live on thread/tokenUsage/updated (state.last*)
    // and params.turn.status respectively. Kept the params.usage/params.status
    // reads as a defensive fallback in case a future server version adds them.
    var usage = params.usage || null;
    var turnStatus = params.status || (params.turn && params.turn.status) || null;
    state.lastUsage = usage;
    // Emit interrupted status so UI shows "stopped" message
    if (turnStatus === "interrupted" || state.aborted) {
      events.push({ yokeType: "interrupted" });
    }
    var inputTokens = state.lastInputTokens || (usage ? (usage.input_tokens || 0) + (usage.cached_input_tokens || 0) : 0);
    var outputTokens = state.lastOutputTokens || (usage ? (usage.output_tokens || 0) : 0);
    var cachedTokens = state.lastCachedInputTokens || (usage ? (usage.cached_input_tokens || 0) : 0);
    // reasoningOutputTokens has no params.usage fallback -- it's Codex-specific
    // and only ever arrives via thread/tokenUsage/updated.
    var reasoningTokens = state.lastReasoningOutputTokens || 0;
    var hasTokenData = inputTokens > 0 || outputTokens > 0;
    var resultModelUsage = {};
    // lr-872f94 — vendor-first contract (lr-3af675): state.lastContextWindow
    // is set only from ThreadTokenUsage.modelContextWindow, the vendor's own
    // reported value. Never a hardcoded per-model constant; stays null (=
    // unknown, renders the indeterminate meter state) when the server hasn't
    // reported one yet for this session.
    resultModelUsage[state.model] = { contextWindow: state.lastContextWindow || null };
    var assistantUuid = generateUuid();
    events.push({
      yokeType: "result",
      uuid: assistantUuid,
      messageType: "assistant",
      // The turn the reply closes, so the reply names the same cut point as the
      // message that started it.
      turnId: completedTurn ? String(completedTurn) : null,
      cost: null,
      duration: null,
      usage: hasTokenData ? {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cachedTokens,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: reasoningTokens,
      } : null,
      modelUsage: resultModelUsage,
      sessionId: state.threadId || null,
      lastStreamInputTokens: state.lastInputTokens || null,
    });
    state.lastInputTokens = null;
    state.lastOutputTokens = null;
    state.lastCachedInputTokens = null;
    state.lastReasoningOutputTokens = null;
    return events;
  }

  if (method === "turn/plan/updated") {
    events.push({
      yokeType: "plan_updated",
      turnId: params.turnId || null,
      explanation: params.explanation || "",
      title: "Plan",
      plan: Array.isArray(params.plan) ? params.plan.map(function(step) {
        return {
          step: step && step.step ? step.step : "",
          status: normalizePlanStatus(step && step.status),
        };
      }) : [],
    });
    return events;
  }

  if (method === "turn/failed") {
    state.activeTurnId = null;
    var failedId = params.turn && params.turn.id ? params.turn.id : params.turnId;
    var keptError = state.turnErrors[failedId];
    delete state.turnErrors[failedId];
    return codexEvents.failedTurnEvents(codexEvents.mergeKnown(keptError, params.error), latestLimits(state), state.threadId);
  }

  // Rate limits from Codex account
  if (method === "account/rateLimits/updated") {
    return codexEvents.rateLimitEvents(params.rateLimits);
  }

  // Streaming text delta (app-server specific, not present in exec mode)
  if (method === "item/agentMessage/delta") {
    var deltaItemId = params.itemId || params.id;
    if (deltaItemId && !state.textBlocks[deltaItemId]) {
      state.textBlocks[deltaItemId] = true;
      state.blockCounter++;
      events.push({ yokeType: "text_start", blockId: "blk_" + state.blockCounter });
    }
    if (params.delta) {
      events.push({
        yokeType: "text_delta",
        blockId: "blk_" + state.blockCounter,
        text: params.delta,
      });
      // Track cumulative streamed length so item/completed doesn't re-send the full text
      if (deltaItemId) {
        state.textLengths[deltaItemId] = (state.textLengths[deltaItemId] || 0) + params.delta.length;
      }
    }
    return events;
  }

  if (method === "item/plan/delta") {
    var planDeltaItemId = params.itemId || params.id;
    var nextPlanText = (state.planTexts[planDeltaItemId] || "") + (params.delta || "");
    if (planDeltaItemId) state.planTexts[planDeltaItemId] = nextPlanText;
    if (nextPlanText) {
      events.push({
        yokeType: "plan_content",
        content: nextPlanText,
        itemId: planDeltaItemId || null,
      });
    }
    return events;
  }

  // serverRequest/resolved - confirmation that an approval was processed
  if (method === "serverRequest/resolved") {
    return events; // no-op, approval already handled
  }

  // Item events
  if (method === "item/started" || method === "item/updated" || method === "item/completed") {
    var item = params.item;
    if (!item) return events;

    var evtPhase = method.split("/")[1]; // "started", "updated", "completed"

    if (item.type === "plan") {
      if (typeof item.text === "string") {
        state.planTexts[item.id] = item.text;
        events.push({
          yokeType: "plan_content",
          content: item.text,
          itemId: item.id,
          final: evtPhase === "completed",
        });
      }
      return events;
    }

    if (item.type === "contextCompaction" || item.type === "context_compaction") {
      events.push({
        yokeType: "status",
        status: evtPhase === "completed" ? "processing" : "compacting",
      });
      return events;
    }

    // Agent message (text response)
    if (item.type === "agentMessage" || item.type === "agent_message") {
      if (!state.textBlocks[item.id]) {
        state.textBlocks[item.id] = true;
        state.blockCounter++;
        events.push({ yokeType: "text_start", blockId: "blk_" + state.blockCounter });
      }
      if (item.text) {
        var prevLen = state.textLengths[item.id] || 0;
        if (item.text.length > prevLen) {
          events.push({
            yokeType: "text_delta",
            blockId: "blk_" + state.blockCounter,
            text: item.text.substring(prevLen),
          });
          state.textLengths[item.id] = item.text.length;
        }
      }
      return events;
    }

    // Reasoning (thinking)
    if (item.type === "reasoning") {
      if (!state.thinkingBlocks[item.id]) {
        state.blockCounter++;
        state.thinkingBlocks[item.id] = "blk_" + state.blockCounter;
        events.push({ yokeType: "thinking_start", blockId: "blk_" + state.blockCounter });
      }
      // Codex reasoning items may expose plain text via `text`, a short
      // `summary`, or nested `content` parts. Prefer whichever is present;
      // many turns arrive with only encrypted reasoning and no readable
      // text at all, in which case the UI will hide the expand affordance.
      var reasoningText = "";
      if (typeof item.text === "string" && item.text.length > 0) {
        reasoningText = item.text;
      } else if (typeof item.summary === "string" && item.summary.length > 0) {
        reasoningText = item.summary;
      } else if (Array.isArray(item.content)) {
        var parts = [];
        for (var rpi = 0; rpi < item.content.length; rpi++) {
          var rp = item.content[rpi];
          if (rp && typeof rp.text === "string") parts.push(rp.text);
        }
        reasoningText = parts.join("\n");
      }
      if (reasoningText) {
        var thinkBlockId = state.thinkingBlocks[item.id];
        var prevThinkLen = state.thinkingLengths[item.id] || 0;
        if (reasoningText.length > prevThinkLen) {
          events.push({
            yokeType: "thinking_delta",
            blockId: thinkBlockId,
            text: reasoningText.substring(prevThinkLen),
          });
          state.thinkingLengths[item.id] = reasoningText.length;
        }
      }
      if (evtPhase === "completed") {
        events.push({ yokeType: "thinking_stop", blockId: state.thinkingBlocks[item.id] });
      }
      return events;
    }

    // Command execution (bash/shell)
    if (item.type === "commandExecution" || item.type === "command_execution") {
      var commandText = item.command || state.commandInputs[item.id] || "";
      if (commandText) state.commandInputs[item.id] = commandText;
      if (!state.toolBlocks[item.id]) {
        state.blockCounter++;
        state.toolBlocks[item.id] = "blk_" + state.blockCounter;
        var toolBlockId = state.toolBlocks[item.id];
        events.push({
          yokeType: "tool_start",
          blockId: toolBlockId,
          toolId: item.id,
          toolName: "Bash",
        });
        events.push({
          yokeType: "tool_executing",
          blockId: toolBlockId,
          toolId: item.id,
          toolName: "Bash",
          input: { command: commandText },
        });
      }
      if (evtPhase === "completed") {
        events.push({
          yokeType: "tool_result",
          toolId: item.id,
          blockId: state.toolBlocks[item.id],
          content: item.aggregated_output || item.output || "",
          isError: item.status === "failed",
        });
      }
      return events;
    }

    // File change
    if (item.type === "fileChange" || item.type === "file_change") {
      var changes = item.changes || [];
      var changeDesc = changes.map(function(c) { return c.kind + " " + c.path; }).join(", ");
      var primaryPath = changes.length === 1 ? (changes[0].path || "") : "";
      if (!state.toolBlocks[item.id]) {
        state.blockCounter++;
        state.toolBlocks[item.id] = "blk_" + state.blockCounter;
        var fcBlockId = state.toolBlocks[item.id];
        events.push({
          yokeType: "tool_start",
          blockId: fcBlockId,
          toolId: item.id,
          toolName: "Edit",
        });
        events.push({
          yokeType: "tool_executing",
          blockId: fcBlockId,
          toolId: item.id,
          toolName: "Edit",
          input: {
            changes: changeDesc,
            file_path: primaryPath || undefined,
          },
        });
      }
      if (evtPhase === "completed") {
        var diffText = changes.map(function(c) {
          return c && c.diff ? c.diff : "";
        }).filter(Boolean).join("\n\n");
        events.push({
          yokeType: "tool_result",
          toolId: item.id,
          blockId: state.toolBlocks[item.id],
          content: diffText || (item.status === "completed" ? "Changes applied" : "Changes failed"),
          isError: item.status === "failed",
        });
      }
      return events;
    }

    // MCP tool call
    if (item.type === "mcpToolCall" || item.type === "mcp_tool_call") {
      console.log("[yoke/codex] MCP event:", method, "tool=" + (item.tool || "?"), "status=" + (item.status || "?"), "error=" + (item.error ? JSON.stringify(item.error) : "none"));
      if (!state.toolBlocks[item.id]) {
        state.blockCounter++;
        state.toolBlocks[item.id] = "blk_" + state.blockCounter;
        var mcpBlockId = state.toolBlocks[item.id];
        events.push({
          yokeType: "tool_start",
          blockId: mcpBlockId,
          toolId: item.id,
          toolName: item.tool || "mcp_tool",
        });
        events.push({
          yokeType: "tool_executing",
          blockId: mcpBlockId,
          toolId: item.id,
          toolName: item.tool || "mcp_tool",
          input: item.arguments || {},
        });
      }
      if (evtPhase === "completed") {
        var resultText = "";
        if (item.result && item.result.content) {
          resultText = item.result.content.map(function(c) { return c.text || ""; }).join("\n");
        }
        if (item.error) resultText = item.error.message;
        events.push({
          yokeType: "tool_result",
          toolId: item.id,
          blockId: state.toolBlocks[item.id],
          content: resultText,
          isError: !!item.error,
        });
      }
      return events;
    }

    // Web search
    if (item.type === "webSearch" || item.type === "web_search") {
      if (!state.toolBlocks[item.id]) {
        state.blockCounter++;
        state.toolBlocks[item.id] = "blk_" + state.blockCounter;
        events.push({
          yokeType: "tool_start",
          blockId: state.toolBlocks[item.id],
          toolId: item.id,
          toolName: "WebSearch",
        });
      }
      // The query may be named only at completion, so the input is sent again
      // whenever it says something new.
      var searchInput = codexEvents.webSearchInput(item);
      var searchKey = JSON.stringify(searchInput);
      if (searchKey !== "{}" && state.searchInputs[item.id] !== searchKey) {
        state.searchInputs[item.id] = searchKey;
        events.push({
          yokeType: "tool_executing",
          blockId: state.toolBlocks[item.id],
          toolId: item.id,
          toolName: "WebSearch",
          input: searchInput,
        });
      }
      if (evtPhase === "completed") {
        events.push({
          yokeType: "tool_result",
          toolId: item.id,
          blockId: state.toolBlocks[item.id],
          content: codexEvents.webSearchResult(item),
          isError: false,
        });
      }
      return events;
    }

    // Error item
    if (item.type === "error") {
      events.push(codexEvents.diagnostic("warning", item.message || "Unknown error"));
      return events;
    }
  }

  // Token usage update - track input tokens for context bar, plus the
  // previously-discarded breakdown fields and vendor context window
  // (lr-872f94; schema-verified via `codex app-server generate-json-schema`
  // against ThreadTokenUsageUpdatedNotification -> ThreadTokenUsage ->
  // TokenUsageBreakdown, codex-cli 0.124.0).
  if (method === "thread/tokenUsage/updated") {
    var tu = params.tokenUsage;
    if (tu && tu.total) {
      state.lastInputTokens = tu.total.inputTokens || 0;
      state.lastOutputTokens = tu.total.outputTokens || 0;
      state.lastCachedInputTokens = tu.total.cachedInputTokens || 0;
      state.lastReasoningOutputTokens = tu.total.reasoningOutputTokens || 0;
    }
    if (tu && typeof tu.modelContextWindow === "number" && tu.modelContextWindow > 0) {
      state.lastContextWindow = tu.modelContextWindow;
    }
    // Live meter: the same figure turn/completed will report, pushed while the
    // turn runs. The window is only ever the vendor's own; absent, the client
    // keeps the unknown state. The turn-end result stays authoritative.
    if (state.activeTurnId && tu && tu.total && state.lastInputTokens > 0) {
      var liveEvent = { yokeType: "context_live", used: state.lastInputTokens };
      if (state.lastContextWindow > 0) liveEvent.contextWindow = state.lastContextWindow;
      events.push(liveEvent);
    }
    return events;
  }

  var promptSuggestion = extractPromptSuggestion(params);
  if (promptSuggestion) {
    events.push({
      yokeType: "prompt_suggestion",
      suggestion: promptSuggestion,
    });
    return events;
  }

  // Unknown event type - pass through
  console.log("[yoke/codex] UNHANDLED event:", method, JSON.stringify(params).substring(0, 200));
  events.push({
    yokeType: "runtime_specific",
    vendor: "codex",
    eventType: method,
    raw: params,
  });

  return events;
}

// --- QueryHandle ---

// Testable seam: the exact expression used to resolve model in
// createCodexQueryHandle (both state.model and threadParams.model).
// Exported so tests import and call the real function rather than
// inlining a copy — reverting the || queryOpts.defaultModel term
// in codex.js will break those tests. (lr-a7e7)
//
// The "gpt-5.5" literal is a fallback-only last resort (lr-d91ecf): used
// only when neither the query nor the adapter supplies a model at all,
// which should not happen in normal operation (the adapter always resolves
// a default from CODEX_DEFAULT_MODELS or the live model/list response).
function _test_resolveModel(queryOpts) {
  return queryOpts.model || queryOpts.defaultModel || "gpt-5.5";
}

// The params of a thread call with the console's tool server added for that
// one conversation, under the credential of its session. It is named nowhere
// else, so a conversation given none has no tools of the console; and it
// travels in the request on stdin, never in argv. The key is the dotted path of
// the one server, so the servers the process config names stay as they are.
function withToolBridge(params, bridge) {
  if (!bridge) return params;
  var env = {};
  env[mcpBridgeCredential.ENV_NAME] = bridge.credential;
  return Object.assign({}, params, {
    config: Object.assign({}, params.config, { "mcp_servers.clay-tools": { command: bridge.command, args: bridge.args, env: env } }),
  });
}

// The tool policy "allow-all" never asks.
function wantedValues(opts, toolPolicy) {
  return {
    sandboxMode: opts.sandboxMode || "workspace-write",
    approvalPolicy: toolPolicy === "allow-all" ? "never" : codexProtocol.normalizeApprovalPolicy(opts.approvalPolicy),
    webSearchMode: opts.webSearchMode || null,
  };
}

function createCodexQueryHandle(appServer, queryOpts) {
  var abortController = queryOpts.abortController;
  var systemPrompt = queryOpts.systemPrompt || "";
  var canUseTool = queryOpts.canUseTool || null;
  var onElicitation = queryOpts.onElicitation || null;
  var onFinished = queryOpts.onFinished || null;
  // What the running Codex accepts (codex-protocol.js). A handle made without
  // one is taken to run the oldest supported Codex.
  var features = queryOpts.features || codexProtocol.protocolFeatures(null);

  // Check if the query was cancelled (either via handle.abort() or direct signal abort)
  function isCancelled() {
    return state.aborted || (abortController && abortController.signal && abortController.signal.aborted);
  }

  var state = {
    blockCounter: 0,
    threadId: null,
    turnStarted: false,
    lastUsage: null,
    lastInputTokens: null, // from thread/tokenUsage/updated
    // lr-872f94 — thread/tokenUsage/updated's TokenUsageBreakdown carries
    // outputTokens/cachedInputTokens/reasoningOutputTokens too (verified
    // against `codex app-server generate-json-schema`, codex-cli 0.124.0);
    // previously only .total.inputTokens was read here, discarding the
    // rest. Captured on state so turn/completed's result event can surface
    // them without re-deriving from the (usage-less) turn/completed params.
    lastOutputTokens: null,
    lastCachedInputTokens: null,
    lastReasoningOutputTokens: null,
    // lr-872f94 — ThreadTokenUsage.modelContextWindow (nullable int64) is the
    // vendor's own per-session context window, schema-verified present on
    // thread/tokenUsage/updated (NOT on turn/started as originally
    // hypothesized from degraded research — see PR body). Feeds
    // modelUsage[model].contextWindow on the next result event, keeping the
    // vendor-first contract from lr-3af675: no hardcoded per-model table.
    lastContextWindow: null,
    done: false,
    aborted: false,
    // A message is taken and its turn has not ended.
    busy: false,
    // A stop of a turn was asked for and Codex has not taken it.
    stopUntaken: false,
    stopLineSaid: false,
    // The process is being ended: a message pushed now would be lost with it.
    processEnding: false,
    // The turn last asked for with turn/start, and the turns seen to end.
    turn: null,
    endedTurns: Object.create(null),
    loopStarted: false,
    model: _test_resolveModel(queryOpts),
    // Chosen for the session, last asked of the thread, why no turn may run.
    chosen: queryOpts.chosen || queryOpts,
    sent: null,
    refused: null,
    loaded: !!queryOpts.threadLoaded,
    unused: false, // started here, nothing run on it: replaced, never let go
    // lr-79ee — live model/effort, mutable via handle.setModel()/setEffort().
    // The app-server has no thread-level "change model" RPC, but turn/start
    // accepts a per-turn model/effort override (see docs/guides/codex-reference/
    // llms-full.txt around "Start a turn"), so mutating these here and passing
    // them into every turn/start call switches the active thread's model on
    // its next turn — no thread recreation required.
    modelReasoningEffort: queryOpts.modelReasoningEffort || null,
    // Track incremental text deltas
    textBlocks: {},     // itemId -> true (text_start sent)
    textLengths: {},    // itemId -> last sent length
    thinkingBlocks: {}, // itemId -> blockId
    thinkingLengths: {}, // itemId -> last sent length
    toolBlocks: {},     // itemId -> blockId (for tool_start dedup)
    commandInputs: {},  // itemId -> command captured from approval/start events
    planTexts: {},      // itemId -> streamed plan text
    searchInputs: {},   // itemId -> web search input already sent
    turnErrors: {},     // turnId -> final error awaiting that turn's end
    serverNotices: queryOpts.serverNotices || null,
    // The one thread whose events this query acts on: known from the start on a
    // resume, else from the thread/start answer. Until then what names a thread
    // is held by thread id; heldByThread is null once nothing more is held.
    ownThreadId: queryOpts.resumeSessionId || null,
    heldByThread: Object.create(null),
    // lr-f7a4 — live tool policy, mutable via handle.setToolPolicy(). The
    // app-server's own approvalPolicy is fixed at thread creation, but every
    // requestApproval/requestUserInput notification is resolved here in JS
    // via canUseTool, so a mid-thread policy change genuinely takes effect
    // on the next approval request even though the underlying thread was
    // started with a different approvalPolicy.
    toolPolicy: queryOpts.toolPolicy || null,
    // Temp image files belong to the input that carries them (a queued entry
    // holds its own list). This map holds the files of steered inputs, keyed by
    // the turn each steer targets (expectedTurnId): taken or unknown-outcome
    // alike, they live as long as that turn and are removed when it ends.
    steerImagePathsByTurn: {},
  };

  // Stops a turn, once. One whose id is not known yet is marked, and stopped as
  // soon as it is; one that has ended is left alone.
  function interruptTurn(turn) {
    if (turn.over || turn.sent) return;
    turn.wanted = true;
    var turnId = turn.id;
    if (!turnId || state.endedTurns[turnId] || !state.threadId || !appServer.started) return;
    turn.sent = true;
    sendTurnInterrupt(function(method, params, timeoutMs) { return appServer.send(method, params, timeoutMs); },
      state.threadId, turnId, function() { return !!state.endedTurns[turnId]; }, queryOpts.stopTimeoutMs).then(function(taken) {
      if (iteratorDone || state.endedTurns[turnId]) return;
      if (taken) {
        state.stopUntaken = false;
        finish();
        return;
      }
      // The next stop asks again.
      turn.sent = false;
      var processEnds = queryOpts.onStopRefused ? queryOpts.onStopRefused() : false;
      if (processEnds || state.stopLineSaid) return;
      state.stopLineSaid = true;
      deliver(codexEvents.diagnostic("warning", STOP_UNCONFIRMED));
    });
  }

  function stopPending() {
    return state.stopUntaken && !iteratorDone;
  }

  // A turn is under way here: one of the model's, or a command the person typed.
  function underWay() {
    return !state.done && (state.busy || !!state.activeTurnId || !userShellRunner.isIdle());
  }

  // Ends the stream and the query loop, whatever the loop is waiting for.
  function finish() {
    state.busy = false;
    messageQueueEnded = true;
    if (state.idleWaiter) state.idleWaiter();
    if (messageWaiting) {
      var waiting = messageWaiting;
      messageWaiting = null;
      waiting(null);
    }
    if (turnResolve) {
      var resolve = turnResolve;
      turnResolve = null;
      resolve();
    }
    endIterator();
  }

  function turnOver() {
    if (queryOpts.onTurnOver) queryOpts.onTurnOver();
  }

  // The id of the asked-for turn, from the answer to turn/start or from
  // turn/started, whichever comes first.
  function learnTurnId(turn, turnId) {
    if (!turn || turn.id || !turnId) return;
    turn.id = String(turnId);
    if (turn.wanted) interruptTurn(turn);
  }

  // Keeps a settled steer's files for its target turn, or removes them at once
  // when that turn has already ended (nothing would drain them later).
  function holdSteerImages(turnId, paths) {
    if (!paths || paths.length === 0) return;
    if (state.done || state.activeTurnId !== turnId) {
      codexLocalImage.removeTempImages(paths);
      return;
    }
    state.steerImagePathsByTurn[turnId] = (state.steerImagePathsByTurn[turnId] || []).concat(paths);
  }

  // Called when a turn ends. Only the ending turn can have held entries: a steer
  // settling after the end finds its turn inactive and removes its own files.
  function releaseSteerImages() {
    var byTurn = state.steerImagePathsByTurn;
    state.steerImagePathsByTurn = {};
    Object.keys(byTurn).forEach(function(turnId) {
      codexLocalImage.removeTempImages(byTurn[turnId]);
    });
  }

  // Commands the person typed (runUserShellCommand): the runner also decides,
  // by turn id, which notifications are theirs.
  var userShellRunner = createUserShellRunner({
    send: function(method, params, timeoutMs) { return appServer.send(method, params, timeoutMs); },
    isReady: function() { return !!appServer.started; },
    threadId: function() { return state.threadId; },
    activeTurnId: function() { return state.activeTurnId || null; },
  });

  // Internal event buffer for async iterator
  var eventBuffer = [];
  var eventWaiting = null;
  var iteratorDone = false;
  var finishedNotified = false;

  function notifyFinished() {
    if (finishedNotified) return;
    finishedNotified = true;
    if (typeof onFinished === "function") {
      try {
        onFinished();
      } catch (e) {
        console.error("[yoke/codex] onFinished error:", e.message || e);
      }
    }
  }

  // The output of a turn somebody stopped is not shown.
  function pushEvent(evt) {
    if (!state.aborted) deliver(evt);
  }

  function deliver(evt) {
    if (iteratorDone) return;
    if (eventWaiting) {
      var resolve = eventWaiting;
      eventWaiting = null;
      resolve({ value: evt, done: false });
    } else {
      eventBuffer.push(evt);
    }
  }

  var stopWatchingExit = null;

  // JSON-RPC request id -> AbortController for an approval still awaiting
  // the operator. The daemon-side prompt ends with it when the app-server
  // clears the request without our answer (serverRequest/resolved for an id
  // we never answered: turn start, completion or interruption) or the query
  // ends.
  var approvalAborts = {};

  function endIterator() {
    // The query is over: no approval still awaiting the operator can be
    // delivered to the app-server any more.
    Object.keys(approvalAborts).forEach(function (key) { approvalAborts[key].abort(); });
    iteratorDone = true;
    if (stopWatchingExit) stopWatchingExit();
    if (eventWaiting) {
      var resolve = eventWaiting;
      eventWaiting = null;
      resolve({ value: undefined, done: true });
    }
    notifyFinished();
  }

  // Message queue for multi-turn
  var messageQueue = [];
  var messageWaiting = null;
  var messageQueueEnded = false;

  function pushMessageToQueue(msg) {
    // A message that can no longer run must not leave its image files behind.
    if (messageQueueEnded || state.done) {
      codexLocalImage.removeTempImages(msg.imagePaths || []);
      return;
    }
    state.busy = true;
    if (messageWaiting) {
      var resolve = messageWaiting;
      messageWaiting = null;
      resolve(msg);
    } else {
      messageQueue.push(msg);
    }
  }

  function waitForMessage() {
    if (messageQueue.length > 0) return Promise.resolve(messageQueue.shift());
    if (messageQueueEnded) return Promise.resolve(null);
    return new Promise(function(resolve) { messageWaiting = resolve; });
  }

  // Track whether this turn is still active (waiting for turn/completed or turn/failed)
  var turnResolve = null;

  // Asks the daemon about one server request and answers it; a request the
  // app-server already cleared takes no answer.
  function awaitApproval(msg, ask, onAnswer, onError) {
    var key = String(msg.id);
    var ac = new AbortController();
    ac.request = msg;
    approvalAborts[key] = ac;
    var pending;
    try {
      pending = Promise.resolve(ask(ac.signal));
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending
      .then(function (value) { if (!ac.signal.aborted) onAnswer(value); })
      .catch(function (err) { if (!ac.signal.aborted) onError(err); })
      .finally(function () {
        if (approvalAborts[key] === ac) delete approvalAborts[key];
      });
  }

  function declineRequest(msg) {
    appServer.respond(msg.id, /requestApproval$/.test(msg.method) ? { decision: "decline" } : { action: "decline" });
  }

  function declineOpenApprovals() {
    Object.keys(approvalAborts).forEach(function (key) {
      approvalAborts[key].abort();
      declineRequest(approvalAborts[key].request);
      delete approvalAborts[key];
    });
  }

  // --- App-server event handler ---
  function handleServerEvent(msg) {
    var method = msg.method;
    var params = msg.params || {};

    // The app-server is shared across sessions, so nothing that names a thread is
    // shown, acted on or answered until that thread is known to be this query's.
    var named = threadNamedBy(params);
    if (named && named !== state.ownThreadId) {
      if (state.ownThreadId || !state.heldByThread) return;
      var waiting = state.heldByThread[named] || (state.heldByThread[named] = []);
      // A request (it has an id) is kept past the cap: ours must be answered.
      if (msg.id !== undefined || waiting.length < MAX_HELD_PER_THREAD) waiting.push(msg);
      return;
    }

    if (method === "serverRequest/resolved" && params.requestId != null) {
      var cleared = approvalAborts[String(params.requestId)];
      if (cleared) cleared.abort();
    }

    // A command the person typed keeps its notifications to itself, an abort
    // included: the abort is what settles it.
    if (userShellRunner.consume(method, params)) return;

    // The end of an earlier turn, waited for here, is no end of this query's.
    if (state.idleWaiter && msg.id === undefined) {
      if (method === "thread/status/changed" && params.status && params.status.type !== "active") state.idleWaiter();
      if (/^(turn|item)\//.test(method)) return;
    }

    // Read before the filter below: an abort may be waiting for this turn's id.
    var eventTurn = (params.turn && params.turn.id) || params.turnId || null;
    if (method === "turn/started") learnTurnId(state.turn, eventTurn);
    if (method === "turn/completed" || method === "turn/failed") {
      if (eventTurn) state.endedTurns[eventTurn] = true;
      if (state.turn && (state.turn.id || null) === (eventTurn && String(eventTurn))) state.turn.over = true;
    }

    // A turn somebody stopped gets no approval and no answer to a question.
    if (state.aborted && msg.id !== undefined && /requestApproval$|requestUserInput$|elicitation\/request$/.test(method)) {
      declineRequest(msg);
      return;
    }

    // After abort, only let turn-ending events through
    if (isCancelled() && method !== "turn/completed" && method !== "turn/failed" && method !== "serverRequest/resolved" && method !== "thread/status/changed") return;

    // --- Approval helper ---
    // canUseTool returns { behavior: "allow"|"deny", updatedInput } or truthy/falsy
    function isApproved(decision) {
      if (!decision) return false;
      if (decision === true) return true;
      if (decision.behavior === "allow") return true;
      return false;
    }

    // lr-f7a4 — live "allow-all" tool policy, settable mid-thread via
    // handle.setToolPolicy("allow-all"). Bypasses the canUseTool round-trip
    // entirely so an operator-triggered full-auto toggle takes effect on the
    // very next approval request, without waiting for a new thread.
    function isAllowAll() {
      return state.toolPolicy === "allow-all";
    }

    // Command approval request
    if (method === "item/commandExecution/requestApproval") {
      var cmdParams = msg.params || {};
      if (cmdParams.itemId && cmdParams.command) {
        state.commandInputs[cmdParams.itemId] = cmdParams.command;
      }
      if (isAllowAll()) {
        appServer.respond(msg.id, { decision: "accept" });
      } else if (canUseTool) {
        awaitApproval(msg, function (signal) {
          return canUseTool("Bash", { command: cmdParams.command }, { signal: signal });
        }, function (decision) {
          var approved = isApproved(decision);
          // Response must be wrapped in { decision: ... } object per app-server protocol
          appServer.respond(msg.id, { decision: approved ? "accept" : "decline" });
        }, function (err) {
          console.error("[yoke/codex] canUseTool error:", err.message);
          appServer.respond(msg.id, { decision: "decline" });
        });
      } else {
        // No approval callback wired (e.g. warmup/init queries) — fail
        // closed rather than silently executing an unreviewed command
        // (lr-f969dc: brings this site in line with the Skill injection
        // gate below, which already fails closed in the same situation).
        console.log("[yoke/codex] no canUseTool wired, declining command execution:", cmdParams.command);
        appServer.respond(msg.id, { decision: "decline" });
      }
      return;
    }

    // File change approval request
    if (method === "item/fileChange/requestApproval") {
      var fcParams = msg.params || {};
      if (isAllowAll()) {
        appServer.respond(msg.id, { decision: "accept" });
      } else if (canUseTool) {
        var fcChanges = Array.isArray(fcParams.changes) ? fcParams.changes : [];
        var changeInfo = fcChanges.map(function(c) { return c.kind + " " + c.path; }).join(", ");
        awaitApproval(msg, function (signal) {
          return canUseTool("Edit", { changes: changeInfo }, { signal: signal });
        }, function (decision) {
          appServer.respond(msg.id, { decision: isApproved(decision) ? "accept" : "decline" });
        }, function (err) {
          console.error("[yoke/codex] canUseTool error:", err.message);
          appServer.respond(msg.id, { decision: "decline" });
        });
      } else {
        // No approval callback wired — fail closed (lr-f969dc), same as the
        // command-execution site above and the Skill injection gate below.
        console.log("[yoke/codex] no canUseTool wired, declining file change:", fcParams.path);
        appServer.respond(msg.id, { decision: "decline" });
      }
      return;
    }

    // MCP tool approval / elicitation (app-server uses mcpServer/elicitation/request)
    if (method === "item/tool/requestUserInput" || method === "mcpServer/elicitation/request") {
      var mcpParams = msg.params || {};
      var mcpMeta = mcpParams._meta || {};
      console.log("[yoke/codex] MCP approval request:", (mcpMeta.tool || "?"), "server=" + (mcpParams.serverName || "?"));
      if (onElicitation) {
        var request = {
          serverName: mcpParams.serverName || (mcpMeta.tool || "Tool"),
          message: mcpParams.message || mcpParams.prompt || "",
          mode: mcpParams.url ? "url" : "form",
          url: mcpParams.url || null,
          elicitationId: mcpParams.elicitationId || null,
          requestedSchema: mcpParams.requestedSchema || null,
        };
        if (!request.requestedSchema && Array.isArray(mcpParams.questions) && mcpParams.questions.length > 0) {
          var schema = { type: "object", properties: {}, required: [] };
          for (var qi = 0; qi < mcpParams.questions.length; qi++) {
            var q = mcpParams.questions[qi];
            var qid = q.id || ("question_" + (qi + 1));
            schema.required.push(qid);
            if (Array.isArray(q.options) && q.options.length > 0) {
              schema.properties[qid] = {
                type: "string",
                description: q.question || q.prompt || qid,
                enum: q.options.map(function(opt) { return opt && (opt.value || opt.label) ? (opt.value || opt.label) : ""; }).filter(Boolean),
              };
            } else {
              schema.properties[qid] = {
                type: "string",
                description: q.question || q.prompt || qid,
              };
            }
          }
          request.requestedSchema = schema;
        }
        awaitApproval(msg, function (signal) {
          return onElicitation(request, { signal: signal });
        }, function (result) {
          appServer.respond(msg.id, result || { action: "reject" });
        }, function (err) {
          console.error("[yoke/codex] elicitation_response send failed:", err.message || err);
          appServer.respond(msg.id, { action: "reject" });
        });
      } else if (canUseTool) {
        awaitApproval(msg, function (signal) {
          return canUseTool("mcp__" + (mcpParams.serverName || "unknown") + "__" + (mcpMeta.tool || "call"), mcpParams, { signal: signal });
        }, function (decision) {
          appServer.respond(msg.id, { action: isApproved(decision) ? "accept" : "decline" });
        }, function (err) {
          console.error("[yoke/codex] MCP canUseTool error:", err.message);
          appServer.respond(msg.id, { action: "decline" });
        });
      } else {
        // Neither an elicitation UI nor a canUseTool callback is wired —
        // fail closed (lr-f969dc), same as the command/file approval sites
        // above and the Skill injection gate below.
        console.log("[yoke/codex] no canUseTool/onElicitation wired, declining MCP approval:", (mcpMeta.tool || "?"));
        appServer.respond(msg.id, { action: "decline" });
      }
      return;
    }

    // Regular events: flatten and push to iterator
    var yokeEvents = flattenEvent(msg, state);
    for (var i = 0; i < yokeEvents.length; i++) {
      pushEvent(yokeEvents[i]);
    }

    // Resolve turn promise when turn ends
    if (method === "turn/completed" || method === "turn/failed") {
      if (state.aborted) {
        // The end of another turn than the stopped one says nothing about it.
        if (state.turn && !state.turn.over && state.turn.id && eventTurn && String(eventTurn) !== state.turn.id) return;
        state.stopUntaken = false;
        finish();
        return;
      }
      state.busy = messageQueue.length > 0;
      if (turnResolve) {
        var resolve = turnResolve;
        turnResolve = null;
        resolve();
      }
      turnOver();
    }
  }

  // A thread the server holds ignores new values at a resume, so it is let go
  // first; not while a turn of it runs, which would be lost with it.
  async function letGo(threadId) {
    var idle = new Promise(function(resolve) { state.idleWaiter = resolve; });
    var running = await appServer.send("thread/read", { threadId: threadId, includeTurns: false }, 30000).then(function(read) {
      return read.thread.status.type === "active";
    }).catch(function() { return !!state.activeTurnId; });
    if (running && !isCancelled()) {
      pushEvent(codexEvents.diagnostic("warning", "An earlier turn of this session is still running in Codex. Your message runs when it ends."));
      await idle;
    }
    if (isCancelled()) return;
    await appServer.send("thread/unsubscribe", { threadId: threadId }, 30000).catch(function(e) {
      console.warn("[yoke/codex] thread/unsubscribe failed, resuming all the same: " + (e && e.message || e));
    });
  }

  function wanted() { return wantedValues(state.chosen, state.toolPolicy); }

  // Starts a thread, or takes a stored one up, with the values wanted now. An
  // answer with looser ones refuses the turns that would run on them.
  async function openThread(threadId) {
    var values = wanted();
    var params = { model: state.model, sandbox: values.sandboxMode, approvalPolicy: values.approvalPolicy, cwd: queryOpts.cwd };
    var search = values.webSearchMode;
    if (search && search !== "disabled") search = await appServer.send("config/read", { cwd: queryOpts.cwd, includeLayers: false }, 30000).then(function(read) {
      return codexAccess.webSearchToSend(values.webSearchMode, read.config.web_search);
    }).catch(function(e) {
      console.warn("[yoke/codex] config/read failed, sending no web_search: " + (e && e.message || e));
      return null;
    });
    if (search) params.config = { web_search: search };
    if (threadId && state.loaded) await letGo(threadId);
    if (isCancelled()) return null;
    var result;
    if (threadId) {
      // A held thread is not asked for its history again.
      if (state.loaded) params.excludeTurns = true;
      result = await appServer.send("thread/resume", withToolBridge(Object.assign({ threadId: threadId }, params), queryOpts.toolBridge), 60000);
      state.idleWaiter = null;
    } else {
      params.skipGitRepoCheck = true;
      if (queryOpts.modelReasoningEffort) params.modelReasoningEffort = queryOpts.modelReasoningEffort;
      result = await appServer.send("thread/start", withToolBridge(params, queryOpts.toolBridge), 60000);
    }
    var thread = result && result.thread;
    if (thread) {
      state.threadId = state.ownThreadId = thread.id;
      appServer.updateHandlerThreadId(state.handlerEntry, thread.id);
      if (queryOpts.onThread) queryOpts.onThread(thread.id);
    }
    state.unused = !threadId;
    state.loaded = true;
    state.sent = values;
    var access = codexAccess.compareAccess(result, values);
    state.refused = access.looser.length ? "Codex kept " + access.looser.join(" and ") + ", looser than chosen for this session, so nothing was run. Choose what Codex kept, or open a new session." : null;
    if (!access.told && !appServer.accessUntold) {
      appServer.accessUntold = true;
      console.warn("[yoke/codex] this Codex does not tell the sandbox and approval policy of a thread");
    }
    return result;
  }

  // --- Main query loop ---
  async function runQueryLoop(initialMessage, initialInitiator, initialMessageId, initialImagePaths) {
    var currentImagePaths = initialImagePaths || [];
    // Who started the turn being sent, per turn (turn-initiator.js).
    var currentInitiator = initialInitiator;
    var currentMessageId = initialMessageId;
    // Prepend system prompt (project instructions from YOKE layer) to first message.
    // initialMessage may be a string (text-only) or an array of content items
    // (e.g. [{ type: "text", text: "..." }, ...] when images/attachments are present).
    // Naive string concatenation on an array coerces it via toString(), producing
    // "[object Object]" inside the prompt, so we must branch on the shape.
    var currentMessage;
    if (!systemPrompt) {
      currentMessage = initialMessage;
    } else if (typeof initialMessage === "string") {
      currentMessage = systemPrompt + "\n\n" + initialMessage;
    } else if (Array.isArray(initialMessage)) {
      // Prepend systemPrompt to the first text item; if none exists, insert one.
      var cloned = initialMessage.slice();
      var injected = false;
      for (var i = 0; i < cloned.length; i++) {
        if (cloned[i] && cloned[i].type === "text") {
          cloned[i] = {
            type: "text",
            text: systemPrompt + "\n\n" + (cloned[i].text || ""),
          };
          injected = true;
          break;
        }
      }
      if (!injected) {
        cloned.unshift({ type: "text", text: systemPrompt });
      }
      currentMessage = cloned;
    } else {
      currentMessage = initialMessage;
    }

    // Register with the multiplexed event handler so concurrent queries on the
    // same app-server instance don't clobber each other's handler.  Start with
    // threadId=null (receives all events) and narrow to the specific thread once
    // we know it, so events that arrive before thread/started are not dropped.
    var _handlerEntry = state.handlerEntry = appServer.addEventHandler(handleServerEvent, null);
    // What the app-server said before this query was listening, and its limits.
    var deliverServerNotices = queryOpts.serverNotices ? queryOpts.serverNotices.forSession() : null;

    try {
      await openThread(queryOpts.resumeSessionId);

      // The thread is known now: what was held for it is handled in the order it
      // arrived, the rest is dropped. An answer that names no thread leaves
      // nothing to match, so what names one stays ignored.
      var held = (state.ownThreadId && state.heldByThread[state.ownThreadId]) || [];
      state.heldByThread = null;
      held.forEach(handleServerEvent);

      if (deliverServerNotices) {
        deliverServerNotices(function(events) {
          if (iteratorDone) return false;
          events.forEach(pushEvent);
          return true;
        });
      }

      while (!isCancelled()) {
        // Chat waits for a running ! command, and for the turn of one the
        // watchdog gave up on, to end, as it queues behind one natively: a turn
        // started now would be the first to start after the command's request and
        // could be taken for the command's own.
        await userShellRunner.whenIdle();
        if (isCancelled()) break;
        // Reset per-turn state
        state.turnStarted = false;
        // Named on the turn_start event so the console can publish which turn
        // this message started.
        state.currentMessageId = currentMessageId || null;
        state.textBlocks = {};
        state.textLengths = {};
        state.thinkingBlocks = {};
        state.thinkingLengths = {};
        state.toolBlocks = {};
        state.commandInputs = {};
        state.planTexts = {};
        state.searchInputs = {};

        var input;
        if (typeof currentMessage === "string") {
          input = [{ type: "text", text: currentMessage }];
        } else {
          input = currentMessage;
        }

        // Detect $<skill-name> references (Claude skills) and inject skill input items.
        //
        // lr-4a13c3 — this path previously appended matched skills straight
        // onto the turn/start RPC input with no approval step at all: skill
        // files carry arbitrary instructions, so injecting one unprompted is
        // equivalent to injecting arbitrary agent instructions with zero
        // operator sign-off. Every other Codex approval surface in this file
        // (command execution, file change, MCP elicitation — see the
        // item/*/requestApproval and mcpServer/elicitation/request branches
        // above) already routes through canUseTool; this brings $skill-name
        // into the same gate using the same vendor-neutral "Skill" tool name
        // + { skill: <name> } input shape the Claude Skill tool uses
        // (lib/utils.js permissionGrantKey), so a Codex skill grant behaves
        // identically to a Claude one — same key shape, same per-skill
        // session-grant semantics, same persistence round-trip.
        //
        // lr-f969dc — at the time this gate was added, the three older sites
        // above still fell back to auto-accept when no canUseTool callback
        // was wired (e.g. warmup/init queries), while this newer site failed
        // closed in the same situation — an inconsistency security review flagged on
        // the lr-4a13c3 PR. All four sites now fail closed identically.
        // In os-users mode they are read as the person, and only for a message
        // that names one.
        var availableSkills = Object.create(null);
        if (!queryOpts.person) {
          availableSkills = discoverSkillFiles(queryOpts.cwd, queryOpts.homeOverride);
        } else if (input.some(function(item) { return item.type === "text" && SKILL_REF_RE.test(item.text); })) {
          availableSkills = await discoverSkillFilesAs(queryOpts.person, queryOpts.cwd);
        }
        var skillItemsToInject = [];
        var candidateSkills = [];
        var seenSkillNames = Object.create(null);
        for (var ii = 0; ii < input.length; ii++) {
          if (input[ii].type === "text" && input[ii].text) {
            var parsed = parseSkillRefs(input[ii].text, availableSkills);
            for (var si = 0; si < parsed.skills.length; si++) {
              if (!seenSkillNames[parsed.skills[si].name]) {
                seenSkillNames[parsed.skills[si].name] = true;
                candidateSkills.push(parsed.skills[si]);
              }
            }
          }
        }
        if (candidateSkills.length > 0) {
          if (state.toolPolicy === "allow-all") {
            skillItemsToInject = candidateSkills.map(function(s) { return { type: "skill", name: s.name, path: s.path }; });
          } else if (canUseTool) {
            for (var ci = 0; ci < candidateSkills.length; ci++) {
              var candidate = candidateSkills[ci];
              var decision;
              try {
                decision = await canUseTool("Skill", { skill: candidate.name }, {});
              } catch (err) {
                console.error("[yoke/codex] Skill canUseTool error:", err.message);
                decision = null;
              }
              if (decision === true || (decision && decision.behavior === "allow")) {
                skillItemsToInject.push({ type: "skill", name: candidate.name, path: candidate.path });
              } else {
                console.log("[yoke/codex] Skill denied, not injected:", candidate.name);
              }
            }
          } else {
            // No approval callback wired (e.g. warmup/init queries) — fail
            // closed rather than silently injecting ungated instructions.
            console.log("[yoke/codex] no canUseTool wired, skipping skill injection:", candidateSkills.map(function(s) { return s.name; }).join(", "));
          }
        }
        if (skillItemsToInject.length > 0) {
          console.log("[yoke/codex] injecting skills:", skillItemsToInject.map(function(s) { return s.name; }).join(", "));
          input = input.concat(skillItemsToInject);
        }

        var turnParams = {
          input: input,
          model: state.model,
        };
        if (state.modelReasoningEffort) {
          turnParams.effort = state.modelReasoningEffort;
        }
        // Codex tells an automated turn from a typed one by this field alone,
        // and only a Codex that has it is sent it.
        var turnTrigger = features.turnTrigger ? codexProtocol.turnTriggerFor(currentInitiator) : null;
        if (turnTrigger) turnParams.turnTrigger = turnTrigger;
        // A change made up to here, while a question above was open included,
        // holds for this turn.
        for (;;) {
          await userShellRunner.whenIdle();
          if (isCancelled() || JSON.stringify(wanted()) === JSON.stringify(state.sent)) break;
          await openThread(state.unused ? null : state.threadId).catch(function(e) { state.sent = wanted(); state.refused = e.message; });
        }
        // An abort while the input was prepared starts no turn.
        if (isCancelled()) break;
        var turn = state.turn = { id: null, wanted: false, sent: false, over: false };
        var turnPromise = new Promise(function(resolve) { turnResolve = resolve; });
        turnParams.threadId = state.threadId;
        if (!state.refused) {
          state.unused = false;
          var started = await appServer.send("turn/start", turnParams, 60000);
          learnTurnId(turn, started && started.turn && started.turn.id);
        } else {
          // Each message gets its own word, and the next one asks Codex anew.
          pushEvent(codexEvents.failedTurnResult(state.refused, state.unused ? null : state.threadId));
          state.sent = null;
          state.busy = messageQueue.length > 0;
          turnResolve();
          turnOver();
        }

        // Wait for turn to complete
        await turnPromise;
        turn.over = true;

        // lr-de04 — the app-server has finished reading any localImage temp
        // files for this turn (whether it completed or failed), so they can
        // be removed now rather than lingering until process exit.
        codexLocalImage.removeTempImages(currentImagePaths);
        releaseSteerImages();
        currentImagePaths = [];

        if (isCancelled()) break;

        // Wait for next message (multi-turn)
        var nextMsg = await waitForMessage();
        if (nextMsg === null) break;
        state.busy = true;
        currentMessage = nextMsg.input;
        currentInitiator = nextMsg.initiator;
        currentMessageId = nextMsg.messageId;
        currentImagePaths = nextMsg.imagePaths || [];
      }
    } catch (e) {
      // Suppress AbortError when the user stopped the query.
      if (!isCancelled() && e.name !== "AbortError") {
        console.error("[yoke/codex] runQueryLoop error:", e.message || e);
        console.error("[yoke/codex] stack:", e.stack || "(no stack)");
        pushEvent(codexEvents.failedTurnResult(e.message || String(e), state.threadId));
      }
    } finally {
      // Always deregister this query's handler so it doesn't receive stale events
      // from a future query on the same app-server thread ID. An interrupt held
      // for a command whose turn has not started is waited for first.
      var held = userShellRunner.heldInterrupt();
      if (held) held.then(function() { appServer.removeEventHandler(_handlerEntry); });
      else appServer.removeEventHandler(_handlerEntry);
      // Files of a turn that never reached the cleanup above (abort or error
      // mid-turn), of messages still queued that will never run, and of
      // steers still held for a turn that never ended.
      codexLocalImage.removeTempImages(currentImagePaths);
      releaseSteerImages();
      currentImagePaths = [];
      while (messageQueue.length > 0) {
        codexLocalImage.removeTempImages(messageQueue.shift().imagePaths || []);
      }
    }

    state.done = true;
    endIterator();
  }

  // Turn input for one message: plain text, or localImage items plus the text.
  // An image that cannot be written is reported, never dropped silently.
  // Returns { input, imagePaths }: the temp files travel with the input that
  // references them, so each turn cleans only its own.
  function buildTurnInput(text, images) {
    var input;
    var imagePaths = [];
    if (images && images.length > 0) {
      input = [];
      var failedCount = 0;
      for (var i = 0; i < images.length; i++) {
        var img = images[i];
        var imgPath = codexLocalImage.writeTempImage(img.mediaType, img.data);
        if (imgPath) {
          imagePaths.push(imgPath);
          input.push({ type: "localImage", path: imgPath });
        } else {
          failedCount++;
        }
      }
      if (failedCount > 0) {
        // Acceptance criterion (lr-de04): an image must never be dropped
        // silently. The message still goes, so this is a diagnostic, not the
        // end of a turn.
        pushEvent(codexEvents.diagnostic("error", failedCount === 1
          ? "1 image could not be sent to Codex (failed to write temp file) and was not included in this message."
          : failedCount + " images could not be sent to Codex (failed to write temp file) and were not included in this message."));
      }
      input.push({ type: "text", text: text || "" });
    } else {
      input = text || "";
    }
    return { input: input, imagePaths: imagePaths };
  }

  var handle = {
    [Symbol.asyncIterator]: function() {
      return {
        next: function() {
          if (eventBuffer.length > 0) {
            return Promise.resolve({ value: eventBuffer.shift(), done: false });
          }
          if (iteratorDone) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise(function(resolve) { eventWaiting = resolve; });
        },
      };
    },

    pushMessage: function(text, images, initiator, messageId) {
      var built = buildTurnInput(text, images);

      if (!state.loopStarted) {
        state.loopStarted = true;
        state.busy = true;
        runQueryLoop(built.input, initiator, messageId, built.imagePaths);
      } else {
        pushMessageToQueue({ input: built.input, imagePaths: built.imagePaths, initiator: initiator, messageId: messageId });
      }
    },

    // Delivers a message into the turn that is running (turn/steer). Resolves
    // { steered: true } when the app-server took it. When no turn is running, or
    // the turn ended before the steer landed (expectedTurnId no longer matches,
    // or any other refusal), the message goes to the queue for the next turn and
    // resolves { steered: false, reason }: it is never dropped. A transport
    // failure (timeout, dead process) is different: the server may have taken the
    // message, so it is NOT queued again (that could run a second turn); it
    // resolves { steered: false, reason: "unconfirmed" } and the caller tells the
    // user.
    steerMessage: function(text, images, initiator, messageId) {
      var turnId = state.activeTurnId;
      if (!state.loopStarted || !turnId || !state.threadId) {
        handle.pushMessage(text, images, initiator, messageId);
        return Promise.resolve({ steered: false, reason: "no-running-turn" });
      }
      // Built once: a refused steer queues this same prepared input, so temp
      // image files are written a single time and none is dropped on the retry.
      var built = buildTurnInput(text, images);
      var prepared = built.input;
      var input = typeof prepared === "string" ? [{ type: "text", text: prepared }] : prepared;
      var params = { threadId: state.threadId, expectedTurnId: turnId, input: input };
      if (typeof messageId === "string" && messageId) params.clientUserMessageId = messageId;
      // The response can arrive after the target turn (or the loop) has ended and
      // its cleanup has run; holdSteerImages removes the files itself then.
      return appServer.send("turn/steer", params, 10000).then(function() {
        holdSteerImages(turnId, built.imagePaths);
        return { steered: true };
      }, function(err) {
        if (!err || typeof err.rpcCode !== "number") {
          console.warn("[yoke/codex] turn/steer outcome unknown, not queueing again: " + (err && err.message || err));
          holdSteerImages(turnId, built.imagePaths);
          return { steered: false, reason: "unconfirmed" };
        }
        console.warn("[yoke/codex] turn/steer refused, queueing for the next turn: " + (err && err.message || err));
        pushMessageToQueue({ input: prepared, imagePaths: built.imagePaths, initiator: initiator, messageId: messageId });
        return { steered: false, reason: "turn-ended" };
      });
    },

    setModel: function(model) {
      // lr-79ee — genuinely live: turn/start (see runQueryLoop above) sends
      // state.model on every turn, so this takes effect starting with the
      // next turn on the current thread. No thread recreation needed.
      if (model) state.model = model;
      return Promise.resolve();
    },

    setEffort: function(effort) {
      // lr-79ee — same live mechanism as setModel: state.modelReasoningEffort
      // is read by turn/start on every turn.
      state.modelReasoningEffort = effort || null;
      return Promise.resolve();
    },

    setAccess: function(values) {
      state.chosen = values;
      return Promise.resolve();
    },

    setToolPolicy: function(policy) {
      // lr-f7a4 — the app-server's approvalPolicy is fixed at thread
      // creation (no known live-update RPC), but every approval
      // notification is resolved here in JS via canUseTool, so mutating
      // state.toolPolicy genuinely changes behavior for the next approval
      // request on this thread (see isAllowAll() in handleServerEvent).
      state.toolPolicy = policy || null;
      return Promise.resolve();
    },

    stopTask: function(taskId) {
      // Codex doesn't expose sub-task stopping
      return Promise.resolve();
    },

    getContextUsage: function() {
      // lr-3af675 / lr-872f94: Codex's app-server has no equivalent of
      // Claude's rich context-usage API (categories/totalTokens/maxTokens
      // breakdown) — state.lastUsage is a flat turn-usage object
      // (input_tokens etc), not that shape. Returning it here used to make
      // the frontend's richContextUsage truthiness check pass, rendering a
      // confident "0 / 200K · 0%" popover built from data that was never a
      // context-window measurement at all. Returning null keeps the
      // frontend on its per-turn 'result' event fallback instead, which is
      // honest and (as of lr-872f94) now carries a real vendor context
      // window via modelUsage[model].contextWindow, sourced from
      // ThreadTokenUsage.modelContextWindow (thread/tokenUsage/updated) —
      // schema-verified there is no turn/started model_context_window field
      // in the installed protocol (codex-cli 0.124.0); that was a research
      // hypothesis, not a real field. See PR body for the schema dump.
      return Promise.resolve(null);
    },

    // Runs a command the person typed, on the thread, through the app-server's
    // thread/shellCommand with the console's timeout. thread/shellCommand runs
    // where the thread runs and takes no directory, so a command asked for in
    // any other directory is refused with a result that says why; it is never run
    // elsewhere and the directory is never ignored. runOpts.signal interrupts it.
    // Resolves with the result (YOKE interface 0.6.0); rejects when the
    // app-server refuses the request.
    runUserShellCommand: function(command, cwd, timeoutMs, maxOutputBytes, runOpts) {
      var signal = runOpts && runOpts.signal;
      var elsewhere = cwd && (!queryOpts.cwd || path.resolve(cwd) !== path.resolve(queryOpts.cwd));
      if (elsewhere) return Promise.resolve(refusedResult(OTHER_DIRECTORY));
      var run = userShellRunner.run(command, timeoutMs, maxOutputBytes, signal);
      state.unused = false;
      userShellRunner.whenIdle().then(turnOver);
      return run;
    },

    // Stop. A turn that was asked for ends when Codex has taken the stop or the
    // turn or the process has ended; with none, the stream ends at once. Called
    // again, it asks Codex again.
    abort: function() {
      console.log("[yoke/codex] handle.abort() called, threadId=" + state.threadId + " already aborted=" + state.aborted);
      userShellRunner.interruptRunning();
      if (state.done) return;
      // The turn asked for, else one Codex started by itself.
      if (!(state.turn && !state.turn.over) && state.activeTurnId) state.turn = { id: state.activeTurnId, wanted: false, sent: false, over: false };
      var turn = state.turn && !state.turn.over ? state.turn : null;
      state.aborted = true;
      if (turn && !iteratorDone) {
        state.stopUntaken = true;
        declineOpenApprovals();
        interruptTurn(turn);
        return;
      }
      if (turn) interruptTurn(turn);
      finish();
    },

    // Ends the query at once, asking Codex to stop without waiting for it.
    end: function() {
      userShellRunner.interruptRunning();
      state.aborted = true;
      if (state.turn && !state.turn.over) interruptTurn(state.turn);
      finish();
    },

    // The process is about to be ended, or has ended by itself.
    processEnding: function() { state.processEnding = true; },

    processEnded: function() {
      if (iteratorDone) return;
      state.processEnding = true;
      if (state.busy || state.activeTurnId) pushEvent(codexEvents.failedTurnResult(PROCESS_ENDED, state.threadId));
      finish();
    },

    // Whether ending the process would cut a turn nobody stopped. A query that
    // has had no message yet counts: its first one is on the way.
    holdsProcess: function() { return !state.aborted && (underWay() || !state.loopStarted); },

    // False when a message handed over now would not be run by this query. Asked
    // before each one, so a process due to end does so first.
    acceptsMessages: function() {
      if (queryOpts.beforeMessage) queryOpts.beforeMessage();
      return !state.aborted && !state.processEnding;
    },

    stopPending: stopPending,

    stopUntaken: function() { return state.stopUntaken; },

    close: function() {
      userShellRunner.interruptRunning();
      // A stopped turn that has not ended keeps its stream.
      if (stopPending()) return;
      messageQueueEnded = true;
      if (messageWaiting) {
        var resolve = messageWaiting;
        messageWaiting = null;
        resolve(null);
      }
      endIterator();
    },

    endInput: function() {
      messageQueueEnded = true;
      if (messageWaiting) {
        var resolve = messageWaiting;
        messageWaiting = null;
        resolve(null);
      }
    },
  };

  // Listen for external abort (sdk-bridge's stopTask calls session.abortController.abort())
  if (abortController && abortController.signal) {
    abortController.signal.addEventListener("abort", function() {
      if (!state.aborted) handle.abort();
    }, { once: true });
  }
  // The abort signal fires once; a later stop asks through this.
  handle.requestStop = handle.abort;
  if (typeof appServer.onExit === "function") stopWatchingExit = appServer.onExit(handle.processEnded);

  return handle;
}

// --- Model enrichment ---
// Curated model descriptors for Codex/OpenAI models. These are used as the
// authoritative list after init because the Codex app-server does not expose a
// models/list endpoint. Update this table when OpenAI releases new models.
//
// supportsEffort: whether the model accepts an effort/reasoning-effort parameter
// supportedEffortLevels: ordered list of valid effort values for the model
// supportsThinking: whether extended thinking UI should be shown (Codex uses effort
//   as its equivalent of thinking depth; the thinking toggle itself is Claude-only)

var CODEX_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
var CODEX_EFFORT_LEVELS_STANDARD = ["low", "medium", "high"]; // models without xhigh/minimal

// Documented last-resort fallback, used only when the live "model/list" RPC
// fails or returns nothing (see catch block below): it feeds the model picker so
// a session can still start, is never merged into a live list, and is never
// reported to the vendor catalog, so the Team view does not group by it. This
// static list carries no "upgrade"
// signal from the app-server, so isLatest defaults true for every entry —
// nothing is hidden behind the older-models disclosure when we have no basis
// to tier it (lr-e03635: absence of signal must never manifest as a hidden
// model).
var FALLBACK_DEFAULT_MODEL = "gpt-5.5";

var CODEX_DEFAULT_MODELS = [
  {
    value: "gpt-5.5",
    displayName: "GPT-5.5",
    supportsEffort: true,
    supportedEffortLevels: CODEX_EFFORT_LEVELS,
    supportsThinking: false,
    isLatest: true,
  },
  {
    value: "gpt-5.4",
    displayName: "GPT-5.4",
    supportsEffort: true,
    supportedEffortLevels: CODEX_EFFORT_LEVELS,
    supportsThinking: false,
    isLatest: true,
  },
  {
    value: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    supportsEffort: true,
    supportedEffortLevels: CODEX_EFFORT_LEVELS_STANDARD,
    supportsThinking: false,
    isLatest: true,
  },
  {
    value: "gpt-5.3-codex",
    displayName: "GPT-5.3 Codex",
    supportsEffort: true,
    supportedEffortLevels: CODEX_EFFORT_LEVELS,
    supportsThinking: false,
    isLatest: true,
  },
  {
    value: "gpt-5.3-codex-spark",
    displayName: "GPT-5.3 Codex Spark",
    supportsEffort: true,
    supportedEffortLevels: CODEX_EFFORT_LEVELS_STANDARD,
    supportsThinking: false,
    isLatest: true,
  },
  {
    value: "gpt-5.2",
    displayName: "GPT-5.2",
    supportsEffort: true,
    supportedEffortLevels: CODEX_EFFORT_LEVELS,
    supportsThinking: false,
    isLatest: true,
  },
];

// --- Running version ---

// Config objects merged key by key; where both name a leaf, the later one wins.
function mergeConfig(base, over) {
  var out = Object.assign({}, base);
  Object.keys(over || {}).forEach(function(key) {
    var a = out[key];
    var b = over[key];
    var plain = function(v) { return v && typeof v === "object" && !Array.isArray(v); };
    out[key] = plain(a) && plain(b) ? mergeConfig(a, b) : b;
  });
  return out;
}

// The version of the Codex that is running: what the app-server's userAgent
// reports, else what the binary reported when it was resolved. initialize has
// no version field of its own, so a userAgent that cannot be read is no reason
// to refuse a server whose binary reported one.
// Whether the running app-server has turn/steer, found by calling it with ids
// that name nothing. A server that has the method answers with a refusal about
// the thread; one that lacks it answers with JSON-RPC -32601. Any other
// outcome (a timeout, a dead process) proves nothing, so steering stays off.
async function probeTurnSteer(server) {
  try {
    await server.send("turn/steer", {
      threadId: "00000000-0000-0000-0000-000000000000",
      expectedTurnId: "probe",
      input: [{ type: "text", text: "" }],
    }, 8000);
    return true;
  } catch (e) {
    // Only a structured JSON-RPC refusal proves the server parsed the call:
    // -32601 is "method not found", any other code is a refusal of this call.
    if (!e || typeof e.rpcCode !== "number") return false;
    return e.rpcCode !== -32601;
  }
}

function settleRunningVersion(binaryVersion, initializeResult) {
  var reported = codexVersion.versionFromUserAgent(initializeResult && initializeResult.userAgent);
  var binary = codexVersion.parseVersion(typeof binaryVersion === "string" ? binaryVersion : "");
  if (reported && binary && codexVersion.compareVersions(reported, binary) !== 0) {
    console.warn("[codex] the app-server reports " + reported.text + " but the binary reported " + binary.text + "; using the app-server's");
  }
  return reported || binary || null;
}

// thread/list: one page is up to LIST_PAGE_SIZE threads and at most LIST_PAGE_CAP
// pages are read for one listing. appServer is the source kind of the threads the
// console starts itself; the others are what an operator starts elsewhere.
var LIST_PAGE_SIZE = 100;
var LIST_PAGE_CAP = 20;
var LIST_SOURCE_KINDS = ["cli", "vscode", "exec", "appServer"];

// --- Adapter factory ---

function createCodexAdapter(opts) {
  // Under per-user OS isolation every app-server belongs to exactly one mapped
  // Linux account: it is started through the shared as-account helper
  // (os-users.js asUser) with that account's uid, gid, groups, HOME and
  // environment, is keyed by the account below, and is never shared with
  // another account or started as the daemon's.
  var _osUsers = !!(opts && opts.osUsers);
  var _cwd = (opts && opts.cwd) || process.cwd();
  var _slug = (opts && opts.slug) || "";
  var _defaultInitOpts = Object.assign({}, opts || {});
  // The names of the host servers switched on for this project. Without it no
  // host server is handed to Codex.
  var _getEnabledMcpServers = (opts && opts.getEnabledMcpServers) || null;
  // One app-server per effective environment. Everything that depends on the
  // environment (the process, its model list and default model, the threads it
  // holds, its init) lives on the instance, so an operation is served only by
  // the server started with the environment the caller names, and one user's
  // variables (an endpoint, a credential) or endpoint models never reach
  // another user's turn. Keyed by a digest of that environment (never logged,
  // values are secrets); "" is the daemon's own environment with nothing added.
  var _instances = new Map();
  var _shutdownPromise = null;
  var _shuttingDown = false; // shutdown() of the whole adapter is running
  // Servers started from a Codex binary that has since changed: no longer
  // handed out, kept until the turns still on them finish.
  var _stale = new Set();
  var _binaryProbe = (opts && opts.binaryProbe) || codexBinary.probe;

  function createInstance(fingerprint) {
    return {
      fingerprint: fingerprint,
      // The binary this server was started from: { path, version, fileId }.
      binary: null,
      appServer: null,
      initPromise: null,
      retirePromise: null,
      refCount: 0,
      // The threads this process has loaded: no other process can resume them.
      threads: new Set(),
      lastActiveAt: Date.now(),
      activeQueries: [],
      models: [],
      // The server's startup warnings and usage limits (codex-events.js).
      serverNotices: null,
      // Fallback-only (lr-d91ecf): the value before init() reads the live
      // model/list RPC; overwritten as soon as that succeeds.
      defaultModel: FALLBACK_DEFAULT_MODEL,
      // What the running Codex accepts (codex-protocol.js), and which version
      // that is; both are settled when the server has started.
      features: codexProtocol.protocolFeatures(null),
      version: null,
      // How to start the console's tool bridge for a conversation, or null
      // when this adapter has none ({ command, args }).
      toolBridge: null,
      // The host servers this process was started with, as text to compare.
      hostServers: null,
    };
  }

  // The config of the host's servers switched on for the project, which Codex
  // runs itself.
  function hostServerConfig() {
    var config = {};
    if (!_getEnabledMcpServers) return config;
    try {
      var servers = require("../../mcp-local").readEnabledServers(_getEnabledMcpServers(), _osUsers);
      Object.keys(servers).forEach(function (name) {
        var server = servers[name];
        if (!server.command) return;
        config[name] = { command: server.command, args: server.args || [] };
        if (server.env && Object.keys(server.env).length > 0) config[name].env = server.env;
      });
    } catch (e) {
      console.error("[codex] Failed to read local MCP config:", e.message);
    }
    return config;
  }

  // A process keeps the servers it was started with, so one whose set is no
  // longer the project's is replaced.
  function hostServersChanged(inst) {
    return inst.hostServers !== null && inst.hostServers !== JSON.stringify(hostServerConfig());
  }

  // The environment the app-server process is started with, or undefined when
  // it is to inherit the daemon's own: the daemon's environment with the
  // Settings variables laid over it, then the adapter options' credentials.
  // Under os-users the overlay is laid over nothing: the account's own minimal
  // environment (os-users.js asUser) is the base, never the daemon's.
  function serverEnvFor(effectiveOpts) {
    var env;
    if (runtimeEnv.hasOverlay(effectiveOpts.runtimeEnv)) {
      env = runtimeEnv.composeRuntimeEnv(_osUsers ? {} : process.env, effectiveOpts.runtimeEnv);
    }
    var co = effectiveOpts.adapterOptions && effectiveOpts.adapterOptions.CODEX;
    if (co && co.apiKey) env = Object.assign({}, env || {}, { OPENAI_API_KEY: co.apiKey });
    if (co && co.baseUrl) env = Object.assign({}, env || {}, { OPENAI_BASE_URL: co.baseUrl });
    return env;
  }

  // The Linux account an operation is for, named by the caller itself or by the
  // Codex options the session carries.
  function linuxUserOf(effectiveOpts) {
    var co = effectiveOpts.adapterOptions && effectiveOpts.adapterOptions.CODEX;
    return effectiveOpts.linuxUser || (co && co.linuxUser) || null;
  }

  function fingerprintOf(serverEnv, linuxUser) {
    var envPart = serverEnv ? runtimeEnv.envSignature(serverEnv) : "";
    return _osUsers ? envPart + "\0account:" + linuxUser : envPart;
  }

  // The one lookup of the server an operation runs on, used by init, queries,
  // model lists, titles, forks and rollbacks. The caller always states its
  // environment: runtimeEnv is the settings overlay, or null for none (the
  // daemon's own environment). Absent is an error, never a guess at another
  // caller's environment.
  function fingerprintFor(callerOpts, operation) {
    if (!callerOpts || callerOpts.runtimeEnv === undefined) {
      throw new Error("[yoke/codex] " + operation + " needs runtimeEnv (null when no settings apply)");
    }
    var effective = Object.assign({}, _defaultInitOpts, callerOpts);
    var linuxUser = linuxUserOf(effective);
    // No account, no server: one that is not for a named account would run as
    // the daemon's.
    if (_osUsers && !linuxUser) {
      throw codexError("CODEX_OS_USER_REQUIRED", "Codex needs a Linux account in os-users mode (" + operation + "), so nothing was started");
    }
    return fingerprintOf(serverEnvFor(effective), linuxUser);
  }

  function updateLastActiveAt(inst) {
    inst.lastActiveAt = Date.now();
  }

  function registerActiveQuery(inst, entry) {
    inst.activeQueries.push(entry);
  }

  function removeActiveQuery(inst, entry) {
    var next = [];
    for (var i = 0; i < inst.activeQueries.length; i++) {
      if (inst.activeQueries[i] !== entry) next.push(inst.activeQueries[i]);
    }
    inst.activeQueries = next;
  }

  function decrementRefCount(inst) {
    if (inst.refCount > 0) {
      inst.refCount--;
    } else {
      console.error("[yoke/codex] refCount negative, bug!");
      inst.refCount = 0;
    }
    updateLastActiveAt(inst);
    if (inst.refCount === 0 && _stale.has(inst)) retireStale(inst);
  }

  function describeBinary(binary) {
    return binary.path + " (version " + (binary.version || "unknown") + ", file " + binary.fileId + ")";
  }

  // The binary the lookup finds now, or null when it cannot be told. Looks at
  // files only; Codex is run (for its version) just when the file at the path
  // is not the one the server started from.
  function changedBinary(inst) {
    var was = inst.binary;
    if (!was || !was.path) return null;
    var nowPath = _binaryProbe.locate();
    if (!nowPath) return null;
    var nowFileId = _binaryProbe.fileId(nowPath);
    if (nowPath === was.path && nowFileId === was.fileId) return null;

    var resolved;
    try {
      resolved = _binaryProbe.resolve();
    } catch (e) {
      // Mid-upgrade the binary may not answer; keep serving and look again next time.
      console.warn("[codex] the codex binary changed but could not be read yet:", e && e.message || e);
      return null;
    }
    if (!resolved) return null;
    if (nowPath === was.path && resolved.version === was.version) {
      // Same version at the same path (a touched file): remember the new file identity.
      was.fileId = nowFileId;
      return null;
    }
    return { path: nowPath, version: resolved.version, fileId: nowFileId };
  }

  function retireStale(inst) {
    // After the current tick, so a caller that was just handed this server has
    // taken its count first.
    setImmediate(function() {
      if (inst.refCount > 0 || inst.retirePromise) return;
      retireInstance(inst, false).then(null, function(err) {
        console.error("[yoke/codex] Retiring a stale app-server failed:", err && err.message || err);
      }).then(function() { _stale.delete(inst); });
    });
  }

  // Takes a server started from a binary that has changed out of use. Its
  // running turns finish on it; it is retired, never forced, once none is left.
  function markStale(inst, now) {
    console.log("[yoke/codex] retiring app-server: codex binary changed from " + describeBinary(inst.binary) + " to " + describeBinary(now));
    takeOutOfUse(inst);
  }

  function takeOutOfUse(inst) {
    if (_instances.get(inst.fingerprint) === inst) _instances.delete(inst.fingerprint);
    _stale.add(inst);
    if (inst.refCount === 0) retireStale(inst);
  }

  // A stop Codex did not take: the process is ended, once that cuts no turn
  // nobody stopped. Returns whether it is being ended now.
  function stopRefused(inst) {
    if (!inst.ending) {
      console.warn("[yoke/codex] a turn could not be stopped; the app-server is ended once no other turn is under way");
      takeOutOfUse(inst);
      inst.ending = true;
    }
    endIfQuiet(inst);
    return !!inst.retirePromise;
  }

  function endIfQuiet(inst) {
    if (!inst.ending || inst.retirePromise || _shuttingDown) return;
    if (inst.activeQueries.some(function(entry) { return entry.handle && entry.handle.holdsProcess(); })) return;
    retireInstance(inst, false).then(null, function(err) {
      console.error("[yoke/codex] Ending an app-server failed:", err && err.message || err);
    }).then(function() { _stale.delete(inst); });
  }

  // A process whose host servers are no longer the project's ends as a refused
  // stop does: once no turn is under way on it. A thread operation counts as one.
  function endIfOutdated(inst) {
    if (inst.retirePromise || !hostServersChanged(inst)) return;
    takeOutOfUse(inst);
    inst.ending = inst.ending || inst.refCount <= inst.activeQueries.length;
    endIfQuiet(inst);
  }

  function isStarted(inst) {
    return !!(inst && inst.appServer && inst.appServer.started);
  }

  // Build the enriched slash_commands array from skill names and workflow discovery.
  // Returns {name, desc, type}[] with skills first (type:'skill'), then workflows
  // (type:'workflow'), deduplicated by name. This mirrors the enrichment done in
  // sdk-message-processor for the Claude adapter path.
  // homeOverride: session owner's home, see discoverSkillFiles doc comment.
  function buildEnrichedSlashCommands(skillNames, cwd, homeOverride) {
    var effectiveCwd = cwd || _cwd;
    var seen = Object.create(null);
    var combined = [];

    // Skills: enrich with descriptions from SKILL.md where available
    var fsSkillsMeta;
    try {
      fsSkillsMeta = discoverSkillsWithMeta(effectiveCwd, homeOverride, true);
    } catch (e) {
      fsSkillsMeta = [];
    }
    var skillMetaMap = Object.create(null);
    for (var si = 0; si < fsSkillsMeta.length; si++) {
      skillMetaMap[fsSkillsMeta[si].name] = fsSkillsMeta[si];
    }

    var names = skillNames || [];
    for (var ni = 0; ni < names.length; ni++) {
      var name = names[ni];
      if (seen[name]) continue;
      seen[name] = true;
      var meta = skillMetaMap[name];
      combined.push({ name: name, desc: (meta && meta.description) || "", type: "skill" });
    }

    // Workflows: discovered from filesystem, deduplicated against skills by name
    var workflows;
    try {
      workflows = discoverWorkflows(effectiveCwd);
    } catch (e) {
      workflows = [];
    }
    for (var wi = 0; wi < workflows.length; wi++) {
      var wf = workflows[wi];
      if (seen[wf.name]) continue;
      seen[wf.name] = true;
      combined.push({ name: wf.name, desc: wf.description || "", type: "workflow" });
    }

    return combined;
  }

  function buildReadyResponse(inst, skillNames, cwd, homeOverride) {
    return {
      models: inst.models.slice(),
      defaultModel: inst.defaultModel,
      skills: skillNames || [],
      // Only a warmup shows this list, and os-users mode reads none for it.
      slashCommands: _osUsers ? [] : buildEnrichedSlashCommands(skillNames, cwd, homeOverride),
      fastModeState: null,
      capabilities: Object.assign(codexCapabilities(), { steering: inst.steer === true }),
    };
  }

  function dropInstance(inst) {
    if (_instances.get(inst.fingerprint) === inst) _instances.delete(inst.fingerprint);
    inst.appServer = null;
    inst.threads = new Set();
    inst.initPromise = null;
    inst.refCount = 0;
    inst.activeQueries = [];
    inst.models = [];
    updateLastActiveAt(inst);
  }

  function waitForRefCount(inst, targetCount, timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 5000);
    return new Promise(function(resolve) {
      function tick() {
        if (inst.refCount <= targetCount) {
          resolve(true);
          return;
        }
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(tick, 50);
      }
      tick();
    });
  }

  function stopAppServer(appServer, deadlineMs) {
    var proc = appServer && appServer.proc ? appServer.proc : null;
    if (!appServer) return Promise.resolve(true);
    try {
      appServer.stop();
    } catch (e) {
      console.error("[yoke/codex] App-server stop error:", e.message || e);
    }
    if (!proc) return Promise.resolve(true);
    var remaining = (typeof deadlineMs === "number") ? Math.max(0, deadlineMs - Date.now()) : 5000;
    return waitForProcessExit(proc, remaining).then(function(exited) {
      if (!exited) {
        try {
          proc.kill("SIGKILL");
        } catch (e) {
          console.error("[yoke/codex] Could not kill the app-server process:", e.message || e);
        }
      }
      return exited;
    });
  }

  // Ends one app-server. force aborts the queries still using it; without it
  // the caller has already established that none is. Resolves once the process
  // is gone and the instance has been dropped.
  function retireInstance(inst, force) {
    if (inst.retirePromise) return inst.retirePromise;

    inst.activeQueries.forEach(function(entry) {
      if (entry.handle) entry.handle.processEnding();
    });

    inst.retirePromise = (async function() {
      var deadline = Date.now() + 5000;

      if (inst.initPromise) {
        await Promise.race([
          inst.initPromise.then(null, function(err) {
            console.error("[yoke/codex] App-server init failed while it was being retired:", err && err.message || err);
            return null;
          }),
          waitMs(Math.max(0, deadline - Date.now())),
        ]);
      }

      if (force && inst.activeQueries.length > 0) {
        var active = inst.activeQueries.slice();
        for (var i = 0; i < active.length; i++) {
          try {
            if (active[i] && active[i].abort) active[i].abort();
          } catch (e) {
            console.error("[yoke/codex] Could not abort a query:", e.message || e);
          }
        }
        await waitForRefCount(inst, 0, Math.max(0, deadline - Date.now()));
      }

      if (inst.appServer) {
        await stopAppServer(inst.appServer, deadline);
      }
      // Whatever is still on it ends with it.
      inst.activeQueries.slice().forEach(function(entry) {
        if (entry.handle) entry.handle.processEnded();
      });

      dropInstance(inst);
      return true;
    })().catch(function(err) {
      dropInstance(inst);
      throw err;
    });

    return inst.retirePromise;
  }

  // Waits for an instance that is being retired, so the caller can start a
  // fresh one. A failed retirement is reported where it was started.
  function afterRetire(inst) {
    return inst.retirePromise.then(null, function(err) {
      console.error("[yoke/codex] Retiring an app-server failed:", err && err.message || err);
    });
  }

  // The adapter-wide shutdown: every instance.
  function beginShutdown(force) {
    if (_shutdownPromise) return _shutdownPromise;

    _shuttingDown = true;

    _shutdownPromise = (async function() {
      try {
        var results = await Promise.allSettled(Array.from(_instances.values()).concat(Array.from(_stale)).map(function(inst) {
          return retireInstance(inst, force);
        }));
        var failed = results.filter(function(r) { return r.status === "rejected"; })[0];
        if (failed) throw failed.reason;
        return true;
      } finally {
        _shuttingDown = false;
        _shutdownPromise = null;
      }
    })();

    return _shutdownPromise;
  }

  // The started, initialized instance for a fingerprint, starting (or waiting
  // out the retirement of) one when there is none. Never hands back a server
  // that was started with a different environment, nor one started from a
  // Codex binary that has since changed.
  async function acquireInstance(queryOpts, fingerprint) {
    for (var attempt = 0; attempt < 3; attempt++) {
      if (_shuttingDown) throw createShutdownError();
      var inst = _instances.get(fingerprint);
      if (inst && inst.retirePromise) {
        await afterRetire(inst);
        continue;
      }
      if (isStarted(inst) && !inst.initPromise) {
        var now = changedBinary(inst);
        if (now) markStale(inst, now);
        // Replaced for a changed set, not a failed attempt at starting one.
        else if (hostServersChanged(inst)) { endIfOutdated(inst); attempt--; }
        else return inst;
        continue;
      }
      await adapter.init(queryOpts);
    }
    throw new Error("[yoke/codex] Adapter not initialized. Call init() first.");
  }

  // The server for a query. A thread stays with the process that has it loaded,
  // one taken out of use included, because Codex refuses to resume it anywhere
  // else; only a process of the same environment and account is used.
  async function instanceFor(queryOpts, fingerprint) {
    var threadId = queryOpts.resumeSessionId;
    var holder = threadId && Array.from(_instances.values()).concat(Array.from(_stale)).find(function(inst) {
      return inst.fingerprint === fingerprint && inst.threads.has(threadId) && (inst.retirePromise || isStarted(inst));
    });
    // One with a turn under way keeps the thread until that turn is over.
    if (holder) endIfOutdated(holder);
    if (holder && !holder.retirePromise) return holder;
    // Being ended: the thread is free once the process has gone.
    if (holder) await afterRetire(holder);
    return acquireInstance(queryOpts, fingerprint);
  }

  function turnIdsOf(thread) {
    if (!thread || !Array.isArray(thread.turns) || thread.turns.length === 0) return null;
    var ids = thread.turns.map(function(t) { return t && t.id ? String(t.id) : null; });
    return ids.every(Boolean) ? ids : null;
  }

  // The turn ids of the NEW thread, oldest first, from the fork response or, when
  // that carries none, a read of the new thread; null when neither names them. The
  // caller re-maps its stored ids onto these, so it never depends on the fork
  // keeping the source thread's ids.
  function forkTurnIds(appServer, forkedThread, newThreadId) {
    var fromFork = turnIdsOf(forkedThread);
    if (fromFork) return Promise.resolve(fromFork);
    return appServer.send("thread/read", { threadId: newThreadId, includeTurns: true }, 30000).then(function(read) {
      return turnIdsOf(read && read.thread);
    }, function(e) {
      console.warn("[yoke/codex] could not read the forked thread's turns: " + (e && e.message ? e.message : e));
      return null;
    });
  }

  // The one place a thread's name is set: a rename and a fork's carried name both
  // go through it.
  function setThreadName(appServer, threadId, name) {
    return appServer.send("thread/name/set", { threadId: threadId, name: name }, 30000);
  }

  // A Codex thread as the row every agent lists a session as (interface.js). The
  // app-server counts time in seconds, the console in milliseconds. A thread's
  // name is the operator's own title; its preview is the first user message.
  function sessionRowOf(thread) {
    var row = {
      sessionId: thread.id,
      summary: thread.name || thread.preview || "",
      firstPrompt: thread.preview || "",
      createdAt: typeof thread.createdAt === "number" ? thread.createdAt * 1000 : null,
      lastModified: typeof thread.updatedAt === "number" ? thread.updatedAt * 1000 : null,
      gitBranch: thread.gitInfo && thread.gitInfo.branch ? thread.gitInfo.branch : null,
    };
    if (thread.name) row.customTitle = thread.name;
    return row;
  }

  // Every page of thread/list for one cwd, following the cursor until the server
  // sends none. The kinds include the one the console's own threads carry
  // (appServer) next to the ones an operator starts in a terminal or an editor;
  // sub-agent threads are never a session of their own. A run of pages past the
  // cap is cut and said so, never looped on.
  async function listThreadRows(appServer, cwd) {
    var rows = [];
    var cursor = null;
    for (var page = 0; page < LIST_PAGE_CAP; page++) {
      var params = { limit: LIST_PAGE_SIZE, sourceKinds: LIST_SOURCE_KINDS, sortKey: "updated_at" };
      if (cwd) params.cwd = cwd;
      if (cursor) params.cursor = cursor;
      var result = await appServer.send("thread/list", params, 30000);
      var data = result && Array.isArray(result.data) ? result.data : [];
      data.forEach(function(thread) { if (thread && thread.id) rows.push(sessionRowOf(thread)); });
      cursor = result && typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
      if (!cursor) return rows;
    }
    console.warn("[yoke/codex] thread/list has more than " + LIST_PAGE_CAP + " pages; the rest are not listed");
    return rows;
  }

  // A fork starts with no name. Reads the source thread's name and sets it on the
  // fork, so the Codex thread list shows the two alike. The name is cosmetic: a
  // failure is logged and the fork stands.
  function carryThreadName(appServer, fromThreadId, toThreadId) {
    return appServer.send("thread/read", { threadId: fromThreadId, includeTurns: false }, 30000).then(function(read) {
      var name = read && read.thread ? read.thread.name : null;
      if (typeof name !== "string" || !name) return null;
      return setThreadName(appServer, toThreadId, name);
    }).then(function() {}, function(e) {
      console.warn("[yoke/codex] could not carry the thread name to the fork: " + (e && e.message ? e.message : e));
    });
  }

  function toolBridgeOf(inst, credential) {
    if (!inst.toolBridge || !credential) return null;
    return Object.assign({ credential: credential }, inst.toolBridge);
  }

  // Runs a thread operation (fork, list, rename, archive, delete) on the server for the environment
  // the caller states, started if it was reaped: the same lookup as every other
  // entry point. A caller that states no environment is refused, and a server
  // that cannot operate on the thread makes the operation throw.
  // The server counts as in use meanwhile, so the idle reclaim leaves it alone.
  async function runOnCallerInstance(callerOpts, operation, run) {
    var wanted = fingerprintFor(callerOpts, operation);
    var inst = await acquireInstance(callerOpts, wanted);
    inst.refCount++;
    try {
      return await run(inst);
    } finally {
      // A server dropped meanwhile has already had its count reset.
      if (inst.refCount > 0) decrementRefCount(inst);
    }
  }

  var adapter = {
    vendor: "codex",

    init: function(initOpts) {
      if (_shuttingDown) {
        return Promise.reject(createShutdownError());
      }

      var fingerprint;
      try {
        fingerprint = fingerprintFor(initOpts, "init");
      } catch (e) {
        return Promise.reject(e);
      }
      var effectiveInitOpts = Object.assign({}, _defaultInitOpts, initOpts);
      var serverEnv = serverEnvFor(effectiveInitOpts);
      var inst = _instances.get(fingerprint);

      if (inst && inst.retirePromise) {
        return afterRetire(inst).then(function() { return adapter.init(initOpts); });
      }

      // Already initialized: this server's own models and default model
      if (isStarted(inst) && !inst.initPromise && inst.models.length > 0) {
        return Promise.resolve(buildReadyResponse(inst, [], _cwd));
      }

      // Deduplicate concurrent init calls
      if (inst && inst.initPromise) return inst.initPromise;

      if (!inst) {
        inst = createInstance(fingerprint);
        _instances.set(fingerprint, inst);
      }

      var initPromise = (async function() {
        var serverOpts = { cwd: _cwd };

        // The app-server is started with the complete environment: the
        // daemon's own with the Settings variables laid over it. Under os-users
        // it is started as the account instead (the account is looked up fresh
        // at every start, so a deleted one is refused), and the variables are
        // laid over the account's own minimal environment.
        if (serverEnv) serverOpts.env = serverEnv;
        if (_osUsers) {
          try {
            serverOpts.osUserInfo = require("../../os-users").resolveOsUserInfo(linuxUserOf(effectiveInitOpts));
          } catch (e) {
            if (e && e.code === "OS_USER_NOT_FOUND") {
              throw codexError("OS_USER_ACCOUNT_GONE", "The Linux account " + linuxUserOf(effectiveInitOpts) + " no longer exists, so nothing was started");
            }
            throw e;
          }
        }

        // Extract adapter options
        var co = null;
        if (effectiveInitOpts && effectiveInitOpts.adapterOptions && effectiveInitOpts.adapterOptions.CODEX) {
          co = effectiveInitOpts.adapterOptions.CODEX;
          if (co.config) serverOpts.config = co.config;
        }

        // Track 1: the host servers switched on for the project go into the
        // Codex config, so Codex manages them natively.
        var mcpServerConfig = hostServerConfig();
        inst.hostServers = JSON.stringify(mcpServerConfig);

        // Track 2: the clay-tools bridge server for in-app and remote MCP
        // tools. Only how to start it is settled here: it is added to each
        // conversation with that session's credential (withToolBridge).
        var bridgePath = require("path").join(__dirname, "..", "mcp-bridge-server.js");
        var clayPort = effectiveInitOpts.clayPort;
        var claySlug = effectiveInitOpts.slug || _slug || "";
        // The daemon serves the bridge only under /p/{slug} on its own port, so
        // without either there is nothing for the bridge to reach.
        if (claySlug && clayPort && require("fs").existsSync(bridgePath)) {
          // The bridge is started as the session's account and read from the
          // console's program files, so that account needs a way to them.
          if (_osUsers) require("./worker-access").prepareWorkerAccess(bridgePath);
          var bridgeArgs = [bridgePath, "--port", String(clayPort), "--slug", claySlug];
          if (effectiveInitOpts.clayTls) bridgeArgs.push("--tls");
          inst.toolBridge = { command: process.execPath, args: bridgeArgs };
        }

        if (Object.keys(mcpServerConfig).length > 0) {
          serverOpts.config = Object.assign({}, serverOpts.config || {}, {
            mcp_servers: mcpServerConfig,
          });
          console.log("[codex] MCP servers configured:", Object.keys(mcpServerConfig).join(", "));
          try {
            var names = Object.keys(mcpServerConfig);
            for (var di = 0; di < names.length; di++) {
              var sc = mcpServerConfig[names[di]];
              console.log("[codex] MCP server '" + names[di] + "': command=" + sc.command + " args=" + JSON.stringify(sc.args));
            }
          } catch (e) {}
        }

        // Spawn and initialize app-server. Constructing it resolves the Codex
        // the user installed, which fixes the version, and the version decides
        // which config keys exist: so the console's own keys are added to the
        // config after the binary is known and before the process starts.
        var startedFrom = _binaryProbe.locate();
        var server = new CodexAppServer(null, serverOpts);
        var binaryVersion = server.resolution && server.resolution.version;
        inst.binary = {
          path: startedFrom,
          version: binaryVersion || null,
          fileId: startedFrom ? _binaryProbe.fileId(startedFrom) : null,
        };
        var spawnFeatures = codexProtocol.protocolFeatures(binaryVersion);
        serverOpts.config = mergeConfig(codexProtocol.sessionConfig(spawnFeatures), serverOpts.config);
        inst.appServer = server;
        inst.threads = new Set();
        await server.start();
        inst.serverNotices = codexEvents.createServerNotices(server);

        var initializeResult = await server.send("initialize", {
          clientInfo: { name: "clagentic-console", title: "Clagentic: Console", version: require("../../../package.json").version },
          capabilities: { experimentalApi: true },
        });
        server.notify("initialized", {});

        var running = settleRunningVersion(binaryVersion, initializeResult);
        if (running && codexVersion.compareVersions(running, codexVersion.MIN_CODEX_VERSION) < 0) {
          await stopAppServer(server, Date.now() + 1000);
          throw codexError("CODEX_TOO_OLD", "Codex " + running.text + " is too old; Clagentic: Console needs " + codexVersion.MIN_CODEX_VERSION + " or newer");
        }
        inst.version = running ? running.text : null;
        inst.steer = await probeTurnSteer(server);
        inst.features = codexProtocol.protocolFeatures(running);
        if (JSON.stringify(inst.features) !== JSON.stringify(spawnFeatures)) {
          console.warn("[codex] the running app-server (" + inst.version + ") differs from the binary that was resolved (" + binaryVersion + "); its config was set for the binary");
        }

        if (_shuttingDown || inst.retirePromise) {
          await stopAppServer(server, Date.now() + 1000);
          throw createShutdownError();
        }

        // Query the app-server for the live model list. The v2 protocol exposes
        // "model/list" which returns rich Model objects with displayName, isDefault,
        // supportedReasoningEfforts, and upgrade (non-null when a newer model exists).
        // Fall back to CODEX_DEFAULT_MODELS if the call fails or returns nothing.
        try {
          var modelListResult = await server.send("model/list", {}, 10000);
          // Response shape: { data: [Model, ...], nextCursor }
          if (modelListResult && Array.isArray(modelListResult.data) && modelListResult.data.length > 0) {
            inst.models = modelListResult.data
              .filter(function(m) { return !m.hidden; })
              .map(function(m) {
                var efforts = Array.isArray(m.supportedReasoningEfforts)
                  ? m.supportedReasoningEfforts.map(function(r) { return r.reasoningEffort; })
                  : CODEX_EFFORT_LEVELS;
                return {
                  value: m.model || m.id,
                  displayName: m.displayName || m.model || m.id,
                  supportsEffort: efforts.length > 0,
                  supportedEffortLevels: efforts,
                  supportsThinking: false,
                  isLatest: !m.upgrade,
                };
              });
            // Derive default model: first isDefault entry, or first non-hidden entry
            var defaultEntry = null;
            for (var mi = 0; mi < modelListResult.data.length; mi++) {
              if (!modelListResult.data[mi].hidden && modelListResult.data[mi].isDefault) {
                defaultEntry = modelListResult.data[mi];
                break;
              }
            }
            inst.defaultModel = (defaultEntry && (defaultEntry.model || defaultEntry.id)) || inst.defaultModel;
            console.log("[codex] model/list: " + inst.models.length + " models, default=" + inst.defaultModel);
            // Only a live listing is a vendor report; the fallback table below is not.
            vendorCatalog.report("codex", { models: inst.models });
          } else {
            throw new Error("empty or missing data");
          }
        } catch (e) {
          console.warn("[codex] model/list failed (" + e.message + "); using built-in model table");
          inst.models = CODEX_DEFAULT_MODELS.slice();
          // inst.defaultModel stays FALLBACK_DEFAULT_MODEL (set at creation)
        }
        console.log("[codex] App-server initialized, models: " + inst.models.map(function(m) { return m.value; }).join(", "));

        // Discover skills: built-in Codex skills + Claude skills
        // lr-3ccc78 — resolve the session owner's home so a shared
        // multi-user daemon reports THIS user's skills, not the daemon
        // operator's. Falls back to REAL_HOME (config.js) when no
        // linuxUser was passed to init() — the single-user case.
        var skillNames = [];
        try {
          var initHomeOverride = _osUsers ? serverOpts.osUserInfo.home : resolveLinuxUserHome(effectiveInitOpts.linuxUser);
          var claudeSkillsHome = initHomeOverride;
          if (!claudeSkillsHome) {
            try { claudeSkillsHome = require("../../config").REAL_HOME; } catch (e) { claudeSkillsHome = require("os").homedir(); }
          }
          var claudeSkillsDir = require("path").join(claudeSkillsHome, ".claude", "skills");
          var extraRoots = _cwd ? [{ cwd: _cwd, extraUserRoots: [claudeSkillsDir] }] : [];
          var skillsResult = await server.send("skills/list", {
            cwds: _cwd ? [_cwd] : [],
            forceReload: true,
            perCwdExtraUserRoots: extraRoots,
          }, 10000).catch(function(e) {
            console.error("[codex] skills/list failed:", e.message);
            return null;
          });
          // Response shape: { data: [{ cwd, skills: [{ name, ... }] }] }
          if (skillsResult && skillsResult.data) {
            for (var di = 0; di < skillsResult.data.length; di++) {
              var entry = skillsResult.data[di];
              if (!entry.skills) continue;
              for (var sk = 0; sk < entry.skills.length; sk++) {
                if (entry.skills[sk].name && skillNames.indexOf(entry.skills[sk].name) === -1) {
                  skillNames.push(entry.skills[sk].name);
                }
              }
            }
          }
          // Also discover Claude skills directly as fallback. In os-users mode
          // only the server, which runs as the account, looks.
          var claudeSkills = _osUsers ? Object.create(null) : discoverSkillFiles(_cwd, initHomeOverride);
          var claudeSkillNames = Object.keys(claudeSkills);
          for (var csn = 0; csn < claudeSkillNames.length; csn++) {
            if (skillNames.indexOf(claudeSkillNames[csn]) === -1) skillNames.push(claudeSkillNames[csn]);
          }
          console.log("[codex] Discovered skills:", skillNames.length, "(" + skillNames.slice(0, 5).join(", ") + (skillNames.length > 5 ? "..." : "") + ")");
        } catch (e) {
          console.error("[codex] Failed to discover skills:", e.message);
        }

        if (_shuttingDown || inst.retirePromise) {
          await stopAppServer(server, Date.now() + 1000);
          throw createShutdownError();
        }

        inst.serverNotices.readLimits();
        inst.initPromise = null;
        updateLastActiveAt(inst);

        return buildReadyResponse(inst, skillNames, _cwd, initHomeOverride);
      })();

      // A start that fails leaves nothing behind, so the next call starts again
      // instead of being handed this rejection.
      inst.initPromise = initPromise.then(null, function(err) {
        if (_instances.get(fingerprint) === inst && !inst.retirePromise) {
          var failedServer = inst.appServer;
          dropInstance(inst);
          return stopAppServer(failedServer, Date.now() + 1000).then(function() { throw err; });
        }
        throw err;
      });
      return inst.initPromise;
    },

    // The model list of the server for the caller's environment (started when
    // there is none). callerOpts.runtimeEnv is required, null meaning no
    // settings; a list is never served to an environment it was not read for.
    supportedModels: async function(callerOpts) {
      var inst = await acquireInstance(callerOpts, fingerprintFor(callerOpts, "supportedModels"));
      return inst.models.slice();
    },

    createToolServer: function(def) {
      // Codex handles tools internally (file ops, bash, etc.)
      // MCP tools are configured via Codex config, not SDK.
      console.log("[yoke/codex] createToolServer skipped: Codex handles tools internally");
      return null;
    },

    createQuery: async function(queryOpts) {
      if (_shuttingDown) {
        throw createShutdownError();
      }
      queryOpts = queryOpts || {};

      // The query runs on the app-server started with its own environment:
      // another query's server, with another environment, is never borrowed.
      var inst = await instanceFor(queryOpts, fingerprintFor(queryOpts, "createQuery"));

      var model = queryOpts.model || inst.defaultModel;
      var ac = queryOpts.abortController || new AbortController();
      var activeEntry = {
        abort: function() {
          try {
            ac.abort();
          } catch (e) {}
        },
      };

      // Map YOKE options to Codex thread options
      var codexOpts = (queryOpts.adapterOptions && queryOpts.adapterOptions.CODEX) || {};

      var handleOpts = {
        model: model,
        defaultModel: inst.defaultModel,
        cwd: queryOpts.cwd || _cwd,
        systemPrompt: queryOpts.systemPrompt || "",
        abortController: ac,
        canUseTool: queryOpts.canUseTool || null,
        onElicitation: queryOpts.onElicitation || null,
        resumeSessionId: queryOpts.resumeSessionId || null,
        // Session owner's home for discoverSkillFiles below,
        // resolved once per query so a shared multi-user daemon shows each
        // user their own ~/.claude/skills, not the daemon operator's.
        homeOverride: _osUsers ? null : resolveLinuxUserHome(codexOpts.linuxUser),
        person: _osUsers ? personFiles.personFor(linuxUserOf(queryOpts)) : null,
        // What the Codex this query runs on accepts.
        features: inst.features,
        serverNotices: inst.serverNotices,
        toolBridge: toolBridgeOf(inst, queryOpts.toolBridgeCredential),
        stopTimeoutMs: _defaultInitOpts.stopTimeoutMs,
        onTurnOver: function() { endIfQuiet(inst); },
        beforeMessage: function() { endIfOutdated(inst); },
        onThread: function(threadId) { inst.threads.add(threadId); },
        threadLoaded: inst.threads.has(queryOpts.resumeSessionId),
        chosen: codexOpts,
      };

      // Reasoning effort
      if (queryOpts.effort || codexOpts.modelReasoningEffort) {
        handleOpts.modelReasoningEffort = codexOpts.modelReasoningEffort || queryOpts.effort || "medium";
      }

      // Tool policy -> approval mode. handleOpts.toolPolicy seeds
      // state.toolPolicy in createCodexQueryHandle so isAllowAll() (lr-f7a4)
      // is already correct on the very first approval request, not just
      // after a later setToolPolicy() call.
      handleOpts.toolPolicy = queryOpts.toolPolicy || null;
      Object.assign(handleOpts, wantedValues(codexOpts, queryOpts.toolPolicy));

      console.log("[yoke/codex] createQuery: model=" + model + " approval=" + handleOpts.approvalPolicy + " sandbox=" + handleOpts.sandboxMode);

      inst.refCount++;
      registerActiveQuery(inst, activeEntry);

      var handle;
      try {
        handleOpts.onFinished = function() {
          removeActiveQuery(inst, activeEntry);
          decrementRefCount(inst);
          endIfQuiet(inst);
        };
        handleOpts.onStopRefused = function() { return stopRefused(inst); };
        handle = createCodexQueryHandle(inst.appServer, handleOpts);
      } catch (e) {
        removeActiveQuery(inst, activeEntry);
        decrementRefCount(inst);
        throw e;
      }

      activeEntry.handle = handle;
      activeEntry.abort = function() {
        try {
          if (handle && typeof handle.end === "function") {
            handle.end();
          } else {
            ac.abort();
          }
        } catch (e) {}
      };

      return handle;
    },

    // A Codex session is a thread of the app-server. Every call below runs on the
    // server of the environment the caller states (callerOpts.runtimeEnv), and
    // rejects when the server could not do it: nothing here is a quiet no-op.

    // The thread's row, read without its turns; null when the app-server answers
    // that it has no such thread. A server that did not answer (a timeout, a dead
    // process) is an error, not a missing thread.
    getSessionInfo: function(sessionId, callerOpts) {
      return runOnCallerInstance(callerOpts, "getSessionInfo", function(inst) {
        return inst.appServer.send("thread/read", { threadId: sessionId, includeTurns: false }, 30000).then(function(read) {
          return read && read.thread && read.thread.id ? sessionRowOf(read.thread) : null;
        }, function(e) {
          if (e && typeof e.rpcCode === "number") return null;
          throw e;
        });
      });
    },
    // Every thread of callerOpts.dir across all pages, newest activity first.
    listSessions: function(callerOpts) {
      return runOnCallerInstance(callerOpts, "listSessions", function(inst) {
        return listThreadRows(inst.appServer, callerOpts && callerOpts.dir);
      });
    },
    renameSession: function(sessionId, title, callerOpts) {
      return runOnCallerInstance(callerOpts, "renameSession", function(inst) {
        return setThreadName(inst.appServer, sessionId, title).then(function() {});
      });
    },
    // The thread is archived in Codex's own store (it stays readable and can be
    // restored); the console keeps its session file either way.
    archiveSession: function(sessionId, callerOpts) {
      return runOnCallerInstance(callerOpts, "archiveSession", function(inst) {
        return inst.appServer.send("thread/archive", { threadId: sessionId }, 30000).then(function() {});
      });
    },
    unarchiveSession: function(sessionId, callerOpts) {
      return runOnCallerInstance(callerOpts, "unarchiveSession", function(inst) {
        return inst.appServer.send("thread/unarchive", { threadId: sessionId }, 30000).then(function() {});
      });
    },
    deleteSession: function(sessionId, callerOpts) {
      return runOnCallerInstance(callerOpts, "deleteSession", function(inst) {
        return inst.appServer.send("thread/delete", { threadId: sessionId }, 30000).then(function() {});
      });
    },
    // Forks a thread into a new one and leaves the source untouched. callerOpts
    // .lastTurnId (the app-server's own id of a turn) cuts the copy after that
    // turn, inclusive; none copies the whole thread. A rewind is a fork cut at the
    // turn before the target, so no call here ever changes a thread another
    // writer may be appending to. The source's name, which a fork does not carry,
    // is set on the new thread when it has one.
    forkSession: function(threadId, callerOpts) {
      var lastTurnId = callerOpts && typeof callerOpts.lastTurnId === "string" && callerOpts.lastTurnId ? callerOpts.lastTurnId : null;
      return runOnCallerInstance(callerOpts, "forkSession", function(inst) {
        var params = { threadId: threadId };
        if (lastTurnId) params.lastTurnId = lastTurnId;
        var forkParams = withToolBridge(params, toolBridgeOf(inst, callerOpts && callerOpts.toolBridgeCredential));
        return inst.appServer.send("thread/fork", forkParams, 30000).then(function(result) {
          var newThreadId = (result && result.thread) ? result.thread.id : null;
          if (!newThreadId) throw new Error("thread/fork did not return a new thread id");
          inst.threads.add(newThreadId);
          return carryThreadName(inst.appServer, threadId, newThreadId).then(function() {
            return forkTurnIds(inst.appServer, result.thread, newThreadId);
          }).then(function(turnIds) {
            return { sessionId: newThreadId, turnIds: turnIds };
          });
        });
      });
    },
    // The app-server's thread/rollback is gone from the supported releases and
    // thread/revert, its replacement, takes no expected-state argument, so the
    // console calls neither: a rewind is a fork (forkSession with lastTurnId). The
    // method stays declared and always rejects.
    rollbackThread: function() {
      return Promise.reject(codexError("CODEX_ROLLBACK_UNAVAILABLE", "Codex threads are not rolled back in place; rewind forks the thread"));
    },

    // Shutdown the app-server process
    shutdown: function() {
      return beginShutdown(true);
    },

    // Ends every app-server that nothing is using and that has been quiet for
    // idleMs. Resolves true when at least one was ended.
    shutdownIfIdle: function(idleMs) {
      if (_shuttingDown || _shutdownPromise) return Promise.resolve(false);
      var idle = [];
      _instances.forEach(function(inst) {
        if (inst.initPromise || inst.retirePromise || !inst.appServer) return;
        if (inst.refCount > 0) return;
        if (Date.now() - inst.lastActiveAt < (idleMs || 0)) return;
        idle.push(inst);
      });
      if (idle.length === 0) return Promise.resolve(false);
      return Promise.all(idle.map(function(inst) { return retireInstance(inst, false); })).then(function() {
        console.log("[yoke/codex] Reclaimed idle adapter for project " + (_slug || _cwd));
        return true;
      });
    },
  };

  return adapter;
}

module.exports = {
  createCodexAdapter: createCodexAdapter,
  _test_resolveModel: _test_resolveModel,
  // lr-f7a4 — exported so tests can drive the real approval-routing and
  // setToolPolicy logic against a fake appServer, rather than reimplementing
  // a copy of handleServerEvent's approval branches inline.
  _test_createCodexQueryHandle: createCodexQueryHandle,
  // lr-3ccc78 — exported so tests can exercise the real per-user home
  // resolution in discoverClaudeSkills directly, rather than driving it
  // indirectly through a full query/init round trip.
  _test_discoverClaudeSkills: discoverSkillFiles,
  _test_mergeConfig: mergeConfig,
  _test_probeTurnSteer: probeTurnSteer,
};
