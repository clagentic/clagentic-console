// The three files a loop runs: PROMPT.md, JUDGE.md and LOOP.json. They are read
// here once, so that what is compared, what is shown and what runs are the same
// bytes, and the fingerprint is made of exactly those.

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var { logSwallowed } = require("./log-swallowed");

var NAMES = ["PROMPT.md", "JUDGE.md", "LOOP.json"];

// A file that is there and cannot be read, or is no regular file.
var UNREADABLE = false;

// Without blocking, so that a named pipe in a file's place is not waited for.
var READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
var WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NONBLOCK;

// The bytes of a regular file; null when there is none; UNREADABLE otherwise.
function readBytes(dir, name) {
  var fd = null;
  try {
    fd = fs.openSync(path.join(dir, name), READ_FLAGS);
    return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd) : UNREADABLE;
  } catch (e) {
    // A missing file is the normal answer and is not logged.
    logSwallowed("ralph-loop", name + " read", e, { missingOk: true });
    return e.code === "ENOENT" ? null : UNREADABLE;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// A missing file, an empty one and an unreadable one give different fingerprints.
function fingerprintOf(bytes) {
  var hash = crypto.createHash("sha256");
  bytes.forEach(function (b) {
    if (!Buffer.isBuffer(b)) {
      hash.update(b === null ? "-;" : "!;");
      return;
    }
    hash.update("+" + b.length + ":");
    hash.update(b);
  });
  return hash.digest("hex");
}

function fromBytes(bytes) {
  var text = bytes.map(function (b) { return Buffer.isBuffer(b) ? b.toString("utf8") : null; });
  var config = {};
  if (text[2] !== null) {
    try { config = JSON.parse(text[2]) || {}; } catch (e) { logSwallowed("ralph-loop", "LOOP.json parse", e); }
  }
  return {
    prompt: text[0],
    judge: text[1],
    loopJson: text[2],
    config: config,
    empty: bytes.every(function (b) { return b === null; }),
    fingerprint: fingerprintOf(bytes),
    bytes: bytes,
  };
}

// The files in `dir`; with no folder, none.
function read(dir) {
  return fromBytes(NAMES.map(function (name) { return dir ? readBytes(dir, name) : null; }));
}

// The files as they are once the given texts are written over `files`.
// `change` may hold prompt, judge, loopJson and settings (kept inside LOOP.json).
function withChange(files, change) {
  var bytes = files.bytes.slice();
  if (change.prompt !== undefined) bytes[0] = Buffer.from(change.prompt, "utf8");
  if (change.judge !== undefined) bytes[1] = Buffer.from(change.judge, "utf8");
  if (change.loopJson !== undefined) bytes[2] = Buffer.from(change.loopJson, "utf8");
  if (change.settings !== undefined) {
    var json = Object.assign({}, files.config, { settings: change.settings });
    bytes[2] = Buffer.from(JSON.stringify(json, null, 2), "utf8");
  }
  return fromBytes(bytes);
}

// Writes the files of `after` that differ from those of `before`.
function writeChanged(dir, before, after) {
  NAMES.forEach(function (name, i) {
    if (after.bytes[i] !== before.bytes[i]) fs.writeFileSync(path.join(dir, name), after.bytes[i], { flag: WRITE_FLAGS });
  });
}

var cache = new Map();

// For what a list shows only, where the same folders are asked about again and
// again: the files are read anew when their stat values change. A start always
// reads them with read().
function listed(dir) {
  var key = NAMES.map(function (name) {
    try {
      var s = fs.statSync(path.join(dir, name));
      return [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(",");
    } catch (e) {
      logSwallowed("ralph-loop", name + " stat", e, { missingOk: true });
      return "-";
    }
  }).join("|");
  var hit = cache.get(dir);
  if (hit && hit.key === key) return hit.files;
  var files = read(dir);
  cache.set(dir, { key: key, files: { empty: files.empty, fingerprint: files.fingerprint } });
  return files;
}

module.exports = {
  read: read,
  withChange: withChange,
  writeChanged: writeChanged,
  listed: listed,
};
