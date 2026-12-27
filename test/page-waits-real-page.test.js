"use strict";
// The wait through the page as it boots: app.js's module graph over the browser
// stand-in, so that a press goes through the socket's wrapped send, a new
// connection through connect() and the server's word through the handler of
// session_switched. It has a file of its own because the whole page needs other
// globals than the module tests beside it.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { pathToFileURL } = require("url");
var { installBrowserGlobals } = require("./browser-stub");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
function load(file) { return import(pathToFileURL(path.join(PUBLIC, file)).href); }
function pause() { return new Promise(function (resolve) { setTimeout(resolve, 20); }); }

var page = null;
async function boot() {
  if (page) return page;
  var els = {}, sockets = [], backing = {};
  installBrowserGlobals({ label: "page-waits-probe", els: els });
  global.sessionStorage = {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(backing, k) ? backing[k] : null; },
    setItem: function (k, v) { backing[k] = String(v); },
    removeItem: function (k) { delete backing[k]; },
  };
  // The stand-in's storage keeps nothing; a draft needs one that does.
  var kept = {};
  global.localStorage = {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(kept, k) ? kept[k] : null; },
    setItem: function (k, v) { kept[k] = String(v); },
    removeItem: function (k) { delete kept[k]; },
  };
  global.WebSocket = function () {
    var sock = { readyState: 0, sent: [], onopen: null, onclose: null, onmessage: null,
      send: function (data) { sock.sent.push(JSON.parse(data)); }, close: function () { sock.readyState = 3; } };
    sockets.push(sock);
    return sock;
  };
  await load("app.js");
  var store = (await load("modules/store.js")).store;
  var input = await load("modules/input.js");
  var projects = await load("modules/app-projects.js");
  var p = { store: store, els: els, projects: projects };
  p.socket = function () { return sockets[sockets.length - 1]; };
  // The handshake of the socket connect() made last.
  p.open = async function () {
    await pause();
    p.socket().readyState = 1;
    p.socket().onopen();
  };
  p.hears = function (msg) { p.socket().onmessage({ data: JSON.stringify(msg) }); };
  p.named = function (id, more) {
    p.hears(Object.assign({ type: "session_switched", id: id, cliSessionId: "cli-" + id, capabilities: {} }, more));
    p.hears({ type: "history_done" });
  };
  p.press = function (frame) { p.socket().send(JSON.stringify(frame)); };
  p.field = els.input || global.document.getElementById("input");
  p.write = function (text) { p.field.value = text; input.sendMessage(); };
  p.texts = function () { return p.socket().sent.filter(function (f) { return /^(message|shell)$/.test(f.type); }).map(function (f) { return f.text || f.command; }); };
  // A page on session 1, free.
  p.onOne = async function () {
    p.named(1);
    p.field.value = "";
    p.socket().sent.length = 0;
  };
  await p.open();
  page = p;
  return p;
}

var PRESSES = [
  { name: "a switch", frame: { type: "switch_session", id: 2 }, answer: 2 },
  { name: "a new session", frame: { type: "new_session" }, answer: 3 },
  { name: "a resume", frame: { type: "resume_session", cliSessionId: "c" }, answer: 4 },
  { name: "a fork", frame: { type: "fork_session", uuid: "u" }, answer: 5 },
  { name: "a delete of the session on screen", frame: { type: "delete_session", id: 1 }, answer: 2 },
  { name: "a new connection", run: async function (p) { p.socket().readyState = 3; p.socket().onclose({}); await new Promise(function (r) { setTimeout(r, 200); }); await p.open(); }, answer: 1 },
  // A scheduled text is the kind that is lost there without the wait: it goes to
  // a closed socket and the field is cleared.
  { name: "a change of project, before its socket is there, with a schedule set", scheduled: true, run: async function (p) { p.projects.switchProject("other-" + Date.now()); }, after: function (p) { return p.open(); }, answer: 1 },
];

PRESSES.forEach(function (row) {
  test("through the real page, " + row.name + " holds what is written until the session is named", async function () {
    var p = await boot();
    await p.onOne();
    if (row.frame) p.press(row.frame);
    else await row.run(p);
    var before = p.texts().length;
    var schedules = await load("modules/rate-limit-state.js");
    if (row.scheduled) schedules.setArmedSchedule(p.store.get("activeSessionId"), { delayMs: 60000 });
    var armedFor = p.store.get("activeSessionId");
    p.write("held");
    assert.equal(p.texts().length, before, "nothing left the page");
    assert.equal(p.field.value, "held");
    schedules.setArmedSchedule(armedFor, null);
    if (row.after) await row.after(p);
    p.named(row.answer);
    p.write("free");
    assert.deepEqual(p.texts().slice(-1), ["free"]);
  });
});

// The queue of the page goes by the conversation the server names.
var RESTARTS = [
  { name: "another conversation has the number", id: 11, cli: "other", sent: [] },
  { name: "the same conversation has it", id: 12, cli: "cli-12", sent: ["queued"] },
];

RESTARTS.forEach(function (row) {
  test("through the real page, after a new connection where " + row.name, async function () {
    var p = await boot();
    await p.onOne();
    p.named(row.id, { isProcessing: true });
    p.write("!queued");
    assert.deepEqual(p.texts(), []);
    p.socket().readyState = 3;
    p.socket().onclose({});
    await new Promise(function (r) { setTimeout(r, 200); });
    await p.open();
    p.named(row.id, { cliSessionId: row.cli });
    assert.deepEqual(p.texts(), row.sent);
  });
});

async function reconnect(p) {
  p.socket().readyState = 3;
  p.socket().onclose({});
  await new Promise(function (r) { setTimeout(r, 200); });
  await p.open();
}

// What was queued before a new connection and is held after it must not stop
// what is typed afterwards.
var HELD = [
  { name: "a fresh session still has no lasting id", id: 41, before: null, after: null },
  { name: "another conversation has the number", id: 42, before: "cli-42", after: "other" },
];
HELD.forEach(function (row) {
  test("through the real page, what follows a held entry goes out when " + row.name, async function () {
    var p = await boot();
    await p.onOne();
    p.named(row.id, { cliSessionId: row.before, isProcessing: true });
    p.write("!held " + row.id);
    await reconnect(p);
    p.named(row.id, { cliSessionId: row.after });
    p.write("next");
    p.write("after next");
    assert.deepEqual(p.texts(), ["next", "after next"]);
    // Behind a command, and behind a ! entry that waits for a turn, order holds.
    p.socket().sent.length = 0;
    p.write("!one");
    p.write("two");
    assert.deepEqual(p.texts(), ["one"]);
    var one = p.socket().sent.filter(function (f) { return f.type === "shell"; })[0];
    p.hears({ type: "shell_result", requestId: one.requestId, command: "one", output: "", exitCode: 0 });
    assert.deepEqual(p.texts(), ["one", "two"]);
    p.store.set({ processing: true });
    p.write("!later");
    p.write("behind it");
    assert.deepEqual(p.texts(), ["one", "two"]);
    p.store.set({ processing: false });
    assert.deepEqual(p.texts(), ["one", "two", "later"]);
    var later = p.socket().sent.filter(function (f) { return f.command === "later"; })[0];
    p.hears({ type: "shell_result", requestId: later.requestId, command: "later", output: "", exitCode: 0 });
    assert.deepEqual(p.texts(), ["one", "two", "later", "behind it"]);
  });
});

// Puts a paste into the composer of the session on screen, the way a page does
// when the server hands a message back.
async function attach(p, id) {
  p.hears({ type: "queued_message_cancelled", messageId: "back-" + id, result: "dropped", cause: "conversation_gone", sessionId: id, text: "words", pastes: ["a paste"], imageCount: 0 });
  await pause();
  p.field.value = "";
}
function lastPastes(p) { return p.socket().sent.filter(function (f) { return f.type === "message"; }).slice(-1)[0].pastes; }
function go(p, id) { p.press({ type: "switch_session", id: id }); p.named(id); }

var REFUSED = [
  { name: "a switch", from: 51, frame: { type: "switch_session", id: 52 }, to: 52, draft: "" },
  { name: "a new session", from: 53, frame: { type: "new_session" }, to: 54, draft: "" },
  { name: "a switch to a session with a draft", from: 55, frame: { type: "switch_session", id: 56 }, to: 56, draft: "own draft" },
];
REFUSED.forEach(function (row) {
  test("through the real page, what was refused during " + row.name + " is in the composer of the session named", async function () {
    var p = await boot();
    await p.onOne();
    if (row.draft) {
      go(p, row.to);
      p.field.value = row.draft;
    }
    go(p, row.from);
    await attach(p, row.from);
    p.press(row.frame);
    p.write("held");
    p.named(row.to);
    assert.equal(p.field.value, (row.draft ? row.draft + "\n\n" : "") + "held");
    var sent = p.texts().length;
    p.write(p.field.value);
    assert.equal(p.texts().length, sent + 1);
    assert.deepEqual(lastPastes(p), ["a paste"]);
    go(p, row.from);
    assert.equal(p.field.value, "", "the session left has no draft of it");
  });
});

test("through the real page, with nothing refused the text and the attachments stay behind", async function () {
  var p = await boot();
  await p.onOne();
  go(p, 61);
  await attach(p, 61);
  p.field.value = "a draft";
  go(p, 62);
  assert.equal(p.field.value, "");
  p.write("plain");
  assert.equal(lastPastes(p), undefined);
  go(p, 61);
  assert.equal(p.field.value, "a draft");
});

// A session's own draft is in no other session's composer. 71 has no draft, 72
// has one, 73 is asked for last.
var DRAFTS = [
  { name: "two presses", again: false, kept: "own draft\n\nheld" },
  { name: "two presses and a second Enter", again: true, kept: "own draft\n\nheld" },
];
DRAFTS.forEach(function (row, i) {
  test("through the real page, after " + row.name + " a draft stays with its session", async function () {
    var p = await boot();
    var left = 71 + i * 10, between = left + 1, last = left + 2;
    await p.onOne();
    go(p, between);
    p.field.value = "own draft";
    go(p, left);
    p.press({ type: "switch_session", id: between });
    p.write("held");
    p.press({ type: "switch_session", id: last });
    p.named(between);
    assert.equal(p.field.value, "own draft\n\nheld");
    if (row.again) p.write(p.field.value);
    p.named(last);
    assert.equal(p.field.value, "");
    go(p, between);
    assert.equal(p.field.value, row.kept);
  });
});

test("through the real page, a session with its draft shown keeps it when left by a press and an Enter", async function () {
  var p = await boot();
  await p.onOne();
  go(p, 91);
  p.field.value = "own draft";
  go(p, 92);
  go(p, 91);
  p.press({ type: "switch_session", id: 92 });
  p.write(p.field.value);
  p.named(92);
  assert.equal(p.field.value, "");
  go(p, 91);
  assert.equal(p.field.value, "own draft");
});

test("through the real page, a change of project keeps the text refused during the wait", async function () {
  var p = await boot();
  await p.onOne();
  go(p, 95);
  p.press({ type: "switch_session", id: 96 });
  p.write("held");
  p.projects.switchProject("elsewhere-" + Date.now());
  await p.open();
  p.named(97);
  assert.equal(p.field.value, "held");
});

// The session_id frame as the server sends it: recorded through a real session
// manager, which puts the record's history index on the wire copy.
function serverSessionId(records, cliSessionId) {
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) { delete require.cache[require.resolve(m)]; });
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "session-id-frame-"));
  var previous = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  var sessions;
  try {
    sessions = require("../lib/sessions");
  } finally {
    if (previous === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = previous;
  }
  var wire = [];
  var viewer = { readyState: 1, send: function (data) { wire.push(JSON.parse(data)); } };
  var sm = sessions.createSessionManager({ cwd: home, send: function () {}, sendTo: function () {}, sendEach: function (fn) { fn(viewer); } });
  var session = sm.createSessionRaw({});
  viewer._clagenticActiveSession = session.localId;
  for (var i = 0; i < records; i++) sm.sendAndRecord(session, { type: "user_message", text: "q" + i });
  session.cliSessionId = cliSessionId;
  sm.sendAndRecord(session, { type: "session_id", cliSessionId: cliSessionId });
  var frame = wire.filter(function (f) { return f.type === "session_id"; })[0];
  assert.equal(frame._hidx, records, "the frame carries the index the server puts on it");
  return frame;
}

var IDS = [
  { name: "a fork's replay holds its source's record", id: 101, on: "fork", records: 1, way: "replay", expect: "fork" },
  { name: "a fork's older page holds its source's record", id: 102, on: "fork", records: 1, way: "older page", expect: "fork" },
  { name: "a new session is given its id", id: 103, on: null, records: 0, way: "live", expect: "from-server" },
  { name: "a lost conversation is given a new id", id: 104, on: null, records: 3, way: "live", expect: "from-server" },
  { name: "a rewound conversation is given a new id", id: 105, on: "old", records: 2, way: "live", expect: "from-server" },
  { name: "a new id arrives while an older page is asked for", id: 106, on: "old", records: 2, way: "live", loading: true, expect: "from-server" },
];
IDS.forEach(function (row) {
  test("through the real page, the conversation's id when " + row.name, async function () {
    var frame = serverSessionId(row.records, row.expect === "fork" ? "source" : row.expect);
    var p = await boot();
    await p.onOne();
    p.named(row.id, { cliSessionId: row.on });
    if (row.loading) p.store.set({ loadingMore: true });
    if (row.way === "replay") {
      p.hears({ type: "history_meta", total: 2, from: 1 });
      p.hears(frame);
      p.hears({ type: "history_done" });
    } else if (row.way === "older page") {
      p.hears({ type: "history_prepend", items: [frame], meta: { from: 0, hasMore: false } });
    } else {
      p.hears(frame);
    }
    assert.equal(p.store.get("cliSessionId"), row.expect);
  });
});

// Attachments and typed text through the handler of session_switched.
var NAMED_AGAIN = [
  { name: "the same session again", id: 21, again: 21, pastes: ["a paste"] },
  { name: "the same session again, with no lasting id yet", id: 25, again: 25, first: null, cli: null, pastes: ["a paste"] },
  { name: "the same session again, its message held for the takeover question", id: 26, again: 26, takeover: true, pastes: ["a paste"] },
  { name: "another session", id: 22, again: 23, pastes: undefined },
  { name: "the number with another conversation in the same run", id: 24, again: 24, cli: "other", mark: ["one", "one"], pastes: ["a paste"] },
  { name: "the number with another conversation after a restart", id: 27, again: 27, cli: "other", mark: ["one", "two"], pastes: undefined },
];
NAMED_AGAIN.forEach(function (row) {
  test("through the real page, what is attached when " + row.name + " is named", async function () {
    var p = await boot();
    await p.onOne();
    var owner = row.takeover ? { needsOwner: true } : {};
    var drafts = await load("modules/composer-drafts.js");
    var run = function (i) {
      if (row.mark) drafts.identifyDrafts({ userId: "", slug: "w", draftMark: row.mark[i] });
    };
    run(0);
    p.named(row.id, Object.assign(row.first === null ? { cliSessionId: null } : {}, owner));
    p.hears({ type: "queued_message_cancelled", messageId: "m" + row.id, result: "dropped", cause: "conversation_gone", sessionId: row.id, text: "words", pastes: ["a paste"], imageCount: 0 });
    await pause();
    if (row.takeover) p.write("asked about");
    run(1);
    p.named(row.again, Object.assign(row.cli !== undefined ? { cliSessionId: row.cli } : {}, owner));
    p.socket().sent.length = 0;
    p.write("sent");
    assert.deepEqual(p.socket().sent.filter(function (f) { return f.type === "message"; })[0].pastes, row.pastes);
  });
});

test("through the real page, text typed before any session is named stays", async function () {
  var p = await boot();
  p.store.set({ activeSessionId: null });
  p.field.value = "typed at the first load";
  p.named(31);
  assert.equal(p.field.value, "typed at the first load");
});
