// What a page keeps of text that was not sent: whose it is, where it shows, and
// what a reload finds. The page's real modules on its real markup, in a real DOM;
// each row works in sessions of its own.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
var win = new JSDOM(fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8"), { url: "https://console.example.test/" }).window;
var doc = win.document;
var reloaded = 0;
var refuse = false;
var full = false;
var refusedName = null;
var storage = {
  getItem: function (k) { if (refuse) throw new Error("refused"); return win.localStorage.getItem(k); },
  setItem: function (k, v) { if (refuse || full || refusedName && k.indexOf(refusedName) !== -1) throw new Error("refused"); win.localStorage.setItem(k, v); },
  removeItem: function (k) { if (refuse) throw new Error("refused"); win.localStorage.removeItem(k); },
  key: function (i) { return win.localStorage.key(i); },
  get length() { return win.localStorage.length; },
};

function installPage() {
  var globals = {
    window: win, document: doc,
    navigator: { userAgent: "test", language: "en-US" },
    localStorage: storage,
    sessionStorage: win.sessionStorage,
    Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement, MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    history: win.history,
    location: { pathname: "/", reload: function () { reloaded++; } },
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

function load(name) { return import(pathToFileURL(path.join(PUBLIC, "modules", name)).href); }

var m = {};
var sent = [];
var input, bar, ws;

test.before(async function () {
  installPage();
  var storeMod = await load("store.js");
  storeMod.createStore({ activeSessionId: null, permissions: null, cachedAllUsers: [], connected: true });
  m.store = storeMod.store;
  m.router = await load("app-messages.js");
  m.input = await load("input.js");
  // Absent, each row still says for itself what the page does.
  m.drafts = await load("composer-drafts.js").catch(function () { return null; });
  m.dm = await load("app-dm.js");
  input = doc.getElementById("input");
  bar = doc.getElementById("image-preview-bar");
  var messages = doc.getElementById("messages");
  (await load("tools.js")).initTools({ inputEl: input, messagesEl: messages });
  ws = { readyState: 1, send: function (text) { sent.push(JSON.parse(text)); } };
  (await load("ws-ref.js")).setWs(ws);
  (await load("rewind.js")).initRewind({ $: function (id) { return doc.getElementById(id); }, ws: ws, connected: true, processing: false, messagesEl: messages, addSystemMessage: function () {} });
  var el = function (id) { return doc.getElementById(id) || doc.createElement("div"); };
  (await load("sidebar.js")).initSidebar({
    $: function (id) { return doc.getElementById(id); }, ws: ws, connected: true, messagesEl: messages,
    sessionListEl: el("session-list"), sidebar: el("sidebar"), sidebarOverlay: el("sidebar-overlay"), sidebarToggleBtn: el("sidebar-toggle-btn"),
    sidebarExpandBtn: el("sidebar-expand-btn"), hamburgerBtn: el("hamburger-btn"), newSessionBtn: el("new-session-btn"),
    resumeSessionBtn: el("resume-session-btn"), headerTitleEl: el("header-title"),
  });
  m.input.initInput({
    ws: ws, connected: true, inputEl: input, messagesEl: messages, slashMenu: null, sendBtn: doc.getElementById("send-btn"),
    imagePreviewBar: bar, messageUuidMap: function () { return []; }, addSystemMessage: function () {}, addUserMessage: function () {},
  });
  connect("p");
});

function server(msg) { m.router.processMessage(msg); }
function connect(slug, extra) {
  server(Object.assign({ type: "info", slug: slug, cwd: "/w", project: slug, projects: [], userId: "ann", draftMark: "run-1" }, extra || {}));
}
function show(id, cli, extra) {
  server(Object.assign({ type: "session_switched", id: id, cliSessionId: cli || null, capabilities: {} }, extra || {}));
}
// The person types: the page writes a moment later, or when it is left.
function type(text) { input.value = text; win.dispatchEvent(new win.Event("pagehide")); }
function paste(text) {
  var ev = new win.Event("paste", { bubbles: true, cancelable: true });
  ev.clipboardData = { files: [], items: [], types: [], getData: function (t) { return t === "text/plain" ? text : ""; } };
  doc.dispatchEvent(ev);
}
// A page loaded anew: nothing in the composer, nothing remembered but storage.
function reload(id, cli) {
  if (m.drafts) m.drafts.releaseDraft();
  input.value = "";
  m.input.clearPendingImages();
  m.store.set({ activeSessionId: null });
  show(9999, "nowhere");
  show(id, cli);
}
// What a page loaded anew would find: a module of its own, with nothing in memory.
async function anew(id, cli, who, name) {
  var field = { text: "", pastes: [], attached: false };
  var fresh = await import(pathToFileURL(path.join(PUBLIC, "modules", "composer-drafts.js")).href + "?" + name);
  fresh.registerDraftComposer({ read: function () { return field; }, write: function (text) { field.text = text; } });
  fresh.identifyDrafts({ userId: who, slug: "p", draftMark: "run-1" });
  fresh.restoreDraft(id, cli, "", false, true);
  return { field: field, drafts: fresh };
}
function stored() {
  return Object.keys(win.localStorage).filter(function (k) { return k.indexOf("clagentic-console-draft:") === 0; })
    .map(function (k) { return k + win.localStorage.getItem(k); }).join("\n");
}
function page() { return doc.getElementById("messages").textContent; }
function chips() { return [bar.querySelectorAll(".pasted-chip").length, bar.querySelectorAll(".image-preview-thumb").length]; }
async function picture() {
  var ev = new win.Event("paste", { bubbles: true, cancelable: true });
  ev.clipboardData = { files: [new win.File(["x"], "shot.png", { type: "image/png" })], getData: function () { return ""; } };
  global.FileReader = win.FileReader;
  var before = chips()[1];
  doc.dispatchEvent(ev);
  for (var i = 0; i < 50 && chips()[1] === before; i++) await new Promise(function (resolve) { setTimeout(resolve, 10); });
}

var LONG = new Array(601).join("p");

function enterAndType(id) {
  show(id, "c" + id);
  type("for session " + id);
  m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
  type("only for Bo");
}
// The draft is in the field again, and what is typed now is kept.
function checkBack(id) {
  assert.equal(input.value, "for session " + id);
  type("typed after " + id);
  assert.match(stored(), new RegExp("typed after " + id));
  assert.ok(!/only for Bo/.test(stored()));
}

// A message is sent, and the answer that holds it back comes while a direct message is open.
async function heldBehind(id) {
  doc.body.querySelectorAll(".overlay-toast").forEach(function (t) { t.remove(); });
  show(id, "c" + id);
  await picture();
  paste(LONG);
  type("sent first");
  sent.length = 0;
  m.input.sendMessage();
  var frame = sent.filter(function (f) { return f.type === "message"; })[0];
  m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
  type("only for Bo");
  server({ type: "session_unowned", localId: id, sendId: frame.sendId, processing: false, scheduled: [] });
}
function assertPictureLost() {
  assert.deepEqual([input.value, chips()], ["sent first", [1, 0]]);
  server({ type: "history_done" });
  assert.match(page(), /The pictures or files attached to this text were not kept\. Attach them again\./);
  clear();
}
function clear() {
  type("");
  m.input.clearPendingImages();
}

var ROWS = [
  ["the same number in another project is another draft", function () {
    show(3, "c1");
    type("alpha text");
    connect("q");
    show(3, "c2");
    assert.equal(input.value, "");
    assert.ok(!sent.some(function (f) { return f.type === "input_sync" && f.text === "alpha text"; }));
    connect("p");
    show(3, "c1");
    assert.equal(input.value, "alpha text");
  }],
  ["a conversation keeps its text when a restart gives out the numbers anew", function () {
    show(10, "c10");
    type("for ten");
    connect("p", { draftMark: "run-2" });
    reload(10, "c11");
    assert.equal(input.value, "");
    reload(99, "c10");
    assert.equal(input.value, "for ten");
    connect("p");
  }],
  ["a session without a lasting id keeps its text, which then follows the id", function () {
    show(20);
    type("first words");
    reload(20);
    assert.equal(input.value, "first words");
    server({ type: "session_id", cliSessionId: "c20" });
    type("later words");
    assert.match(stored(), /"c20"\][^\n]*later words/);
    assert.ok(!/\["run-1",20\]/.test(stored()), "nothing is left under the number");
    reload(77, "c20");
    assert.equal(input.value, "later words");
  }],
  ["a session named while another was shown", function () {
    show(21);
    type("unnamed");
    show(22, "c22");
    show(21, "c21");
    assert.equal(input.value, "unnamed");
  }],
  ["typing alone is written a moment later", async function () {
    show(25, "c25");
    input.value = "typed only";
    input.dispatchEvent(new win.Event("input"));
    await new Promise(function (resolve) { setTimeout(resolve, 150); });
    assert.match(stored(), /typed only/);
  }],
  ["what was sent or deleted is gone after a reload", function () {
    show(30, "c30");
    paste(LONG);
    type("to be sent");
    m.input.sendMessage();
    reload(30, "c30");
    assert.equal(input.value, "");
    assert.equal(bar.children.length, 0);
    assert.ok(!/to be sent|ppppp/.test(stored()));
    type("to be deleted");
    type("");
    assert.ok(!/to be deleted/.test(stored()));
  }],
  ["a text given back is kept before it is acknowledged, and comes once", async function () {
    show(40, "c40");
    type("typed before");
    var back = { type: "queued_message_cancelled", messageId: "m-40", result: "dropped", text: "given back", cause: "closed", sessionId: 40 };
    sent.length = 0;
    server(back);
    assert.equal(sent.filter(function (f) { return f.type === "queued_message_ack"; }).length, 1);
    reload(40, "c40");
    assert.equal(input.value, "typed before\n\ngiven back");
    type("");
    server(back);
    assert.equal(input.value, "", "not a second time");
    assert.equal(sent.filter(function (f) { return f.type === "queued_message_ack"; }).length, 2);
  }],
  ["pastes come back and the page says that a picture does not, under the history", async function () {
    show(50, "c50");
    doc.getElementById("messages").textContent = "";
    await picture();
    paste(LONG);
    type("with attachments");
    reload(50, "c50");
    assert.equal(input.value, "with attachments");
    assert.equal(bar.querySelectorAll(".pasted-chip").length, 1);
    assert.equal(bar.querySelectorAll(".image-preview-thumb").length, 0);
    server({ type: "history_done" });
    assert.match(page(), /The pictures or files attached to this text were not kept\. Attach them again\./);
    type("");
    m.input.clearPendingImages();
  }],
  ["a reconnect does not double pastes, and the newer text wins", function () {
    show(55, "c55");
    paste(LONG);
    type("mine");
    show(55, "c55");
    assert.equal(input.value, "mine");
    assert.equal(bar.querySelectorAll(".pasted-chip").length, 1);
    type("");
    m.input.clearPendingImages();
  }],
  ["a page left behind does not bring back an older text", function () {
    show(60, "c60");
    type("old");
    var key = Object.keys(win.localStorage).filter(function (k) { return k.indexOf('"c60"') !== -1; })[0];
    win.localStorage.setItem(key, JSON.stringify({ text: "newer, from another tab", pastes: [], at: Date.now() }));
    show(61, "c61");
    reload(60, "c60");
    assert.equal(input.value, "newer, from another tab");
    server({ type: "input_sync", text: "" });
    reload(60, "c60");
    assert.equal(input.value, "");
  }],
  ["a direct message is never a session's draft", function () {
    show(70, "c70");
    type("for the session");
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    assert.equal(input.value, "");
    type("for Bo only");
    show(70, "c70");
    assert.ok(!/for Bo only/.test(stored()));
    m.store.set({ dmMode: false });
    show(70, "c70");
    assert.equal(input.value, "for the session");
  }],
  ["a browser that refuses storage works as before", function () {
    refuse = true;
    try {
      show(80, "c80");
      type("in memory");
      show(81, "c81");
      assert.equal(input.value, "");
      show(80, "c80");
      assert.equal(input.value, "in memory");
    } finally {
      refuse = false;
    }
  }],
  ["pastes made before the first session is named stay", function () {
    m.store.set({ activeSessionId: null });
    paste(LONG);
    input.value = "before the name";
    show(95, "c95");
    assert.equal(input.value, "before the name");
    assert.equal(bar.querySelectorAll(".pasted-chip").length, 1);
    type("");
    m.input.clearPendingImages();
  }],
  ["a restart under an open page takes an unbegun draft to the next unbegun session", function () {
    show(100);
    type("not begun");
    connect("p", { draftMark: "run-3" });
    show(101);
    assert.equal(input.value, "not begun");
    assert.ok(!/\["run-1",100\]/.test(stored()));
    type("");
    connect("p");
  }],
  ["and not to a session that has a lasting id", function () {
    show(102);
    type("stays behind");
    connect("p", { draftMark: "run-4" });
    show(103, "c103");
    assert.equal(input.value, "");
    assert.match(stored(), /\["run-1",102\][^\n]*stays behind/);
    connect("p");
  }],
  ["a write that storage refuses leaves the older text for a reload", async function () {
    show(105, "c105");
    type("older");
    full = true;
    try { type("older and longer"); } finally { full = false; }
    assert.equal((await anew(105, "c105", "ann", "refused-write")).field.text, "older");
    type("");
  }],
  ["refused at the naming of the session, a reload still finds the text", async function () {
    show(140);
    type("named late");
    refusedName = '"c140"';
    try { server({ type: "session_id", cliSessionId: "c140" }); } finally { refusedName = null; }
    assert.equal((await anew(140, "c140", "ann", "refused-name")).field.text, "named late");
    type("");
  }],
  ["refused at the naming and then sent, it does not come back", function () {
    show(141);
    type("sent late");
    refusedName = '"c141"';
    try {
      server({ type: "session_id", cliSessionId: "c141" });
      type("sent late, longer");
      show(9141, "elsewhere-141");
      show(141, "c141");
      assert.equal(input.value, "sent late, longer", "the later text, not the one under the old name");
      m.input.sendMessage();
    } finally { refusedName = null; }
    show(9141, "elsewhere-141");
    show(141, "c141");
    assert.equal(input.value, "");
    assert.ok(!/sent late/.test(stored()));
  }],
  ["a refused write keeps a set-aside text that is taken back", async function () {
    show(142, "c142");
    m.drafts.setAsideDraft("put aside");
    full = true;
    try {
      input.value = m.drafts.takeAsideDraft();
      m.drafts.keepDraft();
    } finally { full = false; }
    assert.equal((await anew(142, "c142", "ann", "refused-aside")).field.text, "put aside");
    type("");
  }],
  ["a refused write keeps the text that goes along to another session", async function () {
    show(143, "c143");
    type("goes along");
    (await load("ws-ref.js")).noteRefused();
    full = true;
    try { show(144, "c144"); } finally { full = false; }
    assert.equal(input.value, "goes along");
    // A write for a third session says nothing about where the text went.
    show(146, "c146");
    type("another");
    type("");
    assert.equal((await anew(143, "c143", "ann", "refused-carry")).field.text, "goes along");
    type("");
  }],
  ["a message queued with the agent is no part of the draft", function () {
    show(110, "c110");
    m.store.set({ processing: true, vendorCapabilities: { steering: true, queuedMessageCancel: true } });
    sent.length = 0;
    type("queued behind the turn");
    m.input.sendMessage();
    assert.ok(sent.some(function (f) { return f.type === "message" && f.messageId; }), "queued");
    reload(110, "c110");
    m.store.set({ processing: false });
    assert.equal(input.value, "");
    assert.ok(!/queued behind the turn/.test(stored()));
  }],
  ["a given-back text that another tab of this person has is shown, not put in twice", function () {
    show(120, "c120");
    var key = 'clagentic-console-draft:["ann","p","c120"]';
    win.localStorage.setItem(key, JSON.stringify({ text: "from the other tab", pastes: [], at: Date.now() }));
    win.localStorage.setItem('clagentic-console-given-back:"ann"', JSON.stringify(["m-120"]));
    sent.length = 0;
    server({ type: "queued_message_cancelled", messageId: "m-120", result: "dropped", text: "from the other tab", cause: "closed", sessionId: 120 });
    assert.equal(input.value, "from the other tab");
    assert.equal(sent.filter(function (f) { return f.type === "queued_message_ack"; }).length, 1);
  }],
  ["what another tab sent or emptied is not brought back", function () {
    show(125, "c125");
    type("typed in both");
    win.localStorage.removeItem('clagentic-console-draft:["ann","p","c125"]');
    show(126, "c126");
    reload(125, "c125");
    assert.equal(input.value, "");
  }],
  ["a direct message left while the console answers gives the field back to the draft", function () {
    enterAndType(130);
    m.dm.exitDmMode(true);
    show(130, "c130");
    checkBack(130);
  }],
  ["a direct message left with no connection does the same", function () {
    enterAndType(131);
    ws.readyState = 3;
    try { m.dm.exitDmMode(true); checkBack(131); } finally { ws.readyState = 1; }
  }],
  ["a direct message left for another project finds each project's draft", function () {
    enterAndType(132);
    m.dm.exitDmMode(true);
    connect("q");
    show(132, "q132");
    assert.equal(input.value, "");
    connect("p");
    show(132, "c132");
    assert.equal(input.value, "for session 132");
  }],
  ["a console without people keeps and finds a draft the same way", async function () {
    var first = await anew(1, "solo", "", "first");
    first.field.text = "nobody signed in";
    first.drafts.keepDraft();
    assert.equal((await anew(1, "solo", "", "again")).field.text, "nobody signed in");
  }],
  ["a direct message opened while pictures are fetched leaves a handed-back message with the console", async function () {
    show(150, "c150");
    global.FileReader = win.FileReader;
    var fetching = global.fetch;
    global.fetch = function () { return Promise.resolve({ ok: true, blob: function () { return Promise.resolve(new win.Blob(["x"])); } }); };
    var back = { type: "queued_message_cancelled", messageId: "m-150", result: "dropped", cause: "conversation_gone", sessionId: 150, text: "handed back", images: [{ mediaType: "image/png", url: "/a.png" }] };
    var acks = function () { return sent.filter(function (f) { return f.type === "queued_message_ack"; }).length; };
    var settled = function () { return new Promise(function (resolve) { setTimeout(resolve, 50); }); };
    try {
      sent.length = 0;
      server(back);
      m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
      await settled();
      assert.deepEqual([input.value, acks()], ["", 0]);
      m.dm.exitDmMode(true);
      show(150, "c150");
      server(back);
      await settled();
      assert.deepEqual([input.value, acks()], ["handed back", 1]);
    } finally {
      global.fetch = fetching;
    }
    type("");
    m.input.clearPendingImages();
  }],
  ["what waits for a session shown behind a direct message is there when the session has the composer", function () {
    show(160, "c160");
    type("!ls");
    m.input.sendMessage();
    type("waits behind the command");
    m.input.sendMessage();
    show(161, "c161");
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    show(160, "c160");
    assert.equal(input.value, "");
    m.dm.exitDmMode(true);
    assert.ok(sent.some(function (f) { return f.type === "switch_session" && f.id === 160; }), "the session is asked for anew");
    show(160, "c160");
    assert.equal(input.value, "waits behind the command");
    type("");
  }],
  ["a draft away behind a direct message does not take another session's name", function () {
    show(171, "c171");
    type("draft of Y");
    show(170, "c170");
    type("draft of X");
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    show(171, "c171");
    server({ type: "session_id", cliSessionId: "c171" });
    show(171, "c171", { redraw: true });
    m.dm.exitDmMode(true);
    show(171, "c171");
    assert.equal(input.value, "draft of Y");
    show(170, "c170");
    assert.equal(input.value, "draft of X");
    type("");
  }],
  ["a session named while a direct message is open keeps its draft under the lasting id", function () {
    show(172);
    type("named behind it");
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    server({ type: "session_id", cliSessionId: "c172" });
    m.dm.exitDmMode(true);
    assert.equal(input.value, "named behind it");
    assert.match(stored(), /"c172"\][^\n]*named behind it/);
    assert.ok(!/\["run-1",172\]/.test(stored()));
    type("");
  }],
  ["an id that arrives behind a direct message keeps the draft findable over a restart", function () {
    [["session_id", 180], ["session_switched", 182]].forEach(function (row) {
      var how = row[0], id = row[1], cli = "c" + id;
      show(id);
      type("typed before " + cli);
      m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
      if (how === "session_id") server({ type: "session_id", cliSessionId: cli });
      else show(id, cli);
      connect("p", { draftMark: "run-" + cli });
      show(id + 1, cli);
      m.dm.exitDmMode(true);
      show(id + 1, cli);
      assert.equal(input.value, "typed before " + cli, how);
      type("");
      connect("p");
    });
  }],
  ["from one direct message into another the field is emptied, into the same one it is not", function () {
    show(184, "c184");
    m.dm.enterDmMode("dm-one", { displayName: "Bo" }, []);
    type("for the first");
    m.dm.enterDmMode("dm-two", { displayName: "Cy" }, []);
    assert.equal(input.value, "");
    type("for the second");
    m.dm.enterDmMode("dm-two", { displayName: "Cy" }, []);
    assert.equal(input.value, "for the second");
    m.dm.exitDmMode(true);
  }],
  ["behind a direct message, Edit and Up leave the session's queue and draft alone", function () {
    show(185, "c185");
    type("!ls");
    m.input.sendMessage();
    type("!pwd");
    m.input.sendMessage();
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    show(185, "c185");
    server({ type: "history_done" });
    var messages = doc.getElementById("messages");
    type("only for Bo");
    messages.querySelector(".shell-queued-edit").click();
    server({ type: "shell_result", requestId: "none", command: "rm", refused: true, message: "Not allowed." });
    messages.querySelector(".shell-edit").click();
    assert.equal(input.value, "only for Bo");
    assert.ok(!/only for Bo/.test(stored()));
    input.value = "";
    input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowUp", cancelable: true }));
    assert.equal(input.value, "");
    assert.equal(messages.querySelectorAll(".shell-queued").length, 1, "still queued");
    m.dm.exitDmMode(true);
  }],
  ["a restart behind a direct message takes an unbegun draft to the next unbegun session", function () {
    show(186);
    type("unbegun behind");
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    connect("p", { draftMark: "run-10" });
    show(187);
    m.dm.exitDmMode(true);
    show(187);
    assert.equal(input.value, "unbegun behind");
    type("");
    connect("p");
  }],
  ["held back behind a direct message, it is in its session once, said once and outside that conversation", async function () {
    await heldBehind(200);
    assert.equal(input.value, "only for Bo");
    assert.equal(doc.body.textContent.split("was not sent. Send it again").length, 2, "said once");
    assert.ok(!/was not sent/.test(page()));
    m.dm.exitDmMode(true);
    show(200, "c200");
    assert.deepEqual([input.value, chips()], ["sent first", [1, 1]]);
    clear();
  }],
  ["held back behind a direct message, a page loaded anew finds text and paste and says what became of the picture", async function () {
    await heldBehind(201);
    m.dm.exitDmMode(true);
    reload(201, "c201");
    assertPictureLost();
  }],
  ["and so does the session shown again after another one was shown behind the direct message", async function () {
    await heldBehind(202);
    show(9202, "elsewhere-202");
    m.dm.exitDmMode(true);
    show(202, "c202");
    assertPictureLost();
  }],
  ["held back behind a direct message, the session sent anew behind it brings nothing twice", async function () {
    await heldBehind(203);
    show(203, "c203");
    m.dm.exitDmMode(true);
    show(203, "c203");
    assert.deepEqual([input.value, chips()], ["sent first", [1, 1]]);
    clear();
  }],
  ["what is being asked about is there once when its session is sent anew behind a direct message", async function () {
    var nobodys = { needsOwner: true };
    show(204, "c204", nobodys);
    await picture();
    paste(LONG);
    type("asked about");
    m.input.sendMessage();
    m.dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
    show(204, "c204", nobodys);
    m.dm.exitDmMode(true);
    show(204, "c204", nobodys);
    assert.deepEqual([input.value, chips()], ["asked about", [1, 1]]);
    clear();
  }],
  // Last: from here on the page is loading itself anew.
  ["another person finds nothing of it, and the first one's draft stays", function () {
    show(90, "c90");
    type("!ls");
    m.input.sendMessage();
    type("waiting for ann");
    m.input.sendMessage();
    type("ann's words");
    paste(LONG);
    sent.length = 0;
    connect("p", { userId: "bo" });
    assert.equal(reloaded, 1);
    assert.deepEqual([input.value, bar.children.length], ["", 0], "nothing in the composer for the browser to put back");
    var waiting = JSON.stringify(Object.assign({}, win.sessionStorage));
    server({ type: "queued_message_cancelled", messageId: "m-90", result: "dropped", text: "handed back", cause: "closed", sessionId: 90 });
    show(91, "c91");
    assert.deepEqual([input.value, sent.filter(function (f) { return f.type === "queued_message_ack"; })], ["", []]);
    assert.equal(JSON.stringify(Object.assign({}, win.sessionStorage)), waiting);
    server({ type: "history_done" });
    m.store.set({ processing: true });
    m.store.set({ processing: false });
    assert.deepEqual(sent.filter(function (f) { return f.type === "message" || f.type === "shell"; }), []);
    assert.ok(!Object.keys(win.sessionStorage).some(function (k) { return /shell-queue:bo/.test(k); }));
    assert.match(stored(), /\["ann","p","c90"\][^\n]*ann's words/);
    type("typed while leaving");
    assert.ok(!/typed while leaving/.test(stored()));
  }],
];

ROWS.forEach(function (row) {
  test(row[0], row[1]);
});
