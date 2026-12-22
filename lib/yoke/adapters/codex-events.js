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

// rate_limit events for one RateLimitSnapshot. A "rejected" status makes the
// console schedule an auto-continue, so it is kept for a limit reported while
// the session has a turn running; otherwise a reached limit is a warning.
function rateLimitEvents(snapshot, inTurn) {
  var events = [];
  if (!snapshot) return events;
  LIMIT_WINDOWS.forEach(function (limitWindow) {
    var w = snapshot[limitWindow.key];
    if (!w) return;
    // An absent usedPercent is unknown, not 0%: a fabricated zero would read as
    // "plenty of headroom" to every consumer.
    var hasUsed = typeof w.usedPercent === "number";
    var status = "allowed";
    if (w.usedPercent >= 100) status = inTurn ? "rejected" : "allowed_warning";
    else if (w.usedPercent >= 80) status = "allowed_warning";
    events.push({
      yokeType: "rate_limit",
      rateLimitSource: "codex:rateLimits",
      rateLimitInfo: {
        status: status,
        resetsAt: w.resetsAt || null,
        rateLimitType: limitWindow.type,
        utilization: hasUsed ? w.usedPercent / 100 : null,
        isUsingOverage: false,
      },
    });
  });
  return events;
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

// Matches no thread id, so this handler is given only what concerns the whole
// app-server.
var SERVER_LEVEL_HANDLER = "clagentic-console:server-level";
var MAX_KEPT_NOTICES = 20;
var LIMITS_READ_TIMEOUT_MS = 10000;

// What an app-server said before any session was listening: its startup
// warnings, and its account's usage limits (read once). Create it before
// initialize, then call readLimits once the server is ready.
function createServerNotices(server) {
  var notices = [];
  var limits = Promise.resolve(null);
  var limitsShown = false;

  server.addEventHandler(function (msg) {
    if (!isNotice(msg.method)) return;
    var event = noticeEvent(msg.method, msg.params);
    if (!event || notices.length >= MAX_KEPT_NOTICES) return;
    if (notices.some(function (kept) { return kept.message === event.message; })) return;
    notices.push(event);
  }, SERVER_LEVEL_HANDLER);

  return {
    // Not awaited by anyone who starts a session. An account without limits (an
    // API key) or a server without the method is silent to the user.
    readLimits: function () {
      limits = server.send("account/rateLimits/read", { excludeResetCreditDetails: true }, LIMITS_READ_TIMEOUT_MS).then(function (result) {
        return (result && result.rateLimits) || null;
      }, function (e) {
        console.log("[yoke/codex] usage limits not read: " + (e && e.message || e));
        return null;
      });
    },
    // Taken when a session starts listening, so what arrives afterwards reaches
    // it live only. The returned function hands push(events) the kept warnings,
    // and the limits if no session has had them; push answers false when the
    // session is gone.
    forSession: function () {
      var kept = notices.slice();
      return function (push) {
        if (kept.length) push(kept);
        limits.then(function (snapshot) {
          if (limitsShown || !snapshot) return;
          if (push(rateLimitEvents(snapshot, false))) limitsShown = true;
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
  createServerNotices: createServerNotices,
};
