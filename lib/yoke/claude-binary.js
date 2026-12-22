"use strict";

// claude-binary.js - finds the Claude Code binary the console runs. Shared by
// the Claude adapter (which hands the path to the SDK) and the vendor CLI
// updater (which runs `<binary> update`), so both always act on the same file.
//
// Order: CLAUDE_CODE_PATH, `which claude` in the daemon's PATH, then common
// per-user and system locations. With none of those the resolver returns null
// and the SDK starts its own bundled platform binary. The resolver does not name
// that binary: the SDK picks it (architecture, libc), and the vendor updater
// must never run `update` against it, which a null return guarantees.

var fs = require("fs");
var childProcess = require("child_process");
var isExecutableFile = require("./executable-file").isExecutableFile;

var SYSTEM_CANDIDATES = ["/usr/local/bin/claude", "/usr/bin/claude", "/opt/homebrew/bin/claude"];

function whichClaude() {
  return childProcess.execSync("which claude", { encoding: "utf8", timeout: 5000 }).trim();
}

/**
 * Steps 1-3: a claude CLI installed on this host. The SDK's bundled binary is
 * a spawn fallback and is not an install. Every lookup is injectable so a test
 * does not depend on what the host has.
 * @param {{env: ?object, isExecutable: ?function(string): boolean,
 *   which: ?function(): string, systemCandidates: ?string[]}} [deps]
 *   isExecutable defaults to "an executable regular file"
 */
function findInstalledClaudeBinary(deps) {
  var d = deps || {};
  var env = d.env || process.env;
  var isExecutable = d.isExecutable || isExecutableFile;
  var which = d.which || whichClaude;

  // 1. Explicit env var override
  if (env.CLAUDE_CODE_PATH && isExecutable(env.CLAUDE_CODE_PATH)) {
    return { path: env.CLAUDE_CODE_PATH, source: "CLAUDE_CODE_PATH" };
  }

  // 2. `which claude` in the daemon's PATH
  try {
    var result = which().trim();
    if (result && isExecutable(result)) return { path: result, source: "PATH" };
  } catch (e) {}

  // 3. Common per-user and system locations (best-effort fallback for the daemon user)
  var home = env.HOME || "";
  var candidates = [];
  if (home) {
    candidates.push(home + "/.npm-global/bin/claude");
    candidates.push(home + "/.local/bin/claude");
    candidates.push(home + "/.volta/bin/claude");
    candidates.push(home + "/.bun/bin/claude");
    candidates.push(home + "/bin/claude");
  }
  candidates = candidates.concat(d.systemCandidates || SYSTEM_CANDIDATES);
  for (var i = 0; i < candidates.length; i++) {
    try { if (isExecutable(candidates[i])) return { path: candidates[i], source: "common-location" }; } catch (e) {}
  }

  return null;
}

// The spawn path keeps the looser existence check it always had: a path the
// operator named is handed to the spawn, which reports its own failure.
// deps is the findInstalledClaudeBinary seam; isExecutable defaults to existence.
function resolveClaudeBinaryPath(deps) {
  var installed = findInstalledClaudeBinary(Object.assign({ isExecutable: fs.existsSync }, deps));
  return installed ? installed.path : null;
}

module.exports = {
  resolveClaudeBinaryPath: resolveClaudeBinaryPath,
  findInstalledClaudeBinary: findInstalledClaudeBinary,
};
