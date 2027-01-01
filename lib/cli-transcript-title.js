// cli-transcript-title.js - reads the titles Claude Code holds for a session:
// the records in its transcript and the file it keeps beside it.
//
// The CLI appends records of these shapes to <claudeDir>/projects/<cwd>/<id>.jsonl,
// and the last one of a type wins:
//
//   {"type":"ai-title","aiTitle":"...","sessionId":"<id>"}          its own title
//   {"type":"custom-title","customTitle":"...","sessionId":"<id>"}  a name given
//       by /rename, by a hook, or through the SDK
//
// /rename and a hook also write <transcript folder>/<id>/custom-title.json,
// {customTitle, by, at}, which says who gave the name. That file is not
// documented and older releases do not write it. The SDK message stream carries
// none of this, so the files are the only source. Nothing here writes to them.

var fs = require("fs");
var path = require("path");
var conversationPlace = require("./conversation-place");
var { isSafeSessionId, sessionPathWithin } = require("./session-id");

// A transcript can be large. One read takes at most this much of its end; a
// later read takes only what was appended.
var CHUNK_BYTES = 64 * 1024;
var MAX_SCAN_BYTES = 16 * 1024 * 1024;
var MAX_SIDECAR_BYTES = 64 * 1024;
var MAX_TITLE_CHARS = 100;
var MAX_AI_TITLES = 500;

var NEWLINE = 0x0a;

function normalize(title) {
  if (typeof title !== "string") return null;
  var t = title.replace(/\s+/g, " ").trim();
  return t ? t.substring(0, MAX_TITLE_CHARS).trim() : null;
}

function takeLine(line, sessionId, into) {
  if (line.indexOf('-title"') === -1) return;
  var obj;
  try { obj = JSON.parse(line); } catch (e) { return; }
  // A record naming another session is not this session's title.
  if (!obj || (obj.sessionId && obj.sessionId !== sessionId)) return;
  if (obj.type === "custom-title") {
    into.custom = normalize(obj.customTitle) || into.custom;
  } else if (obj.type === "ai-title") {
    var title = normalize(obj.aiTitle);
    if (!title) return;
    into.ai = title;
    if (into.aiTitles.indexOf(title) === -1) into.aiTitles.push(title);
    if (into.aiTitles.length > MAX_AI_TITLES) into.aiTitles.shift();
  }
}

// The start of a small regular file, or null when it is something else or holds
// more than `max` bytes. One handle is asked and read, so the limit holds for a
// file that is replaced or grows meanwhile.
async function readSmallFile(file, max) {
  // Non-blocking: opening a named pipe would otherwise wait for its writer.
  var fh = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    if (!(await fh.stat()).isFile()) return null;
    var buf = Buffer.alloc(max + 1);
    var length = 0;
    while (length < buf.length) {
      var read = (await fh.read(buf, length, buf.length - length, length)).bytesRead;
      if (!read) break;
      length += read;
    }
    return length > max ? null : buf.toString("utf8", 0, length);
  } finally {
    await fh.close();
  }
}

// The sidecar's { title, by }, or null when there is none that can be used.
function readSidecar(transcriptDir, sessionId) {
  if (!isSafeSessionId(sessionId)) return Promise.resolve(null);
  var file = path.join(transcriptDir, sessionId, "custom-title.json");
  return readSmallFile(file, MAX_SIDECAR_BYTES).then(function (raw) {
    var obj = raw === null ? null : JSON.parse(raw);
    var title = obj ? normalize(obj.customTitle) : null;
    if (!title || (obj.by !== undefined && obj.by !== null && typeof obj.by !== "string")) return null;
    return { title: title, by: obj.by || null };
  }).catch(function () { return null; });
}

async function scanTitles(fh, filePath, sessionId, from) {
  var st = await fh.stat();
  var fileId = st.dev + ":" + st.ino;
  // A file that became shorter or was replaced is read anew.
  var goesOn = !!from && from.file === filePath && from.id === fileId && st.size >= from.size;
  var out = {
    file: filePath,
    id: fileId,
    size: st.size,
    offset: 0,
    custom: goesOn ? from.custom : null,
    ai: goesOn ? from.ai : null,
    aiTitles: goesOn ? from.aiTitles.slice() : [],
  };
  var pos = goesOn ? from.offset : 0;
  // Set while the read is inside a line that began before it.
  var skipping = false;
  if (st.size - pos > MAX_SCAN_BYTES) {
    // One byte early, so a window that starts on a line keeps that line.
    pos = st.size - MAX_SCAN_BYTES - 1;
    skipping = true;
  }
  out.offset = pos;
  // Lines are split on bytes so a multibyte character cut by a chunk edge is
  // never decoded half-way.
  var pieces = [];
  while (pos < st.size) {
    var chunk = Buffer.alloc(Math.min(CHUNK_BYTES, st.size - pos));
    var read = (await fh.read(chunk, 0, chunk.length, pos)).bytesRead;
    if (!read) break;
    chunk = chunk.subarray(0, read);
    var start = 0;
    for (var nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, start)) {
      if (!skipping) {
        pieces.push(chunk.subarray(start, nl));
        takeLine(Buffer.concat(pieces).toString("utf8"), sessionId, out);
      }
      skipping = false;
      pieces = [];
      start = nl + 1;
      out.offset = pos + start;
    }
    if (!skipping && start < chunk.length) pieces.push(chunk.subarray(start));
    pos += read;
  }
  // A last line without its newline counts, and is read again next time.
  if (pieces.length) takeLine(Buffer.concat(pieces).toString("utf8"), sessionId, out);
  return out;
}

// What the transcript at filePath holds for sessionId, or null when it cannot be
// read: { file, id, size, offset, custom, ai, aiTitles, sidecar }. `from` is what
// an earlier call answered; with it only what was appended since is read.
function readTitles(filePath, sessionId, from) {
  return fs.promises.open(filePath, "r").then(async function (fh) {
    var out;
    try { out = await scanTitles(fh, filePath, sessionId, from); }
    finally { await fh.close(); }
    out.sidecar = await readSidecar(path.dirname(filePath), sessionId);
    return out;
  }).catch(function () { return null; });
}

// The latest ai-title in the transcript, or null.
function readLatestAiTitle(filePath, sessionId) {
  return readTitles(filePath, sessionId).then(function (titles) { return titles ? titles.ai : null; });
}

// The fallback sweep reads the projects directory and stats one path per
// project, and findTranscript runs on every turn result. Two bounded memos keep
// that to one sweep per (claudeDir, sessionId): the path a sweep resolved
// (re-verified with one stat on reuse), and the time of a sweep that found
// nothing (no new sweep until retryMs has passed, so a transcript written later
// is still found). Insertion order makes the oldest entry the first key.
var limits = {
  maxEntries: 512,
  retryMs: 60 * 1000,
  now: function () { return Date.now(); },
};
var hits = new Map();
var misses = new Map();

function remember(memo, key, value) {
  memo.delete(key);
  memo.set(key, value);
  while (memo.size > limits.maxEntries) memo.delete(memo.keys().next().value);
}

// Finds <claudeDir>/projects/*/<sessionId>.jsonl. The directory named for a
// cwd in cwds is tried first; any other project directory is searched after,
// because the CLI names the directory for the cwd the query ran in.
// Resolves the path or null.
function findTranscript(claudeDir, cwds, sessionId) {
  if (!isSafeSessionId(sessionId)) return Promise.resolve(null);
  var projectsDir = path.join(claudeDir, "projects");

  function exists(p) {
    return fs.promises.stat(p).then(function (st) { return st.isFile(); }, function () { return false; });
  }

  var tried = {};
  var candidates = [];
  (cwds || []).forEach(function (c) {
    if (typeof c !== "string" || !c) return;
    var names = conversationPlace.folderNames(c);
    [names.written].concat(names.older).forEach(function (name) {
      var dir = path.join(projectsDir, name);
      if (!tried[dir]) { tried[dir] = true; candidates.push(dir); }
    });
  });

  function tryDirs(i) {
    if (i >= candidates.length) return Promise.resolve(null);
    var p = sessionPathWithin(candidates[i], sessionId, ".jsonl");
    return exists(p).then(function (ok) { return ok ? p : tryDirs(i + 1); });
  }

  var key = claudeDir + "\0" + sessionId;

  // The sweep over every project directory. The result, hit or miss, is
  // memoized so a session whose transcript is outside its cwd's directory does
  // not pay for the sweep on every turn.
  function fullScan() {
    return fs.promises.readdir(projectsDir).then(function (names) {
      function next(i) {
        if (i >= names.length) return Promise.resolve(null);
        var dir = path.join(projectsDir, names[i]);
        if (tried[dir]) return next(i + 1);
        var p = sessionPathWithin(dir, sessionId, ".jsonl");
        return exists(p).then(function (ok) { return ok ? p : next(i + 1); });
      }
      return next(0);
    }, function () { return null; }).then(function (found) {
      if (found) {
        remember(hits, key, found);
        misses.delete(key);
      } else {
        remember(misses, key, limits.now());
      }
      return found;
    });
  }

  // The cwd directories are always tried first, so a transcript that appears in
  // the cwd's own directory still wins over a memoized fallback path.
  return tryDirs(0).then(function (hit) {
    if (hit) return hit;
    var memo = hits.get(key);
    if (memo) {
      return exists(memo).then(function (ok) {
        if (ok) return memo;
        hits.delete(key);
        return fullScan();
      });
    }
    var missedAt = misses.get(key);
    if (missedAt !== undefined && limits.now() - missedAt < limits.retryMs) return null;
    return fullScan();
  });
}

module.exports = {
  normalizeTitle: normalize,
  readTitles: readTitles,
  readLatestAiTitle: readLatestAiTitle,
  findTranscript: findTranscript,
  // Test seams: the bounds and clock are module values, not settings.
  limits: limits,
  resetMemo: function () { hits.clear(); misses.clear(); },
  memoSizes: function () { return { hits: hits.size, misses: misses.size }; },
};
