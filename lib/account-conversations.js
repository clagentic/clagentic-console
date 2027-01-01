// account-conversations.js - what is done to Claude's conversations for a person
// in os-users mode. Each request is one process that runs as that person's
// account (account-conversations-process.js), so it reads and writes their own
// home with their own rights. The console takes the answer only in the shape
// that was asked for.

var childProcess = require("child_process");
var path = require("path");
var { isSafeSessionId } = require("./session-id");
var { logText } = require("./log-field");
var workerAccess = require("./yoke/adapters/worker-access");

var PROCESS_SCRIPT = path.join(__dirname, "account-conversations-process.js");

// The answer is held and parsed on the console's own thread, so both its size
// and the number of objects and lists in it are limited. The history of a very
// long conversation is some tens of megabytes; no other answer comes near.
var MAX_ANSWER_BYTES = 64 * 1024 * 1024;
var MAX_ANSWER_VALUES = 4 * 1000 * 1000;
var TIMEOUT_MS = 60000;
var MAX_TITLE_CHARS = 100;
var MAX_REASON_CHARS = 300;
// How many of one account's requests run at a time; each may hold an answer of
// the largest size in the console.
var MAX_AT_ONCE = 3;
// The widest time a Date holds.
var MAX_TIME_MS = 8.64e15;

// --- The console's side ---

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mustBe(fits) {
  if (!fits) throw new SyntaxError("not an answer");
}

// The named fields of a record that have the named type; the rest is dropped.
function fields(record, texts, numbers) {
  mustBe(isRecord(record));
  var out = {};
  texts.forEach(function (key) {
    if (record[key] === null || typeof record[key] === "string") out[key] = record[key];
  });
  (numbers || []).forEach(function (key) {
    if (typeof record[key] === "number" && Math.abs(record[key]) <= MAX_TIME_MS) out[key] = record[key];
    else mustBe(typeof record[key] !== "number");
  });
  return out;
}

// A value the console passes on whole: one nested too deep to be written again
// is refused here, where the refusal reaches the person who asked.
function canBeSent(value) {
  mustBe(typeof JSON.stringify(value) === "string");
  return value;
}

function listOf(value, one) {
  mustBe(Array.isArray(value));
  return value.map(one);
}

function sessionRow(row) {
  var out = fields(row, ["sessionId", "summary", "firstPrompt", "customTitle", "gitBranch"], ["createdAt", "lastModified"]);
  mustBe(isSafeSessionId(out.sessionId));
  return out;
}

function storedRow(row) {
  var out = fields(row, ["sessionId", "firstPrompt", "model", "gitBranch", "startTime", "lastActivity"]);
  mustBe(typeof out.sessionId === "string");
  return out;
}

function titleText(value) {
  mustBe(value === null || typeof value === "string");
  return value && value.slice(0, MAX_TITLE_CHARS);
}

// What cli-transcript-title.js readTitles answers, field by field.
function titleRead(result) {
  var out = fields(result, ["file", "id"], ["size", "offset"]);
  mustBe(typeof out.file === "string" && typeof out.id === "string" && out.size >= 0 && out.offset >= 0);
  out.custom = titleText(result.custom);
  out.ai = titleText(result.ai);
  out.aiTitles = listOf(result.aiTitles, function (title) { mustBe(typeof title === "string"); return titleText(title); });
  out.sidecar = null;
  if (result.sidecar !== null) {
    var sidecar = fields(result.sidecar, ["title", "by"]);
    mustBe(typeof sidecar.title === "string");
    out.sidecar = { title: titleText(sidecar.title), by: sidecar.by || null };
  }
  return out;
}

var HISTORY_FIELDS = {
  user_message: ["text"],
  delta: ["text"],
  tool_start: ["id", "name"],
  tool_executing: ["id", "name"],
  ask_user_answered: ["toolId"],
  tool_result: ["id", "content"],
};

function historyEntry(entry) {
  mustBe(isRecord(entry) && Object.prototype.hasOwnProperty.call(HISTORY_FIELDS, entry.type));
  var out = Object.assign({ type: entry.type }, fields(entry, HISTORY_FIELDS[entry.type]));
  if (entry.type === "tool_executing") out.input = isRecord(entry.input) ? canBeSent(entry.input) : {};
  return out;
}

var SHAPES = {
  list: function (result) { return listOf(result, sessionRow); },
  info: function (result) { return result === null ? null : sessionRow(result); },
  rename: function () { return null; },
  fork: function (result) {
    var out = fields(result, ["sessionId"]);
    mustBe(isSafeSessionId(out.sessionId));
    return out;
  },
  subagents: function (result) {
    return listOf(result, function (id) { mustBe(typeof id === "string"); return id; });
  },
  subagentMessages: function (result) {
    return listOf(result, function (message) { mustBe(isRecord(message)); return canBeSent(message); });
  },
  stored: function (result) { return listOf(result, storedRow); },
  history: function (result) { return result === null ? null : listOf(result, historyEntry); },
  title: function (result) { return result === null ? null : titleRead(result); },
};

function holdsTooMany(text) {
  var opening = /[[{]/g;
  for (var count = 0; opening.test(text); count++) {
    if (count === MAX_ANSWER_VALUES) return true;
  }
  return false;
}

function answerIn(op, output) {
  if (holdsTooMany(output)) throw Object.assign(new Error("too many values"), { code: "ENOBUFS" });
  var answer = JSON.parse(output);
  mustBe(isRecord(answer));
  if (typeof answer.failed === "string") return { failed: logText(answer.failed, MAX_REASON_CHARS) };
  return { result: SHAPES[op](answer.result) };
}

// The requests of each account that run now, and those that wait their turn.
var lines = new Map();

function inTurn(uid, work) {
  var line = lines.get(uid);
  if (!line) lines.set(uid, line = { running: 0, waiting: [] });
  function next() {
    while (line.running < MAX_AT_ONCE && line.waiting.length) line.waiting.shift()();
    if (!line.running) lines.delete(uid);
  }
  return new Promise(function (resolve, reject) {
    line.waiting.push(function () {
      line.running++;
      // Its place is given up however it ends, so that none who waits is lost.
      new Promise(function (done) { done(work()); })
        .finally(function () { line.running--; next(); })
        .then(resolve, reject);
    });
    next();
  });
}

// One process of the account for one request.
function ask(who, op, request) {
  // Required here: os-users is not needed until a request is made.
  var osUsers = require("./os-users");
  var { howItEnded } = require("./person-files");
  return new Promise(function (resolve, reject) {
    function failed(why) {
      reject(new Error("The conversation could not be reached as " + who.info.user + ": " + logText(why, MAX_REASON_CHARS)));
    }
    // The account reads the script and what it loads where they are installed.
    workerAccess.prepareWorkerAccess(PROCESS_SCRIPT);
    var spawn = osUsers.asUser(who.info, process.execPath, [PROCESS_SCRIPT], {
      cwd: "/",
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: MAX_ANSWER_BYTES,
    });
    var child = childProcess.execFile(spawn.command, spawn.args, spawn.options, function (error, stdout, stderr) {
      // Nothing thrown here has a caller to catch it.
      try {
        if (error) return failed(howItEnded(error, stderr));
        var answer = answerIn(op, stdout);
        if (answer.failed !== undefined) return reject(new Error(answer.failed));
        resolve(answer.result);
      } catch (e) {
        // Whatever else is wrong with it, it is not an answer to the request.
        failed(osUsers.howItFailed(e.code === "ENOBUFS" ? e : { name: "SyntaxError" }));
      }
    });
    // A process that is already gone takes no input; its end is reported above.
    child.stdin.on("error", function () {});
    child.stdin.end(JSON.stringify(Object.assign({}, request, { op: op })));
  });
}

/**
 * Runs one request as the person, without blocking the console; an account's
 * requests beyond a few wait their turn. Rejects when it could not be done;
 * nothing is ever done with the console's own rights instead.
 * @param {object} who from person-files.personFor, naming an account
 * @param {string} op list, info, rename, fork, subagents, subagentMessages,
 *   stored, history or title
 * @param {object} request what the work takes
 * @returns {Promise<*>} the answer in the shape of `op`
 */
function run(who, op, request) {
  if (who.nobody) return Promise.reject(new Error(who.nobody));
  return inTurn(who.info.uid, function () { return ask(who, op, request); });
}

module.exports = { run: run };
