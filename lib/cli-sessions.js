// cli-sessions.js - the conversations in the console's own home, for a console
// without a Linux account per person.

var transcripts = require("./claude-transcripts");
var utils = require("./utils");
var { REAL_HOME } = require("./config");

function listCliSessions(cwd) {
  return transcripts.listSessions(REAL_HOME, cwd);
}

// The history of one conversation; none for a conversation that is not there.
function readCliSessionHistory(cwd, sessionId) {
  return transcripts.readHistory(REAL_HOME, cwd, sessionId).then(function (history) { return history || []; });
}

module.exports = {
  listCliSessions: listCliSessions,
  readCliSessionHistory: readCliSessionHistory,
  parseSessionFile: transcripts.parseSessionFile,
  encodeCwd: utils.encodeCwd,
};
