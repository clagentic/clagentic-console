var fs = require("fs");
var path = require("path");
var config = require("./config");

var DM_DIR = path.join(config.CONFIG_DIR, "dm");

// Ensure dm directory exists
function ensureDmDir() {
  fs.mkdirSync(DM_DIR, { recursive: true, mode: 0o700 });
  config.chmodSafe(DM_DIR, 0o700);
}

// The form of a user id, and of a conversation's key: two of them joined by a
// colon. A key names a file in DM_DIR, so it holds nothing that could name
// another place, and two ids stay short enough for one file name.
var USER_ID = "[A-Za-z0-9_-]{1,64}";
var USER_ID_RE = new RegExp("^" + USER_ID + "$");
var DM_KEY_RE = new RegExp("^" + USER_ID + ":" + USER_ID + "$");

function isUserId(id) {
  return typeof id === "string" && USER_ID_RE.test(id);
}

function isDmKey(key) {
  return typeof key === "string" && DM_KEY_RE.test(key);
}

// Generate deterministic DM key from two user IDs (sorted, order-independent)
function dmKey(userId1, userId2) {
  return [userId1, userId2].sort().join(":");
}

// File path for a DM conversation. Every read and write of one comes through
// here, so the key is checked here for every caller.
function dmFilePath(key) {
  if (!isDmKey(key)) throw new Error("dm: not a conversation key");
  // Replace : with _ for safe filename
  var resolved = path.join(DM_DIR, key.replace(/:/g, "_") + ".jsonl");
  // Second check: the resolved path stays within DM_DIR. path.resolve is used to
  // canonicalize both sides before comparison.
  var dmDirResolved = path.resolve(DM_DIR);
  if (!path.resolve(resolved).startsWith(dmDirResolved + path.sep) &&
      path.resolve(resolved) !== dmDirResolved) {
    throw new Error("dm: path traversal detected");
  }
  return resolved;
}

// Load DM history from JSONL file
function loadHistory(key) {
  var filePath = dmFilePath(key);
  if (!fs.existsSync(filePath)) return [];
  try {
    var content = fs.readFileSync(filePath, "utf8").trim();
    if (!content) return [];
    var lines = content.split("\n");
    var messages = [];
    for (var i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      try {
        messages.push(JSON.parse(lines[i]));
      } catch (e) {
        // skip malformed lines
      }
    }
    return messages;
  } catch (e) {
    return [];
  }
}

// Append a message to DM JSONL file
function appendMessage(key, message) {
  ensureDmDir();
  var filePath = dmFilePath(key);
  var line = JSON.stringify(message) + "\n";
  fs.appendFileSync(filePath, line);
}

// Open a DM conversation (find or create)
function openDm(userId1, userId2) {
  var key = dmKey(userId1, userId2);
  var history = loadHistory(key);
  return { dmKey: key, messages: history };
}

// Send a DM message
function sendMessage(key, fromUserId, text) {
  var message = {
    type: "dm_message",
    ts: Date.now(),
    from: fromUserId,
    text: text,
  };
  appendMessage(key, message);
  return message;
}

// Get list of all DM conversations for a user
// Returns: [{ dmKey, otherUserId, lastMessage, lastTs }]
function getDmList(userId) {
  ensureDmDir();
  var files;
  try {
    files = fs.readdirSync(DM_DIR).filter(function (f) {
      return f.endsWith(".jsonl");
    });
  } catch (e) {
    return [];
  }

  var dms = [];
  for (var i = 0; i < files.length; i++) {
    // Reconstruct dmKey from filename (replace _ back to :)
    var key = files[i].replace(".jsonl", "").replace(/_/g, ":");
    // A file whose name gives no key is not a conversation.
    if (!isDmKey(key)) continue;
    var parts = key.split(":");

    // Check if this user is a participant
    var idx = parts.indexOf(userId);
    if (idx === -1) continue;

    var otherUserId = parts[idx === 0 ? 1 : 0];

    // Get last message
    var messages = loadHistory(key);
    var lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;

    dms.push({
      dmKey: key,
      otherUserId: otherUserId,
      lastMessage: lastMessage ? lastMessage.text : null,
      lastTs: lastMessage ? lastMessage.ts : 0,
      messageCount: messages.length,
    });
  }

  // Sort by most recent activity
  dms.sort(function (a, b) {
    return b.lastTs - a.lastTs;
  });

  return dms;
}

module.exports = {
  isUserId: isUserId,
  isDmKey: isDmKey,
  dmKey: dmKey,
  dmFilePath: dmFilePath,
  openDm: openDm,
  sendMessage: sendMessage,
  getDmList: getDmList,
  DM_DIR: DM_DIR,
};

