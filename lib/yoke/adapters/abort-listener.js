// abort-listener.js - a request's abort listener, registered once and removable.
// A listener on a request's signal outlives the request unless it is removed,
// and its closure holds the tool input. It fires at most once, and the
// returned function removes it when the request settles another way.

function onAbortOnce(signal, handler) {
  // An already-aborted signal never fires "abort" again, so a listener would
  // wait forever. Run the handler now (callers register their pending entry
  // before calling) and leave nothing on the signal.
  if (signal.aborted) {
    handler();
    return function noopRemoveAbortListener() {};
  }
  signal.addEventListener("abort", handler, { once: true });
  return function removeAbortListener() {
    signal.removeEventListener("abort", handler);
  };
}

module.exports = { onAbortOnce: onAbortOnce };
