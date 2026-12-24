var agentsModule = require("./agents");
var agentsFavorites = require("./agents-favorites");
var personFiles = require("./person-files");
var { logSwallowed } = require("./log-swallowed");

// Kick off SDK agent discovery in the background at module load.
// Errors are swallowed inside refresh(); the cache starts empty and fills
// when the SDK subprocess completes initialization (~9s on this box).
//
// lr-795882: skipped under `node --test` (NODE_TEST_CONTEXT is set natively
// by the test runner itself — not a project-invented flag). This module is
// required, directly or transitively via lib/project.js, by ~18 test files;
// none of them exercise agent discovery, so this was spawning a real
// @anthropic-ai/claude-agent-sdk subprocess purely as an unrequested
// module-load side effect on every full suite run. refresh()'s SDK session
// is aborted in a finally block (lib/agents.js) but the underlying process
// exit is deferred by the SDK's own internal debounce, so the spawned
// subprocess could still be alive — holding the event loop open — well
// after the module that triggered it finished loading. This was the root
// cause package.json's --test-force-exit was added to paper over (see
// 5c17b6d) and was never actually fixed, only masked. Tests that need real
// agent discovery call agentsModule.refresh() themselves explicitly.
if (!process.env.NODE_TEST_CONTEXT) {
  agentsModule.refresh().catch(function (e) {
    console.error("[project-sessions] initial agent refresh failed:", e && e.message ? e.message : e);
  });
  // The vendor's own built-in helpers feed the vendor catalog (lib/vendor-catalog.js).
  agentsModule.refreshBuiltinHelpers(require("./vendor-catalog").defaultCatalog).catch(function (e) {
    console.error("[project-sessions] built-in helper discovery failed:", e && e.message ? e.message : e);
  });
}

/**
 * Attach the agent picker handlers: the discovered agent catalog with the
 * user's favorites and recents, project-local agents, and the agent bound to
 * a session.
 *
 * ctx fields:
 *   cwd, sm, send, sendTo, usersModule, osUsers
 */
function attachAgents(ctx) {
  var cwd = ctx.cwd;
  var sm = ctx.sm;
  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var usersModule = ctx.usersModule;

  function handleAgentsMessage(ws, msg) {
    // lr-7db0 — agent picker support.
    //
    // list_agents returns the discovered Claude agent catalog plus the user's
    // favorites and recents (Clay-side state in ~/.clay/agents/chattable.json).
    // Hidden client-side when active project is a Mate; we still answer here
    // because the daemon shouldn't make UX decisions that the client already
    // owns. UI gates the surface; daemon stays a data plane.
    //
    // Background refresh: respond immediately with the cached list, then kick
    // off a refresh(). If the catalog changes, re-send to this client only.
    // Cost is paid exactly when the user opens the agent picker — not on a timer.
    if (msg.type === "list_agents") {
      var favorites = [];
      var recents = [];
      try { favorites = agentsFavorites.listFavorites(); recents = agentsFavorites.listRecents(); }
      catch (e) { logSwallowed("project-sessions", "favorites read (best-effort)", e); }
      var cachedAgents = agentsModule.getAll();
      sendTo(ws, {
        type: "agents_list",
        agents: cachedAgents,
        favorites: favorites,
        recents: recents,
      });
      // Refresh in background; re-send only if the catalog changed.
      var cachedJson = JSON.stringify(cachedAgents);
      agentsModule.refresh().then(function () {
        var freshAgents = agentsModule.getAll();
        if (JSON.stringify(freshAgents) === cachedJson) return;
        var favFresh = [];
        var recFresh = [];
        try { favFresh = agentsFavorites.listFavorites(); recFresh = agentsFavorites.listRecents(); }
        catch (e) { logSwallowed("project-sessions", "favorites refresh read (best-effort)", e); }
        sendTo(ws, { type: "agents_list", agents: freshAgents, favorites: favFresh, recents: recFresh });
      }).catch(function (e) {
        console.error("[project-sessions] background agent refresh failed:", e && e.message ? e.message : e);
      });
      return true;
    }

    // refresh_agents — explicit on-demand refresh triggered from the settings UI.
    // Re-runs SDK discovery, then broadcasts the updated catalog to ALL connected
    // clients. Responds immediately with ok:true (async broadcast follows).
    if (msg.type === "refresh_agents") {
      sendTo(ws, { type: "refresh_agents_result", ok: true });
      agentsModule.refresh().then(function () {
        var freshAgents = agentsModule.getAll();
        var favFresh = [];
        var recFresh = [];
        try { favFresh = agentsFavorites.listFavorites(); recFresh = agentsFavorites.listRecents(); }
        catch (e) { logSwallowed("project-sessions", "favorites refresh read (best-effort)", e); }
        send({ type: "agents_list", agents: freshAgents, favorites: favFresh, recents: recFresh });
        send({ type: "toast", level: "info", message: "Agent catalog refreshed — " + freshAgents.length + " agent" + (freshAgents.length === 1 ? "" : "s") + " found." });
      }).catch(function (e) {
        console.error("[project-sessions] refresh_agents failed:", e && e.message ? e.message : e);
        send({ type: "toast", level: "error", message: "Agent catalog refresh failed." });
      });
      return true;
    }

    // lr-c1a2 — get_agents returns agents installed in the project's
    // .claude/agents/ directory (not the SDK global catalog). Used by the
    // @ mention dropdown in the session input to offer project-local agents.
    if (msg.type === "get_agents") {
      var failed = function (e) { console.error("[project-sessions] get_agents failed:", e && e.message ? e.message : e); };
      var list = function (agents) { sendTo(ws, { type: "project_agents_list", agents: agents }); };
      // In os-users mode the files are read as whoever asks.
      if (ctx.osUsers) {
        var person = personFiles.personFor(ws._clagenticUser && ws._clagenticUser.linuxUser);
        agentsModule.readProjectAgentsAs(person, cwd).then(list).catch(failed);
        return true;
      }
      var projectAgents = [];
      try { projectAgents = agentsModule.readProjectAgents(cwd); }
      catch (e) { failed(e); }
      list(projectAgents);
      return true;
    }

    // toggle_agent_favorite flips an agent's membership in chattable.json.
    // Required field: name.
    if (msg.type === "toggle_agent_favorite") {
      if (!msg.name) return true;
      var entry = { name: msg.name };
      var nowFav;
      try { nowFav = agentsFavorites.toggleFavorite(entry); }
      catch (e) {
        console.error("[project-sessions] toggle_agent_favorite failed:", e.message);
        return true;
      }
      // Re-broadcast updated catalog to the requesting client. Other clients
      // pull on demand; favorites is per-machine state, not multi-user shared.
      sendTo(ws, {
        type: "agents_list",
        agents: agentsModule.getAll(),
        favorites: agentsFavorites.listFavorites(),
        recents: agentsFavorites.listRecents(),
      });
      sendTo(ws, { type: "agent_favorite_toggled", name: msg.name, favorite: nowFav });
      return true;
    }

    // set_session_agent attaches/detaches a named agent on an existing session.
    // Pass agentName="" (or null) to clear. Takes effect on the next turn —
    // the SDK reads queryOpts at createQuery time, so a session that's mid-turn
    // keeps its current identity for that turn.
    if (msg.type === "set_session_agent") {
      if (typeof msg.sessionId !== "number") return true;
      var agentTarget = sm.sessions.get(msg.sessionId);
      if (!agentTarget) return true;
      if (ws._clagenticUser) {
        if (!usersModule.canAccessSession(ws._clagenticUser.id, agentTarget, { visibility: "public" })) return true;
      }
      var nextAgent = (msg.agentName && typeof msg.agentName === "string") ? msg.agentName : null;
      agentTarget.agentName = nextAgent;
      sm.saveSessionFile(agentTarget);
      if (nextAgent) {
        try { agentsFavorites.touchRecent({ name: nextAgent }); }
        catch (e) { logSwallowed("project-sessions", "recent agent touch (best-effort)", e); }
      }
      sm.broadcastSessionList();
      return true;
    }

    return false;
  }

  return { handleAgentsMessage: handleAgentsMessage };
}

module.exports = { attachAgents: attachAgents };
