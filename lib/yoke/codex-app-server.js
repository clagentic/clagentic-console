// Codex App-Server Protocol Client
// ---------------------------------
// Manages a codex app-server child process with bidirectional JSON-RPC
// communication over stdin/stdout. Replaces the SDK exec mode to enable
// interactive approval flows. The binary is the Codex the user installed
// (codex-binary.js resolves it); the console bundles none. The process and
// wire handling is the shared stdio JSON-RPC transport; this file keeps what
// is Codex's own: the command line, the config, and the event multiplexer.

var { spawnCodex } = require("./codex-command");
var { StdioJsonRpcTransport } = require("./stdio-jsonrpc-transport");

// --- Config serialization ---
// Flattens a nested config object into --config key=value pairs.
// Values are serialized as TOML literals (strings quoted, others raw).
// e.g. { mcp_servers: { "clay-tools": { command: "node", args: ["a.js"] } } }
// -> ["mcp_servers.clay-tools.command=\"node\"", "mcp_servers.clay-tools.args=[\"a.js\"]"]

// A TOML key segment that is not made of letters, digits, "_" and "-" (a
// project path, say) must be quoted, or its dots and slashes split the key.
function tomlKeySegment(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function serializeConfig(obj, prefix) {
  var result = [];
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var val = obj[key];
    var fullKey = prefix ? prefix + "." + tomlKeySegment(key) : tomlKeySegment(key);

    if (val === null || val === undefined) continue;

    if (typeof val === "object" && !Array.isArray(val)) {
      // Recurse for nested objects
      var nested = serializeConfig(val, fullKey);
      for (var j = 0; j < nested.length; j++) {
        result.push(nested[j]);
      }
    } else {
      // Leaf value: serialize as TOML
      result.push(fullKey + "=" + toTomlValue(val));
    }
  }
  return result;
}

function toTomlValue(val) {
  if (typeof val === "string") return JSON.stringify(val);
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (Array.isArray(val)) return "[" + val.map(function(v) { return toTomlValue(v); }).join(", ") + "]";
  return JSON.stringify(val);
}

// --- CodexAppServer ---

// executablePath is the resolved Codex binary (codex-binary.js). Without one
// the user's installed Codex is resolved here, and a Codex that is absent or
// too old fails construction with a named error.
//
// opts: { cwd, env, config }
//   env      the environment laid over the daemon's own
function CodexAppServer(executablePath, opts) {
  // The stdio JSON-RPC transport; created by start(), owns the child process.
  this._transport = null;
  // The adapter reads the child and its liveness straight off the server; both
  // follow the transport (set at start, cleared at exit and stop).
  this.proc = null;
  this.started = false;
  // eventHandler kept for backward-compat but superseded by the multiplexer below.
  // Use addEventHandler / removeEventHandler instead of setting this directly.
  this.eventHandler = null;
  this._eventHandlers = [];   // [{ threadId: string|null, fn: function }]
  this._exitListeners = [];
  // Also told of every server-level notification, with or without a handler.
  this.serverLevelListener = null;
  this.opts = opts || {};
  // What resolving the binary found (path, version), when it was resolved here.
  this.resolution = null;
  if (!executablePath) {
    this.resolution = require("./codex-binary").requireCodex();
    executablePath = this.resolution.path;
  }
  this.executablePath = executablePath;
}

CodexAppServer.prototype.start = function() {
  var self = this;
  var args = ["app-server"];

  // Pass config overrides via --config key=value flags
  if (self.opts.config) {
    var configArgs = serializeConfig(self.opts.config, "");
    for (var ci = 0; ci < configArgs.length; ci++) {
      args.push("--config", configArgs[ci]);
    }
  }

  console.log("[codex-app-server] Spawning:", self.executablePath, args.join(" "));

  // A request or a notification both reach the event multiplexer; the adapter
  // answers a request later through respond(), so the handler returns nothing.
  function dispatch(msg) { self._dispatchEvent(msg); }

  self._transport = new StdioJsonRpcTransport({
    label: "codex-app-server",
    command: self.executablePath,
    args: args,
    cwd: self.opts.cwd,
    env: self.opts.env || {},
    osUserInfo: self.opts.osUserInfo,
    // spawnCodex runs a Windows .cmd/.bat shim through the command interpreter.
    spawn: function(command, spawnArgs, spawnOptions) {
      return spawnCodex(command, spawnArgs, spawnOptions, self.opts.commandDeps);
    },
    notStartedMessage: "App-server not started",
    onRequest: dispatch,
    onNotification: dispatch,
    onExit: function() {
      self.started = false;
      self._exitListeners.slice().forEach(function(fn) { fn(); });
    },
  });
  var starting = self._transport.start();
  self.proc = self._transport.proc;
  // The transport sets its own started flag in this tick; follow it now, not
  // after the promise settles, so a stop() or an exit in between is not undone.
  self.started = self._transport.started;
  return starting;
};

// Notifications about the account or the server as a whole. Without a threadId
// they concern every handler; with one, only that thread's.
var SERVER_LEVEL_NOTIFICATIONS = new Set([
  "account/rateLimits/updated",
  "configWarning",
  "deprecationNotice",
  "warning",
]);

// Route a server request or notification to the registered handlers.
CodexAppServer.prototype._dispatchEvent = function(msg) {
  var threadId = (msg.params && msg.params.threadId) || null;
  var dispatched = false;
  // A request (it has an id) is answered once, so it is never broadcast.
  var toAll = !threadId && msg.id === undefined && SERVER_LEVEL_NOTIFICATIONS.has(msg.method);

  if (toAll && this.serverLevelListener) {
    this.serverLevelListener(msg);
    dispatched = true;
  }

  // Multiplexed handlers (registered via addEventHandler).
  // A handler with a known threadId only receives events for that thread.
  // A handler with threadId=null receives all events (used during thread/start
  // before the threadId is known, then updated once it is).
  var handlers = this._eventHandlers;
  for (var hi = 0; hi < handlers.length; hi++) {
    var entry = handlers[hi];
    if (toAll || entry.threadId === null || entry.threadId === threadId) {
      entry.fn(msg);
      dispatched = true;
    }
  }

  // Legacy single-handler fallback (only used if no multiplexed handlers registered)
  if (!dispatched) {
    if (this.eventHandler) {
      this.eventHandler(msg);
    } else {
      console.log("[codex-app-server] Unhandled event:", msg.method);
    }
  }
};

// Send a JSON-RPC request (expects a response)
CodexAppServer.prototype.send = function(method, params, timeoutMs) {
  if (!this._transport) return Promise.reject(new Error("App-server not started"));
  return this._transport.request(method, params, timeoutMs);
};

// Send a JSON-RPC notification (no response expected)
CodexAppServer.prototype.notify = function(method, params) {
  if (this._transport) this._transport.notify(method, params);
};

// Respond to a server-initiated request
CodexAppServer.prototype.respond = function(id, result) {
  if (this._transport) this._transport.respond(id, result);
};

// Respond with an error to a server-initiated request
CodexAppServer.prototype.respondError = function(id, code, message) {
  if (this._transport) this._transport.respondError(id, code, message);
};

// Calls fn when the process has ended. Returns the function that stops that.
CodexAppServer.prototype.onExit = function(fn) {
  var self = this;
  this._exitListeners.push(fn);
  return function() {
    self._exitListeners = self._exitListeners.filter(function(x) { return x !== fn; });
  };
};

// Register an event handler for a specific thread (or null to receive all events).
// Returns a handle object that can be passed to removeEventHandler or updateHandlerThreadId.
CodexAppServer.prototype.addEventHandler = function(fn, threadId) {
  var entry = { fn: fn, threadId: threadId || null };
  this._eventHandlers.push(entry);
  return entry;
};

// Remove a previously registered handler.
CodexAppServer.prototype.removeEventHandler = function(entry) {
  var next = [];
  for (var i = 0; i < this._eventHandlers.length; i++) {
    if (this._eventHandlers[i] !== entry) next.push(this._eventHandlers[i]);
  }
  this._eventHandlers = next;
};

// Update the threadId filter on a handler once the thread ID is known.
// Until called, the handler receives all events (threadId=null).
CodexAppServer.prototype.updateHandlerThreadId = function(entry, threadId) {
  entry.threadId = threadId || null;
};

CodexAppServer.prototype.stop = function() {
  this.started = false;
  if (this._transport) this._transport.stop();
  this.proc = null;
};

module.exports = {
  CodexAppServer: CodexAppServer,
  serializeConfig: serializeConfig,
};
