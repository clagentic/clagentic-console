// YOKE Claude Adapter
// --------------------
// Implements the YOKE interface using @anthropic-ai/claude-agent-sdk.
// This is the ONLY file (besides claude-worker.js) that imports the SDK.
// Also manages worker processes for OS-level user isolation.

var path = require("path");
var fs = require("fs");
var crypto = require("crypto");
var { spawn } = require("child_process");
var { resolveOsUserInfo, asUser } = require("../../os-users");
var childReap = require("../../child-reap");
var modelFamilies = require("../../model-families");
var modelCatalog = require("../../model-catalog");
var vendorCatalog = require("../../vendor-catalog").defaultCatalog;
var permissionRelay = require("./permission-relay");
var effortControl = require("./effort-control");
var taskControl = require("./claude-task-control");
var accountConversations = require("../../account-conversations");
var personFiles = require("../../person-files");
var runtimeControl = require("./claude-runtime-control");
var workerAccess = require("./worker-access");
var runtimeEnv = require("../../runtime-env");
var turnInitiator = require("../../turn-initiator");
var userShell = require("../user-shell");
var claudeCapabilities = require("./claude-capabilities").claudeCapabilities;
var missingConversation = require("./claude-missing-conversation");

function accountOf(sessionOpts) {
  return (sessionOpts && sessionOpts.linuxUser) || null;
}

function onAccount(linuxUser, op, request) {
  return accountConversations.run(personFiles.personFor(linuxUser), op, request);
}

// --- SDK loading ---
// Async loader (ESM dynamic import, same pattern as current project.js getSDK)
var _sdkPromise = null;
function loadSDK() {
  if (!_sdkPromise) _sdkPromise = import("@anthropic-ai/claude-agent-sdk");
  return _sdkPromise;
}

// Sync loader (CJS require, for createToolServer which must be synchronous)
var _sdkSync = null;
function loadSDKSync() {
  if (!_sdkSync) {
    try { _sdkSync = require("@anthropic-ai/claude-agent-sdk"); } catch (e) {
      console.error("[yoke/claude] Failed to load SDK synchronously:", e.message);
      return null;
    }
  }
  return _sdkSync;
}

// --- Internal message queue (async iterable for SDK prompt) ---
function createMessageQueue() {
  var queue = [];
  var waiting = null;
  var ended = false;
  return {
    push: function(msg) {
      if (ended) return;
      if (waiting) {
        var resolve = waiting;
        waiting = null;
        resolve({ value: msg, done: false });
      } else {
        queue.push(msg);
      }
    },
    end: function() {
      ended = true;
      if (waiting) {
        var resolve = waiting;
        waiting = null;
        resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]: function() {
      return {
        next: function() {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise(function(resolve) { waiting = resolve; });
        },
      };
    },
  };
}

// --- Event flattening ---
// Converts raw Claude SDK events into flat objects with a yokeType field.
// This decouples processSDKMessage from the deeply-nested SDK event shapes.
function flattenEvent(raw) {
  // session_id and uuid are cross-cutting: attach to any event that has them
  var base = {};
  if (raw.session_id) base.sessionId = raw.session_id;
  if (raw.uuid) {
    base.uuid = raw.uuid;
    base.messageType = raw.type;  // "user" or "assistant"
    base.parentToolUseId = raw.parent_tool_use_id || null;
  }
  // The client uuids of the user messages the CLI has taken into the turn so
  // far (sdk.d.ts SDKAssistantMessage.user_message_uuids), which is how a
  // sender learns its message was delivered. An older CLI sends only the single
  // user_message_uuid, so that is the fallback. Readers that do not know the
  // field ignore it.
  var consumed = Array.isArray(raw.user_message_uuids) ? raw.user_message_uuids
    : (typeof raw.user_message_uuid === "string" ? [raw.user_message_uuid] : null);
  if (consumed) {
    var consumedIds = consumed.filter(function (id) { return typeof id === "string" && id; });
    if (consumedIds.length > 0) base.userMessageUuids = consumedIds;
  }

  // --- stream_event with nested event ---
  if (raw.type === "stream_event" && raw.event) {
    var evt = raw.event;

    if (evt.type === "message_start") {
      base.yokeType = "turn_start";
      if (evt.message && evt.message.usage) {
        var u = evt.message.usage;
        // lr-3af675: input_tokens, cache_read_input_tokens, and
        // cache_creation_input_tokens are disjoint (Anthropic prompt-caching
        // docs) and all three occupy the context window. The input_tokens +
        // cache_read_input_tokens sum was correct as far as it went;
        // cache_creation_input_tokens was simply omitted, under-reporting
        // context fill on cache-write-heavy turns.
        base.inputTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      return base;
    }

    if (evt.type === "content_block_start" && evt.content_block) {
      var block = evt.content_block;
      base.blockIndex = evt.index;
      base.blockId = "blk_" + evt.index;
      if (block.type === "tool_use") {
        base.yokeType = "tool_start";
        base.toolId = block.id;
        base.toolName = block.name;
      } else if (block.type === "thinking") {
        base.yokeType = "thinking_start";
      } else if (block.type === "text") {
        base.yokeType = "text_start";
      } else {
        base.yokeType = "block_start";
        base.blockType = block.type;
      }
      return base;
    }

    if (evt.type === "content_block_delta" && evt.delta) {
      base.blockIndex = evt.index;
      base.blockId = "blk_" + evt.index;
      if (evt.delta.type === "text_delta") {
        base.yokeType = "text_delta";
        base.text = evt.delta.text;
      } else if (evt.delta.type === "input_json_delta") {
        base.yokeType = "tool_input_delta";
        base.partialJson = evt.delta.partial_json;
      } else if (evt.delta.type === "thinking_delta") {
        base.yokeType = "thinking_delta";
        base.text = evt.delta.thinking;
      } else {
        base.yokeType = "block_delta";
        base.delta = evt.delta;
      }
      return base;
    }

    if (evt.type === "content_block_stop") {
      base.yokeType = "block_stop";
      base.blockIndex = evt.index;
      base.blockId = "blk_" + evt.index;
      return base;
    }

    if (evt.type === "message_stop") {
      base.yokeType = "turn_stop";
      return base;
    }

    // Unrecognized stream_event: pass through
    base.yokeType = "stream_event";
    base.event = evt;
    return base;
  }

  // --- system events ---
  if (raw.type === "system") {
    if (raw.subtype === "init") {
      base.yokeType = "init";
      base.model = raw.model;
      base.permissionMode = typeof raw.permissionMode === "string" ? raw.permissionMode : null;
      base.skills = raw.skills;
      base.slashCommands = raw.slash_commands;
      base.fastModeState = raw.fast_mode_state || null;
      // What the session started this turn with, for the plugins and output
      // style views (capability extensibility).
      base.plugins = Array.isArray(raw.plugins) ? runtimeControl.shapePlugins(raw.plugins) : null;
      base.pluginErrors = Array.isArray(raw.plugin_errors) ? runtimeControl.shapePluginErrors(raw.plugin_errors) : null;
      base.outputStyle = typeof raw.output_style === "string" ? raw.output_style : null;
      return base;
    }
    if (raw.subtype === "status") {
      base.yokeType = "status";
      base.status = raw.status;
      return base;
    }
    if (raw.subtype === "compact_boundary") {
      var cm = raw.compact_metadata || {};
      base.yokeType = "compact_boundary";
      base.trigger = cm.trigger === "manual" ? "manual" : "auto";
      base.preTokens = typeof cm.pre_tokens === "number" ? cm.pre_tokens : null;
      base.postTokens = typeof cm.post_tokens === "number" ? cm.post_tokens : null;
      base.durationMs = typeof cm.duration_ms === "number" ? cm.duration_ms : null;
      return base;
    }
    if (raw.subtype === "task_started") {
      base.yokeType = "task_started";
      base.parentToolId = raw.tool_use_id;
      base.taskId = raw.task_id;
      base.description = raw.description || "";
      // lr-1317b8: parity fields (sdk.d.ts:4060-4082), not yet rendered
      // anywhere (frontend derivation lands in a later task) — carried
      // through now as substrate for CLI-parity labels (e.g. subagent_type
      // is the data behind "<agent> researching...").
      base.subagentType = raw.subagent_type || null;
      base.taskType = raw.task_type || null;
      base.workflowName = raw.workflow_name || null;
      base.skipTranscript = !!raw.skip_transcript;
      return base;
    }
    if (raw.subtype === "task_progress") {
      base.yokeType = "task_progress";
      base.parentToolId = raw.tool_use_id;
      base.taskId = raw.task_id;
      base.usage = raw.usage || null;
      base.lastToolName = raw.last_tool_name || null;
      base.description = raw.description || "";
      base.summary = raw.summary || null;
      // lr-1317b8: parity field (sdk.d.ts:4038-4058).
      base.subagentType = raw.subagent_type || null;
      return base;
    }
    // lr-1317b8 (Defect 3): the SDK emits task_notification as a SYSTEM
    // SUBTYPE (sdk.d.ts:4020-4036), not a top-level message type. The old
    // top-level raw.type === "task_notification" check below never matched
    // anything real, so this event fell through to the generic catch-all,
    // was silently relabeled yokeType:"system", and the drain path in
    // sdk-message-processor.js (subagent_done + taskIdMap cleanup) never
    // ran on the Claude path. See lr-255e comment #8.
    if (raw.subtype === "task_notification") {
      base.yokeType = "task_notification";
      base.parentToolId = raw.tool_use_id;
      base.taskId = raw.task_id;
      base.status = raw.status || "completed";
      base.summary = raw.summary || "";
      base.usage = raw.usage || null;
      // lr-1317b8: parity field (sdk.d.ts:4033).
      base.skipTranscript = !!raw.skip_transcript;
      return base;
    }
    // lr-1317b8 (Defect 4): task_updated was branched on by
    // sdk-message-processor.js but no adapter ever produced it — the SDK
    // emits it as {type:'system', subtype:'task_updated'} (sdk.d.ts:4084-
    // 4101) carrying a wire-safe patch (status/description/end_time/
    // total_paused_ms/error/is_backgrounded). Without this branch,
    // updateSubagentTaskStatus's failed/killed drain (subagents.js)
    // was unreachable.
    if (raw.subtype === "task_updated") {
      base.yokeType = "task_updated";
      base.taskId = raw.task_id;
      base.patch = raw.patch || {};
      return base;
    }
    // The full slash-command list after a mid-session change (sdk.d.ts
    // SDKCommandsChangedMessage): the host replaces its list with it.
    if (raw.subtype === "commands_changed") {
      base.yokeType = "commands_changed";
      base.commands = Array.isArray(raw.commands) ? raw.commands : [];
      return base;
    }
    // The full set of live background tasks of any type (sdk.d.ts
    // SDKBackgroundTasksChangedMessage): the host replaces its set with it.
    if (raw.subtype === "background_tasks_changed") {
      base.yokeType = "background_tasks_changed";
      base.tasks = (Array.isArray(raw.tasks) ? raw.tasks : []).map(function (t) {
        return {
          id: t.task_id,
          type: t.task_type || null,
          description: t.description || "",
          ambient: !!t.ambient,
        };
      });
      return base;
    }
    // Catch-all system event
    base.yokeType = "system";
    base.subtype = raw.subtype;
    base.error = raw.error;
    base.message = raw.message;
    base.text = raw.text;
    base.content = raw.content;
    return base;
  }

  // --- result ---
  if (raw.type === "result") {
    base.yokeType = "result";
    base.cost = raw.total_cost_usd;
    base.duration = raw.duration_ms;
    base.usage = raw.usage || null;
    base.modelUsage = raw.modelUsage || null;
    base.subtype = raw.subtype;
    base.errors = raw.errors;
    base.terminalReason = raw.terminal_reason;
    base.conversationMissing = missingConversation.fromResult(raw);
    base.fastModeState = raw.fast_mode_state || null;
    return base;
  }

  // --- assistant/user messages (tool results, subagent messages, fallback text) ---
  if (raw.type === "assistant" || raw.type === "user") {
    if (raw.parent_tool_use_id) {
      base.yokeType = "subagent_message";
      base.parentToolUseId = raw.parent_tool_use_id;
      base.agentId = raw.agent_id || null;
      base.subagentType = raw.subagent_type || null;
      base.messageRole = raw.type;
      base.content = raw.message ? raw.message.content : null;
      return base;
    }
    base.yokeType = "message";
    base.messageRole = raw.type;
    base.content = raw.message ? raw.message.content : null;
    // The immediate acknowledgement of a run_in_background Agent call is a
    // launch, not an end: the SDK marks it with the structured tool output
    // (status "async_launched"), so the host never has to read the result text.
    var launch = raw.type === "user" ? raw.tool_use_result : null;
    if (launch && typeof launch === "object" && launch.status === "async_launched") {
      base.asyncLaunch = { agentId: typeof launch.agentId === "string" ? launch.agentId : null };
    }
    // A run_in_background Bash command returns its task id the same way
    // (sdk-tools.d.ts BashOutput backgroundTaskId); the task_notification that
    // ends it names that id.
    if (launch && typeof launch === "object" && typeof launch.backgroundTaskId === "string" && launch.backgroundTaskId) {
      base.backgroundTaskId = launch.backgroundTaskId;
    }
    return base;
  }

  // --- rate_limit_event ---
  if (raw.type === "rate_limit_event" && raw.rate_limit_info) {
    base.yokeType = "rate_limit";
    base.rateLimitInfo = raw.rate_limit_info;
    base.rateLimitSource = "claude-cli:rate_limit_event";
    return base;
  }

  // --- prompt_suggestion ---
  if (raw.type === "prompt_suggestion") {
    base.yokeType = "prompt_suggestion";
    base.suggestion = raw.suggestion || "";
    return base;
  }

  // Note: task_notification has no top-level raw.type — the SDK emits it as
  // {type:'system', subtype:'task_notification'} (sdk.d.ts:4020-4036), and
  // that case is handled in the system-events branch above (lr-1317b8).

  // --- tool_progress ---
  // lr-1317b8 (Defect 1): SDKToolProgressMessage (sdk.d.ts:4115-4124) has NO
  // `content` field — it carries tool_use_id, tool_name, parent_tool_use_id,
  // elapsed_time_seconds, task_id. The old `raw.content || ""` read was
  // always undefined, so text was always "". Downstream, subagent_activity
  // was emitted with text:"" (sdk-message-processor.js), updateSubagentActivity
  // called ctx.setActivity(""), and "" is falsy, so setActivity took its
  // clear branch and destroyed the indicator — a raise-site that was
  // secretly a clear-site. Fix: derive text from tool_name + elapsed_time_seconds.
  if (raw.type === "tool_progress") {
    base.yokeType = "tool_progress";
    base.parentToolId = raw.parent_tool_use_id;
    base.toolName = raw.tool_name || null;
    base.elapsedTimeSeconds = typeof raw.elapsed_time_seconds === "number" ? raw.elapsed_time_seconds : null;
    base.taskId = raw.task_id || null;
    if (raw.tool_name && typeof raw.elapsed_time_seconds === "number") {
      base.text = raw.tool_name + " (" + Math.round(raw.elapsed_time_seconds) + "s)";
    } else if (raw.tool_name) {
      base.text = raw.tool_name;
    } else {
      base.text = "";
    }
    return base;
  }

  // --- _worker_meta passthrough (not a raw SDK event) ---
  if (raw.type === "_worker_meta") {
    return raw;
  }

  // --- diagnostic events (stage 2/5, lr-28ee / stage 3/5, lr-0868) ---
  // Emitted by claude-worker.js via sdk_event when parseDiagnosticLine matches
  // a CLI stderr line. Shape: { type:'diagnostic', severity, source, message }.
  // Must NOT fall through to the unknown catch-all — the processor routes on
  // yokeType:'diagnostic' to produce a distinct frontend message (not 'error').
  if (raw.type === "diagnostic") {
    base.yokeType = "diagnostic";
    base.severity = raw.severity;
    base.source = raw.source;
    base.message = raw.message;
    return base;
  }

  // --- fallback: unknown event type ---
  base.yokeType = "unknown";
  base.rawType = raw.type;
  base.raw = raw;
  return base;
}

// The streamed user message for one turn, stamped with who initiated it. Shared
// by the in-process and worker handles so both deliver the same provenance.
// `messageId`, when given, is the message's own id (the SDK's uuid field), so the
// vendor transcript line for this message carries the id the console recorded.
// `peer` ({ from, fromSession? }) names the sender of a trigger turn when the
// server setting asks for a peer origin (turn-initiator.js claudeOrigin).
function buildUserMessage(text, images, initiator, messageId, peer) {
  var content = [];
  if (images && images.length > 0) {
    for (var i = 0; i < images.length; i++) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: images[i].mediaType, data: images[i].data },
      });
    }
  }
  if (text) content.push({ type: "text", text: text });
  var message = turnInitiator.stampClaudeUserMessage({ type: "user", message: { role: "user", content: content } }, initiator, peer);
  if (typeof messageId === "string" && messageId) message.uuid = messageId;
  return message;
}

// The transcript entry for a command the person typed: a user message the CLI
// records without starting a model turn (shouldQuery: false), attributed to the
// person like any message they type. Its text is the console's record of the
// command's output, so it is marked client-composed: the CLI keeps it as
// written (no @path expansion, no slash-command dispatch inside program output).
function buildShellTranscriptMessage(command, result) {
  var message = {
    type: "user",
    message: { role: "user", content: [{ type: "text", text: userShell.formatTranscriptText(command, result) }] },
    parent_tool_use_id: null,
    shouldQuery: false,
  };
  turnInitiator.stampClaudeUserMessage(message, turnInitiator.INITIATORS.HUMAN);
  message.client_composed = true;
  return message;
}

// How long close() waits for an interrupted command to be recorded before it
// ends the query anyway.
var SHELL_RECORD_WAIT_MS = 3000;

// The entry text for a command still running when close() gave up waiting.
var SHELL_OUTCOME_UNKNOWN = "The console stopped this command when the session closed. It had not exited, so its output and outcome are unknown.";

// The interrupt receipt as the console reads it: the uuids that survive the
// interrupt, or null when the CLI sent none (an older CLI answers undefined).
function receiptOf(receipt) {
  if (!receipt || !Array.isArray(receipt.still_queued)) return { stillQueued: null };
  return { stillQueued: receipt.still_queued.filter(function (id) { return typeof id === "string"; }) };
}

// --- Plan usage (SDK get_usage control request) ---
// The one capability check for reading plan rate-limit utilization from a live
// query. The SDK marks the method experimental and says its name will change,
// so the name lives here alone: a missing, renamed or throwing method, a reply
// that says plan limits do not apply, or a malformed reply all read as "no
// reading" (null), never as an error and never as zero.
var PLAN_USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";
var PLAN_USAGE_BUCKETS = ["five_hour", "seven_day"];

// The readings as rate-limit info objects (utilization as a 0-1 fraction,
// resetsAt in epoch seconds, the shape usage-store.record takes), or null.
function parsePlanUsage(reply) {
  if (!reply || typeof reply !== "object" || reply.rate_limits_available !== true) return null;
  var limits = reply.rate_limits;
  if (!limits || typeof limits !== "object") return null;
  var readings = [];
  PLAN_USAGE_BUCKETS.forEach(function (bucket) {
    var w = limits[bucket];
    if (!w || typeof w !== "object") return;
    if (typeof w.utilization !== "number" || !isFinite(w.utilization) || w.utilization < 0) return;
    var resetsMs = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
    readings.push({
      rateLimitType: bucket,
      utilization: w.utilization / 100,
      resetsAt: isFinite(resetsMs) ? resetsMs / 1000 : null,
    });
  });
  return readings.length > 0 ? readings : null;
}

// Never rejects. skipBehaviors keeps the request to the usage numbers.
function readPlanUsage(rawQuery) {
  try {
    if (!rawQuery || typeof rawQuery[PLAN_USAGE_METHOD] !== "function") return Promise.resolve(null);
    return Promise.resolve(rawQuery[PLAN_USAGE_METHOD]({ skipBehaviors: true })).then(parsePlanUsage, function () { return null; });
  } catch (e) {
    return Promise.resolve(null);
  }
}

// --- Stop ---
// What a query that was told to stop answers to a request for approval.
var STOPPED = "The turn was stopped.";

// Claude Code answers a call an interrupt cuts across with a refusal that says
// nothing was changed, which need not be so. The card keeps its error mark and
// says this instead; Claude's own conversation keeps Claude Code's words.
var REFUSED = "The user doesn't want to proceed with this tool use.";
var CUT_ACROSS = "Interrupted. Anything it had already changed stays changed.";

function sayInterrupted(handle, event) {
  if (!handle.stopped || event.yokeType !== "message" || !Array.isArray(event.content)) return event;
  event.content = event.content.map(function (block) {
    var said = Array.isArray(block.content) ? block.content[0] && block.content[0].text : block.content;
    if (block.type !== "tool_result" || !block.is_error || String(said).indexOf(REFUSED) !== 0) return block;
    return Object.assign({}, block, { content: CUT_ACROSS });
  });
  return event;
}

// The one way both handles take a stop. `interrupt` sends Claude an interrupt
// that also cancels what waits. It is sent and not awaited: the caller ends the
// query right after, so an agent that does not answer ends no later for it.
// From here on the query is approved nothing and takes no message.
function attachStop(handle, interrupt) {
  handle.requestStop = function () {
    handle.stopped = true;
    handle.standingDown = handle.standingDown || STOPPED;
    // The executor runs at once, so the request is out before this returns.
    new Promise(function (resolve) { resolve(interrupt()); }).catch(function (e) {
      console.warn("[yoke/claude] the interrupt for a stop did not go through:", (e && e.message) || e);
    });
  };
  handle.acceptsMessages = function () { return !handle.stopped; };
}

// --- QueryHandle ---
// Wraps a raw SDK query object with the YOKE QueryHandle interface.
// Events are flattened via flattenEvent before yielding.
// userShellEnv is the environment the query's CLI process runs with, so a
// command the person types sees what the agent's own commands see.
function createQueryHandle(rawQuery, messageQueue, abortController, userShellEnv) {
  // The commands the person typed that are still running: controller to the
  // promise that settles once the command's transcript entry is recorded.
  var shellRuns = new Map();
  var closed = false;
  // Set once the queue has ended: nothing is pushed after that, because the
  // queue drops it.
  var queueEnded = false;
  function stopShellRuns() {
    shellRuns.forEach(function (run, ac) { ac.abort(); });
  }
  function endQueue() {
    queueEnded = true;
    try { messageQueue.end(); } catch (e) {}
  }
  // The one place a command's entry is appended, at most once per command and
  // never after the queue has ended.
  function recordShellRun(run, result) {
    if (run.recorded || queueEnded) return;
    run.recorded = true;
    try {
      messageQueue.push(buildShellTranscriptMessage(run.command, result));
    } catch (err) {
      console.warn("[yoke/claude] could not record the command in the conversation:", err && err.message || err);
    }
  }

  var handle = {
    // Opaque adapter state (null for in-process queries)
    _adapterState: null,

    // Async iterable: yields flattened SDK events
    [Symbol.asyncIterator]: function() {
      var rawIter = rawQuery[Symbol.asyncIterator]();
      return {
        next: function() {
          return rawIter.next().then(function(result) {
            if (result.done) return result;
            return { value: sayInterrupted(handle, flattenEvent(result.value)), done: false };
          }, function(err) { throw missingConversation.mark(err); });
        },
      };
    },

    pushMessage: function(text, images, initiator, messageId, peer) {
      messageQueue.push(buildUserMessage(text, images, initiator, messageId, peer));
    },

    // Withdraws a pushed message the CLI has not yet taken into a turn
    // (control request cancel_async_message). Resolves true when it was dropped
    // from the queue, false when it was already taken or is unknown. The method
    // is on the SDK's Query at run time but not in its published typings, so
    // its absence is tested for and reported, never assumed.
    cancelQueuedMessage: function(messageId) {
      if (!rawQuery || typeof rawQuery.cancelAsyncMessage !== "function") {
        return Promise.reject(new Error("The installed Claude SDK cannot cancel a queued message."));
      }
      return Promise.resolve(rawQuery.cancelAsyncMessage(messageId)).then(function (cancelled) { return cancelled === true; });
    },

    // Interrupts the running turn and keeps the SDK's queue (Query.interrupt()
    // without cancelQueued), so a pushed message the CLI has not taken runs as
    // the next input. Resolves { stillQueued }: the uuids the interrupt receipt
    // lists as surviving, or null when the CLI sent no receipt.
    interruptKeepingQueued: function() {
      if (!rawQuery || typeof rawQuery.interrupt !== "function") {
        return Promise.reject(new Error("The installed Claude SDK cannot interrupt a query."));
      }
      return Promise.resolve(rawQuery.interrupt()).then(receiptOf);
    },

    setModel: function(model) {
      if (rawQuery && typeof rawQuery.setModel === "function") {
        return rawQuery.setModel(model);
      }
      return Promise.resolve();
    },

    // The SDK's Query has no setEffort; applyFlagSettings is the live control.
    // Rejects when the change did not take effect, so the caller never
    // reports an effort the session is not running at.
    setEffort: function(effort) {
      return effortControl.applyEffort(rawQuery, effort);
    },

    setToolPolicy: function(policy) {
      // Map YOKE policy to Claude permission mode
      if (rawQuery && typeof rawQuery.setPermissionMode === "function") {
        var mode = policy === "allow-all" ? "bypassPermissions" : "default";
        return rawQuery.setPermissionMode(mode);
      }
      return Promise.resolve();
    },

    // Phase 3 backward compat: direct setPermissionMode with Claude-specific modes
    setPermissionMode: function(mode) {
      if (rawQuery && typeof rawQuery.setPermissionMode === "function") {
        return rawQuery.setPermissionMode(mode);
      }
      return Promise.resolve();
    },

    stopTask: function(taskId) {
      if (rawQuery && typeof rawQuery.stopTask === "function") {
        return rawQuery.stopTask(taskId);
      }
      return Promise.resolve();
    },

    // The session's subagents and one subagent's transcript, read from the
    // session's transcript files (capability backgroundTasks).
    listSubagents: function(sessionId, opts) {
      return loadSDK().then(function(sdk) { return taskControl.listSubagents(sdk, sessionId, opts); });
    },

    getSubagentMessages: function(sessionId, agentId, opts) {
      return loadSDK().then(function(sdk) { return taskControl.getSubagentMessages(sdk, sessionId, agentId, opts); });
    },

    getContextUsage: function() {
      if (rawQuery && typeof rawQuery.getContextUsage === "function") {
        return rawQuery.getContextUsage();
      }
      return Promise.resolve(null);
    },

    // Optional (off the interface list; the OS-user worker handle has none):
    // plan usage readings or null. Resolves, never rejects.
    readPlanUsage: function() {
      return readPlanUsage(rawQuery);
    },

    // lr-d91ecf: a per-query supportedModels() used to live here, but it was
    // not part of the documented QueryHandle contract (see
    // yoke/interface.js's QUERY_HANDLE_METHODS) and had no caller anywhere
    // in the codebase — the worker variant was a pure Promise.resolve([])
    // stub that never round-tripped through IPC. Model lists are fetched via
    // the adapter-level supportedModels() (populated at init/warmup and
    // cached), which every real caller (sdk-bridge.js, project.js) already
    // uses. Removed rather than "fixed" to avoid adding a documented surface
    // for a capability nothing needs per-query.

    abort: function() {
      stopShellRuns();
      if (abortController) {
        try { abortController.abort(); } catch (e) {}
      }
    },

    // Stops a command still running and records its interrupted transcript entry
    // BEFORE the message queue ends: an entry pushed after end() is dropped, and
    // the conversation would then lack a command the person saw run. A command
    // that has not exited within SHELL_RECORD_WAIT_MS gets a "killed, outcome
    // unknown" entry before the queue ends, and its real result, should it come
    // later, is not pushed.
    // Never rejects: its callers call it synchronously and ignore the result, and
    // everything it waits on is held by this handle, not by session state they
    // clear right after.
    close: function() {
      closed = true;
      var runs = Array.from(shellRuns.values());
      stopShellRuns();
      function finish() {
        endQueue();
        if (rawQuery && typeof rawQuery.close === "function") {
          try { rawQuery.close(); } catch (e) {}
        }
      }
      if (runs.length === 0) { finish(); return Promise.resolve(); }
      var timer;
      var gaveUp = new Promise(function (resolve) { timer = setTimeout(resolve, SHELL_RECORD_WAIT_MS); });
      var allRecorded = Promise.all(runs.map(function (run) { return run.done; }));
      return Promise.race([allRecorded, gaveUp]).catch(function (err) {
        console.warn("[yoke/claude] close() could not wait for the interrupted command's record:", err && err.message || err);
      }).then(function () {
        clearTimeout(timer);
        runs.forEach(function (run) {
          recordShellRun(run, {
            exitCode: null,
            durationMs: Date.now() - run.startedAt,
            output: SHELL_OUTCOME_UNKNOWN,
            truncated: false,
            timedOut: false,
            interrupted: true,
          });
        });
        finish();
      });
    },

    // End the message queue without closing the raw query
    endInput: function() {
      endQueue();
    },

    // Runs a command the person typed, in the console, under the console
    // process's identity, then records it in the conversation without a model
    // turn. runOpts.signal stops the command. Resolves with the result (YOKE
    // interface 0.6.0); the transcript entry is appended whether the command
    // finished, timed out or was interrupted.
    runUserShellCommand: function(command, cwd, timeoutMs, maxOutputBytes, runOpts) {
      if (closed) return Promise.reject(new Error("The query is closed."));
      var ac = new AbortController();
      var outer = runOpts && runOpts.signal;
      if (outer) {
        if (outer.aborted) ac.abort();
        else outer.addEventListener("abort", function () { ac.abort(); }, { once: true });
      }
      var run = { command: command, startedAt: Date.now(), recorded: false, done: null };
      var recorded = userShell.runShellCommand({
        command: command,
        cwd: cwd,
        timeoutMs: timeoutMs,
        maxOutputBytes: maxOutputBytes,
        env: userShellEnv,
        signal: ac.signal,
      }).then(function (result) {
        // The command ran whatever happens to its record, so a failed append is
        // logged and the result still returned; close() waits on this step.
        recordShellRun(run, result);
        return result;
      }).finally(function () {
        shellRuns.delete(ac);
      });
      run.done = recorded.catch(function () {});
      shellRuns.set(ac, run);
      return recorded;
    },

    // Claude SDK specific: rewind files to a previous state
    rewindFiles: function(uuid, opts) {
      if (rawQuery && typeof rawQuery.rewindFiles === "function") {
        return rawQuery.rewindFiles(uuid, opts);
      }
      return Promise.reject(new Error("rewindFiles not supported"));
    },
  };

  // MCP servers, plugins, output styles and hooks (capabilities mcpRuntime and
  // extensibility), answered by the live query beside the running turn.
  runtimeControl.attachMethods(handle, function(method, args) {
    return runtimeControl.run(rawQuery, method, args, { env: userShellEnv });
  });

  // cancelQueued is taken at run time though the typings leave it out; a CLI
  // that does not know it ignores it, and what waits comes back at the end.
  attachStop(handle, function () {
    return rawQuery && typeof rawQuery.interrupt === "function" ? rawQuery.interrupt({ cancelQueued: true }) : null;
  });

  return handle;
}

// ===================================================================
// Worker process management (OS-level multi-user)
// ===================================================================

// The access the worker's OS account needs to read its script and dependencies
// in place is granted before a worker is launched (see worker-access.js), never
// when this module loads.

// resolveLinuxUser delegates to shared os-users utility
function resolveLinuxUser(username) {
  return resolveOsUserInfo(username);
}

/**
 * Spawn an SDK worker process running as the given Linux user.
 * Returns a worker handle with send/kill/event methods.
 */
function spawnWorker(linuxUser, workerScriptPath, cwd) {
  var userInfo = resolveLinuxUser(linuxUser);
  workerAccess.prepareWorkerAccess(workerScriptPath);
  // Settled before anything is started: a refusal (a group list that cannot be
  // set, an account that is gone) reaches the caller as a throw.
  // The fourth stdio entry is the channel to the daemon. It comes with the
  // process, so there is nothing to create, wait for or remove.
  var spawnSpec = asUser(userInfo, process.execPath, [workerScriptPath], {
    cwd: cwd,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    // detached: true gives the worker its own process group (pgid = worker.pid).
    // This lets us send SIGTERM/SIGKILL to the whole group (kill(-pgid)) when
    // the daemon shuts down, reaping grandchild claude CLI processes too.
    // We do NOT call .unref() so the daemon still tracks the worker.
    detached: true,
  });

  var worker = {
    process: null,
    connection: null,
    messageHandlers: [],
    ready: false,
    readyPromise: null,
    _readyResolve: null,
    buffer: "",
  };

  worker.readyPromise = new Promise(function(resolve, reject) {
    worker._readyResolve = resolve;
    worker._readyReject = reject;
  });

  // Resolves when the worker process actually exits.
  // Used to prevent spawning a new worker before the old one finishes
  // flushing SDK session state to disk (race condition on resume).
  worker.exitPromise = new Promise(function(resolve) {
    worker._exitResolve = resolve;
  });

  worker.send = function(msg) {
    if (!worker.connection || worker.connection.destroyed) return;
    try {
      worker.connection.write(JSON.stringify(serializeWorkerValue(msg)) + "\n");
    } catch (e) {
      console.error("[yoke/claude] Failed to send to worker:", e.message);
    }
  };

  worker.onMessage = function(handler) {
    worker.messageHandlers.push(handler);
  };

  worker.kill = function() {
    console.log("[yoke/claude] worker.kill() called, pid=" + (worker.process ? worker.process.pid : "?") + " stack=" + new Error().stack.split("\n").slice(1, 4).join(" | "));
    worker.send({ type: "shutdown" });
    // Kill the entire process group (worker + any grandchild claude CLI processes).
    // Negative pid targets the process group (pgid = worker.pid when detached: true).
    // Signalled through the handle: once the group has emptied its id may belong
    // to another process, and this timer outlives the worker.
    try { childReap.signalHandle(worker.groupHandle, "SIGTERM"); } catch (e) {}
    // Force kill the whole group after 5 seconds if still alive (gives SDK time to save session)
    setTimeout(function() {
      try { childReap.signalHandle(worker.groupHandle, "SIGKILL"); } catch (e) {}
    }, 5000);
    // Don't call cleanupWorker here. Let the exit handler do it after
    // the worker has had time to save SDK session state to disk.
    // Closing the channel prematurely causes the worker to exit
    // before the SDK can flush its session file, leading to "no
    // conversation found" errors on resume (OS multi-user mode).
  };

  // kill() plus a wait: resolves once the whole process group is gone, with
  // SIGKILL sent to it when the grace runs out. kill()'s own SIGKILL timer
  // is lost when the daemon exits first, so a caller that is about to exit
  // awaits this instead.
  worker.reap = function(o) {
    worker.kill();
    return childReap.reapHandle(worker.groupHandle, o);
  };

  function failStart(cause) {
    var startErr = new Error("Could not start the worker for " + linuxUser + ": " + cause.message);
    console.error("[yoke/claude] " + startErr.message);
    if (worker._readyReject) {
      worker._readyReject(startErr);
      worker._readyResolve = null;
      worker._readyReject = null;
    }
  }

  // A child that was never started emits no exit.
  function settleUnstarted(cause) {
    failStart(cause);
    cleanupWorker(worker);
    worker._exitResolve();
  }

  function readChannel(channel) {
    // Decoded as one stream: a character can be split across two reads.
    channel.setEncoding("utf8");
    channel.on("data", function(chunk) {
      worker.buffer += chunk;
      var lines = worker.buffer.split("\n");
      worker.buffer = lines.pop();
      for (var i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        try {
          var msg = JSON.parse(lines[i]);
          if (msg.type === "ready") {
            console.log("[PERF] spawnWorker: 'ready' IPC received +" + (Date.now() - spawnT0) + "ms");
            worker.ready = true;
            if (worker._readyResolve) {
              worker._readyResolve();
              worker._readyResolve = null;
            }
          }
          for (var h = 0; h < worker.messageHandlers.length; h++) {
            worker.messageHandlers[h](msg);
          }
        } catch (e) {
          console.error("[yoke/claude] Failed to parse worker message:", e.message);
        }
      }
    });
    channel.on("error", function(err) {
      console.error("[yoke/claude] Worker channel error:", err.message);
    });
  }

  var spawnT0 = Date.now();
  console.log("[yoke/claude] Spawning worker: uid=" + userInfo.uid + " gid=" + userInfo.gid + " groups=" + userInfo.groups.length + " cwd=" + cwd);
  console.log("[yoke/claude] Worker script: " + workerScriptPath);
  console.log("[yoke/claude] Node: " + process.execPath);
  var child;
  try {
    child = spawn(spawnSpec.command, spawnSpec.args, spawnSpec.options);
  } catch (e) {
    settleUnstarted(e);
    return worker;
  }
  worker.process = child;
  child.on("error", function(err) {
    if (child.pid) console.error("[yoke/claude] Worker process error:", err.message);
    else settleUnstarted(err);
  });
  // Some spawn failures make no stdio at all; "error" above reports them.
  if (!child.stdio) return worker;
  // Registered so the daemon's last step before exiting can end the group
  // (the worker and the claude children it started) even when no session
  // still points at this worker.
  if (child.pid) worker.groupHandle = childReap.trackGroup(child.pid);

  child.stdout.on("data", function(data) {
    console.log("[sdk-worker:" + linuxUser + "] " + data.toString().trim());
  });
  worker._stderrBuf = "";
  child.stderr.on("data", function(data) {
    var text = data.toString().trim();
    worker._stderrBuf += text + "\n";
    console.error("[sdk-worker:" + linuxUser + "] " + text);
  });

  child.on("exit", function(code, signal) {
    console.log("[yoke/claude] Worker for " + linuxUser + " exited (code=" + code + ", signal=" + signal + ")" + (worker._stderrBuf ? " stderr: " + worker._stderrBuf.trim() : ""));
    // The worker led the group; claude children it started may outlive it.
    childReap.releaseGroup(worker.groupHandle);
    // Reject readyPromise if worker dies before becoming ready so callers
    // awaiting it surface an error instead of hanging forever.
    _test_handleWorkerEarlyExit(worker, code, signal);
    // Notify message handlers about unexpected exit so sessions don't hang.
    // Always dispatch a fallback query_error. The handler is idempotent:
    // it checks isProcessing before taking action, and cleanupSessionWorker
    // guards against stale workers. This covers all exit cases including
    // signal kills (code=null) and normal exits where the IPC query_error
    // was lost due to channel timing.
    console.log("[yoke/claude] Exit handler: pid=" + (worker.process ? worker.process.pid : "?") + " ready=" + worker.ready + " _queryEnded=" + worker._queryEnded + " _abortSent=" + worker._abortSent + " handlers=" + worker.messageHandlers.length);
    if (code === 0 && !worker.ready) {
      // Worker exited cleanly before sending "ready"
      for (var h = 0; h < worker.messageHandlers.length; h++) {
        worker.messageHandlers[h]({
          type: "query_error",
          error: "Worker exited before ready (code=0). stderr: " + (worker._stderrBuf || "(none)"),
          exitCode: 0,
          stderr: worker._stderrBuf || null,
        });
      }
    } else if (code !== 0 || code === null || signal) {
      // Worker crashed, was killed by signal, or exited abnormally
      var stderrText = worker._stderrBuf || "";
      var exitReason = signal
        ? "Worker killed by " + signal
        : (stderrText || "Worker exited with code " + code);
      for (var h = 0; h < worker.messageHandlers.length; h++) {
        worker.messageHandlers[h]({
          type: "query_error",
          error: exitReason,
          exitCode: code,
          stderr: stderrText || null,
        });
      }
    } else if (worker.messageHandlers.length > 0) {
      // Normal exit (code=0, ready=true). Dispatch fallback in case the
      // IPC query_done/query_error was lost (e.g. channel closed early).
      var fallbackMsg = worker._abortSent
        ? "Worker aborted"
        : "Worker exited before query completed";
      for (var h = 0; h < worker.messageHandlers.length; h++) {
        worker.messageHandlers[h]({
          type: "query_error",
          error: fallbackMsg,
          exitCode: 0,
          stderr: worker._stderrBuf || null,
          _fallback: true,
        });
      }
    }
    cleanupWorker(worker);
    if (worker._exitResolve) {
      worker._exitResolve();
      worker._exitResolve = null;
    }
  });

  worker.connection = child.stdio[3] || null;
  if (worker.connection) {
    readChannel(worker.connection);
  } else {
    failStart(new Error("no channel to it was made"));
    worker.kill();
  }

  return worker;
}

// Resolves when the worker is ready. A start that fails or stalls ends the
// worker, so nothing is left running behind the error.
function awaitReady(worker, label, linuxUser) {
  var timer;
  var stalled = new Promise(function(_, reject) {
    timer = setTimeout(function() {
      console.warn("[yoke/claude] " + label + " ready timeout (30s) for " + linuxUser + " — spawn may have stalled");
      reject(new Error(label + " ready timeout: worker did not become ready within 30s"));
    }, 30000);
  });
  return Promise.race([worker.readyPromise, stalled]).then(function() {
    clearTimeout(timer);
  }, function(e) {
    clearTimeout(timer);
    worker.kill();
    throw e;
  });
}

// Testable seam: the exact logic the exit handler uses to reject readyPromise
// and build the error object when the worker dies before becoming ready.
// Exported as _test_handleWorkerEarlyExit so tests can call the real function
// rather than inlining a copy — reverting the _readyReject call in the exit
// handler will break those tests. (lr-a7e7)
function _test_handleWorkerEarlyExit(worker, code, signal) {
  if (!worker.ready && worker._readyReject) {
    var readyErr = new Error(
      "Worker exited before ready (code=" + code + ", signal=" + signal + ")" +
      (worker._stderrBuf ? ". stderr: " + worker._stderrBuf.trim() : "")
    );
    worker._readyReject(readyErr);
    worker._readyResolve = null;
    worker._readyReject = null;
  }
}

function cleanupWorker(worker) {
  console.log("[yoke/claude] cleanupWorker() called, pid=" + (worker.process ? worker.process.pid : "?") + " stack=" + new Error().stack.split("\n").slice(1, 4).join(" | "));
  if (worker._abortTimeout) { clearTimeout(worker._abortTimeout); worker._abortTimeout = null; }
  if (worker.connection && !worker.connection.destroyed) {
    try { worker.connection.end(); } catch (e) {}
  }
  worker.ready = false;
}

function serializeWorkerValue(value, seen) {
  if (value == null) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "undefined") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString("base64");

  if (!seen) seen = new WeakSet();
  if (typeof value === "object") {
    if (seen.has(value)) return undefined;
    seen.add(value);
  }

  if (Array.isArray(value)) {
    var arr = [];
    for (var i = 0; i < value.length; i++) {
      var item = serializeWorkerValue(value[i], seen);
      if (item !== undefined) arr.push(item);
    }
    return arr;
  }

  var out = {};
  var keys = Object.keys(value);
  for (var j = 0; j < keys.length; j++) {
    var key = keys[j];
    var child = serializeWorkerValue(value[key], seen);
    if (child !== undefined) out[key] = child;
  }
  return out;
}

// --- Worker QueryHandle ---
// Wraps worker IPC into the same async iterable + control interface as the
// in-process QueryHandle. This allows processQueryStream to iterate a worker
// query identically to an in-process query.
//
// It has no runUserShellCommand: a worker exists only in OS-user mode, where a
// command the person typed must not run as the daemon's user, so the method stays
// absent and a caller sees an adapter without it.

function createWorkerQueryHandle(worker, canUseTool, onElicitation, callMcpTool) {
  // Async iterable state
  var iterQueue = [];
  var iterWaiting = null;
  var iterEnded = false;
  var iterError = null;

  // Pending request/response correlation for handle methods that need a
  // result from the worker (e.g. rewindFiles). Each entry is keyed by a
  // requestId and holds { resolve, reject } of the in-flight Promise.
  // These three tables are keyed by ids the worker echoes back, so they have
  // no prototype to answer for "constructor" or "__proto__".
  var pendingRewinds = Object.create(null);

  function failPendingRewinds() {
    Object.keys(pendingRewinds).forEach(function (requestId) {
      var pending = pendingRewinds[requestId];
      delete pendingRewinds[requestId];
      pending.reject(new Error("The Claude query ended before the rewind was answered"));
    });
  }

  // Same correlation for cancelQueuedMessage. A query that ends first leaves
  // nothing to cancel, so its pending requests reject (failPendingCancels).
  var pendingCancels = Object.create(null);

  function failPendingCancels() {
    Object.keys(pendingCancels).forEach(function (requestId) {
      var pending = pendingCancels[requestId];
      delete pendingCancels[requestId];
      pending.reject(new Error("The Claude query ended before the message could be cancelled"));
    });
  }

  // Subagent reads answered by the worker; a query that ends first rejects
  // what is still open.
  var subagentRequests = taskControl.createRequestTable("The Claude query ended before the subagent request was answered");

  // Runtime controls (MCP, plugins, output styles, hooks) answered by the
  // worker, rejected the same way when the query ends first.
  var runtimeRequests = taskControl.createRequestTable("The Claude query ended before the request was answered");

  // Same correlation for interruptKeepingQueued.
  var pendingInterrupts = Object.create(null);

  function failPendingInterrupts() {
    Object.keys(pendingInterrupts).forEach(function (requestId) {
      var pending = pendingInterrupts[requestId];
      delete pendingInterrupts[requestId];
      pending.reject(new Error("The Claude query ended before the interrupt was answered"));
    });
  }

  // lr-f22787: same correlation pattern as pendingRewinds, for setModel.
  // Without this, an invalid/unentitled model ID sent to a worker session
  // failed silently — the worker-side handleSetModel() (claude-worker.js)
  // already caught the SDK rejection and reported it via a "worker_error"
  // message, but the daemon-side setModel() below returned
  // Promise.resolve() immediately without ever waiting for that reply, so
  // the failure had no path back to the caller (sdk-bridge.js's setModel,
  // then project-sessions.js) to surface to the user.
  var pendingSetModel = Object.create(null);

  // Same correlation for setEffort: the returned promise settles on the
  // worker's real outcome, or rejects when the worker never answers.
  var pendingSetEffort = Object.create(null);
  var SET_EFFORT_TIMEOUT_MS = 15000;

  function settleSetEffort(requestId, error) {
    var pending = pendingSetEffort[requestId];
    if (!pending) return;
    delete pendingSetEffort[requestId];
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  // The worker's query is over: no pending effort change can still land.
  function failPendingEfforts() {
    Object.keys(pendingSetEffort).forEach(function (requestId) {
      settleSetEffort(requestId, new Error("The Claude query ended before the effort change took effect"));
    });
  }

  // Same correlation for setPermissionMode/setToolPolicy, so a mode the vendor
  // refuses rejects here with the vendor's errorClass, as it does in-process.
  // A worker that never answers rejects without an errorClass: a silence is
  // not the vendor's refusal and must not be recorded as one.
  var pendingSetPermissionMode = Object.create(null);
  var SET_PERMISSION_MODE_TIMEOUT_MS = 15000;

  function settleSetPermissionMode(requestId, error) {
    var pending = pendingSetPermissionMode[requestId];
    if (!pending) return;
    delete pendingSetPermissionMode[requestId];
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  function failPendingPermissionModes() {
    Object.keys(pendingSetPermissionMode).forEach(function (requestId) {
      settleSetPermissionMode(requestId, new Error("The Claude query ended before the permission mode change took effect"));
    });
  }

  function requestPermissionMode(mode) {
    var requestId = crypto.randomUUID();
    return new Promise(function(resolve, reject) {
      var timer = setTimeout(function() {
        settleSetPermissionMode(requestId, new Error("The Claude worker did not confirm the permission mode change"));
      }, SET_PERMISSION_MODE_TIMEOUT_MS);
      pendingSetPermissionMode[requestId] = { resolve: resolve, reject: reject, timer: timer };
      try {
        worker.send({ type: "set_permission_mode", requestId: requestId, mode: mode });
      } catch (e) {
        settleSetPermissionMode(requestId, e);
      }
    });
  }

  // "<kind>:<worker prompt id>" -> AbortController whose signal is handed to
  // the daemon-side callback, so the daemon-side prompt ends when the worker
  // stops waiting for it: its own timeout, the SDK cancelling the callback,
  // or the worker's query ending.
  var promptAborts = Object.create(null);
  // The kinds of prompt a worker may cancel.
  var CANCELLABLE_PROMPTS = ["permission", "ask_user", "elicitation"];

  // A worker's error may be any value; one that is no text cannot name an Error.
  function workerErrorText(error, otherwise) {
    return typeof error === "string" && error ? error : otherwise;
  }

  function abortPrompt(key, reason) {
    var ac = promptAborts[key];
    if (ac) ac.abort(reason);
  }

  function abortAllPrompts() {
    Object.keys(promptAborts).forEach(function (key) { abortPrompt(key); });
  }

  // Relays one worker prompt to a daemon-side callback and its answer back.
  // The abort entry lives exactly as long as the callback is pending, on
  // every path out of it.
  function relayPrompt(key, ask, reply, label) {
    var ac = new AbortController();
    promptAborts[key] = ac;
    var pending;
    try {
      pending = Promise.resolve(ask(ac.signal));
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending
      .then(reply)
      .catch(function (e) {
        console.error("[yoke/claude] " + label + " send failed:", (e && e.message) || e);
      })
      .finally(function () {
        if (promptAborts[key] === ac) delete promptAborts[key];
      });
  }

  function pushToIter(value) {
    if (iterEnded) return;
    if (iterWaiting) {
      var resolve = iterWaiting;
      iterWaiting = null;
      resolve({ value: value, done: false });
    } else {
      iterQueue.push(value);
    }
  }

  function endIter() {
    if (iterEnded) return;
    iterEnded = true;
    if (iterWaiting) {
      var resolve = iterWaiting;
      iterWaiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  function errorIter(err) {
    if (iterEnded) return;
    iterEnded = true;
    iterError = err;
    if (iterWaiting) {
      var reject = iterWaiting;
      iterWaiting = null;
      // We stored the reject function below; for simplicity, use a combined approach
      reject({ error: err });
    }
  }

  // Set up message handler on the worker
  worker.onMessage(function(msg) {
    switch (msg.type) {
      case "sdk_event":
        pushToIter(sayInterrupted(handle, flattenEvent(msg.event)));
        break;

      case "permission_request":
        if (canUseTool) {
          relayPrompt("permission:" + msg.requestId, function (signal) {
            return canUseTool(msg.toolName, msg.input, permissionRelay.toCanUseToolOptions(msg, signal));
          }, function (result) {
            worker.send({ type: "permission_response", requestId: msg.requestId, result: result });
          }, "permission_response");
        }
        break;

      // The worker stopped waiting for a prompt; ending it daemon-side keeps
      // a card from offering an answer that can no longer take effect. The
      // worker no longer sends this on its own (the prompt registry bounds
      // an unanswered prompt); the mapping stays for a worker that does.
      case "permission_expired":
        abortPrompt("permission:" + msg.requestId, "expired");
        break;

      case "prompt_cancelled":
        if (CANCELLABLE_PROMPTS.indexOf(msg.kind) === -1 || typeof msg.id !== "string" || !msg.id) {
          console.warn("[yoke/claude] prompt_cancelled ignored, it names no prompt: kind is " + typeof msg.kind + ", id is " + typeof msg.id);
          break;
        }
        abortPrompt(msg.kind + ":" + msg.id);
        break;

      case "ask_user_request":
        if (canUseTool) {
          relayPrompt("ask_user:" + msg.toolUseId, function (signal) {
            return canUseTool("AskUserQuestion", msg.input, {
              toolUseID: msg.toolUseId,
              agentID: msg.agentID,
              signal: signal,
            });
          }, function (result) {
            worker.send({ type: "ask_user_response", toolUseId: msg.toolUseId, result: result });
          }, "ask_user_response");
        }
        break;

      case "elicitation_request":
        if (onElicitation) {
          relayPrompt("elicitation:" + msg.requestId, function (signal) {
            return onElicitation({
              serverName: msg.serverName,
              message: msg.message,
              mode: msg.mode,
              url: msg.url,
              elicitationId: msg.elicitationId,
              requestedSchema: msg.requestedSchema,
            }, { signal: signal });
          }, function (result) {
            worker.send({ type: "elicitation_response", requestId: msg.requestId, result: result });
          }, "elicitation_response");
        }
        break;

      case "mcp_tool_call":
        if (callMcpTool) {
          callMcpTool(msg.serverName, msg.toolName, msg.args || {}).then(function(result) {
            worker.send({ type: "mcp_tool_result", requestId: msg.requestId, result: result });
          }).catch(function(e) {
            worker.send({
              type: "mcp_tool_result",
              requestId: msg.requestId,
              error: (e && e.message) ? e.message : String(e),
            });
          });
        }
        break;

      case "context_usage":
      case "permission_mode_changed":
        // Yield these as _worker_meta events so processQueryStream can handle them
        pushToIter({ type: "_worker_meta", subtype: msg.type, data: msg });
        if (msg.type === "permission_mode_changed") settleSetPermissionMode(msg.requestId, null);
        break;

      case "effort_changed":
        pushToIter({ type: "_worker_meta", subtype: msg.type, data: msg });
        settleSetEffort(msg.requestId, null);
        break;

      case "model_changed":
        // lr-f22787: still yielded as a _worker_meta event (unchanged
        // consumer contract for sdk-bridge.js), AND resolves the pending
        // setModel() promise correlated by requestId, if present. Older
        // worker builds that don't echo requestId simply leave the pending
        // map untouched — pushToIter below is unaffected either way.
        pushToIter({ type: "_worker_meta", subtype: msg.type, data: msg });
        if (msg.requestId && pendingSetModel[msg.requestId]) {
          var smOk = pendingSetModel[msg.requestId];
          delete pendingSetModel[msg.requestId];
          smOk.resolve();
        }
        break;

      case "worker_error":
        // A failure of an in-flight set_effort request is reported by the
        // rejection of setEffort() alone: also yielding it as a _worker_meta
        // event would show the operator the same error twice.
        if (msg.requestId && pendingSetEffort[msg.requestId]) {
          settleSetEffort(msg.requestId, new Error(workerErrorText(msg.error, "Failed to set effort")));
          break;
        }
        // Likewise a refused permission mode: the rejection carries the
        // vendor's errorClass to the caller and is the only report.
        if (msg.requestId && pendingSetPermissionMode[msg.requestId]) {
          var pmErr = new Error(workerErrorText(msg.error, "Failed to set permission mode"));
          if (msg.errorClass) pmErr.errorClass = msg.errorClass;
          settleSetPermissionMode(msg.requestId, pmErr);
          break;
        }
        // Yielded as a _worker_meta event (unchanged consumer contract), AND
        // rejects the pending setModel() promise when this worker_error
        // belongs to an in-flight set_model request (lr-f22787). A
        // permission-mode failure carries no requestId and so never matches
        // a pendingSetModel entry.
        pushToIter({ type: "_worker_meta", subtype: msg.type, data: msg });
        if (msg.requestId && pendingSetModel[msg.requestId]) {
          var smErr = pendingSetModel[msg.requestId];
          delete pendingSetModel[msg.requestId];
          smErr.reject(new Error(workerErrorText(msg.error, "Failed to set model")));
        }
        break;

      case "cancel_message_response": {
        var cp = pendingCancels[msg.requestId];
        if (cp) {
          delete pendingCancels[msg.requestId];
          if (msg.error) cp.reject(new Error(msg.error));
          else cp.resolve(msg.cancelled === true);
        }
        break;
      }

      case "interrupt_response": {
        var ip = pendingInterrupts[msg.requestId];
        if (ip) {
          delete pendingInterrupts[msg.requestId];
          if (msg.error) ip.reject(new Error(msg.error));
          else ip.resolve(receiptOf(msg.receipt));
        }
        break;
      }

      case taskControl.LIST_RESPONSE:
      case taskControl.MESSAGES_RESPONSE:
        subagentRequests.settle(msg);
        break;

      case runtimeControl.RESPONSE:
        runtimeRequests.settle(msg);
        break;

      case "rewind_files_response": {
        var rp = pendingRewinds[msg.requestId];
        if (rp) {
          delete pendingRewinds[msg.requestId];
          if (msg.error) rp.reject(new Error(msg.error));
          else rp.resolve(msg.result);
        }
        break;
      }

      case "query_done":
        console.log("[yoke/claude] IPC query_done received, pid=" + (worker.process ? worker.process.pid : "?"));
        worker._queryEnded = true;
        // The worker's query is over; nothing in it waits for an answer.
        abortAllPrompts();
        failPendingEfforts();
        failPendingPermissionModes();
        failPendingCancels();
        failPendingInterrupts();
        failPendingRewinds();
        subagentRequests.failAll();
        runtimeRequests.failAll();
        endIter();
        break;

      case "query_error": {
        console.log("[yoke/claude] IPC query_error received, pid=" + (worker.process ? worker.process.pid : "?") + " _fallback=" + !!msg._fallback + " _queryEnded=" + worker._queryEnded + " error=" + (msg.error || "").substring(0, 100));
        // Skip fallback errors from exit handler if we already handled the real one
        if (msg._fallback && worker._queryEnded) break;
        worker._queryEnded = true;
        abortAllPrompts();
        failPendingEfforts();
        failPendingPermissionModes();
        failPendingCancels();
        failPendingRewinds();
        subagentRequests.failAll();
        runtimeRequests.failAll();
        var err = new Error(msg.error || "Worker query error");
        err.exitCode = msg.exitCode;
        err.stderr = msg.stderr;
        // Also store the worker stderr buffer for when msg.stderr is empty
        if (!msg.stderr && worker._stderrBuf) {
          err.stderr = worker._stderrBuf.trim();
        }
        errorIter(missingConversation.mark(err));
        break;
      }
    }
  });

  var handle = {
    // Opaque adapter state: contains worker reference and exit promise
    _adapterState: {
      worker: worker,
      exitPromise: worker.exitPromise,
    },

    [Symbol.asyncIterator]: function() {
      return {
        next: function() {
          // Check for error first
          if (iterError) {
            return Promise.reject(iterError);
          }
          if (iterQueue.length > 0) {
            var item = iterQueue.shift();
            if (item && item.error && iterEnded) {
              // This was an error signal
              return Promise.reject(item.error);
            }
            return Promise.resolve({ value: item, done: false });
          }
          if (iterEnded) {
            if (iterError) return Promise.reject(iterError);
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise(function(resolve, reject) {
            iterWaiting = function(result) {
              if (result && result.error) {
                reject(result.error);
              } else {
                resolve(result);
              }
            };
          });
        },
      };
    },

    pushMessage: function(text, images, initiator, messageId, peer) {
      worker.send({ type: "push_message", content: buildUserMessage(text, images, initiator, messageId, peer) });
    },

    // Same contract as the in-process handle, answered by the worker, which
    // holds the SDK query. Correlated by requestId like rewindFiles.
    cancelQueuedMessage: function(messageId) {
      var requestId = crypto.randomUUID();
      return new Promise(function(resolve, reject) {
        pendingCancels[requestId] = { resolve: resolve, reject: reject };
        try {
          worker.send({ type: "cancel_message", requestId: requestId, messageId: messageId });
        } catch (e) {
          delete pendingCancels[requestId];
          reject(e);
        }
      });
    },

    // Same contract as the in-process handle, answered by the worker.
    interruptKeepingQueued: function() {
      var requestId = crypto.randomUUID();
      return new Promise(function(resolve, reject) {
        pendingInterrupts[requestId] = { resolve: resolve, reject: reject };
        try {
          worker.send({ type: "interrupt_query", requestId: requestId });
        } catch (e) {
          delete pendingInterrupts[requestId];
          reject(e);
        }
      });
    },

    // lr-f22787: correlated by requestId (mirrors rewindFiles below) so the
    // returned promise reflects the worker's real outcome — a rejected
    // model ID rejects this promise instead of resolving immediately
    // regardless of whether the SDK accepted it.
    setModel: function(model) {
      var requestId = crypto.randomUUID();
      return new Promise(function(resolve, reject) {
        pendingSetModel[requestId] = { resolve: resolve, reject: reject };
        try {
          worker.send({ type: "set_model", requestId: requestId, model: model });
        } catch (e) {
          delete pendingSetModel[requestId];
          reject(e);
        }
      });
    },

    setEffort: function(effort) {
      var requestId = crypto.randomUUID();
      return new Promise(function(resolve, reject) {
        var timer = setTimeout(function() {
          settleSetEffort(requestId, new Error("The Claude worker did not confirm the effort change"));
        }, SET_EFFORT_TIMEOUT_MS);
        pendingSetEffort[requestId] = { resolve: resolve, reject: reject, timer: timer };
        try {
          worker.send({ type: "set_effort", requestId: requestId, effort: effort });
        } catch (e) {
          settleSetEffort(requestId, e);
        }
      });
    },

    setToolPolicy: function(policy) {
      var mode = policy === "allow-all" ? "bypassPermissions" : "default";
      return requestPermissionMode(mode);
    },

    setPermissionMode: function(mode) {
      return requestPermissionMode(mode);
    },

    stopTask: function(taskId) {
      worker.send({ type: "stop_task", taskId: taskId });
      return Promise.resolve();
    },

    // Same contract as the in-process handle, read by the worker (the
    // transcript files are its user's).
    listSubagents: function(sessionId, opts) {
      return subagentRequests.request(worker, "list_subagents", { sessionId: sessionId, opts: opts || {} });
    },

    getSubagentMessages: function(sessionId, agentId, opts) {
      return subagentRequests.request(worker, "get_subagent_messages", { sessionId: sessionId, agentId: agentId, opts: opts || {} });
    },

    getContextUsage: function() {
      return Promise.resolve(null);
    },

    // lr-d91ecf: per-query supportedModels() removed — see the matching
    // comment in createQueryHandle above. This stub never round-tripped
    // through worker IPC and had no caller.

    abort: function() {
      console.log("[yoke/claude] ABORT sent to worker pid=" + (worker.process ? worker.process.pid : "?"));
      worker._abortSent = true;
      try { worker.send({ type: "abort" }); } catch (e) {}
      // If the worker doesn't finish within 5s (e.g. subagent stuck), force-kill it.
      // The worker exit handler will dispatch a fallback query_error and send done.
      if (worker._abortTimeout) clearTimeout(worker._abortTimeout);
      worker._abortTimeout = setTimeout(function() {
        if (worker.process && !worker.process.killed) {
          console.log("[yoke/claude] Abort timeout: force-killing worker pid=" + (worker.process ? worker.process.pid : "?"));
          try { process.kill(-worker.process.pid, "SIGKILL"); } catch (e) {}
        }
      }, 5000);
    },

    close: function() {
      // End the iterator
      endIter();
      // Send end_messages to worker
      worker.send({ type: "end_messages" });
    },

    endInput: function() {
      worker.send({ type: "end_messages" });
    },

    // Claude SDK specific: rewind files to a previous state. The in-process
    // handle calls rawQuery.rewindFiles directly; the worker variant has to
    // hop through IPC and correlate the response by requestId.
    rewindFiles: function(uuid, opts) {
      var requestId = crypto.randomUUID();
      return new Promise(function(resolve, reject) {
        pendingRewinds[requestId] = { resolve: resolve, reject: reject };
        try {
          worker.send({ type: "rewind_files", requestId: requestId, uuid: uuid, opts: opts || {}, awaitQuery: true });
        } catch (e) {
          delete pendingRewinds[requestId];
          reject(e);
        }
      });
    },
  };

  // Same controls as the in-process handle, run by the worker that holds the
  // SDK query (and the OS user's settings files).
  runtimeControl.attachMethods(handle, function(method, args) {
    if (worker._queryEnded) return Promise.reject(new Error("This session has no live Claude query."));
    return runtimeRequests.request(worker, runtimeControl.REQUEST, { method: method, args: args });
  });

  // The worker reads its messages in order, so it interrupts before the abort
  // that follows. The answer matches no pending request and is left.
  attachStop(handle, function () {
    worker.send({ type: "interrupt_query", requestId: crypto.randomUUID(), cancelQueued: true });
  });

  return handle;
}


// --- Model enrichment (lr-af9d66) ---
//
// stream.supportedModels() (SDK >=0.3.x) returns rich ModelInfo objects, not
// bare ID strings — verified directly against the live CLI (claude-agent-sdk
// 0.3.173 / claudeCodeVersion 2.1.173): every entry carries at minimum
// {value, displayName, description}, and MAY carry supportsEffort,
// supportedEffortLevels, supportsAdaptiveThinking, supportsFastMode,
// supportsAutoMode. A model the vendor says nothing about for a given field
// (e.g. haiku today reports no effort/thinking keys at all) omits that key
// entirely rather than sending false — so "vendor said no" and "vendor said
// nothing" are different wire shapes, and must stay distinguishable through
// enrichment rather than being silently collapsed into the same boolean.
//
// enrichClaudeModel is the ONE place that resolves "vendor said nothing" to
// a concrete UI value (see FAIL-OPEN rationale below) — do not duplicate
// this fallback decision elsewhere.
//
// The historical claim that this branch was unreachable (bare ID strings
// only) does not hold against the currently pinned SDK version; see PR body
// for the reproduction. Kept as a defensive plain-string branch below in case
// a future SDK/CLI combination or a worker-relayed shape ever regresses to
// bare strings.

// Fallback-only (lr-af9d66, same discipline as KNOWN_CONTEXT_WINDOWS and
// CODEX_DEFAULT_MODELS — lr-d91ecf): consulted only when a model's
// supportedEffortLevels is absent or empty in the vendor response. A
// vendor-reported list always wins outright when present (see
// enrichClaudeModel below) — this table exists purely to cover the case
// where the vendor reports no levels at all, not as the primary source.
var CLAUDE_EFFORT_LEVELS = effortControl.EFFORT_LEVELS;

// Display name, thinking/effort capability heuristics, and family/version
// parsing all live in ../../model-families.js (lr-d91ecf) — the single
// shared location also consumed by the frontend (settings-defaults.js,
// app-panels.js) via its ESM twin, lib/public/modules/model-families.js.
// No hardcoded per-ID display-name table: claudeDisplayName derives the
// label from the parsed family + version, so an ID this code has never seen
// still gets a sane label with zero code changes here.
var claudeDisplayName = modelFamilies.claudeDisplayName;
var claudeModelSupportsThinking = modelFamilies.claudeModelSupportsThinking;
var claudeModelSupportsEffort = modelFamilies.claudeModelSupportsEffort;

/**
 * Resolve a capability flag from vendor-reported data, falling back to the
 * family-substring heuristic when the vendor field is absent OR malformed.
 *
 * FAIL-OPEN, BY DESIGN (lr-af9d66): when the vendor is silent, this resolves
 * to whatever the heuristic says (which itself defaults to true for any
 * unrecognized family — see model-families.js:153-161). A brand-new family
 * the parser has never seen therefore gets full capabilities on day one with
 * zero code change, the same property lr-e03635 built for latest/older
 * tiering. The alternative (fail-closed: unknown === unsupported) would
 * silently strip thinking/effort from every new tier until someone updates
 * the parser, which is worse than an occasional false positive on a model
 * that turns out not to support a flag — the operator-observed case (fable)
 * is a fail-open success story, not a bug. This function is the ONLY place
 * that makes that call; do not re-derive it elsewhere.
 *
 * STRICT BOOLEAN, BY DESIGN: a present field is only trusted as a real
 * vendor determination when it is literally `true` or `false`. A present
 * field holding a truthy-but-non-boolean value (a string, a number, an
 * object) is treated the SAME as an absent field — vendor silence, not a
 * "supported" reading via loose `!!` coercion. This is deliberate, not an
 * oversight: lr-af9d66's whole thesis is that "vendor said nothing" must
 * stay distinguishable from "vendor made a real determination" rather than
 * collapsing into one boolean. A malformed value is closer to "we received
 * garbage we don't understand" than to an affirmative "yes" — coercing it
 * to true would silently reintroduce the same indistinguishability at the
 * value layer that hasOwnProperty already fixed at the key-presence layer.
 *
 * @param {object} model - rich model object from the vendor
 * @param {string} vendorField - field name the vendor actually uses (e.g. "supportsAdaptiveThinking")
 * @param {function(string): boolean} heuristic - family-substring fallback (model-families.js)
 * @param {string} value - raw model ID, passed to the heuristic
 * @returns {boolean}
 */
function resolveClaudeCapability(model, vendorField, heuristic, value) {
  if (Object.prototype.hasOwnProperty.call(model, vendorField)) {
    var reported = model[vendorField];
    if (reported === true || reported === false) return reported;
    // Present but not a real boolean — treat as vendor silence, not "yes".
  }
  return heuristic(value);
}

/**
 * True iff `levels` is a non-empty array of strings — the shape
 * enrichClaudeModel requires before trusting it over the static fallback.
 * A malformed value (non-array, empty array, or an array containing a
 * non-string entry) is rejected wholesale rather than partially trusted;
 * see resolveClaudeCapability's doc comment for why "malformed" is treated
 * as "vendor didn't tell us," not coerced into a partial truth.
 * @param {*} levels
 * @returns {boolean}
 */
function isValidEffortLevelsList(levels) {
  if (!Array.isArray(levels) || levels.length === 0) return false;
  for (var i = 0; i < levels.length; i++) {
    if (typeof levels[i] !== "string") return false;
  }
  return true;
}

/**
 * Enrich a raw model ID string (or passthrough if already object) into a rich
 * model descriptor object.
 * @param {string|object} model
 * @returns {{ value, displayName, supportsEffort, supportedEffortLevels, supportsThinking }}
 */
function enrichClaudeModel(model) {
  // Already a rich object — passthrough but ensure all fields present
  if (model && typeof model === "object") {
    var v = model.value || "";
    // Vendor displayName (e.g. "Fable", "Sonnet") is a bare family label with
    // no version — pass description through to claudeDisplayName so the
    // fallback derivation (used when displayName is absent) can recover a
    // real version number from it for an alias-only value (lr-5c07ce).
    var vendorDescription = typeof model.description === "string" ? model.description : "";
    var enriched = {
      value: v,
      displayName: model.displayName || claudeDisplayName(v, vendorDescription),
      // supportsEffort: vendor field name matches ours — no translation needed.
      supportsEffort: resolveClaudeCapability(model, "supportsEffort", claudeModelSupportsEffort, v),
      // supportedEffortLevels: reported list wins outright when present,
      // non-empty, AND every entry is a string — the same "malformed reads
      // as silence, not as a real determination" rule as
      // resolveClaudeCapability above, applied to an array shape instead of
      // a boolean one. CLAUDE_EFFORT_LEVELS is the documented fallback-only
      // static table (lr-af9d66 tertiary item — see its declaration above).
      supportedEffortLevels: isValidEffortLevelsList(model.supportedEffortLevels)
        ? model.supportedEffortLevels
        : CLAUDE_EFFORT_LEVELS,
      // supportsThinking: the vendor's actual field is "supportsAdaptiveThinking"
      // (confirmed against the live CLI — see the enrichment comment above).
      // "supportsThinking" is also checked for forward/backward compat in case
      // a future or older CLI build uses that name instead.
      supportsThinking: Object.prototype.hasOwnProperty.call(model, "supportsThinking")
        ? resolveClaudeCapability(model, "supportsThinking", claudeModelSupportsThinking, v)
        : resolveClaudeCapability(model, "supportsAdaptiveThinking", claudeModelSupportsThinking, v),
    };
    // Vendor-reported description, shown by the model picker. Omitted (not
    // empty) when the vendor sends none or a non-string, so a surface can
    // test for presence.
    if (vendorDescription) enriched.description = vendorDescription;
    // supportsFastMode / supportsAutoMode: same strict-boolean rule as
    // resolveClaudeCapability, but with no heuristic fallback — vendor
    // silence (absent or non-boolean) omits the key so "vendor said no"
    // stays distinguishable from "vendor said nothing".
    if (model.supportsFastMode === true || model.supportsFastMode === false) enriched.supportsFastMode = model.supportsFastMode;
    if (model.supportsAutoMode === true || model.supportsAutoMode === false) enriched.supportsAutoMode = model.supportsAutoMode;
    // isLatest is derived across the whole model list (enrichClaudeModels),
    // not per-model — but preserve an explicitly-set value on passthrough so
    // a caller that already computed tiering isn't silently overridden.
    if (Object.prototype.hasOwnProperty.call(model, "isLatest")) enriched.isLatest = model.isLatest;
    // lr-f22787: fromCatalog marks an entry that came from the release-time
    // generated catalog rather than the vendor's live enumeration — the
    // picker uses this to show a small non-blocking "Catalog" marker (PR
    // body point (c): shown, never hidden, but visually distinguished from
    // a live-confirmed-current entry).
    if (model.fromCatalog) enriched.fromCatalog = true;
    // lr-f22787 (coordinator follow-up): carry the retired/deprecated
    // marking applied by model-catalog.js's applyRetiredMarking straight
    // through enrichment — these fields are set upstream (mergeStaticCatalog
    // in this file), not derived here, so this is a passthrough, not a
    // second source of truth.
    if (model.status) enriched.status = model.status;
    if (model.isRetired) enriched.isRetired = true;
    if (model.isDeprecated) enriched.isDeprecated = true;
    if (model.disabled) enriched.disabled = true;
    return enriched;
  }
  // Plain string — defensive fallback, see enrichment comment above for why
  // this is not expected to be the live path against current SDK versions.
  var value = String(model || "");
  return {
    value: value,
    displayName: claudeDisplayName(value),
    supportsEffort: claudeModelSupportsEffort(value),
    supportedEffortLevels: CLAUDE_EFFORT_LEVELS,
    supportsThinking: claudeModelSupportsThinking(value),
  };
}

// --- Latest/older tier derivation (lr-e03635) ---
//
// No hardcoded model IDs or names: the split is derived purely from the ID
// pattern (family substring + numeric version ordering). A model release
// that lands with a higher version number in an already-known family, or as
// a brand-new family, is automatically "latest" with zero code changes here.
//
// Parsing/derivation itself lives in ../../model-families.js (lr-d91ecf) —
// the shared location also consumed by the frontend's ESM twin
// (lib/public/modules/model-families.js). Do not add another copy elsewhere.

var deriveClaudeLatestTiers = modelFamilies.deriveClaudeLatestTiers;

// --- Static catalog merge (lr-f22787) ---
//
// The live vendor list (`models` below) only ever contains the current
// alias set (opus/sonnet/haiku/fable) — see model-catalog.js's header
// comment for the full empirical trail. Older, still-runnable versioned IDs
// (e.g. claude-opus-4-5) come from a release-time-generated catalog file
// (lib/generated/claude-model-catalog.json) merged in here, BEFORE tiering,
// so catalog-only entries flow through exactly the same enrichment/
// latest-older derivation as live entries — no separate code path, no
// separate display logic. A catalog read failure (missing/corrupt file)
// degrades to "no extra entries merged," never an exception — see
// loadClaudeModelCatalog's doc comment.
// lr-d3817f: retired entries are filtered out of the CATALOG before merge
// (never just marked/disabled — see model-catalog.js's header comment and
// filterSelectableCatalogModels) so they never reach the live list on any
// surface, collapsed or expanded.
function mergeStaticCatalog(models) {
  var catalog = modelCatalog.loadClaudeModelCatalog();
  if (!catalog.ok || !catalog.models.length) return models;
  var selectable = modelCatalog.filterSelectableCatalogModels(catalog.models);
  if (!selectable.length) return models;
  var merged = modelCatalog.mergeModelCatalog(models, selectable);
  // Deprecated (not retired) entries still get their marker — they still
  // run, so they stay in the list, just visually distinguished.
  return modelCatalog.applyRetiredMarking(merged);
}

// enrichClaudeModels stays a PURE function of its input list (lr-e03635/
// lr-af9d66/lr-5c07ce regression tests call it directly with a closed-world
// synthetic model list and assert on that exact set — merging in
// filesystem-backed catalog data unconditionally inside this function would
// silently change what those tests are asserting against, which is exactly
// the "never modify existing tests" rule this repo enforces). Static catalog
// merging + alias reconciliation live in the separate wrapper below,
// enrichClaudeModelsWithCatalog, which ONLY the real adapter.init()/
// warmup_done code paths call — the one place a live vendor list actually
// needs augmenting with release-time-generated data.
function enrichClaudeModels(models) {
  if (!models || !models.length) return models;
  var latestTiers = deriveClaudeLatestTiers(models);
  var result = [];
  for (var i = 0; i < models.length; i++) {
    var enriched = enrichClaudeModel(models[i]);
    if (!Object.prototype.hasOwnProperty.call(enriched, "isLatest")) {
      enriched.isLatest = latestTiers[enriched.value] !== false;
    }
    result.push(enriched);
  }
  return result;
}

// lr-f22787 (behavior corrected by lr-d3817f): the real adapter-facing
// entry point. Merges the release-time static catalog so the "Older
// models" disclosure can offer real, still-runnable versioned IDs the
// vendor's live enumeration never lists — see model-catalog.js's header
// comment for why supportedModels() alone is not the full universe
// (lr-f22787's original motivation, still valid).
//
// lr-d3817f CORRECTION: the collapsed/default view must show the vendor's
// own alias list EXACTLY as it rendered before lr-f22787 touched this path
// — Default/Opus/Fable/Sonnet/Haiku, never a raw versioned catalog ID, and
// never an alias whose value has been silently substituted for a concrete
// ID (the old reconcileAliasesWithCatalogIds — removed). Achieving that
// means the live alias list and the catalog-only list are TIERED AS TWO
// COMPLETELY SEPARATE GROUPS, not just enriched together and patched
// after the fact by family/version comparison:
//   - every live-sourced entry is forced isLatest:true (mirroring the
//     pre-lr-f22787 world, where the live list had nothing else to compare
//     against within its own family) — the collapsed tier is ALWAYS
//     exactly the live alias set, regardless of what versions the catalog
//     happens to contain (even a catalog entry that would otherwise be the
//     numerically highest version in its family must NOT bump a live
//     alias out of, or itself into, the collapsed tier).
//   - every catalog-sourced entry is forced isLatest:false — it always
//     belongs in the "Older models" expansion, never the collapsed view,
//     even if it happens to be the highest version the catalog knows
//     about for its family. The alias already occupies that family's
//     collapsed slot.
function enrichClaudeModelsWithCatalog(models) {
  if (!models || !models.length) return models;
  var withCatalog = mergeStaticCatalog(models);
  var enriched = enrichClaudeModels(withCatalog);
  for (var i = 0; i < enriched.length; i++) {
    enriched[i].isLatest = !enriched[i].fromCatalog;
  }
  return enriched;
}


// What supportedModels() returned, as the vendor reported it, goes to the vendor
// catalog and fixes the family list. The release-time catalog entries that
// enrichClaudeModelsWithCatalog merges in are not a vendor report and stay out.
// An empty or failed listing reports nothing, so the family fallback stays.
function reportLiveModels(models) {
  if (!Array.isArray(models) || models.length === 0) return;
  vendorCatalog.report("claude", { models: models });
  modelFamilies.setClaudeModelFamilies(models);
}

// --- Adapter factory ---

// The resolved path is a file the vendor's own updater replaces in place (or a
// symlink it repoints), so a path resolved once at adapter creation runs the
// new build on the next spawn. See vendor-cli-update.js.
var resolveClaudeBinaryPath = require("../claude-binary").resolveClaudeBinaryPath;

function createClaudeAdapter(opts) {
  var _cwd = (opts && opts.cwd) || process.cwd();
  var _cachedModels = [];
  var _claudeBinaryPath = resolveClaudeBinaryPath();

  // Path to the worker script (for OS-level user isolation)
  var workerScriptPath = path.join(__dirname, "claude-worker.js");

  var adapter = {
    vendor: "claude",

    // Path to worker script (sdk-bridge uses this to spawn worker processes)
    workerScriptPath: workerScriptPath,

    /**
     * Return cached list of supported models.
     * @returns {Promise<string[]>}
     */
    supportedModels: function() {
      return Promise.resolve(_cachedModels.slice());
    },

    /**
     * Create a tool server from runtime-agnostic definitions.
     * Synchronous because MCP servers are created during project setup.
     *
     * @param {object} def
     * @param {string} def.name
     * @param {string} def.version
     * @param {Array} def.tools - [{ name, description, inputSchema, handler }]
     * @returns {object|null} Opaque MCP server config
     */
    createToolServer: function(def) {
      var sdk = loadSDKSync();
      if (!sdk || !sdk.createSdkMcpServer || !sdk.tool) {
        console.error("[yoke/claude] SDK not available for createToolServer");
        return null;
      }

      var sdkTools = [];
      for (var i = 0; i < def.tools.length; i++) {
        var t = def.tools[i];
        sdkTools.push(sdk.tool(t.name, t.description, t.inputSchema, t.handler));
      }
      return sdk.createSdkMcpServer({
        name: def.name,
        version: def.version,
        tools: sdkTools,
      });
    },

    /**
     * Create a new query. Returns a QueryHandle (async iterable + control methods).
     *
     * If adapterOptions.CLAUDE.linuxUser is set, creates a worker-based query.
     * Otherwise, creates an in-process query.
     *
     * The caller must push the first message via handle.pushMessage()
     * and then iterate the handle for events.
     *
     * @param {object} queryOpts
     * @param {string}   [queryOpts.cwd]
     * @param {string}   [queryOpts.systemPrompt]
     * @param {string}   [queryOpts.model]
     * @param {string}   [queryOpts.effort]
     * @param {object}   [queryOpts.toolServers]  - mcpServers config object
     * @param {Function} [queryOpts.canUseTool]
     * @param {Function} [queryOpts.onElicitation]
     * @param {string}   [queryOpts.resumeSessionId]
     * @param {AbortController} [queryOpts.abortController] - Phase 3: pass full controller
     * @param {object}   [queryOpts.adapterOptions] - { CLAUDE: { ... } }
     * @returns {Promise<QueryHandle>}
     */
    createQuery: async function(queryOpts) {
      var co = (queryOpts.adapterOptions && queryOpts.adapterOptions.CLAUDE) || {};
      var linuxUser = co.linuxUser;

      // Worker path: OS-level user isolation
      if (linuxUser) {
        return createWorkerQuery(queryOpts, co, linuxUser);
      }

      // In-process path
      var sdk = await loadSDK();
      var mq = createMessageQueue();
      var ac = queryOpts.abortController || new AbortController();

      // Build SDK-specific options
      var sdkOptions = {
        cwd: queryOpts.cwd || _cwd,
        abortController: ac,
      };
      if (_claudeBinaryPath) sdkOptions.pathToClaudeCodeExecutable = _claudeBinaryPath;

      // YOKE standard options -> SDK options
      if (queryOpts.systemPrompt) sdkOptions.systemPrompt = queryOpts.systemPrompt;
      if (queryOpts.model) sdkOptions.model = queryOpts.model;
      if (queryOpts.effort) sdkOptions.effort = queryOpts.effort;
      if (queryOpts.toolServers) sdkOptions.mcpServers = queryOpts.toolServers;
      if (queryOpts.canUseTool) sdkOptions.canUseTool = queryOpts.canUseTool;
      if (queryOpts.onElicitation) sdkOptions.onElicitation = queryOpts.onElicitation;
      if (queryOpts.resumeSessionId) sdkOptions.resume = queryOpts.resumeSessionId;
      if (queryOpts.newSessionId) sdkOptions.sessionId = queryOpts.newSessionId;

      // Claude-specific options from adapterOptions.CLAUDE
      if (co.settingSources) sdkOptions.settingSources = co.settingSources;
      if (co.includePartialMessages != null) sdkOptions.includePartialMessages = co.includePartialMessages;
      if (co.enableFileCheckpointing != null) sdkOptions.enableFileCheckpointing = co.enableFileCheckpointing;
      if (co.extraArgs) sdkOptions.extraArgs = co.extraArgs;
      if (co.promptSuggestions != null) sdkOptions.promptSuggestions = co.promptSuggestions;
      if (co.agentProgressSummaries != null) sdkOptions.agentProgressSummaries = co.agentProgressSummaries;
      if (co.agent) sdkOptions.agent = co.agent;
      if (co.agents) sdkOptions.agents = co.agents;
      // lr-5bd7: systemPrompt from co (adapterOptions.CLAUDE) takes precedence over
      // queryOpts.systemPrompt so named-agent body injection wins over caller defaults.
      if (co.systemPrompt) sdkOptions.systemPrompt = co.systemPrompt;
      if (co.thinking) sdkOptions.thinking = co.thinking;
      if (co.betas && co.betas.length > 0) sdkOptions.betas = co.betas;
      if (co.permissionMode) sdkOptions.permissionMode = co.permissionMode;
      if (co.resumeSessionAt) sdkOptions.resumeSessionAt = co.resumeSessionAt;
      if (co.settings) sdkOptions.settings = co.settings;

      // options.env REPLACES the subprocess environment, so the query is handed
      // the whole environment (the process's own, the Settings variables, and
      // the product identity and host declaration), not the additions.
      sdkOptions.env = turnInitiator.claudeProcessEnv(process.env, queryOpts.runtimeEnv, queryOpts.identity, queryOpts.sessionRef, queryOpts.features);

      var rawQuery = sdk.query({ prompt: mq, options: sdkOptions });
      return createQueryHandle(rawQuery, mq, ac, sdkOptions.env);
    },

    // --- Session management ---
    // These delegate to SDK module-level functions.

    // A call that names an account (os-users mode) is made by a process of that
    // account, in its home; any other is made here.

    getSessionInfo: function(sessionId, sessionOpts) {
      var account = accountOf(sessionOpts);
      if (account) return onAccount(account, "info", { id: sessionId, dir: sessionOpts.dir });
      return loadSDK().then(function(sdk) {
        return sdk.getSessionInfo(sessionId, sessionOpts);
      });
    },

    listSessions: function(sessionOpts) {
      var account = accountOf(sessionOpts);
      if (account) return onAccount(account, "list", { dir: sessionOpts.dir });
      return loadSDK().then(function(sdk) {
        return sdk.listSessions(sessionOpts);
      });
    },

    // Subagent transcripts of a session with no live query (capability
    // backgroundTasks); a live query answers through its own handle.
    listSubagents: function(sessionId, opts) {
      var account = accountOf(opts);
      if (account) return onAccount(account, "subagents", { id: sessionId, options: taskControl.readOptions(opts) });
      return loadSDK().then(function(sdk) { return taskControl.listSubagents(sdk, sessionId, opts); });
    },

    getSubagentMessages: function(sessionId, agentId, opts) {
      var account = accountOf(opts);
      if (account) return onAccount(account, "subagentMessages", { id: sessionId, agentId: agentId, options: taskControl.readOptions(opts) });
      return loadSDK().then(function(sdk) { return taskControl.getSubagentMessages(sdk, sessionId, agentId, opts); });
    },

    renameSession: function(sessionId, title, sessionOpts) {
      var account = accountOf(sessionOpts);
      if (account) return onAccount(account, "rename", { id: sessionId, title: title, dir: sessionOpts.dir });
      return loadSDK().then(function(sdk) {
        return sdk.renameSession(sessionId, title, sessionOpts);
      });
    },

    forkSession: function(sessionId, sessionOpts) {
      var account = accountOf(sessionOpts);
      var forked = account
        ? onAccount(account, "fork", { id: sessionId, dir: sessionOpts.dir, upToMessageId: sessionOpts.upToMessageId })
        : loadSDK().then(function(sdk) { return sdk.forkSession(sessionId, sessionOpts); });
      return forked.catch(function(err) { throw missingConversation.mark(err); });
    },

    // --- Internal (Phase 3 transition) ---
    // These are NOT part of the YOKE interface. They exist to support
    // incremental migration and will be removed in later phases.

    /**
     * Get the raw SDK module (async). Used by sdk-message-processor.js during transition.
     * @returns {Promise<object>}
     */
    _loadSDK: loadSDK,
  };

  // --- Worker query creation (internal) ---

  async function createWorkerQuery(queryOpts, claudeOpts, linuxUser) {
    var workerCwd = queryOpts.cwd || _cwd;

    // Check for previous worker state (reuse pattern)
    var workerState = claudeOpts._workerState;
    var worker;
    var reusingWorker = false;

    // Wait for previous worker exit if needed
    if (workerState && workerState.exitPromise && !workerState.worker) {
      await Promise.race([
        workerState.exitPromise,
        new Promise(function(resolve) { setTimeout(resolve, 3000); }),
      ]);
    }

    // Reuse existing worker if alive
    if (workerState && workerState.worker && workerState.worker.ready &&
        workerState.worker.process && !workerState.worker.process.killed) {
      worker = workerState.worker;
      reusingWorker = true;
      // Clear old message handlers so they don't fire for the new query
      worker.messageHandlers = [];
      worker._queryEnded = false;
      worker._abortSent = false;
    } else {
      worker = spawnWorker(linuxUser, workerScriptPath, workerCwd);
    }

    // Create the worker query handle (sets up message handler on worker)
    var handle = createWorkerQueryHandle(worker, queryOpts.canUseTool, queryOpts.onElicitation, queryOpts.callMcpTool);

    // Wait for worker to be ready before sending query_start. The bounded wait
    // covers a worker that stalls without the process dying.
    if (!reusingWorker) {
      await awaitReady(worker, "Worker", linuxUser);
    }

    // Build serializable query options (no callbacks, no AbortController)
    var queryOptions = {
      cwd: workerCwd,
    };
    if (claudeOpts.settingSources) queryOptions.settingSources = claudeOpts.settingSources;
    if (claudeOpts.includePartialMessages != null) queryOptions.includePartialMessages = claudeOpts.includePartialMessages;
    if (claudeOpts.enableFileCheckpointing != null) queryOptions.enableFileCheckpointing = claudeOpts.enableFileCheckpointing;
    if (claudeOpts.extraArgs) queryOptions.extraArgs = claudeOpts.extraArgs;
    if (claudeOpts.promptSuggestions != null) queryOptions.promptSuggestions = claudeOpts.promptSuggestions;
    if (claudeOpts.agentProgressSummaries != null) queryOptions.agentProgressSummaries = claudeOpts.agentProgressSummaries;
    if (claudeOpts.agent) queryOptions.agent = claudeOpts.agent;
    if (claudeOpts.agents) queryOptions.agents = claudeOpts.agents;
    // lr-5bd7: forward systemPrompt to the worker so named-agent body injection reaches the SDK.
    if (claudeOpts.systemPrompt) queryOptions.systemPrompt = claudeOpts.systemPrompt;
    if (claudeOpts.thinking) queryOptions.thinking = claudeOpts.thinking;
    if (claudeOpts.betas && claudeOpts.betas.length > 0) queryOptions.betas = claudeOpts.betas;
    if (claudeOpts.permissionMode) queryOptions.permissionMode = claudeOpts.permissionMode;
    if (claudeOpts.settings) queryOptions.settings = claudeOpts.settings;
    // The worker lays these over its own environment (the OS user's), then
    // hands the SDK the complete result.
    if (runtimeEnv.hasOverlay(queryOpts.runtimeEnv)) queryOptions.runtimeEnv = queryOpts.runtimeEnv;
    // Present only when an identity provider is configured; the worker adds the
    // delivery directory to the Claude process's environment.
    if (queryOpts.identity) queryOptions.identity = queryOpts.identity;
    // The console's reference to this session; the worker adds it to the environment.
    if (queryOpts.sessionRef) queryOptions.sessionRef = queryOpts.sessionRef;
    // The choices only: the worker turns them into variables from its own
    // account's environment and settings file.
    if (queryOpts.features) queryOptions.features = queryOpts.features;

    if (queryOpts.toolServerDescriptors) queryOptions.mcpServerDescriptors = queryOpts.toolServerDescriptors;
    if (queryOpts.model) queryOptions.model = queryOpts.model;
    if (queryOpts.effort) queryOptions.effort = queryOpts.effort;
    if (queryOpts.resumeSessionId) queryOptions.resume = queryOpts.resumeSessionId;
    if (queryOpts.newSessionId) queryOptions.sessionId = queryOpts.newSessionId;
    if (claudeOpts.resumeSessionAt) queryOptions.resumeSessionAt = claudeOpts.resumeSessionAt;

    // query_start carries no prompt: the caller pushes the first message with
    // handle.pushMessage() and, for a single turn, ends the input with
    // handle.endInput(). Both may reach the worker while it is still loading the
    // SDK, and it holds them for this query.
    worker.send({
      type: "query_start",
      prompt: null,
      options: queryOptions,
      originalHome: claudeOpts.originalHome || null,
      projectPath: claudeOpts.projectPath || null,
      _perfT0: claudeOpts._perfT0 || Date.now(),
    });

    return handle;
  }

  adapter.init = async function(initOpts) {
    var linuxUser = initOpts && initOpts.linuxUser;
    if (!linuxUser) {
      // In-process warmup
      var sdk = await loadSDK();
      var ac = new AbortController();
      // The caller's signal reaches the same controller, so the project that
      // owns this warmup can end it while its child is starting.
      var callerSignal = initOpts && initOpts.signal;
      // Removed when the warmup ends: the caller's signal outlives it, and a
      // later abort has nothing left here to end.
      var forwardAbort = function () { ac.abort(); };
      if (callerSignal) {
        if (callerSignal.aborted) ac.abort();
        else callerSignal.addEventListener("abort", forwardAbort, { once: true });
      }
      var mq = createMessageQueue();
      mq.push({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
      mq.end();

      var warmupOptions = {
        cwd: (initOpts && initOpts.cwd) || _cwd,
        settingSources: ["user", "project", "local"],
        abortController: ac,
        settings: { disableAllHooks: true },
      };
      if (_claudeBinaryPath) warmupOptions.pathToClaudeCodeExecutable = _claudeBinaryPath;

      // The warmup starts the same CLI a query does, so it gets the same environment.
      warmupOptions.env = turnInitiator.claudeProcessEnv(process.env, initOpts && initOpts.runtimeEnv);

      var result = {
        models: [],
        defaultModel: "",
        skills: [],
        slashCommands: [],
        fastModeState: null,
        capabilities: claudeCapabilities(),
      };

      try {
        var stream = sdk.query({ prompt: mq, options: warmupOptions });

        for await (var msg of stream) {
          if (msg.type === "system" && msg.subtype === "init") {
            result.skills = msg.skills || [];
            result.defaultModel = msg.model || "";
            result.slashCommands = msg.slash_commands || [];
            result.fastModeState = msg.fast_mode_state || null;

            try {
              var models = await stream.supportedModels();
              reportLiveModels(models);
              result.models = enrichClaudeModelsWithCatalog(models || []);
              _cachedModels = result.models;
            } catch (e) {
              // supportedModels may fail, models list will be empty
            }

            // The init event names the commands; supportedCommands() carries
            // their description, argument hint and aliases. On failure the
            // names stand.
            try {
              var commands = await stream.supportedCommands();
              if (Array.isArray(commands) && commands.length > 0) result.slashCommands = commands;
            } catch (e) {
              // The plain names from init are used; say why the details are missing.
              console.error("[claude-adapter] supportedCommands failed, using names only: " + (e && e.message ? e.message : e));
            }

            ac.abort();
            break;
          }
        }
      } catch (e) {
        if (e && e.name !== "AbortError" && !(e.message && e.message.indexOf("aborted") !== -1)) {
          throw e;
        }
      } finally {
        if (callerSignal) callerSignal.removeEventListener("abort", forwardAbort);
      }

      return result;
    }

    // Worker-based warmup
    var worker;
    var workerCwd = (initOpts && initOpts.cwd) || _cwd;
    try {
      worker = spawnWorker(linuxUser, workerScriptPath, workerCwd);
    } catch (e) {
      throw new Error("Failed to spawn warmup worker for " + linuxUser + ": " + (e.message || e));
    }

    // The caller's signal ends the worker and its group; the promise settles
    // (as an abort) only once the group is gone.
    var aborting = null;
    var settleAborted = null;
    function abortedError() { return Object.assign(new Error("Warmup aborted"), { name: "AbortError" }); }
    var workerSignal = initOpts && initOpts.signal;
    var onWorkerAbort = null;
    // The listener belongs to this warmup only. The signal outlives it (it is
    // the project's), so a later abort must not act on a worker whose group
    // has ended and whose id may have been reused.
    function detachAbort() {
      if (workerSignal && onWorkerAbort) workerSignal.removeEventListener("abort", onWorkerAbort);
    }
    if (workerSignal) {
      onWorkerAbort = function() {
        aborting = worker.reap();
        if (settleAborted) settleAborted();
      };
      if (workerSignal.aborted) onWorkerAbort();
      else workerSignal.addEventListener("abort", onWorkerAbort, { once: true });
    }

    try {
      await awaitReady(worker, "Warmup worker", linuxUser);
    } catch (e) {
      detachAbort();
      if (aborting) {
        await aborting;
        throw abortedError();
      }
      cleanupWorker(worker);
      throw new Error("Warmup worker failed to connect: " + (e.message || e));
    }
    if (aborting) {
      detachAbort();
      await aborting;
      throw abortedError();
    }

    var warmupOptions = { cwd: workerCwd, settingSources: ["user", "project", "local"], settings: { disableAllHooks: true } };
    if (_claudeBinaryPath) warmupOptions.pathToClaudeCodeExecutable = _claudeBinaryPath;
    if (initOpts && runtimeEnv.hasOverlay(initOpts.runtimeEnv)) warmupOptions.runtimeEnv = initOpts.runtimeEnv;

    return new Promise(function(resolve, reject) {
      var warmupDone = false;
      settleAborted = function() {
        if (warmupDone) return;
        warmupDone = true;
        aborting.then(function() { reject(abortedError()); });
      };

      worker.onMessage(function(msg) {
        if (msg.type === "warmup_done" && !warmupDone) {
          warmupDone = true;
          var r = msg.result || {};
          reportLiveModels(r.models);
          var enrichedModels = enrichClaudeModelsWithCatalog(r.models || []);
          _cachedModels = enrichedModels;
          resolve({
            models: enrichedModels,
            defaultModel: r.model || "",
            skills: r.skills || [],
            slashCommands: r.slashCommands || [],
            fastModeState: r.fastModeState || null,
            capabilities: claudeCapabilities(),
          });
          worker.kill();
        } else if (msg.type === "warmup_error" && !warmupDone) {
          warmupDone = true;
          worker.kill();
          reject(new Error(msg.error || "Warmup failed"));
        }
      });

      worker.send({ type: "warmup", options: warmupOptions });
    }).finally(detachAbort);
  };

  return adapter;
}

module.exports = {
  createClaudeAdapter: createClaudeAdapter,
  createMessageQueue: createMessageQueue,
  _test_handleWorkerEarlyExit: _test_handleWorkerEarlyExit,
  // Test seam: the worker spawn site itself, so a test can capture what it
  // starts without driving a whole query (test/os-users-spawn-as-user-lr-8212d6.test.js).
  _test_spawnWorker: spawnWorker,
  // Test seam for hop-A diagnostic routing (lr-0868): allows test/diagnostic-routing-lr-0868.test.js
  // to call flattenEvent directly without spawning a worker process.
  _test_flattenEvent: flattenEvent,
  // Test seams for lr-e03635 latest/older model tiering: exercise the pure
  // enrichment/derivation functions directly without spinning up the SDK.
  _test_enrichClaudeModels: enrichClaudeModels,
  _test_enrichClaudeModel: enrichClaudeModel,
  _test_deriveClaudeLatestTiers: deriveClaudeLatestTiers,
  // Test seams for lr-f22787 (behavior corrected by lr-d3817f): static
  // catalog merge, exercised directly without touching the filesystem-
  // backed catalog loader or spinning up the SDK. (Alias/description
  // reconciliation, reconcileAliasesWithCatalogIds, was removed by
  // lr-d3817f — the collapsed picker view must show the vendor's own
  // alias untouched, not a substituted concrete ID.)
  _test_mergeStaticCatalog: mergeStaticCatalog,
  _test_enrichClaudeModelsWithCatalog: enrichClaudeModelsWithCatalog,
  // Test seams: drive the in-process query handle over a fake SDK Query and
  // the worker IPC relay over a fake worker.
  _test_createQueryHandle: createQueryHandle,
  // Test seam: the SDK module the in-process handle and adapter reads go
  // through (a fake with the module-level reads), or null to load the real one.
  _test_setSdk: function(sdk) { _sdkPromise = sdk ? Promise.resolve(sdk) : null; },
  _test_createWorkerQueryHandle: createWorkerQueryHandle,
  _test_buildShellTranscriptMessage: buildShellTranscriptMessage,
  _test_parsePlanUsage: parsePlanUsage,
};

