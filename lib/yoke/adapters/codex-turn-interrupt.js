"use strict";

// The one turn/interrupt request, for a model turn and for a command the person
// typed. The app-server stops nothing unless the request names the turn.

var TIMEOUT_MS = 5000;

/**
 * Resolves true when the app-server took the interrupt. A refusal is logged in
 * the app-server's words, unless the turn had ended by then, when there was
 * nothing left to stop.
 *
 * @param {function(string, object, number): Promise} send  JSON-RPC request
 * @param {string} threadId
 * @param {string} turnId
 * @param {function(): boolean} [hasEnded] whether this turn's end has been seen
 * @param {number} [timeoutMs] how long the answer is waited for
 */
function sendTurnInterrupt(send, threadId, turnId, hasEnded, timeoutMs) {
  return send("turn/interrupt", { threadId: threadId, turnId: turnId }, timeoutMs || TIMEOUT_MS).then(function () {
    return true;
  }, function (err) {
    if (!(hasEnded && hasEnded())) {
      console.warn("[yoke/codex] turn/interrupt for turn " + turnId + " failed: " + (err && err.message || err));
    }
    return false;
  });
}

module.exports = { sendTurnInterrupt: sendTurnInterrupt };
