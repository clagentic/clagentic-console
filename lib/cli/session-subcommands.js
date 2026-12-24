// lib/cli/session-subcommands.js
//
// `clagentic-console open-session`, `send-input`, `end-session`, `answer-prompt`,
// `list-sessions` and `list-outbound`: open a session in a project, send input
// to one, stand one down, answer one of its pending prompts, list the sessions, or list what one session sent out, through the running daemon's IPC
// socket. Each prints the daemon's result as JSON on stdout.
//
// Exit codes (documented in docs/guides/AGENT-GUIDE.md):
//   0  the request was acted on (opened, delivered, resumed-and-delivered, listed,
//      ended, already-ended)
//   1  refused, error, or not-found for a request that named a session id
//   3  ambiguous: an address named several sessions (or, for list-outbound, a
//      session id several projects hold); the candidates are in the JSON
//   4  not-found for a request that gave an address (--to) or --reply

var path = require("path");

var { loadConfig, socketPath, daemonAccessAsync } = require("../config");
var { sendIPCCommand } = require("../ipc");
var senderRef = require("../sender-ref");
var { parseDuration } = require("./duration");
var { loadPrompt } = require("./prompt-text");
var agentUsage = require("./agent-usage");
var compact = require("./compact-output");

// A resumed session starts a runtime before the call answers: longer than the
// IPC default.
var IPC_TIMEOUT_MS = 30000;

var EXIT = Object.freeze({ OK: 0, FAILED: 1, AMBIGUOUS: 3, NOT_FOUND_BY_ADDRESS: 4 });

var FLAGS = {
  "--project": "projectSlug",
  "--session": "sessionId",
  "--to": "to",
  "--prompt": "prompt",
  "--prompt-file": "promptFile",
  "--vendor": "vendor",
  "--agent": "agentName",
  "--user": "user",
  "--name": "sessionName",
  "--state": "state",
  "--visibility": "sessionVisibility",
  "--permission-mode": "permissionMode",
  "--settings": "settingsFile",
  "--initiator": "initiator",
  "--context-note": "contextNote",
  "--from": "from",
  "--from-session": "fromSession",
  "--reason": "reason",
  "--since": "since",
  "--kind": "kind",
  "--request": "requestId",
  "--decision": "decision",
  "--limit": "limit",
};

// Kept apart from FLAGS because the parser reads a value after every FLAGS
// entry; a flag listed there would swallow the next argument.
var SWITCHES = {
  "--reply": "reply",
  "--verbose": "verbose",
};

var USAGE = {};
agentUsage.VERB_ORDER.forEach(function (key) {
  if (key.indexOf(" ") === -1) USAGE[key] = agentUsage.usageLine(key);
});

var ALLOWED = {
  "open-session": ["projectSlug", "to", "prompt", "promptFile", "vendor", "agentName", "user", "sessionName", "sessionVisibility", "permissionMode", "settingsFile", "initiator", "contextNote", "from", "fromSession"],
  "send-input": ["projectSlug", "sessionId", "to", "reply", "prompt", "promptFile", "initiator", "contextNote", "from", "fromSession"],
  "end-session": ["projectSlug", "sessionId", "to", "reason", "from", "fromSession"],
  "answer-prompt": ["projectSlug", "sessionId", "to", "requestId", "decision", "from", "fromSession"],
  "list-sessions": ["projectSlug", "agentName", "vendor", "state", "limit", "verbose"],
  "list-outbound": ["sessionId", "projectSlug", "since", "kind", "verbose"],
};

var REQUIRED = {
  // The prompt is checked apart: exactly one of --prompt and --prompt-file.
  "open-session": [],
  "send-input": [],
  "end-session": [],
  "answer-prompt": ["requestId", "decision"],
  "list-sessions": [],
  "list-outbound": ["sessionId"],
};

var PROMPT_VERBS = { "open-session": true, "send-input": true };

var TARGET_HINT = {
  "open-session": "--project, or --to",
  "send-input": "--session (with --project), or --to, or --reply",
  "end-session": "--session (with --project), or --to",
  "answer-prompt": "--session (with --project), or --to",
};

var IPC_COMMAND = {
  "open-session": "open_session",
  "send-input": "send_session_input",
  "end-session": "end_session",
  "answer-prompt": "answer_prompt",
  "list-sessions": "list_sessions",
  "list-outbound": "list_outbound",
};

var OUTBOUND_KINDS = ["sent", "opens", "schedules"];

function flagOf(key) {
  var all = Object.keys(FLAGS).concat(Object.keys(SWITCHES));
  return all.filter(function (f) { return FLAGS[f] === key || SWITCHES[f] === key; })[0];
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Checks how the target is named: a project (and for send-input a session id),
// or an address (--to, which may be given beside the project it names), or for
// send-input --reply. One way only. Returns an error string or null.
function checkTarget(verb, request) {
  if (!TARGET_HINT[verb]) return null;
  var conflict = "Give the target one way only: " + TARGET_HINT[verb];
  var given = function (k) { return request[k] !== undefined; };
  if (given("to")) return given("sessionId") || given("reply") ? conflict : null;
  if (given("reply")) return given("projectSlug") || given("sessionId") ? conflict : null;
  if (!given("projectSlug") && !given("sessionId")) return "Missing the target: " + TARGET_HINT[verb];
  if (!given("projectSlug")) return "Missing required option --project";
  if ((verb === "send-input" || verb === "end-session" || verb === "answer-prompt") && !given("sessionId")) return "Missing required option --session";
  return null;
}

// list-outbound: --since is a duration back from now, sent to the daemon as the
// absolute time; --kind is one of the two. Returns an error string or null.
function resolveOutboundOptions(request, now) {
  if (request.kind !== undefined && OUTBOUND_KINDS.indexOf(request.kind) === -1) {
    return "Unknown --kind " + JSON.stringify(String(request.kind).slice(0, 32)) + " (accepted: " + OUTBOUND_KINDS.join(", ") + ")";
  }
  if (request.since !== undefined) {
    var dur = parseDuration(request.since);
    if (dur.error) return "--since: " + dur.error;
    request.sinceMs = now - dur.ms;
    delete request.since;
  }
  return null;
}

// Parses the arguments after the verb. Returns { request } or { error }.
// Pure: reading a "-" prompt, a --prompt-file or an @file prompt is the handler's job (lib/cli/prompt-text.js). `now` (ms) is for
// tests.
function parseSessionArgs(verb, args, now) {
  var allowed = ALLOWED[verb];
  var request = {};
  for (var i = 0; i < args.length; i++) {
    if (has(SWITCHES, args[i])) {
      var switchKey = SWITCHES[args[i]];
      if (allowed.indexOf(switchKey) === -1) return { error: "Unknown option for " + verb + ": " + args[i] };
      request[switchKey] = true;
      continue;
    }
    var key = has(FLAGS, args[i]) ? FLAGS[args[i]] : null;
    if (!key || allowed.indexOf(key) === -1) return { error: "Unknown option for " + verb + ": " + args[i] };
    if (i + 1 >= args.length) return { error: "Missing value for " + args[i] };
    if (has(request, key)) return { error: "Option given twice: " + args[i] };
    request[key] = args[++i];
    // The daemon runs elsewhere: a relative path means nothing to it.
    if (key === "settingsFile" && request[key]) request[key] = path.resolve(request[key]);
  }
  var required = REQUIRED[verb];
  for (var r = 0; r < required.length; r++) {
    if (!request[required[r]]) return { error: "Missing required option " + flagOf(required[r]) };
  }
  if (has(PROMPT_VERBS, verb)) {
    if ((request.prompt === undefined) === (request.promptFile === undefined)) {
      return { error: "Give the text one way only: --prompt <text|-> or --prompt-file <path>" };
    }
    if (request.prompt !== undefined && !request.prompt) return { error: "Missing required option --prompt" };
  }
  var targetError = checkTarget(verb, request);
  if (targetError) return { error: targetError };
  if (request.limit !== undefined) {
    if (!/^[1-9][0-9]{0,8}$/.test(request.limit)) return { error: "--limit must be a whole number of 1 or more" };
    request.limit = Number(request.limit);
  }
  if (verb === "list-outbound") {
    var outboundError = resolveOutboundOptions(request, now === undefined ? Date.now() : now);
    if (outboundError) return { error: outboundError };
  }
  return { request: request };
}

// The IPC layer reports its own failures (timeout, refused connection) as
// { ok: false, error }; give them the same result shape as the daemon's.
function normalizeResponse(res) {
  if (res && typeof res === "object" && res.result) return res;
  var reason = res && res.error ? String(res.error) : "unexpected response from the daemon";
  return { ok: false, result: "error", reason: reason };
}

// Called from inside a console session, the caller's environment holds the
// console's reference to that session (lib/sender-ref.js). It is passed to the
// daemon automatically, no flag; outside a console session there is none.
function withSenderRef(request, env) {
  var ref = senderRef.fromEnv(env);
  if (ref) {
    request.senderProject = ref.project;
    request.senderSessionId = ref.sessionId;
  }
  return request;
}

// The process exit code for a result. request says how the target was named: an
// address or a reply is told apart from an id so a script can branch on it.
function exitCodeFor(res, request) {
  if (res && res.ok) return EXIT.OK;
  if (res && res.result === "ambiguous") return EXIT.AMBIGUOUS;
  if (res && res.result === "not-found" && request && (request.to !== undefined || request.reply)) {
    return EXIT.NOT_FOUND_BY_ADDRESS;
  }
  return EXIT.FAILED;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

// What a listing verb prints: the compact rows, or the daemon's whole answer
// with --verbose.
function presentResult(verb, res, verbose) {
  if (verbose) return res;
  if (verb === "list-sessions") return compact.compactSessions(res);
  if (verb === "list-outbound") return compact.compactOutbound(res);
  return res;
}

function runSessionVerb(verb, args) {
  // Before parsing, so help works whatever else is missing or wrong. It is
  // printed and the process ends on its own: nothing else is open.
  if (agentUsage.wantsHelp(args, Object.keys(FLAGS))) {
    console.log(agentUsage.helpText(verb));
    process.exitCode = EXIT.OK;
    return;
  }
  var parsed = parseSessionArgs(verb, args);
  if (parsed.error) {
    console.error(parsed.error);
    fail(USAGE[verb]);
    return;
  }
  var request = parsed.request;
  if (has(PROMPT_VERBS, verb)) {
    var promptError = loadPrompt(request);
    if (promptError) { fail(promptError); return; }
  }
  request.cmd = IPC_COMMAND[verb];
  if (verb === "open-session" || verb === "send-input" || verb === "end-session" || verb === "answer-prompt") withSenderRef(request, process.env);
  var verbose = !!request.verbose;
  // list-outbound has one record shape; the compact form is cut here, so the
  // daemon is not told.
  if (verb === "list-outbound") delete request.verbose;

  requestDaemon(request).then(function (res) {
    console.log(JSON.stringify(presentResult(verb, res, verbose), null, 2));
    // Not process.exit: on a pipe it can cut the JSON off before stdout drains.
    process.exitCode = exitCodeFor(res, request);
  });
}

// Always resolves to a result object: an IPC failure of any kind (a rejected
// promise included) becomes { ok: false, result: "error" }. deps is for tests;
// deps.isDaemonAlive resolves a boolean, or { alive, denied } as daemonAccessAsync does.
function requestDaemon(request, deps) {
  deps = deps || {};
  var isAlive = deps.isDaemonAlive || function () { return daemonAccessAsync(loadConfig()); };
  var send = deps.sendIPC || function (req) { return sendIPCCommand(socketPath(), req, IPC_TIMEOUT_MS); };
  return Promise.resolve().then(isAlive).then(function (access) {
    var alive = access && typeof access === "object" ? access.alive : access;
    if (access && access.denied) return { ok: false, result: "error", reason: access.denied };
    if (!alive) return { ok: false, result: "error", reason: "no running daemon" };
    return send(request).then(normalizeResponse);
  }).catch(function (err) {
    return { ok: false, result: "error", reason: "daemon request failed: " + (err && err.message ? err.message : String(err)) };
  });
}

module.exports = {
  requestDaemon: requestDaemon,
  parseSessionArgs: parseSessionArgs,
  presentResult: presentResult,
  withSenderRef: withSenderRef,
  exitCodeFor: exitCodeFor,
  runSessionVerb: runSessionVerb,
  EXIT: EXIT,
  SESSION_VERBS: Object.keys(IPC_COMMAND),
};
