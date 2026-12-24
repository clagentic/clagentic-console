"use strict";

// project-rights.js - what one project does when a person's rights change.
// lib/rights.js answers; this acts, and only on a "no".

var mcpBridgeCredential = require("./mcp-bridge-credential");
var sessionReclaim = require("./session-reclaim");
var { dropWaiting, endLiveSession, recordEnd } = require("./session-end");
var { promptsFor } = require("./prompt-registry");
var { CANCEL } = require("./prompt-source");

var OWNER_LOST = "Clagentic: Console ended what was running in this session because its owner no longer has access to this project.";
var ACCOUNT_CHANGED = "Clagentic: Console ended what was running in this session because the Linux account of its owner changed.";
var RESUME_ENDED = "the owner of this session lost access to this project";

// A page that does not answer the close is cut off after this long.
var CLOSE_GRACE_MS = 2000;

// ctx: { slug, sm, tm, clients, osUsers, users, loop, userShell, scheduledInput,
//   importRefusal(ws), sendTo(ws, msg), disconnected(ws), stopWatches(ws), sendTermLists(),
//   sendSchedules() }
function createProjectRights(ctx) {
  var slug = ctx.slug;

  // Out of the project's clients and marked, so that no broadcast reaches it
  // and nothing it still sends is carried out.
  function takeOut(ws) {
    ws._clagenticEnded = true;
    ctx.clients.delete(ws);
  }

  function close(ws) {
    ctx.disconnected(ws);
    ws.close();
    var timer = setTimeout(function () { ws.terminate(); }, CLOSE_GRACE_MS);
    if (timer.unref) timer.unref();
    ws.once("close", function () { clearTimeout(timer); });
  }

  // The new record on a connection that stays judges its next message, and its
  // page is told what it may do now.
  function refresh(kept) {
    kept.ws._clagenticUser = kept.user;
    var permissions = ctx.users.getEffectivePermissions(kept.user, ctx.osUsers);
    if (!permissions.fileBrowser) ctx.stopWatches(kept.ws);
    ctx.sendTo(kept.ws, { type: "my_permissions", permissions: permissions, importRefusal: ctx.importRefusal(kept.ws) });
  }

  // What the session's person lost, or null. A session without a person, and
  // one whose person cannot be asked about, keeps what it has.
  function lossOf(ask, session) {
    var personId = session.ownerId || session.actingFor;
    if (!personId) return null;
    var answer = ask(personId, slug);
    if (answer.may === "no") return { notice: OWNER_LOST, accessLost: true, deleted: answer.why === "deleted" };
    if (answer.may === "yes" && ctx.osUsers && session.lastLinuxUser && answer.user && answer.user.linuxUser !== session.lastLinuxUser) {
      return { notice: ACCOUNT_CHANGED };
    }
    return null;
  }

  function isRunning(session) {
    return !!(session.isProcessing || session.queryInstance || session.worker)
      || promptsFor(ctx.sm).pendingCount(session) > 0
      || sessionReclaim.liveAgentLabels(session).length > 0;
  }

  function endSessions(ask) {
    ctx.sm.sessions.forEach(function (session) {
      var loss = lossOf(ask, session);
      if (!loss) return;
      // Somebody who may come back keeps the value: a loaded conversation keeps
      // the one it was first given. The server refuses it meanwhile.
      if (loss.deleted) mcpBridgeCredential.forget(session);
      // What waits for the session goes, so that nothing starts it again.
      dropWaiting(session);
      if (loss.accessLost && ctx.scheduledInput) ctx.scheduledInput.cancelResume(slug, session, RESUME_ENDED);
      // Told once: a turn that is still winding down is not ended twice.
      if (session.accessEnded || !isRunning(session)) return;
      session.accessEnded = true;
      endLiveSession({ session: session, sm: ctx.sm, slug: slug, source: CANCEL.SESSION_END, notice: loss.notice });
      recordEnd(ctx.sm, session, CANCEL.SESSION_END);
    });
  }

  function endTerminals(ask) {
    var closed = ctx.tm.closeWhere(function (terminal) {
      var answer = ask(terminal.ownerUserId, slug, "terminal");
      if (answer.may === "no") return true;
      return answer.may === "yes" && ctx.osUsers && !!terminal.linuxUser && !!answer.user && answer.user.linuxUser !== terminal.linuxUser;
    });
    if (closed) ctx.sendTermLists();
  }

  function endLoop(ask) {
    var state = ctx.loop.loopState;
    ctx.loop.dropQueued(function (personId) { return ask(personId, slug).may === "no"; });
    if (!state.active || state.stopping || !state.personId) return;
    if (ask(state.personId, slug, "scheduledTasks").may === "no") ctx.loop.stopForRights();
  }

  function endCommands(ask) {
    ctx.userShell.stopWhere(function (personId, session) {
      return !!lossOf(ask, session) || (!!personId && ask(personId, slug, "terminal").may === "no");
    });
  }

  // Both answer the second half of the work, run once every project has taken
  // its connections out.
  function cutRights(ask) {
    var gone = [];
    var kept = [];
    ctx.clients.forEach(function (ws) {
      if (!ws._clagenticUser) return;
      var answer = ask(ws._clagenticUser.id, slug);
      if (answer.may === "no") gone.push(ws);
      else if (answer.may === "yes" && answer.user) kept.push({ ws: ws, user: answer.user });
    });
    gone.forEach(takeOut);
    return function () {
      gone.forEach(close);
      kept.forEach(refresh);
      endSessions(ask);
      endCommands(ask);
      endTerminals(ask);
      endLoop(ask);
      ctx.sendSchedules();
    };
  }

  function cutUser(userId) {
    var gone = [];
    ctx.clients.forEach(function (ws) {
      if (ws._clagenticUser && ws._clagenticUser.id === userId) gone.push(ws);
    });
    gone.forEach(takeOut);
    return function () { gone.forEach(close); };
  }

  return { cutRights: cutRights, cutUser: cutUser };
}

module.exports = { createProjectRights: createProjectRights };
