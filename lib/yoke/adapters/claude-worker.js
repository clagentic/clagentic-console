// sdk-worker.js — Standalone worker process for OS-level user isolation.
// Runs as a target Linux user, loads the Claude Agent SDK, and communicates
// with the main daemon using JSON lines.
//
// Started by the daemon only: the channel is the pipe it hands over in the
// start call, on descriptor 3.

// Force IPv4-only for all child processes (including SDK CLI subprocess).
// Without this, Node 22+ happy eyeballs tries IPv6 first (10s timeout on
// servers without IPv6 outbound), causing massive cold-start delays.
process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || "") + " --dns-result-order=ipv4first --no-network-family-autoselection";

// Early diagnostic — writes directly to fd 2 to ensure output even if pipes close fast
var _workerBootTs = Date.now();
try { require("fs").writeSync(2, "[sdk-worker] BOOT pid=" + process.pid + " uid=" + (typeof process.getuid === "function" ? process.getuid() : "?") + " argv=" + process.argv.slice(1).join(" ") + " bootTs=" + _workerBootTs + "\n"); } catch (e) { /* fd 2 closed: the diagnostic has nowhere to go */ }

var net = require("net");
var crypto = require("crypto");
var path = require("path");
var fs = require("fs");
var os = require("os");
var parseDiagnosticLine = require("./diagnostic-patterns").parseDiagnosticLine;
var permissionRelay = require("./permission-relay");
var effortControl = require("./effort-control");
var taskControl = require("./claude-task-control");
var runtimeControl = require("./claude-runtime-control");
var turnInitiator = require("../../turn-initiator");
var workerMcpServers = require("./worker-mcp-servers");
var createMessageQueue = require("../../sdk-message-queue").createMessageQueue;
var onAbortOnce = require("./abort-listener").onAbortOnce;
var logSwallowed = require("../../log-swallowed").logSwallowed;
var acceptContextUsage = require("../../context-usage").acceptContextUsage;
// One worker serves one session: this is the owner its drift log is keyed on.
var workerCtxOwner = {};
var resolveClaudeBinaryPath = require("../claude-binary").resolveClaudeBinaryPath;

var CHANNEL_FD = 3;

// A socket and nothing else: without the pipe, this number is free for the
// runtime's own descriptors.
function hasChannel() {
  try {
    return fs.fstatSync(CHANNEL_FD).isSocket();
  } catch (e) {
    if (e.code !== "EBADF") throw e;
    return false;
  }
}

if (!hasChannel()) {
  console.error("[sdk-worker] Started without the daemon channel (descriptor " + CHANNEL_FD + "). This worker is started by the Clagentic: Console daemon.");
  process.exit(1);
}

// --- Per-user Claude binary resolver ---
// In OS-level multi-user mode, the worker runs as a different OS user than the
// The daemon. Each user may have their own `claude` install (nvm, asdf,
// ~/.npm-global, etc.), and the daemon's resolved path may not be executable
// by the worker user. Resolve from the worker's own environment, falling back
// to whatever the daemon passed in.
var _workerClaudeBinary = null;
var _workerClaudeBinaryResolved = false;
function resolveWorkerClaudeBinary() {
  if (_workerClaudeBinaryResolved) return _workerClaudeBinary;
  _workerClaudeBinaryResolved = true;
  // The shared resolver runs under this worker's own environment and account.
  _workerClaudeBinary = resolveClaudeBinaryPath();
  return _workerClaudeBinary;
}

function applyWorkerClaudeBinary(options) {
  if (!options) return options;
  var workerBinary = resolveWorkerClaudeBinary();
  if (workerBinary) {
    // Worker's own resolution wins: per-user environment is authoritative
    options.pathToClaudeCodeExecutable = workerBinary;
  }
  // If worker can't resolve, leave whatever the daemon passed (best-effort fallback)
  return options;
}

// The variables Settings add arrive as an overlay. The SDK REPLACES the CLI
// subprocess environment with options.env, so they are laid over this
// worker's own environment (the OS user's, in multi-user mode) and the SDK is
// handed the complete result. The overlay is removed from the options so it
// goes no further than this function.
function applyRuntimeEnv(options) {
  if (!options) return options;
  var overlay = options.runtimeEnv;
  delete options.runtimeEnv;
  var identity = options.identity;
  delete options.identity;
  var sessionRef = options.sessionRef;
  delete options.sessionRef;
  var features = options.features;
  delete options.features;
  // Always built: the product identity and host declaration are part of every
  // Claude process's environment.
  options.env = turnInitiator.claudeProcessEnv(process.env, overlay, identity, sessionRef, features);
  return options;
}

// --- State ---
var sdkModule = null;
// The query that is starting or running: its message queue, its abort
// controller and, once the SDK has loaded, its SDK query. Every query_start
// makes its own, so the end of one never touches a later one.
var current = null;
// Keyed by ids that come in over the daemon channel: no prototype, so an id
// such as "constructor" finds nothing instead of an inherited function.
var pendingPermissions = Object.create(null);  // requestId -> resolve
var pendingAskUser = Object.create(null);      // toolUseId -> resolve
var pendingElicitations = Object.create(null); // requestId -> resolve
var pendingMcpToolCalls = Object.create(null); // requestId -> { resolve, reject }
var conn = null;
var buffer = "";
// Reference to the claude CLI child process spawned by spawnClaudeCodeProcess.
// Stored so cleanup() can send SIGTERM/SIGKILL to it on worker shutdown.
var _claudeChildProcess = null;


// --- SDK loader ---
function getSDK() {
  if (!sdkModule) {
    sdkModule = import("@anthropic-ai/claude-agent-sdk").catch(function(e) {
      // A failed load is not remembered: the next query tries again.
      sdkModule = null;
      throw e;
    });
  }
  return sdkModule;
}

function runningQuery() {
  return current && current.instance;
}

function endInput(state) {
  state.inputEnded = true;
  state.queue.end();
}

function createWorkerMcpToolHandler(serverName, toolName) {
  return function(args) {
    var requestId = crypto.randomUUID();
    sendToDaemon({
      type: "mcp_tool_call",
      requestId: requestId,
      serverName: serverName,
      toolName: toolName,
      args: args || {},
    });
    return new Promise(function(resolve, reject) {
      pendingMcpToolCalls[requestId] = { resolve: resolve, reject: reject };
    });
  };
}

function buildMcpServersFromDescriptors(descriptors, sdk) {
  return workerMcpServers.buildMcpServersFromDescriptors(descriptors, sdk, {
    createHandler: createWorkerMcpToolHandler,
    onSkipped: function(diagnostic) { sendToDaemon({ type: "sdk_event", event: diagnostic }); },
  });
}

// --- IPC helpers ---
function sendToDaemon(msg) {
  if (!conn || conn.destroyed) return;
  try {
    conn.write(JSON.stringify(msg) + "\n");
  } catch (e) {
    console.error("[sdk-worker] Failed to send message:", e.message);
  }
}

function handleMessage(msg) {
  try { require("fs").writeSync(2, "[sdk-worker] MSG: " + msg.type + "\n"); } catch (e) { /* fd 2 closed: the diagnostic has nowhere to go */ }
  switch (msg.type) {
    case "query_start":
      handleQueryStart(msg);
      break;
    case "push_message":
      handlePushMessage(msg);
      break;
    case "cancel_message":
      handleCancelMessage(msg);
      break;
    case "interrupt_query":
      handleInterruptQuery(msg);
      break;
    case "end_messages":
      if (current) endInput(current);
      break;
    case "abort":
      if (current) current.abortController.abort();
      break;
    case "set_model":
      handleSetModel(msg);
      break;
    case "set_effort":
      handleSetEffort(msg);
      break;
    case "set_permission_mode":
      handleSetPermissionMode(msg);
      break;
    case "stop_task":
      taskHandlers.handleStopTask(msg);
      break;
    case "list_subagents":
      taskHandlers.handleListSubagents(msg);
      break;
    case "get_subagent_messages":
      taskHandlers.handleGetSubagentMessages(msg);
      break;
    case runtimeControl.REQUEST:
      handleRuntimeControl(msg);
      break;
    case "rewind_files":
      handleRewindFiles(msg);
      break;
    case "permission_response":
      handlePermissionResponse(msg);
      break;
    case "ask_user_response":
      handleAskUserResponse(msg);
      break;
    case "elicitation_response":
      handleElicitationResponse(msg);
      break;
    case "mcp_tool_result":
      handleMcpToolResult(msg);
      break;
    case "warmup":
      handleWarmup(msg);
      break;
    case "shutdown":
      gracefulExit(0);
      break;
    default:
      console.error("[sdk-worker] Unknown message type:", msg.type);
  }
}

// --- canUseTool: delegates to daemon via IPC ---
function canUseTool(toolName, input, opts) {
  var requestId = crypto.randomUUID();
  sendToDaemon(permissionRelay.toRequestMessage(requestId, toolName, input, opts));
  return new Promise(function(resolve) {
    // No timer here: the daemon's prompt registry bounds an unanswered
    // prompt (daemon.json promptExpiryMinutes) and answers deny through the
    // relay.
    var removeAbort = null;
    pendingPermissions[requestId] = function(result) {
      if (removeAbort) removeAbort();
      resolve(result);
    };
    if (opts.signal) {
      removeAbort = onAbortOnce(opts.signal, function() {
        if (pendingPermissions[requestId]) {
          delete pendingPermissions[requestId];
          resolve({ behavior: "deny", message: "Cancelled" });
          sendToDaemon({ type: "prompt_cancelled", kind: "permission", id: requestId });
        }
      });
    }
  });
}

// --- onElicitation: delegates to daemon via IPC ---
function onElicitation(request, opts) {
  var requestId = crypto.randomUUID();
  sendToDaemon({
    type: "elicitation_request",
    requestId: requestId,
    serverName: request.serverName,
    message: request.message,
    mode: request.mode || "form",
    url: request.url || null,
    elicitationId: request.elicitationId || null,
    requestedSchema: request.requestedSchema || null,
  });
  return new Promise(function(resolve) {
    var removeAbort = null;
    pendingElicitations[requestId] = function(result) {
      if (removeAbort) removeAbort();
      resolve(result);
    };
    if (opts.signal) {
      removeAbort = onAbortOnce(opts.signal, function() {
        if (!pendingElicitations[requestId]) return;
        delete pendingElicitations[requestId];
        resolve({ action: "reject" });
        sendToDaemon({ type: "prompt_cancelled", kind: "elicitation", id: requestId });
      });
    }
  });
}

function handlePermissionResponse(msg) {
  var resolve = pendingPermissions[msg.requestId];
  if (resolve) {
    delete pendingPermissions[msg.requestId];
    resolve(msg.result);
  }
}

function handleAskUserResponse(msg) {
  var resolve = pendingAskUser[msg.toolUseId];
  if (resolve) {
    delete pendingAskUser[msg.toolUseId];
    resolve(msg.result);
  }
}

function handleElicitationResponse(msg) {
  var resolve = pendingElicitations[msg.requestId];
  if (resolve) {
    delete pendingElicitations[msg.requestId];
    resolve(msg.result);
  }
}

function handleMcpToolResult(msg) {
  var pending = pendingMcpToolCalls[msg.requestId];
  if (!pending) return;
  delete pendingMcpToolCalls[msg.requestId];
  if (msg.error) {
    pending.reject(new Error(msg.error));
    return;
  }
  pending.resolve(msg.result);
}

// --- Query handling ---
async function handleQueryStart(msg) {
  var t0 = msg._perfT0 || Date.now();
  var localT0 = Date.now();
  function perf(label) { console.log("[PERF] sdk-worker: " + label + " +" + (Date.now() - t0) + "ms (local +" + (Date.now() - localT0) + "ms)"); }
  perf("handleQueryStart entered");

  // The queue and the controller exist before the first await: messages, the
  // end of input and a stop arrive right behind query_start, while the SDK is
  // still loading.
  var state = { queue: createMessageQueue(), abortController: new AbortController(), instance: null, inputEnded: false };
  // Settles once there is a query to ask, or there will never be one.
  state.started = new Promise(function(resolve) { state.markStarted = resolve; });
  if (msg.prompt) state.queue.push(msg.prompt);
  // Nothing can reach the query this one replaces, so its input is complete.
  if (current) { endInput(current); current.markStarted(); }
  current = state;
  // A replaced query says nothing more: the daemon would take it for the new one's.
  function report(message) { if (current === state) sendToDaemon(message); }
  function reportError(error) { report({ type: "query_error", error: error, exitCode: null, stderr: null }); }
  function release() { state.markStarted(); if (current === state) current = null; }

  var sdk;
  try {
    perf("loading SDK");
    sdk = await getSDK();
    perf("SDK loaded");
  } catch (e) {
    reportError("Failed to load SDK: " + (e.message || e));
    release();
    return;
  }

  if (current !== state) return;
  if (state.abortController.signal.aborted) {
    reportError("Query aborted");
    release();
    return;
  }

  // Build query options (callbacks are local, everything else from daemon)
  var options = msg.options || {};
  options.abortController = state.abortController;
  if (require("../../env-compat").readConsoleEnv("CLAGENTIC_CONSOLE_DEBUG") === "1") {
    var _logDir = path.join(os.homedir(), ".clagentic", "console", "worker-logs");
    fs.mkdirSync(_logDir, { recursive: true, mode: 0o700 });
    var _logFile = path.join(_logDir, process.pid + ".log");
    // Create with 0o600 before passing to the SDK so the file is never world-readable
    fs.writeFileSync(_logFile, "", { flag: "a", mode: 0o600 });
    options.debug = true;
    options.debugFile = _logFile;
  }
  applyWorkerClaudeBinary(options);
  applyRuntimeEnv(options);
  if (options.mcpServerDescriptors && options.mcpServerDescriptors.length) {
    try {
      var mcpServers = buildMcpServersFromDescriptors(options.mcpServerDescriptors, sdk);
      if (mcpServers) options.mcpServers = mcpServers;
    } catch (e) {
      console.error("[sdk-worker] Failed to build MCP servers:", e.message || e);
    }
    delete options.mcpServerDescriptors;
  }
  // Override CLI subprocess spawn to inject NODE_OPTIONS for IPv4-first DNS.
  // The SDK constructs its own env for the CLI process, so worker env vars
  // like NODE_OPTIONS are not inherited. We intercept the spawn to fix this.
  options.spawnClaudeCodeProcess = function(spawnOpts) {
    // Force IPv4-only at every level: preload script patches dns.lookup to
    // only return IPv4, disables autoSelectFamily, and sets ipv4first order.
    // This is needed because the CLI's Axios-based HTTP client ignores
    // NODE_OPTIONS dns flags and still attempts IPv6 connections via its
    // custom TLS agent, causing 5-10s timeouts on IPv6-less servers.
    var preloadScript = path.join(__dirname, "..", "..", "ipv4-only.js");
    var extraOpts = "";
    if (fs.existsSync(preloadScript)) {
      extraOpts += " --require " + JSON.stringify(preloadScript);
    }
    extraOpts += " --dns-result-order=ipv4first --no-network-family-autoselection";
    spawnOpts.env.NODE_OPTIONS = (spawnOpts.env.NODE_OPTIONS || "") + extraOpts;
    console.log("[sdk-worker] spawnClaudeCodeProcess called, command=" + spawnOpts.command);
    var cp = require("child_process").spawn(spawnOpts.command, spawnOpts.args, {
      cwd: spawnOpts.cwd,
      env: spawnOpts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Track the child so cleanup() can terminate it on worker shutdown.
    _claudeChildProcess = cp;
    // Capture ALL CLI stderr. Known diagnostic lines are also emitted as
    // 'diagnostic' YOKE events (stage 2/5, lr-28ee) so they can be routed to
    // the Console UI. The raw [CLI-STDERR] log is always kept regardless.
    if (cp.stderr) {
      cp.stderr.on("data", function(chunk) {
        var lines = chunk.toString().split("\n");
        for (var li = 0; li < lines.length; li++) {
          var line = lines[li].trim();
          if (!line) continue;
          console.log("[CLI-STDERR] " + line.substring(0, 500));
          var diag = parseDiagnosticLine(line);
          if (diag) {
            // Emit as sdk_event so the existing IPC path (createWorkerQueryHandle
            // → flattenEvent) carries it through unchanged. flattenEvent has an
            // explicit diagnostic branch, so it flattens to yokeType:"diagnostic",
            // not to the unknown catch-all.
            sendToDaemon({ type: "sdk_event", event: diag });
          }
        }
      });
    }
    return cp;
  };
  options.canUseTool = function(toolName, input, toolOpts) {
    // AskUserQuestion is handled specially: we send it as a separate IPC type
    // so the daemon can use its own AskUserQuestion handling logic
    if (toolName === "AskUserQuestion") {
      var toolUseId = toolOpts.toolUseID || "";
      sendToDaemon({
        type: "ask_user_request",
        toolUseId: toolUseId,
        input: input,
        agentID: toolOpts.agentID,
      });
      return new Promise(function(resolve) {
        var removeAbort = null;
        pendingAskUser[toolUseId] = function(result) {
          if (removeAbort) removeAbort();
          resolve(result);
        };
        if (toolOpts.signal) {
          removeAbort = onAbortOnce(toolOpts.signal, function() {
            if (!pendingAskUser[toolUseId]) return;
            delete pendingAskUser[toolUseId];
            resolve({ behavior: "deny", message: "Cancelled" });
            sendToDaemon({ type: "prompt_cancelled", kind: "ask_user", id: toolUseId });
          });
        }
      });
    }
    return canUseTool(toolName, input, toolOpts);
  };
  options.onElicitation = function(request, elicitOpts) {
    return onElicitation(request, elicitOpts);
  };

  perf("creating query instance");
  try {
    state.instance = sdk.query({
      prompt: state.queue,
      options: options,
    });
    perf("query instance created");
    state.markStarted();
  } catch (e) {
    reportError("Failed to create query: " + (e.message || e));
    release();
    return;
  }

  // Stream events to daemon
  try {
    var firstEvent = true;
    var firstText = true;
    var eventCounts = {};
    for await (var event of state.instance) {
      var etype = (event && event.type || "?");
      var esubtype = (event && event.subtype || "");
      eventCounts[etype] = (eventCounts[etype] || 0) + 1;
      if (firstEvent) {
        perf("FIRST event from SDK (type=" + etype + " subtype=" + esubtype + ")");
        firstEvent = false;
      }
      // Log every non-content event, and the first content/text event
      if (etype !== "content_block_delta" && etype !== "content_block_start" && etype !== "content_block_stop") {
        var extraInfo = "";
        if (esubtype === "api_retry") {
          // Dump full event to see all available fields
          try {
            var retryDump = JSON.stringify(event, function(k, v) {
              if (typeof v === "string" && v.length > 200) return v.substring(0, 200) + "...[truncated]";
              return v;
            });
            extraInfo = " FULL=" + retryDump;
          } catch (je) {
            extraInfo = " keys=" + Object.keys(event).join(",");
          }
        }
        perf("SDK event #" + eventCounts[etype] + " type=" + etype + " subtype=" + esubtype + extraInfo);
      }
      if (firstText && (etype === "content_block_delta" || etype === "assistant" || (etype === "content_block_start"))) {
        perf("FIRST TEXT/CONTENT event (type=" + etype + " subtype=" + esubtype + ")");
        firstText = false;
      }
      report({ type: "sdk_event", event: event });
    }
    // The stream is over: a message from here on has nothing to read it.
    state.inputEnded = true;
    perf("all events streamed (counts=" + JSON.stringify(eventCounts) + "), fetching context usage");
    // Fetch context usage breakdown before the query is released
    try {
      if (typeof state.instance.getContextUsage === "function") {
        var ctxUsage = acceptContextUsage(workerCtxOwner, await state.instance.getContextUsage(), "worker");
        if (ctxUsage) {
          report({ type: "context_usage", data: ctxUsage });
          perf("context usage sent");
        }
      }
    } catch (e) {
      // Non-fatal: SDK may have already shut down
      console.error("[sdk-worker] getContextUsage failed (non-fatal):", e.message);
    }
    perf("sending query_done");
    report({ type: "query_done" });
  } catch (err) {
    state.inputEnded = true;
    var errMsg = err.message || String(err);
    report({
      type: "query_error",
      error: errMsg,
      exitCode: err.exitCode != null ? err.exitCode : null,
      stderr: err.stderr || null,
    });
  } finally {
    // A replaced query leaves the open prompts and tool calls to the one that replaced it.
    if (current === state) {
      release();
      for (var k in pendingPermissions) {
        try { pendingPermissions[k]({ behavior: "deny", message: "Worker shutting down" }); } catch(e) { logSwallowed("sdk-worker", "permission settle on shutdown", e); }
      }
      for (var k in pendingMcpToolCalls) {
        try { pendingMcpToolCalls[k].reject(new Error("Worker shutting down")); } catch(e) { logSwallowed("sdk-worker", "MCP call settle on shutdown", e); }
      }
      for (var k in pendingAskUser) {
        try { pendingAskUser[k](new Error("Worker shutting down")); } catch(e) { logSwallowed("sdk-worker", "ask-user settle on shutdown", e); }
      }
      for (var k in pendingElicitations) {
        try { pendingElicitations[k](new Error("Worker shutting down")); } catch(e) { logSwallowed("sdk-worker", "elicitation settle on shutdown", e); }
      }
      pendingPermissions = Object.create(null);
      pendingAskUser = Object.create(null);
      pendingElicitations = Object.create(null);
      pendingMcpToolCalls = Object.create(null);
    }
  }
}

function handlePushMessage(msg) {
  if (current && !current.inputEnded) {
    current.queue.push(msg.content);
    return;
  }
  sendToDaemon({ type: "worker_error", error: "Message not delivered: no running Claude query can take it." });
}

// Bridges the daemon's cancelQueuedMessage to the SDK query held here. The
// answer is the SDK's own: true only when the message was still queued.
async function handleCancelMessage(msg) {
  var query = runningQuery();
  if (!query || typeof query.cancelAsyncMessage !== "function") {
    sendToDaemon({ type: "cancel_message_response", requestId: msg.requestId, error: "The installed Claude SDK cannot cancel a queued message." });
    return;
  }
  try {
    var cancelled = await query.cancelAsyncMessage(msg.messageId);
    sendToDaemon({ type: "cancel_message_response", requestId: msg.requestId, cancelled: cancelled === true });
  } catch (e) {
    sendToDaemon({ type: "cancel_message_response", requestId: msg.requestId, error: (e && e.message) ? e.message : String(e) });
  }
}

// Interrupts the running turn (Query.interrupt()) and answers with the interrupt
// receipt as the SDK returns it. The queue is kept, as Send now needs, unless a
// stop asks for what waits to be cancelled too. The call is made before the first
// await, so it is out before the next message, an abort say, is read.
async function handleInterruptQuery(msg) {
  var query = runningQuery();
  if (!query || typeof query.interrupt !== "function") {
    sendToDaemon({ type: "interrupt_response", requestId: msg.requestId, error: "The installed Claude SDK cannot interrupt a query." });
    return;
  }
  try {
    var receipt = await (msg.cancelQueued ? query.interrupt({ cancelQueued: true }) : query.interrupt());
    sendToDaemon({ type: "interrupt_response", requestId: msg.requestId, receipt: receipt || null });
  } catch (e) {
    sendToDaemon({ type: "interrupt_response", requestId: msg.requestId, error: (e && e.message) ? e.message : String(e) });
  }
}

async function handleSetModel(msg) {
  var query = runningQuery();
  if (!query) {
    sendToDaemon({ type: "worker_error", error: "Failed to set model: no running query", requestId: msg.requestId });
    return;
  }
  try {
    await query.setModel(msg.model);
    // lr-f22787: echo requestId so the daemon-side setModel() promise
    // (claude.js pendingSetModel) can be correlated and resolved — without
    // it, the daemon has no way to distinguish this reply from any other
    // model_changed broadcast.
    sendToDaemon({ type: "model_changed", model: msg.model, requestId: msg.requestId });
  } catch (e) {
    sendToDaemon({ type: "worker_error", error: "Failed to set model: " + (e.message || e), requestId: msg.requestId });
  }
}

// requestId is echoed on both outcomes so the daemon's pending setEffort()
// resolves or rejects on the real result.
async function handleSetEffort(msg) {
  var query = runningQuery();
  if (!query) {
    sendToDaemon({ type: "worker_error", error: "Failed to set effort: no running query", requestId: msg.requestId });
    return;
  }
  try {
    await effortControl.applyEffort(query, msg.effort);
    sendToDaemon({ type: "effort_changed", effort: msg.effort, requestId: msg.requestId });
  } catch (e) {
    sendToDaemon({ type: "worker_error", error: "Failed to set effort: " + (e.message || e), requestId: msg.requestId });
  }
}

// requestId is echoed on both outcomes, and a refusal carries the SDK's
// errorClass, so the daemon-side promise settles as the in-process one does.
async function handleSetPermissionMode(msg) {
  var query = runningQuery();
  if (!query) {
    sendToDaemon({ type: "worker_error", error: "no running query", requestId: msg.requestId });
    return;
  }
  try {
    await query.setPermissionMode(msg.mode);
    sendToDaemon({ type: "permission_mode_changed", mode: msg.mode, requestId: msg.requestId });
  } catch (e) {
    // The vendor's own words, unprefixed: the bridge records and shows them
    // exactly as it does for the in-process path.
    sendToDaemon({
      type: "worker_error",
      error: (e && e.message) || String(e),
      errorClass: e && e.errorClass,
      requestId: msg.requestId,
    });
  }
}

async function handleRewindFiles(msg) {
  // Bridge the host's rewindFiles call to the in-process SDK query inside
  // the worker. Both the dryRun preview and the actual restore go through
  // here; the response carries the SDK's preview/result object back. A rewind
  // of an idle session is sent right behind its query_start, while the SDK is
  // still loading, and asks to wait for the query.
  if (msg.awaitQuery && current) await current.started;
  var query = runningQuery();
  if (!query || typeof query.rewindFiles !== "function") {
    sendToDaemon({ type: "rewind_files_response", requestId: msg.requestId, error: "rewindFiles not supported by active query" });
    return;
  }
  try {
    var result = await query.rewindFiles(msg.uuid, msg.opts || {});
    sendToDaemon({ type: "rewind_files_response", requestId: msg.requestId, result: result });
  } catch (e) {
    sendToDaemon({ type: "rewind_files_response", requestId: msg.requestId, error: (e && e.message) ? e.message : String(e) });
  }
}

// Stopping one task leaves the query running: the daemon asks for the session
// to end with an abort message, never through this one.
var taskHandlers = taskControl.createWorkerTaskHandlers({
  getQuery: runningQuery,
  getSdk: getSDK,
  sendToDaemon: sendToDaemon,
});

// MCP servers, plugins, output styles and hooks: answered from the live query
// beside the running turn, as this OS user.
var handleRuntimeControl = runtimeControl.createWorkerRuntimeHandler({
  getQuery: runningQuery,
  sendToDaemon: sendToDaemon,
});

// --- Warmup ---
async function handleWarmup(msg) {
  var sdk;
  try {
    sdk = await getSDK();
  } catch (e) {
    sendToDaemon({ type: "warmup_error", error: "Failed to load SDK: " + (e.message || e) });
    return;
  }

  var ac = new AbortController();
  var mq = createMessageQueue();
  mq.push({ type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  mq.end();

  var warmupOptions = msg.options || {};
  warmupOptions.abortController = ac;
  applyWorkerClaudeBinary(warmupOptions);
  applyRuntimeEnv(warmupOptions);

  try {
    var stream = sdk.query({
      prompt: mq,
      options: warmupOptions,
    });

    for await (var event of stream) {
      if (event.type === "system" && event.subtype === "init") {
        var result = {
          slashCommands: event.slash_commands || [],
          model: event.model || "",
          skills: event.skills || [],
          fastModeState: event.fast_mode_state || null,
        };

        // Fetch available models before aborting
        try {
          var models = await stream.supportedModels();
          result.models = models || [];
        } catch (e) {
          result.models = [];
        }

        // Descriptions, argument hints and aliases; the init names stand on failure.
        try {
          var commands = await stream.supportedCommands();
          if (Array.isArray(commands) && commands.length > 0) result.slashCommands = commands;
        } catch (e) {
          // The plain names from init are used; say why the details are missing.
          console.error("[claude-worker] supportedCommands failed, using names only: " + (e && e.message ? e.message : e));
        }

        sendToDaemon({ type: "warmup_done", result: result });
        ac.abort();
        break;
      }
    }
  } catch (e) {
    if (e && e.name !== "AbortError" && !(e.message && e.message.indexOf("aborted") !== -1)) {
      sendToDaemon({ type: "warmup_error", error: "Warmup failed: " + (e.message || e) });
    }
  }
}

// --- Cleanup ---
var _exitScheduled = false;
function cleanup() {
  if (_keepAlive) {
    try { clearInterval(_keepAlive); } catch (e) { logSwallowed("sdk-worker", "keep-alive clear", e); }
  }
  if (current) {
    try { current.abortController.abort(); } catch (e) { logSwallowed("sdk-worker", "abort on cleanup", e); }
    try { endInput(current); } catch (e) { logSwallowed("sdk-worker", "queue end on cleanup", e); }
  }
  if (conn && !conn.destroyed) {
    try { conn.end(); } catch (e) { logSwallowed("sdk-worker", "daemon channel end", e); }
  }
  // Terminate the claude CLI child process. Without this, it outlives the worker
  // and becomes orphaned when the daemon sends SIGTERM to the process group.
  if (_claudeChildProcess && !_claudeChildProcess.killed) {
    try { _claudeChildProcess.kill("SIGTERM"); } catch (e) { logSwallowed("sdk-worker", "CLI SIGTERM", e); }
    // SIGKILL fallback after brief grace period to allow the CLI to flush state.
    var _cpSnapshot = _claudeChildProcess;
    setTimeout(function() {
      if (_cpSnapshot && !_cpSnapshot.killed) {
        try { _cpSnapshot.kill("SIGKILL"); } catch (e) { logSwallowed("sdk-worker", "CLI SIGKILL", e); }
      }
    }, 2000);
  }
}

// Exit with a grace period so the SDK can flush session state to disk.
// Without this, process.exit(0) kills pending async writes and the
// session file may be incomplete, causing "no conversation found" on resume.
function gracefulExit(code) {
  if (_exitScheduled) return;
  _exitScheduled = true;
  cleanup();
  setTimeout(function() { process.exit(code); }, 800);
}

// Keep event loop alive — without this, Node may exit if the channel handle
// gets unreferenced (observed on Linux with uid/gid spawn)
var _keepAlive = setInterval(function() {}, 30000);

// --- Open the daemon channel ---
conn = new net.Socket({ fd: CHANNEL_FD, readable: true, writable: true });

// Decoded as one stream: a character can be split across two reads.
conn.setEncoding("utf8");
conn.on("data", function(chunk) {
  buffer += chunk;
  var lines = buffer.split("\n");
  buffer = lines.pop(); // keep incomplete line in buffer
  for (var i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try {
      var msg = JSON.parse(lines[i]);
      handleMessage(msg);
    } catch (e) {
      console.error("[sdk-worker] Failed to parse message:", e.message);
    }
  }
});

conn.on("error", function(err) {
  console.error("[sdk-worker] Channel error:", err.message);
  gracefulExit(1);
});

conn.on("close", function() {
  try { require("fs").writeSync(2, "[sdk-worker] EXIT REASON: channel closed\n"); } catch (e) { /* fd 2 closed: the diagnostic has nowhere to go */ }
  gracefulExit(0);
});

try { fs.writeSync(2, "[sdk-worker] Channel open, sending ready +" + (Date.now() - _workerBootTs) + "ms since boot\n"); } catch (e) { /* fd 2 closed: the diagnostic has nowhere to go */ }
sendToDaemon({ type: "ready" });

// Handle process signals
process.on("SIGTERM", function() {
  try { require("fs").writeSync(2, "[sdk-worker] EXIT REASON: SIGTERM\n"); } catch (e) { /* fd 2 closed: the diagnostic has nowhere to go */ }
  gracefulExit(0);
});

process.on("SIGINT", function() {
  try { require("fs").writeSync(2, "[sdk-worker] EXIT REASON: SIGINT\n"); } catch (e) { /* fd 2 closed: the diagnostic has nowhere to go */ }
  gracefulExit(0);
});

