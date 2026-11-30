'use strict';

// home-guard.js — a CLAGENTIC_CONSOLE_HOME that points at the console/ socket
// subdirectory instead of its parent. With no daemon.json there, a daemon would
// bootstrap an empty config and silently discard the populated one a level above.
//
// Shared by lib/daemon.js and bin/cli.js: the CLI runs it before it prepares a
// release directory, so this fatal-config refusal never waits on a copy.

var fs = require('fs');
var path = require('path');

/**
 * @param {string} home  CLAGENTIC_HOME as resolved by lib/config.js
 * @returns {?{home: string, siblingConfig: string, projects: number}} set when a
 *   populated daemon.json sits one level above `home`
 */
function findMisplacedHome(home) {
  var siblingConfig = path.join(path.dirname(home), 'daemon.json');
  try {
    var sibling = JSON.parse(fs.readFileSync(siblingConfig, 'utf8'));
    if (sibling && Array.isArray(sibling.projects) && sibling.projects.length > 0) {
      return { home: home, siblingConfig: siblingConfig, projects: sibling.projects.length };
    }
  } catch (_e) {
    // best-effort: a sibling that is absent or unreadable is not evidence of a mis-set home
  }
  return null;
}

function misplacedHomeLines(found, tag) {
  return [
    '[' + tag + '] ERROR: CLAGENTIC_CONSOLE_HOME appears to point at the console/ socket subdirectory (' + found.home + ').',
    '[' + tag + '] A populated daemon.json with ' + found.projects + ' project(s) exists at ' + found.siblingConfig + '.',
    '[' + tag + '] Set CLAGENTIC_CONSOLE_HOME to the parent directory (' + path.dirname(found.home) + ') to use the correct config.',
  ];
}

module.exports = { findMisplacedHome: findMisplacedHome, misplacedHomeLines: misplacedHomeLines };
