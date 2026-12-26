"use strict";
// Chat that still waits when a page leaves: a connect sends it to the page as a
// switch to the session does. Every row runs a real project context, so the
// message handler, the session manager and the connect handler are the daemon's
// own; only the agent is stood in for.

var test = require("node:test");
var assert = require("node:assert/strict");
var EventEmitter = require("events");
var fs = require("fs");
var os = require("os");
var path = require("path");

var home = fs.mkdtempSync(path.join(os.tmpdir(), "waiting-connect-home-"));
process.env.CLAGENTIC_CONSOLE_HOME = home;

var users = require("../lib/users");
var queuedChat = require("../lib/queued-chat");
var { createProjectAccess } = require("../lib/project-access");
var { createProjectContext } = require("../lib/project");

test.after(function () { fs.rmSync(home, { recursive: true, force: true }); });

var ID_A = "11111111-1111-4111-8111-111111111111";
var ID_B = "22222222-2222-4222-8222-222222222222";

function tick() { return new Promise(function (resolve) { setImmediate(resolve); }); }

// One project with one session whose turn is running. `several` switches the
// console to sign-in, `accounts` is how many people then have an account.
function world(name) {
  var cwd = fs.mkdtempSync(path.join(os.tmpdir(), "waiting-connect-cwd-"));
  var realGetAllUsers = users.getAllUsers;
  var w = { signIn: false, accounts: 1, pushed: [] };
  users.getAllUsers = function () {
    return Array.from({ length: w.accounts }, function (_, i) { return { id: "u" + (i + 1) }; });
  };
  function start() {
    w.ctx = createProjectContext({
      cwd: cwd, slug: name, title: name, debug: false, currentVersion: "0.0.0",
      notificationsModule: { handleNotificationMessage: function () { return false; }, sendConnectionState: function () {} },
      projectAccess: createProjectAccess({
        users: users,
        onGetProjectAccess: function () { return { visibility: "public" }; },
        isMultiUser: function () { return w.signIn; },
      }),
    });
    Object.assign(w.ctx.sdk, {
      warmup: function () {},
      canCancelQueued: function () { return true; },
      cancelQueuedMessage: function () { return Promise.resolve(true); },
      pushMessage: function (session, text) { w.pushed.push(text); },
    });
  }
  start();
  var sm = w.ctx.getSessionManager();
  w.session = sm.createSessionRaw({});
  w.session.cliSessionId = name;
  w.session.vendor = "claude";
  w.session.title = "t";
  w.session.isProcessing = true;
  w.session.lastActivity = Date.now() + 60000;
  sm.saveSessionFile(w.session);
  w.open = function (user, elsewhere) {
    var ws = new EventEmitter();
    ws.readyState = 1;
    ws.frames = [];
    ws.send = function (data) { ws.frames.push(JSON.parse(data)); };
    ws.close = function () { ws.readyState = 3; };
    w.ctx.handleConnection(ws, user || null);
    assert.equal(ws._clagenticActiveSession === w.session.localId, !elsewhere, "where the page lands by itself");
    return ws;
  };
  w.close = function (ws) { ws.readyState = 3; w.ctx.handleDisconnection(ws); };
  w.say = function (ws, text, id) { w.ctx.handleMessage(ws, { type: "message", text: text, messageId: id }); };
  w.restart = function () {
    w.ctx.destroy({ reason: "test" });
    start();
    w.ctx.getSessionManager().sessions.forEach(function (s) { if (s.cliSessionId === name) w.session = s; });
  };
  w.done = function () {
    w.ctx.destroy({ reason: "test" });
    users.getAllUsers = realGetAllUsers;
    fs.rmSync(cwd, { recursive: true, force: true });
  };
  return w;
}

function of(ws, type) { return ws.frames.filter(function (m) { return m.type === type; }); }
function waiting(ws) { return of(ws, "queued_message_tracked").map(function (m) { return [m.text, m.sendNow === true]; }); }
function kept(ws) { return of(ws, "queued_message_cancelled").filter(function (m) { return m.result === "dropped"; }).map(function (m) { return m.text; }); }

// A console with a sign-in and two accounts. In u1's session one message still
// waits and one text was handed back, and u1's page has left.
function leftByOwner(w, visibility) {
  w.signIn = true;
  w.accounts = 2;
  w.session.ownerId = "u1";
  w.session.sessionVisibility = visibility;
  var first = w.open({ id: "u1" });
  w.say(first, "still waits", ID_A);
  w.say(first, "came back", ID_B);
  queuedChat.drop(w.session, [ID_B], "closed");
  w.close(first);
}

// The message waits, the first page leaves or stays, a second one connects.
function shownOnceThenSentOnce(oldSocketStillOpen) {
  return function (w) {
    var first = w.open();
    w.say(first, "waits", ID_A);
    if (!oldSocketStillOpen) w.close(first);
    var back = w.open();
    if (oldSocketStillOpen) w.close(first);
    assert.deepEqual(waiting(back), [["waits", false]]);
    var types = back.frames.map(function (m) { return m.type; });
    assert.ok(types.indexOf("history_done") < types.indexOf("queued_message_tracked"), "drawn after the history, which clears what a page held");
    queuedChat.consume(w.session, [ID_A]);
    assert.deepEqual(w.pushed, ["waits"], "the agent gets it once");
    assert.equal(of(back, "message_delivered").length, 1);
    assert.deepEqual(waiting(w.open()), []);
  };
}

var ROWS = [
  { name: "a page closed and opened again shows the waiting message once, and it is sent once", run: shownOnceThenSentOnce(false) },
  { name: "a connection that drops and comes back, before the old socket is closed, does the same", run: shownOnceThenSentOnce(true) },
  {
    name: "a message Send now was pressed on comes back as being sent",
    run: function (w) {
      var first = w.open();
      w.say(first, "hurry", ID_A);
      queuedChat.requestSendNow(w.session, ID_A, { turnRunning: true, liveOwner: null, interrupt: function () { return new Promise(function () {}); } });
      w.close(first);
      assert.deepEqual(waiting(w.open()), [["hurry", true]]);
    },
  },
  {
    name: "text kept over a restart comes with the connect until a page acknowledges it",
    run: function (w) {
      w.say(w.open(), "kept over", ID_A);
      w.restart();
      var back = w.open();
      assert.deepEqual(kept(back), ["kept over"]);
      assert.deepEqual(waiting(back), []);
      w.ctx.handleMessage(back, { type: "queued_message_ack", messageIds: [ID_A] });
      assert.deepEqual(kept(w.open()), []);
    },
  },
  {
    name: "text handed back when the turn was closed with no page there comes with the connect",
    run: function (w) {
      var first = w.open();
      w.say(first, "handed back", ID_A);
      w.close(first);
      queuedChat.dropAll(w.session);
      assert.deepEqual(kept(w.open()), ["handed back"]);
    },
  },
  {
    name: "a message taken or withdrawn while the page was away is not shown",
    run: async function (w) {
      var first = w.open();
      var other = w.open();
      w.say(first, "taken", ID_A);
      w.say(first, "withdrawn", ID_B);
      w.close(first);
      w.ctx.handleMessage(other, { type: "cancel_queued_message", messageId: ID_B });
      await tick(); await tick();
      w.close(other);
      queuedChat.consume(w.session, [ID_A]);
      var back = w.open();
      assert.deepEqual(waiting(back), []);
      assert.deepEqual(kept(back), []);
    },
  },
  {
    name: "a console with a sign-in and one account sends it on a connect",
    run: function (w) {
      w.signIn = true;
      w.session.ownerId = "u1";
      var first = w.open({ id: "u1" });
      w.say(first, "mine", ID_A);
      w.close(first);
      assert.deepEqual(waiting(w.open({ id: "u1" })), [["mine", false]]);
    },
  },
  {
    name: "with a second account, the author of a text in a shared session gets it and the waiting message with the connect, once each",
    run: function (w) {
      leftByOwner(w, "shared");
      var back = w.open({ id: "u1" });
      assert.deepEqual(waiting(back), [["still waits", false]]);
      assert.deepEqual(kept(back), ["came back"]);
    },
  },
  {
    name: "with a second account, the owner of a private session gets the kept text with the connect too",
    run: function (w) {
      leftByOwner(w, "private");
      var back = w.open({ id: "u1" });
      assert.deepEqual(waiting(back), [["still waits", false]]);
      assert.deepEqual(kept(back), ["came back"]);
    },
  },
  {
    name: "somebody else in a shared session is shown the waiting message and never the kept text, on a connect and on a switch",
    run: function (w) {
      leftByOwner(w, "shared");
      var other = w.open({ id: "u2" });
      assert.deepEqual(waiting(other), [["still waits", false]]);
      assert.deepEqual(kept(other), []);
      other.frames.length = 0;
      w.ctx.handleMessage(other, { type: "switch_session", id: w.session.localId });
      assert.deepEqual(waiting(other), [["still waits", false]]);
      assert.deepEqual(kept(other), []);
    },
  },
  {
    name: "a private session of somebody else is not opened by a connect",
    run: function (w) {
      leftByOwner(w, "private");
      var other = w.open({ id: "u2" }, true);
      assert.deepEqual(waiting(other), []);
      assert.deepEqual(kept(other), []);
    },
  },
];

ROWS.forEach(function (row, index) {
  test("waiting chat: " + row.name, async function () {
    var w = world("waiting-" + index);
    try { await row.run(w); } finally { w.done(); }
  });
});
