"use strict";
// In os-users mode a turn gives its session owner's Linux account the project
// only when the owner's access to the project is a known yes. One real project
// context with the real rights check; the grant, the account lookup and the
// agent are stand-ins, so no account is named to the host and nothing is run.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "rights-grant-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
process.env.HOME = path.join(SANDBOX, "userhome");
var PROJ = path.join(SANDBOX, "proj");
[process.env.CLAGENTIC_CONSOLE_HOME, process.env.HOME, PROJ].forEach(function (dir) {
  fs.mkdirSync(dir, { recursive: true });
});

// Replaced before lib/project.js takes its references.
var osUsers = require("../lib/os-users");
var grants = [];
function standInAccount(user) {
  return { linuxUser: user.linuxUser, info: { uid: process.geteuid(), gid: process.getegid(), home: process.env.HOME } };
}
require("../lib/project-shares").grantSessionAccess = function (projectPath, linuxUser) { grants.push([projectPath, linuxUser]); };
osUsers.resolveUserAccount = standInAccount;
osUsers.resolveOwnerAccount = function (o) {
  return o.osUsers && o.ownerId ? standInAccount(o.findUserById(o.ownerId)) : null;
};
osUsers.resolveOsUserInfo = function (linuxUser) { return standInAccount({ linuxUser: linuxUser }).info; };
osUsers.setUpSessionFolder = function () { return {}; };
osUsers.getLinuxUserHome = function () { return process.env.HOME; };

var queries = 0;
var openQueries = [];
var accounts = [];
var agent = {
  vendor: "claude",
  supportedModels: function () { return Promise.resolve([]); },
  createToolServer: function () { return null; },
  createQuery: function (opts) {
    queries++;
    accounts.push(opts.adapterOptions && opts.adapterOptions.CLAUDE && opts.adapterOptions.CLAUDE.linuxUser);
    var end;
    var ended = new Promise(function (resolve) { end = resolve; });
    var handle = {
      pushMessage: function () {},
      endInput: function () {},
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
var records = ["admin", "owner", "colleague"].map(function (key) {
  PEOPLE[key] = {
    id: "id-" + key, username: key, displayName: key, pinHash: "unused", role: key === "admin" ? "admin" : "user",
    linuxUser: "stand-in-" + key, createdAt: Date.now(), profile: { name: key },
  };
  return PEOPLE[key];
});
fs.writeFileSync(path.join(CONFIG_DIR, "users.json"),
  JSON.stringify({ multiUser: true, setupCode: null, users: records, invites: [], smtp: null }));

var allowed = [];
function lookup(slug) {
  return { slug: slug, visibility: "private", ownerId: PEOPLE.admin.id, allowedUsers: allowed };
}
var projectAccess = require("../lib/project-access").createProjectAccess({ users: users, onGetProjectAccess: lookup, isMultiUser: users.isMultiUser });
var ctx = require("../lib/project").createProjectContext({
  cwd: PROJ, slug: "grant", title: "grant", currentVersion: "0.0.0", osUsers: true,
  projectAccess: projectAccess,
  notificationsModule: { handleNotificationMessage: function () { return false; } },
  rights: require("../lib/rights").createRights({ users: users, projectAccess: projectAccess, osUsers: true, projects: new Map() }),
});
var sessionInput = require("../lib/session-input").createSessionInput({ getProject: function () { return ctx; } });
var { promptsFor } = require("../lib/prompt-registry");

// A console with one user: no user system, so nobody to ask about.
var alone = require("../lib/project").createProjectContext({
  cwd: PROJ, slug: "alone", title: "alone", currentVersion: "0.0.0",
  notificationsModule: { handleNotificationMessage: function () { return false; } },
});

test.after(async function () {
  openQueries.forEach(function (q) { q.close(); });
  await ctx.destroy({ reason: "test" });
  await alone.destroy({ reason: "test" });
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

async function until(predicate, label) {
  for (var i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(function (resolve) { setTimeout(resolve, 30); });
  }
  throw new Error("timed out waiting for " + label);
}

function page(key, session) {
  var ws = { _clagenticUser: PEOPLE[key], _clagenticAuthenticated: true, _clagenticActiveSession: session.localId, readyState: 1, inbox: [] };
  ws.send = function (data) { ws.inbox.push(JSON.parse(data)); };
  return ws;
}

// The turn was started, or the session says why it was not.
function settled(session, before) {
  return until(function () {
    return queries > before || session.history.some(function (e) { return e.type === "error"; });
  }, "the turn or its refusal");
}

function askPlan(session, project) {
  return promptsFor((project || ctx).sm).open(session, "plan", { toolName: "ExitPlanMode", toolInput: {}, vendor: "claude" }, { toolUseId: "plan-" + session.localId }).requestId;
}

function decide(ws, requestId, extra, project) {
  (project || ctx).handleMessage(ws, Object.assign({ type: "prompt_response", kind: "plan", requestId: requestId }, extra));
}

// Carries the session's plan out in a fresh context, answered from `ws`, and
// resolves the session that was opened for it. `change` comes between the
// answer and the start.
async function carryOut(session, ws, change, project) {
  var sm = (project || ctx).sm;
  var release;
  session.streamPromise = new Promise(function (resolve) { release = resolve; });
  var known = new Set(sm.sessions.keys());
  decide(ws, askPlan(session, project), { decision: "allow_clear_context", planContent: "the plan" }, project);
  if (change) change();
  release();
  var fresh;
  await until(function () {
    fresh = Array.from(sm.sessions.values()).find(function (s) { return !known.has(s.localId); });
    return !!fresh;
  }, "the fresh session");
  return fresh;
}

// Each caller makes the change at the last moment it can still reach the grant,
// and answers the session whose turn was asked for.
var CALLERS = [
  { name: "a message typed into the session", run: async function (session, change) {
    var before = queries;
    change();
    ctx.handleMessage(page("colleague", session), { type: "message", text: "carry on" });
    await settled(session, before);
    return session;
  } },
  { name: "feedback that refuses a plan", run: async function (session, change) {
    var before = queries;
    var requestId = askPlan(session);
    change();
    decide(page("colleague", session), requestId, { decision: "deny_with_feedback", feedback: "not like this" });
    await settled(session, before);
    return session;
  } },
  { name: "a plan carried out in a fresh context", run: async function (session, change) {
    var before = queries;
    var fresh = await carryOut(session, page("owner", session), change);
    await settled(fresh, before);
    return fresh;
  } },
  { name: "an automation", run: async function (session, change) {
    change();
    var out = await sessionInput.fireScheduled({ projectSlug: "grant", sessionId: String(session.localId), prompt: "carry on", recordId: "r1", createdBy: "test" });
    return { started: out.ok === true, reason: out.reason };
  } },
  { name: "a rewind", run: async function (session, change) {
    session.cliSessionId = "cli-" + session.localId;
    // Somebody else's session is rewound only by whoever may delete sessions.
    users.updateUserPermissions(PEOPLE.colleague.id, { sessionDelete: true });
    var ws = page("colleague", session);
    change();
    ctx.handleMessage(ws, { type: "rewind_preview", uuid: "u1" });
    await until(function () {
      return ws.inbox.some(function (m) { return m.type === "rewind_preview_result" || m.type === "rewind_error"; });
    }, "the answer to the rewind");
    return { started: ws.inbox.some(function (m) { return m.type === "rewind_preview_result"; }) };
  } },
];

var readStoredUsers = users.readStoredUsers;
var STATES = [
  { name: "its owner is removed from the project", may: false, reason: /owner no longer has access/, change: function () { allowed = [PEOPLE.colleague.id]; } },
  { name: "its owner's access cannot be checked", may: false, reason: /could not be checked/, change: function () {
    users.readStoredUsers = function () { throw new Error("the user file cannot be read"); };
  } },
  { name: "its owner has access", may: true, change: function () {} },
];

CALLERS.forEach(function (caller) {
  STATES.forEach(function (state) {
    test(caller.name + " while " + state.name, async function () {
      allowed = [PEOPLE.owner.id, PEOPLE.colleague.id];
      var session = ctx.sm.createSessionRaw({ ownerId: PEOPLE.owner.id, vendor: "claude" });
      grants.length = 0;
      var before = queries;
      try {
        var result = await caller.run(session, state.change);
        assert.deepEqual(grants, state.may ? [[PROJ, PEOPLE.owner.linuxUser]] : []);
        assert.equal(queries - before, state.may ? 1 : 0, "turns started");
        var refused = result.history
          ? result.history.filter(function (e) { return e.type === "error"; }).map(function (e) { return e.text; }).join(" ")
          : "";
        if (result.history && !state.may) assert.match(refused, state.reason);
        if (state.may) assert.equal(accounts[accounts.length - 1], PEOPLE.owner.linuxUser, "the account the turn starts as");
        if (result.started !== undefined) assert.equal(result.started, state.may, result.reason);
      } finally {
        users.readStoredUsers = readStoredUsers;
      }
    });
  });
});

// Who the session opened for a plan belongs to, and who can read it.
var FRESH = [
  { name: "a colleague who answers leaves it with the owner", visibility: "shared", owner: "owner", by: "colleague" },
  { name: "the plan of a private session stays private to its owner", visibility: "private", owner: "owner", by: "owner" },
  { name: "the plan of a session without an owner opens one without an owner", visibility: "shared", owner: null, by: "admin" },
  { name: "a console with one user opens it as before", visibility: "shared", owner: null, by: null },
];

FRESH.forEach(function (row) {
  test("a plan carried out in a fresh context: " + row.name, async function () {
    allowed = [PEOPLE.owner.id, PEOPLE.colleague.id];
    var project = row.by ? ctx : alone;
    var ownerId = row.owner ? PEOPLE[row.owner].id : null;
    var session = project.sm.createSessionRaw({ ownerId: ownerId, sessionVisibility: row.visibility, vendor: "claude" });
    var ws = page(row.by || "owner", session);
    if (!row.by) delete ws._clagenticUser;
    var before = queries;
    grants.length = 0;
    var fresh = await carryOut(session, ws, null, project);
    await settled(fresh, before);
    // Without os-users mode nothing is asked for the project.
    if (!row.by) assert.deepEqual(grants, []);
    assert.equal(fresh.ownerId, ownerId);
    assert.equal(fresh.sessionVisibility, row.visibility);
    if (!row.owner) return;
    assert.equal(projectAccess.canReadSession(PEOPLE.owner, fresh), true, "its owner reads it");
    assert.equal(projectAccess.canReadSession(PEOPLE.colleague, fresh), row.visibility === "shared", "a colleague reads it");
  });
});
