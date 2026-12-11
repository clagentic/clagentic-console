// lib/cli/schedule-input-subcommands.js
//
// `clagentic-console schedule-input create | list | delete`: schedule text to be
// sent into a console session later, once or on a repeat that always has an end,
// through the running daemon's IPC socket. The same scheduled input the clock
// button in the browser makes: a record made here shows in that list, and the
// reverse. Each verb prints the daemon's result as JSON on stdout.
//
// Flag/value pairs only, so each command shape can be allow-listed:
//
//   schedule-input create --session <id> [--project <slug>]
//        (--in <dur> | --at <time> | --every <dur> (--until <time> | --count <n>))
//        (--prompt <text|-> | --prompt-file <path>)
//   schedule-input list   [--session <id>] [--project <slug>] [--state armed|done|ended|any]
//   schedule-input delete --id <id> [--project <slug>]
//
// <dur> is a number of minutes or a run of s, m, h and d parts (90, 10m, 1h30m).
// <time> is a local HH:MM, a local YYYY-MM-DDTHH:MM, or an ISO 8601 date-time
// with Z or an offset (YYYY-MM-DDTHH:MM[:SS]Z, +HH:MM, -HH:MM, +HHMM, -HHMM),
// which is that exact instant in any time zone; an HH:MM already past today
// means tomorrow. The times are resolved here and the daemon is sent absolute
// times. Every resolved time is printed both local (*Local) and in UTC (*Utc).
//
// Exit codes (the same pattern as open-session and send-input):
//   0  done (scheduled, listed, deleted)
//   1  refused, error, or not found

var senderRef = require("../sender-ref");
var { LIMITS, isCount } = require("../scheduled-input/records");
var { requestDaemon, withSenderRef, EXIT } = require("./session-subcommands");
var { parseDuration } = require("./duration");
var { loadPrompt } = require("./prompt-text");
var agentUsage = require("./agent-usage");
var compact = require("./compact-output");

// --- The time inputs: a duration ("10m", "1h30m"), a local clock time ("20:01")
// and a local date-time ("2026-03-01T20:01"). Pure: each takes the current time
// as an argument. The browser client carries a small mirror of resolveClockTime
// (lib/public/modules/schedule-time.js) because it cannot load this CommonJS
// file; test/scheduled-input-client.test.js feeds both the same cases.

var CLOCK_RE = /^(\d{1,2}):(\d{2})$/;
var DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/;
// YYYY-MM-DDTHH:MM[:SS[.fff]] then Z, +HH:MM, -HH:MM, +HHMM or -HHMM.
var OFFSET_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;

var ACCEPTED_FORMS = "use HH:MM or YYYY-MM-DDTHH:MM in local time, or YYYY-MM-DDTHH:MM[:SS] with Z or an offset such as +02:00 or -0500";

// Every refusal ends with the accepted forms, so a caller never has to guess
// what to type next. `reason` is the specific detail, when there is one.
function refuse(message, reason) {
  return { error: message + " (" + (reason ? reason + "; " : "") + ACCEPTED_FORMS + ")" };
}

function validClock(hours, minutes) {
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

// A local clock time resolves to its next occurrence strictly after `now`: a
// time that has passed today means tomorrow. A full local date-time is taken as
// given and must lie in the future. Returns { ms, tomorrow } or { error }.
function resolveClockTime(raw, now) {
  var text = typeof raw === "string" ? raw.trim() : "";
  var clock = CLOCK_RE.exec(text);
  if (clock) {
    var h = parseInt(clock[1], 10);
    var m = parseInt(clock[2], 10);
    if (!validClock(h, m)) return refuse("not a time of day: " + JSON.stringify(text), "the time of day is 00:00 to 23:59");
    var candidate = new Date(now);
    candidate.setHours(h, m, 0, 0);
    var tomorrow = false;
    if (candidate.getTime() <= now) {
      // setDate keeps the wall-clock time across a daylight-saving change.
      candidate.setDate(candidate.getDate() + 1);
      tomorrow = true;
    }
    return { ms: candidate.getTime(), tomorrow: tomorrow };
  }
  var zoned = OFFSET_DATE_TIME_RE.exec(text);
  if (zoned) return resolveOffsetDateTime(zoned, text, now);
  var full = DATE_TIME_RE.exec(text);
  if (full) {
    var y = parseInt(full[1], 10);
    var mo = parseInt(full[2], 10);
    var d = parseInt(full[3], 10);
    var hh = parseInt(full[4], 10);
    var mm = parseInt(full[5], 10);
    // The fields are checked as typed: Date() carries an out-of-range minute or
    // hour into the next hour or day, so a check after construction cannot tell
    // 20:99 from 21:39.
    if (!validClock(hh, mm)) return refuse("not a date and time: " + JSON.stringify(text), "the time of day must be 00:00 to 23:59");
    var when = new Date(y, mo - 1, d, hh, mm, 0, 0);
    // Every field must come back unchanged, which also refuses a day the month
    // lacks and a wall-clock time that a daylight-saving change skips.
    var roundTrips = when.getFullYear() === y && when.getMonth() === mo - 1 && when.getDate() === d
      && when.getHours() === hh && when.getMinutes() === mm;
    if (!roundTrips) return refuse("not a date and time: " + JSON.stringify(text));
    if (when.getTime() <= now) return refuse("that date and time has already passed: " + JSON.stringify(text));
    return { ms: when.getTime(), tomorrow: false };
  }
  return refuse("not a time: " + JSON.stringify(text.slice(0, 40)));
}

// An ISO 8601 date-time that names its own offset is one fixed instant, whatever
// the host's time zone. Fields are checked as typed, as for the local form, so a
// carried-over minute, hour or day is refused rather than shifted.
function resolveOffsetDateTime(match, text, now) {
  var y = parseInt(match[1], 10);
  var mo = parseInt(match[2], 10);
  var d = parseInt(match[3], 10);
  var hh = parseInt(match[4], 10);
  var mm = parseInt(match[5], 10);
  var ss = match[6] === undefined ? 0 : parseInt(match[6], 10);
  // Truncated to milliseconds, never rounded: .9999 must stay .999, not carry to 1000.
  var fraction = match[7] === undefined ? 0 : parseInt((match[7] + "00").slice(0, 3), 10);
  var zone = match[8];
  var offsetMinutes = 0;
  if (zone !== "Z") {
    var offsetHours = parseInt(zone.slice(1, 3), 10);
    var offsetMins = parseInt(zone.slice(-2), 10);
    if (offsetHours > 23 || offsetMins > 59) {
      return refuse("not a date and time: " + JSON.stringify(text), "the offset must be Z or +/-HH:MM, up to 23:59");
    }
    offsetMinutes = (zone[0] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMins);
  }
  if (!validClock(hh, mm) || ss > 59) {
    return refuse("not a date and time: " + JSON.stringify(text), "the time of day must be 00:00:00 to 23:59:59");
  }
  var wall = new Date(Date.UTC(y, mo - 1, d, hh, mm, ss, 0));
  var roundTrips = wall.getUTCFullYear() === y && wall.getUTCMonth() === mo - 1 && wall.getUTCDate() === d
    && wall.getUTCHours() === hh && wall.getUTCMinutes() === mm;
  if (!roundTrips) return refuse("not a date and time: " + JSON.stringify(text));
  var ms = wall.getTime() + fraction - offsetMinutes * 60000;
  if (ms <= now) return refuse("that date and time has already passed: " + JSON.stringify(text));
  return { ms: ms, tomorrow: false };
}

function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

// "2026-03-01 20:01" in the host's local time: the unambiguous absolute form
// printed beside every resolved time.
function formatLocal(ms) {
  var d = new Date(ms);
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
}

// The same instant as ISO 8601 with Z, without a zero fraction: the form crew
// records and usage reset times already use, printed beside every *Local field.
function formatUtc(ms) {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

var SUBCOMMANDS = Object.freeze(["create", "list", "delete"]);

var FLAGS = {
  "--session": "sessionId",
  "--project": "projectSlug",
  "--in": "in",
  "--at": "at",
  "--every": "every",
  "--until": "until",
  "--count": "count",
  "--prompt": "prompt",
  "--prompt-file": "promptFile",
  "--id": "id",
  "--state": "state",
};

// Flags that take no value, kept apart from FLAGS as in session-subcommands.js.
var SWITCHES = {
  "--verbose": "verbose",
};

var ALLOWED = {
  create: ["sessionId", "projectSlug", "in", "at", "every", "until", "count", "prompt", "promptFile"],
  list: ["sessionId", "projectSlug", "state", "verbose"],
  delete: ["id", "projectSlug"],
};

var USAGE = {};
SUBCOMMANDS.forEach(function (sub) {
  USAGE[sub] = agentUsage.usageLine("schedule-input " + sub);
});

var IPC_COMMAND = {
  create: "schedule_input_create",
  list: "schedule_input_list",
  delete: "schedule_input_delete",
};

var COUNT_RE = /^\d+$/;

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function given(parsed, key) {
  return parsed[key] !== undefined;
}

// The timing flags of create, resolved against `now` (ms). Returns
// { fields, resolved } or { error }: fields go to the daemon, resolved says what
// the times came to (absolute, local, and whether a clock time rolled to
// tomorrow).
function resolveTiming(parsed, now) {
  var shapes = ["in", "at", "every"].filter(function (k) { return given(parsed, k); });
  if (shapes.length !== 1) return { error: "Give exactly one of --in, --at or --every" };
  var shape = shapes[0];
  var resolved = {};

  if (shape !== "every") {
    if (given(parsed, "until") || given(parsed, "count")) return { error: "--until and --count belong to --every" };
    if (shape === "in") {
      var dur = parseDuration(parsed.in);
      if (dur.error) return { error: "--in: " + dur.error };
      resolved.at = now + dur.ms;
    } else {
      var when = resolveClockTime(parsed.at, now);
      if (when.error) return { error: "--at: " + when.error };
      resolved.at = when.ms;
      resolved.tomorrow = when.tomorrow;
    }
    return { fields: { at: resolved.at }, resolved: { at: resolved.at, atLocal: formatLocal(resolved.at), atUtc: formatUtc(resolved.at), tomorrow: !!resolved.tomorrow } };
  }

  var every = parseDuration(parsed.every);
  if (every.error) return { error: "--every: " + every.error };
  if (given(parsed, "until") === given(parsed, "count")) {
    return { error: "A repeat needs an end: give exactly one of --until or --count" };
  }
  var fields = { every: every.ms };
  var out = { every: every.ms, firstAt: now + every.ms, firstAtLocal: formatLocal(now + every.ms), firstAtUtc: formatUtc(now + every.ms) };
  if (given(parsed, "until")) {
    var until = resolveClockTime(parsed.until, now);
    if (until.error) return { error: "--until: " + until.error };
    fields.until = until.ms;
    out.until = until.ms;
    out.untilLocal = formatLocal(until.ms);
    out.untilUtc = formatUtc(until.ms);
    out.tomorrow = until.tomorrow;
  } else {
    var count = COUNT_RE.test(parsed.count) ? Number(parsed.count) : NaN;
    if (!isCount(count)) return { error: "--count must be a whole number from 1 to " + LIMITS.MAX_COUNT };
    fields.count = count;
    out.count = fields.count;
  }
  return { fields: fields, resolved: out };
}

// Parses the arguments after the subcommand. Returns { request, resolved } or
// { error }. Pure: reading a "-" prompt from stdin or a --prompt-file is the
// handler's job. env supplies the calling session's project as the default.
function parseScheduleArgs(sub, args, now, env) {
  if (!has(ALLOWED, sub)) return { error: "Unknown schedule-input command: " + sub };
  var allowed = ALLOWED[sub];
  var parsed = {};
  for (var i = 0; i < args.length; i++) {
    if (has(SWITCHES, args[i])) {
      var switchKey = SWITCHES[args[i]];
      if (allowed.indexOf(switchKey) === -1) return { error: "Unknown option for schedule-input " + sub + ": " + args[i] };
      if (given(parsed, switchKey)) return { error: "Option given twice: " + args[i] };
      parsed[switchKey] = true;
      continue;
    }
    var key = has(FLAGS, args[i]) ? FLAGS[args[i]] : null;
    if (!key || allowed.indexOf(key) === -1) return { error: "Unknown option for schedule-input " + sub + ": " + args[i] };
    if (i + 1 >= args.length) return { error: "Missing value for " + args[i] };
    if (given(parsed, key)) return { error: "Option given twice: " + args[i] };
    parsed[key] = args[++i];
  }

  var request = { cmd: IPC_COMMAND[sub] };
  if (given(parsed, "projectSlug")) request.projectSlug = parsed.projectSlug;

  if (sub === "delete") {
    if (!given(parsed, "id")) return { error: "Missing required option --id" };
    request.id = parsed.id;
    return { request: request };
  }

  if (sub === "list") {
    if (given(parsed, "sessionId")) request.sessionId = parsed.sessionId;
    if (given(parsed, "state")) request.state = parsed.state;
    return { request: request, verbose: !!parsed.verbose };
  }

  if (!given(parsed, "sessionId")) return { error: "Missing required option --session" };
  request.sessionId = parsed.sessionId;
  // The session's own project when the caller is a console session and names none.
  if (!request.projectSlug) {
    var ref = senderRef.fromEnv(env);
    if (ref) request.projectSlug = ref.project;
  }
  if (!request.projectSlug) return { error: "Missing required option --project (this shell is not inside a console session)" };
  if (given(parsed, "prompt") === given(parsed, "promptFile")) {
    return { error: "Give the text one way only: --prompt <text|-> or --prompt-file <path>" };
  }
  if (given(parsed, "prompt")) request.prompt = parsed.prompt;
  else request.promptFile = parsed.promptFile;
  var timing = resolveTiming(parsed, now);
  if (timing.error) return { error: timing.error };
  Object.assign(request, timing.fields);
  return { request: request, resolved: timing.resolved };
}

// Says, beside the daemon's answer, what the times came to in the caller's own
// local time, so a clock time that rolled to tomorrow is plain to see.
function withResolved(res, resolved) {
  if (res && res.ok && resolved) res.resolved = resolved;
  return res;
}

function exitCodeFor(res) {
  return res && res.ok ? EXIT.OK : EXIT.FAILED;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

// What `schedule-input list` prints: compact rows, or the whole answer with --verbose.
function presentResult(sub, res, verbose) {
  return sub === "list" && !verbose ? compact.compactScheduled(res) : res;
}

// Help is answered before anything is parsed: `schedule-input --help` for the
// three call shapes, `schedule-input <sub> --help` for one. Returns the text, or
// null when help was not asked for.
function helpFor(args) {
  if (args.length === 0) return null;
  var sub = args[0];
  if (sub === "-h" || sub === "--help") return agentUsage.scheduleHelpText();
  if (SUBCOMMANDS.indexOf(sub) === -1) return null;
  return agentUsage.wantsHelp(args.slice(1), Object.keys(FLAGS)) ? agentUsage.helpText("schedule-input " + sub) : null;
}

function runScheduleInput(args) {
  var help = helpFor(args);
  if (help !== null) {
    console.log(help);
    process.exitCode = EXIT.OK;
    return;
  }
  var sub = args[0];
  if (SUBCOMMANDS.indexOf(sub) === -1) {
    console.error("Unknown schedule-input command: " + String(sub));
    fail("Usage: clagentic-console schedule-input (" + SUBCOMMANDS.join(" | ") + ") ...");
    return;
  }
  var parsed = parseScheduleArgs(sub, args.slice(1), Date.now(), process.env);
  if (parsed.error) {
    console.error(parsed.error);
    fail(USAGE[sub]);
    return;
  }
  var request = parsed.request;
  if (sub === "create") {
    var promptError = loadPrompt(request);
    if (promptError) { fail(promptError); return; }
    withSenderRef(request, process.env);
  }
  requestDaemon(request).then(function (res) {
    console.log(JSON.stringify(presentResult(sub, withResolved(res, parsed.resolved), parsed.verbose), null, 2));
    // Not process.exit: on a pipe it can cut the JSON off before stdout drains.
    process.exitCode = exitCodeFor(res);
  });
}

module.exports = {
  parseDuration: parseDuration,
  resolveClockTime: resolveClockTime,
  formatLocal: formatLocal,
  formatUtc: formatUtc,
  parseScheduleArgs: parseScheduleArgs,
  loadPrompt: loadPrompt,
  withResolved: withResolved,
  exitCodeFor: exitCodeFor,
  runScheduleInput: runScheduleInput,
  presentResult: presentResult,
  helpFor: helpFor,
  USAGE: USAGE,
};
