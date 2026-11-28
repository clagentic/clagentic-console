// lib/cli/vendor-updates-subcommand.js
//
// `clagentic-console vendor-updates`: prints, as JSON, the Claude Code and
// Codex version in use, whether Claude Code updates are on (and why not), any
// pending update, and the latest update records. Read-only, over the running
// daemon's IPC socket.
//
// Exit codes: 0 printed, 1 daemon unreachable, refused or a usage error.

var { requestDaemon } = require("./session-subcommands");

var USAGE = "Usage: clagentic-console vendor-updates";

function runVendorUpdates(args) {
  if (args.length > 0) {
    if (args[0] === "-h" || args[0] === "--help") {
      console.log(USAGE);
      return;
    }
    console.error("Unexpected argument for vendor-updates: " + args[0]);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  requestDaemon({ cmd: "get_vendor_updates" }).then(function (res) {
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res && res.ok ? 0 : 1;
  });
}

module.exports = { runVendorUpdates: runVendorUpdates, USAGE: USAGE };
