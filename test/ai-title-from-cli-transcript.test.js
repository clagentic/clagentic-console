"use strict";
// A session shows the title the vendor CLI wrote into its transcript, read from
// an isolated Claude directory built per test (never the real one). The records
// have the shape the CLI writes: {type:"ai-title", aiTitle, sessionId}.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var transcriptTitle = require("../lib/cli-transcript-title");
var { readLatestAiTitle, findTranscript } = transcriptTitle;
var { createAiTitleRefresher } = require("../lib/session-ai-title");
var { attachMessageProcessor } = require("../lib/sdk-message-processor");
var utils = require("../lib/utils");
var { createSessionInput } = require("../lib/session-input");

var SID = "379d5c40-aaaa-4bbb-8ccc-0123456789ab";
var CWD = "/work/example-project";

function claudeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ai-title-"));
}

function transcriptFile(dir, cwd, id) {
  var projectDir = path.join(dir, "projects", utils.encodeCwd(cwd));
  fs.mkdirSync(projectDir, { recursive: true });
  return path.join(projectDir, id + ".jsonl");
}

function rec(obj) { return JSON.stringify(obj) + "\n"; }
function aiTitle(title, id) { return rec({ type: "ai-title", aiTitle: title, sessionId: id || SID }); }
function userLine(text) {
  return rec({ type: "user", sessionId: SID, message: { role: "user", content: text } });
}

test("the newest ai-title record wins", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, userLine("hi") + aiTitle("First title") + userLine("more") + aiTitle("Clagentic-loadout PR 86 sequence") + userLine("tail"));
  assert.equal(await readLatestAiTitle(file, SID), "Clagentic-loadout PR 86 sequence");
});

test("a transcript with no ai-title record has no title", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, userLine("hi") + userLine("there"));
  assert.equal(await readLatestAiTitle(file, SID), null);
  assert.equal(await readLatestAiTitle(path.join(dir, "missing.jsonl"), SID), null);
});

test("a record naming another session, or an empty title, is not this session's title", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, aiTitle("Real", SID) + aiTitle("Someone else", "other-session") + aiTitle("   ", SID));
  assert.equal(await readLatestAiTitle(file, SID), "Real");
});

test("a title is found past chunk edges, in a large file, with multibyte text around it", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  var filler = userLine("é中".repeat(40000));
  fs.writeFileSync(file, aiTitle("Deep title é") + filler + filler + "not json at all\n" + userLine("end"));
  assert.equal(await readLatestAiTitle(file, SID), "Deep title é");
});

test("the title on the first line of a file is found", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, aiTitle("Only line").trimEnd());
  assert.equal(await readLatestAiTitle(file, SID), "Only line");
});

test("findTranscript prefers the cwd's directory and falls back to any project directory", async function () {
  var dir = claudeDir();
  var elsewhere = transcriptFile(dir, "/other/place", SID);
  fs.writeFileSync(elsewhere, aiTitle("x"));
  assert.equal(await findTranscript(dir, [CWD], SID), elsewhere);
  var home = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(home, aiTitle("y"));
  assert.equal(await findTranscript(dir, [CWD], SID), home);
  assert.equal(await findTranscript(dir, [CWD], "nope"), null);
  assert.equal(await findTranscript(dir, [CWD], "../escape"), null);
});

function makeSm() {
  var saved = 0;
  return {
    sm: {
      skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null, currentModel: null,
      _savedDefaultModel: null, permissionRequestIndex: {},
      sendAndRecord: function () {},
      sendToSession: function () {},
      saveSessionFile: function () { saved++; },
      broadcastSessionList: function () {},
      firstUserMessage: function (s) { return s.history.find(function (e) { return e.type === "user_message"; }) || null; },
      modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
    },
    counts: function () { return { saved: saved }; },
  };
}

function makeSession(overrides) {
  return Object.assign({
    localId: 1, cliSessionId: SID, vendor: "claude", cwd: CWD, history: [], messageUUIDs: [], blocks: {},
    sentToolResults: {}, pendingPermissions: {}, pendingElicitations: {}, pendingAskUser: {},
    activeTaskToolIds: {}, taskIdMap: {}, streamedText: false, responsePreview: "", isProcessing: true,
    loop: null, title: "External trigger", turnCount: 0,
  }, overrides || {});
}

// Drives the real turn-completion path of the message processor with the real
// refresher; returns a function that completes one turn and waits for the read.
function harness(dir) {
  var h = makeSm();
  var refresher = createAiTitleRefresher({ sm: h.sm, cwd: CWD, daemonHome: "/unused", claudeDir: dir });
  var pending = null;
  var processor = attachMessageProcessor({
    sm: h.sm, send: function () {}, slug: "p", cwd: CWD, pushModule: null,
    getNotificationsModule: function () { return null; }, adapter: { vendor: "claude" },
    onProcessingChanged: function () {}, onTurnDone: null,
    refreshAiTitle: function (s) { pending = refresher(s); }, opts: {},
    discoverSkillDirs: function () { return []; }, mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; }, discoverSkillsWithMeta: function () { return []; },
    mergeSkillsWithMeta: function () { return []; }, getSDK: null,
  });
  return {
    counts: h.counts,
    turn: async function (session) {
      pending = null;
      processor.processSDKMessage(session, { yokeType: "result", cost: 0.1, duration: 1, sessionId: SID });
      if (pending) await pending;
    },
  };
}

test("a typed, an opened and a resumed session all show the CLI title once the transcript has one", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, userLine("hello") + aiTitle("Fix the idle reaper"));
  var h = harness(dir);

  var opened = makeSession({ title: "External trigger — abc123" });
  var typed = makeSession({ title: "why was my session reaped", titleProvisional: true });
  var resumed = makeSession({ title: "Resumed session", turnCount: 40 });
  for (var s of [opened, typed, resumed]) {
    await h.turn(s);
    assert.equal(s.title, "Fix the idle reaper");
    assert.equal(s.titleProvisional, false);
  }
});

test("a newer ai-title replaces the older one on the next turn", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, aiTitle("Old title"));
  var h = harness(dir);
  var s = makeSession();
  await h.turn(s);
  assert.equal(s.title, "Old title");
  var before = h.counts();

  await h.turn(s);
  assert.deepEqual(h.counts(), before, "an unchanged title is not saved again");

  fs.appendFileSync(file, userLine("next") + aiTitle("Newer title"));
  await h.turn(s);
  assert.equal(s.title, "Newer title");
});

test("with no ai-title the first-line title stays", async function () {
  var dir = claudeDir();
  fs.writeFileSync(transcriptFile(dir, CWD, SID), userLine("hello"));
  var h = harness(dir);
  var s = makeSession({ title: "hello there", titleProvisional: true });
  await h.turn(s);
  assert.equal(s.title, "hello there");
  assert.equal(s.titleProvisional, true);

  var noFile = makeSession({ cliSessionId: "no-transcript-yet" });
  await h.turn(noFile);
  assert.equal(noFile.title, "External trigger");
});

// The title of a session opened from outside the console, through the real
// openSession entry point and the real turn-completion path. Rows are ordered
// by what the operator sees: a rename, then the name given at open, then the
// CLI's ai-title, then the first line of the opening prompt.
var NAME = "my-named-session";
var PROMPT = "Read the task and report back\nwith the details";

function openProject() {
  var sessions = new Map();
  return {
    cwd: CWD,
    sm: {
      sessions: sessions,
      defaultVendor: "claude",
      createSession: function (options) {
        var s = makeSession({ localId: sessions.size + 1, title: "", vendor: options.vendor || "claude", sessionName: options.sessionName || null });
        sessions.set(s.localId, s);
        return s;
      },
      saveSessionFile: function () {},
      broadcastSessionList: function () {},
      recordHistoryEntry: function (s, e) { s.history.push(e); },
      appendToSessionFile: function () {},
      deleteSession: function () {},
    },
    sdk: { startQuery: function () {} },
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return null; },
    checkPermissionModeFor: function () { return { ok: true }; },
  };
}

async function openedSession(request) {
  var project = openProject();
  var input = createSessionInput({
    getProject: function (slug) { return slug === "p" ? project : null; },
    agentCatalog: function () { return []; },
    getPermissionSettings: function () { return null; },
  });
  var out = await input.openSession(Object.assign({ projectSlug: "p", prompt: PROMPT }, request || {}));
  assert.equal(out.result, "opened");
  return project.sm.sessions.get(1);
}

var OPENED_TITLE_ROWS = [
  { ac: "AC1", row: "a name given at open is the title with no ai-title", request: { sessionName: NAME }, then: [], expect: NAME },
  { ac: "AC2", row: "a name given at open stays when an ai-title is written later", request: { sessionName: NAME }, then: ["Fix the idle reaper"], expect: NAME },
  { ac: "AC3", row: "no name and no ai-title: the first line of the prompt", request: {}, then: [], expect: "Read the task and report back with the details" },
  { ac: "AC4", row: "no name: the ai-title replaces the first line", request: {}, then: ["Fix the idle reaper"], expect: "Fix the idle reaper" },
  { ac: "AC5", row: "a rename wins over name, ai-title and first line", request: { sessionName: NAME }, then: ["Fix the idle reaper"], rename: "My name for it", expect: "My name for it" },
];

OPENED_TITLE_ROWS.forEach(function (row) {
  test(row.ac + ": opened session, " + row.row, async function () {
    var dir = claudeDir();
    var file = transcriptFile(dir, CWD, SID);
    fs.writeFileSync(file, userLine(PROMPT));
    var h = harness(dir);
    var s = await openedSession(row.request);
    // The cli session id is known once the query starts; the processor needs it.
    s.cliSessionId = SID;
    await h.turn(s);
    if (row.rename) { s.title = row.rename; s.titleManuallySet = true; }
    for (var title of row.then) fs.appendFileSync(file, aiTitle(title));
    if (row.then.length > 0) await h.turn(s);
    assert.equal(s.title, row.expect);
    assert.notEqual(s.title, "External trigger");
  });
});

test("a title the operator set by rename is never replaced", async function () {
  var dir = claudeDir();
  fs.writeFileSync(transcriptFile(dir, CWD, SID), aiTitle("CLI title"));
  var h = harness(dir);
  var s = makeSession({ title: "My name for it", titleManuallySet: true });
  await h.turn(s);
  assert.equal(s.title, "My name for it");
});

test("a session of a vendor with no CLI transcript is not looked up", async function () {
  var dir = claudeDir();
  fs.writeFileSync(transcriptFile(dir, CWD, "thread-1"), aiTitle("Not for codex", "thread-1"));
  var h = harness(dir);
  var s = makeSession({ vendor: "codex", cliSessionId: "thread-1", title: "first line" });
  await h.turn(s);
  assert.equal(s.title, "first line");
});

test("a rename that lands while the transcript is read wins", async function () {
  var dir = claudeDir();
  fs.writeFileSync(transcriptFile(dir, CWD, SID), aiTitle("CLI title"));
  var h = makeSm();
  var refresh = createAiTitleRefresher({ sm: h.sm, cwd: CWD, daemonHome: "/unused", claudeDir: dir });
  var s = makeSession();
  var p = refresh(s);
  s.title = "Renamed meanwhile";
  s.titleManuallySet = true;
  assert.equal(await p, false);
  assert.equal(s.title, "Renamed meanwhile");
});

function overlayRefresher(opts) {
  var h = makeSm();
  return createAiTitleRefresher(Object.assign({ sm: h.sm, cwd: CWD, daemonHome: path.join(claudeDir(), "daemon-home") }, opts));
}

function writeTitle(configDir, title) {
  fs.writeFileSync(transcriptFile(configDir, CWD, SID), aiTitle(title));
}

test("a session whose runtime env sets CLAUDE_CONFIG_DIR finds its ai-title there", async function () {
  var redirected = claudeDir();
  var daemonHome = claudeDir();
  writeTitle(redirected, "From the redirected dir");
  writeTitle(path.join(daemonHome, ".claude"), "From the daemon home");
  var refresh = overlayRefresher({
    daemonHome: daemonHome,
    getRuntimeEnvOverlay: function () { return { CLAUDE_CONFIG_DIR: redirected }; },
  });
  var s = makeSession();
  assert.equal(await refresh(s), true);
  assert.equal(s.title, "From the redirected dir");
});

test("an owner-home session with a runtime CLAUDE_CONFIG_DIR uses the runtime dir", async function () {
  var redirected = claudeDir();
  var ownerHome = claudeDir();
  writeTitle(redirected, "From the runtime dir");
  writeTitle(path.join(ownerHome, ".claude"), "From the owner home");
  var refresh = overlayRefresher({
    resolveHome: function () { return ownerHome; },
    getRuntimeEnvOverlay: function () { return { CLAUDE_CONFIG_DIR: redirected }; },
  });
  var s = makeSession();
  await refresh(s);
  assert.equal(s.title, "From the runtime dir");
});

test("with no runtime CLAUDE_CONFIG_DIR the owner home is used, then the daemon home", async function () {
  var ownerHome = claudeDir();
  var daemonHome = claudeDir();
  writeTitle(path.join(ownerHome, ".claude"), "From the owner home");
  writeTitle(path.join(daemonHome, ".claude"), "From the daemon home");
  var withOwner = overlayRefresher({
    daemonHome: daemonHome,
    resolveHome: function () { return ownerHome; },
    getRuntimeEnvOverlay: function () { return { OTHER: "x" }; },
  });
  var a = makeSession();
  await withOwner(a);
  assert.equal(a.title, "From the owner home");

  var saved = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    var daemonOnly = overlayRefresher({ daemonHome: daemonHome, getRuntimeEnvOverlay: function () { return null; } });
    var b = makeSession();
    await daemonOnly(b);
    assert.equal(b.title, "From the daemon home");
  } finally {
    if (saved !== undefined) process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

test("a refresher with no claudeDir reads the title under CLAUDE_CONFIG_DIR", async function () {
  var configDir = claudeDir();
  var daemonHome = claudeDir();
  writeTitle(configDir, "From CLAUDE_CONFIG_DIR");
  writeTitle(path.join(daemonHome, ".claude"), "From the daemon home");
  var saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    var refresh = overlayRefresher({ daemonHome: daemonHome });
    var s = makeSession();
    assert.equal(await refresh(s), true);
    assert.equal(s.title, "From CLAUDE_CONFIG_DIR");
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

// Bounded fallback scan. Each case builds its own temp claudeDir (never the
// host's), counts the fs calls findTranscript makes, and restores the memo,
// bounds, clock and fs on the way out so nothing leaks between cases.
var PROJECT_DIRS = 250;

function withScanCase(fn) {
  return async function (t) {
    var limits = transcriptTitle.limits;
    var savedLimits = Object.assign({}, limits);
    var realReaddir = fs.promises.readdir;
    var realStat = fs.promises.stat;
    var counts = { readdir: 0, stat: 0 };
    transcriptTitle.resetMemo();
    // Listed in reverse name order so the transcript's "-other-..." dir comes
    // after the "-project-..." ones whatever order the filesystem returns.
    fs.promises.readdir = function () {
      counts.readdir++;
      return realReaddir.apply(this, arguments).then(function (names) { return names.sort().reverse(); });
    };
    fs.promises.stat = function () { counts.stat++; return realStat.apply(this, arguments); };
    try {
      await fn(t, counts);
    } finally {
      fs.promises.readdir = realReaddir;
      fs.promises.stat = realStat;
      Object.assign(limits, savedLimits);
      transcriptTitle.resetMemo();
    }
  };
}

// Adds PROJECT_DIRS empty project dirs.
function crowd(dir) {
  for (var i = 0; i < PROJECT_DIRS; i++) fs.mkdirSync(path.join(dir, "projects", "-project-" + i), { recursive: true });
  return dir;
}

function reset(counts) { counts.readdir = 0; counts.stat = 0; }

test("repeated lookups of a transcript outside the cwd dir sweep the projects dir once", withScanCase(async function (t, counts) {
  var dir = claudeDir();
  var file = transcriptFile(dir, "/other/place", SID);
  fs.writeFileSync(file, aiTitle("x"));
  crowd(dir);

  // Without the memo every lookup repeats the sweep.
  for (var i = 0; i < 10; i++) {
    transcriptTitle.resetMemo();
    assert.equal(await findTranscript(dir, [CWD], SID), file);
  }
  t.diagnostic("before: 10 lookups = " + counts.readdir + " readdir, " + counts.stat + " stat");
  var beforeStat = counts.stat;
  reset(counts);
  transcriptTitle.resetMemo();

  for (var j = 0; j < 10; j++) assert.equal(await findTranscript(dir, [CWD], SID), file);
  t.diagnostic("after: 10 lookups = " + counts.readdir + " readdir, " + counts.stat + " stat");
  assert.equal(counts.readdir, 1);
  // One sweep (at most one stat per project dir), then the cwd dir and the
  // memo re-check for each lookup.
  assert.ok(counts.stat <= PROJECT_DIRS + 1 + 10 * 2, "stat calls: " + counts.stat);
  assert.ok(counts.stat < beforeStat, "after " + counts.stat + " vs before " + beforeStat);
}));

test("a memoized path whose file is gone is dropped and the new location found", withScanCase(async function (t, counts) {
  var dir = crowd(claudeDir());
  var first = transcriptFile(dir, "/other/place", SID);
  fs.writeFileSync(first, aiTitle("x"));
  assert.equal(await findTranscript(dir, [CWD], SID), first);

  fs.unlinkSync(first);
  var second = transcriptFile(dir, "/another/place", SID);
  fs.writeFileSync(second, aiTitle("y"));
  reset(counts);
  assert.equal(await findTranscript(dir, [CWD], SID), second);
  assert.equal(counts.readdir, 1, "one normal lookup after the stale entry");

  reset(counts);
  assert.equal(await findTranscript(dir, [CWD], SID), second);
  assert.equal(counts.readdir, 0);
}));

test("a miss is not swept again inside the retry interval, and is after it", withScanCase(async function (t, counts) {
  var dir = crowd(claudeDir());
  var clock = 1000;
  transcriptTitle.limits.now = function () { return clock; };

  for (var i = 0; i < 5; i++) assert.equal(await findTranscript(dir, [CWD], SID), null);
  assert.equal(counts.readdir, 1);

  clock += transcriptTitle.limits.retryMs - 1;
  assert.equal(await findTranscript(dir, [CWD], SID), null);
  assert.equal(counts.readdir, 1, "still inside the interval");

  var late = transcriptFile(dir, "/other/place", SID);
  fs.writeFileSync(late, aiTitle("x"));
  clock += 1;
  assert.equal(await findTranscript(dir, [CWD], SID), late, "a transcript written later is found after the interval");
  assert.equal(counts.readdir, 2);
}));

test("the memos never exceed their bound and evict the oldest entry", withScanCase(async function () {
  var dir = crowd(claudeDir());
  transcriptTitle.limits.maxEntries = 5;
  var ids = [];
  for (var i = 0; i < 12; i++) {
    var id = "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
    ids.push(id);
    if (i % 2 === 0) fs.writeFileSync(transcriptFile(dir, "/other/place", id), aiTitle("x", id));
    await findTranscript(dir, [CWD], id);
    var sizes = transcriptTitle.memoSizes();
    assert.ok(sizes.hits <= 5 && sizes.misses <= 5, JSON.stringify(sizes));
  }
  assert.deepEqual(transcriptTitle.memoSizes(), { hits: 5, misses: 5 });
}));

// Who gave a title: names given in the agent, the console's rename, and the
// records an older version wrote. Every row goes through the refresh a turn's
// end calls, or the rename, with real files.
var records = require("../lib/session-title");

function customTitle(title) { return rec({ type: "custom-title", customTitle: title, sessionId: SID }); }

function writeSidecar(file, value) {
  var dir = path.join(path.dirname(file), SID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "custom-title.json"), typeof value === "string" ? value : JSON.stringify(value));
}

var FIRST = "please look at the thing that broke in the build yesterday evening";
var FIRST_LINE = records.deriveProvisionalTitle({ text: FIRST });

// A session saved by an older version has no titleSettled; `now` is one made by
// this version.
function older(fields) { return Object.assign({ title: FIRST_LINE, titleProvisional: true }, fields || {}); }
function now(fields) { return Object.assign({ title: FIRST_LINE, titleProvisional: true, titleSettled: [] }, fields || {}); }

// Steps: append records, write the sidecar, rename in the console, end a turn
// and check the title.
function append() { return { append: Array.from(arguments).join("") }; }
function sidecar(title, by) { return { sidecar: { customTitle: title, by: by, at: "2027-01-01T00:00:00.000Z" } }; }
function renamed(title) { return { rename: title }; }
function shows(title) { return { shows: title }; }

var NAME_ROWS = [
  { ac: "AC1", row: "a /rename is shown and later ai-titles do not replace it", session: now(),
    steps: [append(aiTitle("Claude's"), customTitle("My own name")), sidecar("My own name", "command"), shows("My own name"), append(aiTitle("Claude's newer")), shows("My own name")] },
  { ac: "AC2", row: "a hook's title is shown", session: now(), steps: [append(customTitle("Hook name")), sidecar("Hook name", "hook"), shows("Hook name")] },
  { ac: "AC3", row: "a custom title goes before a later ai-title", session: now(), steps: [append(customTitle("Mine"), aiTitle("Claude's")), shows("Mine")] },
  { ac: "AC3", row: "a second /rename, and back to the first, are shown", session: now(),
    steps: [append(customTitle("One")), shows("One"), append(customTitle("Two")), shows("Two"), append(customTitle("One")), shows("One")] },
  { ac: "AC4", row: "with neither, the first line stays", session: now(), steps: [append(userLine("x")), shows(FIRST_LINE)] },
  { ac: "AC7", row: "the first line an older version wrote does not hide Claude's title", session: older(),
    steps: [append(customTitle(FIRST_LINE)), shows(FIRST_LINE), append(aiTitle("Claude's")), shows("Claude's")] },
  { ac: "AC7", row: "the older first line, cut at 50 units", session: older({ title: "Claude's old", titleProvisional: false }),
    steps: [append(customTitle(FIRST.substring(0, 50)), aiTitle("Claude's")), shows("Claude's")] },
  { ac: "AC8", row: "an old ai-title an older version wrote gives way to a newer one", session: older(),
    steps: [append(aiTitle("Old one"), customTitle("Old one")), shows("Old one"), append(aiTitle("New one")), shows("New one")] },
  { ac: "AC9", row: "anything else is a person's name", session: older(), steps: [append(customTitle("Chosen"), aiTitle("Claude's")), shows("Chosen")] },
  { ac: "AC9", row: "a saved title flagged as the console's is not", session: older({ title: "Context note", titleProvisional: false, titleAutoGenerated: true }),
    steps: [append(customTitle("Context note"), aiTitle("Claude's")), shows("Claude's")] },
  { ac: "AC10", row: "the sidecar's name over what an older version wrote", session: older(),
    steps: [append(customTitle("Kept name"), customTitle(FIRST_LINE)), sidecar("Kept name", "command"), shows("Kept name")] },
  { ac: "AC10", row: "a sidecar of the agent itself is no name", session: older(), steps: [append(customTitle("Auto one")), sidecar("Auto one", "auto"), shows("Auto one"), append(aiTitle("Claude's")), shows("Auto one")] },
  { ac: "AC12", row: "a /rename after a console rename is shown, and nothing is sent again", session: now(),
    steps: [append(customTitle("Before")), shows("Before"), renamed("From console"), shows("From console"), append(customTitle("After")), shows("After")], sends: ["From console"] },
  { ac: "AC13", row: "the name held at the rename, written again, does not undo it", session: now(),
    steps: [append(customTitle("Hook name")), shows("Hook name"), renamed("From console"), append(customTitle("From console"), customTitle("Hook name")), shows("From console")], sends: ["From console"] },
  { ac: "AC13", row: "a turn that ends while a rename waits in the queue does not undo it", session: now(),
    steps: [append(customTitle("Hook name")), { renameWhileReading: "From console" }, shows("From console")], sends: ["From console"] },
  { ac: "AC14", row: "an older version's rename stays until a new title appears", session: older({ title: "Old rename", titleProvisional: false, titleManuallySet: true }),
    steps: [append(customTitle("Something else"), aiTitle("Claude's")), shows("Old rename"), shows("Old rename"), append(customTitle("Newer")), shows("Newer")] },
  { ac: "AC16", row: "a name given at open stays, and a /rename after it is shown", session: now({ title: NAME, sessionName: NAME, titleProvisional: false, titleUnsent: true }),
    steps: [append(aiTitle("Claude's")), shows(NAME), append(customTitle("Renamed")), shows("Renamed")], sends: [NAME] },
  { ac: "AC15", row: "a rename before the conversation had an id stays over a hook of the first turn", session: now({ cliSessionId: null }),
    steps: [renamed("From console"), { started: true }, append(customTitle("Hook name")), sidecar("Hook name", "hook"), shows("From console"),
      append(customTitle("Later name")), shows("Later name")], sends: ["From console"] },
  { ac: "AC16", row: "a name given at open stays over a hook of the first turn", session: now({ title: NAME, sessionName: NAME, titleProvisional: false, titleUnsent: true }),
    steps: [append(customTitle("Hook name")), sidecar("Hook name", "hook"), shows(NAME), append(customTitle("Later name")), shows("Later name")], sends: [NAME] },
  { ac: "AC19", row: "a sidecar that is not JSON counts as none", session: older(), steps: [append(customTitle(FIRST_LINE), aiTitle("Claude's")), { sidecar: "{not json" }, shows("Claude's")] },
  { ac: "AC19", row: "a sidecar over 64 KiB counts as none", session: older(), steps: [append(customTitle(FIRST_LINE), aiTitle("Claude's")), sidecar("x".repeat(70000), "command"), shows("Claude's")] },
  { ac: "AC19", row: "a sidecar of the wrong types counts as none", session: older(), steps: [append(customTitle(FIRST_LINE), aiTitle("Claude's")), sidecar("Wrong", 7), shows("Claude's")] },
];

NAME_ROWS.forEach(function (row) {
  test(row.ac + ": " + row.row, async function () {
    var dir = claudeDir();
    var file = transcriptFile(dir, CWD, SID);
    fs.writeFileSync(file, userLine(FIRST));
    var sent = [];
    var refresh = createAiTitleRefresher({ sm: makeSm().sm, cwd: CWD, daemonHome: "/unused", claudeDir: dir,
      sendTitle: function (s, title) { sent.push(title); return Promise.resolve({ ran: true }); } });
    var s = makeSession(Object.assign({ history: [{ type: "user_message", text: FIRST }] }, row.session));
    for (var step of row.steps) {
      if (step.started) s.cliSessionId = SID;
      if (step.append) fs.appendFileSync(file, step.append);
      if (step.sidecar) writeSidecar(file, step.sidecar);
      if (step.rename) await refresh.rename(s, step.rename);
      if (step.renameWhileReading) {
        await Promise.all([refresh(s), refresh(s), refresh.rename(s, step.renameWhileReading)]);
        assert.equal(s.title, step.renameWhileReading);
      }
      if (step.shows) {
        await refresh(s);
        assert.equal(s.title, step.shows);
      }
    }
    assert.deepEqual(sent, row.sends || [], "what the agent was sent");
  });
});

test("AC20: a later read takes only what was appended, and a replaced or shorter file is read anew", async function () {
  var dir = claudeDir();
  var file = transcriptFile(dir, CWD, SID);
  fs.writeFileSync(file, userLine("a".repeat(200000)) + aiTitle("First"));
  var first = await transcriptTitle.readTitles(file, SID);
  fs.appendFileSync(file, userLine("more"));
  var asked = [];
  var realOpen = fs.promises.open;
  fs.promises.open = async function () {
    var fh = await realOpen.apply(this, arguments);
    var read = fh.read;
    fh.read = function (buffer, offset, length, position) { asked.push(position); return read.apply(fh, arguments); };
    return fh;
  };
  try {
    var second = await transcriptTitle.readTitles(file, SID, first);
  } finally {
    fs.promises.open = realOpen;
  }
  assert.deepEqual(asked, [first.offset]);
  assert.equal(second.ai, "First");
  fs.writeFileSync(file, aiTitle("Shorter"));
  assert.deepEqual((await transcriptTitle.readTitles(file, SID, second)).aiTitles, ["Shorter"]);
});
