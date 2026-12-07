#!/usr/bin/env node
"use strict";

// Stand-in for the claude CLI, for tests that need a child process the daemon
// started through the SDK and that does not leave when asked politely: it
// catches SIGTERM and ignores the end of its stdin, so only SIGKILL (or its own
// lifetime bound) ends it. Copied into a test temp root without an extension
// and made executable, then named by CLAUDE_CODE_PATH.
//
// An invocation that is not the SDK's stream-json session (a version or auth
// probe) answers nothing and exits at once, so no probe can hang on it.

var LIFETIME_MS = 45000; // a leaked stand-in ends by itself well after any test bound

if (process.argv.indexOf("--input-format") === -1) process.exit(0);

process.on("SIGTERM", function () {});
process.stdin.on("data", function () {});
process.stdin.on("end", function () {});
process.stdin.resume();
setTimeout(function () { process.exit(0); }, LIFETIME_MS);
