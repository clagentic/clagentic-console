"use strict";

// What the Codex app-server says about searches, usage limits and problems,
// mapped to YOKE events. Shapes read from the app-server schema of codex
// 0.167.2 (codex app-server generate-json-schema).

// --- Web search ---

// The card's input for a webSearch item: what it searched, opened or looked for.
// Empty until the app-server has named it (which may be only at completion).
function webSearchInput(item) {
  var action = item.action || {};
  var input = {};
  if (action.type === "openPage") {
    if (action.url) input.url = action.url;
  } else if (action.type === "findInPage") {
    if (action.url) input.url = action.url;
    if (action.pattern) input.pattern = action.pattern;
  }
  if (input.url || input.pattern) return input;
  var queries = Array.isArray(action.queries) ? action.queries.filter(Boolean).join(", ") : "";
  var query = action.query || item.query || queries;
  return query ? { query: query } : {};
}

// The result bodies are opaque, so the card states only how many came back.
function webSearchResult(item) {
  var count = Array.isArray(item.results) ? item.results.length : 0;
  return count ? count + " result" + (count === 1 ? "" : "s") : "";
}

// --- Usage limits ---

var LIMIT_WINDOWS = [
  { key: "primary", type: "five_hour" },
  { key: "secondary", type: "seven_day" },
];

function rateLimitEvent(status, w, type) {
  // An absent usedPercent is unknown, not 0%: a fabricated zero would read as
  // "plenty of headroom" to every consumer.
  var hasUsed = typeof w.usedPercent === "number";
  return {
    yokeType: "rate_limit",
    rateLimitSource: "codex:rateLimits",
    rateLimitInfo: {
      status: status,
      resetsAt: w.resetsAt || null,
      rateLimitType: type,
      utilization: hasUsed ? w.usedPercent / 100 : null,
      isUsingOverage: false,
    },
  };
}

// rate_limit events for one RateLimitSnapshot. A reached limit is only a
// warning here: "rejected" schedules an auto-continue, which belongs to the turn
// the limit stopped (usageLimitHit), not to every session that hears of it.
function rateLimitEvents(snapshot) {
  var events = [];
  if (!snapshot) return events;
  LIMIT_WINDOWS.forEach(function (limitWindow) {
    var w = snapshot[limitWindow.key];
    if (!w) return;
    events.push(rateLimitEvent(w.usedPercent >= 80 ? "allowed_warning" : "allowed", w, limitWindow.type));
  });
  return events;
}

function resetIsPast(w) {
  return typeof w.resetsAt === "number" && w.resetsAt * 1000 <= Date.now();
}

// The rejected event for a turn the usage limit stopped: the reached window that
// resets last, since no turn can run before it does. None when no reached window
// with a reset still to come is known.
function usageLimitHit(snapshot) {
  var hit = null;
  LIMIT_WINDOWS.forEach(function (limitWindow) {
    var w = snapshot && snapshot[limitWindow.key];
    if (!w || !(w.usedPercent >= 100) || !w.resetsAt || resetIsPast(w)) return;
    if (!hit || w.resetsAt > hit.window.resetsAt) hit = { window: w, type: limitWindow.type };
  });
  return hit ? [rateLimitEvent("rejected", hit.window, hit.type)] : [];
}

// The events of a failed turn. error is the turn's TurnError, or what is known
// of it; snapshot the latest usage limits.
function failedTurnEvents(error, snapshot, sessionId) {
  var limit = error && error.codexErrorInfo === "usageLimitExceeded" ? usageLimitHit(snapshot) : [];
  return limit.concat(failedTurnResult((error && error.message) || "Turn failed", sessionId));
}

// A later report of a record (limits, a turn's error) over an earlier one: what
// it leaves null or absent does not replace what is known.
function mergeKnown(earlier, later) {
  var merged = Object.assign({}, earlier);
  Object.keys(later || {}).forEach(function (key) {
    if (later[key] !== null && later[key] !== undefined) merged[key] = later[key];
  });
  return merged;
}

// Windows whose reset has passed say nothing about now.
function currentLimits(snapshot) {
  var current = {};
  LIMIT_WINDOWS.forEach(function (limitWindow) {
    var w = snapshot && snapshot[limitWindow.key];
    if (w && !resetIsPast(w)) current[limitWindow.key] = w;
  });
  return current;
}

// --- Warnings and errors ---

function diagnostic(severity, message) {
  return message ? { yokeType: "diagnostic", severity: severity, source: "codex", message: message } : null;
}

// summary and details only: a configWarning's path is a file on the host.
function summaryText(params) {
  if (!params.summary) return "";
  return params.details ? params.summary + "\n" + params.details : params.summary;
}

var NOTICE_TEXT = {
  "warning": function (params) { return params.message; },
  "guardianWarning": function (params) { return params.message; },
  "configWarning": summaryText,
  "deprecationNotice": summaryText,
};

function isNotice(method) {
  return Object.prototype.hasOwnProperty.call(NOTICE_TEXT, method);
}

function noticeEvent(method, params) {
  return diagnostic("warning", NOTICE_TEXT[method](params || {}));
}

// The result of a turn that failed: the console shows its errors once and ends
// the turn.
function failedTurnResult(message, sessionId) {
  return {
    yokeType: "result",
    subtype: "error_during_execution",
    errors: [message],
    cost: null,
    sessionId: sessionId || null,
  };
}

// --- Server-level notices ---

var MAX_KEPT_NOTICES = 20;
var LIMITS_READ_TIMEOUT_MS = 10000;

// What an app-server has said that a session starting later still needs: its
// startup warnings and its account's latest usage limits (read once, then kept
// current by updates). Create it before initialize, then call readLimits once the
// server is ready.
function createServerNotices(server) {
  var notices = [];
  var limits = {};
  var limitsRead = Promise.resolve();

  server.serverLevelListener = function (msg) {
    if (msg.method === "account/rateLimits/updated") {
      limits = mergeKnown(limits, msg.params && msg.params.rateLimits);
      return;
    }
    if (!isNotice(msg.method)) return;
    var event = noticeEvent(msg.method, msg.params);
    if (!event || notices.length >= MAX_KEPT_NOTICES) return;
    if (notices.some(function (kept) { return kept.message === event.message; })) return;
    notices.push(event);
  };

  return {
    // Not awaited by anyone who starts a session. An account without limits (an
    // API key) or a server without the method is silent to the user.
    readLimits: function () {
      limitsRead = server.send("account/rateLimits/read", { excludeResetCreditDetails: true }, LIMITS_READ_TIMEOUT_MS).then(function (result) {
        // An update that arrived meanwhile is newer than the answer.
        limits = mergeKnown(result && result.rateLimits, limits);
      }, function (e) {
        console.log("[yoke/codex] usage limits not read: " + (e && e.message || e));
      });
    },
    latestLimits: function () { return limits; },
    // Taken when a session starts listening, so what arrives afterwards reaches
    // it live only. The returned function hands push(events) the kept warnings,
    // then the latest limits once the first read has settled.
    forSession: function () {
      var kept = notices.slice();
      return function (push) {
        if (kept.length) push(kept);
        limitsRead.then(function () {
          var events = rateLimitEvents(currentLimits(limits));
          if (events.length) push(events);
        });
      };
    },
  };
}

module.exports = {
  webSearchInput: webSearchInput,
  webSearchResult: webSearchResult,
  rateLimitEvents: rateLimitEvents,
  diagnostic: diagnostic,
  isNotice: isNotice,
  noticeEvent: noticeEvent,
  failedTurnResult: failedTurnResult,
  failedTurnEvents: failedTurnEvents,
  mergeKnown: mergeKnown,
  createServerNotices: createServerNotices,
};
