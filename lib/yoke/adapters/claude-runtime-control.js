"use strict";

// Runtime controls of a live Claude session: its MCP servers (status, reconnect,
// enable or disable, the session-scoped set), its plugins, its output styles and
// the hooks it runs. Shared by the in-process query handle and the OS-user
// worker, so the two paths take the same arguments, refuse the same things and
// answer in the same shape.
//
// Every answer is shaped here, where the SDK's reply is read, and carries only
// what a client may show: a server's configuration (headers, environment and
// arguments can hold credentials) never leaves this module.
//
// None of these controls touches the running turn: each is a control request the
// CLI answers beside it.

var hooksRead = require("./claude-hooks-read");
var { redactText, redactDeep, safeOrigin } = require("../../config-redact");

var RESPONSE = "runtime_control_response";
var REQUEST = "runtime_control";

var MAX_NAME = 256;
var MAX_TOOLS = 200;
var MAX_LIST = 200;
var MAX_TEXT = 500;
var MAX_META = 4096;
var MAX_META_PREVIEW = 1024;

function clip(value, max) {
  var text = typeof value === "string" ? value : "";
  return text.length > (max || MAX_TEXT) ? text.slice(0, max || MAX_TEXT) + "..." : text;
}

// Text taken from a server's or plugin's configuration or its error output:
// redacted before it is clipped, so a cut never leaves half a credential.
function shown(value, max) {
  return clip(redactText(value), max);
}

// A tool's _meta is the server's own data: its strings are redacted and its
// serialized size is bounded; past the bound a marker with a preview is sent.
function boundedMeta(meta) {
  var safe = redactDeep(meta, { keepPath: true });
  var text = JSON.stringify(safe);
  if (text.length <= MAX_META) return safe;
  return { truncated: true, preview: text.slice(0, MAX_META_PREVIEW) + "..." };
}

function shapeTool(tool) {
  if (!tool || typeof tool.name !== "string") return null;
  var out = { name: clip(tool.name, MAX_NAME), description: clip(tool.description) };
  if (tool.annotations && typeof tool.annotations === "object") {
    // A hint the server did not declare stays absent (the client shows it as
    // unknown); it is never turned into false, which would claim a safety the
    // server never stated.
    out.annotations = {};
    ["readOnly", "destructive", "openWorld"].forEach(function (key) {
      if (typeof tool.annotations[key] === "boolean") out.annotations[key] = tool.annotations[key];
    });
  }
  if (tool._meta && typeof tool._meta === "object") out._meta = boundedMeta(tool._meta);
  return out;
}

function shapeServer(s) {
  if (!s || typeof s.name !== "string") return null;
  var out = {
    name: clip(s.name, MAX_NAME),
    status: typeof s.status === "string" ? s.status : "pending",
    error: typeof s.error === "string" ? shown(s.error) : null,
    scope: typeof s.scope === "string" ? s.scope : null,
    source: typeof s.source === "string" ? s.source : null,
    serverInfo: s.serverInfo && typeof s.serverInfo.name === "string"
      ? { name: clip(s.serverInfo.name, MAX_NAME), version: clip(s.serverInfo.version, 64) }
      : null,
    transport: null,
    endpoint: null,
    tools: [],
  };
  var cfg = s.config;
  if (cfg && typeof cfg === "object") {
    out.transport = typeof cfg.type === "string" ? cfg.type : "stdio";
    // A stdio server's command line and arguments are never sent; a remote
    // server's address is its origin only.
    if (typeof cfg.url === "string") out.endpoint = safeOrigin(cfg.url) || null;
  }
  if (Array.isArray(s.tools)) {
    out.tools = s.tools.slice(0, MAX_TOOLS).map(shapeTool).filter(Boolean);
  }
  return out;
}

function shapeStatuses(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_LIST).map(shapeServer).filter(Boolean);
}

// A plugin's source as its kind only: a bare word the SDK reports (marketplace,
// local) is kept; a path or a URL becomes local or remote, never itself.
var SOURCE_WORD = /^[a-z][a-z0-9-]{0,31}$/;

function sourceKind(source) {
  if (typeof source !== "string" || !source) return null;
  if (SOURCE_WORD.test(source)) return source;
  if (/^[a-z][a-z0-9+.-]*:\/\/|^git@/i.test(source)) return "remote";
  if (/^(?:\/|\.{1,2}[\\/]|~|[A-Za-z]:[\\/])/.test(source)) return "local";
  return null;
}

function shapePlugins(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_LIST).filter(function (p) {
    return p && typeof p.name === "string";
  }).map(function (p) {
    return {
      name: clip(p.name, MAX_NAME),
      version: typeof p.version === "string" ? clip(p.version, 64) : null,
      source: sourceKind(p.source),
    };
  });
}

// A plugin that failed to load, as the session's init reports it. The plugin
// is "name@marketplace" and the message is display text.
function shapePluginErrors(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_LIST).filter(function (e) {
    return e && typeof e.plugin === "string";
  }).map(function (e) {
    return { plugin: clip(e.plugin, MAX_NAME), message: shown(e.message) };
  });
}

function shapeNames(list) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_LIST).filter(function (n) { return typeof n === "string" && n; })
    .map(function (n) { return clip(n, MAX_NAME); });
}

function nameArg(args) {
  var name = args && args.name;
  if (typeof name !== "string" || !name || name.length > MAX_NAME) throw new Error("A name is required.");
  return name;
}

// One row per control. sdk is the SDK Query method it calls (null: it needs no
// query); params names the handle method's positional arguments.
var METHODS = {
  mcpServerStatus: {
    sdk: "mcpServerStatus",
    params: [],
    run: function (q) {
      return q.mcpServerStatus().then(function (list) { return { servers: shapeStatuses(list) }; });
    },
  },
  reconnectMcpServer: {
    sdk: "reconnectMcpServer",
    params: ["name"],
    run: function (q, args) {
      return q.reconnectMcpServer(nameArg(args)).then(function () { return {}; });
    },
  },
  toggleMcpServer: {
    sdk: "toggleMcpServer",
    params: ["name", "enabled"],
    run: function (q, args) {
      var name = nameArg(args);
      if (typeof args.enabled !== "boolean") throw new Error("enabled must be true or false.");
      return q.toggleMcpServer(name, args.enabled).then(function () { return {}; });
    },
  },
  setMcpServers: {
    sdk: "setMcpServers",
    params: ["servers"],
    run: function (q, args) {
      var servers = args && args.servers;
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("servers must be an object.");
      return q.setMcpServers(servers).then(function (r) {
        var errors = {};
        var raw = r && r.errors && typeof r.errors === "object" ? r.errors : {};
        Object.keys(raw).forEach(function (k) { errors[clip(k, MAX_NAME)] = shown(raw[k]); });
        return { added: shapeNames(r && r.added), removed: shapeNames(r && r.removed), errors: errors };
      });
    },
  },
  reloadPlugins: {
    sdk: "reloadPlugins",
    params: [],
    run: function (q) {
      return q.reloadPlugins().then(function (r) {
        return {
          plugins: shapePlugins(r && r.plugins),
          errorCount: r && Number.isInteger(r.error_count) ? r.error_count : 0,
          servers: shapeStatuses(r && r.mcpServers),
        };
      });
    },
  },
  reloadOutputStyles: {
    sdk: "reloadOutputStyles",
    params: [],
    run: function (q) {
      return q.reloadOutputStyles().then(function (r) { return { available: shapeNames(r && r.available_output_styles) }; });
    },
  },
  outputStyles: {
    sdk: "initializationResult",
    params: [],
    run: function (q) {
      return q.initializationResult().then(function (r) {
        return {
          current: r && typeof r.output_style === "string" ? clip(r.output_style, MAX_NAME) : null,
          available: shapeNames(r && r.available_output_styles),
        };
      });
    },
  },
  // The session's own output style, through the flag layer: it changes this
  // session only and writes no settings file.
  setOutputStyle: {
    sdk: "applyFlagSettings",
    params: ["name"],
    run: function (q, args) {
      var name = nameArg(args);
      return q.applyFlagSettings({ outputStyle: name }).then(function () { return { current: name }; });
    },
  },
  readHooks: {
    sdk: null,
    params: ["cwd"],
    run: function (q, args, ctx) {
      return Promise.resolve(hooksRead.readHooks({ cwd: args && args.cwd, env: ctx && ctx.env }));
    },
  },
};

var METHOD_NAMES = Object.keys(METHODS);

function has(method) {
  return typeof method === "string" && Object.prototype.hasOwnProperty.call(METHODS, method);
}

/**
 * Runs one control on a live SDK Query.
 * @param {?object} query the SDK Query, or null when none is live
 * @param {string} method one of METHOD_NAMES
 * @param {object} args the method's named arguments
 * @param {{env: ?object}} [ctx]
 * @returns {Promise<object>} the shaped answer; rejects with a message fit to show
 */
function run(query, method, args, ctx) {
  if (!has(method)) return Promise.reject(new Error("Unknown runtime control."));
  var row = METHODS[method];
  if (row.sdk !== null) {
    if (!query) return Promise.reject(new Error("This session has no live Claude query."));
    if (typeof query[row.sdk] !== "function") {
      return Promise.reject(new Error("This Claude Code version cannot do that in a running session."));
    }
  }
  return new Promise(function (resolve) { resolve(row.run(query, args || {}, ctx || {})); });
}

/**
 * Defines every control as a method of a query handle. invoke(method, args)
 * is how the handle reaches the SDK Query: directly, or through the worker.
 */
function attachMethods(handle, invoke) {
  METHOD_NAMES.forEach(function (method) {
    var params = METHODS[method].params;
    handle[method] = function () {
      var args = {};
      for (var i = 0; i < params.length; i++) args[params[i]] = arguments[i];
      return invoke(method, args);
    };
  });
  return handle;
}

/**
 * The worker's side: answers a runtime_control request with its live query.
 * @param {{getQuery: function(): ?object, sendToDaemon: function(object)}} deps
 */
function createWorkerRuntimeHandler(deps) {
  return function handleRuntimeControl(msg) {
    return run(deps.getQuery(), msg.method, msg.args, { env: process.env }).then(function (result) {
      deps.sendToDaemon({ type: RESPONSE, requestId: msg.requestId, result: result });
    }, function (e) {
      deps.sendToDaemon({ type: RESPONSE, requestId: msg.requestId, error: redactText((e && e.message) ? e.message : String(e)) });
    });
  };
}

module.exports = {
  REQUEST: REQUEST,
  RESPONSE: RESPONSE,
  METHOD_NAMES: METHOD_NAMES,
  run: run,
  shapePlugins: shapePlugins,
  shapePluginErrors: shapePluginErrors,
  attachMethods: attachMethods,
  createWorkerRuntimeHandler: createWorkerRuntimeHandler,
};
