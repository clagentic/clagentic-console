"use strict";

// session-takeover.js - how a session without an owner gets one on a console
// with several people. Its work runs as its owner, so nobody becomes that by
// looking at it or by writing into it: a message into it is held back and the
// page is told what taking it over would mean. The person then takes it over
// with a message of its own, and only while no turn runs in it.

var backgroundTasks = require("./session-background-tasks");
var { getCodexConfig } = require("./codex-defaults");
var { codexSessionField } = require("./codex-values");
var { tighter } = require("./yoke/codex-access");
var { composeSettings } = require("./session-settings-file");
var { lessApproving } = require("./permission-mode-policy");

var CODEX_NAMES = { "read-only": "Read Only", "workspace-write": "Workspace", "on-request": "Ask", untrusted: "Untrusted", never: "Auto" };

// Whether writing into `session` asks first. `severalPeople` is
// project-browser.js's test; a caller without it serves one person.
function needsOwner(session, severalPeople) {
  return !session.ownerId && !!severalPeople && severalPeople();
}

// A session without an owner that holds nothing is one the console made for
// itself. With several people nobody is put into it: writing there would ask
// them to take over an empty session.
function isNobodysBlank(session, severalPeople) {
  if (!needsOwner(session, severalPeople)) return false;
  return session._historyLoaded === false ? !session.cliSessionId : (session._historyBaseIndex || 0) + session.history.length === 0;
}

var NOT_AVAILABLE = "This session is not available.";

// A turn the agent starts itself sets no isProcessing, only streamTurnOpen.
function turnRuns(session) {
  return !!(session.isProcessing || session.streamTurnOpen);
}

// Commands, monitors and workflows can run on between turns; they end with the
// query that taking over ends.
function hasBackgroundWork(session) {
  return backgroundTasks.count(session) > 0;
}

// The armed inputs the person was told of are still the armed ones.
function sameInputs(told, armed) {
  if (!Array.isArray(told) || told.length !== armed.length) return false;
  return armed.every(function (input) { return told.indexOf(input.id) !== -1; });
}

/**
 * deps: {
 *   slug, osUsers, sm, sdk, clients, sendTo,
 *   severalPeople: fn()               (project-browser.js)
 *   scheduledInput                    the scheduled-input service, or null
 *   getSessionForWs: fn(ws)           the session on screen, if the person may read it
 *   canViewSession: fn(ws, session)
 * }
 */
function createSessionTakeover(deps) {
  var sm = deps.sm;

  function armed(session) {
    return deps.scheduledInput ? deps.scheduledInput.armedForSession(deps.slug, session) : [];
  }

  // What somebody else allowed or chose does not go on to hold for the new
  // owner: what a loop set for itself, "Allow for session", and a mode or a Codex
  // access looser than a new session's. Answers what was tightened.
  function dropChoices(session) {
    if (session.loop && session.loop.active && session.loop.role !== "crafting") session.loop = Object.assign({}, session.loop, { active: false });
    ["_loopPermissionMode", "loopSettings", "acceptEditsAfterStart", "onQueryComplete", "singleTurn", "reportedMode", "askedModes"].forEach(function (name) { delete session[name]; });
    session.allowedTools = Object.create(null);
    session.choiceEpoch = (session.choiceEpoch || 0) + 1; // an unanswered choice now ends in silence
    session.permissionMode = lessApproving(session.permissionMode, sm._savedDefaultMode);
    var own = getCodexConfig(session, sm);
    var fresh = getCodexConfig(null, sm);
    var told = [];
    [["sandbox", "sandbox"], ["approval", "approval policy"]].forEach(function (setting) {
      var key = setting[0];
      var held = session[codexSessionField(key)] = tighter(key, own[key], fresh[key]);
      if (held !== own[key]) told.push("The Codex " + setting[1] + " is now " + (CODEX_NAMES[held] || held) + ".");
    });
    return (session.vendor || sm.defaultVendor) === "codex" ? told.join(" ") : "";
  }

  // The question. It names what is scheduled into the session, because that
  // runs as the new owner too, and says whether taking over ends anything.
  function ask(ws, session, sendId) {
    var file = session.settingsFile;
    // Read the way a launch reads it, only to tell whether it allows anything.
    var rules = file ? (composeSettings(file, { probe: true }).settings || {}).permissions : null;
    deps.sendTo(ws, {
      type: "session_unowned",
      localId: session.localId,
      sendId: sendId,
      processing: turnRuns(session),
      // The session's stop reaches only a turn that set isProcessing.
      stoppable: !!session.isProcessing,
      background: hasBackgroundWork(session),
      account: !!deps.osUsers,
      scheduled: armed(session),
      settingsFile: file || null,
      allowRules: !!(rules && rules.allow && rules.allow.length),
    });
  }

  function refuse(ws, localId, text) {
    deps.sendTo(ws, { type: "session_takeover_refused", localId: localId, text: text });
  }

  function tellOwned(ws, session, tightened) {
    var userId = ws._clagenticUser && ws._clagenticUser.id;
    // Who may fork it changes with the owner, so each page is told anew.
    var forkRefusal = sm.forkRefusal(session, ws._clagenticUser);
    var said = { type: "session_has_owner", localId: session.localId, mine: session.ownerId === userId, forkRefusal: forkRefusal, readable: deps.canViewSession(ws, session) ? undefined : false };
    if (tightened) said.tightened = tightened;
    deps.sendTo(ws, said);
  }

  // Tells the writer, and any other page that has the session on screen, that
  // it has an owner now, when it got one by being written into.
  function tellClaimed(ws, session) {
    tellOwned(ws, session);
    Array.from(deps.clients).forEach(function (c) {
      if (c !== ws && c._clagenticActiveSession === session.localId && deps.canViewSession(c, session)) tellOwned(c, session);
    });
  }

  // Makes the session on screen the person's. Checked and set without a wait
  // in between, so of two who ask only the first gets it.
  function take(ws, msg) {
    var user = ws._clagenticUser;
    var session = deps.getSessionForWs(ws);
    if (!user || !session || session.localId !== msg.localId || !deps.canViewSession(ws, session)) {
      return refuse(ws, msg.localId, NOT_AVAILABLE);
    }
    if (session.ownerId) return tellOwned(ws, session);
    var untold = hasBackgroundWork(session) && msg.background !== true;
    if (turnRuns(session) || untold || !sameInputs(msg.scheduled, armed(session))) return ask(ws, session);
    var blocked = deps.sdk.turnRefusal({ ownerId: user.id });
    if (blocked) return refuse(ws, session.localId, "Clagentic: Console did not make this session yours. " + blocked.text);

    // Who may read it changes with the owner: whoever could is told.
    var readers = Array.from(deps.clients).filter(function (c) { return deps.canViewSession(c, session); });
    if (readers.indexOf(ws) === -1) readers.push(ws);
    // Saving rewrites the file from what is in memory.
    sm.loadSessionHistory(session);
    var tightened = dropChoices(session);
    var saved = sm.setSessionOwner(session.localId, user.id);
    if (saved.error) return refuse(ws, session.localId, NOT_AVAILABLE);
    // An agent left waiting between turns was started for nobody: without this
    // person's account, browser and tool servers. The next turn starts another.
    if (session.queryInstance) deps.sdk.releaseQuery(session, "session taken over");
    readers.forEach(function (c) {
      tellOwned(c, session, c === ws ? tightened : "");
      // Somebody else who has it on screen reads it no longer and is taken off it.
      if (c._clagenticActiveSession === session.localId) deps.getSessionForWs(c);
    });
    sm.sendToSession(session, sm.sessionConfigState(session));
    sm.sendToSession(session, Object.assign({ type: "codex_config" }, getCodexConfig(session, sm)));
    sm.broadcastSessionList();
  }

  function handle(ws, msg) {
    if (msg.type !== "take_over_session") return false;
    take(ws, msg);
    return true;
  }

  // Asked before anything is done with a message. True when it was held back.
  // A page marks what it sends only to be asked about (askFirst): that is
  // answered and never carried out, also when somebody took the session over
  // in the meantime.
  function holdsBack(ws, session, msg) {
    if (msg.askFirst === true && session.ownerId) tellOwned(ws, session);
    else if (msg.askFirst === true || needsOwner(session, deps.severalPeople)) ask(ws, session, msg.sendId);
    else return false;
    return true;
  }

  return { handle: handle, holdsBack: holdsBack, tellClaimed: tellClaimed };
}

module.exports = { needsOwner: needsOwner, isNobodysBlank: isNobodysBlank, createSessionTakeover: createSessionTakeover };
