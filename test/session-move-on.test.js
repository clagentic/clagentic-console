"use strict";
// A session opened without a page is removed when its first turn does not
// start. Only the pages on it move on: each to another session of the project
// that its person may read, else to a new one of their own. Real session
// manager, real session-input and trigger watcher, real access rule.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var home = fs.mkdtempSync(path.join(os.tmpdir(), "console-move-on-"));
process.env.CLAGENTIC_CONSOLE_HOME = home;

var { removeTempHome } = require("./helpers/remove-temp-home");
var users = require("../lib/users");
var { createSessionManager } = require("../lib/sessions");
var { createSessionInput } = require("../lib/session-input");
var { attachExternalTrigger } = require("../lib/project-external-trigger");

test.after(function () { removeTempHome(home); });

var PRIVATE_TITLE = "alice private";
var PRIVATE_TEXT = "text of alice only";

function nextTick() { return new Promise(function (r) { setImmediate(r); }); }

// Each page: [name, person, the session it is on when the start fails]. A page
// named in `leaves` disconnects after it went there. `expect` names the session
// each remaining page is on afterwards; "new" is one made for its person.
var ROWS = [
  { name: "a second person's page moves to a session they may read",
    pages: [["bob", "bob", "opened"], ["alice", "alice", "private"]],
    expect: { bob: "shared", alice: "private" } },
  { name: "the same for a session a trigger file opened", trigger: true,
    pages: [["bob", "bob", "opened"], ["alice", "alice", "private"]],
    expect: { bob: "shared", alice: "private" } },
  { name: "nothing they may read: two pages of one person end in one new session", noShared: true,
    pages: [["bob", "bob", "opened"], ["bob2", "bob", "opened"], ["alice", "alice", "private"]],
    expect: { bob: "new", bob2: "new", alice: "private" } },
  { name: "nobody is on it any more, though it was the last one opened", leaves: ["bob"],
    pages: [["alice", "alice", "private"], ["bob", "bob", "opened"]],
    expect: { alice: "private" } },
  { name: "nobody was ever on it",
    pages: [["bob", "bob", "shared"], ["alice", "alice", "private"]],
    expect: { bob: "shared", alice: "private" } },
  { name: "without accounts the page on it moves to the newest one left", noAccounts: true,
    pages: [["one", null, "opened"]],
    expect: { one: "private" } },
  { name: "without accounts a page on another session stays", noAccounts: true,
    pages: [["two", null, "shared"], ["one", null, "opened"]],
    expect: { two: "shared", one: "private" } },
  { name: "without accounts and with nothing left the page gets a new one", noAccounts: true, onlyOpened: true,
    pages: [["one", null, "opened"]],
    expect: { one: "new" } },
];

async function runRow(row, dir) {
  var pages = [];
  function mayRead(ws) {
    if (!ws._clagenticUser) return null;
    return function (s) { return users.canAccessSession(ws._clagenticUser.id, s, { visibility: "public" }); };
  }
  var sm = createSessionManager({
    cwd: dir,
    send: function (obj) { pages.forEach(function (ws) { ws.send(JSON.stringify(obj)); }); },
    sendTo: function (ws, obj) { ws.send(JSON.stringify(obj)); },
    sendEach: function (fn) { pages.forEach(function (ws) { fn(ws, mayRead(ws)); }); },
  });
  var initial = sm.getActiveSession();
  var ids = {};
  var owner = function (person) { return row.noAccounts ? null : person; };
  if (!row.noShared) ids.shared = sm.createSession({ ownerId: owner("bob"), activate: false }).localId;
  var secret = sm.createSession({ ownerId: owner("alice"), sessionVisibility: "private", activate: false });
  secret.title = PRIVATE_TITLE;
  // Its agent is running: it is the one that asks for the new session, which
  // therefore belongs to its owner and is shared.
  secret.isProcessing = true;
  secret.vendor = "claude";
  secret.history.push({ type: "user_message", text: PRIVATE_TEXT });
  ids.private = secret.localId;

  var fail;
  var project = {
    cwd: dir,
    sm: sm,
    sdk: { startQuery: function () { return new Promise(function (resolve, reject) { fail = reject; }); } },
    onProcessingChanged: function () {},
    getLinuxUserForSession: function () { return null; },
    checkPermissionModeFor: function () { return { ok: true }; },
  };
  var getProject = function (slug) { return slug === "p" ? project : null; };
  var input = createSessionInput({ getProject: getProject, agentCatalog: function () { return []; }, getPermissionSettings: function () { return null; } });
  var sender = { senderProject: "p", senderSessionId: String(secret.localId) };
  var result;
  if (row.trigger) {
    var triggers = path.join(dir, "triggers");
    fs.mkdirSync(triggers);
    fs.writeFileSync(path.join(triggers, "t1.json"), JSON.stringify(Object.assign({ version: 1, id: "t1", projectSlug: "p", initialPrompt: "go" }, sender)));
    var watcher = attachExternalTrigger({ triggersDir: triggers, sessionInput: input, getProject: getProject });
    watcher.startWatcher();
    watcher.stopWatcher();
  } else {
    result = input.openSession(Object.assign({ projectSlug: "p", prompt: "go" }, sender));
  }
  ids.opened = sm.nextLocalId - 1;
  if (row.onlyOpened) [initial.localId, ids.shared, ids.private].forEach(function (id) { sm.deleteSessionQuiet(id); });

  row.pages.forEach(function (spec) {
    var ws = { name: spec[0], readyState: 1, frames: [], _clagenticUser: row.noAccounts ? null : { id: spec[1], role: "user" } };
    ws.send = function (data) { ws.frames.push(JSON.parse(data)); };
    pages.push(ws);
    sm.switchSession(ids[spec[2]], ws);
    assert.equal(ws._clagenticActiveSession, ids[spec[2]], ws.name + " got there");
    if ((row.leaves || []).indexOf(ws.name) !== -1) pages.pop();
  });
  var before = {};
  pages.forEach(function (ws) { before[ws.name] = ws._clagenticActiveSession; ws.frames.length = 0; });

  fail(new Error("no worker"));
  if (result) assert.equal((await result).result, "error");
  await nextTick();

  assert.ok(!sm.sessions.has(ids.opened), "the opened session is removed");
  assert.ok(sm.sessions.has(sm.activeSessionId), "the last opened session is one that exists");
  var made = {};
  pages.forEach(function (ws) {
    var on = ws._clagenticActiveSession;
    var want = row.expect[ws.name];
    if (want === "new") {
      var person = ws._clagenticUser ? ws._clagenticUser.id : null;
      assert.ok(Object.values(ids).indexOf(on) === -1, ws.name + " is on a new session");
      assert.equal(sm.sessions.get(on).ownerId, person, "owned by its person");
      assert.equal(made[person] || on, on, "one new session for one person");
      made[person] = on;
    } else {
      assert.equal(on, ids[want], ws.name + " is on the " + want + " session");
    }
    var switched = ws.frames.filter(function (f) { return f.type === "session_switched"; }).map(function (f) { return f.id; });
    assert.deepEqual(switched, on === before[ws.name] ? [] : [on], ws.name + " is switched once if it moved");
    if (on === before[ws.name]) assert.ok(!ws.frames.some(function (f) { return f.type === "history_meta"; }), ws.name + " is sent no history");
    if (!row.noAccounts && ws._clagenticUser.id !== "alice") {
      var sent = JSON.stringify(ws.frames);
      assert.ok(sent.indexOf(PRIVATE_TEXT) === -1 && sent.indexOf(PRIVATE_TITLE) === -1, ws.name + " is sent nothing of the private session");
    }
  });
  sm.destroy();
}

ROWS.forEach(function (row, i) {
  test("failed start: " + row.name, function () {
    var dir = path.join(home, "p" + i);
    fs.mkdirSync(dir);
    return runRow(row, dir);
  });
});
