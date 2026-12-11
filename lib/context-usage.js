// Every getContextUsage() result passes through here before the daemon stores it
// as session.lastContextUsage or sends it as a context_usage message. The call
// is undocumented upstream, so a result may be absent, rejected, or shaped
// differently after an SDK upgrade. A result without a usable window is dropped
// (the meter then shows its unknown state); it is never repaired or guessed.
// The field list lives in lib/public/context-usage-shape.js, shared with the
// browser renderers and the canary test.
var shape = require("./public/context-usage-shape");

// Owners (sessions) already reported for drift, so a drifted SDK logs once per
// session instead of once per turn.
var reported = new WeakSet();

/**
 * @param {object} owner   the session the result belongs to (any object keys the once-per-owner log)
 * @param {*} data         a getContextUsage() result
 * @param {string} source  short label for the log line
 * @returns {?object} data when it has a usable maxTokens, else null
 */
function acceptContextUsage(owner, data, source) {
  if (data === null || data === undefined) return null;
  var check = shape.checkContextUsage(data);
  if (check.problems.length > 0 && owner && typeof owner === "object" && !reported.has(owner)) {
    reported.add(owner);
    console.error("[clagentic-console] getContextUsage result differs from the expected shape (" + source + "): " + check.problems.join(", "));
  }
  return check.usable ? data : null;
}

/**
 * Reads the session's context usage. Never rejects or throws: an absent handle,
 * a synchronous throw, a rejection and an unusable result all resolve null.
 * @returns {Promise<?object>}
 */
function readContextUsage(session, source) {
  var q = session && session.queryInstance;
  if (!q || typeof q.getContextUsage !== "function") return Promise.resolve(null);
  var pending;
  try {
    pending = Promise.resolve(q.getContextUsage());
  } catch (e) {
    console.error("[sdk-bridge] " + source + " getContextUsage failed (non-fatal):", (e && e.message) || e);
    return Promise.resolve(null);
  }
  return pending.then(function (data) {
    return acceptContextUsage(session, data, source);
  }, function (e) {
    console.error("[sdk-bridge] " + source + " getContextUsage failed (non-fatal):", (e && e.message) || e);
    return null;
  });
}

/**
 * Reads, stores on session.lastContextUsage and sends one context_usage message
 * when the result is usable; otherwise leaves the session untouched.
 * @returns {Promise<void>}
 */
function refreshContextUsage(session, sendToSession, source) {
  return readContextUsage(session, source).then(function (data) {
    if (!data) return;
    session.lastContextUsage = data;
    sendToSession(session, { type: "context_usage", data: data });
  }).catch(function (e) {
    console.error("[sdk-bridge] " + source + " context usage delivery failed (non-fatal):", (e && e.message) || e);
  });
}

/** The vendor-reported window of a stored result, or 0 (unknown). */
function usableWindow(usage) {
  return usage && shape.isUsableWindow(usage.maxTokens) ? usage.maxTokens : 0;
}

module.exports = {
  usableWindow: usableWindow,
  acceptContextUsage: acceptContextUsage,
  readContextUsage: readContextUsage,
  refreshContextUsage: refreshContextUsage,
};
