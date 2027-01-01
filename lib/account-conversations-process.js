// account-conversations-process.js - the work of account-conversations.js, run
// as a person's account with that account's home: one request on standard input,
// its answer on standard output. It loads only what the work needs, and nothing
// that acts when loaded.

var os = require("os");

// Claude's library is loaded only for the work that is done with it.
function claude() {
  return import("@anthropic-ai/claude-agent-sdk");
}

var WORK = {
  list: function (req) { return claude().then(function (sdk) { return sdk.listSessions({ dir: req.dir }); }); },
  info: function (req) { return claude().then(function (sdk) { return sdk.getSessionInfo(req.id, { dir: req.dir }); }); },
  rename: function (req) { return claude().then(function (sdk) { return sdk.renameSession(req.id, req.title, { dir: req.dir }); }); },
  fork: function (req) { return claude().then(function (sdk) { return sdk.forkSession(req.id, { dir: req.dir, upToMessageId: req.upToMessageId }); }); },
  subagents: function (req) { return claude().then(function (sdk) { return sdk.listSubagents(req.id, req.options); }); },
  subagentMessages: function (req) { return claude().then(function (sdk) { return sdk.getSubagentMessages(req.id, req.agentId, req.options); }); },
  stored: function (req) { return require("./claude-transcripts").listSessions(os.homedir(), req.cwd); },
  history: function (req) { return require("./claude-transcripts").readHistory(os.homedir(), req.cwd, req.id); },
  title: function (req) {
    var titles = require("./cli-transcript-title");
    var claudeDir = req.claudeDir || require("path").join(os.homedir(), ".claude");
    return titles.findTranscript(claudeDir, req.cwds, req.id).then(function (file) {
      return file ? titles.readTitles(file, req.id, req.from) : null;
    });
  },
};

function answerRequest() {
  var request = JSON.parse(require("fs").readFileSync(0, "utf8"));
  return new Promise(function (resolve) { resolve(WORK[request.op](request)); })
    .then(
      function (result) { return { result: result === undefined ? null : result }; },
      function (e) { return { failed: String((e && e.message) || e) }; })
    .then(function (answer) { process.stdout.write(JSON.stringify(answer)); });
}

if (require.main === module) {
  answerRequest().catch(function (e) {
    process.stderr.write(e.message);
    process.exitCode = 1;
  });
}
