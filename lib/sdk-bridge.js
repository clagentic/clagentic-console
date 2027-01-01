var fs = require("fs");
var path = require("path");
var execSync = require("child_process").execSync;
var execFileSync = require("child_process").execFileSync;
var usersModule = require("./users");
var osUsersLib = require("./os-users");
var projectGit = require("./project-git");
var openSockets = require("./open-sockets");
var activityFeed = require("./activity-feed");
var { notifyFor } = require("./notify");
var { notifyAuthRequired: notifyAuthRequiredCore } = require("./auth-required-notify");
var { getCodexConfig } = require("./codex-defaults");
var { isAutoApprovableSegment } = require("./bash-auto-approve");
var { splitShellSegments, hasUnapprovableShellSyntax, discoverSkillsWithMeta, mergeSkillsWithMeta } = require("./sdk-skill-discovery");
var { createMessageQueue } = require("./sdk-message-queue");
var { attachMessageProcessor } = require("./sdk-message-processor");
var { createLostConversation } = require("./session-lost-conversation");
var { parseFrontmatter, slugifyAgentName, AGENTS_SOURCE_DIR } = require("./agents");
var { buildEnrichedSlashCommands } = require("./sdk-slash-enrichment");
var { runPreflight, runPreflightAs } = require("./settings-preflight");
var personFiles = require("./person-files");
var { composeSettings } = require("./session-settings-file");
var { promptsFor } = require("./prompt-registry");
var { toolApprovalKind } = require("./prompt-kinds");
var sessionActivity = require("./session-activity");
var queuedChat = require("./queued-chat");
var { sessionGrantCanAnswer } = require("./grant-keys");
var agentFeatures = require("./agent-features");
var sessionReclaim = require("./session-reclaim");
var backgroundTasks = require("./session-background-tasks");
var taskPanel = require("./session-task-panel");
var { createSubagentReader } = require("./sdk-subagents");
var usageStore = require("./usage-store");
var { withPromptLabel, UNKNOWN_AGENT } = require("./prompt-label");
var identityActor = require("./identity/actor");
var { isAgentDispatchTool } = require("./agent-dispatch-tool");
var permissionSummary = require("./permission-summary");
var { getNewWorkRefusal } = require("./new-work-gate");
var runtimeEnv = require("./runtime-env");
var mcpToolSchema = require("./mcp-tool-schema");
var mcpBridgeCredential = require("./mcp-bridge-credential");
var { registry: yokeRegistry } = require("./yoke");
var sessionCapabilities = require("./session-capabilities");
var { sessionPathWithin } = require("./session-id");
var conversationPlace = require("./conversation-place");
var accountConversations = require("./account-conversations");
var cliSessions = require("./cli-sessions");
var { resolveVendor } = require("./session-vendor");
var { buildVendorRegistryMessage, recordInstallState } = require("./vendor-registry-message");
var { authRequiredFacts, providerAuthFailure } = require("./vendor-auth");
var { bumpLastActivity } = require("./activity-clock");
var { acceptContextUsage, usableWindow } = require("./context-usage");
var { logField, logText } = require("./log-field");
var { debugLog } = require("./debug-log");
var { checkPermissionMode } = require("./permission-mode-policy");
var { reserveNameOnRevival } = require("./session-name-holder");
var { clearEnd, stopTurn } = require("./session-end");
var { RESUME_STOPPED, RESUME_STOPPED_LINE } = require("./scheduled-input/rate-limit-resume");
var { noteTurnInitiator, INITIATORS } = require("./turn-initiator");
var { WAIT_MAX_MS } = require("./scheduled-input/records");
var { createAiTitleRefresher } = require("./session-ai-title");
var { effectiveSessionSettings, configStateFor } = require("./session-settings");
// Defined in memory-limits.js; re-exported below for existing importers.
var { DEFAULT_MEM_AVAILABLE_MIN_MB, DEFAULT_TOKENS_PER_MB_HEADROOM } = require("./memory-limits");

// --- lr-29f9: Global concurrent-session ceiling ---
// Counts queries that are actively running (startQuery entered, processQueryStream
// finally not yet reached) across ALL project bridge instances in this daemon process.
// Each project's sdk-bridge instance shares this module-level counter.
// Env override: CLAGENTIC_CONSOLE_MAX_CONCURRENT_SESSIONS (must be a positive integer).
var _activeLiveCount = 0;
var MAX_CONCURRENT_SESSIONS = (function () {
  var env = parseInt(require("./env-compat").readConsoleEnv("CLAGENTIC_CONSOLE_MAX_CONCURRENT_SESSIONS"), 10);
  return (env > 0) ? env : 50;
})();

// --- lr-58c813: activity-source divergence probe (instrumentation only) ---
// Baseline measurement for the lr-5edd64 redesign: session.isProcessing (the
// plain mutable boolean, ~14 raw writers) is DERIVED at exactly one site
// (sdk-bridge.js's "lr-9bcd7b" comment above) from
// sessionActivity.isSessionActive(session) (the token registry). This counts
// how often the two disagree at runtime -- READ ONLY, never corrects or
// mutates either value, never gates a renderer, never changes what a client
// sees. Sizes the redesign; does not implement it.
//
// Genuinely read-only means never triggering session.activity's own lazy
// initialization either (session-activity.js's ensureRegistry assigns
// session.activity on first call, and lib/sessions.js's constructors never
// set it) -- see _peekIsSessionActive below, which this probe uses instead
// of sessionActivity.isSessionActive for exactly that reason.
//
// Bounded by construction: sampled once per session per idle-reaper tick
// (IDLE_CHECK_INTERVAL_MS = 60s below), not per tool call/message -- the
// reaper's own setInterval is the sampling clock, so this adds zero new
// per-event hot-path cost. A ring buffer caps the retained detail so a
// daemon that runs for weeks cannot grow this unboundedly; the total count
// is exact (increments forever), only the per-event detail is capped.
var _activityDivergenceCount = 0;
var _activityDivergenceSamples = []; // ring buffer, most-recent-first
var ACTIVITY_DIVERGENCE_SAMPLE_CAP = 20;

/**
 * Non-mutating read of "does this session have at least one live activity
 * token", WITHOUT going through sessionActivity.isSessionActive/
 * getActiveCount -- both of those call ensureRegistry(session), which
 * lazily creates and ASSIGNS session.activity on first call
 * (lib/session-activity.js). Session objects from lib/sessions.js's two
 * constructors never initialize session.activity, so calling the mutating
 * path here would create it on every session's first idle-reaper tick --
 * a real write this probe must never cause (lr-58c813 review finding).
 *
 * A session with no session.activity has, by construction, acquired zero
 * tokens, so "absent" and "present but empty/stale-generation" both mean
 * not-active -- this mirrors isSessionActive's own semantics exactly, it
 * just never creates the registry to get there. Does not read/write
 * anything in lib/session-activity.js, which is out of scope and proven
 * correct twice already; this adapts the caller to the existing API
 * instead of changing it.
 */
function _peekIsSessionActive(session) {
  var registry = session.activity;
  if (!registry) return false;
  for (var token in registry.tokens) {
    if (registry.tokens[token].generation === registry.generation) return true;
  }
  return false;
}

/**
 * Read-only comparison of the two activity sources for one session. Does not
 * write session.isProcessing, does not call onProcessingChanged, does not
 * touch the registry -- including never triggering the registry's own lazy
 * initialization (see _peekIsSessionActive above). Call site (idle reaper,
 * see startIdleReaper) observes BEFORE any reaper-driven correction runs in
 * the same tick, so a divergence caused by a leaked token that the reaper is
 * about to sweep is still counted -- the point is measuring how often
 * production state actually disagrees, not how often it disagrees net of
 * self-healing.
 */
function _recordActivityDivergenceIfAny(session) {
  var rawIsProcessing = !!session.isProcessing;
  var derivedIsActive = _peekIsSessionActive(session);
  if (rawIsProcessing === derivedIsActive) return;
  _activityDivergenceCount++;
  // lr-58c813 (security review finding): no sessionId here. process_stats (the
  // handler that folds these samples into its response, see
  // project-sessions.js) has no admin/role gate -- any authenticated
  // client on a shared project could otherwise read another user's
  // session ids through this counter. The measurement goal (how often the
  // two sources disagree, and roughly under what conditions) survives
  // without a per-session identifier, so the identifier is dropped rather
  // than gating process_stats (which would widen this PR's scope into a
  // pre-existing, unrelated auth gap -- see PR body).
  var sample = {
    ts: Date.now(),
    rawIsProcessing: rawIsProcessing,
    derivedIsActive: derivedIsActive,
    hasQueryInstance: !!session.queryInstance,
  };
  _activityDivergenceSamples.unshift(sample);
  if (_activityDivergenceSamples.length > ACTIVITY_DIVERGENCE_SAMPLE_CAP) {
    _activityDivergenceSamples.length = ACTIVITY_DIVERGENCE_SAMPLE_CAP;
  }
  // lr-58c813 (review nit): no console.warn here. The diagnosis
  // predicts divergence may be common, and this fires once per diverging
  // session per idle-reaper tick (60s) forever -- an unbounded, unrated
  // log volume risk on the operator's own machine for a value that isn't
  // actionable as a log line anyway. The counter + bounded sample ring
  // (both above) are the actual deliverable; dropping the warn and
  // relying on getActivityDivergenceStats()/process_stats for visibility
  // avoids the flood risk entirely rather than trying to rate-limit it.
}

// Module-scope accessor so tests and other bridge instances (this counter is
// intentionally shared across ALL project bridge instances, same as
// _activeLiveCount above) can read the current totals without reaching into
// closure state.
function getActivityDivergenceStats() {
  return {
    count: _activityDivergenceCount,
    recentSamples: _activityDivergenceSamples.slice(),
  };
}

// lr-8b476f: shared response builder for the agent-readable retrieval path
// (daemon.js's "get_activity_diagnostics" IPC command, over the existing
// daemon.sock Unix socket). Pulled out here — rather than inlined in
// daemon.js, which has no module.exports and cannot be safely required by a
// test without binding real sockets/HTTP servers — so this is unit-testable
// the same way getActivityDivergenceStats()/getActiveLiveCount() already
// are. Read-only: calls only the two existing module-level accessors above,
// writes nothing.
function buildActivityDiagnosticsResponse() {
  var divergence = getActivityDivergenceStats();
  return {
    ok: true,
    activeLiveCount: getActiveLiveCount(),
    activityDivergenceCount: divergence.count,
    activityDivergenceRecentSamples: divergence.recentSamples,
    openSockets: openSockets.snapshot(),
    // Per activity-feed item: who it reached, who it was withdrawn from, and how
    // many connections were checked and not sent it. Empty with no feed installed.
    activityDelivery: activityFeed.current().deliveryReadout(),
  };
}

// --- lr-5450ef: pendingMessages bound ---
// session.pendingMessages (pushMessage's between-turns buffer, lr-b61b) was
// unbounded — a session stuck with isProcessing pinned true (e.g. by a
// leaked activity token) would accept every subsequent message into this
// array forever with no UI signal. Bounding it turns an unbounded silent
// leak into a bounded, OBSERVABLE one: once full, the oldest buffered
// message is dropped to make room, and a diagnostic is emitted either way
// (see pushMessage) so the user sees SOMETHING went sideways instead of
// nothing.
var MAX_PENDING_MESSAGES = 20;

// Configurable warn fractions for context guards (lr-1f7e).
// cgroupWarnFraction: warn when context tokens exceed this fraction of the
//   cgroup-headroom-derived ceiling (configurable via getConfig().cgroupWarnFraction).
// contextWindowWarnFraction: proactively warn when context tokens exceed this
//   fraction of the model's context window (configurable via
//   getConfig().contextWindowWarnFraction).  0/null → skip window-based warn.
var DEFAULT_CGROUP_WARN_FRACTION = 0.8;
var DEFAULT_CONTEXT_WINDOW_WARN_FRACTION = 0.8;

// Resolve the effective MemAvailable gate threshold (MB) from daemon config.
// Pulled out as a pure function so the accept/honor agreement between this
// consumer and the memAvailableMinMB entry of settings-registry.js (both must treat
// 0 as "disable the gate", not "unset -- use the default") can be unit
// tested directly, without needing to fake /proc/meminfo through startQuery.
function resolveMemAvailableThresholdMB(config) {
  if (config && typeof config.memAvailableMinMB === "number" && config.memAvailableMinMB >= 0) {
    return config.memAvailableMinMB;
  }
  return DEFAULT_MEM_AVAILABLE_MIN_MB;
}

// Build the operator-facing "why was this blocked" clause for the cgroup
// context hard gate, given the freshly-read host MemAvailable (MB, or null
// if unreadable) and the cgroup headroom (MB) that triggered the block.
// Pulled out as a pure function (lr-93e3c8 fold-in, review finding 2) so the
// boundary condition and the null-host-read fallback can be unit tested
// directly -- readMemAvailableMB()/readCgroupHeadroomMB() read real
// /proc/meminfo and /sys/fs/cgroup, which is not host-independently
// mockable, but this decision is pure once those two numbers are in hand.
function computeCgroupBlockCauseMessage(hostMemAvailMB, cgHeadroomMB) {
  var hostIsGenerous = hostMemAvailMB !== null && hostMemAvailMB >= cgHeadroomMB * 2;
  if (hostIsGenerous) {
    return "This daemon's service memory cap (systemd MemoryMax) is the limiting factor, not host memory (" + hostMemAvailMB + " MB free on the host). Raise 'Context tokens per MB headroom' in Server Settings > Advanced > Memory, or raise MemoryMax in the clagentic-console systemd unit, if this is a false positive.";
  }
  if (hostMemAvailMB !== null) {
    return "Available memory (host and service cap alike) is genuinely low right now.";
  }
  return "Could not read host memory to determine the cause; the service memory cap (" + cgHeadroomMB + " MB headroom) is the limiting factor measured here.";
}

// Read Linux MemAvailable from /proc/meminfo synchronously.
// Returns available memory in MB, or null on non-Linux or read failure.
// Sub-millisecond on Linux; the synchronous read is correct here — this is a
// pre-launch check, not a hot path, and the async equivalent buys nothing.
function readMemAvailableMB() {
  if (process.platform !== "linux") return null;
  try {
    var raw = fs.readFileSync("/proc/meminfo", "utf8");
    var match = raw.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (!match) return null;
    return Math.floor(parseInt(match[1], 10) / 1024);
  } catch (e) {
    return null;
  }
}

// Read cgroup memory headroom in MB.
// Tries cgroup v2 (system.slice/clagentic-console.service) first, then cgroup v1.
// Returns null if neither is readable, the limit is "max" (unlimited), or on
// any read error — the caller must treat null as "no limit enforceable".
function readCgroupHeadroomMB() {
  if (process.platform !== "linux") return null;
  try {
    // cgroup v2
    var cgV2Dir = "/sys/fs/cgroup/system.slice/clagentic-console.service";
    var currentRaw = fs.readFileSync(cgV2Dir + "/memory.current", "utf8").trim();
    var maxRaw = fs.readFileSync(cgV2Dir + "/memory.max", "utf8").trim();
    if (maxRaw === "max") return null;
    var current = parseInt(currentRaw, 10);
    var max = parseInt(maxRaw, 10);
    if (isNaN(current) || isNaN(max) || max <= 0) return null;
    return Math.floor((max - current) / 1024 / 1024);
  } catch (e) {
    // fall through to v1
  }
  try {
    // cgroup v1
    var current1 = parseInt(fs.readFileSync("/sys/fs/cgroup/memory/memory.usage_in_bytes", "utf8").trim(), 10);
    var max1 = parseInt(fs.readFileSync("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8").trim(), 10);
    if (isNaN(current1) || isNaN(max1) || max1 <= 0) return null;
    // Typical sentinel for "no limit" in cgroup v1 is a very large value (near INT64_MAX)
    if (max1 > 9e18) return null;
    return Math.floor((max1 - current1) / 1024 / 1024);
  } catch (e) {
    return null;
  }
}

// lr-3ccc78 — resolve the effective global skills/agents home for a query.
// On a shared multi-user daemon (linuxUser set), skill/agent discovery must
// read the SESSION OWNER's own ~/.claude/, not the daemon process's
// REAL_HOME (lib/config.js's REAL_HOME is a module-level constant computed
// once at process load and is never per-user). Falls back to REAL_HOME when
// linuxUser is absent — the single-user / no-OS-isolation case is unchanged.
function resolveEffectiveHome(linuxUser) {
  if (!linuxUser) return null;
  try {
    var home = require("./os-users").getLinuxUserHome(linuxUser);
    return home || null;
  } catch (e) {
    return null;
  }
}

// Extract serializable tool descriptors from MCP server instances.
// Used for IPC to worker processes (McpSdkServerConfigWithInstance is not serializable).
// A tool whose input schema cannot be converted is left out and reported
// through onSkipped; it is never registered with an empty schema.
function extractMcpDescriptors(mcpServers, onSkipped, toJSONSchema) {
  if (!mcpServers) return null;
  if (toJSONSchema === undefined) toJSONSchema = mcpToolSchema.loadToJSONSchema();
  var descriptors = [];
  var names = Object.keys(mcpServers);
  for (var i = 0; i < names.length; i++) {
    var serverName = names[i];
    var tools = mcpToolSchema.listServerTools(serverName, mcpServers[serverName], toJSONSchema, onSkipped);
    if (tools.length > 0) descriptors.push({ serverName: serverName, tools: tools });
  }
  return descriptors.length > 0 ? descriptors : null;
}

// Call an MCP tool handler by server name and tool name.
// Returns a promise that resolves with the tool result.
function callMcpToolHandler(mcpServers, serverName, toolName, args) {
  if (!mcpServers || !mcpServers[serverName]) {
    return Promise.reject(new Error("MCP server not found: " + serverName));
  }
  var tool = mcpToolSchema.findRegisteredTool(mcpServers[serverName], toolName);
  if (!tool) {
    return Promise.reject(new Error("MCP tool not found: " + serverName + "/" + toolName));
  }
  var handler = tool.handler;
  if (typeof handler !== "function") {
    return Promise.reject(new Error("MCP tool handler not a function: " + serverName + "/" + toolName));
  }
  try {
    return Promise.resolve(handler(args));
  } catch (e) {
    return Promise.reject(e);
  }
}

// Merge in-process MCP servers with remote (extension-bridged) MCP servers.
// Returns the merged object, or null if no servers exist.
function mergeMcpServers(localServers, getRemoteFn) {
  var merged = Object.create(null);
  var hasAny = false;
  if (localServers) {
    var lk = Object.keys(localServers);
    for (var i = 0; i < lk.length; i++) {
      merged[lk[i]] = localServers[lk[i]];
      hasAny = true;
    }
    console.log("[mergeMcpServers] local servers:", lk.join(", ") || "(none)");
  } else {
    console.log("[mergeMcpServers] local servers: null");
  }
  if (typeof getRemoteFn === "function") {
    var remote = getRemoteFn();
    if (remote) {
      var rk = Object.keys(remote);
      console.log("[mergeMcpServers] remote servers:", rk.join(", ") || "(none)");
      for (var j = 0; j < rk.length; j++) {
        merged[rk[j]] = remote[rk[j]];
        hasAny = true;
      }
    } else {
      console.log("[mergeMcpServers] remote servers: null/empty");
    }
  } else {
    console.log("[mergeMcpServers] getRemoteFn not a function");
  }
  console.log("[mergeMcpServers] merged result:", Object.keys(merged).join(", ") || "(none)");
  return hasAny ? merged : null;
}

// The discriminator tokens for a received-event log line. An event the adapter
// passes through unmapped carries only its raw type strings here, so a new CLI
// message type is visible in the journal without any body value reaching it.
// A non-string or empty discriminator is left out.
function unmappedEventTokens(msg) {
  var fields = [];
  switch (msg.yokeType) {
    case "unknown":
      fields.push(["rawType", msg.rawType]);
      fields.push(["subtype", msg.raw && msg.raw.subtype]);
      break;
    case "system":
      fields.push(["subtype", msg.subtype]);
      break;
    case "stream_event":
      fields.push(["eventType", msg.event && msg.event.type]);
      break;
    case "block_start":
      fields.push(["blockType", msg.blockType]);
      break;
    case "block_delta":
      fields.push(["deltaType", msg.delta && msg.delta.type]);
      break;
  }
  var out = "";
  for (var i = 0; i < fields.length; i++) {
    var v = fields[i][1];
    if (typeof v === "string" && v) out += " " + fields[i][0] + "=" + logField(v, 64);
  }
  return out;
}

// What a refused start of a session without an owner says, wherever it is asked.
var UNOWNED_REFUSAL = "This session belongs to no user, so nothing was started. Open a new session and name its user: " +
  "--user <username> on clagentic-console open-session, or \"user\" in a trigger file. An administrator can also " +
  "take this session over by writing into it in the console.";
var UNOWNED_HELD = "the session belonged to no user when it was due";

var BYPASS_BY_SETTINGS = "Claude's own settings start this session in Bypass permissions, which this console does not run. Choose a mode for the session.";

// As root, Claude refuses that mode itself and names only its flag.
function refusedAsRoot(text) { return text.indexOf("--dangerously-skip-permissions cannot be used with root") !== -1; }
function withRootNote(text) {
  if (!refusedAsRoot(text)) return text;
  return text + "\nClaude's own settings name Bypass permissions as the default mode, which this console does not run. Take that entry out.";
}

function createSDKBridge(opts) {
  var cwd = opts.cwd;
  var slug = opts.slug || "";
  var sm = opts.sessionManager;   // session manager instance
  var send = opts.send;           // broadcast to all clients
  // Every registered agent has a recorded capability set from the first moment,
  // so a query that starts before warmup finishes is still gated on its agent.
  sessionCapabilities.seedCapabilities(sm);
  var pushModule = opts.pushModule;
  var adapter = opts.adapter;
  var adapters = opts.adapters || {};
  // Whether the daemon isolates users at the OS level. An agent that does not
  // support that (Codex) is disabled then: never created, never started.
  var osUsersMode = !!opts.osUsers;
  // The Linux account a session's processes run as ({ linuxUser, info }), null
  // when os-users mode is off or there is no session (a runtime that serves
  // everyone, such as a model-list warmup). In os-users mode a session without
  // an owner, or whose owner cannot be run as, throws the named OsUserError.
  // Every path that starts a process for the session asks this first, so none
  // falls through to the daemon account.
  function sessionAccount(session) {
    if (!session) return null;
    if (osUsersMode && !session.ownerId) {
      throw new osUsersLib.OsUserError(osUsersLib.OS_USER_ERROR.SESSION_UNOWNED, UNOWNED_REFUSAL);
    }
    try {
      return osUsersLib.resolveOwnerAccount({ osUsers: osUsersMode, ownerId: session.ownerId, findUserById: usersModule.findUserById });
    } catch (e) {
      throw e instanceof osUsersLib.OsUserError ? e : new osUsersLib.OsUserError(osUsersLib.OS_USER_ERROR.LOOKUP_FAILED, "The owner of this session could not be verified, so nothing was started: " + (e && e.message));
    }
  }
  function ownerRefusal(session) {
    try {
      sessionAccount(session);
      return null;
    } catch (e) {
      return e;
    }
  }
  // Why this session takes no turn now, as
  // { text, code?, unknown, account?, held? }, or null. Asked of every turn,
  // whoever wants it: os-users mode refuses a session without an owner or with
  // one it cannot run as, and no mode with several users runs a turn for an
  // owner without access. `unknown` is a check that could not be made; `account`
  // is a refusal about the owner's Linux account; `held` is what a scheduled
  // input kept back for it says.
  function turnRefusal(session) {
    var blocked = ownerRefusal(session);
    var rights = opts.getRightsRefusal ? opts.getRightsRefusal(session) : null;
    if (!blocked) return rights;
    var codes = osUsersLib.OS_USER_ERROR;
    return {
      text: blocked.message,
      code: blocked.code,
      unknown: blocked.code === codes.LOOKUP_FAILED || !!(rights && rights.unknown),
      account: blocked.code !== codes.RECORD_MISSING && blocked.code !== codes.SESSION_UNOWNED,
      held: blocked.code === codes.SESSION_UNOWNED ? UNOWNED_HELD : undefined,
    };
  }
  function refuseTurn(session, refusal) {
    console.warn("[sdk-bridge] refused a turn in session " + (session && session.localId) + (refusal.code ? ": " + refusal.code : ""));
    var error = { type: "error", text: refusal.text };
    if (refusal.code) error.code = refusal.code;
    sendAndRecord(session, error);
    session.loadRefusedAt = 0;
    // A turn that is running, or may still be, is left as it is; only the new
    // input is refused.
    var query = session.queryInstance;
    if (session.streamTurnOpen || (query && typeof query.stopPending === "function" && query.stopPending())) return;
    session.isProcessing = false;
    onProcessingChanged();
    sendAndRecord(session, { type: "done", code: 1 });
  }
  // What startQuery resolves with when a start ends without a turn; a start that
  // a turn came of resolves with nothing.
  function noTurnOutcome(text, fields) {
    return { refused: Object.assign({ text: text, retryable: false }, fields) };
  }
  // Tells the session that its start ended without a turn (`entry` where it is
  // shown more than the error line) and answers the outcome for the caller.
  function startRefused(session, text, fields, entry) {
    // A wait for room is said once (`quiet` afterwards), until a turn starts,
    // another refusal comes, or none for twice the longest pause. A person is told.
    var load = !!(fields && fields.retryable && !fields.failed);
    var quiet = load && !session.startedByPerson && Date.now() - session.loadRefusedAt < 2 * WAIT_MAX_MS;
    session.loadRefusedAt = load ? Date.now() : 0;
    session.isProcessing = false;
    onProcessingChanged();
    if (!quiet) sendAndRecord(session, entry || { type: "error", text: text });
    if (!quiet) sendAndRecord(session, { type: "done", code: 1 });
    sm.broadcastSessionList();
    return Object.assign(noTurnOutcome(text, fields), { quiet: quiet });
  }
  // mcpServers may be either a static object or a getter function of the
  // session. The getter form lets callers make and gate servers per session
  // (e.g. clay-browser is only exposed while the session's person has a browser
  // connected).
  var _mcpServersSrc = opts.mcpServers || null;
  function getMcpServers(session) {
    if (typeof _mcpServersSrc === "function") return _mcpServersSrc(session) || null;
    return _mcpServersSrc;
  }
  var getRemoteMcpServers = opts.getRemoteMcpServers || null;
  // The server's permission settings, read at each decision so a change needs
  // no restart. Absent means the defaults (nothing turned off).
  function autoApproveReadOnlyOn() {
    var settings = typeof opts.getPermissionSettings === "function" ? opts.getPermissionSettings() : null;
    return !settings || settings.autoApproveReadOnly !== false;
  }
  // The mode a client is shown for a session: its own, else what Claude named
  // (sessions.js effectiveSessionMode). A session manager without the helper
  // (a test double) gets the same fallback inline.
  function shownMode(session) {
    if (typeof sm.effectiveSessionMode === "function") return sm.effectiveSessionMode(session);
    return (session && (session.permissionMode || session.reportedMode)) || null;
  }
  var clayPort = opts.clayPort || 2633;
  var clayTls = opts.clayTls || false;
  var onProcessingChanged = opts.onProcessingChanged || function () {};

  // --- Environment saved in Settings ---
  // The variables Settings add to the environment of an agent runtime, read
  // fresh at every runtime start, so a change reaches the runtimes started
  // after it; a runtime already running keeps the environment it started with.
  // Null when there are none (no settings source, or nothing saved): the
  // runtime then has the daemon's own environment. `session` is the session the
  // runtime is for: which settings reach it depends on who owns it (see
  // getRuntimeEnvSettings in lib/project.js). No session is a runtime that
  // serves everyone, such as a model-list warmup.
  function getRuntimeEnvOverlay(session) {
    if (typeof opts.getRuntimeEnvSettings !== "function") return null;
    var settings = opts.getRuntimeEnvSettings(session) || {};
    var overlay = runtimeEnv.buildRuntimeEnvOverlay([
      { label: "shared", text: settings.shared },
      { label: "project " + slug, text: settings.project },
    ]);
    return runtimeEnv.hasOverlay(overlay) ? overlay : null;
  }

  // queryOptions with runtimeEnv set: the settings' variables, or null for
  // none. Always set, because an adapter that keeps a server per environment
  // (Codex) refuses a caller that does not say which one it is.
  function withRuntimeEnv(queryOptions, session) {
    queryOptions.runtimeEnv = getRuntimeEnvOverlay(session);
    return queryOptions;
  }

  // --- Identity surface (lib/identity) ---
  // Everything here is inert unless the daemon configuration has an `identity`
  // block: no provider or issuer code is loaded, no provider is asked, no file is made, and the
  // query options carry no identity member.
  var _identity = null;
  function identityConfig() {
    var cfg = typeof opts.getConfig === "function" ? opts.getConfig() : null;
    return cfg ? cfg.identity : undefined;
  }
  function getIdentity() {
    if (!_identity) {
      _identity = require("./identity").createIdentity({
        getConfig: identityConfig,
        configDir: require("./config").CONFIG_DIR,
      });
    }
    return _identity;
  }

  // The identity lease of one agent process, or null when no provider is
  // configured. `agent` is the persona agent the process runs as, if any.
  async function beginIdentity(vendorId, agent, linuxUser, initiator) {
    var identity = getIdentity();
    if (!identity.isEnabled()) return null;
    var owner = null;
    if (linuxUser) {
      var resolved = require("./identity/owner").resolveOwner(linuxUser, require("./os-users").resolveOsUserInfo, console.warn);
      if (resolved.unresolved) {
        return identity.declared(initiator, "owner_unresolved", "the session's OS user could not be looked up");
      }
      owner = resolved.owner;
    }
    return identity.begin({
      definition: (agent && slugifyAgentName(agent)) || null,
      initiator: initiator,
      rt: vendorId === "claude" ? "claude-code" : vendorId,
      owner: owner,
    });
  }

  // The actor and chain the pages are shown. Kept in memory only, and sent only
  // to the pages of this session, and only when there is one or one to take back.
  function setIdentityActor(session, actor) {
    var previous = session.identityActor || null;
    if (JSON.stringify(previous) === JSON.stringify(actor)) return;
    session.identityActor = actor;
    sendToSession(session, identityActor.identityMessage(session));
  }

  // Puts the lease's record on the session and tells the person once when the
  // provider could not supply an identity (not on every start that fails alike).
  function recordIdentity(session, lease) {
    var previous = session.identity || null;
    session.identity = lease.record;
    setIdentityActor(session, lease.actor || null);
    var unchanged = !!previous && JSON.stringify(previous) === JSON.stringify(lease.record);
    if (lease.notice && !(previous && previous.unavailable === lease.record.unavailable)) {
      sendAndRecord(session, { type: "diagnostic", severity: "warning", source: "identity", message: lease.notice });
    }
    if (!unchanged) sm.saveSessionFile(session);
  }

  function clearIdentityRecord(session) {
    setIdentityActor(session, null);
    if (!session.identity) return;
    delete session.identity;
    sm.saveSessionFile(session);
  }

  // Tells each connected client the agent registry again, after something
  // changed what it holds (a vendor's live capabilities were recorded). Install
  // state is per OS identity, so the project supplies a sender that gives every
  // client its own; the default is a single broadcast for a daemon account.
  function sendVendorRegistry() {
    if (typeof opts.sendVendorRegistry === "function") {
      opts.sendVendorRegistry();
      return;
    }
    send(buildVendorRegistryMessage(sm, null));
  }

  var _cachedFreshAuthState = null;
  var _cachedFreshAuthAt = 0;

  var _cachedFreshAuthSig = null;

  // The auth probes read the environment the session's runtime starts with
  // (Settings over the daemon's), so a provider chosen in Settings counts.
  function getFreshAuthState(force, session) {
    var yoke = require("./yoke");
    var now = Date.now();
    var overlay = getRuntimeEnvOverlay(session);
    var sig = runtimeEnv.envSignature(overlay) + "\0" + (osUsersMode ? "os" : "");
    if (!force && _cachedFreshAuthState && _cachedFreshAuthSig === sig && now - _cachedFreshAuthAt < 15000) {
      return _cachedFreshAuthState;
    }
    if (force) yoke.invalidateAuthCache();
    _cachedFreshAuthState = yoke.checkAuth(overlay, osUsersMode);
    _cachedFreshAuthSig = sig;
    _cachedFreshAuthAt = now;
    return _cachedFreshAuthState;
  }

  // The environment a session's runtime is started with: the daemon's own,
  // then the Settings variables. The same composition the spawn performs.
  function getEffectiveRuntimeEnv(session) {
    return runtimeEnv.composeRuntimeEnv(process.env, getRuntimeEnvOverlay(session));
  }

  // The message that replaces "not logged in" when the session's agent talks
  // to a configured cloud provider, or null.
  function providerFailureFor(session, vendorId) {
    return providerAuthFailure(vendorId, getEffectiveRuntimeEnv(session), osUsersMode);
  }

  function isAuthErrorMessage(errDetail) {
    if (!errDetail) return false;
    var errLower = String(errDetail).toLowerCase();
    return errLower.indexOf("not logged in") !== -1
      || errLower.indexOf("unauthenticated") !== -1
      || errLower.indexOf("authentication") !== -1
      || errLower.indexOf("sign in") !== -1
      || errLower.indexOf("log in") !== -1
      || errLower.indexOf("please login") !== -1;
  }

  // The vendor a session runs on: its own, else the project's default adapter's.
  function sessionVendorId(session) {
    return session.vendor || (adapter && adapter.vendor) || yokeRegistry.ids()[0];
  }

  // The shared vendor resolution (session, else stored meta, else the project's
  // default vendor); see session-vendor.js.
  function resolveVendorFor(session) {
    return resolveVendor(session, {
      lookupMetaVendor: sm.lookupMetaVendor,
      defaultVendor: sm.defaultVendor || (adapter && adapter.vendor) || null,
    });
  }

  // Makes sure the session carries a vendor before a query starts. A vendor
  // recorded in the meta is put back on the session. With none recorded the
  // session is bound once to the project's default vendor, written into its
  // meta, and the session is told so in one line. Returns null when the
  // session is ready, else the reason it is refused: "unreadable" (the meta
  // could not be read, so its vendor is unknown) or "no-default". Nothing is
  // bound or saved on a refusal.
  function ensureSessionVendor(session) {
    if (session.vendor) return null;
    var resolved = resolveVendorFor(session);
    if (resolved.source === "error") return "unreadable";
    if (!resolved.vendor) return "no-default";
    session.vendor = resolved.vendor;
    if (resolved.source === "default") {
      if (typeof sm.saveSessionFile === "function") sm.saveSessionFile(session);
      var boundName = yokeRegistry.isKnown(resolved.vendor) ? yokeRegistry.displayNameFor(resolved.vendor) : resolved.vendor;
      sendAndRecord(session, {
        type: "info",
        text: "This session had no recorded agent. It is now bound to " + boundName + ", the project's default agent.",
      });
    }
    return null;
  }

  // Message shown when the user stops a turn; each agent words it itself.
  function interruptMessageFor(session) {
    var vendor = sessionVendorId(session);
    return yokeRegistry.isKnown(vendor)
      ? yokeRegistry.get(vendor).interruptMessage
      : "Interrupted.";
  }

  function notifyAuthRequired(session, title, authLinuxUser, canAutoLogin, loginCommand) {
    return notifyAuthRequiredCore(pushModule, {
      slug: slug,
      session: session,
      title: title,
      vendor: session.vendor || (adapter && adapter.vendor) || "claude",
      loginCommand: loginCommand,
      linuxUser: authLinuxUser,
      canAutoLogin: canAutoLogin,
    });
  }

  function logAuthDecision(stage, session, errDetail, authState) {
    var vendor = session && session.vendor ? session.vendor : "(none)";
    var errSnippet = errDetail ? String(errDetail).replace(/\s+/g, " ").slice(0, 180) : "";
    var authSummary = authState ? JSON.stringify(authState) : "(none)";
    console.warn("[sdk-bridge] auth decision [" + stage + "] vendor=" + vendor + " auth=" + authSummary + (errSnippet ? " err=" + errSnippet : ""));
  }

  function getModelsForVendor(vendor) {
    if (vendor && sm.modelsByVendor && sm.modelsByVendor[vendor]) return sm.modelsByVendor[vendor];
    return sm.availableModels || [];
  }

  // Model list entries may be plain strings (Codex) or { value, displayName }
  // objects (Claude SDK). Normalize to the identifier string.
  function modelEntryValue(entry) {
    if (!entry) return "";
    if (typeof entry === "string") return entry;
    return entry.value || entry.id || "";
  }

  function modelListContains(list, modelId) {
    if (!list || !modelId) return false;
    for (var mi = 0; mi < list.length; mi++) {
      if (modelEntryValue(list[mi]) === modelId) return true;
    }
    return false;
  }

  // Resolve a shorthand model name (e.g. "opus[1m]") to its full ID
  // in the vendor model list (e.g. "claude-opus-4.6[1m]").
  function resolveModelInList(list, modelId) {
    if (!list || !modelId) return null;
    var lc = modelId.toLowerCase();
    for (var mi = 0; mi < list.length; mi++) {
      var val = modelEntryValue(list[mi]);
      if (val === modelId) return val;
    }
    for (var mi = 0; mi < list.length; mi++) {
      var val = modelEntryValue(list[mi]);
      if (!val || val === "default") continue;
      var vlc = val.toLowerCase();
      if (vlc.indexOf(lc) !== -1 || lc.indexOf(vlc) !== -1) return val;
    }
    return null;
  }

  function sendModelInfoForVendor(vendor, model) {
    send({
      type: "model_info",
      model: model || "",
      models: getModelsForVendor(vendor),
      vendor: vendor || (adapter && adapter.vendor) || "claude",
      availableVendors: sm.availableVendors || [],
    });
  }

  // lr-041af8: session-scoped counterpart to sendModelInfoForVendor above.
  // A single session's model choice (setModel, or the worker-driven
  // model_changed event) must only update the chip for clients CURRENTLY
  // VIEWING that session — sendModelInfoForVendor's broadcast (send()) was
  // overwriting every other open session's model_info with whatever session
  // last called setModel. Falls back to the broadcast helper when no session
  // is available yet (mirrors setModel's own no-session-vendor-bound branch).
  function sendModelInfoToSession(session, vendor, model) {
    if (!session) {
      sendModelInfoForVendor(vendor, model);
      return;
    }
    sendToSession(session, {
      type: "model_info",
      model: model || "",
      models: getModelsForVendor(vendor),
      vendor: vendor || (adapter && adapter.vendor) || "claude",
      availableVendors: sm.availableVendors || [],
    });
  }
  var onTurnDone = opts.onTurnDone || null;

  // A close, abort or kill that throws is reported with the session and the
  // error message; the cleanup around it carries on as it did.
  function logCleanupFailure(session, what, err) {
    console.error("[sdk-bridge] " + what + " failed for session " + session.localId + ": " + ((err && err.message) || String(err)));
  }

  // Gives back the live-query slot a session holds (see startQuery's claim).
  function releaseLiveSlot(session, note) {
    if (!session._isCountedLive) return;
    session._isCountedLive = false;
    _activeLiveCount = Math.max(0, _activeLiveCount - 1);
    console.log("[sdk-bridge] Live query count: " + _activeLiveCount + "/" + MAX_CONCURRENT_SESSIONS + " (project " + slug + " session " + session.localId + " " + note + ")");
  }

  // Takes the entries `dealt` picks out of the unanswered choices (askedModes).
  function settleAsked(session, dealt) {
    var taken = (session.askedModes || []).filter(dealt);
    if (!taken.length) return taken;
    session.askedModes = session.askedModes.filter(function (asked) { return taken.indexOf(asked) === -1; });
    taken.forEach(function (asked) { asked.settled = true; asked.wake(); });
    return taken;
  }

  function holdLeft(session) {
    var left = session.leftModes;
    session.permissionMode = left.chain.length ? left.chain[left.chain.length - 1].mode : left.before;
    sm.saveSessionFile(session);
  }

  // A query leaves its session: what it has not answered is kept. Run in the
  // same step, so that no start reads the mode from before.
  function keepAsked(session, query) {
    var taken = settleAsked(session, function (asked) { return asked.query === query; });
    if (!taken.length) return;
    var replaced = taken[0].replaced;
    session.leftModes = { before: replaced === undefined ? session.permissionMode : replaced, chain: taken };
    holdLeft(session);
  }

  // A kept choice refused late is taken back, unless something newer stands.
  function takeBack(session, asked) {
    var left = session.leftModes, at = left ? left.chain.indexOf(asked) : -1;
    if (at === -1) return;
    var stored = left.chain[left.chain.length - 1].mode;
    left.chain.splice(at, 1);
    if (session.permissionMode === stored) holdLeft(session);
  }

  // The one way a session's query is detached outside processQueryStream's
  // finally: abort, end the queue, drop the references and give back the live
  // slot together. A detach that left the slot held would let the next start
  // claim a second one while the ending stream's finally, no longer owning the
  // session, releases nothing.
  function detachQuery(session, note) {
    keepAsked(session, session.queryInstance);
    if (session.abortController) {
      try { session.abortController.abort(); }
      catch (e) { logCleanupFailure(session, "detach: abort", e); }
    }
    if (session.messageQueue) {
      try { session.messageQueue.end(); }
      catch (e) { logCleanupFailure(session, "detach: message queue end", e); }
    }
    session.queryInstance = null;
    session.messageQueue = null;
    session.abortController = null;
    session.streamTurnOpen = false;
    releaseLiveSlot(session, note);
  }

  // Ends a query that waits between turns, so the next turn starts another.
  function releaseQuery(session, note) {
    if (session.queryInstance && typeof session.queryInstance.close === "function") {
      try { session.queryInstance.close(); }
      catch (e) { logCleanupFailure(session, note + ": query close", e); }
    }
    detachQuery(session, note);
    // Its background work ran in its process. The ending stream no longer owns
    // the session, so it is cleared here.
    backgroundTasks.clear(session);
    taskPanel.publish(sm, session, session.vendor, slug);
  }

  // --- Idle session reaper ---
  // In single-user (in-process) mode, each session's Claude child process stays
  // alive between turns because the messageQueue push-stream is never ended.
  // Without a reaper, processes accumulate indefinitely as users switch between
  // sessions and projects. This reaper ends the messageQueue for sessions that
  // have been idle for IDLE_TIMEOUT_MS, allowing processQueryStream's finally
  // block to clean up the child process. Session state on disk is preserved —
  // the next startQuery() call resumes with a fresh process.
  //
  // lr-f36626: that resume-cleanly assumption is true for an idle human but
  // was FALSE for a session correctly WAITING on a live backgrounded Task
  // (Agent-tool dispatch) — isProcessing is false in that state (the parent
  // turn already completed a 'result'), so this loop previously saw no
  // difference between "abandoned" and "waiting on a live child" and reaped
  // both after IDLE_TIMEOUT_MS, orphaning the child's stream. Fixed at the
  // source rather than here: session.lastActivityAt is now also bumped on
  // genuine subagent stream activity (processSubagentMessage and the
  // tool_progress/task_progress/task_updated/task_started branches in
  // sdk-message-processor.js), so a progressing child keeps pushing this
  // loop's idle clock forward for as long as it keeps producing output.
  // A background agent that was launched and has not sent its terminal
  // task_notification holds an activity token, so isProcessing stays true and
  // the reaper skips the session however long the agent is silent: a long
  // build or test run emits nothing for tens of minutes, and ending the query
  // would kill it. The token is released by the terminal notification or the
  // query ending; a token leaked with no query is recovered by the
  // sweepStaleTokens backstop below, and memory pressure (lib/memory-shed.js)
  // still ends such a session and names its agents through
  // lib/session-reclaim.js. A tracked Task with no held token (isProcessing
  // false) is not protected by this rule and is reaped after the timeout.
  //
  // A session with ANY open operator prompt is never reaped (see the
  // pendingCount check in startIdleReaper): a background agent blocked on a
  // permission prompt emits nothing, so its silence is the operator's to
  // break, not evidence that it died. When a silent child IS reaped, the
  // operator is told which agents were interrupted.
  var IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
  var IDLE_CHECK_INTERVAL_MS = 60 * 1000; // check every 60 seconds
  // lr-5450ef: BACKSTOP staleness window for the activity registry's leak
  // resistance (see lib/session-activity.js header, layer 3). Deliberately
  // shorter than IDLE_TIMEOUT_MS — this is recovering a session pinned by a
  // leaked token (no live query, no way for the user to self-heal by typing
  // again, since every message they send just buffers), not reaping a
  // genuinely-idle-but-live session, so it should not make an operator wait
  // a full 30 minutes to get their session back.
  var ACTIVITY_STALE_MS = 5 * 60 * 1000; // 5 minutes
  var _idleReaperTimer = null;

  function startIdleReaper() {
    if (_idleReaperTimer) return;
    _idleReaperTimer = setInterval(function () {
      var now = Date.now();
      var skippedForPrompt = [];
      var skippedForKeepAlive = [];
      var skippedForBackground = [];
      var skippedForOpenTurn = [];
      sm.sessions.forEach(function (session) {
        if (session.destroying) return;

        // lr-58c813: divergence probe, READ ONLY — observe the raw/derived
        // activity values exactly as production has them right now, before
        // any reaper-driven correction below runs this tick. See the
        // _recordActivityDivergenceIfAny doc comment for why "before" matters.
        _recordActivityDivergenceIfAny(session);

        // lr-5450ef: sweepStaleTokens BACKSTOP — recover a session pinned by
        // a leaked activity token (isProcessing derives true from the
        // registry, but there is no live queryInstance left to ever call
        // startQuery/bumpGeneration again). This is the "sweepStaleTokens
        // has ZERO production call sites" gap: the registry's own PRIMARY
        // layer (bumpGeneration) only runs from inside startQuery, which a
        // pinned isProcessing prevents from ever being reached — nothing
        // upstream of this reaper can self-heal that state. Runs BEFORE the
        // "skip if isProcessing" idle-query check below on purpose, since a
        // session with a leaked token and no queryInstance would otherwise
        // never reach any reaper logic at all (lr-5450ef diagnosis: "the
        // trap is self-sealing").
        if (session.isProcessing && !session.queryInstance) {
          var sweepResult = sessionActivity.sweepStaleTokens(session, ACTIVITY_STALE_MS);
          if (sweepResult.changed) {
            console.log("[sdk-bridge] Idle reaper: swept " + sweepResult.swept +
              " stale activity token(s) for session " + session.localId +
              ", recovering isProcessing=false" +
              (session.title ? " title=" + JSON.stringify(session.title) : ""));
            session.isProcessing = false;
            onProcessingChanged();
            sm.broadcastSessionList();
          }
        }

        // Skip sessions that are actively processing, have no query,
        // or are single-turn (Ralph Loop — managed by onQueryComplete).
        // A session whose isProcessing is held by a tracked background agent
        // that has not reached its terminal notification is skipped like any
        // processing session: killing it closes the query that hosts the
        // agent and the work it is doing. The token is released at the
        // terminal task_notification or when the query ends, and a token
        // leaked with no query is recovered by the sweep above.
        if (session.isProcessing) return;
        if (!session.queryInstance) return;
        if (session.singleTurn) return;

        // Operator-set keep-alive: a coordinator that idles waiting on other
        // sessions' messages emits nothing, so its silence is not evidence it
        // is abandoned. Only the operator unpinning it (or memory pressure,
        // lib/memory-shed.js, which does not read this flag) ends it.
        if (session.keepAlive) {
          skippedForKeepAlive.push(logField(session.localId)
            + ":idle=" + Math.round((now - (session.lastActivityAt || 0)) / 60000) + "min");
          return;
        }

        // A session with an open prompt (its own, or a background agent's) is
        // waiting on the operator, not idle: an agent blocked on a prompt
        // emits no stream events, so the activity clock cannot tell. Ending
        // it would abort the pending tool call and destroy the agent's work.
        // Memory pressure is handled by lib/memory-shed.js, not this timer.
        var openPrompts = promptsFor(sm).pendingCount(session);
        if (openPrompts > 0) {
          skippedForPrompt.push(logField(session.localId) + ":prompts=" + openPrompts
            + ":idle=" + Math.round((now - (session.lastActivityAt || 0)) / 60000) + "min");
          return;
        }

        // A top-level stream turn that is open is work in progress whoever
        // started it (a CLI-started wake turn sets no isProcessing and moves
        // no clock until its result). Ending the query would kill it. It ends
        // at its result, at query end, by interrupt, or by memory pressure.
        if (session.streamTurnOpen) {
          skippedForOpenTurn.push(logField(session.localId)
            + ":idle=" + Math.round((now - (session.lastActivityAt || 0)) / 60000) + "min");
          return;
        }

        // A live background task of any type (a Bash the lane waits on, a
        // monitor, an agent) is work the session is waiting for: it emits
        // nothing until its notification, and ending the query kills the
        // waiter. The set is cleared when the query ends.
        var liveTasks = backgroundTasks.count(session);
        if (liveTasks > 0) {
          skippedForBackground.push(logField(session.localId) + ":tasks=" + liveTasks
            + ":idle=" + Math.round((now - (session.lastActivityAt || 0)) / 60000) + "min");
          return;
        }

        var lastActivity = session.lastActivityAt || 0;
        if (now - lastActivity > IDLE_TIMEOUT_MS) {
          console.log("[sdk-bridge] Reaping idle session " + session.localId +
            " (idle " + Math.round((now - lastActivity) / 60000) + "min)" +
            (session.title ? " title=" + JSON.stringify(session.title) : ""));
          // Never silent when background agents are still registered: name
          // them and mark the session as expected to resume.
          sessionReclaim.announceLiveAgentReclaim({
            session: session,
            sm: sm,
            slug: slug,
            reason: "idle_reap",
            cause: "Clagentic: Console ended this session after " + Math.round(IDLE_TIMEOUT_MS / 60000)
              + " minutes without activity.",
          });
          // End the query so the for-await loop in processQueryStream
          // exits naturally, triggering the finally block cleanup.
          // Works for both in-process (messageQueue.end) and worker (handle.close) paths.
          var closed = false;
          if (session.queryInstance && typeof session.queryInstance.close === "function") {
            try { session.queryInstance.close(); closed = true; }
            catch (e) { logCleanupFailure(session, "idle reaper: query close", e); }
          } else if (session.messageQueue && typeof session.messageQueue.end === "function") {
            try { session.messageQueue.end(); closed = true; }
            catch (e) { logCleanupFailure(session, "idle reaper: message queue end", e); }
          }
          // The query is ending but its stream's finally has not run yet. Left
          // attached, it would take in the next message and the page would get
          // that message back unsent. Detached, the next message starts a fresh
          // query, and the ending stream's finally sees it no longer owns the
          // session. The live slot goes with the query so the new start claims
          // its own; a close that threw leaves everything attached to retry.
          if (closed) {
            detachQuery(session, "idle reap");
          }
        }
      });
      if (skippedForKeepAlive.length) {
        debugLog("[sdk-bridge] Idle reaper: skipped " + skippedForKeepAlive.length
          + " keep-alive session(s): project=" + logField(slug)
          + " sessions=" + skippedForKeepAlive.join(","));
      }
      // One line per sweep, so "a session with an open prompt is never reaped"
      // can be read from the journal rather than inferred from its absence.
      if (skippedForPrompt.length) {
        console.log("[sdk-bridge] Idle reaper: skipped " + skippedForPrompt.length
          + " session(s) with an open prompt: project=" + logField(slug)
          + " sessions=" + skippedForPrompt.join(","));
      }
      if (skippedForOpenTurn.length) {
        console.log("[sdk-bridge] Idle reaper: skipped " + skippedForOpenTurn.length
          + " session(s) with an open stream turn: project=" + logField(slug)
          + " sessions=" + skippedForOpenTurn.join(","));
      }
      if (skippedForBackground.length) {
        console.log("[sdk-bridge] Idle reaper: skipped " + skippedForBackground.length
          + " session(s) with live background tasks: project=" + logField(slug)
          + " sessions=" + skippedForBackground.join(","));
      }
    }, IDLE_CHECK_INTERVAL_MS);
    // Don't prevent process exit
    if (_idleReaperTimer.unref) _idleReaperTimer.unref();
  }

  function stopIdleReaper() {
    if (_idleReaperTimer) {
      clearInterval(_idleReaperTimer);
      _idleReaperTimer = null;
    }
  }

  // --- Message processing (extracted to sdk-message-processor.js) ---
  // Session titles: what the agent holds is read from the transcript, and a name
  // a person gave here is sent to the agent; no query is ever started to produce
  // a title (session-ai-title.js).
  // The home is the session owner's on a shared multi-user daemon, null for the
  // daemon's own.
  function resolveOwnerHome(session) {
    var ownerId = session && session.ownerId;
    if (!ownerId) return null;
    var owner = usersModule.findUserById(ownerId);
    var ownerLinuxUser = owner && owner.linuxUser ? owner.linuxUser : null;
    return resolveEffectiveHome(ownerLinuxUser);
  }

  // The same home for a read made on the owner's behalf (the title refresh): in
  // os-users mode an owner who is unmapped, deleted or whose account is gone is
  // refused, so the daemon account's own transcripts are never read in their place.
  // A session without an owner starts nothing but is still read, so it is not
  // refused here.
  function resolveOwnerHomeStrict(session) {
    var refusal = session && session.ownerId ? ownerRefusal(session) : null;
    if (refusal) throw refusal;
    return resolveOwnerHome(session);
  }

  var refreshAiTitle = createAiTitleRefresher({
    sm: sm,
    cwd: cwd,
    resolveHome: resolveOwnerHomeStrict,
    person: sessionPerson,
    getRuntimeEnvOverlay: getRuntimeEnvOverlay,
    daemonHome: require("./config").REAL_HOME || require("os").homedir(),
    sendTitle: renameVendorSession,
  });

  // In os-users mode, the person a session's files are read for; else null.
  function sessionPerson(session) {
    if (!osUsersMode) return null;
    var owner = session && session.ownerId ? usersModule.findUserById(session.ownerId) : null;
    return personFiles.personFor(owner && owner.linuxUser);
  }

  var msgProcessor = attachMessageProcessor({
    sm: sm,
    send: send,
    slug: slug,
    cwd: cwd,
    pushModule: pushModule,
    adapter: adapter,
    onProcessingChanged: onProcessingChanged,
    onTurnDone: onTurnDone,
    refreshAiTitle: refreshAiTitle,
    onTeamCreate: opts.onTeamCreate || null,
    onTeamDelete: opts.onTeamDelete || null,
    onAgentSeen: opts.onAgentSeen || null,
    opts: opts,
    discoverSkillsWithMeta: function(cwdArg, homeOverride) { return discoverSkillsWithMeta(cwdArg, homeOverride); },
    mergeSkillsWithMeta: mergeSkillsWithMeta,
    // lr-3ccc78 — session-owner home resolution for skill/agent discovery on
    // a shared multi-user daemon. usersModule.findUserById(session.ownerId)
    // is the same pattern already used elsewhere in this file (getFreshAuthState).
    resolveSessionHome: resolveOwnerHome,
    sessionPerson: sessionPerson,
    providerFailureFor: providerFailureFor,
    interruptMessageFor: interruptMessageFor,
  });
  var processSDKMessage = msgProcessor.processSDKMessage;
  var sendAndRecord = msgProcessor.sendAndRecord;
  var sendToSession = msgProcessor.sendToSession;
  var lostConversation = createLostConversation({ sm: sm, onProcessingChanged: onProcessingChanged, sendAndRecord: sendAndRecord, sendToSession: sendToSession, hydrateImageRefs: opts.hydrateImageRefs, imagesDir: opts.imagesDir });

  // --- MCP elicitation ---

  function handleElicitation(session, request, opts) {
    // Ralph Loop: auto-reject elicitation in autonomous mode
    if (isLoopRun(session)) {
      return Promise.resolve({ action: "reject" });
    }

    var opened = promptsFor(sm).open(session, "elicitation", request, { signal: opts && opts.signal });

    // No push or feed item for a prompt that ended at once (its signal was
    // already aborted). The registry closes both when the prompt settles.
    if (opened.pending) {
      var elicitationText = {
        title: (request.serverName || "MCP Server") + " needs input",
        body: withPromptLabel(opened.label, request.message || "Waiting for your response"),
      };
      // Body carries MCP message text: owner only, never a blind broadcast.
      notifyFor(pushModule).notify("elicitation", {
        slug: slug,
        sessionId: session.localId,
        requestId: opened.requestId,
      }, { push: elicitationText, banner: elicitationText }, { ownerId: session.ownerId });
    }

    return opened.answer;
  }


  // --- Linux user project directory setup ---
  // Has the session owner's account make its .claude project folder and take a
  // copy of the CLI session file, before a query resumes from it. A copy that
  // cannot be made is said in the session, or handed to `onNotCopied`.
  function ensureLinuxUserProjectDir(linuxUser, session, onNotCopied) {
    function skipped(why) {
      console.log("[sdk-bridge] Dir setup / session pre-copy for " + linuxUser + " skipped: " + why);
    }
    function showNotCopied(why) {
      if (onNotCopied) return onNotCopied(why);
      sendAndRecord(session, { type: "error", text: "This conversation could not be copied to your account, so it cannot be continued here. The original is unchanged. Reason: " + why });
    }
    try {
      var originalHome = require("./config").REAL_HOME || require("os").homedir();
      var osUsersMod = require("./os-users");
      var account = osUsersMod.resolveOsUserInfo(linuxUser);
      if (originalHome === account.home) return;
      // The console's copy goes where the person's own agent reads it.
      var folders = conversationPlace.folderNames(cwd);
      var target = folders.written;
      var conversation = null;
      var kept = null;
      try {
        if (session.cliSessionId) {
          // Something under that name that is no file is still handed on, so that
          // the copy that fails is said.
          conversation = conversationPlace.findConversation(originalHome, cwd, session.cliSessionId) ||
            conversationPlace.conversationPaths(originalHome, cwd, session.cliSessionId).filter(function (file) { return fs.existsSync(file); })[0] || null;
          // A folder Claude cut for a long path keeps the name it has.
          var folder = conversation ? path.basename(path.dirname(conversation)) : "";
          if (folders.starts.some(function (start) { return folder.indexOf(start) === 0; })) target = folder;
          var file = session.cliSessionId + ".jsonl";
          var theirs = path.join(account.home, ".claude", "projects");
          kept = {
            name: file,
            has: [sessionPathWithin(path.join(theirs, folders.written), session.cliSessionId, ".jsonl")],
            starts: folders.starts,
            older: folders.older.map(function (name) { return path.join(theirs, name, file); }),
          };
        }
      } catch (e) {
        // The folder is still made, without a copy.
        skipped(e.message);
        showNotCopied(e.message);
      }
      var done = osUsersMod.setUpSessionFolder(account, path.join(account.home, ".claude", "projects", target), conversation, kept);
      if (done.failed) {
        skipped(done.failed);
        if (done.copyNeeded) showNotCopied(done.failed);
      } else if (done.copied) console.log("[sdk-bridge] Pre-copied CLI session " + session.cliSessionId + " to " + linuxUser);
    } catch (e) {
      skipped(e.message);
    }
  }

  // --- SDK query lifecycle ---

  // Check if a tool should be auto-approved based on whitelist rules.
  // Returns { behavior: "allow", updatedInput } if whitelisted, or null if not.
  // Shared by handleCanUseTool and mate mention canUseTool handlers.
  function checkToolWhitelist(toolName, input, toolOpts, session) {
    // The "Auto-approve read-only tools" setting. Off sends every item below
    // (read-only built-ins, the safe Bash list, browser watch/unwatch, the MCP
    // servers the person enabled) to the normal prompt.
    if (!autoApproveReadOnlyOn()) return null;

    // Auto-approve read-only tools for ALL sessions.
    // These tools only inspect files and fetch data — no side effects.
    var readOnlyTools = { Read: true, Glob: true, Grep: true, WebFetch: true, WebSearch: true };
    if (readOnlyTools[toolName]) {
      return { behavior: "allow", updatedInput: input };
    }

    // MCP auto-approval keys on the SDK's report of which server serves the
    // tool (toolOpts.mcpServer), never on the tool-name prefix: a configured
    // server can be named anything, so a same-named tool from it would
    // otherwise borrow the approval. Only source "sdk" (an in-process server
    // this host registered) is trusted. No report (Codex approvals, older
    // CLIs) means no auto-approval and the call falls through to the prompt.
    var mcpSource = toolName.indexOf("mcp__") === 0 && toolOpts && toolOpts.mcpServer;
    var trustedMcpName = mcpSource && mcpSource.source === "sdk" && typeof mcpSource.name === "string"
      ? mcpSource.name : null;

    // Auto-approve safe browser MCP tools, only from the console's own
    // in-process browser server.
    // Only watch/unwatch: user explicitly chose which tab to share.
    // Everything else (screenshot, read_page, list_tabs, etc.) can expose
    // content from tabs the user didn't intend to share, so require approval.
    var safeBrowserTools = { browser_watch_tab: true, browser_unwatch_tab: true };
    if (trustedMcpName === "clay-browser" && toolName.indexOf("mcp__clay-browser__") === 0) {
      if (safeBrowserTools[toolName.substring("mcp__clay-browser__".length)]) {
        return { behavior: "allow", updatedInput: input };
      }
    }

    // Auto-approve remote MCP tools that the user explicitly enabled in project settings.
    // These are user-owned local MCP servers, so no additional permission prompt needed.
    // A browser's server standing in for a host's is always asked about.
    var standsIn = !!(session && session.mcpServedBy && session.mcpServedBy[trustedMcpName] === "standIn");
    if (trustedMcpName && !standsIn && toolName.indexOf("mcp__" + trustedMcpName + "__") === 0 && getRemoteMcpServers) {
      var _rmcp = getRemoteMcpServers(session);
      if (_rmcp && Object.prototype.hasOwnProperty.call(_rmcp, trustedMcpName)) {
        return { behavior: "allow", updatedInput: input };
      }
    }

    // Auto-approve safe Bash commands (read-only, non-destructive)
    // Applies to ALL sessions (mates and regular projects alike).
    // These are purely read-only commands that cannot modify files, install
    // packages, or change system state. Functionally equivalent to the
    // Read/Glob/Grep built-in tools which are already auto-approved.
    //
    // lr-74c8: this whitelist previously included multi-purpose tools
    // (interpreters, package managers, git, sed/awk, xargs, tee, find,
    // curl/wget/http) with only a first-word check, so e.g.
    // `python3 -c "..."`, `git push --force`, `xargs rm -rf`, and
    // `sed -i ... file` were silently auto-allowed. Those entries are
    // removed outright (they have no read-only-only form worth trusting to
    // a first-word check). `git` is retained but restricted to an
    // argument-validated read-only subcommand allowlist. A leading `sudo`
    // is NEVER stripped before this check — a sudo-prefixed command must
    // fall through to the normal user permission prompt.
    if (toolName === "Bash" && input && input.command) {
      var cmd = input.command.trim();
      // Redirection, newlines, a lone "&" and command substitution turn a
      // listed command into a write or a second command. Refuse them before
      // any splitting, quotes included; the call then reaches the prompt.
      if (hasUnapprovableShellSyntax(cmd)) return null;
      // Which commands are read-only, and which option tokens each accepts,
      // is declared in lib/bash-auto-approve.js. Commands that can write,
      // execute or hang (time, sort, uniq, csplit, xxd, yq, tree, ag/ack,
      // yes, ping, man, info, top, htop, timedatectl, tail, ss, file, sleep) are not
      // listed: a dropped entry only costs a prompt. `env` and `command` are
      // execution primitives and stay out for the same reason.
      // Split compound commands on operators (&&, ||, ;, |) while respecting
      // quoted strings and subshells so that e.g. grep -E "(a|b)" is not split
      var segments = splitShellSegments(cmd);
      // lr-74c8 (security review follow-up): splitShellSegments treats unquoted
      // $(...) and backtick command substitution as opaque inline text —
      // it never splits them out or inspects what's inside. That let
      // e.g. `echo $(rm -rf /)` / `echo \`rm -rf /\`` auto-approve on
      // firstWord `echo` alone, with the embedded command never
      // independently validated. splitShellSegments has exactly one
      // caller (here) plus a loose backward-compat test, so it is safe to
      // change, but changing its segmentation semantics for every caller
      // is riskier than gating at this single call site: any segment that
      // still contains an unquoted `$(`, backtick, or bare `` $`` marker
      // is treated as unwhitelistable outright and falls through to the
      // normal permission prompt, regardless of firstWord.
      var COMMAND_SUBSTITUTION_RE = /\$\(|`/;
      var allSafe = true;
      for (var si = 0; si < segments.length; si++) {
        var seg = segments[si].trim();
        if (!seg) continue;
        if (COMMAND_SUBSTITUTION_RE.test(seg)) {
          allSafe = false;
          break;
        }
        // Nothing is stripped before the first-word check: a leading env
        // assignment is refused up front ("=" in hasUnapprovableShellSyntax)
        // and a leading sudo always falls through to the prompt (lr-74c8).
        var segTokens = seg.split(/\s+/).filter(Boolean);
        var firstWord = segTokens[0];
        if (isAutoApprovableSegment(segTokens)) continue;
        allSafe = false;
        break;
      }
      if (allSafe) {
        return { behavior: "allow", updatedInput: input };
      }
    }

    return null; // Not whitelisted
  }

  // Whether a mode may be applied to this session, by the shared policy
  // (lib/permission-mode-policy.js). checkVendor adds the session's vendor
  // capability list to the check. A refusal is logged.
  function checkModeFor(session, mode, checkVendor) {
    var vendor = sessionCapabilities.effectiveVendorId(sm, session, adapter && adapter.vendor);
    return checkPermissionMode(mode, {
      supportedModes: checkVendor ? sessionCapabilities.capabilitiesFor(sm, vendor).permissionModes : null,
    });
  }

  // Whether the session's vendor declares the additive-settings capability.
  function supportsSettingsFile(session) {
    var vendor = sessionCapabilities.effectiveVendorId(sm, session, adapter && adapter.vendor);
    return sessionCapabilities.capabilitiesFor(sm, vendor).additiveSettings === true;
  }

  // checkModeFor, with a refusal logged under `what`; true when the mode is allowed.
  function modeAllowed(session, mode, what, checkVendor) {
    var verdict = checkModeFor(session, mode, checkVendor);
    if (!verdict.ok) {
      console.warn("[sdk-bridge] refused " + what + " " + logField(mode) + " in " + slug + ": " + verdict.error);
    }
    return verdict.ok;
  }

  // A loop's own coder or judge session: it runs with nobody there.
  function isLoopRun(session) {
    return !!(session.loop && session.loop.active && session.loop.role !== "crafting");
  }

  function handleCanUseTool(session, toolName, input, opts) {
    opts = opts || {};
    // An ask the user's own ask rule forced is a human prompt by the user's
    // stated intent (the SDK's matchedAskRule): none of the host-side
    // auto-approvals below - full auto, an autonomous loop, the read-only
    // whitelist, an earlier Allow for session - may answer it.
    var ruleForced = !!opts.matchedAskRule;

    // Full-auto mode: auto-approve everything except AskUserQuestion
    // (which still needs to go through the user interaction flow).
    // The mode is this session's own, else the project default, never another
    // session's. A query start takes no such default: it hands over no mode there.
    var sessionMode = session.permissionMode || sm.currentPermissionMode;
    if (!ruleForced && sessionMode === "bypassPermissions" && toolName !== "AskUserQuestion") {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }

    // Ralph Loop execution: auto-approve all tools, deny interactive ones.
    // Crafting sessions are interactive — user and Claude collaborate to build PROMPT.md / JUDGE.md.
    if (!ruleForced && isLoopRun(session)) {
      if (toolName === "AskUserQuestion") {
        return Promise.resolve({ behavior: "deny", message: "Autonomous mode. Make your own decision." });
      }
      if (toolName === "EnterPlanMode") {
        return Promise.resolve({ behavior: "deny", message: "Do not enter plan mode. Execute directly." });
      }
      // The loop's "Approve tools automatically" setting. A record that never
      // carried it approves, as every loop did before it existed. Off sends the
      // call down the normal path below (read-only list, then a prompt).
      if (session.loop.approveTools !== false) {
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
    }

    // Check shared whitelist (read-only tools, safe browser tools, safe bash commands)
    var whitelisted = ruleForced ? null : checkToolWhitelist(toolName, input, opts, session);
    if (whitelisted) {
      return Promise.resolve(whitelisted);
    }

    var prompts = promptsFor(sm);

    // AskUserQuestion: the operator's answers become the tool's input.
    if (toolName === "AskUserQuestion") {
      var asked = prompts.open(session, "ask_user", { input: input }, {
        toolUseId: opts.toolUseID,
        agentId: opts.agentID,
        signal: opts.signal,
      });
      // The push and the feed item follow the prompt, not the tool call: a call
      // the loop denied above, or one whose signal had already aborted, opens
      // no prompt and so has nothing to close the notification later. The
      // registry closes both when the prompt settles.
      var firstQuestion = input && input.questions && input.questions[0];
      if (asked.pending && input && input.questions) {
        var askText = {
          title: "Claude has a question",
          body: withPromptLabel(asked.label, firstQuestion ? firstQuestion.question : "Waiting for your response"),
        };
        // Content carries prompt text: owner only, never a blind broadcast.
        notifyFor(pushModule).notify("ask_user", {
          slug: slug,
          sessionId: session.localId,
          requestId: asked.requestId,
        }, { push: askText, banner: askText }, { ownerId: session.ownerId });
      }
      return asked.answer;
    }

    var kind = toolApprovalKind(toolName);

    // Auto-approve if tool was previously allowed for session (keyed on
    // toolName + input discriminator, not bare toolName — see
    // permissionGrantKey's doc comment for why the Skill tool needs this).
    // An Allow-for-session grant is a standing rule for every later call with
    // the same key. The SDK forbids that for an ask marked
    // suppressAlwaysAllowRule (a rule would grant more than this ask's own
    // action), so such an ask is never answered by an earlier grant. An ask
    // marked defaultToNo must open on No, which a silent approval would
    // bypass; that is the stricter, safe reading of the hint. A rule-forced ask
    // (matched_ask_rule) was put to the operator on purpose and is never
    // auto-approved either.
    // The same predicate decides whether Allow for session is offered.
    if (kind === "permission" && sessionGrantCanAnswer(Object.assign({ toolName: toolName, toolInput: input }, opts)) && prompts.isGranted(session, toolName, input)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }

    // Regular tool permission request: send to client and wait
    // The registry bounds the wait (daemon.json promptExpiryMinutes) and
    // fails closed when it ends.
    // The registry creates the notification and dismisses it when the
    // prompt settles.
    // A prompt raised by a background agent says so, on the card, the banner
    // and the push: otherwise it reads as the parent's own call and is easy
    // to miss while the parent sits idle.
    var asker = sessionReclaim.askerOf(session, prompts, { agentId: opts.agentID, toolUseId: opts.toolUseID });
    // Named by its kind, never by its task text, which the card shows apart.
    var agentName = !asker ? "" : asker.kind === UNKNOWN_AGENT ? " agent" : ' agent "' + asker.kind + '"';
    var agentPrefix = asker ? "Background" + agentName + ": " : "";
    var opened = prompts.open(session, kind, {
      toolName: toolName,
      toolInput: input,
      description: opts.description,
      decisionReason: (asker ? "Requested by " + (asker.kind === UNKNOWN_AGENT ? "a " : "") + "background" + agentName + ". " : "")
        + (opts.decisionReason || ""),
      vendor: session.vendor || (adapter && adapter.vendor) || "claude",
      suppressAlwaysAllowRule: opts.suppressAlwaysAllowRule,
      defaultToNo: opts.defaultToNo,
      matchedAskRule: opts.matchedAskRule,
      mcpServedBy: session.mcpServedBy,
    }, {
      toolUseId: opts.toolUseID,
      agentId: opts.agentID,
      signal: opts.signal,
      notification: {
        title: agentPrefix + permissionPushTitle(toolName, input),
        body: permissionPushBody(toolName, input),
        // Body carries tool name and input (may contain paths/code); the core
        // sends it to the session's owner only, never as a blind broadcast.
        push: { title: agentPrefix + permissionPushTitle(toolName, input), body: permissionPushBody(toolName, input) },
        slug: slug,
        sessionId: session.localId,
        toolName: toolName,
        toolInput: input,
      },
    });

    return opened.answer;
  }

  /**
   * Detect running Claude Code CLI processes that may conflict with our SDK queries.
   * Only returns processes whose cwd matches our project directory.
   * Returns an array of { pid, command } for each conflicting process found.
   */
  function findConflictingClaude() {
    try {
      var output = execFileSync("ps", ["ax", "-o", "pid,command"], { encoding: "utf8", timeout: 5000, stdio: ["pipe", "pipe", "pipe"] });
      var lines = output.trim().split("\n");
      var candidates = [];
      for (var i = 1; i < lines.length; i++) { // skip header
        var line = lines[i].trim();
        var m = line.match(/^(\d+)\s+(.+)/);
        if (!m) continue;
        var pid = parseInt(m[1], 10);
        var cmd = m[2];
        // Skip our own process
        if (pid === process.pid) continue;
        // Skip node processes (our daemon, dev watchers, etc.)
        if (/\bnode\b/.test(cmd.split(/\s/)[0])) continue;
        // Match actual claude binary (e.g. /Users/x/.claude/local/claude, /usr/local/bin/claude)
        if (/\/claude(\s|$)/.test(cmd) || /^claude(\s|$)/.test(cmd)) {
          candidates.push({ pid: pid, command: cmd.substring(0, 200) });
        }
      }

      // Filter to only processes whose cwd matches our project
      var results = [];
      for (var j = 0; j < candidates.length; j++) {
        var c = candidates[j];
        try {
          // Use /proc/<pid>/cwd symlink (always available on Linux, no lsof dependency)
          var procCwd = fs.readlinkSync("/proc/" + c.pid + "/cwd");
          if (procCwd === cwd) {
            results.push(c);
          }
        } catch (e) {
          // /proc read failed — include as candidate anyway (conservative)
          results.push(c);
        }
      }
      return results;
    } catch (e) {
      return [];
    }
  }

  /**
   * Verify that a PID is actually a claude binary process (not arbitrary).
   */
  function isClaudeProcess(pid) {
    try {
      var output = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 3000, stdio: ["pipe", "pipe", "pipe"] }).trim();
      return /\/claude(\s|$)/.test(output) || /^claude(\s|$)/.test(output);
    } catch (e) {
      return false;
    }
  }

  async function processQueryStream(session) {
    // Capture references at start so we only clean up OUR resources in finally,
    // not resources from a newer query that may have been created after an abort.
    var myQueryInstance = session.queryInstance;
    var myAbortController = session.abortController;
    var myWorkerState = session._adapterWorkerState || null;
    var myIdentityLease = session._identityLease || null;
    var myStart = session._agentStart || null;
    if (myIdentityLease) session._identityLease = null;
    console.log("[sdk-bridge] processQueryStream: starting for-await loop, vendor=" + (session.vendor || adapter.vendor));
    try {
      // Per-query receive sequence: a Send now marker records it, so a result the
      // stream had already yielded cannot be taken for the abort the marker expects.
      session.queryReceiveSeq = 0;
      for await (var msg of myQueryInstance) {
        session.queryReceiveSeq++;
        if (msg && msg.yokeType !== "text_delta" && msg.yokeType !== "thinking_delta" && msg.yokeType !== "tool_input_delta") {
          console.log("[sdk-bridge] processQueryStream: received event yokeType=" + msg.yokeType + unmappedEventTokens(msg));
        }
        // Handle worker meta events (context_usage, model_changed, etc.)
        if (msg && msg.type === "_worker_meta") {
          var metaData = msg.data || {};
          switch (msg.subtype) {
            case "context_usage":
              var workerCtxUsage = acceptContextUsage(session, metaData.data, "worker");
              if (workerCtxUsage) {
                session.lastContextUsage = workerCtxUsage;
                sendToSession(session, { type: "context_usage", data: workerCtxUsage });
              }
              break;
            case "model_changed":
              // lr-041af8: this event is scoped to ONE session's worker
              // (the CLI itself changed model mid-stream, e.g. via a /model
              // slash command) — writing it into the shared sm.currentModel
              // was the same class of leak lr-db0437 fixed for setModel()
              // (see that function's header comment), just in the reverse
              // direction and left unfixed. Session-only write; targeted
              // sends via sendToSession so only clients viewing THIS session
              // see the change, matching every other per-session config_state
              // reply (project-sessions.js's set_model/switch_session).
              session.model = metaData.model;
              sendModelInfoToSession(session, session.vendor || (adapter && adapter.vendor) || "claude", metaData.model);
              sendToSession(session, configStateFor(session, sm, metaData.model, shownMode(session)));
              break;
            case "effort_changed":
              // The worker's effort is this session's: recorded on it, saved with
              // it, and told only to the clients viewing it. Writing a shared
              // field would have moved every other session's picker and effort.
              session.effort = metaData.effort;
              sm.saveSessionFile(session);
              sendToSession(session, configStateFor(session, sm, session.model || sm.currentModel || "", shownMode(session)));
              break;
            case "permission_mode_changed":
              // A query that has left its session says nothing about it any more.
              if (session.queryInstance !== myQueryInstance) break;
              // One session's worker changed its own mode (plan entered or
              // left, say). That is this session's mode and no one else's:
              // writing it to sm.currentPermissionMode made it the
              // project-wide mode every other session starts from.
              // The worker is not a trusted source: the mode passes the same
              // check as any other entry point, and a refused one leaves the
              // session on its previous mode.
              if (!modeAllowed(session, metaData.mode, "worker permission mode", true)) break;
              session.permissionMode = metaData.mode;
              sm.saveSessionFile(session);
              sendToSession(session, configStateFor(session, sm, session.model || sm.currentModel || "", metaData.mode));
              break;
            case "worker_error":
              // The text is what the worker says: shown only if it is one, only
              // where this session is on screen, and logged for when no page is.
              var workerErrorText = typeof metaData.error === "string" ? metaData.error : "The agent's process reported an error.";
              console.warn("[sdk-bridge] worker error: project=" + logField(slug) + " session=" + logField(session.localId) + " error=" + logText(workerErrorText));
              sendToSession(session, { type: "error", text: workerErrorText });
              break;
          }
          continue;
        }
        if (lostConversation.seen(myStart, msg)) break;
        processSDKMessage(session, msg);
        if (msg.yokeType === "init" && myQueryInstance.atInit) { var handOver = myQueryInstance.atInit; myQueryInstance.atInit = null; handOver(); }
        // A chosen mode is handed over, so this one comes from Claude's own settings.
        if (msg.yokeType === "init" && msg.permissionMode === "bypassPermissions") {
          // Claude lives on for a moment after close(): approve it nothing, ask it to ask, then end.
          myQueryInstance.standingDown = BYPASS_BY_SETTINGS;
          var asked = [new Promise(function (resolve) { resolve(myQueryInstance.setPermissionMode("default")); })].concat(
            queuedChat.heldBy(session, myQueryInstance).map(function (id) { return cancelQueuedMessage(session, id); }));
          await Promise.race([Promise.allSettled(asked), new Promise(function (resolve) { setTimeout(resolve, 1000); })]);
          throw Object.assign(new Error(BYPASS_BY_SETTINGS), { ownWords: true });
        }
      }
      lostConversation.seen(myStart, null);
      // (getContextUsage moved to processSDKMessage result handler -- fire-and-forget)
      // Stream ended normally after a task stop — no "result" message was sent,
      // so the session is still marked as processing. Send interrupted feedback.
      console.log("[sdk-bridge] processQueryStream ended: isProcessing=" + session.isProcessing + " taskStopRequested=" + session.taskStopRequested);
      // A stop the agent did not take was ended some other way: the page is told
      // the turn ended even where nobody asked for that line.
      var untaken = typeof myQueryInstance.stopUntaken === "function" && myQueryInstance.stopUntaken();
      if (session.isProcessing && (session.taskStopRequested || untaken)) {
        session.isProcessing = false;
        onProcessingChanged();
        // lr-5450ef: an interrupted turn can leave an activity token
        // acquired (block_stop, sdk-message-processor.js \u2014 Task originally,
        // widened to every tool_use block by lr-6e20f7) with no later
        // tool_result/task_notification ever arriving to release it \u2014 the
        // stream that would have delivered those events just ended here.
        // Bump the generation so that leaked token (and any other from this
        // turn) is immediately invisible to isSessionActive, same as the
        // PRIMARY leak-resistance layer already does at startQuery. Without
        // this, the finally block below re-derives isProcessing=true from
        // the leaked token and every later user message is silently
        // buffered (pushMessage) into a queue only startQuery ever drains \u2014
        // and startQuery is precisely what a pinned isProcessing prevents.
        sessionActivity.bumpGeneration(session);
        send({ type: "status", processing: false });
        sendAndRecord(session, { type: "thinking_stop" });
        sendAndRecord(session, { type: "info", text: interruptMessageFor(session) });
        sendAndRecord(session, { type: "done", code: 0 });
        sm.broadcastSessionList();
      }
    } catch (err) {
      if (!lostConversation.seen(myStart, err) && session.isProcessing) {
        session.isProcessing = false;
        onProcessingChanged();
        // lr-5450ef: same leak-resistance bump as the taskStopRequested
        // branch above \u2014 an aborted/errored stream can also leave an
        // activity token acquired (any tool_use block since lr-6e20f7, not
        // only Task) with no terminal event left to release it.
        sessionActivity.bumpGeneration(session);
        if (err.name === "AbortError" || (myAbortController && myAbortController.signal.aborted) || session.taskStopRequested) {
          if (!session.destroying) {
            sendAndRecord(session, { type: "thinking_stop" });
            sendAndRecord(session, { type: "info", text: interruptMessageFor(session) });
            sendAndRecord(session, { type: "done", code: 0 });
          }
        } else if (session.destroying) {
          // Suppress error messages during shutdown
          console.log("[sdk-bridge] Suppressing stream error during shutdown for session " + session.localId);
        } else {
          var errDetail = err.message || String(err);
          if (err.stderr) errDetail += "\nstderr: " + err.stderr;
          if (err.exitCode != null) errDetail += " (exitCode: " + err.exitCode + ")";
          console.error("[sdk-bridge] Query stream error for session " + session.localId + ":", errDetail);
          console.error("[sdk-bridge] Stack:", err.stack || "(no stack)");

          // Check for conflicting Claude processes only on exit code 1
          var isExitCode1 = err.exitCode === 1 || (err.message && err.message.indexOf("exited with code 1") !== -1);
          var asRoot = refusedAsRoot(errDetail); // Claude's own words say why; another process does not
          var conflicts = isExitCode1 && !asRoot ? findConflictingClaude() : [];
          if (conflicts.length > 0) {
            console.error("[sdk-bridge] Found " + conflicts.length + " conflicting Claude process(es):", conflicts.map(function(c) { return "PID " + c.pid; }).join(", "));
            sendAndRecord(session, {
              type: "process_conflict",
              text: "Another Claude Code process is already running in this project.",
              processes: conflicts,
            });
          } else {
            var errLower = errDetail.toLowerCase();
            var isContextOverflow = errLower.indexOf("prompt is too long") !== -1
              || errLower.indexOf("context_length") !== -1
              || errLower.indexOf("maximum context length") !== -1;
            var isAuthError = isAuthErrorMessage(errDetail);
            var providerFail = null;
            if (isContextOverflow) {
              sendAndRecord(session, {
                type: "context_overflow",
                text: "Conversation too long to continue.",
              });
            } else if (isAuthError && (providerFail = providerFailureFor(session, sessionVendorId(session)))) {
              sendAndRecord(session, { type: "error", text: providerFail.message });
              sendAndRecord(session, { type: "done", code: 1 });
              sm.broadcastSessionList();
              return;
            } else if (isAuthError) {
              var freshAuth = getFreshAuthState(false, session);
              logAuthDecision("catch-auth-error", session, errDetail, freshAuth);
              if (freshAuth[session.vendor]) {
                sendAndRecord(session, {
                  type: "error",
                  text: "Authentication looked fine, but " + (session.vendor || "the vendor") + " returned an auth-like error.",
                });
                sendAndRecord(session, { type: "done", code: 1 });
                sm.broadcastSessionList();
                return;
              }
              var authUser = session.ownerId ? usersModule.findUserById(session.ownerId) : null;
              var authLinuxUser = authUser && authUser.linuxUser ? authUser.linuxUser : null;
              var canAutoLogin = !!authLinuxUser
                || (authUser && authUser.role === "admin");
              var authFacts = authRequiredFacts(sessionVendorId(session));
              var authMsg = {
                type: "auth_required",
                text: authFacts.title,
                vendor: authFacts.vendor,
                loginCommand: authFacts.loginCommand,
                linuxUser: authLinuxUser,
                canAutoLogin: canAutoLogin,
              };
              sendAndRecord(session, authMsg);
              notifyAuthRequired(session, authFacts.title, authLinuxUser, canAutoLogin, authFacts.loginCommand);
            } else {
              sendAndRecord(session, { type: "error", text: err.ownWords ? err.message : withRootNote("Claude process error: " + (asRoot ? errDetail : err.message)) });
            }
          }
          sendAndRecord(session, { type: "done", code: 1 });
        }
        sm.broadcastSessionList();
      }
    } finally {
      keepAsked(session, myQueryInstance);
      // Unguarded on purpose: our process is gone even if a newer query replaced it,
      // so this session can no longer confirm account usage.
      usageStore.endProcess(usageStore.usageVendorFor(session, adapter), session.localId, myQueryInstance);
      // Close the SDK query to terminate the underlying claude child process.
      // Without this, the process stays alive indefinitely (single-user mode).
      // Only clean up if the session still references OUR resources.
      // A rewind + new startQuery may have already replaced these with
      // a newer query — clobbering them would kill the new query.
      // Chat pushed into this query that it never took in will not be delivered
      // now that the query is over: the page is told, so it can hand the text
      // back instead of showing it as queued for ever. Not behind the ownership
      // check below: after a rewind unlinks this query the session may already
      // hold a newer one, and this query's messages are still orphans. Only this
      // query's own messages go; the newer query's are left alone.
      // Decided once, before this finally detaches anything: the session still
      // holds this query, or holds none (a rewind or the idle reaper detached
      // it). A newer query on the session owns every field written below.
      var ownsSession = session.queryInstance === myQueryInstance || session.queryInstance === null;
      // What goes along to a second start stays tracked.
      var waits = ownsSession ? lostConversation.waitsFor(session, myStart) : null;
      // Nor does what waits for the next query end with this one.
      var unsent = (session.pendingMessages || []).map(function (m) { return m.messageId; });
      queuedChat.dropAll(session, myQueryInstance, unsent.concat(waits || []));
      if (session.queryInstance === myQueryInstance) {
        try {
          if (typeof session.queryInstance.close === "function") {
            session.queryInstance.close();
          }
        } catch (e) { logCleanupFailure(session, "processQueryStream finally: query close", e); }
        session.queryInstance = null;
        // The tasks lived in this query's process; none outlives it.
        backgroundTasks.clear(session);
        taskPanel.publish(sm, session, adapter && adapter.vendor, slug);
        session.streamTurnOpen = false;
        // An interrupt that resolved but never got a result must not outlive its
        // query, or it would hide a later unrelated abort as an interruption.
        session.selfCausedInterrupt = false;
      }
      // lr-b61b: In the in-process path, close() ends the messageQueue but the
      // underlying claude child process may survive in epoll_wait on its stdin
      // socket. Aborting via the AbortController signals the SDK to terminate
      // the child process. We always abort our own controller — even if the
      // session.abortController reference was already replaced by a newer query
      // (e.g. after a rewind), myAbortController is our local capture and
      // aborting it only affects this query's child, not the newer one.
      if (myAbortController && typeof myAbortController.abort === "function") {
        try {
          myAbortController.abort();
          console.log("[sdk-bridge] processQueryStream finally: aborted AbortController for session " + session.localId);
        } catch (e) { logCleanupFailure(session, "processQueryStream finally: abort", e); }
      }
      if (ownsSession) session.messageQueue = null;
      if (session.abortController === myAbortController) session.abortController = null;
      // The query's process is ended above; its identity directory goes with it.
      if (myIdentityLease) myIdentityLease.release();

      // lr-29f9: Reap the worker process immediately on query completion.
      // The worker is kept alive between turns by _adapterWorkerState reuse, but
      // once processQueryStream exits there is nothing left to receive from it.
      // Kill it now so dead processes do not accumulate. Session history is on
      // disk and unaffected; startQuery will spawn a fresh worker next turn.
      // We use the exitPromise stored at query-start time so startQuery's
      // _workerExitPromise guard (which serialises consecutive queries) still works.
      // A replacement query owns the worker state, session.worker and the exit
      // promise startQuery serialises on: only the query that holds them kills.
      if (ownsSession && session._adapterWorkerState && session._adapterWorkerState === myWorkerState && session._adapterWorkerState.worker) {
        var doneWorker = session._adapterWorkerState.worker;
        var doneExitPromise = session._adapterWorkerState.exitPromise;
        // Hand the exitPromise to startQuery so it can await worker termination
        // before spawning the next one (prevents session-file race on resume).
        session._workerExitPromise = doneExitPromise || null;
        // Null out worker state so the next startQuery spawns fresh.
        session._adapterWorkerState = null;
        session.worker = null;
        console.log("[sdk-bridge] Reaping worker pid=" + (doneWorker.process ? doneWorker.process.pid : "?") + " for session " + session.localId + " on query completion");
        try { doneWorker.kill(); } catch (e) { logCleanupFailure(session, "processQueryStream finally: worker kill", e); }
      }

      // lr-29f9: Release the live-session slot claimed in startQuery. A newer
      // query holds its own claim; releasing here would drop that one.
      if (ownsSession) {
        releaseLiveSlot(session, "done");
        session.taskStopRequested = false;
      }
      // lr-8355: A rewind (or any other replacement) may have already started
      // a NEW query on this session while this stream's for-await is still
      // unwinding (e.g. rewind_execute nulls session.queryInstance, then the
      // user immediately sends a message, starting a fresh query). If that
      // happened, session.queryInstance now points at the newer query's
      // instance, not ours. Ending the session's prompts or resetting
      // isProcessing here would wipe the NEW query's in-flight state out
      // from under it (approval clicks silently ignored, turn hangs forever)
      // and flip isProcessing=false while the new query is still live. Only
      // run the reset when we still own the session (queryInstance is
      // unchanged or has already been nulled by our own completion path
      // above) — never when a newer query has taken over.
      // The registry ends the prompts OUR query opened, except those of a
      // tracked backgrounded sub-agent, which the operator can still answer;
      // a replacement query's prompts are never touched.
      promptsFor(sm).endQuery(session, myQueryInstance, ownsSession);
      if (ownsSession) {
        msgProcessor.retainTaskIdMap(session);
        // The query's end took its background agents down; only a Task still
        // owning an open prompt stays tracked, so every other token (a
        // launched agent's included) is released here.
        msgProcessor.releaseTurnActivity(session);
        // A turn that ended without a result (abort, error) leaves no mid-turn
        // context figure pending.
        msgProcessor.cancelLiveContext(session);

        // Auto-continue on rate limit (scheduler sessions, or user setting)
        // Mark session as done processing so the late rate_limit_event handler
        // can detect the race condition and schedule auto-continue itself.
        //
        // lr-9bcd7b: mirrors the same reconciliation as the 'result' handler's
        // setIsProcessingFromRegistry (sdk-message-processor.js) — only clear
        // isProcessing when the activity registry agrees nothing else (e.g. a
        // still-active backgrounded Task) is live for this session. This is
        // the SAME finally block that lr-9d4b already teaches must not
        // unconditionally wipe subagent-owned bookkeeping; this is the
        // isProcessing counterpart of that lesson.
        session.isProcessing = sessionActivity.isSessionActive(session);
      }

      var startedAnew = ownsSession && lostConversation.recover(session, myStart, startAnew);
      if (waits && !startedAnew) queuedChat.dropAll(session, myQueryInstance, unsent);

      var didScheduleAutoContinue = false;
      var acEnabled = session.onQueryComplete || (typeof opts.getAutoContinueSetting === "function" && opts.getAutoContinueSetting(session));
      if (session.rateLimitResetsAt && session.rateLimitResetsAt > Date.now()
          && acEnabled && !session.destroying) {
        var acResetsAt = session.rateLimitResetsAt;
        session.rateLimitResetsAt = null;
        session.rateLimitAutoContinuePending = true;
        didScheduleAutoContinue = true;
        console.log("[sdk-bridge] Rate limited, scheduling the rate-limit resume for session " + session.localId);
        if (typeof opts.scheduleRateLimitResume === "function") {
          // A refused resume leaves a loop to go on from this turn's end.
          didScheduleAutoContinue = opts.scheduleRateLimitResume(session, acResetsAt) !== false;
        }
      } else if (acEnabled && !session.destroying) {
        // Log why auto-continue was not scheduled (for debugging)
        console.log("[sdk-bridge] Query done, auto-continue enabled but not scheduled: rateLimitResetsAt=" +
          session.rateLimitResetsAt + " (will rely on late rate_limit_event handler)");
      }

      // Ralph Loop: notify completion so loop orchestrator can proceed
      if (session.onQueryComplete && !didScheduleAutoContinue && !startedAnew) {
        console.log("[sdk-bridge] Calling onQueryComplete for session " + session.localId + " (title: " + (session.title || "?") + ")");
        try {
          session.onQueryComplete(session);
        } catch (err) {
          console.error("[sdk-bridge] onQueryComplete error:", err.message || err);
        }
      }

      // A query that stopped taking messages had the later ones wait for its end.
      if (ownsSession && !startedAnew && !session.destroying && myQueryInstance && typeof myQueryInstance.acceptsMessages === "function" && !myQueryInstance.acceptsMessages()) {
        startWaiting(session);
      }
    }
  }

  // Starts a turn for the messages that waited for a query to end.
  function startWaiting(session) {
    if (sm.sessions.get(session.localId) !== session || session.destroying) return;
    var first = session.pendingMessages && session.pendingMessages.shift();
    if (!first) return;
    session.isProcessing = true;
    onProcessingChanged();
    session.sentToolResults = {};
    sendToSession(session, { type: "status", status: "processing" });
    sm.broadcastSessionList();
    // The account as it is now; an owner who cannot be run as is refused there.
    var account = ownerRefusal(session) ? null : sessionAccount(session);
    startQuery(session, first.text, first.images, account && account.linuxUser, first.initiator, first.messageId, undefined, first.peer).then(function (outcome) {
      if (outcome && outcome.refused) queuedChat.drop(session, [first.messageId], "closed");
    }).catch(function(err) {
      console.error("[sdk-bridge] Could not start the waiting message of session " + session.localId + ":", err && err.message || err);
    });
  }

  // The second start of a turn whose conversation the agent does not have, asked
  // for like any other: owner, rights, limits and name are checked again.
  function startAnew(session, main, anew) {
    var account = ownerRefusal(session) ? null : sessionAccount(session);
    session.isProcessing = true;
    onProcessingChanged();
    // Read by the start before its first await, so no later start sees it.
    session._anew = anew;
    var started = startQuery(session, main.text, main.images, account && account.linuxUser, main.initiator, main.messageId, undefined, main.peer);
    session._anew = null;
    return started;
  }

  async function getOrCreateRewindQuery(session) {
    var account = sessionAccount(session);
    if (session.queryInstance) return { query: session.queryInstance, isTemp: false, plain: lostConversation.plain, cleanup: function() {} };

    var claudeOpts = {
      settingSources: ["user", "project", "local"],
      enableFileCheckpointing: true,
    };
    if (account) {
      // As for a live query: the account is given the project and its copy of
      // the conversation before it resumes it.
      if (opts.ensureProjectAccess) opts.ensureProjectAccess(session);
      ensureLinuxUserProjectDir(account.linuxUser, session);
      claudeOpts.linuxUser = account.linuxUser;
    }

    var handle;
    try {
      handle = await getAdapterForSession(session).createQuery(withRuntimeEnv({
        cwd: cwd,
        resumeSessionId: session.cliSessionId,
        readAsUser: claudeOpts.linuxUser,
        adapterOptions: { CLAUDE: claudeOpts },
      }, session));
    } catch (e) {
      sendAndRecord(session, { type: "error", text: withRootNote("Failed to load Claude SDK: " + (e.message || e)) });
      throw e;
    }

    // Drain messages in background (stream stays alive until close)
    var missing = false;
    (async function() {
      try {
        for await (var msg of handle) { if (msg && msg.conversationMissing) missing = true; }
      } catch(e) { if (e && e.conversationMissing) missing = true; }
    })();

    return {
      query: handle,
      isTemp: true,
      plain: function(e) { return lostConversation.plain(e, missing); },
      cleanup: function() {
        try { handle.close(); } catch(e) { logCleanupFailure(session, "rewind query: close", e); }
        // A worker outlives its query; this one serves nothing else.
        var state = handle._adapterState;
        if (!state || !state.worker) return;
        // The next start waits for it to be gone before it resumes.
        session._workerExitPromise = state.exitPromise || null;
        try { state.worker.kill(); } catch(e) { logCleanupFailure(session, "rewind query: worker kill", e); }
      },
    };
  }

  // The preview's diff of one file against the last commit. In os-users mode it
  // goes through the same hardened git call as every other: git runs as
  // `account`, starts nothing without one, and a refusal is shown in place of
  // the diff. Without that mode it is git with the user's own configuration.
  function previewDiff(file, account) {
    var args = ["diff", "HEAD", "--", file];
    try {
      if (!osUsersMode) {
        return require("child_process").execFileSync("git", args, { cwd: cwd, encoding: "utf8", timeout: 5000 }) || "";
      }
      return projectGit.runGit(args, { cwd: cwd, osUsers: true, account: account && account.info, timeoutMs: 5000 }) || "";
    } catch (e) {
      if (!osUsersMode || projectGit.hasNoRepository(cwd) || projectGit.hasNoCommits(e)) return "";
      return projectGit.failureText(e);
    }
  }

  // --- Unified rewind/fork interface (adapter-agnostic) ---

  // What the session's agent can do, resolved for the agent that serves the
  // session. Refuses a session whose agent is unknown or not loaded.
  function sessionAgentCapabilities(session) {
    getAdapterForSession(session);
    return sessionCapabilities.capabilitiesFor(sm, resolveVendorFor(session).vendor);
  }

  // An agent that forks conversations but cannot checkpoint files (Codex) keeps
  // each conversation in a thread of its own: a rewind forks the thread before
  // the target and the session moves to the fork, and a fork copies the console's
  // own history. Claude resumes at a message and restores files from checkpoints.
  function keepsOwnThreads(session) {
    var caps = sessionAgentCapabilities(session);
    return caps.fork === true && caps.fileCheckpointing !== true;
  }

  // A rewind works on the session's files and thread in its owner's name, so it
  // is asked for like a turn.
  function assertMayRewind(session) {
    var refusal = turnRefusal(session);
    if (!refusal) return;
    // A refusal about the Linux account keeps its words and its code.
    throw refusal.code ? new osUsersLib.OsUserError(refusal.code, refusal.text) : new Error(refusal.text);
  }

  async function rewindPreview(session, uuid) {
    assertMayRewind(session);
    // An agent without file checkpoints rewinds the chat only, no file diffs
    if (sessionAgentCapabilities(session).fileCheckpointing !== true) {
      return { preview: { filesChanged: [] }, diffs: {}, chatOnly: true };
    }
    // Claude path: use rewindFiles with dryRun
    var account = sessionAccount(session);
    var result = await getOrCreateRewindQuery(session);
    try {
      var preview = await result.query.rewindFiles(uuid, { dryRun: true });
      var diffs = {};
      var changedFiles = preview.filesChanged || [];
      for (var f = 0; f < changedFiles.length; f++) {
        diffs[changedFiles[f]] = previewDiff(changedFiles[f], account);
      }
      return { preview: preview, diffs: diffs, chatOnly: false };
    } catch (e) {
      throw result.plain(e);
    } finally {
      if (result.isTemp) result.cleanup();
    }
  }

  async function rewindExecuteFiles(session, uuid) {
    assertMayRewind(session);
    // An agent without file checkpoints has no files to restore
    if (sessionAgentCapabilities(session).fileCheckpointing !== true) return;
    // Claude path: restore files
    var result = await getOrCreateRewindQuery(session);
    try {
      await result.query.rewindFiles(uuid, { dryRun: false });
    } catch (e) {
      throw result.plain(e);
    } finally {
      if (result.isTemp) result.cleanup();
    }
  }

  function getAdapterForSession(session) {
    var resolved = resolveVendorFor(session);
    if (!resolved.vendor) {
      throw new Error(resolved.source === "error"
        ? "This session's stored record could not be read, so its agent is unknown."
        : "This session has no recorded agent (vendor) and the project has no default agent.");
    }
    // No fallback to the default adapter: a recorded agent that is not loaded
    // (signed out, say) must not fork or rewind on a different agent.
    if (!adapters[resolved.vendor]) {
      throw new Error("The agent for this session (" + resolved.vendor + ") is not available, so the session cannot be forked or rewound.");
    }
    return adapters[resolved.vendor];
  }

  // The options of a call to the session's own agent about its vendor session
  // (fork, rename, archive, delete). Only an agent that keeps its own servers is
  // told whose environment the thread ran under, and which account's server holds
  // it; the Claude SDK would take the extra keys as its own options.
  // The one place these options are built, for a call about a session (`session`
  // given: its environment and the account of its owner) and for a call about no
  // session in particular (a listing, a lookup: the environment no session adds
  // to, and `linuxUser`, the account of whoever asks, in os-users mode).
  function vendorCallOpts(vendor, session, linuxUser) {
    var callOpts = { dir: cwd };
    var ownEnv = yokeRegistry.isKnown(vendor) && yokeRegistry.get(vendor).needsRuntimeEnv === true;
    if (ownEnv) withRuntimeEnv(callOpts, session || null);
    if (ownEnv || osUsersMode) {
      var owner = session && osUsersMode && session.ownerId ? usersModule.findUserById(session.ownerId) : null;
      var account = (owner && owner.linuxUser) || linuxUser;
      if (account) callOpts.linuxUser = account;
    }
    return callOpts;
  }

  // In os-users mode a conversation is read and written only as a person. True
  // when `linuxUser` names nobody, which the log then says once.
  function nobodyFor(linuxUser) {
    if (!osUsersMode) return false;
    var who = personFiles.personFor(linuxUser);
    if (who.nobody) personFiles.sayOnce("conversations", who.nobody);
    return !!who.nobody;
  }

  function vendorSessionOpts(session) {
    return vendorCallOpts(resolveVendorFor(session).vendor, session, null);
  }

  // Runs one vendor session method on the session's OWN agent, never the
  // project's default one, in the session's own environment. `capability` is the
  // ledger key that gates it: an agent without it is not called, and the result
  // says so ({ ran: false }), so the caller never takes a skipped call for a
  // done one. A call that was made and failed rejects.
  async function callVendorSession(session, capability, method, args, threadId) {
    var targetId = threadId || (session && session.cliSessionId);
    if (!session || !targetId) return { ran: false };
    // Asked only of a call that would be made: an agent that has no such call
    // refuses nothing, so the console's own change still goes ahead.
    if (sessionAgentCapabilities(session)[capability] !== true) return { ran: false };
    var sessionAdapter = getAdapterForSession(session);
    if (typeof sessionAdapter[method] !== "function") return { ran: false };
    // Nothing is written for nobody, so a rename of such a session asks no agent
    // and the console's own title stands.
    if (capability === "sessionRename" && osUsersMode && !session.ownerId) return { ran: false };
    var refusal = ownerRefusal(session);
    if (refusal) throw refusal;
    var callOpts = vendorSessionOpts(session);
    if (capability === "sessionRename" && nobodyFor(callOpts.linuxUser)) return { ran: false };
    var value = await sessionAdapter[method].apply(sessionAdapter, [targetId].concat(args || [], [callOpts]));
    return { ran: true, value: value };
  }

  // Gives the agent's own session a title a person chose.
  function renameVendorSession(session, title) {
    return Promise.resolve().then(function () {
      return callVendorSession(session, "sessionRename", "renameSession", [title]);
    });
  }

  // `threadId` names another vendor session of the same agent and environment (the
  // fork a rewind moves to) instead of the current one of the session.
  function setVendorSessionArchived(session, archived, threadId) {
    return callVendorSession(session, "sessionArchive", archived ? "archiveSession" : "unarchiveSession", [], threadId);
  }

  function deleteVendorSession(session) {
    return callVendorSession(session, "sessionDelete", "deleteSession", []);
  }

  // What one agent knows of the sessions in this project's directory, in the
  // environment no session adds to (the shared list, as the model list is). An
  // agent that cannot list, or is not loaded, has none. In os-users mode the
  // store read is that of the account of `session`'s owner, or of `linuxUser`.
  async function listVendorSessions(vendor, listOpts) {
    var vendorAdapter = adapters[vendor];
    if (!vendorAdapter || typeof vendorAdapter.listSessions !== "function") return [];
    if (sessionCapabilities.capabilitiesFor(sm, vendor).sessionList !== true) return [];
    var callOpts = vendorCallOpts(vendor, (listOpts && listOpts.session) || null, listOpts && listOpts.linuxUser);
    if (nobodyFor(callOpts.linuxUser)) return [];
    var rows = await vendorAdapter.listSessions(callOpts);
    return Array.isArray(rows) ? rows : [];
  }

  // The sessions of every loaded agent that can list them, each row tagged with
  // its agent (`vendor`). An agent whose listing failed is left out and counted in
  // `failed`, so one agent's failure never hides another's sessions; `asked` is
  // how many agents were asked.
  async function listAllVendorSessions(listOpts) {
    var out = { rows: [], asked: 0, failed: 0 };
    var vendors = Object.keys(adapters).filter(function (vendor) {
      return sessionCapabilities.capabilitiesFor(sm, vendor).sessionList === true;
    });
    out.asked = vendors.length;
    await Promise.all(vendors.map(function (vendor) {
      return listVendorSessions(vendor, listOpts).then(function (rows) {
        rows.forEach(function (row) { out.rows.push(Object.assign({}, row, { vendor: vendor })); });
      }, function (e) {
        out.failed++;
        console.warn("[sdk-bridge] listing the sessions of " + vendor + " failed: " + (e && e.message ? e.message : e));
      });
    }));
    return out;
  }

  // A session id the console has no record of: the first loaded agent that lists
  // sessions and knows it answers; null when none does. An agent that fails is skipped.
  async function findVendorSessionInfo(sessionId, lookupOpts) {
    var vendors = Object.keys(adapters).filter(function (vendor) {
      return sessionCapabilities.capabilitiesFor(sm, vendor).sessionList === true;
    });
    for (var i = 0; i < vendors.length; i++) {
      try {
        var info = await getVendorSessionInfo(vendors[i], sessionId, lookupOpts);
        if (info) return info;
      } catch (e) {
        console.warn("[sdk-bridge] reading session info from " + vendors[i] + " failed: " + (e && e.message ? e.message : e));
      }
    }
    return null;
  }

  // One session of one agent, in the same environment as listVendorSessions; null
  // when the agent cannot say or does not know it.
  async function getVendorSessionInfo(vendor, sessionId, lookupOpts) {
    var vendorAdapter = adapters[vendor];
    if (!vendorAdapter || typeof vendorAdapter.getSessionInfo !== "function") return null;
    if (sessionCapabilities.capabilitiesFor(sm, vendor).sessionList !== true) return null;
    var callOpts = vendorCallOpts(vendor, null, lookupOpts && lookupOpts.linuxUser);
    if (nobodyFor(callOpts.linuxUser)) return null;
    return vendorAdapter.getSessionInfo(sessionId, callOpts);
  }

  // The sessions of the project read from Claude's files, for when no agent
  // could list: the console's own, or those of `linuxUser` in os-users mode.
  async function listStoredSessions(linuxUser) {
    if (!osUsersMode) return cliSessions.listCliSessions(cwd);
    if (nobodyFor(linuxUser)) return [];
    return accountConversations.run(personFiles.personFor(linuxUser), "stored", { cwd: cwd });
  }

  // The history of one of Claude's conversations. Without os-users mode it is
  // read from the console's home. In that mode it is read as `from.session`'s
  // owner or as `from.linuxUser`, and is null when their home has no such
  // conversation.
  async function readConversation(id, from) {
    if (!osUsersMode) return cliSessions.readCliSessionHistory(cwd, id);
    var owner = from.session && from.session.ownerId ? usersModule.findUserById(from.session.ownerId) : null;
    var linuxUser = from.session ? owner && owner.linuxUser : from.linuxUser;
    if (nobodyFor(linuxUser)) return null;
    return accountConversations.run(personFiles.personFor(linuxUser), "history", { cwd: cwd, id: id });
  }

  // Forks the session's conversation into a new vendor session and leaves the
  // source as it was. `cut.lastTurnId`, for an agent that keeps its own threads,
  // is the turn the copy runs through, inclusive; none copies the whole thread.
  // A rewind of such an agent is this fork, cut at the turn before the target.
  // The bridge credential of a fork's conversation: that of the same session
  // when the session moves to the fork (`forkFor.sameSession`, a rewind), else
  // one for the session still to be made, which `forkFor.bind`, set here, ties
  // to it.
  async function forkSessionUnified(session, uuid, cut, forkFor) {
    var forkRefusal = ownerRefusal(session);
    if (forkRefusal) throw forkRefusal;
    // A rewind that moves the session to a fork, with or without its files.
    if (forkFor && forkFor.sameSession) assertMayRewind(session);
    var query = session.queryInstance;
    if (query && typeof query.stopPending === "function" && query.stopPending()) {
      throw new Error("Codex has not confirmed the stop of the running turn. Fork again when the turn has ended.");
    }
    var sessionAdapter = getAdapterForSession(session);
    var forkOpts = vendorSessionOpts(session);
    forkOpts.upToMessageId = uuid;
    var ownThreads = keepsOwnThreads(session);
    if (ownThreads && cut && cut.lastTurnId) forkOpts.lastTurnId = cut.lastTurnId;
    var sameSession = !!(forkFor && forkFor.sameSession);
    if (!sameSession && nobodyFor(forkOpts.linuxUser)) throw new Error("No Linux account is named for this session, so it cannot be forked");
    // Claude forks the conversation in the owner's home, which is given the
    // console's copy of it first, as for a turn.
    var account = ownThreads ? null : sessionAccount(session);
    if (account) {
      if (opts.ensureProjectAccess) opts.ensureProjectAccess(session);
      // The source session stays as it is: the failed fork says why.
      var notCopied = null;
      ensureLinuxUserProjectDir(account.linuxUser, session, function (why) { notCopied = why; });
      if (notCopied !== null) throw new Error("This conversation could not be copied to your account: " + notCopied);
    }
    var reserved = null;
    if (ownThreads && slug) {
      reserved = sameSession ? null : mcpBridgeCredential.reserve(slug);
      forkOpts.toolBridgeCredential = sameSession ? mcpBridgeCredential.credentialFor(slug, session) : reserved.token;
    }
    var result;
    try {
      result = await sessionAdapter.forkSession(session.cliSessionId, forkOpts);
      if (!result || !result.sessionId) throw new Error("Fork returned no session id");
    } catch (e) {
      if (reserved) reserved.discard();
      throw lostConversation.plain(e);
    }
    if (reserved && forkFor) forkFor.bind = reserved.bind;

    // An agent with its own threads: the console's own history is copied.
    // Claude: read history from CLI session files.
    // turnIds: the new thread's own turn ids, for an agent that numbers turns.
    return {
      sessionId: result.sessionId,
      useLocalHistory: ownThreads,
      turnIds: Array.isArray(result.turnIds) ? result.turnIds : null,
    };
  }

  // `initiator` (turn-initiator.js INITIATORS) is who started this turn. It is
  // per turn: it stamps the first message and says nothing about later turns
  // of the session or about the process's environment. `messageId` is the id
  // the message's history entry carries (injected-sender.js stampRecord); it is
  // sent to the vendor with the message so the vendor transcript and the
  // published sender record name the same message.
  // `leadMessages` ([{ text, initiator, messageId }]) are further user messages
  // of their own, sent before the first one: a message the operator typed while
  // a loop iteration was running reaches the vendor as itself, with its own
  // initiator and id, never inside the message the loop composed.
  // `peer` ({ from, fromSession? }), when given, is the sender a trigger turn's
  // first message names in a peer origin (turn-initiator.js claudeOrigin); only
  // the first message carries it.
  // Resolves with noTurnOutcome() when no turn started. It does not reject for
  // that: callers that do not read the outcome have the words in the session.
  async function startQuery(session, text, images, linuxUser, initiator, messageId, leadMessages, peer) {
    // Who started the turn decides whether its end is announced (sdk-message-processor).
    noteTurnInitiator(session, initiator);
    session.startedByPerson = initiator === INITIATORS.HUMAN;
    (leadMessages || []).forEach(function (lead) { noteTurnInitiator(session, lead.initiator); });
    // A session whose owner cannot be run as is refused here, once, for every
    // path that starts or resumes an agent process (a message, a loop or
    // scheduled turn, a trigger). The caller's linuxUser is no evidence: an
    // owned session handed none is refused too, never started as the daemon.
    var refusal = turnRefusal(session);
    if (!refusal && osUsersMode && session && session.ownerId && !linuxUser) {
      refusal = { text: "The owner of this session has no Linux account mapped, so nothing was started", code: osUsersLib.OS_USER_ERROR.UNMAPPED, account: true };
    }
    if (refusal) {
      refuseTurn(session, refusal);
      return noTurnOutcome(refusal.text, { rights: refusal });
    }
    session.accessEnded = false;
    // Every path that gives a reaped session a runtime again (send-input, the
    // browser, a loop or scheduled turn) comes through here, so the name rule
    // for a session coming back to life is enforced once. The name is reserved
    // synchronously, before the first await, and released when the start ends.
    // The same holds for the end-session record: a turn starting means the
    // session is open again, so list-sessions shows it as an open lane.
    clearEnd(sm, session);
    var reservation = sm.sessions ? reserveNameOnRevival(sm.sessions, session) : null;
    if (reservation && reservation.holder) {
      if (typeof sm.saveSessionFile === "function") sm.saveSessionFile(session);
      if (typeof sm.broadcastSessionList === "function") sm.broadcastSessionList();
    }
    var endsBefore = session.endCount;
    var stopsBefore = session.stopCount;
    try {
      return await startQueryRuntime(session, text, images, linuxUser, initiator, messageId, leadMessages, peer);
    } finally {
      if (reservation) reservation.release();
      // A message sent after an end or a stop that came during this start has
      // waited for the start to return.
      if (session.endCount !== endsBefore || session.stopCount !== stopsBefore) {
        // No query is left for the stop to apply to.
        if (!session.queryInstance) session.taskStopRequested = false;
        startWaiting(session);
      }
    }
  }

  // The settings check of os-users mode, once for a session and the account it
  // runs as, without holding up the query. What it finds goes to that
  // session's owner alone.
  function checkSettings(session, linuxUser) {
    if (session.settingsCheckedFor === linuxUser) return;
    session.settingsCheckedFor = linuxUser;
    var ownerId = session.ownerId;
    runPreflightAs(personFiles.personFor(linuxUser), cwd).then(function (diagnostics) {
      if (session.ownerId !== ownerId) return;
      diagnostics.forEach(function (diagnostic) { sm.sendToOwner(session, diagnostic); });
    }).catch(function (e) {
      console.warn("[sdk-bridge] settings preflight failed (non-fatal):", e && e.message || e);
    });
  }

  // The outcome of a start given up because of what happened to the session while
  // its agent was made ready. `lost` is the rights refusal that was found, if any.
  function givenUp(session, what, lost) {
    var kind = what.gone ? "removed" : session.accessEnded ? "rights" : what.ended ? "ended" : what.stopped ? "stopped" : "rights";
    var rights = kind !== "rights" ? null : lost.text !== null ? lost : turnRefusal(session);
    if (rights) return noTurnOutcome(rights.text, { kind: kind, rights: rights });
    var happened = {
      removed: "The session was removed before its turn started.",
      rights: "The owner of this session lost access before its turn started.",
      ended: "The session was ended before its turn started.",
      stopped: "The turn was stopped before it started.",
    };
    return noTurnOutcome(happened[kind], { kind: kind });
  }

  async function startQueryRuntime(session, text, images, linuxUser, initiator, messageId, leadMessages, peer) {
    // Read before the first await: see recordEnd and stopTurn in session-end.js.
    var endsBefore = session.endCount;
    var stopsBefore = session.stopCount;
    // Set for the second start of a turn alone (startAnew).
    var anew = session._anew || null;
    var acceptEdits = session.acceptEditsAfterStart === true;
    async function ensureVendorReady(vendor) {
      if (!vendor) return null;
      // What the adapter's live session advertises narrows its declaration; the
      // result is recorded for this vendor and the browser is told.
      function recordInit(initResult) {
        sessionCapabilities.recordCapabilities(sm, vendor, initResult && initResult.capabilities);
        sendVendorRegistry();
      }
      var vendorAdapter = adapters[vendor] || null;
      if (!vendorAdapter) {
        var yoke = require("./yoke");
        // The shared model list is read in the environment no session adds to
        // (as the warmup and the vendor switch do), never a session's own: one
        // user's endpoint must not decide the models other users are shown. A
        // session's own server is started for it when its query begins.
        vendorAdapter = await yoke.lazyCreateAdapter(adapters, vendor, withRuntimeEnv({
          cwd: cwd,
          osUsers: osUsersMode,
          linuxUser: linuxUser || undefined,
          clayPort: clayPort,
          clayTls: clayTls,
          slug: slug,
          getEnabledMcpServers: opts.getEnabledMcpServers,
        }), recordInit);
      } else if ((!sm.modelsByVendor || !sm.modelsByVendor[vendor]) && typeof vendorAdapter.init === "function") {
        recordInit(await vendorAdapter.init(withRuntimeEnv({
          cwd: cwd,
          linuxUser: linuxUser || undefined,
          clayPort: clayPort,
          clayTls: clayTls,
          slug: slug,
        })));
      }
      if (vendorAdapter) {
        sm.availableVendors = Object.keys(adapters);
        sm.modelsByVendor = sm.modelsByVendor || {};
        if (!sm.modelsByVendor[vendor] && typeof vendorAdapter.supportedModels === "function") {
          sm.modelsByVendor[vendor] = await vendorAdapter.supportedModels(withRuntimeEnv(linuxUser ? { linuxUser: linuxUser } : {}));
        }
      }
      return vendorAdapter;
    }

    // A query never runs on an unrecorded vendor: the session's vendor is
    // restored from its stored meta, else bound once to the project default
    // (visibly), else the query is refused with a line that says so.
    var vendorRefusal = ensureSessionVendor(session);
    if (vendorRefusal) {
      return startRefused(session, vendorRefusal === "unreadable"
        ? "This session's stored record could not be read, so its agent is unknown and the query was not started. Try again; nothing was changed."
        : "This session has no recorded agent (vendor) and the project has no default agent, so the query was not started. Open a new session and pick an agent.",
      { retryable: vendorRefusal === "unreadable" });
    }
    // A vendor that is not registered cannot be started, logged into or
    // looked up: say so by name instead of falling through to a default.
    if (session.vendor && !yokeRegistry.isKnown(session.vendor)) {
      return startRefused(session, "Unknown agent: " + String(session.vendor));
    }
    // An agent that per-user OS isolation rules out is refused with its reason,
    // not offered a login, and nothing of it is started.
    if (session.vendor && yokeRegistry.disabledByOsUsers(session.vendor, osUsersMode)) {
      return startRefused(session, yokeRegistry.osUsersReasonFor(session.vendor));
    }
    // A new query has no open turn yet; one left over from a query that ended
    // without its result must not pin this session against the reaper.
    session.streamTurnOpen = false;
    // Remember linuxUser for auto-continue after rate limit
    session.lastLinuxUser = linuxUser || null;

    var t0 = session._queryStartTs || Date.now();

    // lr-29f9: Enforce concurrent-session ceiling.
    // Count only NEW queries (session has no active queryInstance).
    // Multi-turn pushes to an existing query are not new processes — don't gate them.
    var isNewQuery = !session.queryInstance;
    if (isNewQuery && _activeLiveCount >= MAX_CONCURRENT_SESSIONS) {
      console.warn("[sdk-bridge] Concurrent session ceiling hit (" + _activeLiveCount + "/" + MAX_CONCURRENT_SESSIONS + ") — rejecting new query for project " + slug + " session " + session.localId);
      return startRefused(session, "Too many active sessions (" + _activeLiveCount + "/" + MAX_CONCURRENT_SESSIONS + "). Wait for an active session to finish or close unused sessions.", { retryable: true });
    }

    // Soft-limit pressure / drain: refuse new query processes but leave
    // sessions that already hold a live query untouched. Checked before the
    // slot is claimed so a refusal never increments the live counter.
    var newWorkRefusal = isNewQuery ? getNewWorkRefusal() : null;
    if (newWorkRefusal) {
      console.warn("[sdk-bridge] New-work gate closed — refusing new query for project " + slug + " session " + session.localId);
      return startRefused(session, newWorkRefusal, { retryable: true });
    }

    // A session's additive settings file must still be usable on every turn,
    // a resumed one included: a missing or unreadable file fails the turn
    // rather than running without it.
    var sessionSettings = null;
    if (session.settingsFile) {
      var loopSettings = session.loopSettings || {};
      var fileCheck = composeSettings(
        session.settingsFile,
        loopSettings.disableAllHooks !== undefined ? { disableAllHooks: loopSettings.disableAllHooks } : null
      );
      if (!fileCheck.error) sessionSettings = fileCheck.settings;
      if (fileCheck.error) {
        console.warn("[sdk-bridge] " + fileCheck.error + " — refusing the turn for project " + slug + " session " + session.localId);
        return startRefused(session, fileCheck.error);
      }
    }

    // lr-2d91: MemAvailable gate — check before claiming a slot so a rejected
    // query never increments the live counter.
    if (isNewQuery) {
      var memAvailMB = readMemAvailableMB();
      var getConfig = opts.getConfig;
      var memThresholdMB = resolveMemAvailableThresholdMB(typeof getConfig === "function" ? getConfig() : null);
      if (memAvailMB !== null && memAvailMB < memThresholdMB) {
        console.warn("[sdk-bridge] MemAvailable gate: " + memAvailMB + " MB available, " + memThresholdMB + " MB required — rejecting new query for project " + slug + " session " + session.localId);
        var memMsg = "Not enough memory to start a new query (" + memAvailMB + " MB available, " + memThresholdMB + " MB required). Wait for an active session to finish or close unused sessions.";
        var memRefused = startRefused(session, memMsg, { retryable: true });
        if (!memRefused.quiet) sendToSession(session, { type: "toast", level: "warn", message: "Query blocked — not enough memory (" + memAvailMB + " MB available).", duration: 5000 });
        return memRefused;
      }
    }
    // lr-2d91 / lr-1f7e: context token guards — apply to ALL turns because long-running
    // sessions accumulate context across turns and each new turn will load the full
    // accumulated context into memory.  Placed after the memAvailableMinMB gate and
    // before the slot is claimed so a rejected query never increments the live counter.
    var contextTokens = session.lastStreamInputTokens || 0;
    if (contextTokens > 0) {
      // Read configurable fractions once so they are available to both checks below.
      var _guardCfg = typeof opts.getConfig === "function" ? opts.getConfig() : null;
      var cgWarnFraction = DEFAULT_CGROUP_WARN_FRACTION;
      var ctxWinWarnFraction = DEFAULT_CONTEXT_WINDOW_WARN_FRACTION;
      if (_guardCfg) {
        if (typeof _guardCfg.cgroupWarnFraction === "number" && _guardCfg.cgroupWarnFraction >= 0) {
          // 0 is a valid value meaning "disabled" — allow it to override the default
          cgWarnFraction = _guardCfg.cgroupWarnFraction;
        }
        if (typeof _guardCfg.contextWindowWarnFraction === "number" && _guardCfg.contextWindowWarnFraction >= 0) {
          // 0 is a valid value meaning "disabled" — allow it to override the default
          ctxWinWarnFraction = _guardCfg.contextWindowWarnFraction;
        }
      }

      // lr-1f7e: proactive model context-window warn.
      // Fires before the cgroup hard gate so the user gets an early signal.
      // lr-3af675: vendor-first — the hardcoded model->window table is gone.
      // The only window figure trusted here is the vendor's own last-reported
      // value (session.lastContextUsage.maxTokens, set from getContextUsage()
      // at the end of the previous turn — see sdk-message-processor.js). When
      // no such value is available yet (no prior turn, or the vendor never
      // reported one), the warn simply degrades to skipped rather than guessing.
      var _modelWindow = usableWindow(session.lastContextUsage);
      if (_modelWindow > 0 && ctxWinWarnFraction > 0) {
        var _winWarnTokens = Math.floor(_modelWindow * ctxWinWarnFraction);
        if (contextTokens >= _winWarnTokens) {
          console.warn("[sdk-bridge] context-window warn: " + Math.round(contextTokens / 1000) + "K tokens >= " + Math.round(_winWarnTokens / 1000) + "K (" + Math.round(ctxWinWarnFraction * 100) + "% of " + Math.round(_modelWindow / 1000) + "K window) for session " + session.localId);
          sendToSession(session, { type: "toast", level: "warn", message: "Session context is " + Math.round((contextTokens / _modelWindow) * 100) + "% full (" + Math.round(contextTokens / 1000) + "K / " + Math.round(_modelWindow / 1000) + "K tokens). Consider starting a new session.", duration: 8000 });
        }
      }

      // lr-2d91: cgroup hard gate — block the query if context exceeds headroom.
      var cgHeadroomMB = readCgroupHeadroomMB();
      if (cgHeadroomMB !== null) {
        var tokensPerMb = DEFAULT_TOKENS_PER_MB_HEADROOM;
        if (_guardCfg && typeof _guardCfg.tokensPerMbHeadroom === "number" && _guardCfg.tokensPerMbHeadroom > 0) {
          tokensPerMb = _guardCfg.tokensPerMbHeadroom;
        }
        var allowedTokens = cgHeadroomMB * tokensPerMb;
        var warnTokens = Math.floor(allowedTokens * cgWarnFraction);
        if (contextTokens >= allowedTokens) {
          console.warn("[sdk-bridge] cgroup context guard: " + Math.round(contextTokens / 1000) + "K tokens >= " + Math.round(allowedTokens / 1000) + "K allowed (" + cgHeadroomMB + " MB headroom) — blocking session " + session.localId);
          // lr-93e3c8 (fnd-0ca818): the guard reads exactly two inputs — cgroup
          // headroom and this session's own context tokens — and never
          // consults _activeLiveCount. The old message unconditionally
          // suggested "wait for other sessions to complete" even when
          // _activeLiveCount was 0, asserting a cause the code never
          // evaluates. _activeLiveCount here reflects OTHER currently-running
          // sessions only: this session's own slot is claimed later (see
          // "Claim the slot now" below), so it has not incremented the
          // counter yet at this point in the flow.
          var otherLiveSessions = _activeLiveCount;
          // lr-93e3c8 (item 3): distinguish "this daemon's service cgroup is
          // capped low" from "the machine itself is out of memory" -- these
          // call for different operator actions (raise MemoryMax in the
          // unit file / raise tokensPerMbHeadroom, vs. actually free host
          // RAM) and the prior message conflated them under one generic
          // "available memory" phrase. readMemAvailableMB() (host-wide
          // /proc/meminfo) is already read earlier in this function for the
          // separate MemAvailable gate; read fresh here so it reflects
          // current state at block time, not whatever it was at query start.
          var _hostMemAvailMB = readMemAvailableMB();
          var causeMsg = computeCgroupBlockCauseMessage(_hostMemAvailMB, cgHeadroomMB);
          var blockMsg = "Session context too large for available memory (" + Math.round(contextTokens / 1000) + "K tokens, " + cgHeadroomMB + " MB service headroom). " +
            (otherLiveSessions > 0
              ? "Start a new session, or wait for " + otherLiveSessions + " other active session" + (otherLiveSessions === 1 ? "" : "s") + " to complete to free up headroom."
              : "Start a new session. " + causeMsg);
          // The end of another session frees headroom; with none running, nothing does.
          var blocked = startRefused(session, blockMsg, { retryable: otherLiveSessions > 0 });
          if (!blocked.quiet) sendToSession(session, { type: "toast", level: "error", message: "Session blocked — context too large for available memory.", duration: 7000 });
          return blocked;
        } else if (cgWarnFraction > 0 && contextTokens >= warnTokens) {
          // cgWarnFraction === 0 means the warn is disabled; skip it.
          sendToSession(session, { type: "toast", level: "warn", message: "Large session context (" + Math.round(contextTokens / 1000) + "K tokens). Consider starting a new session to avoid memory pressure.", duration: 8000 });
        }
      }
    }

    // Claim the slot now so concurrent callers see the updated count immediately.
    // Set _isCountedLive on the session at the same time so any early-return path
    // below (sync throw, createQuery failure) can release it via releaseSlot().
    // A local helper is used so there is no window where the slot is claimed but
    // _isCountedLive is not yet set — the two always move together.
    function releaseSlot() {
      if (session._isCountedLive) {
        session._isCountedLive = false;
        _activeLiveCount = Math.max(0, _activeLiveCount - 1);
        console.log("[sdk-bridge] Live query count: " + _activeLiveCount + "/" + MAX_CONCURRENT_SESSIONS + " (project " + slug + " session " + session.localId + " slot released)");
      }
    }
    // One claim per session, as the release is one boolean: a session that
    // still holds a claim does not count a second time.
    if (isNewQuery && !session._isCountedLive) {
      _activeLiveCount++;
      session._isCountedLive = true;
      console.log("[sdk-bridge] Live query count: " + _activeLiveCount + "/" + MAX_CONCURRENT_SESSIONS + " (project " + slug + " session " + session.localId + " starting)");
    }

    // Guard the rest of startQuery so any unexpected synchronous throw releases
    // the slot claimed above and surfaces a visible error (no spinner-forever).
    // Once the agent holds the message, sending it again could deliver it twice.
    var handedOver = false;
    try {

    // The agent is made ready after the slot is claimed (never before), so
    // concurrent starts cannot all pass the ceiling while one awaits its agent;
    // every refusal below gives the slot back.
    // If vendor is set but adapter not ready, try lazy creation (user may have logged in)
    if (session.vendor && !adapters[session.vendor]) {
      var lazyAdapter = await ensureVendorReady(session.vendor);
      if (lazyAdapter) {
        console.log("[sdk-bridge] Lazy adapter created for " + session.vendor);
      }
    } else if (session.vendor) {
      await ensureVendorReady(session.vendor);
    }
    if (session.vendor && !adapters[session.vendor]) {
      var freshAuth = getFreshAuthState(false, session);
      logAuthDecision("pre-auth-required", session, null, freshAuth);
      if (freshAuth[session.vendor]) {
        var recoveredAdapter = await ensureVendorReady(session.vendor);
        if (recoveredAdapter) {
          console.log("[sdk-bridge] Auth recheck recovered adapter for " + session.vendor);
        }
      }
    }
    // If still not available after lazy check, send auth_required
    if (session.vendor && !adapters[session.vendor]) {
      var authFacts2 = authRequiredFacts(session.vendor);
      var vendorName = authFacts2.displayName;
      var authUser = session.ownerId ? usersModule.findUserById(session.ownerId) : null;
      var authLinuxUser = authUser && authUser.linuxUser ? authUser.linuxUser : null;
      var canAutoLogin = !!authLinuxUser
        || (authUser && authUser.role === "admin");
      var authState = getFreshAuthState(false, session);
      logAuthDecision("emit-auth-required", session, "missing adapter", authState);
      releaseSlot();
      if (authState[session.vendor]) {
        return startRefused(session, vendorName + " auth is available, but the adapter could not be initialized.");
      }
      // A provider selected in the environment whose credential set is
      // incomplete: naming the provider, not offering a sign-in.
      var providerFailure = providerFailureFor(session, session.vendor);
      if (providerFailure) {
        return startRefused(session, providerFailure.message);
      }
      var authMsg2 = {
        type: "auth_required",
        text: authFacts2.title,
        vendor: authFacts2.vendor,
        loginCommand: authFacts2.loginCommand,
        linuxUser: authLinuxUser,
        canAutoLogin: canAutoLogin,
      };
      var signIn = startRefused(session, authFacts2.title, {}, authMsg2);
      notifyAuthRequired(session, authFacts2.title, authLinuxUser, canAutoLogin, authFacts2.loginCommand);
      return signIn;
    }
    // The session carries a vendor here (ensureSessionVendor above).
    var sessionAdapter = adapters[session.vendor] || adapter;
    // Console session ids repeat across projects, so the line names the project.
    // The prompt text is not logged.
    console.log("[sdk-bridge] startQuery: project=" + slug + " vendor=" + sessionAdapter.vendor + " session=" + session.localId);

    // Wait for previous worker to fully exit before spawning a new one.
    // Without this, the new worker may try to resume the SDK session file
    // while the old worker is still flushing it to disk, causing
    // "no conversation found" and losing all prior context.
    // Harmless if null (no previous worker).
    if (session._workerExitPromise) {
      var exitWait = session._workerExitPromise;
      session._workerExitPromise = null;
      await Promise.race([
        exitWait,
        new Promise(function(resolve) { setTimeout(resolve, 3000); }),
      ]);
    }

    if (osUsersMode) checkSettings(session, linuxUser);

    // Ensure Linux user project directory exists (runs in parallel with worker boot)
    if (linuxUser) {
      ensureLinuxUserProjectDir(linuxUser, session);
    }

    session.blocks = {};
    session.sentToolResults = {};
    // Tasks of earlier queries are gone, except one whose prompt the
    // operator can still answer.
    promptsFor(sm).beginQuery(session);
    session.streamedText = false;
    // lr-9bcd7b: PRIMARY leak-resistance layer — bump the activity
    // generation at every startQuery call (turn boundary), same spot
    // Task tracking is reset above. Any token from a prior generation
    // (e.g. a subagent that died silently mid-turn without ever releasing)
    // becomes invisible to isSessionActive immediately, with no explicit
    // release or timer needed — see lib/session-activity.js header.
    var _bumpResult = sessionActivity.bumpGeneration(session);
    if (_bumpResult.changed) sm.broadcastSessionList();
    session.responsePreview = "";

    // For in-process path, create AbortController. For worker path, the adapter
    // handles abort internally and exposes it via handle.abort().
    if (!linuxUser) {
      session.abortController = new AbortController();
    }

    // Build Claude-specific adapter options
    var claudeOpts = {
      settingSources: ["user", "project", "local"],
      includePartialMessages: true,
      enableFileCheckpointing: true,
      extraArgs: { "replay-user-messages": null },
      promptSuggestions: true,
      agentProgressSummaries: true,
    };

    // lr-7db0 / lr-8e39 — surface per-session agent identity into the SDK
    // `agent` option. The SDK resolves the named agent from the same
    // settingSources catalog it uses internally — no in-band AgentDefinition
    // map is needed (that was a workaround for the old CLI-parse path).
    //
    // Agent injection needs the agentInjection capability, as RESOLVED for the
    // session's vendor (declaration narrowed by what its live session
    // advertised), never the declaration alone. An adapter that
    // lacks it (Codex has no equivalent API surface) skips this block. The UI
    // disables the Agent Chat entry point for such an agent; this guard is
    // belt-and-suspenders for sessions that carry agentName from a prior
    // vendor switch or a direct ws message.
    //
    // lr-5bd7 — declared outside the agent block so the model override can be
    // applied when queryModel is computed below (after loop-settings resolution).
    var _agentDeclaredModel = null;

    var _injectionVendor = sessionCapabilities.effectiveVendorId(sm, session, sessionAdapter.vendor);
    if (session.agentName && sessionCapabilities.capabilitiesFor(sm, _injectionVendor).agentInjection) {
      claudeOpts.agent = session.agentName;
      // The agent the session runs as is an identity the roster records, as named.
      if (typeof opts.onAgentSeen === "function") {
        opts.onAgentSeen({ key: session.agentName, source: "session", project: slug, sessionId: String(session.localId) });
      }

      // In os-users mode the file is the session owner's own, read as that
      // account, and never one of the console's home. Without the mode an
      // owner with a Linux account still has the file of their own home.
      var agentPerson = osUsersMode ? personFiles.personFor(linuxUser) : null;
      var effectiveHome = agentPerson ? agentPerson.home : resolveEffectiveHome(linuxUser);
      var effectiveAgentsDir = effectiveHome ? path.join(effectiveHome, ".claude", "agents") : AGENTS_SOURCE_DIR;

      // lr-5bd7 — inject AGENT.md body as systemPrompt on the main thread.
      // The `agents` map approach (PR #264) only applies to subagent invocations
      // via the Agent tool; it does not deliver the body to the main conversation.
      // Setting claudeOpts.systemPrompt bypasses settingSources/agents-map resolution
      // and ensures the model receives the agent persona directly.
      // We keep claudeOpts.agent set; the console passes no tool list of its own.
      var agentSlug = slugifyAgentName(session.agentName);
      var agentFilePath = path.join(effectiveAgentsDir, agentSlug + ".md");
      var agentWant = [{ file: agentFilePath }];
      var agentRead = agentPerson ? await personFiles.readAs(agentPerson, "the named agent's file", agentWant) : personFiles.readNow(agentWant);
      var agentRaw = agentRead[0].text;
      if (agentRaw) {
        var agentParsed = parseFrontmatter(agentRaw);
        var agentBody = agentParsed && agentParsed.body ? agentParsed.body.trim() : null;
        if (agentBody) {
          claudeOpts.systemPrompt = agentBody;
          console.log("[sdk-bridge] agent body injected as systemPrompt for " + session.agentName + " (" + agentBody.length + " chars)");
        }
        // lr-5bd7 — capture the agent's declared model so we can override queryModel below.
        // The UI-selected model (sm.currentModel / session.model) must not override the
        // agent's own model declaration (e.g. a named agent that declares opus).
        if (agentParsed && agentParsed.meta && agentParsed.meta.model) {
          _agentDeclaredModel = agentParsed.meta.model;
          console.log("[sdk-bridge] agent declared model for " + session.agentName + ": " + _agentDeclaredModel);
        }
      }
    }

    // Per-loop settings override the session's own, which override the saved
    // project default, then the server default (session-settings.js). Only this
    // session's values reach its request: another session's betas never do.
    var ls = session.loopSettings || {};
    var tierSettings = effectiveSessionSettings(session, sm);

    var queryBetas = Array.isArray(ls.betas) ? ls.betas : tierSettings.betas;
    if (queryBetas.length > 0) {
      claudeOpts.betas = queryBetas.slice();
    }
    var thinkingMode = ls.thinking || tierSettings.thinking;
    if (thinkingMode === "disabled") {
      claudeOpts.thinking = { type: "disabled" };
    } else if (thinkingMode === "budget") {
      var budgetTokens = ls.thinkingBudget || tierSettings.thinkingBudget;
      if (budgetTokens) claudeOpts.thinking = { type: "enabled", budgetTokens: budgetTokens };
    }

    // A loop's mode (LOOP.json is a file, not a trusted client) passes the same
    // check as a mode a client asks for; a refused one is ignored and the
    // session's own mode applies.
    if (ls.permissionMode && modeAllowed(session, ls.permissionMode, "loop permissionMode", true)) {
      session._loopPermissionMode = ls.permissionMode;
    }

    // Pass through any extra SDK settings from LOOP.json
    if (ls.disableAllHooks !== undefined) {
      claudeOpts.settings = Object.assign({}, claudeOpts.settings || {}, { disableAllHooks: ls.disableAllHooks });
    }
    // The session's settings file and the object above both apply (composed before the slot was claimed).
    if (sessionSettings !== null) claudeOpts.settings = sessionSettings;

    var globalMode = session.permissionMode || null; // null: nobody chose, Claude's own settings decide
    // A stored mode (session file, saved default) is checked again here: a
    // bypassPermissions written by an older build or by hand must not start
    // a query while the server does not allow it.
    // The vendor is known here, so a mode the session's vendor lacks (auto
    // after a switch to a vendor without it) falls back too.
    if (globalMode && !modeAllowed(session, globalMode, "stored permission mode", true)) {
      globalMode = "default";
      // The session's own mode too, so the bypass branch of canUseTool
      // (which reads it) agrees with what this query starts with.
      if (session.permissionMode) {
        session.permissionMode = "default";
        // The saved value too, or the next load reads the refused mode back.
        sm.saveSessionFile(session);
      }
    }
    var startMode = session.permissionMode;
    var effectiveDefault;
    if (globalMode === "bypassPermissions") effectiveDefault = "bypassPermissions";
    else if (session.acceptEditsAfterStart) effectiveDefault = "acceptEdits";
    else effectiveDefault = globalMode;
    var modeToApply = session._loopPermissionMode || effectiveDefault;
    if (modeToApply) claudeOpts.permissionMode = modeToApply;
    // Clear one-shot acceptEditsAfterStart so the flag does not linger into
    // subsequent turns.
    if (session.acceptEditsAfterStart) delete session.acceptEditsAfterStart;
    if (!anew && session.cliSessionId && session.lastRewindUuid) {
      claudeOpts.resumeSessionAt = session.lastRewindUuid;
      delete session.lastRewindUuid;
      sm.saveSessionFile(session);
    }

    // Pass linuxUser to adapter for worker-based queries
    if (linuxUser) {
      claudeOpts.linuxUser = linuxUser;
      claudeOpts.singleTurn = !!session.singleTurn;
      claudeOpts.originalHome = require("./config").REAL_HOME || null;
      claudeOpts.projectPath = session.cwd || null;
      claudeOpts._perfT0 = t0;
      // Pass previous worker state for reuse
      if (session._adapterWorkerState) {
        claudeOpts._workerState = session._adapterWorkerState;
        session._adapterWorkerState = null;
      }
    }

    // Pick a model that belongs to the session's vendor. sm.currentModel is
    // shared project-wide, so a Codex session that last set it to
    // "gpt-5.4-mini" would otherwise leak into a Claude session in the same
    // project (or in another session that switches vendor to claude) and
    // Claude would reject the unknown model. We validate against the
    // session vendor's model list regardless of which vendor happens to be
    // the project's default adapter.
    var queryModel = (ls.model && ls.model !== "default" ? ls.model : null) || session.model || sm.currentModel || undefined;
    var sessionVendor = session.vendor || (adapter && adapter.vendor) || null;
    if (sessionVendor) {
      var vendorModels = (sm.modelsByVendor && sm.modelsByVendor[sessionVendor]) || [];
      if (vendorModels.length > 0 && queryModel && !modelListContains(vendorModels, queryModel)) {
        var resolved = resolveModelInList(vendorModels, queryModel);
        queryModel = resolved || modelEntryValue(vendorModels[0]);
      }
    }
    // Guard against anything upstream having set queryModel to an object
    // (e.g. a cached ModelInfo leaked through). Always coerce to string id.
    if (queryModel && typeof queryModel !== "string") {
      queryModel = modelEntryValue(queryModel) || undefined;
    }

    // lr-5bd7 — agent model wins over the UI-selected model. Apply after all
    // vendor-validation logic so the agent model goes through as-is (it is
    // already a valid short-form like "opus" or a full model ID).
    if (_agentDeclaredModel) {
      queryModel = _agentDeclaredModel;
      console.log("[sdk-bridge] agent model override applied: " + queryModel);
    }

    var codexConfig = getCodexConfig(session, sm);
    var mergedMcpServers = mergeMcpServers(getMcpServers(session), getRemoteMcpServers
      ? function () { return getRemoteMcpServers(session, { start: true, runsHost: sessionAdapter.vendor === "codex" }); }
      : null) || undefined;
    var queryOpts = {
      cwd: cwd,
      model: queryModel,
      effort: ls.effort || tierSettings.effort || undefined,
      toolServers: mergedMcpServers,
      toolServerDescriptors: extractMcpDescriptors(mergedMcpServers, function (diagnostic) {
        sendAndRecord(session, diagnostic);
      }) || undefined,
      resumeSessionId: (!anew && session.cliSessionId) || undefined,
      newSessionId: anew ? session.cliSessionId : undefined,
      readAsUser: linuxUser || undefined,
      abortController: linuxUser ? undefined : session.abortController,
      canUseTool: function(toolName, input, toolOpts) {
        if (handle && handle.standingDown) return Promise.resolve({ behavior: "deny", message: handle.standingDown });
        return handleCanUseTool(session, toolName, input, toolOpts);
      },
      onElicitation: function(request, elicitOpts) {
        if (handle && handle.standingDown) return Promise.resolve({ action: "decline" });
        return handleElicitation(session, request, elicitOpts);
      },
      callMcpTool: function(serverName, toolName, args) {
        return callMcpToolHandler(mergedMcpServers, serverName, toolName, args);
      },
      adapterOptions: {
        CLAUDE: claudeOpts,
        CODEX: {
          // lr-f7a4 — honor the user-configured approval policy instead of
          // hardwiring "never". approvalPolicy only controls Codex's own
          // terminal-native approval UI; every requestApproval /
          // requestUserInput notification the app-server sends is already
          // routed through canUseTool -> handleCanUseTool -> the same
          // WebSocket permission_request prompt Claude sessions use (see
          // handleServerEvent in lib/yoke/adapters/codex.js). So honoring
          // the configured policy here does not reintroduce the
          // terminal-prompt hang this code previously guarded against.
          approvalPolicy: codexConfig.approval,
          sandboxMode: codexConfig.sandbox,
          webSearchMode: codexConfig.webSearch,
          // lr-3ccc78 — mirrors CLAUDE.linuxUser above. The Codex adapter
          // resolves this into the session owner's own home for skill
          // discovery (discoverClaudeSkills); it does not (yet) route the
          // app-server process itself through OS-level uid/gid isolation —
          // see the PR body for why that's deliberately out of scope here.
          linuxUser: linuxUser || undefined,
        },
      },
    };

    // The variables Settings add to this runtime's environment, as of now.
    withRuntimeEnv(queryOpts, session);

    // The agent's optional features, as chosen now. A loop runs like
    // `claude -p`, where the agent's own default holds.
    var features = isLoopRun(session) ? null : agentFeatures.resolveChoices(sessionAdapter.vendor,
      typeof opts.getAgentFeatureChoices === "function" ? opts.getAgentFeatureChoices() : null);
    if (features) queryOpts.features = features;

    // What an agent that reaches the console's tools over the bridge shows to
    // say which session it is.
    if (slug) queryOpts.toolBridgeCredential = mcpBridgeCredential.credentialFor(slug, session);

    // The console's own reference to this session, in the process environment
    // whatever identity provider is configured (lib/sender-ref.js). Claude only:
    // one Codex app-server serves many threads, so it cannot carry a per-thread one.
    if (sessionAdapter.vendor === "claude" && slug) {
      queryOpts.sessionRef = { project: slug, sessionId: session.localId };
    }

    // The identity of this agent process, when a provider is configured. Its
    // directory is delivered in the process's environment and removed when the
    // query ends (processQueryStream) or fails to start (below).
    var identityLease = identityConfig() == null
      ? null
      : await beginIdentity(sessionAdapter.vendor, claudeOpts.agent, linuxUser, initiator);
    if (identityLease) {
      recordIdentity(session, identityLease);
      queryOpts.identity = { dir: identityLease.dir };
    } else {
      // No identity is issued for this start (none configured any more): a record
      // an earlier start left must not stay on the session as if this one had it.
      clearIdentityRecord(session);
    }

    var handle;
    console.log("[sdk-bridge] calling adapter.createQuery... vendor=" + sessionAdapter.vendor);
    try {
      handle = await sessionAdapter.createQuery(queryOpts);
      console.log("[sdk-bridge] createQuery returned handle, vendor=" + sessionAdapter.vendor);
    } catch (e) {
      if (identityLease) identityLease.release();
      console.error("[sdk-bridge] Failed to create query for session " + session.localId + ":", e.message || e);
      console.error("[sdk-bridge] cliSessionId:", session.cliSessionId, "resume:", !!session.cliSessionId);
      console.error("[sdk-bridge] Stack:", e.stack || "(no stack)");
      detachQuery(session, "slot released");
      return startRefused(session, withRootNote("Failed to start query: " + (e.message || e)), { failed: true, retryable: true });
    }

    // Rights can be lost, the turn stopped, and the session ended, deleted or
    // removed with its project, while the agent was being made ready, when
    // there was no query yet to close.
    var ended = session.endCount !== endsBefore;
    var stopped = session.stopCount !== stopsBefore;
    var gone = session.removed || session.destroying;
    var saidElsewhere = gone || ended || session.accessEnded;
    var lost = saidElsewhere || stopped ? { text: null } : turnRefusal(session);
    if (lost) {
      // A waiting message that was being started is still drawn as queued.
      if (!gone) queuedChat.drop(session, [messageId], stopped && !saidElsewhere ? "stopped" : "closed");
      try { handle.close(); } catch (e) { logCleanupFailure(session, "start given up: query close", e); }
      // A worker outlives its query, and nothing else holds this one.
      var unused = handle._adapterState;
      if (unused && unused.worker) {
        session._workerExitPromise = unused.exitPromise || null;
        try { unused.worker.kill(); } catch (e) { logCleanupFailure(session, "start given up: worker kill", e); }
        // A reused worker is still named as the session's. Its reuse state was
        // taken before the query was asked for and is not set again here.
        if (session.worker === unused.worker) session.worker = null;
      }
      if (identityLease) identityLease.release();
      detachQuery(session, "slot released");
      session.loadRefusedAt = 0;
      session.isProcessing = false;
      onProcessingChanged();
      if (stopped && !saidElsewhere) {
        // As after a stop of a running turn.
        send({ type: "status", processing: false });
        sendAndRecord(session, { type: "thinking_stop" });
        sendAndRecord(session, { type: "info", text: interruptMessageFor(session) });
        sendAndRecord(session, { type: "done", code: 0 });
      } else if (!session.destroying) {
        // Whatever ended or removed the session has already said why.
        if (lost.text) sendAndRecord(session, { type: "error", text: lost.text });
        sendAndRecord(session, { type: "done", code: 1 });
      }
      sm.broadcastSessionList();
      // A loop waits for this to go on, as after a turn that was ended.
      if ((ended || stopped) && !gone && session.onQueryComplete) {
        try { session.onQueryComplete(session); }
        catch (e) { logCleanupFailure(session, "start given up: onQueryComplete", e); }
      }
      return givenUp(session, { gone: gone, ended: ended, stopped: stopped }, lost);
    }

    // Store adapter worker state for reuse on next query
    if (handle._adapterState) {
      session._adapterWorkerState = handle._adapterState;
      // Keep session.worker reference for external code (sessions.js, project.js)
      // that needs to kill the worker on session destroy.
      if (handle._adapterState.worker) {
        session.worker = handle._adapterState.worker;
      }
    }

    // For worker path, create an abortController wrapper that delegates to handle.abort()
    if (linuxUser) {
      session.abortController = {
        abort: function() { handle.abort(); },
        signal: { aborted: false, addEventListener: function() {} },
      };
    }

    // Store QueryHandle on session for iteration and control.
    session.queryInstance = handle;
    // A new query may run under changed settings, so what the last one refused
    // is asked again.
    session.unavailableModes = {};
    delete session.leftModes; // a newer query stands: no late refusal takes a mode back
    // A mode chosen while this was starting goes to the query as a later choice does.
    function handOn() {
      var chosen = session.permissionMode;
      if (chosen === startMode || session._loopPermissionMode) return;
      setPermissionMode(session, chosen, startMode || null).then(function () {
        sm.saveSessionFile(session); // as it now is
        sendToSession(session, sm.sessionConfigState(session));
      });
    }
    if (linuxUser) handle.atInit = handOn; else handOn();
    if (identityLease) session._identityLease = identityLease;

    var main = { text: text, images: images, initiator: initiator, messageId: messageId, peer: peer };
    session._agentStart = lostConversation.begin(session, {
      resume: queryOpts.resumeSessionId,
      returns: anew && anew.returns,
      acceptEdits: acceptEdits,
      main: main,
      sent: (leadMessages || []).concat(main, session.pendingMessages || []),
    });
    var given = ((anew && anew.returns) || []).concat(session._agentStart.sent);
    queuedChat.adopt(session, given.map(function (m) { return m.messageId; }), handle);

    // Push initial user message through the QueryHandle
    console.log("[sdk-bridge] pushing initial message via handle.pushMessage...");
    if (Array.isArray(leadMessages)) {
      for (var li = 0; li < leadMessages.length; li++) {
        var lead = leadMessages[li];
        handle.pushMessage(lead.text, undefined, lead.initiator, lead.messageId);
      }
    }
    handle.pushMessage(text, images, initiator, messageId, peer);
    handedOver = true;
    session.loadRefusedAt = 0;

    // lr-b61b: Flush any messages that arrived between turns (after the previous
    // finally block nulled queryInstance and before this startQuery call).
    if (session.pendingMessages && session.pendingMessages.length > 0) {
      console.log("[sdk-bridge] startQuery: flushing " + session.pendingMessages.length + " buffered pending message(s) for project " + slug + " session " + session.localId);
      for (var pi = 0; pi < session.pendingMessages.length; pi++) {
        var pm = session.pendingMessages[pi];
        handle.pushMessage(pm.text, pm.images, pm.initiator, pm.messageId, pm.peer);
      }
      session.pendingMessages = [];
    }

    console.log("[sdk-bridge] pushMessage done, starting processQueryStream...");

    // For single-turn sessions (Ralph Loop), end the message queue so the SDK
    // query finishes after processing the one message. Without this, the query
    // stream stays open forever waiting for more messages, and onQueryComplete
    // never fires.
    if (session.singleTurn) {
      handle.endInput();
    }

    bumpLastActivity(session, "query-start", slug);
    session.streamPromise = processQueryStream(session).catch(function(err) {
      console.error("[sdk-bridge] Unhandled stream error for session " + session.localId + ":", err && err.message || err);
      sendToSession(session, { type: "error", text: "Stream error: " + (err && err.message || String(err)) });
      sendToSession(session, { type: "done", code: 1 });
    });

    } catch (startErr) {
      // Unexpected synchronous throw anywhere in the post-slot-claim body.
      // Release the slot and surface the error so the UI does not spin forever.
      detachQuery(session, "slot released");
      if (identityLease) identityLease.release();
      console.error("[sdk-bridge] Unexpected error in startQuery for session " + session.localId + ":", startErr && startErr.message || startErr);
      return startRefused(session, withRootNote("Failed to start query: " + (startErr && startErr.message || String(startErr))), { failed: true, retryable: !handedOver, maybeTaken: handedOver });
    }
  }

  function pushMessage(session, text, images, initiator, messageId, peer) {
    var refusal = turnRefusal(session);
    if (refusal) {
      queuedChat.forget(session, messageId);
      refuseTurn(session, refusal);
      return;
    }
    session.accessEnded = false;
    noteTurnInitiator(session, initiator);
    bumpLastActivity(session, "push-message", slug);
    clearEnd(sm, session);
    // Route through QueryHandle (works for both in-process and worker paths)
    var query = session.queryInstance;
    var takes = query && typeof query.pushMessage === "function" &&
      (typeof query.acceptsMessages !== "function" || query.acceptsMessages());
    if (takes) {
      query.pushMessage(text, images, initiator, messageId, peer);
      lostConversation.pushed(session, { text: text, images: images, initiator: initiator, messageId: messageId, peer: peer });
    } else {
      // lr-b61b: queryInstance is null between turns (finally block has run but
      // startQuery has not been called yet). Buffer the message so it is not
      // silently dropped; startQuery will flush it after the handle is created.
      if (!session.pendingMessages) session.pendingMessages = [];
      // lr-5450ef: bound the buffer and make buffering itself OBSERVABLE.
      // Before this fix, a session wedged with isProcessing pinned true (no
      // way to reach the only drain, startQuery) accepted every message a
      // user typed into this array with nothing but a server-log line —
      // the message looked "sent" in the UI and was never delivered, with
      // no error surfaced. Silence-to-UI, not just this specific pinning
      // mechanism, is the deeper defect: emit a diagnostic on every buffer
      // so any candidate cause that lands a message here is visible.
      var wasFull = session.pendingMessages.length >= MAX_PENDING_MESSAGES;
      if (wasFull) queuedChat.drop(session, [session.pendingMessages.shift().messageId], "closed");
      session.pendingMessages.push({ text: text, images: images, initiator: initiator, messageId: messageId, peer: peer });
      console.log("[sdk-bridge] pushMessage: no query takes it, buffered message for session " + session.localId + " (pending=" + session.pendingMessages.length + ")");
      if (query && typeof query.acceptsMessages === "function") {
        // The query hands over at its end; only a wait the person can notice is said.
        if (wasFull) {
          sendAndRecord(session, { type: "diagnostic", severity: "warning", source: "message-buffer",
            message: "At most " + MAX_PENDING_MESSAGES + " messages can wait; the oldest one was dropped." });
        } else if (query.stopped || query.stopPending()) {
          sendAndRecord(session, { type: "diagnostic", severity: "info", source: "message-buffer",
            message: "This message waits and is sent when the stopped turn has ended." });
        }
        return;
      }
      sendAndRecord(session, {
        type: "diagnostic",
        severity: "warning",
        source: "message-buffer",
        message: wasFull
          ? "Clagentic: Console couldn't start a new turn for this message — it replaced the oldest buffered message and is still waiting. Try reloading this session."
          : "Clagentic: Console couldn't start a new turn for this message yet — it's buffered and waiting. If this persists, try reloading this session.",
      });
    }
  }

  // Send-now: deliver a message into the running turn. Resolves
  // { steered, reason }. An agent whose resolved capabilities lack steering, or
  // a session with no live query, takes the message down the normal path
  // (steered false). An agent whose handle has no steerMessage of its own takes
  // the live input stream, which is where its running turn reads from.
  function canSteer(session) {
    var vendor = sessionCapabilities.effectiveVendorId(sm, session, adapter && adapter.vendor);
    return sessionCapabilities.capabilitiesFor(sm, vendor).steering === true;
  }

  function steerMessage(session, text, images, initiator, messageId) {
    var canSteer_ = canSteer(session);
    var handle = session.queryInstance;
    var refusal = turnRefusal(session);
    if (refusal) {
      queuedChat.forget(session, messageId);
      refuseTurn(session, refusal);
      return Promise.resolve({ steered: false, reason: "refused" });
    }
    if (!canSteer_ || !handle || typeof handle.pushMessage !== "function") {
      pushMessage(session, text, images, initiator, messageId);
      return Promise.resolve({ steered: false, reason: canSteer_ ? "no-running-turn" : "unsupported" });
    }
    if (typeof handle.acceptsMessages === "function" && !handle.acceptsMessages()) {
      // It waits; "refused" keeps the caller from saying it was queued behind a finished turn.
      pushMessage(session, text, images, initiator, messageId);
      return Promise.resolve({ steered: false, reason: "refused" });
    }
    noteTurnInitiator(session, initiator);
    bumpLastActivity(session, "push-message", slug);
    if (typeof handle.steerMessage === "function") {
      return handle.steerMessage(text, images, initiator, messageId);
    }
    handle.pushMessage(text, images, initiator, messageId);
    return Promise.resolve({ steered: true });
  }

  // Withdrawing a message pushed into a running turn (queuedMessageCancel).
  function canCancelQueued(session) {
    var vendor = sessionCapabilities.effectiveVendorId(sm, session, adapter && adapter.vendor);
    return sessionCapabilities.capabilitiesFor(sm, vendor).queuedMessageCancel === true;
  }

  // Resolves true when the message was withdrawn before the agent took it, false
  // when it was already taken or is unknown, and rejects when the agent cannot
  // say. A message still buffered between turns (no live query yet) is dropped
  // from the buffer, which is the same withdrawal.
  function cancelQueuedMessage(session, messageId) {
    var handle = session.queryInstance;
    // What is sent to a stopped query waits here, in the buffer below.
    if (handle && !handle.stopped && typeof handle.cancelQueuedMessage === "function") {
      return handle.cancelQueuedMessage(messageId);
    }
    var buffered = session.pendingMessages || [];
    for (var i = 0; i < buffered.length; i++) {
      if (buffered[i].messageId === messageId) {
        buffered.splice(i, 1);
        return Promise.resolve(true);
      }
    }
    return Promise.resolve(false);
  }

  // Send now on a message already pushed into the running query: interrupts the
  // turn with the agent's queue kept (Stop, the AbortController, is a different
  // path and is not touched). Resolves { stillQueued: string[]|null }; rejects
  // when the agent cannot interrupt or no query is live.
  var interruptSeq = 0;
  function interruptKeepingQueued(session) {
    var handle = session.queryInstance;
    // A stopped query takes no more: an interrupt there could not run a waiting message.
    if (!handle || handle.stopped || typeof handle.interruptKeepingQueued !== "function") {
      return Promise.reject(new Error("This agent cannot interrupt the running turn."));
    }
    bumpLastActivity(session, "send-now-interrupt", slug);
    // Marked before the interrupt: the turn's result can arrive ahead of the
    // interrupt's reply, and the result handler must already know the abort is ours.
    // The marker is a per-interrupt token, so a late failure of an older interrupt
    // cannot clear the marker a newer interrupt has set.
    var token = ++interruptSeq;
    session.selfCausedInterrupt = { token: token, seq: session.queryReceiveSeq || 0 };
    console.log("[sdk-bridge] Send now interrupt requested: project=" + slug + " session=" + session.localId);
    function clearOwnMarker() {
      if (session.selfCausedInterrupt && session.selfCausedInterrupt.token === token) session.selfCausedInterrupt = false;
    }
    var pending;
    try {
      pending = handle.interruptKeepingQueued();
    } catch (err) {
      clearOwnMarker();
      throw err;
    }
    return Promise.resolve(pending).catch(function (err) {
      clearOwnMarker();
      throw err;
    });
  }

  function permissionPushTitle(toolName, input) {
    if (!input) return "Claude wants to use " + toolName;
    var file = input.file_path ? input.file_path.split(/[/\\]/).pop() : "";
    if (isAgentDispatchTool(toolName)) return "Claude wants to launch an agent";
    switch (toolName) {
      case "Bash": return "Claude wants to run a command";
      case "Edit": return "Claude wants to edit " + (file || "a file");
      case "Write": return "Claude wants to write " + (file || "a file");
      case "Read": return "Claude wants to read " + (file || "a file");
      case "Grep": return "Claude wants to search files";
      case "Glob": return "Claude wants to find files";
      case "WebFetch": return "Claude wants to fetch a URL";
      case "WebSearch": return "Claude wants to search the web";
      default: return "Claude wants to use " + toolName;
    }
  }

  function permissionPushBody(toolName, input) {
    return permissionSummary.pushBody(toolName, input);
  }

  // Detect which vendor binaries are installed for an OS identity and record
  // the result for it. In multi-user mode the lookup runs as that Linux user;
  // a null user is the daemon's own account.
  function detectInstalledVendors(linuxUser) {
    // The registry owns the probes and the allowlist of executable names.
    var state = require("./yoke").detectVendorInstallState(linuxUser || null, { osUsers: osUsersMode });
    recordInstallState(sm, linuxUser || null, state);
    return state.installed;
  }

  // The user installed or signed in to an agent after the daemon started: look
  // again, as the requesting OS identity (null: the daemon's account). The
  // caller sends the refreshed registry to the clients of that same identity;
  // install state is per identity, so nobody else receives it.
  function recheckVendors(linuxUser) {
    require("./yoke").invalidateAuthCache();
    _cachedFreshAuthState = null;
    detectInstalledVendors(linuxUser || null);
    return buildVendorRegistryMessage(sm, linuxUser || null);
  }

  // SDK warmup: initialize all available adapters and collect models.
  // The default adapter is initialized first for slash_commands and skills.
  // Passes linuxUser to adapter for worker-based warmup when OS isolation is needed.
  // The warmup's claude child belongs to the project, not to any session, so
  // nothing else can end it: the project's destroy aborts it through here.
  var warmupAbort = new AbortController();
  var warmupInFlight = null;

  // Aborts the warmup if one is running and resolves once it has settled (its
  // child asked to leave; the project's own reap waits for the process itself).
  function abortWarmup() {
    warmupAbort.abort();
    return warmupInFlight || Promise.resolve();
  }

  function warmup(linuxUser) {
    var run = runWarmup(linuxUser);
    // Tracked apart from the caller's promise: a destroy waiting on it must
    // not turn the warmup's own failure into one of its own.
    warmupInFlight = run.then(function () {}, function () {});
    return run;
  }

  async function runWarmup(linuxUser) {
    var defaultVendor = adapter ? adapter.vendor : "claude";
    sm.defaultVendor = defaultVendor;

    // Every registered vendor's declared capabilities are known up front, so a
    // session on a vendor other than the project default is gated on what its
    // own agent can do. The default vendor's entry is narrowed below by what
    // its live session advertises.
    sessionCapabilities.seedCapabilities(sm);

    // With OS users on, nothing here may run as the daemon account, and a
    // warmup as the first connecting account would broadcast that account's
    // skills, commands and install state to every other user of the project.
    // The per-account paths supply them instead: get_vendor_models and
    // ensureVendorReady initialise a vendor as its user, the live-query init
    // sets slash commands, and each connection gets its own vendor registry.
    if (osUsersMode) {
      sm.modelsByVendor = sm.modelsByVendor || {};
      sm.availableVendors = Object.keys(adapters);
      personFiles.sayOnce("settings check", "no person at the start of a project; it runs when a session's first query starts");
      sendInitialModelInfo(defaultVendor);
      return;
    }

    // Initialize default adapter first (provides skills, slash commands, etc.)
    if (adapter) {
      try {
        var result = await adapter.init(withRuntimeEnv({
          cwd: cwd,
          linuxUser: linuxUser || undefined,
          clayPort: clayPort,
          clayTls: clayTls,
          slug: slug,
          signal: warmupAbort.signal,
        }));
        // The project was destroyed while this ran: nothing is left to tell.
        if (warmupAbort.signal.aborted) return;

        // lr-3ccc78 — resolve the session owner's own home on a shared
        // multi-user daemon so global skill discovery isn't the daemon's
        // REAL_HOME for every user.
        var _warmupHome = resolveEffectiveHome(linuxUser);
        if (result.slashCommands) {
          // Build enriched {name,desc,type}[] using the shared helper (lr-cf84).
          // Applies skill/workflow priority chain at warmup time, matching the
          // live-query init path so the UI receives enriched objects on connect.
          var combined = buildEnrichedSlashCommands(result.slashCommands, cwd, {
            homeOverride: _warmupHome,
            hiddenBuiltins: (result.capabilities && result.capabilities.terminalOnlyCommands) || [],
          });
          sm.slashCommands = combined;
          sm.setSlashCommandsForVendor(defaultVendor, combined);
          send({ type: "slash_commands", commands: combined, vendor: defaultVendor });
        }
        if (result.defaultModel) {
          sm.currentModel = sm.currentModel || sm._savedDefaultModel || result.defaultModel;
        }
        sm.availableModels = result.models || [];
        // Store per-vendor models and capabilities
        sm.modelsByVendor = sm.modelsByVendor || {};
        sm.modelsByVendor[defaultVendor] = result.models || [];
        sessionCapabilities.recordCapabilities(sm, defaultVendor, result.capabilities);

        // lr-1a26: Console-side settings preflight (epic lr-1a52 stage 5/5).
        // Non-blocking: runs after warmup succeeds, errors are swallowed so
        // preflight never blocks or fails the init path. Results are sent as
        // diagnostic events through the same pipeline stages 2-4 established.
        try {
          var preflightDiags = runPreflight({ projectDir: cwd });
          for (var _pi = 0; _pi < preflightDiags.length; _pi++) {
            send(preflightDiags[_pi]);
          }
        } catch (preflightErr) {
          // Swallow all preflight errors — preflight must never affect init.
          console.warn("[sdk-bridge] settings preflight failed (non-fatal):", preflightErr && preflightErr.message || preflightErr);
        }
      } catch (e) {
        if (e && e.name !== "AbortError" && !(e.message && e.message.indexOf("aborted") !== -1)) {
          send({ type: "error", text: withRootNote("Failed to load " + defaultVendor + " SDK: " + (e.message || e)) });
        }
      }
    }

    // Non-default adapters are NOT eagerly initialized here. Doing so used
    // to spawn a CodexAppServer and an mcp-bridge child per project even
    // when the user never touched that vendor. Lazy paths cover the gap:
    //   - get_vendor_models (project.js) inits a vendor when the user
    //     opens its model picker.
    //   - ensureVendorReady (this file) inits a vendor when a session
    //     actually issues a query with it.
    sm.modelsByVendor = sm.modelsByVendor || {};

    // Detect installed vendors per-user (binary existence check)
    detectInstalledVendors(linuxUser);
    sm.availableVendors = Object.keys(adapters);
    send(buildVendorRegistryMessage(sm, linuxUser || null));

    sendInitialModelInfo(defaultVendor);
  }

  function sendInitialModelInfo(defaultVendor) {
    send({
      type: "model_info",
      model: sm.currentModel || "",
      models: getModelsForVendor(defaultVendor),
      vendor: defaultVendor,
      availableVendors: sm.availableVendors,
    });
    // It names no session, so a page on one with its own model is told that next.
    sm.sessions.forEach(function (s) {
      if (s.model && (s.vendor || defaultVendor) === defaultVendor) sendModelInfoToSession(s, defaultVendor, s.model);
    });
  }

  // lr-db0437: session-only write, mirroring setPermissionMode's pattern
  // (:2096-2111 below). A per-session model choice must never leak into
  // sm.currentModel — that field is the project/global DEFAULT, consulted by
  // new_session when seeding a fresh session (project-sessions.js) and by
  // startQuery's precedence chain (agent-declared > loop settings >
  // session.model > sm.currentModel) as the last-resort fallback. Writing it
  // here made every session's model choice silently become the de-facto
  // default for every subsequently created session — the root cause this
  // task fixes. Callers that need to change the actual default (server/
  // project settings pages) go through onSetServerDefaultModel /
  // onSetProjectDefaultModel (project-sessions.js) instead, which update
  // sm.currentModel directly without touching any session.
  // lr-f22787: returns { ok: true } or { ok: false, error: <message> } so the
  // caller (project-sessions.js) can tell whether the switch actually
  // succeeded and reply to the REQUESTING client specifically, instead of
  // always sending a success-shaped config_state reply regardless of outcome.
  // That reply is where a refusal is said; nothing is sent from here.
  async function setModel(session, model) {
    // Normalize to string id in case a { value, displayName } object slips in
    if (model && typeof model !== "string") {
      model = modelEntryValue(model);
    }
    if (!session.queryInstance) {
      // No active query — store on session only (not sm — that's for project
      // defaults, see header comment above).
      session.model = model;
      // Don't send vendor here: session vendor not yet bound, let client keep its selection
      // lr-041af8: targeted to this session's own clients — sendModelInfoForVendor
      // (broadcast) was overwriting every other open session's model_info with
      // this one's choice on every setModel call.
      sendModelInfoToSession(session, null, model);
      // config_state is sent targeted by the caller (project-sessions.js) to
      // avoid broadcasting this session's model to all other open sessions.
      return { ok: true };
    }
    try {
      await session.queryInstance.setModel(model);
      session.model = model;
      var sessionVendor = session.vendor || (adapter && adapter.vendor) || "claude";
      // lr-041af8: targeted — see comment in the no-active-query branch above.
      sendModelInfoToSession(session, sessionVendor, model);
      // config_state sent targeted by caller — no broadcast here.
      return { ok: true };
    } catch (e) {
      var errMsg = e.message || String(e);
      return { ok: false, error: errMsg };
    }
  }

  // Returns { ok: true } or { ok: false, error } like setModel: the effort is
  // recorded and announced only once the running query has taken it, and a
  // failure is shown to the operator instead of reading as a change.
  // The effort is the session's own (saved with it); a default is changed by the
  // default setters in project-sessions.js and no session shares another's.
  // Only the clients viewing this session are told.
  function recordEffort(session, effort) {
    session.effort = effort;
    sm.saveSessionFile(session);
    sendToSession(session, configStateFor(session, sm, session.model || sm.currentModel || "", shownMode(session)));
  }

  async function setEffort(session, effort) {
    if (!session.queryInstance) {
      recordEffort(session, effort);
      return { ok: true };
    }
    try {
      // Route through QueryHandle (works for both in-process and worker paths)
      await session.queryInstance.setEffort(effort);
    } catch (e) {
      var errMsg = (e && e.message) || String(e);
      sendToSession(session, { type: "error", text: "Failed to change effort: " + errMsg });
      return { ok: false, error: errMsg };
    }
    recordEffort(session, effort);
    return { ok: true };
  }

  // Hands the session's Codex values to its open query, for the next turn.
  function applyAccess(session) {
    var query = session.queryInstance, config = getCodexConfig(session, sm);
    if (query && query.setAccess) query.setAccess({ approvalPolicy: config.approval, sandboxMode: config.sandbox, webSearchMode: config.webSearch });
  }

  // How long a switch that broke off waits to learn whether its query is ending.
  var QUERY_LEAVE_WAIT_MS = 5000;

  // Returns true when the session has the mode or a newer one (and it is saved, so a
  // resume or restart keeps it), false when it was refused or the running query
  // would not take it. `replaced`: the mode from before, if it already holds `mode`.
  async function setPermissionMode(session, mode, replaced) {
    // The handlers check first; this keeps any other caller (a prompt answer,
    // a loop) from handing the session a mode the server does not allow.
    if (!modeAllowed(session, mode, "setPermissionMode", true)) return false;
    delete session.leftModes; // a newer choice
    // A handle that still holds its atInit has no query to ask yet.
    if (!session.queryInstance || session.queryInstance.atInit) {
      // No active query — store on session only (not sm — that's for project defaults).
      // config_state sent targeted by caller (project-sessions.js).
      settleAsked(session, function () { return true; }); // this choice is the newer one
      session.permissionMode = mode;
      sm.saveSessionFile(session);
      return true;
    }
    var asked = { query: session.queryInstance, mode: mode, replaced: replaced, epoch: session.choiceEpoch };
    var dealtWith = new Promise(function (resolve) { asked.wake = resolve; });
    session.askedModes = (session.askedModes || []).concat(asked);
    try {
      // Route through QueryHandle (works for both in-process and worker paths)
      await asked.query.setPermissionMode(mode);
      // No entry left: the query has left, a newer choice holds or the session
      // was taken over, and this late answer stores nothing.
      var at = (session.askedModes || []).indexOf(asked);
      if (at !== -1) {
        var upToThis = session.askedModes.slice(0, at + 1);
        settleAsked(session, function (other) { return upToThis.indexOf(other) !== -1; });
        session.permissionMode = mode;
        sm.saveSessionFile(session);
      }
      // config_state sent targeted by caller — no broadcast here.
      return true;
    } catch (e) {
      // The vendor's refusal is the only gate: the session keeps its mode, and
      // the refused one stays disabled in its pickers with the vendor's words.
      // Only the vendor's own answer to the request counts (the SDK marks it
      // errorClass "control_request_failed"); a transport fault or a query
      // mid-restart is shown but not recorded, so it cannot disable a mode.
      var refusal = String((e && e.message) || e);
      var refused = !!e && e.errorClass === "control_request_failed";
      // A switch also breaks off when its query ends, and that choice is kept.
      var pending = (session.askedModes || []).indexOf(asked) !== -1;
      if (!refused && pending) {
        var timer;
        await Promise.race([dealtWith, new Promise(function (resolve) { timer = setTimeout(resolve, QUERY_LEAVE_WAIT_MS); })]);
        clearTimeout(timer);
      }
      // Forgotten at a takeover: nothing to tell the new owner.
      if (asked.epoch !== session.choiceEpoch) return false;
      if (!refused && asked.settled) return true;
      settleAsked(session, function (other) { return other === asked; });
      if (refused) {
        if (!pending) takeBack(session, asked);
        else if (replaced !== undefined && session.permissionMode === mode) session.permissionMode = replaced;
        session.unavailableModes = Object.assign({}, session.unavailableModes, { [mode]: refusal });
      }
      sendToSession(session, { type: "error", text: "Failed to set permission mode: " + refusal + (refused ? "" : ". A turn still running keeps its mode.") });
      return false;
    }
  }

  async function stopTask(taskId, session) {
    // Accept an explicit session so multi-session installs stop the correct
    // session rather than the globally-active one (lr-e0de). Falls back to
    // sm.getActiveSession() so single-user installs are unaffected.
    if (!session) session = sm.getActiveSession();
    if (!session) return;
    // An agent that declares background tasks stops exactly the task asked for
    // and the session runs on. An agent that does not has no per-task stop, so
    // its stop request has only ever meant ending the turn.
    var perTask = taskPanel.supported(sm, session, adapter && adapter.vendor);
    if (!perTask) session.taskStopRequested = true;
    if (!session.queryInstance) return;
    try {
      // Route through QueryHandle (works for both in-process and worker paths)
      await session.queryInstance.stopTask(taskId);
    } catch (e) {
      console.error("[sdk-bridge] stopTask error:", e.message);
    }
    if (!perTask) stopTurn(session);
  }

  // Removes the session's automatic resume because of a stop, and says so.
  function removeResume(session) {
    if (typeof opts.cancelRateLimitResume !== "function" || !opts.cancelRateLimitResume(session, RESUME_STOPPED)) return;
    sendAndRecord(session, { type: "info", text: RESUME_STOPPED_LINE });
  }

  // A stop somebody asked for, by the Stop button, Stop all or a loop: the
  // turn goes, and with it what would continue it after a rate limit.
  function stopByRequest(session, markRequested) {
    session.resumeStopped = true;
    session.rateLimitResetsAt = null;
    removeResume(session);
    stopTurn(session, markRequested);
  }

  // The Stop all action of the background tasks panel: the one panel path that
  // ends the session, and it ends it as the session stop does.
  function stopAllTasks(session) {
    if (!session) return;
    stopByRequest(session, session.isProcessing);
  }

  var subagentReader = createSubagentReader({
    optionsFor: function (session) {
      var options = vendorCallOpts(resolveVendorFor(session).vendor, session, null);
      return nobodyFor(options.linuxUser) ? null : options;
    },
    adapterFor: function (session) { return session.vendor ? (adapters[session.vendor] || null) : adapter; },
  });

  // lr-2d91: Expose live concurrency stats for process_stats WS response.
  // Called by project-sessions.js when building the process_stats payload.
  // lr-58c813: also folds in the activity-source divergence probe totals —
  // same "instance function reads module-shared counter" shape as
  // activeLiveCount above, so process_stats gets both without a second round
  // trip. See getActivityDivergenceStats() module-scope doc comment.
  function getMemoryStats() {
    var divergence = getActivityDivergenceStats();
    return {
      activeLiveCount: _activeLiveCount,
      maxConcurrentSessions: MAX_CONCURRENT_SESSIONS,
      activityDivergenceCount: divergence.count,
      activityDivergenceRecentSamples: divergence.recentSamples,
    };
  }

  return {
    createMessageQueue: createMessageQueue,
    processSDKMessage: processSDKMessage,
    checkToolWhitelist: checkToolWhitelist,
    handleCanUseTool: handleCanUseTool,
    handleElicitation: handleElicitation,
    processQueryStream: processQueryStream,
    getOrCreateRewindQuery: getOrCreateRewindQuery,
    rewindPreview: rewindPreview,
    rewindExecuteFiles: rewindExecuteFiles,
    keepsOwnThreads: keepsOwnThreads,
    forkSession: forkSessionUnified,
    renameVendorSession: renameVendorSession,
    renameSessionTitle: refreshAiTitle.rename,
    settleForkTitle: refreshAiTitle.settle,
    setVendorSessionArchived: setVendorSessionArchived,
    deleteVendorSession: deleteVendorSession,
    listVendorSessions: listVendorSessions,
    listAllVendorSessions: listAllVendorSessions,
    getVendorSessionInfo: getVendorSessionInfo,
    findVendorSessionInfo: findVendorSessionInfo,
    startQuery: startQuery,
    detachQuery: detachQuery,
    releaseQuery: releaseQuery,
    pushMessage: pushMessage,
    turnRefusal: turnRefusal,
    steerMessage: steerMessage,
    canSteer: canSteer,
    canCancelQueued: canCancelQueued,
    cancelQueuedMessage: cancelQueuedMessage,
    interruptKeepingQueued: interruptKeepingQueued,
    setModel: setModel,
    setEffort: setEffort,
    applyAccess: applyAccess,
    setPermissionMode: setPermissionMode,
    checkModeFor: checkModeFor,
    supportsSettingsFile: supportsSettingsFile,
    isClaudeProcess: isClaudeProcess,
    permissionPushTitle: permissionPushTitle,
    permissionPushBody: permissionPushBody,
    warmup: warmup,
    abortWarmup: abortWarmup,
    recheckVendors: recheckVendors,
    stopTurn: stopByRequest,
    removeResume: removeResume,
    stopTask: stopTask,
    stopAllTasks: stopAllTasks,
    listStoredSessions: listStoredSessions,
    readConversation: readConversation,
    listsPerOwner: !!osUsersMode,
    listSubagents: subagentReader.listSubagents,
    getSubagentMessages: subagentReader.getSubagentMessages,
    startIdleReaper: startIdleReaper,
    stopIdleReaper: stopIdleReaper,
    getRuntimeEnvOverlay: getRuntimeEnvOverlay,
    providerFailureFor: providerFailureFor,
    getMemoryStats: getMemoryStats,
    refreshAiTitle: refreshAiTitle,
  };
}

// Return the current number of active live queries across ALL bridge instances.
// Used by the drain controller (lr-6b30) to decide when it is safe to exit.
function getActiveLiveCount() {
  return _activeLiveCount;
}

module.exports = { createSDKBridge, UNOWNED_REFUSAL, createMessageQueue, extractMcpDescriptors, callMcpToolHandler, readMemAvailableMB, readCgroupHeadroomMB, resolveMemAvailableThresholdMB, computeCgroupBlockCauseMessage, DEFAULT_MEM_AVAILABLE_MIN_MB, DEFAULT_TOKENS_PER_MB_HEADROOM, getActiveLiveCount, getActivityDivergenceStats, buildActivityDiagnosticsResponse };

