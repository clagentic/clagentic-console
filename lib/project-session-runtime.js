"use strict";

// WS entry point for a live session's MCP servers and extensibility surfaces:
//   session_mcp_request            status, reconnect, toggle, add, remove
//   session_extensibility_request  state, reload_plugins, reload_output_styles,
//                                  select_output_style
// answered with session_mcp_state and session_extensibility_state.
//
// Every answer is the whole current picture, never a change to one the client
// holds, so a client that missed a refresh shows what one that saw it shows. A
// change is also sent to every client of the session; a read is sent to its
// asker only.
//
// Who may do what, in this order:
//   - reading or changing needs the session-read rule (lib/project-access.js
//     canReadSession); a user who fails it is answered with an error that names
//     nothing about the session and nothing is run;
//   - an agent without the capability (mcpRuntime, extensibility) is answered
//     "unsupported" and nothing is run or logged;
//   - changing a session's servers, plugins or output style is for its owner or
//     an administrator, since a server is a program the session then runs;
//   - the session needs a live query: these are controls of the running agent.
// None of them touches the running turn.

var sessionCapabilities = require("./session-capabilities");
var runtimeState = require("./session-runtime-state");
var { validateServer } = require("./session-mcp-config");
var { redactText } = require("./config-redact");

var MCP_STATE = "session_mcp_state";
var EXT_STATE = "session_extensibility_state";
var MAX_REQUEST_ID = 64;
var NO_QUERY = "This session has no live query. Send a message to start it, then try again.";

var MCP_ACTIONS = ["status", "reconnect", "toggle", "add", "remove"];
var EXT_ACTIONS = ["state", "reload_plugins", "reload_output_styles", "select_output_style"];
var MCP_READS = ["status"];
var EXT_READS = ["state"];

// An error from the agent can quote the configuration it failed on (an endpoint
// with a token in it), so what is sent on is redacted.
function messageOf(e) {
  return redactText((e && e.message) ? e.message : String(e));
}

/**
 * ctx fields: sm, sendTo, sendToSessionOthers, getSessionForWs, projectAccess, adapter, cwd
 */
function attachSessionRuntime(ctx) {
  var sm = ctx.sm;
  var sendTo = ctx.sendTo;
  var sendToSessionOthers = ctx.sendToSessionOthers;
  var getSessionForWs = ctx.getSessionForWs;
  var projectAccess = ctx.projectAccess;
  var adapterVendor = ctx.adapter ? ctx.adapter.vendor : null;
  var cwd = ctx.cwd;

  // Changes to one query's servers run one after another, each on the set the
  // one before it left.
  var chains = new WeakMap();

  function serial(query, fn) {
    var run = (chains.get(query) || Promise.resolve()).then(fn);
    chains.set(query, run.catch(function () {}));
    return run;
  }

  function readableSession(ws, msg) {
    var session = msg.sessionId === undefined || msg.sessionId === null
      ? getSessionForWs(ws)
      : (typeof msg.sessionId === "number" && sm.sessions ? sm.sessions.get(msg.sessionId) : null);
    if (!session || !projectAccess) return null;
    return projectAccess.canReadSession(ws && ws._clagenticUser, session, projectAccess.authOf(ws)) ? session : null;
  }

  // The session's owner or an administrator (the implicit owner of a
  // single-user install is one).
  function mayChange(ws, session) {
    var principal = projectAccess.principalFor(ws && ws._clagenticUser, projectAccess.authOf(ws));
    if (!principal) return false;
    if (principal.admin) return true;
    return !!session.ownerId && session.ownerId === principal.id;
  }

  function supports(session, capability) {
    var vendorId = sessionCapabilities.effectiveVendorId(sm, session, adapterVendor);
    return sessionCapabilities.capabilitiesFor(sm, vendorId)[capability] === true;
  }

  // msg, when given, is the request this answers: its requestId is echoed so the
  // client can tell the answer to its own request from a change someone else made.
  function reply(type, session, body, msg) {
    var out = Object.assign({ type: type, sessionId: session ? session.localId : null }, body);
    if (msg && typeof msg.requestId === "string" && msg.requestId.length <= MAX_REQUEST_ID) out.requestId = msg.requestId;
    return out;
  }

  function serversView(query, statuses) {
    var added = runtimeState.addedServers(query);
    return statuses.map(function (s) {
      return Object.assign({}, s, { sessionScoped: Object.prototype.hasOwnProperty.call(added, s.name) });
    });
  }

  async function mcpState(query, extra) {
    var read = await query.mcpServerStatus();
    return Object.assign({ servers: serversView(query, read.servers) }, extra || {});
  }

  async function mcpAdd(query, msg) {
    var checked = validateServer(msg.name, msg.config);
    if (checked.error) throw new Error(checked.error);
    var added = runtimeState.addedServers(query);
    if (Object.prototype.hasOwnProperty.call(added, msg.name)) {
      throw new Error("A server named " + msg.name + " was already added to this session. Remove it first.");
    }
    // A name a configured server already has is that server's, not ours to
    // replace: the CLI lets a payload that names it take it over.
    var existing = (await query.mcpServerStatus()).servers;
    if (existing.some(function (s) { return s.name === msg.name; })) {
      throw new Error("This session already has a server named " + msg.name + ".");
    }
    var next = Object.assign(Object.create(null), added);
    next[msg.name] = checked.config;
    var result = await query.setMcpServers(Object.assign({}, next));
    runtimeState.replaceAddedServers(query, next);
    return result;
  }

  async function mcpRemove(query, msg) {
    var added = runtimeState.addedServers(query);
    if (typeof msg.name !== "string" || !Object.prototype.hasOwnProperty.call(added, msg.name)) {
      throw new Error("That server was not added to this session here, so it is not removed here.");
    }
    var next = Object.assign(Object.create(null), added);
    delete next[msg.name];
    var result = await query.setMcpServers(Object.assign({}, next));
    runtimeState.replaceAddedServers(query, next);
    return result;
  }

  async function runMcp(query, msg) {
    if (msg.action === "reconnect") {
      await query.reconnectMcpServer(msg.name);
      return { notice: "Reconnected " + msg.name + "." };
    }
    if (msg.action === "toggle") {
      await query.toggleMcpServer(msg.name, msg.enabled);
      return { notice: (msg.enabled ? "Enabled " : "Disabled ") + msg.name + "." };
    }
    if (msg.action === "add") return { result: await mcpAdd(query, msg), notice: "Added " + msg.name + "." };
    if (msg.action === "remove") return { result: await mcpRemove(query, msg), notice: "Removed " + msg.name + "." };
    return {};
  }

  async function handleMcp(ws, session, msg) {
    var query = session.queryInstance;
    var asker = MCP_READS.indexOf(msg.action) !== -1;
    try {
      // The snapshot is read inside the queue, right after the change it
      // reports, so a later change is never followed by an older picture.
      var state = await serial(query, async function () {
        var extra = asker ? {} : await runMcp(query, msg);
        return mcpState(query, extra);
      });
      var out = reply(MCP_STATE, session, state, msg);
      if (asker) sendTo(ws, out);
      else sm.sendToSession(session, out);
    } catch (e) {
      // The list the client holds may now be stale (a control that failed after
      // part of its work). Every client of the session gets the refreshed list;
      // the asker gets it with the error.
      var fresh = null;
      try { fresh = (await serial(query, function () { return mcpState(query); })).servers; } catch (ignored) { fresh = null; }
      if (fresh && !asker && sendToSessionOthers) sendToSessionOthers(ws, session.localId, reply(MCP_STATE, session, { servers: fresh }));
      sendTo(ws, reply(MCP_STATE, session, fresh ? { error: messageOf(e), servers: fresh } : { error: messageOf(e) }, msg));
    }
  }

  // The names of the output styles, learned once from the session and then kept
  // by reloads.
  async function stylesOf(query, session) {
    var view = runtimeState.read(session);
    if (view.styles) return view;
    var got = await query.outputStyles();
    runtimeState.update(session, { styles: got.available, outputStyle: view.outputStyle || got.current });
    return runtimeState.read(session);
  }

  async function extState(query, session, extra) {
    var view = query ? await stylesOf(query, session) : runtimeState.read(session);
    var hooks = null;
    if (query) hooks = await query.readHooks(cwd);
    return Object.assign({
      live: !!query,
      plugins: view.plugins,
      pluginErrors: view.pluginErrors,
      outputStyle: view.outputStyle,
      styles: view.styles,
      hooks: hooks,
    }, extra || {});
  }

  async function runExt(query, session, msg) {
    if (msg.action === "reload_plugins") {
      var plugins = await query.reloadPlugins();
      runtimeState.update(session, { plugins: plugins.plugins });
      var extra = { notice: "Plugins reloaded." + (plugins.errorCount ? " " + plugins.errorCount + " failed to load." : "") };
      // The reload also settles the plugins' servers: tell the MCP panel.
      // The picture is read in the queue, not taken from the reload's answer,
      // so it cannot be older than a change made meanwhile.
      if (supports(session, "mcpRuntime")) {
        var current = await serial(query, function () { return mcpState(query); });
        sm.sendToSession(session, reply(MCP_STATE, session, current));
      }
      return extra;
    }
    if (msg.action === "reload_output_styles") {
      var styles = await query.reloadOutputStyles();
      runtimeState.update(session, { styles: styles.available });
      return { notice: "Output styles reloaded." };
    }
    if (msg.action === "select_output_style") {
      var known = (await stylesOf(query, session)).styles || [];
      if (typeof msg.name !== "string" || known.indexOf(msg.name) === -1) throw new Error("That output style is not available to this session.");
      await query.setOutputStyle(msg.name);
      runtimeState.update(session, { outputStyle: msg.name });
      return { notice: "This session now uses the " + msg.name + " output style." };
    }
    return {};
  }

  async function handleExt(ws, session, msg) {
    var query = session.queryInstance;
    var asker = EXT_READS.indexOf(msg.action) !== -1;
    try {
      var extra = asker ? {} : await runExt(query, session, msg);
      var out = reply(EXT_STATE, session, await extState(query, session, extra), msg);
      if (asker) sendTo(ws, out);
      else sm.sendToSession(session, out);
    } catch (e) {
      sendTo(ws, reply(EXT_STATE, session, { error: messageOf(e) }, msg));
    }
  }

  var ROUTES = {
    session_mcp_request: { state: MCP_STATE, capability: "mcpRuntime", probe: "mcpServerStatus", actions: MCP_ACTIONS, reads: MCP_READS, handle: handleMcp, needsQuery: true },
    session_extensibility_request: { state: EXT_STATE, capability: "extensibility", probe: "readHooks", actions: EXT_ACTIONS, reads: EXT_READS, handle: handleExt, needsQuery: false },
  };

  /** Returns true when msg was a session runtime message (handled). */
  function handleRuntimeMessage(ws, msg) {
    var route = Object.prototype.hasOwnProperty.call(ROUTES, msg.type) ? ROUTES[msg.type] : null;
    if (!route) return false;

    var session = readableSession(ws, msg);
    if (!session) {
      sendTo(ws, { type: route.state, sessionId: msg.sessionId === undefined ? null : msg.sessionId, error: "that session is not available to you" });
      return true;
    }
    // An agent that cannot is not an error: the client hides these panels and
    // sends nothing, and a stray request is answered without a trace.
    if (!supports(session, route.capability)) {
      sendTo(ws, reply(route.state, session, { unsupported: true }, msg));
      return true;
    }
    if (route.actions.indexOf(msg.action) === -1) {
      sendTo(ws, reply(route.state, session, { error: "Unknown request." }, msg));
      return true;
    }
    var changes = route.reads.indexOf(msg.action) === -1;
    if (changes && !mayChange(ws, session)) {
      sendTo(ws, reply(route.state, session, { error: "Only the session's owner or an administrator can change this." }, msg));
      return true;
    }
    var query = session.queryInstance;
    if (!query) {
      if (route.needsQuery || changes) {
        sendTo(ws, reply(route.state, session, { error: NO_QUERY }, msg));
      } else {
        // Reading what is known of a session whose query has ended.
        extStateOffline(ws, session, msg);
      }
      return true;
    }
    if (typeof query[route.probe] !== "function") {
      sendTo(ws, reply(route.state, session, { error: "This agent's session cannot do that." }, msg));
      return true;
    }
    route.handle(ws, session, msg);
    return true;
  }

  function extStateOffline(ws, session, msg) {
    extState(null, session).then(function (state) {
      sendTo(ws, reply(EXT_STATE, session, state, msg));
    });
  }

  return { handleRuntimeMessage: handleRuntimeMessage };
}

module.exports = { attachSessionRuntime: attachSessionRuntime };
