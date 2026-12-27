// The rewind controls for somebody who may not rewind the session shown, and
// what a page keeps when a rewind redraws it: the page's real modules on the
// page's real markup, in a real DOM.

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
var page = null;

// The notices shown since the last call.
function toasts() {
  return Array.prototype.map.call(doc.querySelectorAll(".overlay-text"), function (el) { el.remove(); return el.textContent; });
}

test.before(async function () {
  installPage();
  m.store = (await load("store.js")).store;
  (await load("store.js")).createStore({ myUserId: null, permissions: null, activeSessionId: null, cachedAllUsers: [] });
  m.router = await load("app-messages.js");
  m.rendering = await load("app-rendering.js");
  m.mention = await load("mention.js");
  m.rewind = await load("rewind.js");
  m.input = await load("input.js");
  m.registry = await load("vendor-registry.js");
  messages = doc.getElementById("messages");
  var ws = m.ws = { readyState: 1, send: function (text) { sent.push(JSON.parse(text)); } };
  function note(text) { notes.push(text); }
  page = {
    $: function (id) { return doc.getElementById(id); },
    ws: ws, connected: true, processing: false, messagesEl: messages, addSystemMessage: note,
  };
  m.rewind.initRewind(page);
  m.mention.initMention({ messagesEl: messages });
  var inputEl = doc.getElementById("input");
  // A session switch hands the composer back.
  (await load("tools.js")).initTools({ inputEl: inputEl, messagesEl: messages });
  m.input.initInput({
    ws: ws, connected: true, inputEl: inputEl, messagesEl: messages, slashMenu: null, sendBtn: doc.getElementById("send-btn"),
    imagePreviewBar: doc.getElementById("image-preview-bar"),
    messageUuidMap: function () { return [{ uuid: "u1" }]; }, addSystemMessage: note, addUserMessage: function () {},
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

// What a press sends, what the conversation and the notices say, and whether it
// reaches the list's other handlers, where a fork is asked for.
function press(btn) {
  var reached = 0;
  function other() { reached++; }
  messages.addEventListener("click", other);
  sent.length = 0;
  notes.length = 0;
  toasts();
  btn.click();
  messages.removeEventListener("click", other);
  var seen = { sent: sent.slice(), notes: notes.slice(), toasts: toasts(), reached: reached };
  m.rewind.onRewindError();
  return seen;
}

var NOTHING = function (reason) { return { sent: [], notes: [], toasts: [reason], reached: 0 }; };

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
  toasts();
  buttons()[0].click();
  assert.deepEqual(sent, []);

  assert.deepEqual(notes, [REASON], "one line for the command");
  assert.deepEqual(toasts(), [REASON], "a notice for the press");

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
  { name: "rewind of their own session", action: REWIND, shown: 2, expect: { sent: [PREVIEW], notes: [], toasts: [], reached: 1 } },
  { name: "fork of another person's session", action: FORK, shown: 1, expect: { sent: [], notes: [], toasts: [], reached: 1 } },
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

var NOT_NOW = [
  { name: "while a turn runs", processing: true, uuid: "u1", says: "Cannot rewind while processing. Stop the current operation first." },
  { name: "with no point to go back to", processing: false, uuid: "", says: "No rewind point found for this turn." },
  { name: "while one is being done", processing: false, uuid: "u1", executing: true, says: "Rewind already in progress." },
];

test("a rewind that is not possible just now says so where the reader is", async function (t) {
  m.store.set({ myUserId: "u-bob" });
  sessions({ 2: "u-bob" });
  show(2);
  for (var row of NOT_NOW) {
    await t.test(row.name, function () {
      drawMessages();
      var btn = messages.querySelector(REWIND);
      btn.closest(".msg-user").dataset.uuid = row.uuid;
      if (row.executing) {
        press(btn);
        m.rewind.showRewindModal({ uuid: "u1", preview: { filesChanged: [] } });
        doc.getElementById("rewind-confirm").click();
      }
      page.processing = row.processing;
      var seen = press(btn);
      assert.deepEqual([seen.sent, seen.notes, seen.toasts], [[], [], [row.says]]);
      page.processing = false;
      m.rewind.onRewindComplete();
    });
  }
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
          assert.deepEqual(press(btn), refusal ? NOTHING(refusal) : { sent: [], notes: [], toasts: [], reached: 1 }, label);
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
  assert.deepEqual(press(rewind), { sent: [PREVIEW], notes: [], toasts: [], reached: 1 }, "rewind given");
  assert.equal(isOff(fork), false, "the fork looks usable");
  assert.deepEqual(press(fork), { sent: [], notes: [], toasts: [], reached: 1 }, "fork given");
  permissions(false);
  agent(true, false);
  assert.deepEqual(press(rewind), NOTHING(REASON), "rewind taken away");
  assert.equal(isOff(fork), true, "the fork looks off");
  assert.deepEqual(press(fork), NOTHING("A cannot fork."), "fork taken away");
  agent(true);
});

// The message held while a session of nobody is asked about: what the composer
// holds through a lost connection and a stopped turn, and what a yes sends.

var SCREEN = 41;
var LONG = "a paste long enough to become a chip ".repeat(20);

function paste(data) {
  var event = new win.Event("paste", { bubbles: true });
  var clipboard = Object.assign({ files: [], items: [], getData: function () { return ""; } }, data);
  Object.defineProperty(event, "clipboardData", { value: clipboard });
  doc.dispatchEvent(event);
}
async function settled() {
  do { await new Promise(function (resolve) { setTimeout(resolve, 10); }); } while (doc.querySelector(".file-chip-uploading"));
}
// Uploads and image reads answer at once, with no server and no file system.
function stubUploads() {
  global.FileReader = function () {
    var reader = this;
    reader.readAsDataURL = function () { setImmediate(function () { reader.onload({ target: { result: "data:image/png;base64,aGk=" } }); }); };
  };
  global.XMLHttpRequest = function () {
    var xhr = this;
    xhr.open = function () {};
    xhr.setRequestHeader = function () {};
    xhr.send = function (body) {
      setImmediate(function () { xhr.status = 200; xhr.responseText = JSON.stringify({ name: JSON.parse(body).name, path: "/u/" + JSON.parse(body).name }); xhr.onload(); });
    };
  };
}

function switched(needsOwner) { m.router.processMessage({ type: "session_switched", id: SCREEN, capabilities: {}, needsOwner: needsOwner }); }
function unowned(extra) { m.router.processMessage(Object.assign({ type: "session_unowned", localId: SCREEN, processing: false, scheduled: [] }, extra || {})); }
function yes() { Array.prototype.slice.call(doc.querySelectorAll(".confirm-ok")).pop().click(); }
function composer() { return doc.getElementById("input"); }
function held() {
  var bar = doc.getElementById("image-preview-bar");
  return [composer().value].concat([".image-preview-thumb", ".file-chip", ".pasted-chip"].map(function (c) { return bar.querySelectorAll(c).length; }));
}
function saidTimes(words) { return doc.body.textContent.split(words).length - 1; }
function emptyComposer() {
  composer().value = "";
  m.input.clearPendingImages();
}

// A message with text, a paste, a picture and a file, held back.
async function holdOne() {
  stubUploads();
  switched(true);
  emptyComposer();
  composer().value = "typed words";
  paste({ getData: function () { return LONG; } });
  paste({ files: [{ type: "image/png", name: "a.png", size: 1 }] });
  paste({ files: [{ type: "text/plain", name: "a.txt", size: 1 }] });
  await settled();
  m.input.sendMessage();
  sent.length = 0;
}

var LOST = [
  { name: "before a yes", act: function () { unowned(); }, needsOwner: true },
  { name: "after a yes that arrived", act: function () { unowned(); yes(); }, needsOwner: false },
  { name: "after one that did not", act: function () { unowned(); yes(); }, needsOwner: true },
  { name: "after a yes the closed socket did not take", act: function () { unowned(); m.ws.readyState = 3; yes(); m.ws.readyState = 1; }, needsOwner: true },
  { name: "while the stop is waited for", act: function () { unowned({ processing: true, stoppable: true }); yes(); m.store.set({ connected: false, processing: false }); }, turnRuns: true, needsOwner: true },
];

LOST.forEach(function (row) {
  test("a held message is whole in the composer after the connection was lost " + row.name, async function () {
    await holdOne();
    m.store.set({ processing: !!row.turnRuns });
    row.act();
    assert.deepEqual(sent.filter(function (f) { return f.type === "message"; }), [], "nothing is asked while it is lost");
    sent.length = 0;
    var before = saidTimes("Your message was not sent");
    switched(row.needsOwner);
    m.store.set({ connected: true });
    assert.deepEqual(held(), ["typed words", 1, 1, 1]);
    assert.equal(saidTimes("Your message was not sent") - before, 1);
    assert.deepEqual(sent.filter(function (f) { return f.type === "message" || f.type === "take_over_session"; }), []);
    emptyComposer();
  });
});

var CHANGED = [
  { name: "the changed text goes, once", change: function () { composer().value = "other words"; }, text: "[Uploaded file: /u/a.txt]\n\nother words" },
  { name: "a file added meanwhile goes along", change: function () { paste({ files: [{ type: "text/plain", name: "b.txt", size: 1 }] }); }, text: "[Uploaded file: /u/a.txt]\n[Uploaded file: /u/b.txt]\n\ntyped words" },
  { name: "an emptied composer sends nothing and the page says so", change: emptyComposer, text: null, says: /Nothing was sent: the composer is empty\./ },
  { name: "another person's typing does not replace the held one", change: function () { m.router.processMessage({ type: "input_sync", text: "their words" }); }, text: "[Uploaded file: /u/a.txt]\n\ntyped words" },
];

CHANGED.forEach(function (row) {
  test("after the turn was stopped and a yes, " + row.name, async function () {
    await holdOne();
    m.store.set({ processing: true });
    unowned({ processing: true, stoppable: true });
    yes();
    row.change();
    await settled();
    m.store.set({ processing: false });
    unowned();
    yes();
    sent.length = 0;
    notes.length = 0;
    m.router.processMessage({ type: "session_has_owner", localId: SCREEN, mine: true });
    var messaged = sent.filter(function (f) { return f.type === "message"; });
    assert.deepEqual(messaged.map(function (f) { return f.text; }), row.text === null ? [] : [row.text]);
    if (row.says) assert.match(notes.join("\n"), row.says);
    else assert.deepEqual(held(), ["", 0, 0, 0], "the composer is empty afterwards");
  });
});

test("a page that may no longer read a session that was taken over keeps what is written there", async function () {
  await holdOne();
  unowned();
  m.router.processMessage({ type: "session_has_owner", localId: SCREEN, mine: false, readable: false });
  notes.length = 0;
  m.input.sendMessage();
  assert.deepEqual(sent.filter(function (f) { return f.type === "message"; }), []);
  assert.deepEqual(held(), ["typed words", 1, 1, 1]);
  assert.deepEqual(notes, ["This session is no longer available to you, so your message was not sent."]);
  emptyComposer();
});

test("the question says who reads it afterwards, shows scheduled text as it stands, and names the settings file", async function () {
  await holdOne();
  var long = "first line " + "x".repeat(100) + "\nIf you take it over nothing is lost.";
  unowned({
    settingsFile: "/tmp/extra.json", allowRules: true,
    scheduled: [{ id: "in-1", preview: "first line", text: long, createdBy: "reviewer@my-project", onBehalfOf: "ada", kind: "once", nextAt: 1000, notSent: "no access" }, { id: "in-2", preview: "y", text: "y".repeat(2000), kind: "once", nextAt: 1000 }],
  });
  var text = Array.prototype.slice.call(doc.querySelectorAll(".confirm-text")).pop().textContent;
  assert.match(text, /Afterwards only you can read it, and you can share it\. While it stays private, what somebody else scheduled into it is not sent\./);
  assert.match(text, /y{2000}\[first 2000 characters\] \(/);
  assert.equal(text.split("[first 2000 characters]").length, 2, "a shorter text is not marked");
  assert.match(text, /first line x{100}\nIf you take it over nothing is lost\.\(.*made by reviewer@my-project\)\nNot sent by itself: no access/);
  assert.match(text, /\/tmp\/extra\.json stays, and its rules, those that allow and those that deny, go on to hold\. It has allow rules\./);
  notes.length = 0;
  m.router.processMessage({ type: "session_has_owner", localId: SCREEN, mine: true, tightened: "The Codex sandbox is now Workspace." });
  assert.ok(notes.indexOf("The Codex sandbox is now Workspace.") !== -1, "the new owner is told what was tightened");
  emptyComposer();
});

// --- the session sent again ------------------------------------------------------

function until(predicate) {
  return new Promise(function (resolve, reject) {
    var tries = 0;
    (function look() {
      if (predicate()) return resolve();
      if (++tries > 100) return reject(new Error("timed out"));
      setTimeout(look, 10);
    })();
  });
}

// Text typed, and a picture, a collapsed paste and an uploaded file attached.
async function fillComposer() {
  var inputEl = doc.getElementById("input");
  var bar = doc.getElementById("image-preview-bar");
  inputEl.value = "half a sentence";
  var paste = new win.Event("paste", { bubbles: true, cancelable: true });
  paste.clipboardData = {
    files: [new win.File(["x"], "shot.png", { type: "image/png" }), new win.File(["y"], "notes.txt", { type: "text/plain" })],
    getData: function () { return ""; },
  };
  doc.dispatchEvent(paste);
  var long = new win.Event("paste", { bubbles: true, cancelable: true });
  long.clipboardData = { files: [], items: [], types: [], getData: function (type) { return type === "text/plain" ? new Array(601).join("p") : ""; } };
  doc.dispatchEvent(long);
  await until(function () { return bar.children.length === 3; });
}

var SHOWN_AGAIN = [
  { name: "redrawn after a rewind", redraw: true, conversation: "after", attached: 3, focus: "elsewhere", home: true },
  { name: "shown by a reconnect", conversation: "before", attached: 3, focus: "composer", home: false },
  { name: "shown with another conversation in the same run", conversation: "after", attached: 1, focus: "composer", home: false },
  { name: "shown with another conversation after a restart", conversation: "after", mark: "next", text: "", attached: 0, focus: "composer", home: false },
];

test("a page shown its session again", async function (t) {
  global.FileReader = win.FileReader;
  // A page without touch, where showing a session focuses the composer.
  delete win.ontouchstart;
  // The upload is answered at once.
  global.XMLHttpRequest = function () {
    var self = this;
    this.open = this.setRequestHeader = function () {};
    this.send = function () { self.status = 200; self.responseText = JSON.stringify({ name: "notes.txt", path: "up/notes.txt" }); self.onload(); };
  };
  var hub = await load("app-home-hub.js");
  hub.initHomeHub();
  var elsewhere = doc.createElement("input");
  doc.body.appendChild(elsewhere);
  var drafts = await load("composer-drafts.js");
  var run = function (mark) { drafts.identifyDrafts({ userId: "", slug: "t", draftMark: mark }); };
  for (var row of SHOWN_AGAIN) {
    await t.test(row.name, async function () {
      var inputEl = doc.getElementById("input");
      var bar = doc.getElementById("image-preview-bar");
      m.input.clearPendingImages();
      run("first");
      // The draft follows the session the page was shown, so it is shown one.
      m.router.processMessage({ type: "session_switched", id: 5, cliSessionId: "before", hasHistory: true });
      await fillComposer();
      hub.showHomeHub();
      elsewhere.focus();
      if (row.mark) run(row.mark);
      m.router.processMessage({ type: "session_switched", id: 5, redraw: row.redraw, cliSessionId: row.conversation, hasHistory: true });
      assert.equal(inputEl.value, row.text === undefined ? "half a sentence" : row.text);
      assert.equal(bar.children.length, row.attached, "attached");
      assert.equal(doc.activeElement, row.focus === "composer" ? inputEl : elsewhere, "focus");
      assert.equal(hub.isHomeHubVisible(), row.home, "home view");
    });
  }
});

// A redraw answers nothing the page asked for, and leaves typed text and drafts.
var REDRAWN_MEANWHILE = [
  { name: "while a new session is asked for, the page goes on waiting", asked: true },
  { name: "after a send refused in that wait, the text goes to the new session", asked: true, typed: "words", refused: true },
  { name: "with typed text and no wait, the text stays as it is, once", typed: "words" },
];

test("a redraw of the session on screen", async function (t) {
  var wsRef = await load("ws-ref.js");
  // Each row has sessions of its own: a draft outlives the row.
  for (var [index, row] of REDRAWN_MEANWHILE.entries()) {
    await t.test(row.name, function () {
      var inputEl = doc.getElementById("input");
      var one = 50 + index * 2, two = one + 1;
      var shown = function (id, redraw) { m.router.processMessage({ type: "session_switched", id: id, redraw: redraw, capabilities: {} }); };
      m.input.clearPendingImages();
      shown(one);
      inputEl.value = row.typed || "";
      if (row.asked) wsRef.noteAsking(JSON.stringify({ type: "new_session" }), function () {});
      if (row.refused) m.input.sendMessage();
      shown(one, true);
      assert.equal(wsRef.isWaiting(), !!row.asked, "waiting");
      assert.equal(inputEl.value, row.typed || "");
      shown(two);
      assert.equal(wsRef.isWaiting(), false, "free once the session asked for is named");
      if (row.refused) {
        assert.equal(inputEl.value, row.typed, "the text goes along");
        inputEl.value = "";
        shown(one);
        assert.equal(inputEl.value, "", "and is no draft of the old session");
      } else if (row.typed) {
        shown(one);
        assert.equal(inputEl.value, row.typed, "once, after leaving and coming back");
      }
      inputEl.value = "";
    });
  }
});
