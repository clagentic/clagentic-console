// log-swallowed.js - one line for a failure a best-effort step deliberately
// does not rethrow. The caller keeps its control flow; this only records what
// failed and where, so a recurring fault is visible in the daemon log.
//
// A missing file is the expected answer of an "is it there" probe at some call
// sites and a real failure at others (a file that was just written). Only a
// caller that passes { missingOk: true } has ENOENT skipped.

function logSwallowed(scope, what, err, opts) {
  if (opts && opts.missingOk && err && err.code === "ENOENT") return;
  var detail = err && err.message ? err.message : String(err);
  console.error("[" + scope + "] " + what + " failed:", detail);
}

module.exports = { logSwallowed: logSwallowed };
