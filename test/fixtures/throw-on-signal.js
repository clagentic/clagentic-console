"use strict";

// Preloaded into a daemon under test (NODE_OPTIONS=--require): SIGHUP raises an
// error that no web request caused.
process.on("SIGHUP", function () {
  setImmediate(function () { throw new Error("raised outside a web request"); });
});
