"use strict";
// Reads the files of a project and of a person's home. In os-users mode every
// read for a person is made by one process that runs as that person's account,
// so it gets what the account may read. Without that mode the console does the
// same work in its own process.
//
// A list of wants says what to read:
//   { file }                            one file
//   { dir, ext: [".md"] }               the files of a folder with these endings
//   { dir, sub: "name", contained }     the file of that name in each subfolder;
//                                       `contained` keeps a subfolder that leads
//                                       outside `dir` out
// Each answer is { text } or { entries: [{ name, dir, text }] }; what could not
// be read carries { code, why } instead of text.

var childProcess = require("child_process");
var fs = require("fs");
var path = require("path");
var osUsers = require("./os-users");

var LIMITS = { file: 4 * 1024 * 1024, total: 16 * 1024 * 1024 };
var TIMEOUT_MS = 10000;

// Handed to the account's process as source, so it uses nothing but its
// arguments.
function readWork(fs, path, contain, wants, limits) {
  var left = limits.total;

  // Opened without waiting, so a pipe or a device never holds the reader.
  function read(file) {
    var fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      var stat = fs.fstatSync(fd);
      if (stat.isDirectory()) return { code: "EISDIR", why: "EISDIR: illegal operation on a directory, read" };
      if (!stat.isFile()) return { code: "NOT_A_FILE", why: "it is not a regular file" };
      var max = Math.min(limits.file, left);
      var chunk = Buffer.alloc(65536);
      var parts = [];
      var length = 0;
      var got;
      while ((got = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        length += got;
        if (length > max) return { code: "TOO_LARGE", why: "it is too large" };
        parts.push(Buffer.from(chunk.subarray(0, got)));
      }
      left -= length;
      return { text: Buffer.concat(parts).toString("utf8") };
    } catch (e) {
      return { code: e.code, why: e.message };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  return wants.map(function (want) {
    if (want.file) return read(want.file);
    var listed;
    try {
      listed = fs.readdirSync(want.dir, { withFileTypes: true });
    } catch (e) {
      return { code: e.code, why: e.message };
    }
    var entries = [];
    listed.forEach(function (entry) {
      var dir = want.dir;
      var file;
      if (want.sub) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) return;
        dir = want.contained ? contain(want.dir, entry.name) : path.join(want.dir, entry.name);
        if (!dir) return;
        file = path.join(dir, want.sub);
      } else {
        if (!want.ext.some(function (ext) { return entry.name.endsWith(ext); })) return;
        file = path.join(dir, entry.name);
      }
      entries.push(Object.assign({ name: entry.name, dir: dir }, read(file)));
    });
    return { entries: entries };
  });
}

function containment() {
  // Required late: the skill lists are built on this module.
  return require("./sdk-skill-discovery").resolveContainedSkillDir;
}

function script() {
  return [
    containment().toString(),
    readWork.toString(),
    "var fs = require('fs'), path = require('path');",
    "var input = JSON.parse(fs.readFileSync(0, 'utf8'));",
    "process.stdout.write(JSON.stringify(readWork(fs, path, resolveContainedSkillDir, input.wants, input.limits)));",
  ].join("\n");
}

function logSkipped(answers, wants) {
  answers.forEach(function (answer, i) {
    (answer.entries || [answer]).forEach(function (one) {
      if (one.code !== "TOO_LARGE" && one.code !== "NOT_A_FILE") return;
      var file = wants[i].file || path.join(one.dir, wants[i].sub || one.name);
      console.warn("[person-files] left out " + file + ": " + one.why);
    });
  });
  return answers;
}

// Reads in the console's own process: for a console without os-users mode.
function readNow(wants) {
  return logSkipped(readWork(fs, path, containment(), wants, LIMITS), wants);
}

// A name as a folder listing gives it: never a path.
function isEntryName(name) {
  return typeof name === "string" && name !== "" && name !== "." && name !== ".." && name === path.basename(name);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The text of what was read, or why it was not: each a string where it is there.
function hasStrings(record) {
  return ["text", "code", "why"].every(function (key) { return record[key] === undefined || typeof record[key] === "string"; });
}

function isEntry(entry, want) {
  if (!isRecord(entry) || !hasStrings(entry) || !isEntryName(entry.name) || typeof entry.dir !== "string") return false;
  return !want.ext || want.ext.some(function (ext) { return entry.name.endsWith(ext); });
}

// Whether an answer has the shape its want asks for.
function isAnswerTo(answer, want) {
  if (!isRecord(answer) || !hasStrings(answer)) return false;
  if (want.file) return answer.entries === undefined;
  if (answer.text !== undefined) return false;
  return answer.entries === undefined ||
    (Array.isArray(answer.entries) && answer.entries.every(function (entry) { return isEntry(entry, want); }));
}

// The answers of a reading process. It runs as the person, so what it says is
// taken only in the shape that was asked for.
function answersIn(output, wants) {
  var answers = JSON.parse(output);
  var fits = Array.isArray(answers) && answers.length === wants.length &&
    wants.every(function (want, i) { return isAnswerTo(answers[i], want); });
  if (!fits) throw new SyntaxError("not an answer");
  return answers;
}

// What is answered when nothing was read: as if none of it were there.
function nothing(wants) {
  return wants.map(function () { return { code: "ENOENT", entries: [] }; });
}

var said = new Set();

// One line for each kind of file and reason.
function sayOnce(kind, why) {
  var line = "[person-files] " + kind + " not read: " + why;
  if (said.has(line)) return;
  said.add(line);
  console.warn(line);
}

/**
 * The person a read is for, in os-users mode: { info, home } of the account, or
 * { nobody: why } when no usable account can be named.
 * @param {?string} linuxUser the account the session or request runs as
 */
function personFor(linuxUser) {
  if (!linuxUser) return { nobody: "no Linux account is named for the read" };
  try {
    var info = osUsers.resolveOsUserInfo(linuxUser);
    if (!path.isAbsolute(info.home || "")) return { nobody: "the account " + linuxUser + " has no home folder" };
    return { info: info, home: info.home };
  } catch (e) {
    return { nobody: e.message };
  }
}

function howItEnded(error, stderr) {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return osUsers.howItFailed({ code: "ENOBUFS" });
  if (error.killed) return osUsers.howItFailed({ code: "ETIMEDOUT" });
  var status = typeof error.code === "number" ? error.code : undefined;
  return osUsers.howItFailed({ stderr: stderr, signal: error.signal, status: status, code: error.code });
}

/**
 * Reads as the person, without blocking the console. Never rejects and never
 * reads with the console's own rights: what could not be read is left out and
 * the log says why.
 * @param {object} who from personFor
 * @param {string} kind what is read, for the log
 * @param {object[]} wants
 * @returns {Promise<object[]>} one answer for each want
 */
function readAs(who, kind, wants) {
  if (who.nobody) {
    sayOnce(kind, who.nobody);
    return Promise.resolve(nothing(wants));
  }
  return new Promise(function (resolve) {
    function failed(why) {
      console.warn("[person-files] " + kind + " not read as " + who.info.user + ": " + why);
      resolve(nothing(wants));
    }
    try {
      var run = osUsers.asUser(who.info, process.execPath, ["-e", script()], {
        cwd: "/",
        encoding: "utf8",
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        // Room for the text as JSON writes it.
        maxBuffer: 4 * LIMITS.total,
      });
      var child = childProcess.execFile(run.command, run.args, run.options, function (error, stdout, stderr) {
        // Nothing thrown here has a caller to catch it.
        try {
          if (error) return failed(howItEnded(error, stderr));
          resolve(logSkipped(answersIn(stdout, wants), wants));
        } catch (e) {
          failed(osUsers.howItFailed(e));
        }
      });
      // A process that is already gone takes no input; its end is reported above.
      child.stdin.on("error", function () {});
      child.stdin.end(JSON.stringify({ wants: wants, limits: LIMITS }));
    } catch (e) {
      failed(e.message);
    }
  });
}

module.exports = {
  personFor: personFor,
  readNow: readNow,
  readAs: readAs,
  howItEnded: howItEnded,
  sayOnce: sayOnce,
  isEntryName: isEntryName,
};
