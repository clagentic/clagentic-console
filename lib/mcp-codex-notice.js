// Codex is handed only the host's tool servers switched on for a project. The
// first start that sees a project that has used Codex notes which servers it had
// without a switch, so the log and the MCP Servers panel can name them. The note
// is kept per project and never made again, so a later project gets none.

var fs = require("fs");
var path = require("path");
var { CONFIG_DIR } = require("./config");
var { readMergedServers } = require("./mcp-local");

var NOTE_PATH = path.join(CONFIG_DIR, "mcp-codex-notice.json");

function readNotes() {
  try {
    var notes = JSON.parse(fs.readFileSync(NOTE_PATH, "utf8"));
    return Object.assign(Object.create(null), notes.projects);
  } catch (e) {
    if (e.code !== "ENOENT") console.error("[mcp] Could not read " + NOTE_PATH + ":", e.message);
    return Object.create(null);
  }
}

function writeNotes(projects) {
  var tmp = NOTE_PATH + ".tmp." + process.pid;
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({ projects: projects }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, NOTE_PATH);
  } catch (e) {
    console.error("[mcp] Could not write " + NOTE_PATH + ":", e.message);
  }
}

// The names noted for the project, made now if it has none yet. usedCodex says
// whether the project had Codex sessions; enabledNames are its switched-on ones.
function noteUnswitched(slug, usedCodex, enabledNames) {
  var projects = readNotes();
  if (projects[slug]) return projects[slug];
  var names = usedCodex
    ? Object.keys(readMergedServers()).filter(function (name) { return enabledNames.indexOf(name) === -1; })
    : [];
  projects[slug] = names;
  writeNotes(projects);
  if (names.length > 0) {
    console.log("[mcp] " + slug + ": Codex now gets only the tool servers switched on for this project. "
      + "Not switched on: " + names.join(", ") + " (switch them on under MCP Servers).");
  }
  return names;
}

module.exports = { noteUnswitched: noteUnswitched };
