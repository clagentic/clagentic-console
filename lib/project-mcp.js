var crypto = require("crypto");
var mcpToolSchema = require("./mcp-tool-schema");
var { prepareTool } = require("./mcp-tool-input");

// MCP Bridge module: manages remote MCP servers reported by the Chrome Extension.
// Creates proxy MCP server objects that forward tool calls over WebSocket. A
// session is served the servers of its own person's browser (project-browser.js)
// and those of the host; a connection is shown the same of its person.
// Follows the attachXxx(ctx) pattern per MODULE_MAP.md.

function attachMcp(ctx) {
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var slug = ctx.slug;
  var getEnabledMcpServers = ctx.getEnabledMcpServers;
  var setEnabledMcpServers = ctx.setEnabledMcpServers;
  var browser = ctx.browser;
  var clients = ctx.clients || new Set();
  var localMcp = ctx.localMcp || null; // mcp-local instance for localhost clients
  var osUsers = !!ctx.osUsers;
  // Host servers Codex had here without a switch (mcp-codex-notice.js).
  var codexUnswitched = ctx.codexUnswitched || [];
  var say = ctx.say; // puts one line into a session's conversation

  // The tables here are keyed by names and ids a client reports, so they have
  // no prototype to answer for "constructor" or "__proto__".

  // Pending tool calls: { callId -> { resolve, reject, timer, ws } }
  // `ws` is the extension socket the call was sent to; only it may answer.
  var _pendingCalls = Object.create(null);

  var TOOL_TIMEOUT_MS = 30000;

  // Per session, the tools whose arguments could not be checked in time: the
  // bridge makes a session's proxies anew for every call.
  var _gaveUp = new WeakMap();

  // ---------- Message Handler ----------

  function handleMcpMessage(ws, msg) {
    if (msg.type === "mcp_servers_available") {
      handleServersAvailable(ws, msg);
      return true;
    }
    if (msg.type === "mcp_tool_result") {
      handleToolResult(ws, msg);
      return true;
    }
    if (msg.type === "mcp_tool_error") {
      handleToolError(ws, msg);
      return true;
    }
    if (msg.type === "mcp_toggle_server") {
      handleToggleServer(ws, msg);
      return true;
    }
    return false;
  }

  function handleServersAvailable(ws, msg) {
    var servers = Array.isArray(msg.servers) ? msg.servers : [];
    var available = Object.create(null);
    for (var i = 0; i < servers.length; i++) {
      var s = servers[i];
      if (!s || typeof s !== "object" || typeof s.name !== "string") continue;
      available[s.name] = {
        name: s.name,
        transport: s.transport || "stdio",
        tools: Array.isArray(s.tools) ? s.tools : [],
        enabled: s.enabled !== false,
      };
    }

    browser.reportServers(ws, available, msg.hostConnected);
    reportUnreadableRemote(ws, available);
  }

  // The call a result or error answers, if the socket that sent it is the
  // socket the call went to; otherwise null and the pending call is untouched.
  function takePendingCall(ws, callId) {
    if (typeof callId !== "string") return null;
    var pending = _pendingCalls[callId];
    if (!pending || pending.ws !== ws) return null;
    if (pending.timer) clearTimeout(pending.timer);
    delete _pendingCalls[callId];
    return pending;
  }

  function handleToolResult(ws, msg) {
    var pending = takePendingCall(ws, msg.callId);
    if (!pending) return;
    pending.resolve(msg.result || { content: [{ type: "text", text: "(empty result)" }] });
  }

  function handleToolError(ws, msg) {
    var pending = takePendingCall(ws, msg.callId);
    if (!pending) return;
    pending.reject(new Error(typeof msg.error === "string" && msg.error ? msg.error : "MCP tool call failed"));
  }

  function handleToggleServer(ws, msg) {
    var name = msg.name;
    if (typeof name !== "string" || !name) return;
    var enabled = !!msg.enabled;

    var list = getEnabledMcpServers() || [];
    var idx = list.indexOf(name);

    if (enabled && idx === -1) {
      list.push(name);
    } else if (!enabled && idx !== -1) {
      list.splice(idx, 1);
    }

    setEnabledMcpServers(list);
    reportUnreadableToEach();
    reportUnreadableLocal();
    broadcastMcpState();
  }

  // ---------- Proxy Server Builder ----------

  function offeredBy(report) {
    return (report && report.servers) || Object.create(null);
  }

  function loadLibraries() {
    var sdk;
    try {
      sdk = require("@anthropic-ai/claude-agent-sdk");
    } catch (e) {
      console.error("[mcp-bridge] Failed to load SDK:", e.message);
      return null;
    }
    if (!sdk.createSdkMcpServer || !sdk.tool) {
      console.error("[mcp-bridge] SDK missing createSdkMcpServer or tool helper");
      return null;
    }
    var z;
    try { z = require("zod").z; } catch (e) {
      try { z = require("zod"); } catch (e2) {
        console.error("[mcp-bridge] Failed to load zod:", e2.message);
        return null;
      }
    }
    return { createSdkMcpServer: sdk.createSdkMcpServer, tool: sdk.tool, z: z };
  }

  // The names mcp.json gives the host's servers.
  function hostNames() {
    var names = Object.create(null);
    (localMcp ? localMcp.getConfiguredNames() : []).forEach(function (name) { names[name] = true; });
    return names;
  }

  // The names that are the host's for an agent, and keep a browser's server
  // out: an agent that runs host servers itself has every switched-on one; the
  // others have those with a process as their tools are made.
  function hostServes(runsHost) {
    var serves = Object.create(null);
    if (runsHost) {
      var enabledList = getEnabledMcpServers() || [];
      Object.keys(hostNames()).forEach(function (name) { if (enabledList.indexOf(name) !== -1) serves[name] = true; });
    } else if (localMcp) {
      localMcp.getAvailableServers().forEach(function (s) { if (s.running) serves[s.name] = true; });
    }
    return serves;
  }

  // Noted as an agent starts: who serves each name it is given, "host",
  // "browser", or "standIn" for a browser's server under a host server's name.
  // A yes is for one of them (grant-keys.js), and a name that changed hands
  // since the start before is said in the conversation.
  function noteWhoServes(session, taken) {
    var offered = offeredBy(browser.forSession(session));
    var host = hostNames();
    var before = session.mcpServedBy || Object.create(null);
    var now = Object.assign(Object.create(null), before);
    (getEnabledMcpServers() || []).forEach(function (name) {
      if (taken[name]) now[name] = "host";
      else if (offered[name] && offered[name].enabled) now[name] = host[name] ? "standIn" : "browser";
      else return;
      if (before[name] && (before[name] === "host") !== (now[name] === "host") && say) {
        say(session, "The tool server " + name + " is now served by " + (now[name] === "host" ? "the console host's server." : "your browser's server."));
      }
    });
    session.mcpServedBy = now;
  }

  function enabledRemote(available, taken) {
    var enabledList = getEnabledMcpServers() || [];
    return Object.keys(available).filter(function (name) {
      return !taken[name] && available[name].enabled && enabledList.indexOf(name) !== -1;
    });
  }

  function readyLocal() {
    if (!localMcp || !localMcp.isReady()) return [];
    var enabledList = getEnabledMcpServers() || [];
    return localMcp.getAvailableServers().filter(function (ls) {
      return ls.ready && enabledList.indexOf(ls.name) !== -1;
    });
  }

  // The proxy servers of one session, made when asked for, so their handlers
  // know which session is calling. how.start: an agent is starting with them.
  // how.runsHost: the agent runs the host's servers itself and gets none here.
  function buildProxyServers(session, how) {
    var servers = Object.create(null);
    var libs = loadLibraries();
    if (!libs) return servers;
    var runsHost = !!(how && how.runsHost);
    var taken = hostServes(runsHost);
    if (how && how.start) noteWhoServes(session, taken);
    var gaveUp = _gaveUp.get(session) || new WeakSet();
    _gaveUp.set(session, gaveUp);

    function add(serverName, defs, handlerFor) {
      var tools = [];
      for (var ti = 0; ti < defs.length; ti++) {
        var def = defs[ti];
        var prepared;
        try {
          prepared = prepareTool(libs.z, def.inputSchema, handlerFor(serverName, def.name), gaveUp);
        } catch (e) {
          continue; // reported when the server was offered (reportUnreadable)
        }
        tools.push(libs.tool(def.name, def.description || def.name, prepared.inputSchema, prepared.handler));
      }
      if (tools.length > 0) {
        servers[serverName] = libs.createSdkMcpServer({ name: serverName, version: "1.0.0", tools: tools });
      }
    }

    // --- Remote servers (via Extension) ---
    var available = offeredBy(browser.forSession(session));
    enabledRemote(available, taken).forEach(function (name) {
      add(name, available[name].tools, function (serverName, toolName) {
        return createToolHandler(session, serverName, toolName);
      });
    });

    // --- Local servers (direct process, localhost only) ---
    (runsHost ? [] : readyLocal()).forEach(function (ls) {
      add(ls.name, ls.tools, createLocalToolHandler);
    });

    return servers;
  }

  // A tool whose JSON input schema cannot be read is left out and reported
  // (never registered with a looser schema than it declared).
  function reportUnreadable(serverName, defs, onSkipped) {
    var libs = loadLibraries();
    if (!libs) return;
    for (var i = 0; i < defs.length; i++) {
      try {
        prepareTool(libs.z, defs[i].inputSchema, function () {});
      } catch (e) {
        mcpToolSchema.reportSkippedTool(serverName, defs[i].name, (e && e.message) || String(e), onSkipped);
      }
    }
  }

  // Told to the connections of the person who offered the server.
  function reportUnreadableRemote(ws, available) {
    var person = browser.personOfConnection(ws);
    enabledRemote(available, hostServes(false)).forEach(function (name) {
      reportUnreadable(name, available[name].tools, function (diagnostic) {
        clients.forEach(function (c) {
          if (browser.personOfConnection(c) === person) sendTo(c, diagnostic);
        });
      });
    });
  }

  // The enabled servers are the project's, so a toggle looks at what every
  // connected person's browser offers.
  function reportUnreadableToEach() {
    var looked = new Set();
    clients.forEach(function (c) {
      var person = browser.personOfConnection(c);
      if (looked.has(person)) return;
      looked.add(person);
      reportUnreadableRemote(c, offeredBy(browser.forConnection(c)));
    });
  }

  function reportUnreadableLocal() {
    readyLocal().forEach(function (ls) { reportUnreadable(ls.name, ls.tools, send); });
  }

  // A session keeps the tools it was made with, so each call asks the switch as
  // it is now. Returns the refusal, or null.
  function switchedOff(serverName) {
    if ((getEnabledMcpServers() || []).indexOf(serverName) !== -1) return null;
    return new Error("The MCP server was switched off for this project: " + serverName);
  }

  function createLocalToolHandler(serverName, toolName) {
    return function (args) {
      var refusal = switchedOff(serverName);
      if (refusal) return Promise.reject(refusal);
      return localMcp.callTool(serverName, toolName, args);
    };
  }

  function createToolHandler(session, serverName, toolName) {
    return function (args) {
      return new Promise(function (resolve, reject) {
        var refusal = switchedOff(serverName);
        if (refusal) {
          reject(refusal);
          return;
        }
        var report = browser.forSession(session);
        if (!report) {
          reject(new Error("Browser extension not connected. Cannot reach MCP server: " + serverName));
          return;
        }
        if (!report.servers[serverName]) {
          reject(new Error("The connected browser does not offer the MCP server: " + serverName));
          return;
        }
        var extWs = report.ws;

        var callId = "mc_" + Date.now() + "_" + crypto.randomUUID().slice(0, 8);

        var timer = setTimeout(function () {
          console.log("[mcp-bridge] Tool call TIMEOUT: " + callId + " server=" + serverName + " tool=" + toolName);
          delete _pendingCalls[callId];
          reject(new Error("MCP tool call timed out after " + (TOOL_TIMEOUT_MS / 1000) + "s"));
        }, TOOL_TIMEOUT_MS);

        _pendingCalls[callId] = { resolve: resolve, reject: reject, timer: timer, ws: extWs };

        console.log("[mcp-bridge] Sending tool call: " + callId + " server=" + serverName + " tool=" + toolName);
        sendTo(extWs, {
          type: "mcp_tool_call",
          callId: callId,
          server: serverName,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        });
      });
    };
  }

  // ---------- State Broadcasting ----------

  function broadcastMcpState() {
    var host = hostNames(); // mcp.json is read once for all pages
    clients.forEach(function (ws) { sendTo(ws, buildMcpState(ws, host)); });
  }

  function sendConnectionState(ws) {
    sendTo(ws, buildMcpState(ws));
  }

  // The host servers the panel lists: every one mcp.json names, started or
  // not, and one that still runs.
  function hostRows(host) {
    var known = Object.create(null);
    Object.keys(host).forEach(function (name) { known[name] = { name: name }; });
    (localMcp ? localMcp.getAvailableServers() : []).forEach(function (s) {
      if (s.running || host[s.name]) known[s.name] = s;
    });
    return Object.values(known);
  }

  function buildMcpState(ws, hostRead) {
    var enabledList = getEnabledMcpServers() || [];
    var servers = [];
    var host = hostRead || hostNames();
    var report = browser.forConnection(ws);
    var available = offeredBy(report);

    // Remote servers (from Extension)
    var names = Object.keys(available);
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var info = available[name];
      if (host[name]) continue;
      servers.push({
        name: name,
        transport: info.transport,
        toolCount: (info.tools || []).length,
        extensionEnabled: info.enabled,
        projectEnabled: enabledList.indexOf(name) !== -1,
        source: "remote",
      });
    }

    // Local servers
    var localServers = hostRows(host);
    for (var j = 0; j < localServers.length; j++) {
      var ls = localServers[j];
      servers.push({
        name: ls.name,
        transport: ls.transport || "stdio",
        toolCount: ls.toolCount || 0,
        extensionEnabled: true,
        projectEnabled: enabledList.indexOf(ls.name) !== -1,
        source: "local",
        browserServerLeftOut: !!(available[ls.name] && available[ls.name].enabled),
        // Why Claude gets the browser's server instead, when it does.
        hostDown: ls.running ? undefined : (localMcp.isReady() ? "not running" : "not started"),
      });
    }

    return {
      type: "mcp_servers_state",
      servers: servers,
      hostServersNotOffered: osUsers,
      codexUnswitched: codexUnswitched.filter(function (name) {
        return host[name] && enabledList.indexOf(name) === -1;
      }),
      hostConnected: !!(report && report.hostConnected) || !!(localMcp && localMcp.isReady()),
      extensionId: (report && report.extensionId) || null,
    };
  }

  // ---------- Public API ----------

  // Rejects the calls waiting on a connection that closed, and only those.
  function handleDisconnect(ws) {
    Object.keys(_pendingCalls).forEach(function (callId) {
      var pending = _pendingCalls[callId];
      if (pending.ws !== ws) return;
      if (pending.timer) clearTimeout(pending.timer);
      delete _pendingCalls[callId];
      pending.reject(new Error("MCP bridge disconnected"));
    });
  }

  function rebuildAndBroadcast() {
    reportUnreadableLocal();
    broadcastMcpState();
  }

  return {
    handleMcpMessage: handleMcpMessage,
    getMcpServers: buildProxyServers,
    sendConnectionState: sendConnectionState,
    broadcastState: broadcastMcpState,
    handleDisconnect: handleDisconnect,
    rebuildAndBroadcast: rebuildAndBroadcast,
  };
}

module.exports = { attachMcp: attachMcp };
