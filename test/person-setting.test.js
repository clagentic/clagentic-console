"use strict";
// A setting that follows the person to every device, with cursor sharing as the
// one that decides what other people see: what a page shows and sends, what the
// server stores and tells, and what it passes on. Neutral fixtures throughout.

// First: a home of its own, also when this file is started by hand.
require("./helpers/per-process-tmpdir");

var test = require("node:test");
var assert = require("node:assert/strict");

var dom = require("./fake-dom-prompt-cards");
var { attachPreferences } = require("../lib/users-preferences");
var { attachSettings } = require("../lib/server-settings");
var { attachPresenceRelay } = require("../lib/project-sessions-presence");

var KEY = "cursorSharing";
var VISITED = "cursorSharing-first-visit-done";
var URL = "/api/user/cursor-sharing";

function tick() { return new Promise(function (resolve) { setImmediate(resolve); }); }

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

var loads = 0;
// One page load: its own module instance over the browser's storage as `browser`
// leaves it. `server.value` is what the profile reports; a press changes nothing
// there until the test says so.
async function page(server, browser, options) {
  dom.setupGlobals();
  var store = (await import(dom.moduleUrl("store.js"))).store;
  store.set({ connected: true });
  var storage = global.localStorage;
  if (browser && browser.value) storage.setItem(KEY, browser.value);
  if (browser && browser.visited) storage.setItem(VISITED, "1");
  if (options && options.refusesStorage) {
    global.localStorage = {
      getItem: function () { throw new Error("refused"); },
      setItem: function () { throw new Error("refused"); },
      removeItem: function () { throw new Error("refused"); },
    };
  }
  var env = { sent: [], lines: 0, heard: 0, storage: storage, store: store, fails: false };
  global.fetch = function (url, init) {
    if (init && init.method === "PUT") {
      env.sent.push(JSON.parse(init.body)[KEY]);
      return Promise.resolve(env.fails ? { ok: false, status: 500 } : { ok: true, status: 200 });
    }
    var profile = { userId: "a", cursorSharing: server.value };
    return Promise.resolve({ ok: true, json: function () { return Promise.resolve(profile); } });
  };
  env.mod = await import(dom.moduleUrl("person-setting.js") + "?load=" + (++loads));
  env.setting = env.mod.createPersonSetting({
    key: KEY, name: KEY, url: URL,
    onSafeWins: function () { env.lines++; },
  });
  env.setting.onChange(function () { env.heard++; });
  env.told = async function (value) {
    env.mod.handlePersonSettingMessage({ type: "person_setting", name: KEY, value: value });
    await tick();
  };
  env.load = async function () {
    await env.setting.load();
    await tick();
  };
  return env;
}

// [label, this browser, the server, applied, sent, lines, kept here, first visit over,
//  lines once the server has said "off" (null: it says nothing), the save fails]
var LOAD_ROWS = [
  ["first visit: a choice here and none on the server is sent",
    { value: "off" }, null, false, [false], 0, "off", false, 0],
  ["first visit: 'on' here and none on the server is sent",
    { value: "on" }, null, true, [true], 0, "on", false, 0],
  ["first visit: 'off' here, 'on' on the server: 'off' is sent, the line comes with the server's word",
    { value: "off" }, true, false, [false], 0, "off", false, 1],
  ["first visit: 'off' here, 'on' on the server, and the save fails: no line",
    { value: "off" }, true, false, [false], 0, "off", false, null, true],
  ["first visit: 'on' here, 'off' on the server: off, with one line",
    { value: "on" }, false, false, [], 1, "off", true, 1],
  ["first visit: equal choices say nothing",
    { value: "off" }, false, false, [], 0, "off", true, 0],
  ["first visit: no choice here takes the server's and says nothing",
    {}, false, false, [], 0, "off", true, 0],
  ["never chose: on, nothing sent, nothing kept",
    {}, null, true, [], 0, null, false, 0],
  ["later: the server's 'on' applies over this browser's 'off'",
    { value: "off", visited: true }, true, true, [], 0, "on", true, 0],
  ["later: the server's 'off' applies over this browser's 'on'",
    { value: "on", visited: true }, false, false, [], 0, "off", true, 0],
  ["later: a person who never chose gets the default, not what another left here",
    { value: "off", visited: true }, null, true, [], 0, null, true, 0],
];

LOAD_ROWS.forEach(function (row) {
  test("page load: " + row[0], async function () {
    var env = await page({ value: row[2] }, row[1]);
    env.fails = !!row[9];
    var realError = console.error;
    if (env.fails) console.error = function () {};
    try {
      await env.load();
    } finally {
      console.error = realError;
    }
    assert.equal(env.setting.value(), row[3], "applied");
    assert.deepEqual(env.sent, row[4], "sent");
    assert.equal(env.lines, row[5], "lines shown");
    assert.equal(env.storage.getItem(KEY), row[6], "kept in the browser, in the old words");
    assert.equal(env.storage.getItem(VISITED) !== null, row[7], "first visit over");
    if (row[8] !== null) await env.told(false);
    assert.equal(env.lines, row[8] === null ? row[5] : row[8], "lines shown once off is applied");
  });
});

test("page: a press only sends; the server's message changes the value, on this page too", async function () {
  var env = await page({ value: null }, {});
  await env.load();
  env.setting.set(false);
  await tick();
  assert.deepEqual(env.sent, [false]);
  assert.equal(env.setting.value(), true);
  await env.told(false);
  assert.equal(env.setting.value(), false);
  assert.equal(env.heard, 1);
  assert.equal(env.storage.getItem(KEY), "off");
  assert.deepEqual(env.sent, [false], "what the server told is not sent back");
});

test("page: presses end on what the server says last; a name that is no setting is ignored", async function () {
  var env = await page({ value: null }, {});
  await env.load();
  env.setting.set(false);
  env.setting.set(true);
  await env.told(false);
  await env.told(true);
  assert.equal(env.setting.value(), true);
  ["constructor", "__proto__", "other"].forEach(function (name) {
    env.mod.handlePersonSettingMessage({ type: "person_setting", name: name, value: false });
  });
  assert.equal(env.setting.value(), true);
});

test("page: a refused save leaves the value the server holds and is reported", async function () {
  var env = await page({ value: true }, { visited: true });
  await env.load();
  env.fails = true;
  var realError = console.error;
  var logged = [];
  console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  try {
    env.setting.set(false);
    await tick();
  } finally {
    console.error = realError;
  }
  assert.equal(env.setting.value(), true);
  assert.match(logged.join("\n"), /cursorSharing.*500/);
});

test("page: a first visit whose save failed tries again at the next load", async function () {
  var first = await page({ value: null }, { value: "off" });
  first.fails = true;
  var realError = console.error;
  console.error = function () {};
  try {
    await first.load();
  } finally {
    console.error = realError;
  }
  var second = await page({ value: null },
    { value: first.storage.getItem(KEY), visited: first.storage.getItem(VISITED) !== null });
  await second.load();
  assert.deepEqual(second.sent, [false]);
});

test("page: without a connection a press sends nothing; a new connection reads the server again", async function () {
  var server = { value: true };
  var env = await page(server, { visited: true });
  await env.load();
  env.store.set({ connected: false });
  assert.equal(env.setting.connected(), false);
  assert.equal(env.heard, 1, "the controls are told to repaint");
  env.setting.set(false);
  await tick();
  assert.deepEqual(env.sent, []);
  assert.equal(env.setting.value(), true, "the last known value");
  server.value = false;
  env.store.set({ connected: true });
  env.mod.reloadPersonSettings();
  await tick();
  assert.equal(env.setting.value(), false, "changed elsewhere meanwhile");
});

test("page: a browser that refuses storage starts, and the server's choice applies", async function () {
  var env = await page({ value: false }, {}, { refusesStorage: true });
  await env.load();
  assert.equal(env.setting.value(), false);
});

// ---------------------------------------------------------------------------
// The server: stored for the person, told to their pages, and kept to
// ---------------------------------------------------------------------------

function res() {
  var r = { status: null, body: "" };
  r.writeHead = function (s) { r.status = s; };
  r.end = function (b) { r.body = b || ""; };
  return r;
}

function server(user) {
  var data = { users: [{ id: "a", username: "a" }, { id: "b", username: "b" }] };
  var out = { data: data, told: [], refreshed: [] };
  var prefs = attachPreferences({ loadUsers: function () { return data; }, saveUsers: function () {} });
  out.handle = attachSettings({
    users: prefs,
    getMultiUserFromReq: function () { return user === null ? null : data.users[0]; },
    isRequestAuthed: function () { return user !== null; },
    projects: { forEach: function (fn) { fn({ refreshUserProfile: function (id) { out.refreshed.push(id); } }); } },
    sendToUser: function (id, msg) { out.told.push([id, msg]); },
    opts: {},
    CONFIG_DIR: require("os").tmpdir(),
  }).handleRequest;
  out.put = function (url, body) {
    var listeners = {};
    var response = res();
    response.handled = out.handle({ method: "PUT", url: url, on: function (evt, fn) { listeners[evt] = fn; } }, response, url);
    if (listeners.data) { listeners.data(JSON.stringify(body)); listeners.end(); }
    return response;
  };
  out.profile = function () {
    var response = res();
    out.handle({ method: "GET", url: "/api/profile" }, response, "/api/profile");
    return JSON.parse(response.body);
  };
  return out;
}

test("route: a choice is stored for the person who asks and told to their pages only", function () {
  var s = server();
  assert.equal(s.profile().cursorSharing, null, "never chosen");
  var ok = s.put(URL, { cursorSharing: false });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, cursorSharing: false });
  assert.equal(s.data.users[0].cursorSharing, false);
  assert.equal(s.data.users[1].cursorSharing, undefined);
  assert.deepEqual(s.told, [["a", { type: "person_setting", name: KEY, value: false }]]);
  assert.deepEqual(s.refreshed, ["a"]);
  assert.equal(s.profile().cursorSharing, false);
  s.data.users[0].cursorSharing = "off";
  assert.equal(s.profile().cursorSharing, null, "a stored value that is not true or false is no choice");
});

var REFUSED_ROWS = [
  // [label, signed in, url, body, status (null: the route is not one)]
  ["a word", true, URL, { cursorSharing: "off" }, 400],
  ["a number", true, URL, { cursorSharing: 0 }, 400],
  ["no value", true, URL, {}, 400],
  ["without a login", false, URL, { cursorSharing: false }, 401],
  ["a name that is not in the table", true, "/api/user/constructor", { constructor: false }, null],
  ["a prototype name", true, "/api/user/__proto__", { value: false }, null],
];

REFUSED_ROWS.forEach(function (row) {
  test("route: refused and nothing stored or told: " + row[0], function () {
    var s = server(row[1] ? undefined : null);
    var response = s.put(row[2], row[3]);
    if (row[4] === null) assert.equal(response.handled, false);
    else assert.equal(response.status, row[4]);
    assert.deepEqual(s.data.users[0], { id: "a", username: "a" });
    assert.deepEqual(s.told, []);
  });
});

var SELECTION = [{ startTurn: 0, startCh: 0, endTurn: 0, endCh: 4 }];
// [label, the person's setting, message, passed on, the ranges that go out]
var RELAY_ROWS = [
  ["off: a cursor", false, { type: "cursor_move", turn: 0, rx: 0.5, ry: 0.5 }, false],
  ["off: marked text", false, { type: "text_select", ranges: SELECTION }, false],
  ["off: a leave still clears", false, { type: "cursor_leave" }, true],
  ["off: an empty selection still clears", false, { type: "text_select", ranges: [] }, true],
  ["off: ranges that are no list clear", false, { type: "text_select", ranges: { startTurn: 0 } }, true, []],
  ["on: a cursor", true, { type: "cursor_move", turn: 0, rx: 0.5, ry: 0.5 }, true],
  ["on: marked text", true, { type: "text_select", ranges: SELECTION }, true],
  ["never chosen: a cursor", undefined, { type: "cursor_move", turn: 0, rx: 0.5, ry: 0.5 }, true],
  ["never chosen: marked text", undefined, { type: "text_select", ranges: SELECTION }, true],
];

RELAY_ROWS.forEach(function (row) {
  test("relay: " + row[0] + (row[3] ? " is passed on" : " is not passed on"), function () {
    var passed = [], ranges = [];
    var relay = attachPresenceRelay({ sendToSessionOthers: function (ws, session, msg) { passed.push(msg.type); ranges.push(msg.ranges); } });
    var ws = { _clagenticUser: { id: "a", username: "a", cursorSharing: row[1] }, _clagenticActiveSession: 1 };
    assert.equal(relay.handlePresenceMessage(ws, row[2]), true);
    assert.deepEqual(passed, row[3] ? [row[2].type] : []);
    if (row[4]) assert.deepEqual(ranges, [row[4]]);
  });
});
