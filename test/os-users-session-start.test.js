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
function standInAccount(user) {
  if (!user.linuxUser) {
    throw new osUsers.OsUserError(osUsers.OS_USER_ERROR.UNMAPPED, "No Linux account is mapped to this user, so nothing was started");
  }
  return { linuxUser: user.linuxUser, info: { uid: process.geteuid(), gid: process.getegid(), home: process.env.HOME } };
}
osUsers.grantProjectAccess = function () {};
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
var agent = {
  vendor: "claude",
  supportedModels: function () { return Promise.resolve([]); },
  createToolServer: function () { return null; },
  forkSession: function () {
    starts.push({ what: "fork" });
    return Promise.resolve({ sessionId: "forked-" + starts.length });
  },
  createQuery: function (opts) {
    var claude = (opts.adapterOptions && opts.adapterOptions.CLAUDE) || {};
    starts.push({ what: "query", account: claude.linuxUser || null });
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
  await ctx.destroy({ reason: "test" });
  await plain.destroy({ reason: "test" });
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

test("a person's first message makes a session of nobody theirs, and it starts as them", async function () {
  var session = ctx.sm.createSession({ activate: false });
  var before = starts.length;
  ctx.handleMessage(page("admin", session), { type: "message", text: "hello" });
  await until(function () { return starts.length > before; }, "the turn");
  assert.equal(session.ownerId, PEOPLE.admin.id);
  assert.equal(starts[before].account, "stand-in-admin");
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
});
