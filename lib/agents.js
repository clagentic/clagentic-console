// Named agents — SDK-based catalog discovery.
//
// History: an earlier path (chadbyte/clay#332) registered each chat-enabled
// agent as its own Clay project rooted at ~/.clay/agents/<slug>/, with the
// agent body materialized as that project's CLAUDE.md so Claude CLI's
// project-context loader injected it as the system prompt. That path was
// retired in lr-ea32 once the per-session SDK-`agent`-option path (lr-7db0)
// proved out — sessions now carry an `agentName` and the SDK applies the
// agent identity itself.
//
// lr-8e39: replaced CLI text-parse path (claude agents --setting-sources …)
// with the SDK supportedAgents() surface. The CLI subcommand was retasked in
// Claude Code 2.1.x to "Manage background agents" and returns an error when
// invoked non-interactively. supportedAgents() is a stable SDK Query API that
// returns AgentInfo[] (name, description, model?) and follows the same
// settingSources as the prior CLI call.
//
// Discovery is async and cached. Call refresh() at daemon startup; getAll()
// returns the last-known cache synchronously. An empty cache (before the first
// refresh completes, or if discovery fails) returns [].
//
// Implementation: we open a streaming-input SDK session (sdk.query with a
// no-message async iterable), await initialization, call supportedAgents(),
// then abort the session. The Query object's supportedAgents() method awaits
// the internal initialization promise — no user prompt is ever sent.
//
// This implementation lives only on our fork; we are not pushing it upstream.

var path = require("path");
var personFiles = require("./person-files");
// Use config.js REAL_HOME — it handles sudo/getent/root-reject uniformly.
var { REAL_HOME } = require("./config");

// Still exported for callers that referenced them (backwards compat).
var AGENTS_SOURCE_DIR = path.join(REAL_HOME, ".claude", "agents");

// Minimal frontmatter parser — kept for any callers that still use it.
function parseFrontmatter(raw) {
  if (typeof raw !== "string") return null;
  var stripped = raw.replace(/^﻿/, "");
  if (stripped.indexOf("---") !== 0) return { meta: {}, body: stripped };
  var rest = stripped.slice(3);
  var endIdx = rest.indexOf("\n---");
  if (endIdx === -1) return { meta: {}, body: stripped };
  var fmText = rest.slice(0, endIdx);
  var afterFence = rest.slice(endIdx + 4);
  if (afterFence.charAt(0) === "\n") afterFence = afterFence.slice(1);
  var meta = {};
  var lines = fmText.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (!line || /^\s*#/.test(line)) continue;
    var colon = line.indexOf(":");
    if (colon === -1) continue;
    var key = line.slice(0, colon).trim();
    var val = line.slice(colon + 1).trim();
    if (!key) continue;
    if ((val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') ||
        (val.charAt(0) === "'" && val.charAt(val.length - 1) === "'")) {
      val = val.slice(1, -1);
    }
    if (val === "true") val = true;
    else if (val === "false") val = false;
    meta[key] = val;
  }
  return { meta: meta, body: afterFence };
}

// Normalize an agent name to a filesystem-safe slug.
function slugifyAgentName(name) {
  if (!name) return "";
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

// --- SDK-backed discovery cache ---

// Module-level cache. Populated by refresh(); read by getAll().
var _cache = [];
// In-flight refresh promise (deduplicate concurrent calls).
var _refreshPromise = null;

// Map AgentInfo (SDK shape) → picker-facing shape.
// AgentInfo: { name: string; description?: string; model?: string }
function agentInfoToEntry(info) {
  var name = info.name || "";
  var slug = slugifyAgentName(name);
  return {
    name: name,
    slug: slug,
    description: info.description || "",
    model: info.model || "",
    // Retained for backwards compat with consumers that read these fields.
    // Always null/agent since the plugin marketplace is gone (lr-635a).
    kind: "agent",
    pluginName: null,
    sourcePath: null,
  };
}

// Build an async iterable that emits no messages, allowing the SDK session
// to initialize without sending a user prompt.
async function* _emptyIterable() {
  // Yield nothing. The AbortController will terminate the session after we
  // read supportedAgents() from the initialization result.
}

// Kick off an async SDK discovery session and update the cache.
// Returns a promise that never rejects — failures are logged and the cache
// retains its last-known value.
//
// settingSources: string array, defaults to ['user','project','local']
// to match the prior CLI --setting-sources flag.
function refresh(settingSources) {
  if (_refreshPromise) return _refreshPromise;

  _refreshPromise = (async function () {
    try {
      var sources = Array.isArray(settingSources) ? settingSources : ["user", "project", "local"];
      var found = await discoverAgentInfos(sources);
      if (found) {
        _cache = found.map(agentInfoToEntry).filter(function (e) { return e.slug; });
        console.log("[agents] discovered " + _cache.length + " agents via SDK");
      }
      // Keep last-known cache when discovery failed.
    } finally {
      _refreshPromise = null;
    }
  })();

  return _refreshPromise;
}

// One SDK session that reads supportedAgents() under the given settingSources.
// Resolves the AgentInfo array, or null when the SDK could not be loaded, the
// call failed or it returned something else; never rejects. The session is
// aborted before returning.
async function discoverAgentInfos(sources) {
  var sdk;
  try {
    sdk = await import("@anthropic-ai/claude-agent-sdk");
  } catch (e) {
    console.error("[agents] failed to import SDK:", e.message);
    return null;
  }

  var abortController = new AbortController();
  try {
    // Open a streaming-input session with an empty iterable. The SDK
    // initializes its subprocess and completes the handshake before
    // surfacing any events — supportedAgents() awaits that handshake.
    var queryInstance = sdk.query({
      prompt: _emptyIterable(),
      options: {
        settingSources: sources,
        abortController: abortController,
      },
    });

    var agents = await queryInstance.supportedAgents();
    if (Array.isArray(agents)) return agents;
    console.warn("[agents] supportedAgents() returned non-array:", agents);
    return null;
  } catch (e) {
    console.error("[agents] SDK discovery failed:", (e && e.message) || e);
    return null;
  } finally {
    // Abort the session subprocess — we don't need it anymore.
    try { abortController.abort(); } catch (e) { /* best-effort */ }
  }
}

var _helpersPromise = null;

// The vendor's own built-in helpers: what supportedAgents() returns when no
// user, project or local settings are loaded (an empty settingSources). That
// set holds only what the vendor ships, never an operator's named agents.
// Reported to the vendor catalog as the Claude vendor's helpers; a failed call
// reports nothing and leaves the catalog as it was.
function refreshBuiltinHelpers(catalog) {
  if (_helpersPromise) return _helpersPromise;
  _helpersPromise = (async function () {
    try {
      var found = await discoverAgentInfos([]);
      if (!found || !catalog) return;
      catalog.report("claude", { helpers: found.map(function (info) {
        return { name: info.name || "", description: info.description || "" };
      }) });
    } finally {
      _helpersPromise = null;
    }
  })();
  return _helpersPromise;
}

// Return the last-known cached agent list. Synchronous; never throws.
// Returns [] before the first refresh completes or if discovery failed.
function getAll() {
  return _cache.slice();
}

// Read all named-agent definitions from a project-local .claude/agents/ directory,
// merged with the global ~/.claude/agents/ directory.
//
// Claude Code resolves agents from both locations. Project-local definitions
// take precedence: if the same slug appears in both directories, the
// project-local entry wins.
//
// projectDir: absolute path to the project root (cwd).
// Returns: array of { name, slug, description } objects, sorted by name.
// Returns [] if neither directory exists or is readable — callers treat
// an empty array as "no agents" and degrade gracefully.
//
// This reads the filesystem directly (no SDK subprocess). Each agents
// directory is small (typically 0-20 files).

// What to read of the two directories (lib/person-files.js), global first.
function agentWants(projectDir, globalDir) {
  return [globalDir, path.join(projectDir, ".claude", "agents")].map(function (dir) {
    return { dir: dir, ext: [".md"] };
  });
}

// The agents of the files that were read, keyed by slug: a later directory
// wins, so a project's definition beats the global one of the same slug.
function agentsIn(answers) {
  var bySlug = Object.create(null);
  answers.forEach(function (answer) {
    (answer.entries || []).forEach(function (entry) {
      var slug = entry.name.slice(0, -3); // strip .md
      if (!slug || entry.text === undefined) return;
      var parsed = parseFrontmatter(entry.text);
      var name = (parsed && parsed.meta && parsed.meta.name) ? String(parsed.meta.name) : slug;
      var description = (parsed && parsed.meta && parsed.meta.description) ? String(parsed.meta.description) : "";
      bySlug[slug] = { name: name, slug: slug, description: description };
    });
  });

  var results = Object.keys(bySlug).map(function (slug) { return bySlug[slug]; });
  results.sort(function (a, b) {
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return results;
}

// Read in the console's own process. _globalAgentsDir is an optional override
// of the global agents directory; tests use it to point at a fixture dir.
function readProjectAgents(projectDir, _globalAgentsDir) {
  if (!projectDir || typeof projectDir !== "string") return [];
  var globalDir = (typeof _globalAgentsDir === "string" && _globalAgentsDir)
    ? _globalAgentsDir
    : path.join(REAL_HOME, ".claude", "agents");
  return agentsIn(personFiles.readNow(agentWants(projectDir, globalDir)));
}

// The same for a person in os-users mode: what that account may read of the
// project's agents and of those in its own home. None without a usable account.
function readProjectAgentsAs(who, projectDir) {
  if (!projectDir || typeof projectDir !== "string") return Promise.resolve([]);
  var globalDir = path.join(who.home || projectDir, ".claude", "agents");
  return personFiles.readAs(who, "agent list", agentWants(projectDir, globalDir)).then(agentsIn);
}

module.exports = {
  AGENTS_SOURCE_DIR: AGENTS_SOURCE_DIR,
  parseFrontmatter: parseFrontmatter,
  slugifyAgentName: slugifyAgentName,
  readProjectAgents: readProjectAgents,
  readProjectAgentsAs: readProjectAgentsAs,
  // New SDK-backed surface:
  refresh: refresh,
  refreshBuiltinHelpers: refreshBuiltinHelpers,
  getAll: getAll,
};
