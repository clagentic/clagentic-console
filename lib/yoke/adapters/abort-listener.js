// abort-listener.js - a request's abort listener, registered once and removable.
// A listener on a request's signal outlives the request unless it is removed,
// and its closure holds the tool input. It fires at most once, and the
// returned function removes it when the request settles another way.

function onAbortOnce(signal, handler) {
  signal.addEventListener("abort", handler, { once: true });
  return function removeAbortListener() {
    signal.removeEventListener("abort", handler);
  };
}

module.exports = { onAbortOnce: onAbortOnce };
