// The rewind controls for somebody who may not rewind the session shown: the
// page's real modules on the page's real markup, in a real DOM.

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

var REASON = "Only the owner of this session, or somebody who may delete sessions, can rewind it.";

function installPage() {
  global.window = win;
  global.document = doc;
  var globals = {
    navigator: { userAgent: "test", language: "en-US" },
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    history: win.history,
    location: win.location,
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
var notes = [];
var messages = null;
var enter = null;

test.before(async function () {
  installPage();
  m.store = (await load("store.js")).store;
  (await load("store.js")).createStore({ myUserId: null, permissions: null, activeSessionId: null, sessionDrafts: {}, cachedAllUsers: [] });
  m.router = await load("app-messages.js");
  m.rendering = await load("app-rendering.js");
  m.mention = await load("mention.js");
  m.rewind = await load("rewind.js");
  m.input = await load("input.js");
  m.registry = await load("vendor-registry.js");
  messages = doc.getElementById("messages");
  var ws = { readyState: 1, send: function (text) { sent.push(JSON.parse(text)); } };
  function note(text) { notes.push(text); }
  m.rewind.initRewind({
    $: function (id) { return doc.getElementById(id); },
    ws: ws, connected: true, processing: false, messagesEl: messages, addSystemMessage: note,
  });
  m.mention.initMention({ messagesEl: messages });
  var inputEl = doc.getElementById("input");
  // A session switch hands the composer back.
  (await load("tools.js")).initTools({ inputEl: inputEl, messagesEl: messages });
  m.input.initInput({
    ws: ws, connected: true, inputEl: inputEl, messagesEl: messages, slashMenu: null, sendBtn: doc.getElementById("send-btn"),
    imagePreviewBar: doc.getElementById("image-preview-bar"),
    messageUuidMap: function () { return [{ uuid: "u1" }]; }, addSystemMessage: note,
  });
  enter = function (text) { inputEl.value = text; m.input.sendMessage(); };
  agent(true);
});

function agent(canRewind, canFork) {
  var reasons = {};
  if (!canRewind) reasons.rewind = "A cannot rewind.";
  if (canFork === false) reasons.fork = "A cannot fork.";
  m.registry.applyVendorRegistry({ vendors: [{ id: "a", displayName: "A", capabilities: { rewind: canRewind, fork: canFork !== false }, capabilityReasons: reasons }] });
  m.store.set({ currentVendor: "a" });
}

// What the server sends.
function sessions(owners) {
  m.router.processMessage({ type: "session_list", sessions: Object.keys(owners).map(function (id) {
    return { id: Number(id), ownerId: owners[id], title: "s" + id, sessionVisibility: "shared" };
  }) });
}
function permissions(sessionDelete) {
  m.router.processMessage({ type: "my_permissions", permissions: { sessionDelete: sessionDelete } });
}
function show(id) { m.store.set({ activeSessionId: id }); }

// Each way a message gets its rewind control.
function drawMessages() {
  messages.textContent = "";
  m.rendering.addUserMessage("from the composer", null, null, "u-owner", "owner");
  m.mention.renderMentionUser({ text: "a mention", mateName: "helper" });
  var bare = doc.createElement("div");
  bare.className = "msg-user";
  messages.appendChild(bare);
  m.rewind.addRewindButton(bare);
  Array.prototype.forEach.call(messages.querySelectorAll(".msg-user"), function (el, i) { el.dataset.uuid = "u" + (i + 1); });
}

function buttons() { return Array.prototype.slice.call(messages.querySelectorAll(".msg-user-rewind-btn")); }
function title(el) { return el.getAttribute("title") || el.getAttribute("data-tip") || ""; }

function isOff(el) { return el.getAttribute("aria-disabled") === "true"; }

// What a press sends, what the conversation is told, and whether the press
// reaches the list's other handlers, where a fork is asked for.
function press(btn) {
  var reached = 0;
  function other() { reached++; }
  messages.addEventListener("click", other);
  sent.length = 0;
  notes.length = 0;
  btn.click();
  messages.removeEventListener("click", other);
  var seen = { sent: sent.slice(), notes: notes.slice(), reached: reached };
  m.rewind.onRewindError();
  return seen;
}

var NOTHING = function (reason) { return { sent: [], notes: [reason], reached: 0 }; };

function assertControls(on, reason, label) {
  assert.equal(buttons().length, 3, label);
  buttons().forEach(function (btn, i) {
    assert.equal(isOff(btn), !on, label + ": control " + i);
    assert.equal(btn.disabled, false, label + ": control " + i + " takes a press");
    if (on) assert.ok(title(btn).indexOf("unavailable") === -1, label + ": " + title(btn));
    else {
      assert.ok(title(btn).indexOf(reason) !== -1, label + ": " + title(btn));
      assert.deepEqual(press(btn), NOTHING(reason), label + ": control " + i);
    }
  });
}

var ROWS = [
  { name: "another person's session, without the permission", me: "u-bob", del: false, shown: 1, on: false },
  { name: "a session of their own", me: "u-bob", del: false, shown: 2, on: true },
  { name: "another person's session, with the permission", me: "u-bob", del: true, shown: 1, on: true },
  { name: "a console without accounts", me: null, del: null, shown: 1, on: true },
];

test("the controls follow who may rewind the session shown", async function (t) {
  for (var row of ROWS) {
    await t.test(row.name, function () {
      m.store.set({ myUserId: null, permissions: null });
      sessions({});
      show(row.shown);
      // The messages are on the page before anything is known about them.
      drawMessages();
      m.store.set({ myUserId: row.me });
      if (row.del !== null) permissions(row.del);
      sessions({ 1: "u-owner", 2: "u-bob" });
      assertControls(row.on, REASON, "drawn before");
      drawMessages();
      assertControls(row.on, REASON, "drawn after");
    });
  }
});

test("the controls change when the session or the permission does", function () {
  m.store.set({ myUserId: "u-bob" });
  permissions(false);
  sessions({ 1: "u-owner", 2: "u-bob" });
  show(1);
  drawMessages();
  assertControls(false, REASON, "another person's");
  show(2);
  assertControls(true, REASON, "their own");
  show(1);
  permissions(true);
  assertControls(true, REASON, "given");
  permissions(false);
  assertControls(false, REASON, "taken away");
  sessions({ 1: "u-bob" });
  assertControls(true, REASON, "taken over");
});

test("an agent that cannot rewind keeps its own reason", function () {
  m.store.set({ myUserId: "u-bob" });
  permissions(false);
  sessions({ 1: "u-owner" });
  show(1);
  agent(false);
  drawMessages();
  assertControls(false, "A cannot rewind.", "the agent's");
  agent(true);
  assertControls(false, REASON, "the console's");
});

test("/rewind, the rewind mode and an open confirmation are off too", function () {
  var app = doc.getElementById("app");
  var confirm = doc.getElementById("rewind-confirm");
  m.store.set({ myUserId: "u-bob" });
  permissions(false);
  sessions({ 1: "u-owner", 2: "u-bob" });
  show(1);
  drawMessages();
  notes.length = 0;
  enter("/rewind");
  assert.deepEqual(notes, [REASON]);
  assert.equal(app.classList.contains("rewind-mode"), false);
  sent.length = 0;
  buttons()[0].click();
  assert.deepEqual(sent, []);

  assert.deepEqual(notes, [REASON, REASON], "one for the command, one for the press");

  show(2);
  enter("/rewind");
  assert.equal(app.classList.contains("rewind-mode"), true);
  sent.length = 0;
  buttons()[0].click();
  assert.deepEqual(sent, [{ type: "rewind_preview", uuid: "u1" }]);
  m.rewind.showRewindModal({ uuid: "u1", preview: { filesChanged: [] } });
  assert.equal(confirm.disabled, false);

  show(1);
  var refusal = doc.getElementById("rewind-refusal");
  assert.equal(app.classList.contains("rewind-mode"), false, "the mode ends");
  assert.equal(confirm.disabled, true);
  assert.ok(title(confirm).indexOf(REASON) !== -1);
  assert.equal(refusal.hidden, false);
  assert.equal(refusal.textContent, REASON);
  show(2);
  assert.equal(confirm.disabled, false);
  assert.equal(refusal.hidden, true);
  assert.equal(refusal.textContent, "");
  sent.length = 0;
  confirm.click();
  assert.deepEqual(sent, [{ type: "rewind_execute", uuid: "u1", mode: "both" }]);
  m.rewind.onRewindComplete();
});

var FORK = ".msg-action-fork";
var REWIND = ".msg-user-rewind-btn";
var PREVIEW = { type: "rewind_preview", uuid: "u1" };

var PRESSES = [
  { name: "fork, an agent that cannot fork", action: FORK, fork: false, shown: 1, expect: NOTHING("A cannot fork.") },
  { name: "rewind, an agent that cannot rewind", action: REWIND, rewind: false, shown: 2, expect: NOTHING("A cannot rewind.") },
  { name: "rewind of another person's session", action: REWIND, shown: 1, expect: NOTHING(REASON) },
  { name: "rewind of their own session", action: REWIND, shown: 2, expect: { sent: [PREVIEW], notes: [], reached: 1 } },
  { name: "fork of another person's session", action: FORK, shown: 1, expect: { sent: [], notes: [], reached: 1 } },
];

test("a press does the action, or says why not and does nothing", async function (t) {
  for (var row of PRESSES) {
    await t.test(row.name, function () {
      agent(row.rewind !== false, row.fork);
      m.store.set({ myUserId: "u-bob" });
      permissions(false);
      sessions({ 1: "u-owner", 2: "u-bob" });
      show(row.shown);
      drawMessages();
      var btn = messages.querySelector(row.action);
      assert.equal(isOff(btn), row.expect.reached === 0);
      assert.equal(btn.disabled, false);
      assert.deepEqual(press(btn), row.expect);
    });
  }
  agent(true);
});

var NOT_THE_OWNERS = "Only the person this session belongs to can fork it.";

// How the server says whether the person may fork the session shown.
var SAYS = {
  session_has_owner: function (refusal) {
    m.router.processMessage({ type: "session_has_owner", localId: 1, mine: !refusal, forkRefusal: refusal });
  },
  // A switch empties the conversation and its history draws it again.
  session_switched: function (refusal) {
    var said = { type: "session_switched", id: 1, capabilities: {} };
    if (refusal) said.forkRefusal = refusal;
    m.router.processMessage(said);
    drawMessages();
  },
};

function forks() { return Array.prototype.slice.call(messages.querySelectorAll(FORK)); }

test("the fork control is right at once when the server says whether they may fork", async function (t) {
  for (var name of Object.keys(SAYS)) {
    await t.test(name, function () {
      m.store.set({ myUserId: "u-bob" });
      agent(true);
      show(1);
      drawMessages();
      [NOT_THE_OWNERS, ""].forEach(function (refusal) {
        var before = forks();
        SAYS[name](refusal);
        var label = name + (refusal ? ": may not" : ": may");
        before.concat(forks()).forEach(function (btn) {
          assert.equal(btn.hasAttribute("disabled"), false, label + ": takes a press");
        });
        assert.equal(forks().length, 2, label);
        forks().forEach(function (btn) {
          assert.equal(isOff(btn), !!refusal, label);
          assert.equal(title(btn), refusal ? "Fork (unavailable): " + refusal : "Fork", label);
          assert.deepEqual(press(btn), refusal ? NOTHING(refusal) : { sent: [], notes: [], reached: 1 }, label);
        });
      });
    });
    m.store.set({ forkRefusal: "" });
  }
});

test("a press does what holds at that moment", function () {
  m.store.set({ myUserId: "u-bob" });
  permissions(false);
  sessions({ 1: "u-owner" });
  show(1);
  agent(true, false);
  drawMessages();
  var rewind = messages.querySelector(REWIND);
  var fork = messages.querySelector(FORK);
  permissions(true);
  agent(true, true);
  assert.deepEqual(press(rewind), { sent: [PREVIEW], notes: [], reached: 1 }, "rewind given");
  assert.equal(isOff(fork), false, "the fork looks usable");
  assert.deepEqual(press(fork), { sent: [], notes: [], reached: 1 }, "fork given");
  permissions(false);
  agent(true, false);
  assert.deepEqual(press(rewind), NOTHING(REASON), "rewind taken away");
  assert.equal(isOff(fork), true, "the fork looks off");
  assert.deepEqual(press(fork), NOTHING("A cannot fork."), "fork taken away");
  agent(true);
});
