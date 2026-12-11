// Live (intra-turn) context figure: a vendor reports the context fill many
// times during one turn; the browser needs at most one push per interval.
//
// Per-session trailing-edge throttle: the first figure of a window starts the
// timer, later figures only replace the pending one, and the timer sends the
// newest. Nothing is sent after cancel(), which the turn's result and the
// query's end call, so a mid-turn figure never lands after the turn-end
// (authoritative) figure.

// One interval for every session; the single place to change the cadence.
var LIVE_CONTEXT_INTERVAL_MS = 2000;

function createLiveContextThrottle(send, opts) {
  var intervalMs = (opts && opts.intervalMs) || LIVE_CONTEXT_INTERVAL_MS;
  var pendingBySession = new WeakMap();

  function push(session, figure) {
    var entry = pendingBySession.get(session);
    if (entry) {
      entry.figure = figure;
      return;
    }
    entry = { figure: figure, timer: null };
    entry.timer = setTimeout(function () {
      pendingBySession.delete(session);
      send(session, {
        type: "context_live",
        used: entry.figure.used,
        window: entry.figure.window,
      });
    }, intervalMs);
    // A pending push never keeps the daemon alive.
    if (entry.timer && typeof entry.timer.unref === "function") entry.timer.unref();
    pendingBySession.set(session, entry);
  }

  function cancel(session) {
    var entry = pendingBySession.get(session);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingBySession.delete(session);
  }

  return { push: push, cancel: cancel };
}

module.exports = {
  LIVE_CONTEXT_INTERVAL_MS: LIVE_CONTEXT_INTERVAL_MS,
  createLiveContextThrottle: createLiveContextThrottle,
};
