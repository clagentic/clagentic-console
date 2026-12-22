// File-history view (lib/public/modules/filebrowser-history.js), driven through
// its real handlers: handleFileHistory, the rendered timeline's click handlers
// and handleFileAt, against a small fake DOM and a captured WebSocket.
//
// One table row per defect: the compare view's before side asks for the
// entry's parent, a deletion edit renders as removed, and an fs_file_at reply is
// matched on path as well as hash.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var { pathToFileURL } = require("url");

function FakeElement(doc, tag) {
  this._doc = doc;
  this.tagName = String(tag || "div").toUpperCase();
  this._children = [];
  this._parent = null;
  this._listeners = {};
  this._text = "";
  this.className = "";
  this.dataset = {};
  this.style = {};
  this.classList = {
    add: function () {}, remove: function () {}, toggle: function () {}, contains: function () { return false; },
  };
}
FakeElement.prototype.addEventListener = function (type, fn) {
  (this._listeners[type] = this._listeners[type] || []).push(fn);
};
FakeElement.prototype.dispatch = function (type) {
  var evt = { preventDefault: function () {}, stopPropagation: function () {} };
  (this._listeners[type] || []).slice().forEach(function (fn) { fn(evt); });
};
FakeElement.prototype.appendChild = function (child) {
  this._children.push(child);
  child._parent = this;
  return child;
};
FakeElement.prototype.remove = function () {
  if (this._parent) this._parent._children = this._parent._children.filter((c) => c !== this);
};
FakeElement.prototype.setAttribute = function () {};
FakeElement.prototype.scrollIntoView = function () {};
FakeElement.prototype.all = function (cls, out) {
  out = out || [];
  this._children.forEach(function (c) {
    if ((" " + c.className + " ").indexOf(" " + cls + " ") !== -1) out.push(c);
    c.all(cls, out);
  });
  return out;
};
// innerHTML is not parsed: a test reads rendered text through element text.
FakeElement.prototype.querySelector = function (sel) {
  return this.all(sel.replace(/^\./, ""))[0] || new FakeElement(this._doc, "div");
};
FakeElement.prototype.querySelectorAll = function (sel) {
  return this.all(sel.replace(/^\./, ""));
};
Object.defineProperty(FakeElement.prototype, "innerHTML", {
  get: function () { return this._text; },
  set: function (v) { this._children = []; this._text = String(v); },
});
Object.defineProperty(FakeElement.prototype, "textContent", {
  get: function () { return this._text; },
  set: function (v) { this._children = []; this._text = String(v); },
});

function FakeDocument() {
  this._byId = {};
  this.body = new FakeElement(this, "body");
}
FakeDocument.prototype.createElement = function (tag) { return new FakeElement(this, tag); };
FakeDocument.prototype.getElementById = function (id) {
  if (!this._byId[id]) this._byId[id] = new FakeElement(this, "div");
  return this._byId[id];
};
FakeDocument.prototype.addEventListener = function () {};
FakeDocument.prototype.querySelector = function () { return null; };

var MODULES = path.join(__dirname, "..", "lib", "public", "modules");
function load(name) { return import(pathToFileURL(path.join(MODULES, name)).href); }

var sent = [];
var doc = null;

function setupGlobals() {
  doc = new FakeDocument();
  global.document = doc;
  global.window = { innerWidth: 1280, innerHeight: 800, addEventListener: function () {}, removeEventListener: function () {} };
  global.lucide = { createIcons: function () {} };
  global.requestAnimationFrame = function () { return 0; };
  global.cancelAnimationFrame = function () {};
  var backing = {};
  global.localStorage = {
    getItem: function (k) { return k in backing ? backing[k] : null; },
    setItem: function (k, v) { backing[k] = String(v); },
    removeItem: function (k) { delete backing[k]; },
  };
  Object.defineProperty(global, "navigator", {
    configurable: true,
    value: { userAgent: "node-test-stub", clipboard: { writeText: function () { return Promise.resolve(); } } },
  });
  // Browser-global libraries the module graph configures at import time.
  global.marked = { use: function () {}, parse: function (s) { return s; } };
  global.mermaid = { initialize: function () {} };
  global.DOMPurify = { sanitize: function (s) { return s; } };
  global.hljs = { highlightElement: function () {} };
  global.twemoji = { parse: function () {} };
  sent = [];
}

// Opens the file in the real viewer, starts the real history request and
// delivers the history reply. Returns the history module.
async function openFileWithHistory(filePath, content, entries) {
  setupGlobals();
  var fb = await load("filebrowser.js");
  var viewer = await load("filebrowser-viewer.js");
  var hist = await load("filebrowser-history.js");
  fb.initFileBrowser({
    ws: { send: function (body) { sent.push(JSON.parse(body)); } },
    connected: true,
    fileViewerEl: new FakeElement(doc, "div"),
    messagesEl: new FakeElement(doc, "div"),
  });
  hist.resetHistoryState();
  viewer.showFileContent({ path: filePath, content: content });
  hist.beginFileHistory(filePath);
  hist.handleFileHistory({ path: filePath, entries: entries });
  hist.toggleHistoryPanel();
  return hist;
}

function body() { return doc.getElementById("file-viewer-body"); }

// Clicks timeline entry number i (selects it for compare).
function clickEntry(i) { body().all("file-history-entry")[i].dispatch("click"); }
function clickButton(cls) { body().all(cls)[0].dispatch("click"); }

function removedRows() {
  return body().all("diff-row-remove").concat(body().all("diff-row-change"));
}
function rowTexts(cls) {
  return body().all(cls).map(function (row) {
    return row._children.map(function (td) { return td._text; }).join("|");
  });
}

var PARENT = "c".repeat(40);
var GIT_A = { source: "git", hash: "a".repeat(40), parent: PARENT, timestamp: 2, author: "t", message: "second" };
var GIT_ROOT = { source: "git", hash: "b".repeat(40), parent: "", timestamp: 1, author: "t", message: "first" };

function fileAtHashes() {
  return sent.filter(function (m) { return m.type === "fs_file_at"; }).map(function (m) { return m.hash; });
}

test("compare: the before side of a git entry is fetched at its parent commit", async function () {
  var hist = await openFileWithHistory("f.txt", "now\n", [GIT_A, GIT_ROOT]);
  clickEntry(0);
  clickEntry(1);
  clickButton("file-history-compare-btn");
  assert.deepEqual(fileAtHashes(), [PARENT], "the before side asks for the parent, not the entry's own commit");

  hist.handleFileAt({ hash: PARENT, path: "f.txt", content: "before\n" });
  assert.deepEqual(fileAtHashes(), [PARENT, GIT_ROOT.hash], "the after side is the other entry's own commit");
  hist.handleFileAt({ hash: GIT_ROOT.hash, path: "f.txt", content: "after\n" });
  assert.deepEqual(rowTexts("diff-row-change"), ["1|before|1|after"]);
});

test("compare: a root commit has an empty before side and sends no request for it", async function () {
  var hist = await openFileWithHistory("f.txt", "now\n", [GIT_A, GIT_ROOT]);
  clickEntry(1);
  clickEntry(0);
  clickButton("file-history-compare-btn");
  // Only the after side (the other entry's own commit) is requested.
  assert.deepEqual(fileAtHashes(), [GIT_A.hash]);
  hist.handleFileAt({ hash: GIT_A.hash, path: "f.txt", content: "first\n" });
  assert.equal(removedRows().length, 0);
  assert.ok(rowTexts("diff-row-add").length > 0, "the whole file is added against an empty before side");
});

test("a deletion edit (empty new string) renders its old text as removed", async function () {
  var edit = { source: "session", toolName: "Edit", old_string: "gone line", new_string: "", timestamp: 3, sessionTitle: "s" };
  await openFileWithHistory("f.txt", "keep1\nkeep2\n", [edit]);
  clickButton("file-history-action-btn");
  var texts = removedRows().map(function (r) { return r._children.map(function (td) { return td._text; }); }).flat();
  assert.ok(texts.indexOf("gone line") !== -1, "the deleted text shows as removed in the view diff");
});

test("a deletion edit chosen as the compare before side renders its old text as removed", async function () {
  var edit = { source: "session", toolName: "Edit", old_string: "gone line", new_string: "", timestamp: 3, sessionTitle: "s" };
  var other = { source: "session", toolName: "Write", isFullWrite: true, timestamp: 2, sessionTitle: "w" };
  await openFileWithHistory("f.txt", "keep1\nkeep2\n", [edit, other]);
  clickEntry(0);
  clickEntry(1);
  clickButton("file-history-compare-btn");
  var texts = removedRows().map(function (r) { return r._children.map(function (td) { return td._text; }); }).flat();
  assert.ok(texts.indexOf("gone line") !== -1, "the deleted line is a removal, not fused into the first kept line");
});

test("compare: the before side of a rename commit is fetched under the file's name at the parent", async function () {
  var renamed = { source: "git", hash: "d".repeat(40), parent: "e".repeat(40), path: "new.txt", parentPath: "old.txt", timestamp: 3, author: "t", message: "rename" };
  var hist = await openFileWithHistory("new.txt", "now\n", [renamed, GIT_ROOT]);
  clickEntry(0);
  clickEntry(1);
  clickButton("file-history-compare-btn");
  var asks = sent.filter(function (m) { return m.type === "fs_file_at"; });
  assert.deepEqual([asks[0].hash, asks[0].path], [renamed.parent, "old.txt"]);

  hist.handleFileAt({ hash: renamed.parent, path: "old.txt", content: "old name\n" });
  hist.handleFileAt({ hash: GIT_ROOT.hash, path: "new.txt", content: "after\n" });
  assert.deepEqual(rowTexts("diff-row-change"), ["1|old name|1|after"]);
});

test("an fs_file_at reply for file A never fills file B's request at the same commit", async function () {
  var hist = await openFileWithHistory("b.txt", "now\n", [GIT_A, GIT_ROOT]);
  clickEntry(0);
  clickEntry(1);
  clickButton("file-history-compare-btn");
  // A late reply for another file at the pending hash: same hash, other path.
  hist.handleFileAt({ hash: PARENT, path: "a.txt", content: "FILE A\n" });
  assert.deepEqual(fileAtHashes(), [PARENT], "the foreign reply did not resolve the pending request");
  hist.handleFileAt({ hash: PARENT, path: "b.txt", content: "b before\n" });
  hist.handleFileAt({ hash: GIT_ROOT.hash, path: "b.txt", content: "b after\n" });
  assert.deepEqual(rowTexts("diff-row-change"), ["1|b before|1|b after"]);
});

// A git call that failed is shown where its result would be, and the next
// successful one shows its result.
function errorNotes() { return body().all("file-history-error").map(function (n) { return n._text; }); }

var FAILURES = [
  { id: "file history", drive: async function () {
    var hist = await openFileWithHistory("f.txt", "now\n", []);
    hist.handleFileHistory({ path: "f.txt", entries: [], gitError: "fatal: broken" });
    assert.equal(hist.hasHistoryEntries(), true, "the History button stays to show it");
    assert.deepEqual(errorNotes(), ["Git history could not be read: fatal: broken"]);
    hist.handleFileHistory({ path: "f.txt", entries: [GIT_A] });
    assert.deepEqual(errorNotes(), []);
    assert.equal(body().all("file-history-entry").length, 1);
  } },
  { id: "a file at a commit", drive: async function () {
    var hist = await openFileWithHistory("f.txt", "now\n", [GIT_A, GIT_ROOT]);
    clickButton("file-history-action-btn");
    hist.handleFileAt({ hash: GIT_A.hash, path: "f.txt", content: "", error: "fatal: broken" });
    assert.deepEqual(errorNotes(), ["The file could not be read: fatal: broken"]);
    clickButton("file-history-compare-back");
    clickButton("file-history-action-btn");
    assert.deepEqual(fileAtHashes(), [GIT_A.hash, GIT_A.hash], "the failure was not cached");
  } },
  { id: "a compare", drive: async function () {
    var hist = await openFileWithHistory("f.txt", "now\n", [GIT_A, GIT_ROOT]);
    clickEntry(0);
    clickEntry(1);
    clickButton("file-history-compare-btn");
    hist.handleFileAt({ hash: PARENT, path: "f.txt", content: "", error: "fatal: broken" });
    hist.handleFileAt({ hash: GIT_ROOT.hash, path: "f.txt", content: "after\n" });
    assert.deepEqual(errorNotes(), ["The file could not be read: fatal: broken"]);
    assert.equal(rowTexts("diff-row-add").length, 0);
  } },
];

FAILURES.forEach(function (row) {
  test("a failed git call is shown: " + row.id, row.drive);
});
