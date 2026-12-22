"use strict";

// Preloaded into a daemon under test (NODE_OPTIONS=--require): holds it for two
// seconds between the end of its start script and its first loop turn. Other
// node processes that inherit the variable are left alone.
if (require("path").basename(process.argv[1] || "") === "daemon.js") {
  process.nextTick(function () {
    console.log("[busy-start] holding the first loop turn");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  });
}
