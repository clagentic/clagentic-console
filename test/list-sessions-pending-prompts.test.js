var test = require("node:test");
var assert = require("node:assert/strict");

var { createSessionInput } = require("../lib/session-input");
var promptRegistry = require("../lib/prompt-registry");
var { summarize, SUMMARY_MAX } = require("../lib/permission-summary");
var { pendingPrompts } = require("../lib/pending-prompts");
var compact = require("../lib/cli/compact-output");

var NOW = 1700000100000;

function makeSession(localId) {
  return {
    localId: localId,
    cliSessionId: "cli-" + localId,
    agentName: null,
    vendor: "claude",
    title: "t" + localId,
    lastActivity: 1700000000000,
    isProcessing: true,
    queryInstance: {},
    history: [],
    pendingPermissions: Object.create(null),
  };
}

function world(sessions) {
  var sm = { sessions: new Map(), defaultVendor: "claude" };
  sessions.forEach(function (s) { sm.sessions.set(s.localId, s); });
  var project = {
    cwd: "/unused",
    sm: sm,
    sdk: {},
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return null; },
  };
  var input = createSessionInput({
    getProject: function (slug) { return slug === "lore" ? project : null; },
    listProjects: function () { return [{ slug: "lore", project: project }]; },
    agentCatalog: function () { return []; },
  });
  var registry = promptRegistry.createPromptRegistry({
    index: Object.create(null),
    getSession: function (id) { return sm.sessions.get(id); },
    sendAndRecord: function () {},
    saveSessionFile: function () {},
  });
  return { input: input, registry: registry };
}

function byId(r, id) {
  return r.sessions.filter(function (s) { return s.consoleSessionId === String(id); })[0];
}

test("a session waiting on a permission prompt shows tool, summary, requestId and age", async function (t) {
  var s = makeSession(1);
  var w = world([s, makeSession(2)]);
  await promptRegistry.ready();
  var realNow = Date.now;
  t.after(function () { Date.now = realNow; });
  var openedAt = realNow();
  var opened = w.registry.open(s, "permission", { toolName: "Bash", toolInput: { command: "loadout-profile check" }, vendor: "claude" });
  Date.now = function () { return openedAt + 42500; };
  var r = w.input.listSessions({});
  var entry = byId(r, 1);
  assert.equal(entry.pendingPrompts.length, 1);
  assert.deepEqual(entry.pendingPrompts[0], {
    requestId: opened.requestId,
    kind: "permission",
    tool: "Bash",
    summary: "loadout-profile check",
    ageSeconds: 42,
  });
  assert.deepEqual(byId(r, 2).pendingPrompts, []);
});

test("a resolved prompt disappears", async function () {
  var s = makeSession(1);
  var w = world([s]);
  await promptRegistry.ready();
  var opened = w.registry.open(s, "permission", { toolName: "Bash", toolInput: { command: "ls" }, vendor: "claude" });
  assert.equal(byId(w.input.listSessions({}), 1).pendingPrompts.length, 1);
  w.registry.respond(opened.requestId, { decision: "allow" }, { session: s });
  assert.deepEqual(byId(w.input.listSessions({}), 1).pendingPrompts, []);
});

test("prompts are listed oldest first", function () {
  var s = makeSession(1);
  s.pendingPermissions.b = { kind: "permission", toolName: "Read", toolInput: { file_path: "/x/b.txt" }, createdAt: NOW - 1000 };
  s.pendingPermissions.a = { kind: "permission", toolName: "Bash", toolInput: { command: "ls" }, createdAt: NOW - 5000 };
  var views = pendingPrompts(s, NOW);
  assert.deepEqual(views.map(function (v) { return v.requestId; }), ["a", "b"]);
  assert.deepEqual(views.map(function (v) { return v.ageSeconds; }), [5, 1]);
});

test("summary is one line, control characters stripped, bounded", function () {
  var c = String.fromCharCode;
  var nasty = "echo a" + c(10) + c(27) + "[31mred" + c(27) + "[0m" + c(13) + c(10) + "b" + c(0) + "c" + c(0x2028) + "d" + c(0x85) + c(0x7f) + "e";
  var line = summarize("Bash", { command: nasty });
  assert.equal(line, "echo a ⏎ \\x1B[31mred\\x1B[0m ⏎ b\\x00c ⏎ d\\x85\\x7Fe");
  for (var i = 0; i < line.length; i++) {
    var code = line.charCodeAt(i);
    assert.ok(code > 0x1f && (code < 0x7f || code > 0x9f) && code !== 0x2028 && code !== 0x2029, "control character at " + i);
  }

  var long = summarize("Bash", { command: "x".repeat(5000) });
  assert.equal(long.length, SUMMARY_MAX);
  assert.ok(long.endsWith("..."));
});

test("summary carries no more of a call than the banner body, and none for a question", function () {
  assert.equal(summarize("Bash", { command: "ls", description: "SECRET" }), "ls");
  assert.equal(summarize("Bash", null), "");
  assert.equal(summarize("Bash", { command: { not: "a string" } }), "");

  var s = makeSession(1);
  s.pendingAskUser = { q1: { kind: "ask_user", toolName: "AskUserQuestion", input: { questions: [{ question: "private?" }] }, createdAt: NOW } };
  var views = pendingPrompts(s, NOW);
  assert.equal(views.length, 1);
  assert.equal(views[0].kind, "ask_user");
  assert.equal(views[0].summary, "");
  assert.equal(JSON.stringify(views).indexOf("private"), -1);
});

// [name, command, expected summary]
var SUMMARY_ROWS = [
  ["export prefix shortened to names", "export CLAGENTIC_SUBAGENT_ID=af5860c5-4f2e-4c1a-9d3b-0123456789ab; find /var/tmp -name x", "(sets CLAGENTIC_SUBAGENT_ID) find /var/tmp -name x"],
  ["inline assignment", "NAME=value cmd args", "(sets NAME) cmd args"],
  ["no assignments, unchanged", "ls -l", "ls -l"],
  ["a value that runs a command is not hidden", "A=`id` ls", "A=`id` ls"],
  ["a dollar-brace default with a space is not shortened", "A=${x:-foo bar} rm -rf data", "A=${x:-foo bar} rm -rf data"],
  ["a dollar-paren substitution is not shortened", "A=$(id) ls", "A=$(id) ls"],
  ["a backtick substitution is not shortened", "A=`id` rm -rf data", "A=`id` rm -rf data"],
  ["a quoted value with a space is not shortened", "A=\"x y\" cmd", "A=\"x y\" cmd"],
  ["a plain literal still shortens", "export CLAGENTIC_SUBAGENT_ID=af5860c5-1234; find .", "(sets CLAGENTIC_SUBAGENT_ID) find ."],
  ["a line break after a comment shows the next command as separate", "echo ok # note\nrm -rf data", "echo ok # note ⏎ rm -rf data"],
  ["a bidirectional control is written out, not passed through", "echo ‮gnp.txt⁦ ok", "echo \\u202Egnp.txt\\u2066 ok"],
];

test("leading environment assignments are shortened so the command they prefix shows", async function () {
  await promptRegistry.ready();
  SUMMARY_ROWS.forEach(function (row) {
    assert.equal(summarize("Bash", { command: row[1] }), row[2], row[0]);
  });

  var long = summarize("Bash", { command: "export A=" + "v".repeat(300) + "; " + "y".repeat(300) });
  assert.ok(long.startsWith("(sets A) yyy"), "the command shows within the bound");
  assert.equal(long.length, SUMMARY_MAX);
});

var LONG_COMMAND = "FOO=bar BAZ=qux " + "echo " + "x".repeat(200) + "\nsecond line";

// [name, open(registry, session) -> opened, expected verbose toolInput]
var TOOL_INPUT_ROWS = [
  ["bash: long command, leading assignments, newline, byte for byte", function (r, s) {
    return r.open(s, "permission", { toolName: "Bash", toolInput: { command: LONG_COMMAND }, vendor: "claude" });
  }, { command: LONG_COMMAND }],
  ["non-bash tool: the input object unchanged", function (r, s) {
    return r.open(s, "permission", { toolName: "Edit", toolInput: { file_path: "/x/a.txt", old_string: "a", new_string: "b" }, vendor: "claude" });
  }, { file_path: "/x/a.txt", old_string: "a", new_string: "b" }],
];

test("list-sessions --verbose carries a pending permission prompt's full tool input; the plain list never does", async function () {
  await promptRegistry.ready();
  for (var i = 0; i < TOOL_INPUT_ROWS.length; i++) {
    var row = TOOL_INPUT_ROWS[i];
    var s = makeSession(1);
    var w = world([s]);
    var opened = row[1](w.registry, s);
    var verbose = byId(w.input.listSessions({ verbose: true }), 1).pendingPrompts;
    assert.equal(verbose.length, 1, row[0]);
    assert.equal(verbose[0].requestId, opened.requestId, row[0]);
    assert.deepEqual(verbose[0].toolInput, row[2], row[0]);
    var plain = byId(w.input.listSessions({}), 1).pendingPrompts[0];
    assert.ok(!("toolInput" in plain), row[0]);
    assert.ok(plain.summary.length <= SUMMARY_MAX && plain.summary.indexOf("\n") === -1, row[0]);
    var compactRow = compact.compactSessions(w.input.listSessions({})).sessions[0];
    assert.ok(!("toolInput" in compactRow.pendingPrompts[0]), row[0]);
  }
});

test("list-sessions --verbose: toolInput is null for plan, ask_user and elicitation prompts", function () {
  var s = makeSession(1);
  s.pendingAskUser = { q1: { kind: "ask_user", toolName: "AskUserQuestion", input: { questions: [{ question: "private?" }] }, toolInput: { secret: 1 }, createdAt: NOW - 3000 } };
  s.pendingPlan = { p1: { kind: "plan", toolName: "ExitPlanMode", toolInput: { plan: "do it" }, createdAt: NOW - 2000 } };
  s.pendingElicitations = { e1: { kind: "elicitation", toolInput: { secret: 2 }, createdAt: NOW - 1000 } };
  var views = pendingPrompts(s, NOW, { full: true });
  assert.ok(views.length >= 1);
  views.forEach(function (v) { assert.equal(v.toolInput, null, v.kind); });
  assert.ok(pendingPrompts(s, NOW).every(function (v) { return !("toolInput" in v); }));
});

test("the candidates of an ambiguous refusal carry no toolInput", async function () {
  await promptRegistry.ready();
  var a = makeSession(1);
  var b = makeSession(2);
  var w = world([a, b]);
  w.registry.open(a, "permission", { toolName: "Bash", toolInput: { command: LONG_COMMAND }, vendor: "claude" });
  w.registry.open(b, "permission", { toolName: "Bash", toolInput: { command: "ls" }, vendor: "claude" });
  // Both sessions are prompt-blocked, so they tie in one tier.
  var r = w.input.sendInput({ to: "@lore", prompt: "x" });
  assert.equal(r.result, "ambiguous", r.reason);
  r.candidates.forEach(function (c) {
    assert.equal(c.pendingPrompts.length, 1);
    c.pendingPrompts.forEach(function (p) { assert.ok(!("toolInput" in p)); });
  });
});

test("an empty record or a session with no stores lists nothing", function () {
  var s = makeSession(1);
  s.pendingPermissions.dead = null;
  assert.deepEqual(pendingPrompts(s, NOW), []);
  assert.deepEqual(pendingPrompts({}, NOW), []);
});
