var usersModule = require("./users");
var { notifyFor } = require("./notify");
var { takeTurnAutomated } = require("./turn-initiator");
var activityFeed = require("./activity-feed");
var { notifyAuthRequired } = require("./auth-required-notify");
var { discoverWorkflows } = require("./sdk-workflow-discovery");
var { buildEnrichedSlashCommands, discoveryAs } = require("./sdk-slash-enrichment");
var { promptsFor } = require("./prompt-registry");
var sessionActivity = require("./session-activity");
var queuedChat = require("./queued-chat");
var yokeRegistry = require("./yoke").registry;
var usageStore = require("./usage-store");
var planUsageReader = require("./plan-usage-reader").createPlanUsageReader();

var { authRequiredFacts } = require("./vendor-auth");
var sessionReclaim = require("./session-reclaim");
var { oneLine } = require("./prompt-label");
var backgroundTasks = require("./session-background-tasks");
var taskPanel = require("./session-task-panel");
var sessionRuntimeState = require("./session-runtime-state");
var sessionCapabilities = require("./session-capabilities");
var { isAgentDispatchTool } = require("./agent-dispatch-tool");
var { bumpLastActivity } = require("./activity-clock");
var { refreshContextUsage } = require("./context-usage");
var { createLiveContextThrottle } = require("./live-context");
var { isSafeSessionId } = require("./session-id");
var { logField } = require("./log-field");

// Only the Claude CLI is known to report rate limits on change alone; for any
// other vendor the absence of an event says nothing about the value.
function confirmsUsageByResult(vendor) {
  return vendor === "claude";
}

// Only a successful result counts as confirmation: a failed or interrupted turn
// is weak evidence that the CLI saw a fresh rate-limit response.
function isSuccessfulResult(parsed) {
  return !!parsed && parsed.subtype === "success";
}

// Source names of the activity tokens an agent with the activityTokens
// trait holds for its own tool and thinking blocks.
var TOOL_ACTIVITY_SOURCE = "agent-tool";
var THINKING_ACTIVITY_SOURCE = "agent-thinking";

var ID_NOT_TAKEN_LINE = "The agent uses a conversation id that the console did not take. What is said from here on may be missing for the agent when this session is started again.";
var NOT_SAVED_LINE = "This conversation is not being saved: the console did not take the conversation id its agent uses. Anything said now is kept only until this session ends and is not here after a restart. To keep it, start a new session.";

// How the console drives the session's agent (an adapter trait, not a
// capability: nothing a session or connection negotiates). A vendor that is not
// registered has no traits.
function sessionHasTrait(session, trait) {
  return yokeRegistry.traitOf(session.vendor, trait);
}

function formatTokens(n) {
  return n >= 1000 ? Math.round(n / 1000) + "k" : String(n);
}

function compactionNoticeText(ev) {
  // Name only the trigger the vendor reported; any other value is left unnamed
  // rather than guessed.
  var triggerName = ev.trigger === "manual" ? "manual" : ev.trigger === "auto" ? "automatic" : null;
  var text = "Context compacted" + (triggerName ? " (" + triggerName + ")" : "");
  if (typeof ev.preTokens === "number" && typeof ev.postTokens === "number") {
    text += ": " + formatTokens(ev.preTokens) + " to " + formatTokens(ev.postTokens) + " tokens";
  } else if (typeof ev.preTokens === "number") {
    text += ": was " + formatTokens(ev.preTokens) + " tokens";
  }
  return text + ".";
}

function attachMessageProcessor(ctx) {
  var sm = ctx.sm;
  var send = ctx.send;
  var slug = ctx.slug;
  var pushModule = ctx.pushModule;
  var getSDK = ctx.getSDK;
  var adapter = ctx.adapter;
  var cwd = ctx.cwd;
  var onProcessingChanged = ctx.onProcessingChanged;
  var onTurnDone = ctx.onTurnDone;
  var refreshAiTitle = ctx.refreshAiTitle || null;
  var onTeamCreate = ctx.onTeamCreate || null;
  var onTeamDelete = ctx.onTeamDelete || null;
  var onAgentSeen = ctx.onAgentSeen || null;
  var opts = ctx.opts;
  var discoverSkillsWithMeta = ctx.discoverSkillsWithMeta;
  var mergeSkillsWithMeta = ctx.mergeSkillsWithMeta;
  // lr-3ccc78 — resolves the session owner's home on a shared multi-user
  // daemon; returns null (falls back to REAL_HOME) in single-user mode.
  var resolveSessionHome = ctx.resolveSessionHome || function () { return null; };
  // In os-users mode, the person a session's files are read for; else null.
  var sessionPerson = ctx.sessionPerson || null;
  // Allows callers (and tests) to inject a mock; falls back to the real implementation.
  var discoverWorkflowsFn = ctx.discoverWorkflows || discoverWorkflows;

  function sendAndRecord(session, obj) {
    sm.sendAndRecord(session, obj);
  }

  // A Task or Agent dispatch names the sub-agent it starts in subagent_type; the
  // roster records that name exactly as the call gave it.
  function observeSubagent(session, toolName, input) {
    if (!onAgentSeen || !isAgentDispatchTool(toolName) || !input) return;
    if (typeof input.subagent_type !== "string" || !input.subagent_type) return;
    onAgentSeen({ key: input.subagent_type, source: "subagent", project: slug, sessionId: String(session.localId) });
  }

  // session.taskIdMap is keyed by the Task's tool-use id (the parentToolId
  // task_started carries) and holds the SDK's task id; the registry tracks
  // Tasks by that same tool-use id. At a turn boundary the mapping is kept
  // for every Task the registry still tracks, so a still-running sub-agent's
  // later task_updated and task_notification correlate; Task liveness itself
  // is the registry's.
  function retainTaskIdMap(session) {
    var tracked = promptsFor(sm).trackedTaskIds(session);
    var next = {};
    for (var parentToolId in (session.taskIdMap || {})) {
      if (tracked[parentToolId]) next[parentToolId] = session.taskIdMap[parentToolId];
    }
    session.taskIdMap = next;
  }

  // Whether a tool_result block is the launch acknowledgement of a tracked
  // background Task. The discriminator is the SDK's structured tool output
  // (parsed.asyncLaunch, from tool_use_result.status "async_launched"), never
  // the result text. When both sides name the agent id they must agree, so a
  // launch of one agent cannot be mistaken for the ack of another.
  function isBackgroundLaunchAck(session, parsed, toolUseId) {
    if (!parsed.asyncLaunch) return false;
    if (!promptsFor(sm).isTaskTracked(session, toolUseId)) return false;
    var knownAgentId = session.taskIdMap ? session.taskIdMap[toolUseId] : null;
    return !(parsed.asyncLaunch.agentId && knownAgentId && parsed.asyncLaunch.agentId !== knownAgentId);
  }

  function buildToolResultMsg(block) {
    var resultText = "";
    var resultImages = [];
    if (typeof block.content === "string") {
      resultText = block.content;
    } else if (Array.isArray(block.content)) {
      resultText = block.content
        .filter(function(c) { return c.type === "text"; })
        .map(function(c) { return c.text; })
        .join("\n");
      for (var ri = 0; ri < block.content.length; ri++) {
        var rc = block.content[ri];
        if (rc.type === "image" && rc.source) {
          resultImages.push({
            mediaType: rc.source.media_type,
            data: rc.source.data,
          });
        }
      }
    }
    var msg = {
      type: "tool_result",
      id: block.tool_use_id,
      content: resultText,
      is_error: block.is_error || false,
    };
    if (resultImages.length > 0) msg.images = resultImages;
    return msg;
  }

  function sendToSession(session, obj) {
    sm.sendToSession(session, obj);
  }

  // The task set just changed: every client of the session is told the list as
  // it now stands (a no-op for an agent without background tasks).
  function publishTaskPanel(session) {
    taskPanel.publish(sm, session, adapter && adapter.vendor, slug);
  }

  // lr-9bcd7b: server activity registry wiring. Acquire/release a token in
  // lib/session-activity.js and broadcast the SESSION LIST only on a real
  // 0->1 / 1->0 transition of the derived active boolean (the chattiness
  // mitigation the spec makes mandatory — a Task tool starting/progressing
  // while another source is already active must not trigger a broadcast).
  //
  // session.isProcessing itself is intentionally left as a legacy write in
  // parallel (see the 'result' handler below) rather than fully retired in
  // this pass — see this task's PR body for the explicit shadow-mode
  // boundary and what's deferred to lr-66c118.
  function acquireActivity(session, token, info) {
    var result = sessionActivity.acquireToken(session, token, info);
    if (result.changed) sm.broadcastSessionList();
    return result;
  }

  function releaseActivity(session, token) {
    var result = sessionActivity.releaseToken(session, token);
    if (result.changed) sm.broadcastSessionList();
    return result;
  }

  // Activity-token parity wiring for an agent with the activityTokens
  // trait (Codex, lib/yoke/adapters/codex.js). Such an agent has no
  // subagent concept -- ordinary tool_start/thinking_start there are NOT a
  // backgrounded Task the way Claude's Task tool is, so this does not (and
  // must not) fabricate a Task lifecycle. What it DOES need: its
  // tool_start/thinking_start/tool_result/result already ride through this
  // same shared processor, but unlike Claude, it has no equivalent of the
  // turn-wide isProcessing=true covering ordinary tool activity implicitly --
  // acquiring an explicit token here is how its activity becomes visible to
  // the derived isProcessing/picker-dot path at all. Gated on the capability
  // so this stays independent of Claude's own widened acquisition below
  // (block_stop) -- the two kinds of agent acquire tokens through different
  // yokeType branches (tool_start here vs. block_stop for Claude) and neither
  // path double-acquires the other's tokens.
  //
  // Release happens on tool_result (per-token, matching Claude's tool_result
  // release) OR at the turn's result event, which releases EVERY still-live
  // token of these sources for this session at once -- a catch-all so a
  // thinking block (which such an agent ends via its own top-level
  // thinking_stop event that this shared processor does not otherwise
  // dispatch) is never left acquired past the end of its own turn. This
  // mirrors Claude's task_notification acting as a second, idempotent drain
  // path for a token that tool_result might not otherwise catch.
  function releaseAllAgentActivity(session) {
    var sources = sessionActivity.listActiveSources(session);
    for (var i = 0; i < sources.length; i++) {
      if (sources[i].source === TOOL_ACTIVITY_SOURCE || sources[i].source === THINKING_ACTIVITY_SOURCE) {
        releaseActivity(session, sources[i].token);
      }
    }
  }

  // lr-9bcd7b / lr-255e residual #2: the SDK 'result' handler used to clear
  // session.isProcessing UNCONDITIONALLY, with no check for a still-running
  // backgrounded Task — the exact defect that made every session/project/
  // recent picker's green dot go dark the instant a subagent started (picker
  // dots read session.isProcessing directly — lib/sessions.js
  // mapSessionForClient). Now: only clear isProcessing when the activity
  // registry agrees nothing else is live for this session (e.g. no
  // backgrounded Task still running). If the registry disagrees (something
  // is still active), isProcessing stays true — this is the shadow-mode
  // reconciliation called for in the PR body: the legacy field is kept in
  // sync with the new derived source of truth at its known-wrong write site,
  // rather than either fully retiring session.isProcessing (too large a diff
  // for this pass) or leaving this specific site unconditionally wrong (the
  // one residual this task exists to fix).
  // A turn's 'result' is the boundary after which no tool call of that turn can
  // still be running; only a tracked background agent outlives it. A tool call
  // that never got its tool_result (denied, or cut off in a query that stays
  // open across turns) left a current-generation token that nothing else
  // releases before the next query, and the re-derivation below then reported
  // an idle session as running a turn on every surface that reads the flag.
  function releaseTurnActivity(session) {
    var live = session.activeTaskToolIds || {};
    var sources = sessionActivity.listActiveSources(session);
    for (var i = 0; i < sources.length; i++) {
      if (!live[sources[i].token]) releaseActivity(session, sources[i].token);
    }
  }

  function setIsProcessingFromRegistry(session) {
    session.isProcessing = sessionActivity.isSessionActive(session);
  }

  function getModelsForVendor(vendor) {
    if (vendor && sm.modelsByVendor && sm.modelsByVendor[vendor]) return sm.modelsByVendor[vendor];
    return sm.availableModels || [];
  }

  function toolActivityTextForSubagent(name, input) {
    if (name === "Bash" && input && input.description) return input.description;
    if (name === "Read" && input && input.file_path) return "Reading " + input.file_path.split("/").pop();
    if (name === "Edit" && input && input.file_path) return "Editing " + input.file_path.split("/").pop();
    if (name === "Write" && input && input.file_path) return "Writing " + input.file_path.split("/").pop();
    if (name === "Grep" && input && input.pattern) return "Searching for " + input.pattern;
    if (name === "Glob" && input && input.pattern) return "Finding " + input.pattern;
    if (name === "WebSearch" && input && input.query) return "Searching: " + input.query;
    if (name === "WebFetch") return "Fetching URL...";
    if (isAgentDispatchTool(name) && input && input.description) return input.description;
    return "Running " + name + "...";
  }


  // Maps a rate-limit bucket id to a predicate on the model string.
  // null means "applies to all models in the vendor" (e.g. five_hour, seven_day).
  var BUCKET_MODEL_PREDICATES = {
    "five_hour": null,
    "seven_day": null,
    "seven_day_sonnet": function (m) { return /sonnet/i.test(m || ""); },
    "seven_day_opus":   function (m) { return /opus/i.test(m || ""); },
    // Future: "seven_day_haiku": function (m) { return /haiku/i.test(m || ""); }
  };

  function bucketBlocksModel(bucketType, model) {
    if (!bucketType) return false;
    if (!(bucketType in BUCKET_MODEL_PREDICATES)) {
      // Unknown bucket — be conservative and treat as blocking.
      return true;
    }
    var pred = BUCKET_MODEL_PREDICATES[bucketType];
    if (pred === null) return true; // vendor-wide
    return pred(model);
  }

  function processSubagentMessage(session, parsed) {
    var parentId = parsed.parentToolUseId;
    var content = parsed.content;
    if (!Array.isArray(content)) return;

    // lr-f36626: a backgrounded Task's own stream activity is genuine session
    // activity even though the parent turn's isProcessing is false while the
    // dispatch-loop sits WAITING on the child (root cause: the idle reaper in
    // sdk-bridge.js only ever saw the two top-level turn/query bump sites, so
    // a session correctly waiting on a live child looked identical to an
    // abandoned one and got reaped out from under it). Bumping here — the
    // same field the reaper compares against — means a genuinely progressing
    // child keeps the parent session non-idle for as long as it keeps
    // producing output; a dead/silent child stops bumping and the session
    // still times out and is reaped normally (no blanket "never reap if a
    // child is registered" rule — see startIdleReaper in sdk-bridge.js).
    bumpLastActivity(session, "subagent-stream", slug);
    sessionReclaim.noteAgentKind(session, parsed.agentId, parsed.subagentType);

    if (parsed.messageRole === "assistant") {
      // Extract tool_use blocks from sub-agent assistant messages
      for (var i = 0; i < content.length; i++) {
        var block = content[i];
        if (block.type === "tool_use") {
          // Ownership decides the scope of any prompt this tool raises: a
          // sub-agent's prompt outlives the parent's turn and query.
          promptsFor(sm).noteSubagentTool(session, block.id, parentId);
          var activityText = toolActivityTextForSubagent(block.name, block.input);
          sendAndRecord(session, {
            type: "subagent_tool",
            parentToolId: parentId,
            toolName: block.name,
            toolId: block.id,
            text: activityText,
          });
        } else if (block.type === "thinking") {
          sendAndRecord(session, {
            type: "subagent_activity",
            parentToolId: parentId,
            text: "Thinking...",
          });
        } else if (block.type === "text" && block.text) {
          sendAndRecord(session, {
            type: "subagent_activity",
            parentToolId: parentId,
            text: "Writing response...",
          });
        }
      }
    }
    // user messages with parentToolUseId contain tool_results -- skip silently
  }

  // Builds the palette list from what the agent reported (plain names at init,
  // SlashCommand objects in a commands-changed push), keeps it on the session
  // manager and sends it to the clients.
  function publishSlashCommands(session, reported) {
    var turn = session.commandsAsked = (session.commandsAsked || 0) + 1;
    // In os-users mode the lists are read as the session's person first. A list
    // read for an owner the session no longer has, for a session that ended, or
    // overtaken by a later one is dropped.
    var person = sessionPerson ? sessionPerson(session) : null;
    if (!person) return sendSlashCommands(session, reported, {});
    var ownerId = session.ownerId;
    var ends = session.endCount;
    discoveryAs(person, cwd).then(function (found) {
      if (turn !== session.commandsAsked || ownerId !== session.ownerId || ends !== session.endCount) return;
      if (session.destroying || sm.sessions.get(session.localId) !== session) return;
      sendSlashCommands(session, reported, found);
    }).catch(function (e) {
      console.error("[sdk-message-processor] command list for session " + session.localId + " failed:", e && e.message || e);
    });
  }

  function sendSlashCommands(session, reported, read) {
    // Delegate to shared enrichment helper (lr-cf84). Pass ctx-injected
    // discovery functions so tests can mock filesystem reads as before.
    var vendor = usageStore.usageVendorFor(session, adapter);
    var _enrichFns = {
      discoverSkillsWithMeta: read.discoverSkillsWithMeta || (typeof discoverSkillsWithMeta === "function" ? discoverSkillsWithMeta : undefined),
      mergeSkillsWithMeta: typeof mergeSkillsWithMeta === "function" ? mergeSkillsWithMeta : undefined,
      discoverWorkflows: read.discoverWorkflows || discoverWorkflowsFn,
      homeOverride: read.discoverSkillsWithMeta ? null : resolveSessionHome(session),
      hiddenBuiltins: sessionCapabilities.capabilitiesFor(sm, vendor).terminalOnlyCommands,
      known: session.slashCommands || sm.slashCommands,
    };
    // Kept on the session: a project-wide list let whichever session reported
    // last decide the palette other sessions got on a switch or a reconnect.
    // sm.slashCommands stays the warmup list the session falls back to.
    session.slashCommands = buildEnrichedSlashCommands(reported, cwd, _enrichFns);
    // Only the clients on this session hear its list: a project-wide send let a
    // background session's init or commands-changed push replace the palette of
    // a client viewing another session.
    sendToSession(session, { type: "slash_commands", commands: session.slashCommands });
  }

  // Live only: a mid-turn figure goes to the clients on the session and is never
  // recorded, so a replay can never show one after the turn's own figure.
  var liveContext = createLiveContextThrottle(sendToSession);

  // Gives the session the id its agent reports. A refusal is said and logged
  // once, until an id is taken again.
  function takeReportedSessionId(session, id) {
    // A caller with no session manager behind it has no other session to ask about.
    if (typeof sm.takeConversationId !== "function") {
      session.cliSessionId = id;
      return true;
    }
    var taken = sm.takeConversationId(session, id, { quiet: session.conversationIdRefused });
    if (taken.ok) {
      session.conversationIdRefused = false;
    } else if (!session.conversationIdRefused) {
      session.conversationIdRefused = true;
      // A record is named by its id, so a session without one has none.
      sendAndRecord(session, { type: "system_info", text: session.cliSessionId ? ID_NOT_TAKEN_LINE : NOT_SAVED_LINE });
    }
    return taken.ok;
  }

  function processSDKMessage(session, parsed) {
    // The agent names the messages it has taken into the turn on its frames:
    // each chat message tracked as queued is delivered once, here.
    if (parsed.userMessageUuids) queuedChat.consume(session, parsed.userMessageUuids);
    if (parsed.yokeType === "result") queuedChat.markTurnEnd(session);

    // Timing: log key SDK milestones relative to query start
    if (session._queryStartTs) {
      var _elapsed = Date.now() - session._queryStartTs;
      if (parsed.yokeType === "init") {
        console.log("[PERF] processSDKMessage: system/init +" + _elapsed + "ms");
      }
      if (parsed.yokeType === "turn_start") {
        console.log("[PERF] processSDKMessage: message_start (API response begun) +" + _elapsed + "ms");
      }
      if ((parsed.yokeType === "text_delta" || parsed.yokeType === "tool_input_delta" || parsed.yokeType === "thinking_delta") && !session._firstTextLogged) {
        session._firstTextLogged = true;
        console.log("[PERF] processSDKMessage: FIRST content_block_delta (visible text) +" + _elapsed + "ms");
      }
      if (parsed.yokeType === "result") {
        console.log("[PERF] processSDKMessage: result +" + _elapsed + "ms");
      }
    }

    // Extract session_id from any message that carries it. Persist the meta
    // record whenever cliSessionId actually changes (not only when it was
    // previously null) -- otherwise a changed id starts appending history
    // lines to a file whose first line is never a meta record, and the
    // session is silently dropped by loadSessions/loadSessionHistory on
    // restart (lr-1bdb item B).
    // The id names files, so one that does not pass the shared check is not taken
    // over, and neither is one the session manager refuses: the session keeps the
    // id it has.
    if (parsed.sessionId && parsed.sessionId !== session.cliSessionId && !isSafeSessionId(parsed.sessionId)) {
      if (!session._unsafeSessionIdLogged) {
        session._unsafeSessionIdLogged = true;
        console.warn("[sdk-message-processor] session " + logField(session.localId) + ": unsafe session id " + JSON.stringify(String(parsed.sessionId).slice(0, 64)) + " not taken over");
      }
    } else if (parsed.sessionId && parsed.sessionId !== session.cliSessionId) {
      var _isNewSessionId = !session.cliSessionId;
      if (takeReportedSessionId(session, parsed.sessionId)) {
        sm.saveSessionFile(session);
        // Messages sent before the vendor named the session were held until now.
        if (typeof sm.flushSenderRecords === "function") sm.flushSenderRecords(session);
        if (_isNewSessionId) {
          sendAndRecord(session, { type: "session_id", cliSessionId: session.cliSessionId });
        }
      }
    }

    // Capture message UUIDs for rewind support.
    // lr-2ea2a7: historyIndex must be ABSOLUTE (session._historyBaseIndex +
    // heap length), not the raw heap length — messageUUIDs[].historyIndex is
    // part of the wire/rewind contract and must stay valid once the heap
    // array can be trimmed out from under a long-running session.
    // A vendor that numbers its own turns (Codex) names the turn each message
    // belongs to: kept on the entry and on its history record, so a rewind or fork
    // names its cut point by that id (also after a restart), never by counting.
    if (parsed.uuid) {
      var _absHistoryIndex = (session._historyBaseIndex || 0) + session.history.length;
      var _turnPart = parsed.turnId ? { turnId: String(parsed.turnId) } : null;
      if (parsed.messageType === "user" && !parsed.parentToolUseId) {
        session.messageUUIDs.push(Object.assign({ uuid: parsed.uuid, type: "user", historyIndex: _absHistoryIndex }, _turnPart));
        sendAndRecord(session, Object.assign({ type: "message_uuid", uuid: parsed.uuid, messageType: "user" }, _turnPart));
      } else if (parsed.messageType === "assistant") {
        session.messageUUIDs.push(Object.assign({ uuid: parsed.uuid, type: "assistant", historyIndex: _absHistoryIndex }, _turnPart));
        sendAndRecord(session, Object.assign({ type: "message_uuid", uuid: parsed.uuid, messageType: "assistant" }, _turnPart));
      }
    }

    // Cache slash_commands and model from CLI init message
    if (parsed.yokeType === "init") {
      sessionRuntimeState.recordInit(session, parsed);
      // The mode this turn runs in: shown where nobody chose one, never stored. Bypass is not run.
      var named = parsed.permissionMode === "bypassPermissions" ? null : parsed.permissionMode || null;
      if (named !== (session.reportedMode || null)) {
        session.reportedMode = named;
        if (!session.permissionMode) sendToSession(session, sm.sessionConfigState(session));
      }
      if (parsed.slashCommands) publishSlashCommands(session, parsed.slashCommands);
      if (parsed.model) {
        sm.currentModel = sm.currentModel || sm._savedDefaultModel || parsed.model;
        var initVendor = usageStore.usageVendorFor(session, adapter);
        // Only the clients on this session hear its init: a project-wide send
        // let one session's query set the vendor of a browser on another. The
        // id lets a client that is on a different session drop it too.
        sendToSession(session, {
          type: "model_info",
          model: sm.effectiveSessionModel(session),
          models: getModelsForVendor(initVendor),
          vendor: initVendor,
          availableVendors: sm.availableVendors || [],
          sessionId: session.localId,
        });
      }
      if (parsed.fastModeState) {
        sendAndRecord(session, { type: "fast_mode_state", state: parsed.fastModeState });
      }
    }

    if (parsed.yokeType === "turn_start") {
      // The idle reaper never ends a session whose own top-level turn is open,
      // whoever started it: a turn the CLI starts itself (a background task's
      // wake turn) sets no isProcessing and bumps no clock until its result.
      // A subagent's stream is not the session's turn; background agents stay
      // governed by their activity token and the background task set.
      if (!parsed.parentToolUseId) session.streamTurnOpen = true;
      if (parsed.inputTokens) {
        session.lastStreamInputTokens = parsed.inputTokens;
      }
      // A vendor that numbers its own turns (Codex) names the turn the message
      // started: published beside the message's sender record.
      if (parsed.messageId && parsed.turnId && typeof sm.bindSenderTurn === "function") {
        sm.bindSenderTurn(session, parsed.messageId, parsed.turnId);
      }

    } else if (parsed.yokeType === "tool_start" || parsed.yokeType === "thinking_start" || parsed.yokeType === "text_start") {
      var idx = parsed.blockId;

      if (parsed.yokeType === "tool_start") {
        session.blocks[idx] = { type: "tool_use", id: parsed.toolId, name: parsed.toolName, inputJson: "" };
        sendAndRecord(session, { type: "tool_start", id: parsed.toolId, name: parsed.toolName });
        // See releaseAllAgentActivity above for why this is gated on the
        // activityTokens trait and not applied to Claude.
        if (sessionHasTrait(session, "activityTokens") && parsed.toolId) {
          acquireActivity(session, parsed.toolId, { source: TOOL_ACTIVITY_SOURCE, label: parsed.toolName || "" });
        }
      } else if (parsed.yokeType === "thinking_start") {
        session.blocks[idx] = { type: "thinking", thinkingText: "", startTime: Date.now() };
        sendAndRecord(session, { type: "thinking_start" });
        // Token id keyed on blockId (Codex's "blk_N" counter, see
        // lib/yoke/adapters/codex.js flattenEvent) since a thinking_start
        // event carries no separate tool-style id.
        if (sessionHasTrait(session, "activityTokens")) {
          acquireActivity(session, "thinking_" + idx, { source: THINKING_ACTIVITY_SOURCE, label: "" });
        }
      } else if (parsed.yokeType === "text_start") {
        session.blocks[idx] = { type: "text" };
      }

    } else if (parsed.yokeType === "text_delta" || parsed.yokeType === "tool_input_delta" || parsed.yokeType === "thinking_delta") {
      var idx = parsed.blockId;

      if (parsed.yokeType === "text_delta" && typeof parsed.text === "string") {
        session.streamedText = true;
        if (session.responsePreview.length < 200) {
          session.responsePreview += parsed.text;
        }
        // Accumulate text for mate DM response
        if (typeof session._mateDmResponseText === "string") {
          session._mateDmResponseText += parsed.text;
        }
        sendAndRecord(session, { type: "delta", text: parsed.text });
      } else if (parsed.yokeType === "tool_input_delta" && session.blocks[idx]) {
        session.blocks[idx].inputJson += parsed.partialJson;
      } else if (parsed.yokeType === "thinking_delta" && session.blocks[idx]) {
        session.blocks[idx].thinkingText += parsed.text;
        sendAndRecord(session, { type: "thinking_delta", text: parsed.text });
      }

    } else if (parsed.yokeType === "tool_executing") {
      sendAndRecord(session, {
        type: "tool_executing",
        id: parsed.toolId,
        name: parsed.toolName,
        input: parsed.input || {},
      });
      observeSubagent(session, parsed.toolName, parsed.input);

      // TeamCreate: record pending so we can extract the teamId from tool_result
      if (parsed.toolName === "TeamCreate" && onTeamCreate) {
        // Keyed by a tool id the agent reports: no prototype to answer for one.
        if (!session._pendingTeamCreates) session._pendingTeamCreates = Object.create(null);
        session._pendingTeamCreates[parsed.toolId] = {
          cliSessionId: session.cliSessionId || null,
          cwd: cwd,
        };
      }

      // TeamDelete: fire immediately on execution
      if (parsed.toolName === "TeamDelete" && onTeamDelete) {
        try { onTeamDelete(session); } catch (e) {}
      }

    } else if (parsed.yokeType === "tool_result") {
      sendAndRecord(session, {
        type: "tool_result",
        id: parsed.toolId,
        content: parsed.content || "",
        is_error: !!parsed.isError,
      });

      // Release the token acquired at tool_start for this same toolId.
      // releaseActivity is idempotent (see session-activity.js), so this is
      // always safe even if the token was already released elsewhere (e.g. by
      // the result-time catch-all below).
      if (sessionHasTrait(session, "activityTokens") && parsed.toolId) {
        releaseActivity(session, parsed.toolId);
      }

      // TeamCreate result: extract team ID from result text and activate
      if (onTeamCreate && session._pendingTeamCreates && session._pendingTeamCreates[parsed.toolId]) {
        var pending = session._pendingTeamCreates[parsed.toolId];
        delete session._pendingTeamCreates[parsed.toolId];
        if (!parsed.isError) {
          // Extract UUID from result text (e.g. "Created team abc123...")
          var resultText = typeof parsed.content === "string" ? parsed.content : "";
          var uuidMatch = resultText.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          var shortMatch = uuidMatch ? null : resultText.match(/team\s+([a-z0-9_-]{4,})/i);
          var teamId = (uuidMatch && uuidMatch[1]) || (shortMatch && shortMatch[1]) || null;
          if (teamId) {
            try {
              onTeamCreate(session, teamId, session.cliSessionId || pending.cliSessionId, pending.cwd);
            } catch (e) {
              console.error("[sdk-message-processor] onTeamCreate threw:", e && e.message ? e.message : e);
            }
          }
        }
      }

    } else if (parsed.yokeType === "plan_updated") {
      var todos = Array.isArray(parsed.plan) ? parsed.plan.map(function(step, idx) {
        var todo = {
          id: String(idx + 1),
          content: step.step || "",
          status: step.status || "pending",
        };
        if (todo.status === "in_progress" && parsed.explanation) {
          todo.activeForm = parsed.explanation;
        }
        return todo;
      }) : [];
      sendAndRecord(session, {
        type: "tool_executing",
        id: parsed.turnId || "codex-plan",
        name: "TodoWrite",
        input: {
          todos: todos,
          meta: {
            variant: "plan",
            title: parsed.title || "Plan",
          },
        },
      });

    } else if (parsed.yokeType === "plan_content") {
      sendAndRecord(session, {
        type: "plan_content",
        content: parsed.content || "",
      });

    } else if (parsed.yokeType === "block_stop") {
      var idx = parsed.blockId;
      var block = session.blocks[idx];

      if (block && block.type === "tool_use") {
        var input = {};
        try { input = JSON.parse(block.inputJson); } catch (e) {}
        sendAndRecord(session, { type: "tool_executing", id: block.id, name: block.name, input: input });
        observeSubagent(session, block.name, input);

        // lr-6e20f7: acquire an activity token for EVERY Claude tool_use
        // block, not only Task. Claude has turn-wide isProcessing coverage
        // for ordinary tools (see the module-header comment), which is
        // sufficient for the LOCAL viewing client's own turn-in-flight
        // signal (store.processing) but not for the SERVER-side registry
        // that drives every OTHER client's picker/sidebar dot — that
        // registry previously only saw a live token for a backgrounded
        // Task, so a plain Bash/Read/Edit call was invisible to it. Released
        // at the same block below (whichever tool ends up there) OR at the
        // 'message' handler's tool_result content-array scan below
        // (releaseActivity is idempotent either way).
        acquireActivity(session, block.id, { source: "tool", label: input.description || block.name || "" });

        // Track active Task tools (activeTaskToolIds, written by the prompt
        // registry) for sub-agent done detection and prompt ownership.
        if (isAgentDispatchTool(block.name)) {
          promptsFor(sm).taskStarted(session, block.id);
          // Names the agent in any notice about it (reap, shed, its prompts).
          sessionReclaim.noteTaskLabel(session, block.id, input);
        }

        // The ask_user push and banner are raised where the prompt opens
        // (sdk-bridge handleCanUseTool), so a denied call raises none.
      } else if (block && block.type === "thinking") {
        var duration = block.startTime ? (Date.now() - block.startTime) / 1000 : 0;
        sendAndRecord(session, { type: "thinking_stop", duration: duration });
      }

      delete session.blocks[idx];

    } else if (parsed.yokeType === "subagent_message") {
      // Sub-agent messages: extract tool_use blocks for activity display
      processSubagentMessage(session, parsed);

    } else if (parsed.yokeType === "message") {
      var content = parsed.content;

      // Fallback: if assistant text wasn't streamed via deltas, send it now
      if (parsed.messageRole === "assistant" && !session.streamedText && Array.isArray(content)) {
        var assistantText = content
          .filter(function(c) { return c.type === "text"; })
          .map(function(c) { return c.text; })
          .join("");
        if (assistantText) {
          if (session.responsePreview.length < 200) {
            session.responsePreview += assistantText;
          }
          sendAndRecord(session, { type: "delta", text: assistantText });
        }
      }

      // Check for local slash command output in user messages
      if (parsed.messageRole === "user") {
        var fullText = "";
        if (typeof content === "string") {
          fullText = content;
        } else if (Array.isArray(content)) {
          fullText = content
            .filter(function(c) { return c.type === "text"; })
            .map(function(c) { return c.text; })
            .join("\n");
        }
        if (fullText.indexOf("local-command-stdout") !== -1) {
          var m = fullText.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
          if (m) {
            sendAndRecord(session, { type: "slash_command_result", text: m[1].trim() });
          }
        }
      }

      // Fallback source of the live background task set, for a CLI that never
      // emits background_tasks_changed: the Bash launch result names its task,
      // and the matching task_notification (any status) removes it.
      if (parsed.backgroundTaskId) {
        backgroundTasks.add(session, parsed.backgroundTaskId, "local_bash", "background command");
        publishTaskPanel(session);
      }

      if (Array.isArray(content)) {
        for (var i = 0; i < content.length; i++) {
          var block = content[i];
          if (block.type === "tool_result" && !session.sentToolResults[block.tool_use_id]) {
            // The acknowledgement of a background Task is its launch: the agent
            // runs on, and its own terminal task_notification (or the query
            // ending) is what ends tracking and releases its activity token.
            if (isBackgroundLaunchAck(session, parsed, block.tool_use_id)) {
              sessionReclaim.noteBackgroundLaunch(session, block.tool_use_id);
              session.sentToolResults[block.tool_use_id] = true;
              sendAndRecord(session, buildToolResultMsg(block));
              continue;
            }
            // A tracked Task's result means its sub-agent is done.
            var resultPrompts = promptsFor(sm);
            if (resultPrompts.isTaskTracked(session, block.tool_use_id)) {
              sendAndRecord(session, {
                type: "subagent_done",
                parentToolId: block.tool_use_id,
              });
            }
            resultPrompts.taskEnded(session, block.tool_use_id);
            sessionReclaim.pruneTaskLabels(session);
            // lr-9bcd7b (widened lr-6e20f7): release the activity token
            // acquired at block_stop for this tool id, unconditionally --
            // NOT gated on activeTaskToolIds still containing the entry.
            // This covers every tool now (lr-6e20f7 widened acquisition
            // beyond Task), not only backgrounded Task tools -- the
            // Task-specific bookkeeping above (activeTaskToolIds,
            // subagent_done) is unrelated to this release and unaffected by
            // the widening. A Task's tracking can end before this tool_result
            // arrives (task_notification first), so gating the release on
            // activeTaskToolIds would silently skip it and leak the token
            // forever. releaseToken
            // is idempotent (no-op if this id was never acquired, or already
            // released by task_notification), so calling it unconditionally
            // for every tool_result is always safe.
            releaseActivity(session, block.tool_use_id);
            session.sentToolResults[block.tool_use_id] = true;
            sendAndRecord(session, buildToolResultMsg(block));
          }
        }
      }

    } else if (parsed.yokeType === "context_live") {
      if (typeof parsed.used === "number" && parsed.used > 0) {
        liveContext.push(session, { used: parsed.used, window: parsed.contextWindow || 0 });
      }

    } else if (parsed.yokeType === "result") {
      // Before every early return below: the turn-end figure supersedes any
      // pending mid-turn one.
      liveContext.cancel(session);
      // Read here, ahead of the early returns, so every turn's end starts the
      // next turn's tally of who started it.
      var automatedTurn = takeTurnAutomated(session);
      session.streamTurnOpen = false;
      session.blocks = {};
      session.sentToolResults = {};
      // Catch-all -- release EVERY still-live token of an activityTokens agent
      // for this session now, regardless of whether its own
      // tool_result/thinking_stop already fired. This runs first, before the
      // error_during_execution early return below, so a turn that ends in an
      // SDK execution error still drains its tokens (such an agent has no
      // task_notification-equivalent second drain path the way Claude does, so
      // this is the ONLY backstop short of the next startQuery's generation
      // bump, which already covers the harder case of abort/interrupt ending
      // the stream before 'result' is ever reached at all).
      if (sessionHasTrait(session, "activityTokens")) releaseAllAgentActivity(session);
      releaseTurnActivity(session);
      // Turn boundary: the turn's own prompts, of every kind, end here; a
      // tracked sub-agent keeps its own (the registry decides which).
      promptsFor(sm).endTurn(session);
      retainTaskIdMap(session);
      // Only clear rateLimitResetsAt on genuine success (non-zero cost).
      // When rate-limited, the SDK sends result with zero cost right after
      // rate_limit_event; clearing here would prevent auto-continue scheduling.
      if (parsed.cost && parsed.cost > 0) {
        session.rateLimitResetsAt = null;
      }
      // The Claude CLI reports rate limits only when they change, so a turn that
      // completes without a new event is the evidence the value still holds.
      var resultVendor = usageStore.usageVendorFor(session, adapter);
      if (confirmsUsageByResult(resultVendor) && isSuccessfulResult(parsed)) {
        usageStore.confirm(resultVendor, { sessionLocalId: session.localId, processKey: session.queryInstance });
        // A low utilization is never in a rate-limit event, so the adapter is
        // also asked for the plan numbers (rate-limited, and silent on failure).
        planUsageReader.maybeRead(session.queryInstance, resultVendor);
      }
      console.log("[sdk-bridge] result handler: project " + slug + " session " + session.localId + " cost=" + parsed.cost + " rateLimitResetsAt=" + session.rateLimitResetsAt);

      // The result of a turn the console interrupted is no error, and the end of
      // its query says what there is to say. A turn that had ended by itself
      // keeps its result.
      if (parsed.subtype === "error_during_execution" && session.queryInstance && session.queryInstance.stopped
        && (parsed.terminalReason === "aborted_streaming" || parsed.terminalReason === "aborted_tools")) {
        session.selfCausedInterrupt = false;
        return;
      }

      // Handle SDK execution errors: show the error to the user instead of
      // silently swallowing it. These have subtype "error_during_execution".
      // A Send now interrupt marks the session; the marker belongs to the next
      // result of any kind, so a later unrelated abort still shows its error.
      // The marker proves timing, not cause: a result is ours only when the stream
      // yielded it after the marker was set, and a Stop on this query voids it.
      var marker = session.selfCausedInterrupt;
      var selfCaused = !!marker && !session.taskStopRequested
        && typeof session.queryReceiveSeq === "number" && session.queryReceiveSeq > marker.seq;
      session.selfCausedInterrupt = false;
      if (parsed.subtype === "error_during_execution" && selfCaused
        && (parsed.terminalReason === "aborted_streaming" || parsed.terminalReason === "aborted_tools")) {
        setIsProcessingFromRegistry(session);
        onProcessingChanged();
        sendAndRecord(session, { type: "info", text: ctx.interruptMessageFor ? ctx.interruptMessageFor(session) : "Interrupted." });
        sendAndRecord(session, { type: "done", code: 0 });
        sm.broadcastSessionList();
        return;
      }
      if (parsed.subtype === "error_during_execution") {
        var execErrors = parsed.errors || [];
        var execError = execErrors.length > 0
          ? execErrors.join("; ")
          : "Unknown SDK error";
        if (parsed.terminalReason) execError += " (reason: " + parsed.terminalReason + ")";
        console.error("[sdk-bridge] Execution error for session " + session.localId + ": " + execError);
        setIsProcessingFromRegistry(session);
        onProcessingChanged();
        var errorVendor = yokeRegistry.isKnown(resultVendor) ? yokeRegistry.displayNameFor(resultVendor) : "Agent";
        sendAndRecord(session, { type: "error", text: errorVendor + " error: " + execError });
        sendAndRecord(session, { type: "done", code: 1 });
        sm.broadcastSessionList();
        return;
      }

      setIsProcessingFromRegistry(session);
      onProcessingChanged();
      // Detect "Not logged in" scenario early for the check below
      var previewTrimmed = (session.responsePreview || "").trim();
      var isZeroCost = !parsed.cost || parsed.cost === 0;
      var isLoginPrompt = isZeroCost && previewTrimmed.length < 100
        && /not logged in/i.test(previewTrimmed) && /\/login/i.test(previewTrimmed);
      // Fetch rich context usage breakdown (fire-and-forget, non-blocking)
      refreshContextUsage(session, sendToSession, "turn result");
      var lastStreamInput = session.lastStreamInputTokens || parsed.lastStreamInputTokens || null;
      session.lastStreamInputTokens = null;
      sendAndRecord(session, {
        type: "result",
        cost: parsed.cost,
        duration: parsed.duration,
        usage: parsed.usage || null,
        modelUsage: parsed.modelUsage || null,
        sessionId: parsed.sessionId,
        lastStreamInputTokens: lastStreamInput,
      });
      if (parsed.fastModeState) {
        sendAndRecord(session, { type: "fast_mode_state", state: parsed.fastModeState });
      }
      // Detect "Not logged in / Please run /login" from SDK.
      // This is a short canned response with zero cost, not actual AI output.
      var loginVendor = [session.vendor, adapter && adapter.vendor].filter(yokeRegistry.isKnown)[0] || yokeRegistry.ids()[0];
      var loginPromptProviderFailure = isLoginPrompt && typeof ctx.providerFailureFor === "function"
        ? ctx.providerFailureFor(session, loginVendor)
        : null;
      if (loginPromptProviderFailure) {
        // The canned "please log in" reply under a configured cloud provider is
        // that provider's credentials failing; no sign-in is offered.
        sendAndRecord(session, { type: "error", text: loginPromptProviderFailure.message });
      } else if (isLoginPrompt) {
        var authUser = session.ownerId ? usersModule.findUserById(session.ownerId) : null;
        var authLinuxUser = authUser && authUser.linuxUser ? authUser.linuxUser : null;
        var canAutoLogin = !!authLinuxUser
          || (authUser && authUser.role === "admin");
        var authFacts = authRequiredFacts(loginVendor);
        var authTitle = authFacts.title;
        var loginCommand = authFacts.loginCommand;
        var authMsg = {
          type: "auth_required",
          text: authTitle,
          vendor: authFacts.vendor,
          loginCommand: loginCommand,
          linuxUser: authLinuxUser,
          canAutoLogin: canAutoLogin,
        };
        sendAndRecord(session, authMsg);
        notifyAuthRequired(pushModule, {
          slug: slug,
          session: session,
          title: authTitle,
          vendor: authFacts.vendor,
          loginCommand: loginCommand,
          linuxUser: authLinuxUser,
          canAutoLogin: canAutoLogin,
        });
      }
      if (isLoginPrompt) {
        // The CLI kept the canned reply as a turn of that session, so the next
        // query starts fresh whether the fix is a sign-in or provider credentials.
        if (typeof sm.dropConversationId === "function") sm.dropConversationId(session);
        else session.cliSessionId = null;
      }
      // The canned reply is a failed turn, under a provider or a missing
      // sign-in alike; code 1 is how every other failed turn ends, and what the
      // loop engine reads to count an iteration as errored.
      sendAndRecord(session, { type: "done", code: isLoginPrompt ? 1 : 0 });
      var _donePreviewText = (session.responsePreview || "").replace(/\s+/g, " ").trim();
      if (_donePreviewText.length > 140) _donePreviewText = _donePreviewText.substring(0, 140) + "...";
      var _doneTitle = session.title || "Claude";

      // One notify() per finished turn. The push carries the response preview,
      // so it and the banner go to the session's owner alone (the core's
      // audience rule), and a turn after a turn in the same session replaces
      // the earlier notification. A turn of a loop's own session raises no
      // banner: the loop's end does. A turn nobody started (a scheduled firing,
      // a trigger, a loop iteration) raises neither: nobody is waiting on it,
      // and its text is in the session for whoever opens it.
      if (!automatedTurn) {
        notifyFor(pushModule).notify("response_done", {
          slug: slug,
          sessionId: session.localId,
        }, {
          push: { title: _doneTitle, body: _donePreviewText || "Response ready" },
          banner: session.loop ? null : { title: _doneTitle, preview: _donePreviewText },
        }, { ownerId: session.ownerId || null });
      } else if (!session.loop) {
        activityFeed.current().automatedTurnEnded({ slug: slug, session: session, title: _doneTitle, preview: _donePreviewText });
      }
      // Reset for next turn in the same query
      bumpLastActivity(session, "turn-result", slug);
      session.turnCount = (session.turnCount || 0) + 1;
      var donePreview = session.responsePreview || "";
      session.responsePreview = "";
      session.streamedText = false;
      sm.broadcastSessionList();

      // The CLI may have written a newer title into the transcript during
      // this turn; every turn picks up the latest. Never rejects.
      if (refreshAiTitle) refreshAiTitle(session);

      if (onTurnDone) {
        try { onTurnDone(session, donePreview); } catch (e) {}
      }

    } else if (parsed.yokeType === "status") {
      if (parsed.status === "compacting") {
        sendAndRecord(session, { type: "compacting", active: true });
      } else if (session.compacting) {
        sendAndRecord(session, { type: "compacting", active: false });
        // lr-3af675: compaction just finished (session.compacting true ->
        // this transition). Re-read vendor-reported usage now instead of
        // leaving the context meter pinned at its pre-compact figure until
        // the next turn's 'result' event — the provider has already
        // self-corrected its own usage accounting at this point, we just
        // never asked. Fire-and-forget, same pattern as the 'result' handler.
        refreshContextUsage(session, sendToSession, "post-compaction");
      }
      var wasCompacting = !!session.compacting;
      session.compacting = parsed.status === "compacting";
      // The session list entry carries the flag, so the sidebar follows it.
      if (wasCompacting !== session.compacting) sm.broadcastSessionList();

    } else if (parsed.yokeType === "compact_boundary") {
      // The vendor finished compacting this session's context. Recorded as a
      // system notice so the operator, and anyone replaying the session, can
      // see when it happened. Deliberately not a lastActivityAt bump: a
      // compaction is the vendor's housekeeping, not operator or agent work.
      sendAndRecord(session, { type: "system_info", text: compactionNoticeText(parsed) });

    } else if (parsed.yokeType === "task_started") {
      sessionReclaim.noteAgentKind(session, parsed.taskId, parsed.subagentType, parsed.description);
      var parentId = parsed.parentToolId;
      if (parentId) {
        // lr-f36626: genuine backgrounded-Task lifecycle activity — see the
        // matching comment on processSubagentMessage's bump above and on
        // startIdleReaper in sdk-bridge.js for why this keeps a WAITING
        // parent session non-idle for as long as its child keeps reporting in.
        bumpLastActivity(session, "task_started", slug);
        if (!session.taskIdMap) session.taskIdMap = {};
        session.taskIdMap[parentId] = parsed.taskId;
        sendAndRecord(session, {
          type: "task_started",
          parentToolId: parentId,
          taskId: parsed.taskId,
          description: parsed.description || "",
          subagentType: oneLine(parsed.subagentType) || undefined,
        });
      }

    } else if (parsed.yokeType === "task_progress") {
      // Its description is what the agent is doing now, not its task.
      sessionReclaim.noteAgentKind(session, parsed.taskId, parsed.subagentType);
      var parentId = parsed.parentToolId;
      if (parentId) {
        bumpLastActivity(session, "task_progress", slug); // see task_started above
        sendAndRecord(session, {
          type: "task_progress",
          parentToolId: parentId,
          taskId: parsed.taskId,
          usage: parsed.usage || null,
          lastToolName: parsed.lastToolName || null,
          description: parsed.description || "",
          summary: parsed.summary || null,
          subagentType: oneLine(parsed.subagentType) || undefined,
        });
      }

    } else if (parsed.yokeType === "task_updated") {
      // Live task state patches (status, description, error, backgrounded)
      var taskId = parsed.taskId;
      var patch = parsed.patch || {};
      var parentId = null;
      if (session.taskIdMap) {
        for (var k in session.taskIdMap) {
          if (session.taskIdMap[k] === taskId) { parentId = k; break; }
        }
      }
      if (parentId) {
        bumpLastActivity(session, "task_updated", slug); // see task_started above
        sendAndRecord(session, {
          type: "task_updated",
          parentToolId: parentId,
          taskId: taskId,
          patch: patch,
        });
      }

    } else if (parsed.yokeType === "tool_progress") {
      // Sub-agent tool_progress: forward as activity update
      var parentId = parsed.parentToolId;
      if (parentId) {
        bumpLastActivity(session, "tool_progress", slug); // see task_started above
        sendAndRecord(session, {
          type: "subagent_activity",
          parentToolId: parentId,
          text: parsed.text || "",
        });
      }

    } else if (parsed.yokeType === "commands_changed") {
      // REPLACE semantics: the payload is the full command list now.
      publishSlashCommands(session, parsed.commands);

    } else if (parsed.yokeType === "background_tasks_changed") {
      // REPLACE semantics: the payload is every live background task now.
      // A task that dropped out of the set has ended: that is activity, and it
      // covers the gap before the wake turn's first message_start.
      var droppedTasks = backgroundTasks.replaceAll(session, parsed.tasks);
      publishTaskPanel(session);
      if (droppedTasks.length > 0) bumpLastActivity(session, "background-task-ended", slug);

    } else if (parsed.yokeType === "task_notification") {
      // Ends a background task of any type, with or without a parent tool call.
      backgroundTasks.remove(session, parsed.taskId);
      publishTaskPanel(session);
      bumpLastActivity(session, "background-task-ended", slug);
      var parentId = parsed.parentToolId;
      var notifiedPrompts = promptsFor(sm);
      var parentOwnsLivePrompt = !!parentId && notifiedPrompts.taskOwnsPending(session, parentId);
      if (parentId) {
        sendAndRecord(session, {
          type: "subagent_done",
          parentToolId: parentId,
          status: parsed.status || "completed",
          summary: parsed.summary || "",
          usage: parsed.usage || null,
        });
        // lr-9bcd7b: release the activity token for this Task, in case the
        // tool_result drain path above never fired for it (e.g. the SDK
        // delivered task_notification without a corresponding tool_result
        // block, or delivered it first). releaseActivity is idempotent —
        // if tool_result already released this same token, this is a no-op.
        //
        // EXCEPTION: keep the Task's activity while its sub-agent's own
        // prompt is still awaiting the operator; the prompt keeps the Task
        // in scope (see taskEnded below).
        if (!parentOwnsLivePrompt) releaseActivity(session, parentId);
      }
      if (session.taskIdMap) {
        for (var k in session.taskIdMap) {
          if (session.taskIdMap[k] === parsed.taskId) {
            delete session.taskIdMap[k];
            break;
          }
        }
      }
      // The sub-agent is done. Its tracking and ownership records are
      // released, except for a prompt still awaiting the operator, which
      // keeps the Task in scope until it settles.
      if (parentId) {
        notifiedPrompts.taskEnded(session, parentId);
        sessionReclaim.pruneTaskLabels(session);
      }

    } else if (parsed.yokeType === "rate_limit") {
      var info = parsed.rateLimitInfo;
      console.log("[sdk-bridge] rate_limit_event for session " + session.localId + ": status=" + info.status + " rateLimitType=" + info.rateLimitType + " utilization=" + info.utilization + " resetsAt=" + info.resetsAt + " isUsingOverage=" + info.isUsingOverage + " isProcessing=" + session.isProcessing);

      // Retain the last value per (vendor, bucket) for the --usage verb. Every
      // event is recorded, not only warning/rejected ones.
      var usageVendor = usageStore.usageVendorFor(session, adapter);
      usageStore.record(usageVendor, info, {
        source: parsed.rateLimitSource,
        sessionLocalId: session.localId,
        processKey: confirmsUsageByResult(usageVendor) ? session.queryInstance : null,
      });

      // Broadcast reset time for top-bar usage link. This is a project-wide
      // broadcast (not sendAndRecord), but still stamp localId so a client
      // with multiple sessions open across tabs can tell which session's
      // query actually triggered this usage update.
      if (info.rateLimitType && info.resetsAt) {
        send({
          type: "rate_limit_usage",
          rateLimitType: info.rateLimitType,
          resetsAt: info.resetsAt * 1000,
          status: info.status,
          localId: session.localId,
        });
      }

      // Warning/rejection handling (existing behavior)
      if (info.status === "allowed_warning" || info.status === "rejected") {
        sendAndRecord(session, {
          type: "rate_limit",
          status: info.status,
          resetsAt: info.resetsAt ? info.resetsAt * 1000 : null,
          rateLimitType: info.rateLimitType || null,
          utilization: info.utilization || null,
          isUsingOverage: info.isUsingOverage || false,
          blocksCurrentModel: bucketBlocksModel(info.rateLimitType, sm && sm.currentModel),
          localId: session.localId,
        });
        // Track rejection for auto-continue / scheduled message support
        if (info.status === "rejected" && info.resetsAt) {
          session.rateLimitResetsAt = info.resetsAt * 1000;

          // Schedule auto-continue immediately on rejection (don't wait for
          // query completion which has timing issues with worker/non-worker paths).
          var resumeArmed = typeof opts.hasRateLimitResume === "function" && opts.hasRateLimitResume(session);
          if (!resumeArmed && !session.destroying) {
            var acEnabled = session.onQueryComplete ||
              (typeof opts.getAutoContinueSetting === "function" && opts.getAutoContinueSetting(session));
            console.log("[sdk-bridge] rate_limit rejected: acEnabled=" + acEnabled + " overage=" + !!info.isUsingOverage + " session=" + session.localId);
            if (acEnabled) {
              session.rateLimitAutoContinuePending = true;
              if (info.isUsingOverage) {
                // Extra usage available: send continue immediately (5s delay for query to finish)
                console.log("[sdk-bridge] Overage available, sending immediate continue for session " + session.localId);
                session.rateLimitResetsAt = null;
                if (typeof opts.scheduleRateLimitResume === "function") {
                  opts.scheduleRateLimitResume(session, Date.now());
                }
              } else {
                // No overage: schedule after rate limit resets
                var acResetsAt = session.rateLimitResetsAt;
                session.rateLimitResetsAt = null;
                console.log("[sdk-bridge] Scheduling auto-continue on rate limit rejection for session " + session.localId);
                if (typeof opts.scheduleRateLimitResume === "function") {
                  opts.scheduleRateLimitResume(session, acResetsAt);
                }
              }
            }
          }
        }
      }

    } else if (parsed.yokeType === "prompt_suggestion") {
      sendAndRecord(session, {
        type: "prompt_suggestion",
        suggestion: parsed.suggestion || "",
      });

    } else if (parsed.yokeType === "notification") {
      var notifText = parsed.text || "";
      var notifPriority = parsed.priority || "low";
      if (notifText) {
        sendAndRecord(session, {
          type: "sdk_notification",
          key: parsed.key || "",
          text: notifText,
          priority: notifPriority,
          color: parsed.color || null,
          timeoutMs: parsed.timeout_ms || null,
        });
      }

    } else if (parsed.yokeType === "api_retry") {
      // Transient retry notification, show in UI but don't persist in history
      var retryText = parsed.message || parsed.error || "Retrying API request...";
      sendToSession(session, { type: "system_info", text: retryText });

    } else if (parsed.yokeType === "diagnostic") {
      // Diagnostic events captured from CLI stderr (stage 3/5, lr-0868, epic lr-1a52).
      // These are NOT errors — they are informational/warning signals from the CLI
      // (e.g. unknown hook events, settings warnings, deprecation notices).
      // Stage 4/5 (lr-8294) renders this message as a toast + Diagnostics panel entry.
      sendAndRecord(session, {
        type: "diagnostic",
        severity: parsed.severity,
        source: parsed.source,
        message: parsed.message,
      });

    } else if (parsed.yokeType === "system") {
      // Catch-all for unhandled system subtypes (e.g. hook-block errors).
      // Extract any error text and surface it in the UI.
      var sysText = parsed.error || parsed.message || parsed.text || "";
      if (!sysText && Array.isArray(parsed.content)) {
        sysText = parsed.content
          .filter(function(c) { return c.type === "text"; })
          .map(function(c) { return c.text; })
          .join("\n");
      }
      if (sysText) {
        console.log("[sdk-bridge] Unhandled system message (subtype=" + (parsed.subtype || "none") + "): " + sysText.substring(0, 200));
        sendAndRecord(session, { type: "error", text: sysText });
      }
    }
  }

  return {
    processSDKMessage: processSDKMessage,
    sendAndRecord: sendAndRecord,
    sendToSession: sendToSession,
    processSubagentMessage: processSubagentMessage,
    toolActivityTextForSubagent: toolActivityTextForSubagent,
    retainTaskIdMap: retainTaskIdMap,
    releaseTurnActivity: releaseTurnActivity,
    cancelLiveContext: liveContext.cancel,
  };
}

module.exports = { attachMessageProcessor: attachMessageProcessor };
