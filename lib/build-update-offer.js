'use strict';

// build-update-offer.js — what the operator is told before a restart to adopt
// an installed build: which build is running, which is installed, and exactly
// what the restart will end.
//
// "Live" is the same notion the shutdown path uses: a session that holds a
// running agent process (queryInstance or worker). That process dies with the
// daemon, and with it any background agent the session dispatched.

var SESSION_TITLE_MAX = 80;
var liveAgentTasks = require('./session-reclaim').liveAgentTasks;
var liveness = require('./session-liveness');

function oneLine(text, max, fallback) {
  if (typeof text !== 'string') return fallback;
  var line = text.replace(/\s+/g, ' ').trim();
  if (!line) return fallback;
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

function isLive(session) {
  return !!(session && (session.queryInstance || session.worker));
}

/**
 * Everything a restart now would end, across every project.
 *
 * @param {Array<{slug: string, sm: {sessions: Map}}>} projects
 * @returns {{sessions: Array<object>, sessionCount: number, processingCount: number, waitingCount: number, agentCount: number, keys: string[]}}
 */
function collectInterruptions(projects) {
  var sessions = [];
  var keys = [];
  var agentCount = 0;
  var processingCount = 0;
  var waitingCount = 0;
  (projects || []).forEach(function (proj) {
    if (!proj || !proj.sm || !proj.sm.sessions) return;
    proj.sm.sessions.forEach(function (session) {
      if (!isLive(session)) return;
      var key = proj.slug + '#' + session.localId;
      var agents = liveAgentTasks(session);
      var processing = !!session.isProcessing;
      var activity = liveness.activityOf(session);
      var waiting = activity === liveness.ACTIVITY.WAITING;
      keys.push(key);
      // Busy state is part of what the operator was shown: a session offered as
      // idle that starts a turn, or blocks on a prompt, afterwards is not covered.
      if (processing) keys.push(key + '#busy');
      if (waiting) keys.push(key + '#waiting');
      agents.forEach(function (a) { keys.push(key + '#' + a.id); });
      agentCount += agents.length;
      if (processing) processingCount += 1;
      if (waiting) waitingCount += 1;
      sessions.push({
        key: key,
        slug: proj.slug,
        localId: session.localId,
        title: oneLine(session.title, SESSION_TITLE_MAX, 'Untitled session'),
        processing: processing,
        activity: activity,
        agents: agents.map(function (a) { return a.label; }),
      });
    });
  });
  return {
    sessions: sessions,
    sessionCount: sessions.length,
    processingCount: processingCount,
    waitingCount: waitingCount,
    agentCount: agentCount,
    keys: keys,
  };
}

/**
 * Whether any live session is running a turn or blocked on an operator prompt.
 * A blocked session holds an unfinished turn, so work that must not cut a turn
 * (the vendor CLI updater) waits for this to be false. `belongs`, when given,
 * narrows the sessions considered (one OS account's sessions).
 */
function anyTurnActive(projects, belongs) {
  var scoped = projects;
  if (typeof belongs === 'function') {
    scoped = (projects || []).map(function (proj) {
      var kept = new Map();
      if (proj && proj.sm && proj.sm.sessions) {
        proj.sm.sessions.forEach(function (session, id) { if (belongs(session)) kept.set(id, session); });
      }
      return { slug: proj && proj.slug, sm: { sessions: kept } };
    });
  }
  var i = collectInterruptions(scoped);
  return i.processingCount > 0 || i.waitingCount > 0;
}

/**
 * The sessions a restart now would end, as the restart verb reports them:
 * project and session, plus whether each is running a turn. Reads the same
 * collector the operator card does.
 */
function inFlightSessions(projects) {
  return collectInterruptions(projects).sessions.map(function (s) {
    return { project: s.slug, session: s.localId, processing: s.processing, activity: s.activity };
  });
}

// The three words the card uses; a reaped session is not on the card.
var ACTIVITY_LABEL = {
  running: 'running a turn',
  waiting: 'waiting on a prompt',
  idle: 'idle',
};

function plural(n, word) {
  return n + ' ' + word + (n === 1 ? '' : 's');
}

/** One session as the card words it: "[slug] title (state; background agents: ...)". */
function describeSession(s) {
  var state = ACTIVITY_LABEL[s.activity] || (s.processing ? ACTIVITY_LABEL.running : ACTIVITY_LABEL.idle);
  var agents = s.agents.length > 0
    ? '; background agents: ' + s.agents.map(function (l) { return '"' + l + '"'; }).join(', ')
    : '';
  return '[' + s.slug + '] ' + s.title + ' (' + state + agents + ')';
}

/** The operator-facing statement of what a restart ends. */
function describeInterruptions(i) {
  if (i.sessionCount === 0) {
    return 'No session is live, so the restart ends nothing that is running.';
  }
  var lines = [
    'Restarting Clagentic: Console now ends ' + plural(i.sessionCount, 'live session') +
      (i.agentCount > 0 ? ' and ' + plural(i.agentCount, 'background agent') : '') + '.',
  ];
  i.sessions.forEach(function (s) {
    lines.push('- ' + describeSession(s));
  });
  lines.push('Restarting ends these sessions and any that start before the restart happens. ' +
    'Ended sessions resume when you send them a message.');
  return lines.join('\n');
}

/**
 * The offer shown for a stale build. `interruptions` is included only for the
 * admin who is about to confirm; the version that goes to every connected
 * client leaves it out because session titles and agent names are session
 * content.
 */
function buildOffer(o) {
  var a = o.assessment;
  var offer = {
    loadedBuildSha: a.loadedBuildSha,
    installedBuildSha: a.installedBuildSha,
    reason: a.reason,
    changes: o.changes || { available: false, commits: [], truncated: false, reason: null },
  };
  if (o.interruptions) {
    offer.interruptions = {
      sessions: o.interruptions.sessions,
      sessionCount: o.interruptions.sessionCount,
      agentCount: o.interruptions.agentCount,
      // The same wording the message carries, so the client can set the list
      // apart from the message without parsing it.
      lines: o.interruptions.sessions.map(describeSession),
    };
    offer.interruptionText = describeInterruptions(o.interruptions);
  }
  if (o.token) offer.token = o.token;
  return offer;
}

/** One line naming both builds, for the notice and the log. */
function summarizeOffer(a) {
  var short = function (s) { return s ? s.slice(0, 12) : '(unknown)'; };
  return 'Running build ' + short(a.loadedBuildSha) + '; installed build ' + short(a.installedBuildSha) + '.';
}

var DEFAULT_NOTICE_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * How long a declined build-update offer stays quiet. `raw` is the
 * CLAGENTIC_CONSOLE_BUILD_NOTICE_COOLDOWN_MS value; unset, empty or invalid
 * (not a non-negative number) falls back to the default. 0 disables the quiet period.
 */
function noticeCooldownFrom(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_NOTICE_COOLDOWN_MS;
  var n = Number(raw);
  return isFinite(n) && n >= 0 ? n : DEFAULT_NOTICE_COOLDOWN_MS;
}

/** The standing offer, as the page builds its diagnostics entry from it. */
function composeNotice(assessment, changes) {
  return {
    type: 'diagnostic',
    severity: 'warning',
    source: 'build-update',
    message: summarizeOffer(assessment) + ' Restart to apply it when it suits you; nothing restarts on its own.',
    buildUpdate: buildOffer({ assessment: assessment, changes: changes }),
    actionable: { label: 'Restart to apply update', action: 'restart_for_build_update' },
  };
}

// The restart-pending state is its own source so withdrawing the offer
// (source build-update) never removes it. `persistent` tells the client not to
// close it on a timer: it stays until the restarted daemon replaces the page.
var RESTARTING_SOURCE = 'build-update-restart';

/** The one message that stands in for the offer while a confirmed restart is pending. */
function composeRestartingNotice() {
  return {
    type: 'diagnostic',
    severity: 'warning',
    source: RESTARTING_SOURCE,
    persistent: true,
    message: 'Restarting Clagentic: Console to apply the installed update. This page reconnects when ' +
      'it is back. Nothing more to confirm.',
  };
}

module.exports = {
  RESTARTING_SOURCE: RESTARTING_SOURCE,
  composeRestartingNotice: composeRestartingNotice,
  DEFAULT_NOTICE_COOLDOWN_MS: DEFAULT_NOTICE_COOLDOWN_MS,
  noticeCooldownFrom: noticeCooldownFrom,
  composeNotice: composeNotice,
  collectInterruptions: collectInterruptions,
  anyTurnActive: anyTurnActive,
  inFlightSessions: inFlightSessions,
  describeInterruptions: describeInterruptions,
  describeSession: describeSession,
  buildOffer: buildOffer,
  summarizeOffer: summarizeOffer,
  liveAgentTasks: liveAgentTasks,
};
