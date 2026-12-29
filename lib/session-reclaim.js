"use strict";

// Shared bookkeeping for ending a session that still has live background
// agents (Task dispatches). Two paths end such a session without the operator
// asking: the idle reaper (lib/sdk-bridge.js) and memory shedding
// (lib/memory-shed.js). Neither may do it silently, so both announce through
// announceLiveAgentReclaim: the agents are named, the session is marked as
// expected to resume, the transcript records it and the activity feed carries it
// to everyone who may see the session.

var backgroundTasks = require("./session-background-tasks");
var activityFeed = require("./activity-feed");
var promptLabel = require("./prompt-label");

var LABEL_MAX = 80;
var FALLBACK_LABEL = promptLabel.UNKNOWN_AGENT;
var AGENT_KINDS_MAX = 256;

function labelTable(session) {
  if (!session.taskLabels) session.taskLabels = Object.create(null);
  return session.taskLabels;
}

// A Task's description or subagent type comes from the model, so it is bound
// and reduced to one line before it is shown to the operator.
function cleanLabel(raw) {
  if (typeof raw !== "string") return FALLBACK_LABEL;
  var one = raw.replace(/\s+/g, " ").trim();
  if (!one) return FALLBACK_LABEL;
  return one.length > LABEL_MAX ? one.slice(0, LABEL_MAX - 3) + "..." : one;
}

/** Remember how to name a Task for the operator. */
function noteTaskLabel(session, taskId, input) {
  if (typeof taskId !== "string" || !taskId) return;
  var src = input && typeof input === "object" ? input : {};
  // Bounds the table: a Task that left tracking via a settled prompt has no
  // other forget event.
  pruneTaskLabels(session);
  labelTable(session)[taskId] = cleanLabel(src.description || src.subagent_type);
}

/**
 * Drop the label of every Task the session no longer tracks. A label lives
 * exactly as long as its Task: a Task that completed while its sub-agent's
 * prompt is still open stays tracked, and a reclaim must still name it. The
 * prompt registry decides when a Task leaves tracking, so this follows its
 * answer instead of guessing at the end event.
 */
function pruneTaskLabels(session) {
  if (!session) return;
  var tracked = session.activeTaskToolIds || {};
  var marks = session.backgroundTaskIds;
  if (marks) {
    Object.keys(marks).forEach(function (id) {
      if (!Object.prototype.hasOwnProperty.call(tracked, id) || !tracked[id]) delete marks[id];
    });
  }
  var table = session.taskLabels;
  if (!table) return;
  Object.keys(table).forEach(function (id) {
    if (!Object.prototype.hasOwnProperty.call(tracked, id) || !tracked[id]) delete table[id];
  });
}

function labelOf(session, taskId) {
  var table = session.taskLabels;
  return (table && Object.prototype.hasOwnProperty.call(table, taskId) && table[taskId]) || FALLBACK_LABEL;
}

/**
 * Every Task the session still tracks, as [{id, label}]. The one reader of
 * session.activeTaskToolIds for operator-facing lists: the reclaim announcer
 * and the build-update offer both go through it.
 */
function liveAgentTasks(session) {
  var tasks = session && session.activeTaskToolIds;
  if (!tasks) return [];
  return Object.keys(tasks).filter(function (id) { return tasks[id]; }).map(function (id) {
    return { id: id, label: cleanLabel(labelOf(session, id)) };
  });
}

/** Record that a tracked Task was acknowledged as launched in the background. */
function noteBackgroundLaunch(session, taskId) {
  if (typeof taskId !== "string" || !taskId) return;
  if (!session.backgroundTaskIds) session.backgroundTaskIds = Object.create(null);
  session.backgroundTaskIds[taskId] = true;
}

/** Operator-facing names of every Task the session still tracks. */
function liveAgentLabels(session) {
  return liveAgentTasks(session).map(function (t) { return t.label; });
}

/**
 * Remember the kind the SDK reports for an agent id (the task_id of its task
 * events) and, where a task event names it, the task. Never fed from a launch
 * call's input, which the agent wrote.
 */
function noteAgentKind(session, agentId, subagentType, task) {
  var kind = promptLabel.oneLine(subagentType);
  if (typeof agentId !== "string" || !agentId || !kind) return;
  var table = session.agentKinds || (session.agentKinds = new Map());
  var known = table.get(agentId);
  table.delete(agentId);
  table.set(agentId, { kind: kind, task: promptLabel.oneLine(task) || (known ? known.task : "") });
  if (table.size > AGENT_KINDS_MAX) table.delete(table.keys().next().value);
}

// The Task tool call whose sub-agent has this id, or null.
function toolOfAgent(session, agentId) {
  var map = session.taskIdMap || {};
  return Object.keys(map).find(function (toolId) { return map[toolId] === agentId; }) || null;
}

/**
 * Which background agent asks: { kind, task }, or null when the ask is the
 * session's own. An ask that names its agent is answered for that agent alone,
 * never for another; one without (an older CLI) goes by the Task that owns the
 * tool call.
 */
function askerOf(session, prompts, ask) {
  var owner = ask.agentId ? toolOfAgent(session, ask.agentId) : prompts.ownerTaskOfTool(session, ask.toolUseId);
  var agentId = ask.agentId || (owner && session.taskIdMap && session.taskIdMap[owner]);
  if (!agentId && !owner) return null;
  var known = session.agentKinds && session.agentKinds.get(agentId);
  var task = (known && known.task) || (owner ? labelOf(session, owner) : "");
  return { kind: known ? known.kind : FALLBACK_LABEL, task: task === FALLBACK_LABEL ? "" : task };
}

function describeAgents(labels) {
  return labels.length === 1
    ? 'background agent "' + labels[0] + '"'
    : labels.length + " background agents (" + labels.map(function (l) { return '"' + l + '"'; }).join(", ") + ")";
}

function describeTasks(tasks) {
  return tasks.length === 1
    ? 'background task "' + tasks[0] + '"'
    : tasks.length + " background tasks (" + tasks.map(function (l) { return '"' + l + '"'; }).join(", ") + ")";
}

// A foreground query has no Task label. It rides in the same label list under
// this marker so it survives the session file and the restart notice with no
// second persisted field.
var FOREGROUND_QUERY_LABEL = "foreground query";

// tasks: live non-agent background tasks (Bash and the like), named after the agents.
function reclaimMessage(cause, labels, tasks) {
  var parts = [];
  var foreground = labels.indexOf(FOREGROUND_QUERY_LABEL) !== -1;
  var agents = labels.filter(function (l) { return l !== FOREGROUND_QUERY_LABEL; });
  if (foreground) parts.push("its running query");
  if (agents.length) parts.push(describeAgents(agents));
  if (tasks && tasks.length) parts.push(describeTasks(tasks));
  return cause + " Interrupted: " + parts.join(" and ") + ". "
    + "The session will resume on your next message; if it does not, resume it manually.";
}

// A daemon shutdown ends every session at once and nobody is connected to hear
// it, so the agents are written to the session file and told at the next
// startup (surfaceRestartReclaims).
var RESTART_REASON = "daemon_restart";
var RESTART_CAUSE = "Clagentic: Console shut down or restarted while this session had agent work running.";
// Bounds the meta line of the session file, which is read back from a 4 KiB chunk.
var PERSISTED_AGENTS_MAX = 8;

/** Validate a persisted agent-label list read back from a session file. */
function sanitizeAgentLabels(raw) {
  if (!Array.isArray(raw)) return null;
  var out = raw.filter(function (l) { return typeof l === "string"; })
    .slice(0, PERSISTED_AGENTS_MAX).map(cleanLabel);
  return out.length ? out : null;
}

function errText(e) {
  return e && e.message ? e.message : String(e);
}

// A failure here is never silent: the journal names the session, the agents
// and the error, so a lost resume marker or notice can be traced afterwards.
function logReclaimFailure(what, session, labels, e) {
  console.error("[session-reclaim] " + what + " for session " + session.localId
    + " (agents: " + labels.map(function (l) { return JSON.stringify(l); }).join(", ") + "): " + errText(e));
}

/**
 * Tell the operator a session with live background agents was ended, and
 * record that it is expected to resume. Never throws: the caller is ending a
 * session (or the process) and must proceed whatever happens here.
 *
 * Returns { labels, persisted }. labels are the agents announced (empty when
 * the session had none, in which case nothing is sent or written and
 * persisted is true). persisted is false when the resume marker could not be
 * written to the session file, so a caller can count the failures.
 *
 * @param {object} o
 * @param {object} o.session
 * @param {object} o.sm - session manager (saveSessionFile, sendAndRecord)
 * @param {?string} o.slug
 * @param {string} o.reason - durable marker stored on the session
 * @param {string} o.cause - sentence naming why the session was ended
 * @param {boolean} [o.foreground] - the session's foreground query is running
 *   and counts as interrupted work even with no background agent
 * @param {boolean} [o.deferNotice] - persist the marker and the agent names but
 *   send nothing now (the process is exiting; the notice goes out at startup)
 */
function announceLiveAgentReclaim(o) {
  var session = o.session;
  if (!session) return { labels: [], persisted: true };
  var labels = liveAgentLabels(session);
  if (o.foreground) labels.unshift(FOREGROUND_QUERY_LABEL);
  // A daemon shutdown persists agent names only; its restart notice is agent-specific.
  var tasks = o.deferNotice ? [] : backgroundTasks.nonAgentLabels(session);
  if (labels.length === 0 && tasks.length === 0) return { labels: labels, persisted: true };

  var persisted = true;
  try {
    session.pendingAutoResume = true;
    session.pendingAutoResumeReason = o.reason;
    // Only a deferred notice needs the names to outlive the process.
    if (o.deferNotice) session.pendingAutoResumeAgents = labels.slice(0, PERSISTED_AGENTS_MAX);
    if (o.sm && typeof o.sm.saveSessionFile === "function") o.sm.saveSessionFile(session);
  } catch (e) {
    // The notification below still has to go out if the marker cannot be written.
    persisted = false;
    logReclaimFailure("Could not persist the resume marker (" + o.reason + ")", session, labels, e);
  }

  if (o.deferNotice) return { labels: labels, persisted: persisted };

  var message = reclaimMessage(o.cause, labels, tasks);
  // The notice names the session's agents, so the feed tells it only to the
  // people who may see that session.
  activityFeed.current().sessionReclaimed({ slug: o.slug, session: session, message: message });
  if (o.sm && typeof o.sm.sendAndRecord === "function") {
    try {
      o.sm.sendAndRecord(session, { type: "error", text: message });
    } catch (e) {
      logReclaimFailure("Could not record the inline reclaim notice", session, labels, e);
    }
  }
  var result = { labels: labels, persisted: persisted };
  // Present only when a non-agent task was named, so the result keeps its
  // shape for every session without one.
  if (tasks.length) result.tasks = tasks;
  return result;
}

/**
 * Daemon shutdown, called per session before its query is aborted. A session
 * whose query is running and still tracks background agents is announced
 * through the same helper as the reap and the shed; a session without one is
 * left untouched. Synchronous, because the process is exiting.
 */
function announceShutdownReclaim(session, sm) {
  if (!session || !(session.queryInstance || session.worker)) return { labels: [], persisted: true };
  return announceLiveAgentReclaim({
    session: session,
    sm: sm,
    reason: RESTART_REASON,
    cause: RESTART_CAUSE,
    deferNotice: true,
    // A query still running at exit is cut off even with no background agent:
    // the SIGTERM drain can end on its bound with a foreground query mid-turn.
    foreground: session.isProcessing === true,
  });
}

/** Counts one daemon shutdown's announcements, across every project. */
function createShutdownTally() {
  return { sessions: 0, failed: 0 };
}

/** Fold one announceShutdownReclaim result into the tally. */
function countShutdownReclaim(tally, result) {
  if (!tally || !result || result.labels.length === 0) return;
  tally.sessions += 1;
  if (!result.persisted) tally.failed += 1;
}

/** The one journal line per shutdown; an error line when any marker was lost. */
function logShutdownSummary(tally) {
  var line = "[session-reclaim] Shutdown: " + tally.sessions + " session(s) with background agents recorded as resumable, "
    + tally.failed + " could not be persisted";
  if (tally.failed > 0) console.error(line);
  else console.log(line);
}

function restartAgents(session) {
  return session.pendingAutoResume && session.pendingAutoResumeReason === RESTART_REASON
    ? sanitizeAgentLabels(session.pendingAutoResumeAgents) : null;
}

/**
 * First startup after a shutdown that interrupted background agents: record
 * the inline notice in each such session (it replays to every client that
 * opens it) and raise the feed item every person who may see the session is
 * told once, each by their own ack. The persisted names are dropped so a second
 * restart does not repeat the notice.
 */
function surfaceRestartReclaims(o) {
  var sm = o.sm;
  sm.sessions.forEach(function (session) {
    var labels = restartAgents(session);
    if (!labels) return;
    session.pendingAutoResumeAgents = null;
    activityFeed.current().restartInterrupted({ slug: o.slug, session: session, message: reclaimMessage(RESTART_CAUSE, labels) });
    try {
      sm.sendAndRecord(session, { type: "error", text: reclaimMessage(RESTART_CAUSE, labels) });
      if (typeof sm.saveSessionFile === "function") sm.saveSessionFile(session);
    } catch (e) {
      console.error("[session-reclaim] Could not record the restart notice:", e && e.message ? e.message : e);
    }
  });
}

module.exports = {
  RESTART_REASON: RESTART_REASON,
  sanitizeAgentLabels: sanitizeAgentLabels,
  announceShutdownReclaim: announceShutdownReclaim,
  createShutdownTally: createShutdownTally,
  countShutdownReclaim: countShutdownReclaim,
  logShutdownSummary: logShutdownSummary,
  surfaceRestartReclaims: surfaceRestartReclaims,
  noteTaskLabel: noteTaskLabel,
  noteBackgroundLaunch: noteBackgroundLaunch,
  pruneTaskLabels: pruneTaskLabels,
  liveAgentLabels: liveAgentLabels,
  liveAgentTasks: liveAgentTasks,
  noteAgentKind: noteAgentKind,
  askerOf: askerOf,
  announceLiveAgentReclaim: announceLiveAgentReclaim,
};
