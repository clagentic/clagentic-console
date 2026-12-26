// The Import CLI control for somebody the server says may not import: the
// palette tile and the phone's row, the page's real modules on the page's real
// markup, in a real DOM.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
var dom = new JSDOM(fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8"), { url: "https://console.example.test/" });
var win = dom.window;
var doc = win.document;

var REASON = "Only an administrator can import a conversation made in a terminal on this console.";
var OFF_TITLE = "Import CLI (unavailable): " + REASON;

function installPage() {
  global.window = win;
  global.document = doc;
  var globals = {
    navigator: { userAgent: "test", language: "en-US", platform: "test" },
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    history: win.history,
    location: win.location,
    fetch: function () { return Promise.resolve({ ok: false }); },
    requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    cancelAnimationFrame: clearTimeout,
    lucide: { createIcons: function () {}, icons: {} },
    DOMPurify: createDOMPurify(win),
    marked: require(path.join(PUBLIC, "marked.min.js")),
    hljs: { highlightElement: function () {} },
    mermaid: { initialize: function () {}, mermaidAPI: { defaultConfig: { secure: [] } } },
  };
  Object.keys(globals).forEach(function (name) {
    Object.defineProperty(global, name, { value: globals[name], configurable: true, writable: true });
  });
  win.matchMedia = global.matchMedia = function () {
    return { matches: false, addListener: function () {}, addEventListener: function () {} };
  };
}

function load(name) {
  return import(pathToFileURL(path.join(PUBLIC, "modules", name)).href);
}

var m = {};
var sent = [];

function pause(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

test.before(async function () {
  installPage();
  var storeMod = await load("store.js");
  storeMod.createStore({ connected: true, permissions: null, importRefusal: "", sessionDrafts: {}, cachedAllUsers: [] });
  m.store = storeMod.store;
  m.router = await load("app-messages.js");
  m.palette = await load("tool-palette.js");
  m.sidebar = await load("sidebar-sessions.js");
  m.mobile = await load("sidebar-mobile.js");
  (await load("ws-ref.js")).setWs({ readyState: 1, send: function (text) { sent.push(JSON.parse(text)); } });
  m.palette.initToolPalettes();
  m.sidebar.initSidebarSessions({});
  // jsdom lays nothing out; the hotkey asks whether the palette is on screen.
  Object.defineProperty(doc.getElementById("session-actions"), "offsetParent", { value: doc.body });
});

test.after(function () { win.close(); });

function told(importRefusal) {
  m.router.processMessage({ type: "my_permissions", permissions: { sessionDelete: false }, importRefusal: importRefusal });
}

function tile() { return doc.getElementById("import-cli-btn"); }
function picker() { return doc.getElementById("resume-modal"); }
function pickerOpen() { return !picker().classList.contains("hidden"); }
function closePicker() { if (pickerOpen()) doc.getElementById("resume-cancel").click(); }
function shown() { return doc.body.textContent.indexOf(REASON) !== -1; }
function clearToasts() {
  Array.prototype.forEach.call(doc.querySelectorAll(".overlay-text"), function (el) { el.textContent = ""; });
}
function key(name, more) {
  doc.dispatchEvent(new win.KeyboardEvent("keydown", Object.assign({ key: name, bubbles: true }, more || {})));
}

var PRESSES = [
  // A browser turns a mouse press, a tap, Enter and Space on a button into click.
  { way: "a press", press: function () { tile().click(); } },
  { way: "the palette's hotkey", press: function () {
    key("o", { ctrlKey: true });
    var hotkey = tile().dataset.hotkey;
    assert.ok(hotkey, "the tile has a hotkey");
    key(hotkey);
  } },
];

test("the tile is off with the reason, and no way of pressing it opens the picker", async function (t) {
  told(REASON);
  assert.equal(tile().getAttribute("aria-disabled"), "true", "marked off");
  assert.equal(tile().disabled, false, "takes a press");
  assert.equal(tile().getAttribute("title"), OFF_TITLE);
  assert.equal(tile().getAttribute("aria-label"), OFF_TITLE);
  for (var row of PRESSES) {
    await t.test(row.way, async function () {
      closePicker();
      clearToasts();
      sent.length = 0;
      row.press();
      await pause(20);
      assert.equal(pickerOpen(), false, "no picker");
      assert.deepEqual(sent, []);
      assert.ok(shown(), "the reason is shown");
    });
  }
});

test("a tile that is off is still removed from the palette and added back", function () {
  told(REASON);
  closePicker();
  sent.length = 0;
  var active = doc.getElementById("session-actions");
  var edit = doc.querySelector('.tool-palette-edit-btn[data-palette="session"]');
  edit.click();
  assert.equal(active.classList.contains("edit-mode"), true);
  assert.equal(tile().draggable, true, "movable");
  tile().querySelector(".tool-palette-remove").click();
  assert.equal(tile().parentNode.classList.contains("tool-palette-hidden-grid"), true, "removed");
  tile().click();
  assert.equal(tile().parentNode, active, "added back");
  edit.click();
  assert.equal(tile().getAttribute("aria-disabled"), "true", "still off");
  assert.deepEqual(sent, []);
  assert.equal(pickerOpen(), false);
});

test("the tile follows what the server says, without a reload", function () {
  told(REASON);
  told("");
  closePicker();
  sent.length = 0;
  assert.equal(tile().getAttribute("aria-disabled"), "false");
  assert.equal(tile().getAttribute("title"), "Import CLI");
  assert.equal(tile().getAttribute("aria-label"), "Import CLI");
  tile().click();
  assert.equal(pickerOpen(), true);
  assert.deepEqual(sent, [{ type: "list_cli_sessions" }]);
  closePicker();
  told(REASON);
  sent.length = 0;
  tile().click();
  assert.equal(pickerOpen(), false, "off again");
  assert.deepEqual(sent, []);
});

function sheetRow() {
  return Array.prototype.filter.call(doc.querySelectorAll("#mobile-sheet .mobile-more-item"), function (el) {
    return el.textContent.indexOf("Import CLI") === 0;
  })[0];
}

test("the phone's row is off with the reason in it, and follows what the server says", async function () {
  told(REASON);
  closePicker();
  sent.length = 0;
  m.mobile.openMobileSheet("more");
  var row = sheetRow();
  assert.equal(row.getAttribute("aria-disabled"), "true");
  assert.equal(row.disabled, false);
  assert.ok(row.textContent.indexOf(REASON) !== -1, "the reason is readable in the row");
  row.click();
  await pause(320);
  assert.equal(pickerOpen(), false, "nothing opens");
  assert.deepEqual(sent, []);
  assert.equal(sheetRow(), row, "the sheet stays");

  told("");
  assert.equal(row.getAttribute("aria-disabled"), "false", "given while the sheet is open");
  assert.equal(row.textContent, "Import CLI");
  told(REASON);
  assert.ok(row.textContent.indexOf(REASON) !== -1, "taken while the sheet is open");
  told("");
  row.click();
  await pause(320);
  assert.equal(pickerOpen(), true);
  assert.deepEqual(sent, [{ type: "list_cli_sessions" }]);
  closePicker();
});
