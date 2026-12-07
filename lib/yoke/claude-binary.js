"use strict";

// claude-binary.js - finds the Claude Code binary the console runs. Shared by
// the Claude adapter (which hands the path to the SDK) and the vendor CLI
// updater (which runs `<binary> update`), so both always act on the same file.
//
// Order: CLAUDE_CODE_PATH, `which claude` in the daemon's PATH, common per-user
// and system locations, then the CLI bundled with the SDK's peer package.

var fs = require("fs");
var childProcess = require("child_process");

// Steps 1-3: a claude CLI installed on this host. The bundled entry (step 4) is
// a spawn fallback and is not an install, so the install check stops here.
function findInstalledClaudeBinary() {
  // 1. Explicit env var override
  if (process.env.CLAUDE_CODE_PATH && fs.existsSync(process.env.CLAUDE_CODE_PATH)) {
    return { path: process.env.CLAUDE_CODE_PATH, source: "CLAUDE_CODE_PATH" };
  }

  // 2. `which claude` in the daemon's PATH
  try {
    var result = childProcess.execSync("which claude", { encoding: "utf8", timeout: 5000 }).trim();
    if (result && fs.existsSync(result)) return { path: result, source: "PATH" };
  } catch (e) {}

  // 3. Common per-user and system locations (best-effort fallback for the daemon user)
  var home = process.env.HOME || "";
  var candidates = [];
  if (home) {
    candidates.push(home + "/.npm-global/bin/claude");
    candidates.push(home + "/.local/bin/claude");
    candidates.push(home + "/.volta/bin/claude");
    candidates.push(home + "/.bun/bin/claude");
    candidates.push(home + "/bin/claude");
  }
  candidates.push("/usr/local/bin/claude");
  candidates.push("/usr/bin/claude");
  candidates.push("/opt/homebrew/bin/claude");
  for (var i = 0; i < candidates.length; i++) {
    try { if (fs.existsSync(candidates[i])) return { path: candidates[i], source: "common-location" }; } catch (e) {}
  }

  return null;
}

function resolveClaudeBinaryPath() {
  var installed = findInstalledClaudeBinary();
  if (installed) return installed.path;

  // 4. Bundled CLI entry from the SDK's peer
  try {
    var resolved = require.resolve("@anthropic-ai/claude-code/cli.js");
    if (resolved && fs.existsSync(resolved)) return resolved;
  } catch (e) {}

  return null;
}

module.exports = {
  resolveClaudeBinaryPath: resolveClaudeBinaryPath,
  findInstalledClaudeBinary: findInstalledClaudeBinary,
};
