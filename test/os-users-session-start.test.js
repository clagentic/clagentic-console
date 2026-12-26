"use strict";
// Who a session is for. In os-users mode nothing starts for a session that
// belongs to nobody, and a session opened from the command line or by a trigger
// file can name its user. Real project contexts with the real rights check,
// session input, scheduler and trigger watcher; the account lookup, the grant
// and the agent are stand-ins, so no account is named to the host and nothing
// is run.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "session-start-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
process.env.HOME = path.join(SANDBOX, "userhome");
var PROJ = path.join(SANDBOX, "proj");
var PLAIN_PROJ = path.join(SANDBOX, "plain");
[process.env.CLAGENTIC_CONSOLE_HOME, process.env.HOME, PROJ, PLAIN_PROJ].forEach(function (dir) {
  fs.mkdirSync(dir, { recursive: true });
});

// Replaced before lib/project.js takes its references.
var osUsers = require("../lib/os-users");
var lookupDown = false;
function standInAccount(user) {
  if (lookupDown) throw new osUsers.OsUserError(osUsers.OS_USER_ERROR.LOOKUP_FAILED, "The account could not be looked up");
  if (!user.linuxUser) {
    throw new osUsers.OsUserError(osUsers.OS_USER_ERROR.UNMAPPED, "No Linux account is mapped to this user, so nothing was started");
  }
  return { linuxUser: user.linuxUser, info: { uid: process.geteuid(), gid: process.getegid(), home: process.env.HOME } };
}
// The access entries are set by two programs; stand-ins for them write down what
// they are asked to set, so the console's own way to them runs.
var BIN = path.join(SANDBOX, "bin");
var ENTRIES = path.join(SANDBOX, "entries.log");
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, "setfacl"), "#!/bin/sh\necho \"$*\" >> \"" + ENTRIES + "\"\n", { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "getfacl"), "#!/bin/sh\nprintf 'user::rwx\\ngroup::r-x\\nother::r-x\\n'\n", { mode: 0o755 });
process.env.PATH = BIN + path.delimiter + process.env.PATH;
// The sandbox lies below a folder anybody may write in, which the console does
// not share; where it lies is not what these rows look at.
require("../lib/link-rule").linkRefusal = function () {};
osUsers.resolveUserAccount = standInAccount;
osUsers.resolveOwnerAccount = function (o) {
  return o.osUsers && o.ownerId ? standInAccount(o.findUserById(o.ownerId)) : null;
};
osUsers.resolveOsUserInfo = function (linuxUser) { return standInAccount({ linuxUser: linuxUser }).info; };
osUsers.setUpSessionFolder = function () { return {}; };
osUsers.getLinuxUserHome = function () { return process.env.HOME; };

// Every agent process or fork that was asked for, with the account it was for.
var starts = [];
var openQueries = [];
var renames = [];
var agent = {
  vendor: "claude",
  supportedModels: function () { return Promise.resolve([]); },
  createToolServer: function () { return null; },
  renameSession: function (id, title) {
    renames.push(title);
    return Promise.resolve();
  },
  forkSession: function () {
    starts.push({ what: "fork" });
    return Promise.resolve({ sessionId: "forked-" + starts.length });
  },
  createQuery: function (opts) {
    var claude = (opts.adapterOptions && opts.adapterOptions.CLAUDE) || {};
    starts.push({ what: "query", account: claude.linuxUser || null, given: given(String(claude.linuxUser).replace("stand-in-", "")) });
    var end;
    var ended = new Promise(function (resolve) { end = resolve; });
    var handle = {
      pushMessage: function () {},
      endInput: function () {},
      acceptsMessages: function () { return false; },
      stopPending: function () { return false; },
      finish: function () { end({ done: true }); },
      close: function () { end({ done: true }); },
      abort: function () { end({ done: true }); },
      rewindFiles: function () { return Promise.resolve({ canRewind: true, filesChanged: [] }); },
    };
    handle[Symbol.asyncIterator] = function () { return { next: function () { return ended; } }; };
    openQueries.push(handle);
    return Promise.resolve(handle);
  },
};
require("../lib/yoke").createAdapters = function () { return { adapters: { claude: agent }, auth: { claude: true } }; };

var users = require("../lib/users");
var CONFIG_DIR = require("../lib/config").CONFIG_DIR;
fs.mkdirSync(CONFIG_DIR, { recursive: true });
var PEOPLE = {};
var records = ["admin", "owner", "colleague", "outsider", "nomap"].map(function (key) {
  PEOPLE[key] = {
    id: "id-" + key, username: key, displayName: key, pinHash: "unused", role: key === "admin" ? "admin" : "user",
    linuxUser: key === "nomap" ? null : "stand-in-" + key, createdAt: Date.now(), profile: { name: key },
  };
  return PEOPLE[key];
});
function writeUsers(multiUser) {
  fs.writeFileSync(path.join(CONFIG_DIR, "users.json"),
    JSON.stringify({ multiUser: multiUser, setupCode: null, users: records, invites: [], smtp: null }));
}
writeUsers(true);

function lookup(slug) {
  return { slug: slug, visibility: "private", ownerId: PEOPLE.owner.id, allowedUsers: [PEOPLE.colleague.id, PEOPLE.nomap.id] };
}
var projectAccess = require("../lib/project-access").createProjectAccess({ users: users, onGetProjectAccess: lookup, isMultiUser: users.isMultiUser });
function makeContext(slug, cwd, isolated) {
  return require("../lib/project").createProjectContext({
    cwd: cwd, slug: slug, title: slug, currentVersion: "0.0.0", osUsers: isolated,
    projectAccess: projectAccess,
    notificationsModule: { handleNotificationMessage: function () { return false; } },
    rights: require("../lib/rights").createRights({ users: users, projectAccess: projectAccess, osUsers: isolated, projects: new Map() }),
  });
}
// `ctx` isolates its people at the OS level; `plain` has the same people without.
var ctx = makeContext("p", PROJ, true);
var plain = makeContext("plain", PLAIN_PROJ, false);
var projects = { p: ctx, plain: plain };
function getProject(slug) { return projects[slug] || null; }
var sessionInput = require("../lib/session-input").createSessionInput({ getProject: getProject });
var { handleSessionCommand } = require("../lib/session-input-ipc");
var { parseSessionArgs } = require("../lib/cli/session-subcommands");
var { attachExternalTrigger } = require("../lib/project-external-trigger");
var { createScheduledInputService } = require("../lib/scheduled-input/service");
var { promptsFor } = require("../lib/prompt-registry");

var clock = Date.now();
var schedules = createScheduledInputService({
  dir: path.join(SANDBOX, "schedules"), getProject: getProject, sessionInput: sessionInput,
  now: function () { return clock; }, setTimer: function () { return null; }, clearTimer: function () {},
});
schedules.attachProject("p");
schedules.attachProject("plain");

test.after(async function () {
  openQueries.forEach(function (q) { q.close(); });
  schedules.stop();
  for (var slug of Object.keys(projects)) await projects[slug].destroy({ reason: "test" });
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function pause(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function until(predicate, label) {
  for (var i = 0; i < 100; i++) {
    if (predicate()) return;
    await pause(20);
  }
  throw new Error("timed out waiting for " + label);
}

function page(key, session) {
  var ws = { _clagenticUser: PEOPLE[key], _clagenticAuthenticated: true, _clagenticActiveSession: session.localId, readyState: 1, inbox: [] };
  ws.send = function (data) { ws.inbox.push(JSON.parse(data)); };
  return ws;
}

var seq = 0;
// A stored session with one turn behind it, owned by `key` or by nobody.
function seed(project, key) {
  var session = project.sm.createSession(Object.assign({ activate: false }, key ? { ownerId: PEOPLE[key].id } : {}));
  session.cliSessionId = "cli-" + (++seq);
  session.title = "seeded";
  var entry = { type: "message_uuid", uuid: "u1", messageType: "user" };
  project.sm.recordHistoryEntry(session, entry, true);
  session.messageUUIDs = [{ uuid: "u1", type: "user", historyIndex: 0 }];
  project.sm.saveSessionFile(session);
  return session;
}

var NOBODY = /belongs to no user.*--user.*"user"/;
// A schedule keeps its own short reason on the record.
var KEPT_AS = { "scheduled input": /belonged to no user when it was due/ };
function errorsOf(session) {
  return session.history.filter(function (e) { return e.type === "error"; }).map(function (e) { return e.text; }).join("\n");
}

// One row for each way a turn or a file operation is asked of a session. A row
// runs the real entry point and resolves the words its caller was given.
var STARTS = {
  "send-input": async function (s) {
    var out = await sessionInput.sendInput({ projectSlug: "p", sessionId: s.cliSessionId, prompt: "go" });
    return out.reason || errorsOf(s);
  },
  "send-input to a stored session that is not in memory": async function (s) {
    ctx.sm.sessions.delete(s.localId);
    var out = await sessionInput.sendInput({ projectSlug: "p", sessionId: s.cliSessionId, prompt: "go" });
    return out.reason || "";
  },
  "scheduled input": async function (s) {
    var made = schedules.create("p", { target: { sessionId: s.cliSessionId, sessionIdKind: "vendor" }, session: s, kind: "once", text: "go", createdBy: "test", at: clock + 1000 });
    assert.equal(made.ok, true, made.reason);
    clock += 60000;
    schedules.tick();
    var record = null;
    await until(function () {
      record = schedules.list("p", { sessionId: s.cliSessionId, state: "any" }).inputs[0];
      return record.lastOutcome && record.lastOutcome !== "sending";
    }, "the schedule to be settled");
    var fired = starts.length;
    clock += 60000;
    schedules.tick();
    await pause(50);
    assert.equal(starts.length, fired, "a schedule that was not sent is not tried again");
    return record.notSent || "";
  },
  "a loop's turn": async function (s) {
    s.loop = { active: true, iteration: 1, role: "coder", loopId: "loop_1" };
    await ctx.sdk.startQuery(s, "go", undefined, undefined, "loop", "m-loop");
    return errorsOf(s);
  },
  "the turn of an approved plan": async function (s) {
    var requestId = promptsFor(ctx.sm).open(s, "plan", { toolName: "ExitPlanMode", toolInput: {}, vendor: "claude" }, { toolUseId: "plan-" + s.localId }).requestId;
    var before = ctx.sm.sessions.size;
    ctx.handleMessage(page("admin", s), { type: "prompt_response", kind: "plan", requestId: requestId, decision: "allow_clear_context", planContent: "the plan" });
    await until(function () { return ctx.sm.sessions.size > before; }, "the session of the plan");
    var made = Array.from(ctx.sm.sessions.values()).pop();
    await until(function () { return errorsOf(made); }, "the refusal").catch(function () {});
    return errorsOf(made);
  },
  "fork": async function (s) {
    var ws = page("admin", s);
    ctx.handleMessage(ws, { type: "fork_session", uuid: "u1" });
    await until(function () { return ws.inbox.some(function (m) { return m.type === "error" || m.type === "fork_complete"; }); }, "the fork");
    return ws.inbox.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.text; }).join("\n");
  },
  "rewind preview": async function (s) {
    var ws = page("admin", s);
    ctx.handleMessage(ws, { type: "rewind_preview", uuid: "u1" });
    await until(function () { return ws.inbox.some(function (m) { return /^rewind_/.test(m.type); }); }, "the preview");
    return ws.inbox.map(function (m) { return m.type === "rewind_error" ? m.text : ""; }).join("");
  },
  "rewind execute": async function (s) {
    var ws = page("admin", s);
    ctx.handleMessage(ws, { type: "rewind_execute", uuid: "u1", mode: "files" });
    await until(function () {
      return ws.inbox.concat(s.history).some(function (m) { return /^rewind_(error|complete)$/.test(m.type); });
    }, "the rewind");
    return ws.inbox.map(function (m) { return m.type === "rewind_error" ? m.text : ""; }).join("");
  },
};

Object.keys(STARTS).forEach(function (name) {
  test("nothing starts for a session of nobody: " + name, async function () {
    var session = seed(ctx, null);
    var before = starts.length;
    var said = await STARTS[name](session);
    await pause(50);
    assert.equal(starts.length, before, "no agent process and no fork");
    assert.match(said, KEPT_AS[name] || NOBODY);
  });
});

test("with one person, writing into a session of nobody says it may be forked now", async function () {
  var session = seed(ctx, null);
  var all = records;
  records = [PEOPLE.admin];
  writeUsers(true);
  try {
    var ws = page("admin", session);
    ctx.handleMessage(ws, { type: "message", text: "hello" });
    await pause(50);
    assert.equal(session.ownerId, PEOPLE.admin.id);
    assert.deepEqual(ws.inbox.filter(function (m) { return m.type === "session_has_owner"; }),
      [{ type: "session_has_owner", localId: session.localId, mine: true, forkRefusal: "" }]);
  } finally {
    records = all;
    writeUsers(true);
  }
});

[
  { name: "of nobody", owner: null, asked: 0 },
  { name: "of a person with an account", owner: "owner", asked: 1 },
  { name: "of a person whose account cannot be used", owner: "nomap", asked: 0, said: /could not take the new name: No Linux account/ },
].forEach(function (row) {
  test("a rename of a session " + row.name + " changes the console's title", async function () {
    var session = seed(ctx, row.owner);
    var ws = page("admin", session);
    var before = renames.length;
    ctx.handleMessage(ws, { type: "rename_session", id: session.localId, title: "A new name" });
    await pause(50);
    assert.equal(session.title, "A new name");
    assert.equal(renames.length - before, row.asked, "what the agent was asked");
    var errors = ws.inbox.filter(function (m) { return m.type === "error"; }).map(function (m) { return m.text; });
    if (row.said) assert.match(errors.join("\n"), row.said);
    else assert.deepEqual(errors, []);
  });
});

test("a message that waited for a query to end starts nothing once its session is nobody's", async function () {
  var session = seed(ctx, "owner");
  var before = starts.length;
  await sessionInput.sendInput({ projectSlug: "p", sessionId: session.cliSessionId, prompt: "first" });
  await until(function () { return session.queryInstance; }, "the first query");
  ctx.sdk.pushMessage(session, "second", undefined, "trigger", "m-wait");
  assert.equal(session.pendingMessages.length, 1);
  session.ownerId = null;
  session.queryInstance.finish();
  await until(function () { return errorsOf(session); }, "the refusal").catch(function () {});
  assert.equal(starts.length, before + 1, "only the first turn started");
  assert.match(errorsOf(session), NOBODY);
});

test("a session of nobody that is taken over starts as that person, and so does what is scheduled into it", async function () {
  var session = seed(ctx, null);
  var made = schedules.create("p", { target: { sessionId: session.cliSessionId, sessionIdKind: "vendor" }, session: session, kind: "once", text: "later", createdBy: "test", at: clock + 1000 });
  assert.equal(made.ok, true, made.reason);
  var before = starts.length;
  var ws = page("admin", session);
  ctx.handleMessage(ws, { type: "message", text: "hello" });
  await pause(50);
  assert.equal(starts.length, before, "asked first");
  // This context lists no scheduled input of its own, so none is named.
  ctx.handleMessage(ws, { type: "take_over_session", localId: session.localId, scheduled: [] });
  assert.equal(session.ownerId, PEOPLE.admin.id);
  clock += 60000;
  schedules.tick();
  await until(function () { return starts.length > before; }, "the scheduled turn");
  assert.equal(starts[before].account, "stand-in-admin");
});

test("an administrator without a usable account is not made the owner", async function () {
  var session = seed(ctx, null);
  var account = PEOPLE.admin.linuxUser;
  PEOPLE.admin.linuxUser = null;
  writeUsers(true);
  try {
    var ws = page("admin", session);
    ctx.handleMessage(ws, { type: "take_over_session", localId: session.localId, scheduled: [] });
    var refused = ws.inbox.filter(function (m) { return m.type === "session_takeover_refused"; });
    assert.match(refused.length ? refused[0].text : "", /did not make this session yours\. No Linux account/);
    assert.equal(session.ownerId, null);
  } finally {
    PEOPLE.admin.linuxUser = account;
    writeUsers(true);
  }
});

test("an administrator still reads a session of nobody", async function () {
  var session = seed(ctx, null);
  var ws = page("admin", session);
  ctx.handleMessage(ws, { type: "load_more_history", before: 1 });
  await until(function () { return ws.inbox.some(function (m) { return m.type === "history_prepend"; }); }, "the history");
  var listed = ctx.sm.mapSessionForClient(session, null);
  assert.equal(listed.title, "seeded");
});

// --- opening ---

function cli(args) {
  var parsed = parseSessionArgs("open-session", args);
  if (parsed.error) return { ok: false, result: "usage", reason: parsed.error };
  return handleSessionCommand(sessionInput, Object.assign({ cmd: "open_session" }, parsed.request));
}

// Drops one file and answers the record the console kept of it.
async function drop(fields) {
  var dir = fs.mkdtempSync(path.join(SANDBOX, "triggers-"));
  var file = Object.assign({ version: 1, id: "t" + (++seq), projectSlug: "p", initialPrompt: "go", createdAt: new Date().toISOString() }, fields);
  fs.writeFileSync(path.join(dir, file.id + ".json"), JSON.stringify(file));
  var watcher = attachExternalTrigger({ triggersDir: dir, getProject: getProject, sessionInput: sessionInput });
  watcher.startWatcher();
  var done = path.join(dir, "processed", file.id + ".json");
  await until(function () { return fs.existsSync(done) && /"result"/.test(fs.readFileSync(done, "utf8")); }, "the trigger to be handled");
  watcher.stopWatcher();
  return JSON.parse(fs.readFileSync(done, "utf8")).result;
}

var OPENERS = {
  "the CLI": function (slug, fields) {
    var args = ["--project", slug, "--prompt", "go"];
    if (fields.user !== undefined) args.push("--user", fields.user);
    return cli(args);
  },
  "a version 1 trigger": function (slug, fields) { return drop(Object.assign({ version: 1, projectSlug: slug }, fields)); },
  "a version 2 trigger": function (slug, fields) { return drop(Object.assign({ version: 2, projectSlug: slug }, fields)); },
};

function sessionsOf(project) {
  return { count: project.sm.sessions.size, files: fs.readdirSync(project.sm.sessionsDir).length };
}

Object.keys(OPENERS).forEach(function (name) {
  test("an open that names nobody is refused and leaves no session: " + name, async function () {
    var before = sessionsOf(ctx);
    var began = starts.length;
    var out = await OPENERS[name]("p", {});
    assert.equal(out.result, "refused", out.reason);
    assert.match(out.reason, NOBODY);
    assert.deepEqual(sessionsOf(ctx), before);
    assert.equal(starts.length, began);
  });

  test("an open that names a user is theirs from the first turn: " + name, async function () {
    var before = starts.length;
    var out = await OPENERS[name]("p", { user: "Colleague" });
    assert.equal(out.result, "opened", out.reason);
    var session = ctx.sm.sessions.get(Number(out.consoleSessionId));
    assert.equal(session.ownerId, PEOPLE.colleague.id);
    assert.equal(starts.length, before + 1);
    assert.equal(starts[before].account, "stand-in-colleague");
  });
});

var REFUSED_NAMES = [
  { name: "a name nobody has", slug: "p", user: "stranger", reason: /unknown user "stranger"/ },
  { name: "a user without a Linux account", slug: "p", user: "nomap", reason: /nomap.*No Linux account is mapped/ },
  { name: "a user without access to the project", slug: "p", user: "outsider", reason: /outsider.*no access to this project/ },
  { name: "a user without access, without os-users mode", slug: "plain", user: "outsider", reason: /outsider.*no access to this project/ },
  { name: "an empty name", slug: "p", user: "", reason: /user must be a non-empty string/ },
  { name: "a value that is not text", slug: "p", user: 7, reason: /user must be a non-empty string/ },
  { name: "a name on a console with one user", slug: "plain", user: "owner", single: true, reason: /unknown user "owner"/ },
];

REFUSED_NAMES.forEach(function (row) {
  test("an open is refused for " + row.name, async function () {
    var before = sessionsOf(projects[row.slug]);
    var began = starts.length;
    if (row.single) writeUsers(false);
    var out;
    try {
      out = await sessionInput.openSession({ projectSlug: row.slug, prompt: "go", user: row.user });
    } finally {
      writeUsers(true);
    }
    assert.equal(out.result, "refused", out.reason);
    assert.match(out.reason, row.reason);
    assert.deepEqual(sessionsOf(projects[row.slug]), before);
    assert.equal(starts.length, began);
  });
});

// A session the console identifies as the opener runs as the console itself, so
// these are of a console without os-users mode.
var BY_A_SESSION = [
  { name: "another person is refused", user: "colleague", result: "refused" },
  { name: "the same person opens it as that person", user: "owner", result: "opened" },
  { name: "nobody opens it as that person", user: undefined, result: "opened" },
];

BY_A_SESSION.forEach(function (row) {
  test("from a person's own session, naming " + row.name, async function () {
    var opener = seed(plain, "owner");
    opener.isProcessing = true;
    var before = plain.sm.sessions.size;
    var out = await sessionInput.openSession({ projectSlug: "plain", prompt: "go", user: row.user, senderProject: "plain", senderSessionId: String(opener.localId) });
    opener.isProcessing = false;
    assert.equal(out.result, row.result, out.reason);
    if (row.result === "refused") {
      assert.equal(plain.sm.sessions.size, before);
      return;
    }
    assert.equal(plain.sm.sessions.get(Number(out.consoleSessionId)).ownerId, PEOPLE.owner.id);
  });
});

// A project of its own for each row: the console gives a person a folder once
// while it runs.
function freshProject() {
  var slug = "g" + (++seq);
  var dir = path.join(SANDBOX, slug);
  fs.mkdirSync(dir);
  projects[slug] = makeContext(slug, dir, true);
  return slug;
}
function given(account) {
  var log = fs.existsSync(ENTRIES) ? fs.readFileSync(ENTRIES, "utf8") : "";
  return log.split("d:u:stand-in-" + account + ":").length - 1;
}

var GIVEN = {
  "open-session by the command line": function (slug, key) { return OPENERS["the CLI"](slug, { user: key }); },
  "a trigger that opens": function (slug, key) { return drop({ projectSlug: slug, user: key }); },
  "send-input": function (slug, key) {
    return sessionInput.sendInput({ projectSlug: slug, sessionId: seed(projects[slug], key).cliSessionId, prompt: "go" });
  },
  "a trigger that sends": function (slug, key) {
    return drop({ version: 2, projectSlug: slug, sessionId: seed(projects[slug], key).cliSessionId });
  },
};

Object.keys(GIVEN).forEach(function (name) {
  test("the folder is given before the agent starts: " + name, async function () {
    var slug = freshProject();
    var before = starts.length;
    var earlier = given("admin");
    var out = await GIVEN[name](slug, "admin");
    await until(function () { return starts.length > before; }, "the turn");
    assert.equal(out.ok, true, out.reason);
    assert.equal(starts[before].given - earlier, 1, "by the time the agent started");
    assert.equal(given("admin") - earlier, 1);
  });

  test("nothing is given to somebody without rights: " + name, async function () {
    var slug = freshProject();
    var before = starts.length;
    var out = await GIVEN[name](slug, "outsider");
    assert.equal(out.result, "refused", out.reason);
    assert.equal(given("outsider"), 0);
    assert.equal(starts.length, before);
  });
});

var USERS_FILE = path.join(CONFIG_DIR, "users.json");
var FAULTS = {
  "the account cannot be looked up": { begin: function () { lookupDown = true; }, end: function () { lookupDown = false; } },
  "the user file cannot be read": { begin: function () { fs.writeFileSync(USERS_FILE, "{"); }, end: function () { writeUsers(true); } },
};

Object.keys(FAULTS).forEach(function (fault) {
  ["opens a session", "sends into one"].forEach(function (what) {
    test("a trigger that " + what + " stays while " + fault + ", and is carried out once", async function (t) {
      var session = seed(ctx, "admin");
      var fields = what === "opens a session" ? { user: "admin" } : { version: 2, sessionId: session.cliSessionId };
      var dir = fs.mkdtempSync(path.join(SANDBOX, "triggers-"));
      var file = Object.assign({ version: 1, id: "f" + (++seq), projectSlug: "p", initialPrompt: "go", createdAt: new Date().toISOString() }, fields);
      var pending = path.join(dir, file.id + ".json");
      fs.writeFileSync(pending, JSON.stringify(file));
      var watcher = attachExternalTrigger({ triggersDir: dir, getProject: getProject, sessionInput: sessionInput });
      t.after(function () { watcher.stopWatcher(); });
      var sessions = sessionsOf(ctx);
      var before = starts.length;
      FAULTS[fault].begin();
      try {
        watcher.startWatcher();
        await pause(100);
        assert.equal(fs.existsSync(pending), true, "the file stays");
        assert.deepEqual(sessionsOf(ctx), sessions, "no session is left behind");
      } finally {
        FAULTS[fault].end();
      }
      watcher.stopWatcher();
      watcher.startWatcher();
      await until(function () { return starts.length > before; }, "the turn");
      watcher.stopWatcher();
      watcher.startWatcher();
      await pause(100);
      watcher.stopWatcher();
      assert.equal(starts.length, before + 1);
      assert.equal(fs.existsSync(pending), false);
    });
  });
});

var FOR_GOOD = [["stranger", /unknown user/], ["outsider", /no access to this project/], ["nomap", /No Linux account/]];
FOR_GOOD.forEach(function (row) {
  test("a trigger is refused for good for " + row[0], async function () {
    var out = await drop({ user: row[0] });
    assert.equal(out.result, "refused");
    assert.match(out.reason, row[1]);
    assert.equal(out.retryable, undefined);
  });
});

test("a trigger that names a session and a user sends nothing and changes no owner", async function () {
  var session = seed(ctx, "owner");
  var before = starts.length;
  var out = await drop({ version: 2, sessionId: session.cliSessionId, user: "colleague" });
  assert.equal(out.result, "refused", out.reason);
  assert.match(out.reason, /keeps its own owner/);
  assert.equal(session.ownerId, PEOPLE.owner.id);
  assert.equal(starts.length, before);
});

// --- a console without os-users mode ---

var WITHOUT = {
  "open-session": async function () { return (await sessionInput.openSession({ projectSlug: "plain", prompt: "go" })).result === "opened"; },
  "a trigger": async function () { return (await drop({ projectSlug: "plain" })).result === "opened"; },
  "send-input": async function (s) { return (await sessionInput.sendInput({ projectSlug: "plain", sessionId: s.cliSessionId, prompt: "go" })).ok; },
  "a schedule": async function (s) {
    var made = schedules.create("plain", { target: { sessionId: s.cliSessionId, sessionIdKind: "vendor" }, session: s, kind: "once", text: "go", createdBy: "test", at: clock + 1000 });
    assert.equal(made.ok, true, made.reason);
    clock += 60000;
    var before = starts.length;
    schedules.tick();
    await until(function () { return starts.length > before; }, "the scheduled turn").catch(function () {});
    return starts.length > before;
  },
  "a rewind preview": async function (s) {
    var ws = page("admin", s);
    plain.handleMessage(ws, { type: "rewind_preview", uuid: "u1" });
    await until(function () { return ws.inbox.some(function (m) { return /^rewind_/.test(m.type); }); }, "the preview");
    return ws.inbox.some(function (m) { return m.type === "rewind_preview_result"; });
  },
};

Object.keys(WITHOUT).forEach(function (name) {
  test("without os-users mode a session of nobody starts as before: " + name, async function () {
    var session = seed(plain, null);
    var before = starts.length;
    assert.equal(await WITHOUT[name](session), true);
    await until(function () { return starts.length > before; }, "the start");
    assert.equal(starts[before].account, null);
  });
});

// --- what the log says at start ---

function logged(fn) {
  var lines = [];
  var saved = { log: console.log, warn: console.warn };
  console.log = console.warn = function () { lines.push(Array.prototype.join.call(arguments, " ")); };
  try { fn(); } finally { console.log = saved.log; console.warn = saved.warn; }
  return lines.join("\n");
}

var AT_START = [
  { name: "with such a trigger and schedule", pending: true, isolated: true },
  { name: "with none", pending: false, isolated: true },
  { name: "without os-users mode", pending: true, isolated: false },
];

AT_START.forEach(function (row) {
  test("the start names what will no longer run, " + row.name, function () {
    var dir = fs.mkdtempSync(path.join(SANDBOX, "start-"));
    var write = function (name, fields) {
      fs.writeFileSync(path.join(dir, name), JSON.stringify(Object.assign({ version: 2, id: name.slice(0, -5), projectSlug: "not-there", initialPrompt: "go", createdAt: new Date().toISOString() }, fields)));
    };
    write("named-" + seq + ".json", { user: "owner" });
    if (row.pending) write("nameless.json", {});
    var session = seed(ctx, row.pending ? null : "owner");
    var listDir = path.join(SANDBOX, "start-schedules-" + (++seq));
    var deps = { dir: listDir, getProject: getProject, sessionInput: sessionInput, setTimer: function () { return null; }, clearTimer: function () {} };
    var first = createScheduledInputService(deps);
    first.attachProject("p");
    var made = first.create("p", { target: { sessionId: session.cliSessionId, sessionIdKind: "vendor" }, session: session, kind: "once", text: "go", createdBy: "test", at: Date.now() + 3600000 });
    first.stop();
    var before = starts.length;
    var watcher = attachExternalTrigger({ triggersDir: dir, getProject: getProject, sessionInput: sessionInput, osUsers: row.isolated });
    var again = createScheduledInputService(Object.assign({ osUsers: row.isolated }, deps));
    var said = logged(function () {
      watcher.startWatcher();
      again.attachProject("p");
    });
    watcher.stopWatcher();
    again.stop();
    assert.equal(starts.length, before);
    var lines = said.split("\n").filter(function (l) { return /no user|nobody/.test(l) && !/Unknown projectSlug/.test(l); });
    if (!row.pending || !row.isolated) {
      assert.deepEqual(lines, []);
      return;
    }
    assert.equal(lines.length, 2, said);
    assert.match(lines[0], /nameless\.json.*"user"/);
    assert.doesNotMatch(lines[0], /named-/);
    assert.match(lines[1], new RegExp(made.record.id + ".*--user"));
  });
});
