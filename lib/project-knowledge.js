var fs = require("fs");
var path = require("path");

/**
 * Attach knowledge file management to a project context.
 * ctx fields: cwd, sendTo
 */
function attachKnowledge(ctx) {
  var cwd = ctx.cwd;
  var sendTo = ctx.sendTo;

  function listKnowledgeFiles() {
    var knowledgeDir = path.join(cwd, "knowledge");
    var files = [];
    try {
      var entries = fs.readdirSync(knowledgeDir);
      for (var ki = 0; ki < entries.length; ki++) {
        if (entries[ki] === "session-digests.jsonl") continue;
        if (entries[ki] === "sticky-notes.md") continue;
        if (entries[ki] === "memory-summary.md") continue;
        if (entries[ki].endsWith(".md") || entries[ki].endsWith(".jsonl")) {
          var stat = fs.statSync(path.join(knowledgeDir, entries[ki]));
          files.push({ name: entries[ki], size: stat.size, mtime: stat.mtimeMs, common: false });
        }
      }
    } catch (e) { /* dir may not exist */ }
    files.sort(function (a, b) { return b.mtime - a.mtime; });
    return files;
  }

  function handleKnowledgeMessage(ws, msg) {
    if (msg.type === "knowledge_list") {
      sendTo(ws, { type: "knowledge_list", files: listKnowledgeFiles() });
      return true;
    }

    return false;
  }

  return {
    handleKnowledgeMessage: handleKnowledgeMessage,
  };
}

module.exports = { attachKnowledge };

