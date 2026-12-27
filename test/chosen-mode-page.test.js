"use strict";
// What the page says where nobody chose a mode: the session's mode list and the
// default pickers of the settings, through the page as it boots. A file of its
// own because the whole page needs other globals than the module tests.

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var { pathToFileURL } = require("url");
var { installBrowserGlobals } = require("./browser-stub");
var world = require("./prompt-harness-world");
var { claudeCapabilities } = require("../lib/yoke/adapters/claude-capabilities");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
function load(file) { return import(pathToFileURL(path.join(PUBLIC, file)).href); }
function pause() { return new Promise(function (resolve) { setTimeout(resolve, 20); }); }

var NAMED = "Not chosen here: this is the mode Claude runs in, from its own settings or set by a loop.";
var UNKNOWN = "Not chosen here: Claude's own settings decide. The mode shows once Claude has started.";
var NO_DEFAULT = "No default chosen: Claude's own settings decide the mode of a new session.";

function marked(list) {
  return list.children.filter(function (c) { return c.marked; }).map(function (c) { return c.dataset.mode; });
}

function said(list) { return list.children.map(function (c) { return c.textContent; }); }

// The session_switched the server sends for a session made with each of `named`.
async function switchedMessages(named) {
  await require("../lib/prompt-kinds/codecs").load();
  var server = await world.createServer();
  var messages = named.map(function (opts) {
    var message = server.sm.buildSessionSwitchedMessage(server.sm.createSessionRaw(opts), false);
    return JSON.parse(JSON.stringify(Object.assign(message, { vendor: "claude", capabilities: claudeCapabilities() })));
  });
  server.shutdown();
  world.removeHome(server.home);
  return messages;
}

test("the session's mode list and the default pickers say where the mode comes from", async function () {
  var switched = await switchedMessages([{ permissionMode: "acceptEdits" }, {}, { permissionMode: "default" }]);
  var els = {}, sockets = [];
  installBrowserGlobals({ label: "chosen-mode-probe", els: els });
  global.sessionStorage = { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} };
  global.WebSocket = function () {
    var sock = { readyState: 0, send: function () {}, close: function () {} };
    sockets.push(sock);
    return sock;
  };
  // The stand-in's classList keeps nothing; the list marks a mode with it.
  var make = global.document.createElement;
  global.document.createElement = function () {
    var el = make.apply(this, arguments);
    el.classList.add = function (name) { el.marked = el.marked || name === "active"; };
    return el;
  };
  // The stand-in's innerHTML removes no child, and the list is emptied that way.
  var bare = global.document.createElement();
  els["config-mode-list"] = Object.create(bare, { innerHTML: { set: function () { bare.children.length = 0; } } });
  await load("app.js");
  await pause();
  var sock = sockets[sockets.length - 1];
  sock.readyState = 1;
  sock.onopen();
  function hears(msg) { sock.onmessage({ data: JSON.stringify(msg) }); }
  hears({ type: "session_switched", id: 1, cliSessionId: "c", vendor: "claude", capabilities: claudeCapabilities() });
  hears({ type: "history_done" });
  var list = global.document.getElementById("config-mode-list");

  [
    { mode: "acceptEdits", chosen: false, marked: ["acceptEdits"], note: NAMED },
    // The same mode, chosen now: only the words go.
    { mode: "acceptEdits", chosen: true, marked: ["acceptEdits"], note: null },
    { mode: null, chosen: false, marked: [], note: UNKNOWN },
  ].forEach(function (row) {
    list.children.length = 0;
    hears({ type: "config_state", mode: row.mode, modeChosen: row.chosen });
    var label = JSON.stringify(row);
    assert.deepEqual(marked(list), row.marked, label);
    assert.deepEqual([NAMED, UNKNOWN].filter(function (n) { return said(list).indexOf(n) !== -1; }), row.note ? [row.note] : [], label);
    if (row.note) assert.equal(said(list)[0], row.note, "above the modes");
  });

  // A session shown in place of another: its own mode, and none where it has none.
  var leftOut = Object.assign({}, switched[1]);
  delete leftOut.mode;
  delete leftOut.modeChosen;
  [
    { msg: switched[0], marked: ["acceptEdits"], note: null },
    { msg: switched[1], marked: [], note: UNKNOWN },
    { msg: switched[2], marked: ["default"], note: null },
    { msg: leftOut, marked: [], note: UNKNOWN },
  ].forEach(function (row, i) {
    list.children.length = 0;
    hears(row.msg);
    assert.deepEqual(marked(list), row.marked, "switch " + i);
    assert.deepEqual([NAMED, UNKNOWN].filter(function (n) { return said(list).indexOf(n) !== -1; }), row.note ? [row.note] : [], "switch " + i);
  });

  var defaults = await load("modules/settings-defaults.js");
  ["server", "project"].forEach(function (level) {
    var picker = global.document.getElementById("x-" + level + "-mode-list");
    [{ saved: {}, note: true }, { saved: { mode: "default" }, note: false }].forEach(function (row) {
      picker.children.length = 0;
      var opts = defaults.defaultPickerValues({ server: row.saved, project: {} }, level);
      defaults.renderModeList("x-" + level, Object.assign(opts, { capabilities: claudeCapabilities(), sendMsg: function () {} }));
      assert.equal(said(picker).indexOf(NO_DEFAULT) !== -1, row.note, level);
      assert.equal(picker.children.filter(function (c) { return /\bactive\b/.test(c.className); }).length, row.note ? 0 : 1, level);
    });
  });
});
