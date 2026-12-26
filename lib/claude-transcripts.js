// claude-transcripts.js - reads Claude's conversation files under a home folder:
// the sessions of a project and the history of one.
//
// It also runs in a person's own process (lib/account-conversations.js), so it
// requires nothing that acts when loaded.

var fs = require("fs");
var path = require("path");
var readline = require("readline");
var utils = require("./utils");
var conversationPlace = require("./conversation-place");

// Maximum number of sessions returned by listCliSessions().
// Prevents OOM on installs with large session archives (e.g. 30K+ files).
// Tunable: raise if users need deeper history in the session picker.
var MAX_CLI_SESSIONS = 200;

// Sessions older than this are excluded before any file I/O.
// 90 days keeps the session picker relevant without opening stale files.
var CLI_SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

// Max simultaneous parseSessionFile() calls inside listCliSessions().
// Caps readline stream count; too high → fd exhaustion; too low → slow.
var PARSE_CONCURRENCY = 20;

function isFolder(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (e) {
    return false;
  }
}

/**
 * Parse the first ~20 lines of a CLI session JSONL file to extract metadata.
 * Returns null if the file can't be parsed or has no user messages.
 */
function parseSessionFile(filePath, maxLines, withCwd) {
  if (maxLines == null) maxLines = 20;
  return new Promise(function (resolve) {
    var sessionId = path.basename(filePath, ".jsonl");
    var result = {
      sessionId: sessionId,
      firstPrompt: "",
      model: null,
      gitBranch: null,
      startTime: null,
      lastActivity: null,
    };
    var cwd = null;

    var lineCount = 0;
    var foundUser = false;
    var stream;
    try {
      stream = fs.createReadStream(filePath, { encoding: "utf8" });
    } catch (e) {
      return resolve(null);
    }

    var rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on("line", function (line) {
      lineCount++;
      if (lineCount > maxLines) {
        rl.close();
        stream.destroy();
        return;
      }

      var obj;
      try { obj = JSON.parse(line); } catch (e) { return; }

      // Skip file-history-snapshot, queue-operation, and other non-message records
      if (obj.type === "user" && obj.message && obj.message.role === "user") {
        if (!foundUser) {
          foundUser = true;
          result.sessionId = obj.sessionId || sessionId;
          result.gitBranch = obj.gitBranch || null;
          cwd = typeof obj.cwd === "string" ? obj.cwd : null;
          if (obj.timestamp) result.startTime = obj.timestamp;
          var content = obj.message.content || "";
          if (typeof content === "string") {
            result.firstPrompt = content.substring(0, 100);
          } else if (Array.isArray(content)) {
            for (var i = 0; i < content.length; i++) {
              if (content[i].type === "text" && content[i].text) {
                result.firstPrompt = content[i].text.substring(0, 100);
                break;
              }
            }
          }
        }
        // Track latest user timestamp for lastActivity
        if (obj.timestamp) result.lastActivity = obj.timestamp;
      }

      // Extract model from first assistant message
      if (!result.model && obj.message && obj.message.role === "assistant" && obj.message.model) {
        result.model = obj.message.model;
      }
    });

    rl.on("close", function () {
      if (!foundUser) return resolve(null);

      // Use file mtime as fallback for lastActivity, or as a better proxy
      // since we only read the first ~20 lines
      try {
        var stat = fs.statSync(filePath);
        var mtime = stat.mtime.toISOString();
        // File mtime is always more accurate for "last activity" since we
        // don't read the entire file
        result.lastActivity = mtime;
      } catch (e) {}

      resolve(withCwd ? Object.assign(result, { cwd: cwd }) : result);
    });

    rl.on("error", function () {
      resolve(null);
    });

    stream.on("error", function () {
      rl.close();
      resolve(null);
    });
  });
}

/**
 * The sessions of the project at `cwd` under `home`, read from the folders
 * Claude reads for it, else from those of older namings, and parsed for their
 * metadata. Returns array sorted by lastActivity descending.
 *
 * Two-stage to prevent OOM on large session archives:
 *   Stage 1 — stat + cap: filter by recency (CLI_SESSION_MAX_AGE_MS), sort by
 *             mtime descending, slice to MAX_CLI_SESSIONS.
 *   Stage 2 — promise pool: parse the capped list with at most
 *             PARSE_CONCURRENCY simultaneous parseSessionFile() calls.
 */
function listSessions(home, cwd) {
  var folders = conversationPlace.foldersIn(home, cwd);
  var cwds = [cwd, conversationPlace.resolvedCwd(cwd)].map(utils.encodeCwd);
  var exact = folders.agent[0];
  var present = folders.agent.filter(isFolder);
  if (present.length === 0) present = folders.older.filter(isFolder);

  return new Promise(function (resolve) {
    var now = Date.now();
    var cutoff = now - CLI_SESSION_MAX_AGE_MS;

    // Stage 1: stat every .jsonl file, drop stale entries, sort and cap.
    var candidates = [];
    present.forEach(function (projectDir) {
      var entries;
      try {
        entries = fs.readdirSync(projectDir, { withFileTypes: true });
      } catch (e) {
        return;
      }
      // A folder cut for a long path can hold another project's sessions.
      var mixed = projectDir !== exact && folders.agent.indexOf(projectDir) !== -1;
      for (var i = 0; i < entries.length; i++) {
        if (!entries[i].isFile() || !entries[i].name.endsWith(".jsonl")) continue;
        var filePath = path.join(projectDir, entries[i].name);
        try {
          var st = fs.statSync(filePath);
          if (st.mtimeMs >= cutoff) {
            candidates.push({ filePath: filePath, mtimeMs: st.mtimeMs, mixed: mixed });
          }
        } catch (e) {
          // File disappeared between readdir and stat — skip it.
        }
      }
    });

    if (candidates.length === 0) return resolve([]);

    // Sort newest-first, then cap.
    candidates.sort(function (a, b) { return b.mtimeMs - a.mtimeMs; });
    if (candidates.length > MAX_CLI_SESSIONS) {
      candidates = candidates.slice(0, MAX_CLI_SESSIONS);
    }

    // Stage 2: promise pool — at most PARSE_CONCURRENCY concurrent parses.
    var results = [];
    var index = 0;      // next candidate to start
    var active = 0;     // currently running parseSessionFile calls
    var total = candidates.length;
    var done = 0;       // completed calls

    function finish() {
      results.sort(function (a, b) {
        var ta = a.lastActivity || "";
        var tb = b.lastActivity || "";
        return ta < tb ? 1 : ta > tb ? -1 : 0;
      });
      var seen = new Set();
      resolve(results.filter(function (s) { return seen.has(s.sessionId) ? false : !!seen.add(s.sessionId); }));
    }

    function schedule() {
      while (active < PARSE_CONCURRENCY && index < total) {
        const item = candidates[index++];
        active++;
        parseSessionFile(item.filePath, null, true).then(function (session) {
          if (session) {
            var other = item.mixed && session.cwd !== null && cwds.indexOf(utils.encodeCwd(session.cwd)) === -1;
            delete session.cwd;
            if (!other) results.push(session);
          }
          active--;
          done++;
          if (done === total) {
            finish();
          } else {
            schedule();
          }
        });
      }
    }

    schedule();
  });
}

/**
 * Extract user message text from a CLI JSONL content field.
 * Content can be a string or an array of content blocks.
 */
function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  var parts = [];
  for (var i = 0; i < content.length; i++) {
    if (content[i].type === "text" && content[i].text) {
      parts.push(content[i].text);
    }
  }
  return parts.join("");
}

/**
 * Read a full CLI session JSONL file and convert it to relay-compatible
 * history entries (user_message, delta, tool_start, tool_executing, tool_result).
 * Returns a Promise that resolves to an array of history entries, or to null
 * when the project has no conversation of this id under `home`.
 */
function readHistory(home, cwd, sessionId) {
  var filePath;
  try {
    filePath = conversationPlace.findConversation(home, cwd, sessionId);
  } catch (e) {
    // An id that is not a plain file name has no history to read.
    return Promise.resolve(null);
  }
  if (!filePath) return Promise.resolve(null);

  return new Promise(function (resolve) {
    var history = [];
    var stream;
    try {
      stream = fs.createReadStream(filePath, { encoding: "utf8" });
    } catch (e) {
      return resolve([]);
    }

    var rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    var toolCounter = 0;

    rl.on("line", function (line) {
      var obj;
      try { obj = JSON.parse(line); } catch (e) { return; }

      if (!obj.message) return;

      // User prompt
      if (obj.type === "user" && obj.message.role === "user") {
        // Skip tool_result records (they have type "user" but content is tool results)
        var content = obj.message.content;
        if (Array.isArray(content) && content.length > 0 && content[0].type === "tool_result") {
          return;
        }
        var text = extractText(content);
        if (text) {
          history.push({ type: "user_message", text: text });
        }
        return;
      }

      // Assistant message
      if (obj.message.role === "assistant" && Array.isArray(obj.message.content)) {
        for (var i = 0; i < obj.message.content.length; i++) {
          var block = obj.message.content[i];

          if (block.type === "text" && block.text) {
            history.push({ type: "delta", text: block.text });
          }

          if (block.type === "tool_use") {
            var toolId = "cli-tool-" + (++toolCounter);
            var toolName = block.name || "Tool";
            history.push({ type: "tool_start", id: toolId, name: toolName });
            history.push({
              type: "tool_executing",
              id: toolId,
              name: toolName,
              input: block.input || {},
            });
            // Emit ask_user_answered so the client re-enables input after replaying AskUserQuestion
            if (toolName === "AskUserQuestion") {
              history.push({ type: "ask_user_answered", toolId: toolId });
            }
            history.push({ type: "tool_result", id: toolId, content: "" });
          }
        }
      }
    });

    rl.on("close", function () {
      resolve(history);
    });

    rl.on("error", function () {
      resolve([]);
    });

    stream.on("error", function () {
      rl.close();
      resolve([]);
    });
  });
}

module.exports = {
  parseSessionFile: parseSessionFile,
  listSessions: listSessions,
  readHistory: readHistory,
};
