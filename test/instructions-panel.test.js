// The Instructions panel (lib/public/modules/instructions-panel.js) and its line
// diff (instructions-diff.js) over the repo's hand-built DOM: the list, the
// editor, the diff before save and the refusal messages.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");

// A browser's children is an HTMLCollection: indexed, with length and item(),
// but no forEach, map or filter. The shared fake hands out a plain array, which
// hides calls to those; this file's fake does not.
function HtmlCollectionLike(items) {
  var self = this;
  items.forEach(function (n, i) { self[i] = n; });
  Object.defineProperty(this, "length", { value: items.length });
}
HtmlCollectionLike.prototype.item = function (i) { return this[i] || null; };
HtmlCollectionLike.prototype[Symbol.iterator] = function () { return Array.prototype[Symbol.iterator].call(this); };
Object.defineProperty(dom.FakeElement.prototype, "children", {
  configurable: true,
  get: function () { return new HtmlCollectionLike(this._children); },
});

function texts(collection) {
  return Array.from(collection).map(function (n) { return n.textContent; });
}

async function load(name) {
  dom.setupGlobals();
  return import(dom.moduleUrl(name));
}

var FILES = [
  { id: "project:CLAUDE.md", label: "CLAUDE.md", scope: "project", path: "CLAUDE.md", exists: true, accessible: true, writable: true },
  { id: "project:CLAUDE.local.md", label: "CLAUDE.local.md", scope: "project", path: "CLAUDE.local.md", exists: false, accessible: true, writable: true },
  { id: null, label: "../outside.md", scope: "import", path: "../outside.md", exists: false, accessible: false, writable: false, reason: "Not accessible" },
];

async function mount() {
  var mod = await load("instructions-panel.js");
  var root = new dom.FakeElement("div");
  var sent = [];
  var m = { connected: true, sent: sent, rids: [], confirms: [], confirmAnswer: true, root: root, mod: mod };
  m.panel = mod.createInstructionsPanel(root, {
    // `sent` holds each message without its request id; `rids` the ids.
    send: function (msg) {
      var plain = Object.assign({}, msg);
      delete plain.rid;
      sent.push(plain);
      m.rids.push(msg.rid);
      return m.connected;
    },
    vendor: function () { return "claude"; },
    confirm: function (text) { m.confirms.push(text); return m.confirmAnswer; },
  });
  // A reply answers the request in flight unless the row names another rid.
  ["onList", "onRead", "onWrite"].forEach(function (name) {
    var handler = m.panel[name];
    m.panel[name] = function (msg) {
      var p = m.panel.state.pending;
      return handler(Object.assign({ rid: p && p.rid }, msg));
    };
  });
  return m;
}

function openWithFiles(m, files) {
  m.panel.open();
  m.panel.onList({ ok: true, vendor: "claude", files: files || FILES });
}

function lastSent(m) { return m.sent[m.sent.length - 1]; }

// One row per behaviour: the steps run against a mounted panel.
var ROWS = [
  ["opening asks the server for the agent's files; the list shows each file, and an outside import as not accessible", async function (m) {
    m.panel.open();
    assert.deepEqual(lastSent(m), { type: "instructions_list", vendor: "claude" });
    m.panel.onList({ ok: true, files: FILES });
    var rows = m.panel.list.children;
    assert.deepEqual(texts(rows), [
      "CLAUDE.md (Project)", "CLAUDE.local.md (Project) - not created yet", "../outside.md (Imported) - not accessible",
    ]);
    assert.equal(rows[2].tagName, "DIV", "a not accessible name is not a control");
    assert.equal(rows[0].classList.contains("active"), true, "the first file is opened");
    assert.deepEqual(lastSent(m), { type: "instructions_read", vendor: "claude", id: "project:CLAUDE.md" });
    assert.match(m.root.textContent, /Changes apply on the next turn or the next session\./);
  }],
  ["a read fills the editor; choosing a file asks for that file by its id", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "# A\n", hash: "h1", writable: true });
    assert.equal(m.panel.editor.value, "# A\n");
    assert.equal(m.panel.editor.disabled, false);
    m.panel.list.children[1].click();
    assert.deepEqual(lastSent(m), { type: "instructions_read", vendor: "claude", id: "project:CLAUDE.local.md" });
    m.panel.onRead({ ok: true, id: "project:CLAUDE.local.md", exists: false, content: "", hash: null, writable: true });
    assert.match(m.panel.status.textContent, /does not exist yet\. Saving creates it/);
  }],
  ["a read answer for a file no longer selected is ignored", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "first", hash: "h1", writable: true });
    m.panel.list.children[1].click();
    m.panel.onRead({ rid: m.rids[0], ok: true, id: "project:CLAUDE.md", exists: true, content: "stale", hash: "h1", writable: true });
    assert.equal(m.panel.editor.value, "");
    assert.notEqual(m.panel.state.pending, null, "the read still in flight is not satisfied by another request's reply");
  }],
  ["Review shows the diff before anything is sent, and Save sends exactly the reviewed text with the base hash", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "one\ntwo\nthree\n", hash: "h1", writable: true });
    m.panel.editor.value = "one\n2\nthree\n";
    var before = m.sent.length;
    m.panel.buttons.review.click();
    assert.equal(m.sent.length, before, "reviewing sends nothing");
    assert.deepEqual(texts(m.panel.diffBody.children), ["  one", "- two", "+ 2", "  three"]);
    assert.equal(m.panel.state.reviewing, true);
    m.panel.editor.value = "changed after review";
    m.panel.buttons.save.click();
    assert.deepEqual(lastSent(m), { type: "instructions_write", vendor: "claude", id: "project:CLAUDE.md", content: "one\n2\nthree\n", base: "h1" });
  }],
  ["a saved file shows the apply note and takes the new hash as its base", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a", hash: "h1", writable: true });
    m.panel.editor.value = "b";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    m.panel.onWrite({ ok: true, id: "project:CLAUDE.md", hash: "h2", created: false });
    assert.equal(m.panel.result.textContent, "Saved. Changes apply on the next turn or the next session.");
    assert.equal(m.panel.state.base, "h2");
    assert.equal(m.panel.state.reviewing, false);
    m.panel.editor.value = "c";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    assert.equal(lastSent(m).base, "h2");
  }],
  ["a new file is saved with no base and reported as created", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a", hash: "h1", writable: true });
    m.panel.list.children[1].click();
    m.panel.onRead({ ok: true, id: "project:CLAUDE.local.md", exists: false, content: "", hash: null, writable: true });
    m.panel.editor.value = "local\n";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    assert.equal(lastSent(m).base, null);
    m.panel.onWrite({ ok: true, id: "project:CLAUDE.local.md", hash: "h", created: true });
    assert.match(m.panel.result.textContent, /^Created\./);
    assert.match(m.panel.list.children[1].textContent, /^CLAUDE\.local\.md \(Project\)$/);
  }],
  ["a save refused because the file changed names it, keeps the edits and Reload asks again", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a", hash: "h1", writable: true });
    m.panel.editor.value = "mine";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    m.panel.onWrite({ ok: false, id: "project:CLAUDE.md", conflict: true, error: "This file changed on disk after you opened it, so nothing was saved. Reload to see the current version." });
    assert.match(m.panel.result.textContent, /changed on disk/);
    assert.match(m.panel.status.textContent, /Reload/);
    assert.equal(m.panel.editor.value, "mine", "the edits are not discarded");
    var before = m.sent.length;
    m.panel.buttons.reload.click();
    assert.deepEqual(m.sent.slice(before), [{ type: "instructions_read", vendor: "claude", id: "project:CLAUDE.md" }]);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "disk", hash: "h9", writable: true });
    assert.deepEqual([m.panel.editor.value, m.panel.state.base, m.panel.state.reviewing], ["disk", "h9", false]);
  }],
  ["a refused read shows the reason and leaves no content or edit control", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: false, id: "project:CLAUDE.md", error: "Access denied" });
    assert.equal(m.panel.status.textContent, "Access denied");
    assert.equal(m.panel.editor.value, "");
    assert.equal(m.panel.editor.readOnly, true);
    assert.equal(m.panel.buttons.review.disabled, true);
  }],
  ["a list the server refused shows its error", async function (m) {
    m.panel.open();
    m.panel.onList({ ok: false, error: "File browser access is not permitted" });
    assert.equal(m.panel.status.textContent, "File browser access is not permitted");
    assert.equal(m.panel.list.children.length, 0);
  }],
  ["a file the caller cannot write is read-only and cannot be reviewed", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a", hash: "h1", writable: false });
    assert.equal(m.panel.editor.readOnly, true);
    assert.equal(m.panel.buttons.review.disabled, true);
  }],
  ["Review with no change says so and sends nothing", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    var before = m.sent.length;
    m.panel.buttons.review.click();
    assert.equal(m.panel.result.textContent, "No changes to save");
    assert.equal(m.panel.state.reviewing, false);
    assert.equal(m.sent.length, before);
  }],
  ["Keep editing returns from the diff to the editor", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "b\n";
    m.panel.buttons.review.click();
    assert.equal(m.panel.editor.disabled, true);
    m.panel.buttons.back.click();
    assert.deepEqual([m.panel.state.reviewing, m.panel.editor.disabled, m.panel.editor.value], [false, false, "b\n"]);
  }],
  ["Keep editing during a save changes nothing, and the next Review diffs against the saved text", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "b\n";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    assert.equal(m.panel.buttons.back.disabled, true);
    m.panel.buttons.back.click();
    assert.equal(m.panel.state.reviewing, true, "the review is not left while the save is in flight");
    m.panel.onWrite({ ok: true, id: "project:CLAUDE.md", hash: "h2", created: false });
    assert.equal(m.panel.state.original, "b\n");
    m.panel.editor.value = "c\n";
    m.panel.buttons.review.click();
    assert.deepEqual(texts(m.panel.diffBody.children), ["- b", "+ c"]);
  }],
  ["a select or a save that cannot be sent shows the error and leaves the controls usable", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.connected = false;
    m.panel.list.children[1].click();
    assert.deepEqual([m.panel.state.pending, m.panel.status.textContent, m.panel.editor.value], [null, "Not connected", ""]);
    assert.equal(m.panel.status.classList.contains("ps-save-status-error"), true);
    assert.equal(m.panel.buttons.reload.disabled, false, "Reload can retry");
    m.connected = true;
    m.panel.list.children[0].click();
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "b\n";
    m.panel.buttons.review.click();
    m.connected = false;
    m.panel.buttons.save.click();
    assert.deepEqual([m.panel.result.textContent, m.panel.buttons.save.disabled, m.panel.state.reviewing], ["Not connected", false, true]);
  }],
  ["a truncated list says so", async function (m) {
    m.panel.open();
    m.panel.onList({ ok: true, truncated: true, files: FILES });
    var rows = m.panel.list.children;
    assert.match(rows[rows.length - 1].textContent, /list is cut off/);
  }],
  ["file names and contents are set as text, never as markup", async function (m) {
    openWithFiles(m, [{ id: "project:CLAUDE.md", label: "<img src=x onerror=1>", scope: "project", path: "x", exists: true, accessible: true, writable: true }]);
    assert.equal(m.panel.list.children[0].textContent.indexOf("<img"), 0);
    assert.equal(m.panel.list.children[0].children.length, 0);
  }],
  ["switching file or Reload with an unsaved draft asks first: cancel keeps the draft, OK loads the other file", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "draft\n";
    var before = m.sent.length;
    m.confirmAnswer = false;
    m.panel.list.children[1].click();
    m.panel.buttons.reload.click();
    assert.equal(m.confirms.length, 2);
    assert.equal(m.sent.length, before, "nothing is requested when the user cancels");
    assert.deepEqual([m.panel.editor.value, m.panel.state.selected, m.panel.state.pending], ["draft\n", "project:CLAUDE.md", null]);
    m.confirmAnswer = true;
    m.panel.list.children[1].click();
    assert.deepEqual(lastSent(m), { type: "instructions_read", vendor: "claude", id: "project:CLAUDE.local.md" });
    m.panel.onRead({ ok: true, id: "project:CLAUDE.local.md", exists: true, content: "other\n", hash: "h2", writable: true });
    assert.deepEqual([m.panel.editor.value, m.panel.state.selected], ["other\n", "project:CLAUDE.local.md"]);
  }],
  ["a file with no edits is switched or reloaded without asking", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.buttons.reload.click();
    assert.equal(m.confirms.length, 0);
    assert.equal(lastSent(m).type, "instructions_read");
  }],
  ["a reply that is not for the request in flight is ignored, whatever its kind", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ rid: "old", ok: true, id: "project:CLAUDE.md", exists: true, content: "stale", hash: "h0", writable: true });
    assert.deepEqual([m.panel.editor.value, m.panel.state.base, m.panel.state.pending.kind], ["", null, "read"]);
    m.panel.onWrite({ ok: true, id: "project:CLAUDE.md", hash: "h9" });
    m.panel.onList({ ok: true, files: [] });
    assert.equal(m.panel.state.pending.kind, "read");
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "fresh", hash: "h1", writable: true });
    assert.deepEqual([m.panel.editor.value, m.panel.state.pending], ["fresh", null]);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "late", hash: "h2", writable: true });
    assert.equal(m.panel.editor.value, "fresh", "a repeated reply finds nothing in flight");
  }],
  ["every control is disabled while a list, a read or a save is in flight, and freed by its answer", async function (m) {
    function controls() {
      var rows = Array.from(m.panel.list.children).filter(function (r) { return r.tagName === "BUTTON"; });
      return rows.map(function (r) { return r.disabled; }).concat([m.panel.editor.disabled, m.panel.buttons.review.disabled,
        m.panel.buttons.reload.disabled, m.panel.buttons.save.disabled, m.panel.buttons.back.disabled]);
    }
    m.panel.open();
    assert.equal(m.panel.state.pending.kind, "list");
    assert.equal(m.panel.buttons.reload.disabled, true);
    assert.equal(m.panel.editor.disabled, true);
    m.panel.onList({ ok: true, files: FILES });
    assert.equal(m.panel.state.pending.kind, "read");
    assert.deepEqual(controls().slice(0, 2), [true, true], "file rows");
    assert.deepEqual(controls().slice(2, 6), [true, true, true, true]);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    assert.deepEqual(controls().slice(0, 4), [false, false, false, false], "rows and editor are free once the read is answered");
    m.panel.editor.value = "b\n";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    assert.equal(m.panel.state.pending.kind, "save");
    assert.deepEqual(controls().slice(0, 2), [true, true], "file rows");
    assert.deepEqual([m.panel.buttons.reload.disabled, m.panel.buttons.save.disabled, m.panel.buttons.back.disabled], [true, true, true]);
    var before = m.sent.length;
    m.panel.list.children[1].click();
    m.panel.buttons.reload.click();
    m.panel.buttons.save.click();
    assert.equal(m.sent.length, before, "nothing else is sent while the save is in flight");
    m.panel.onWrite({ ok: true, id: "project:CLAUDE.md", hash: "h2" });
    assert.deepEqual([m.panel.buttons.reload.disabled, m.panel.list.children[0].disabled, m.panel.list.children[1].disabled], [false, false, false]);
  }],
  ["a connection lost mid-save resets the request, says so, and frees the controls to retry", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "b\n";
    m.panel.buttons.review.click();
    m.panel.buttons.save.click();
    var saveRid = m.rids[m.rids.length - 1];
    m.panel.connectionLost();
    assert.equal(m.panel.state.pending, null);
    assert.match(m.panel.result.textContent, /Connection lost/);
    assert.deepEqual([m.panel.buttons.save.disabled, m.panel.buttons.back.disabled, m.panel.buttons.reload.disabled, m.panel.state.reviewing], [false, false, false, true]);
    m.panel.onWrite({ rid: saveRid, ok: true, id: "project:CLAUDE.md", hash: "h2" });
    assert.equal(m.panel.state.base, "h1", "the answer to the dropped save is ignored");
    m.panel.buttons.save.click();
    assert.equal(lastSent(m).type, "instructions_write");
    assert.equal(lastSent(m).base, "h1");
  }],
  ["a connection lost mid-read or mid-list shows a note and Reload retries; with nothing in flight it changes nothing", async function (m) {
    openWithFiles(m);
    m.panel.connectionLost();
    assert.match(m.panel.status.textContent, /Connection lost/);
    assert.equal(m.panel.status.classList.contains("ps-save-status-error"), true);
    assert.equal(m.panel.buttons.reload.disabled, false);
    m.panel.buttons.reload.click();
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    assert.equal(m.panel.editor.value, "a\n");
    m.panel.connectionLost();
    assert.equal(m.panel.status.textContent, "");
    m.panel.open();
    m.panel.connectionLost();
    assert.match(m.panel.status.textContent, /Connection lost/);
    m.panel.open();
    assert.equal(m.panel.state.pending.kind, "list");
  }],
  ["a list refresh that drops the open file, with a draft and the discard declined, leaves the editor and list usable", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "draft\n";
    m.confirmAnswer = false;
    var before = m.sent.length;
    m.panel.open();
    m.panel.onList({ ok: true, files: [FILES[1]] });
    assert.equal(m.confirms.length, 1);
    assert.equal(m.sent.length, before + 1, "only the list was requested");
    assert.deepEqual([m.panel.state.pending, m.panel.state.selected, m.panel.editor.value], [null, "project:CLAUDE.md", "draft\n"]);
    assert.deepEqual([m.panel.editor.disabled, m.panel.buttons.review.disabled, m.panel.buttons.reload.disabled, m.panel.list.children[0].disabled], [false, false, false, false]);
  }],
  ["opening the panel again keeps the file and the edits already in the editor", async function (m) {
    openWithFiles(m);
    m.panel.onRead({ ok: true, id: "project:CLAUDE.md", exists: true, content: "a\n", hash: "h1", writable: true });
    m.panel.editor.value = "draft\n";
    var before = m.sent.length;
    openWithFiles(m);
    assert.equal(m.sent.length, before + 1, "only the list is requested");
    assert.deepEqual([m.panel.editor.value, m.panel.state.pending], ["draft\n", null]);
  }],
];

ROWS.forEach(function (row) {
  test("instructions panel: " + row[0], async function () {
    await row[1](await mount());
  });
});

// --- The line diff ---------------------------------------------------------

var DIFF_ROWS = [
  // [name, before, after, expected "op text" lines]
  ["identical texts", "a\nb\n", "a\nb\n", ["same a", "same b"]],
  ["a changed line", "a\nb\nc\n", "a\nX\nc\n", ["same a", "del b", "add X", "same c"]],
  ["lines added at the end", "a\n", "a\nb\nc\n", ["same a", "add b", "add c"]],
  ["lines removed from the start", "a\nb\nc\n", "c\n", ["del a", "del b", "same c"]],
  ["a new file", "", "x\n", ["add x"]],
  ["an emptied file", "x\n", "", ["del x"]],
  ["only the ending changed", "a", "a\n", ["same a", "note Only the ending of the file changed"]],
  ["an interleaved change", "a\nb\nc\nd\n", "a\nc\nX\nd\n", ["same a", "del b", "same c", "add X", "same d"]],
];

DIFF_ROWS.forEach(function (row) {
  test("instructions diff: " + row[0], async function () {
    var diff = await load("instructions-diff.js");
    var ops = diff.diffLines(row[1], row[2]);
    assert.deepEqual(ops.map(function (o) { return o.op + " " + o.text; }), row[3]);
    assert.equal(diff.hasChanges(ops), row[1] !== row[2]);
  });
});

test("instructions diff: long unchanged runs collapse to a count around each change", async function () {
  var diff = await load("instructions-diff.js");
  var lines = [];
  for (var i = 0; i < 20; i++) lines.push("line" + i);
  var after = lines.slice();
  after[10] = "changed";
  var out = diff.collapseContext(diff.diffLines(lines.join("\n") + "\n", after.join("\n") + "\n"), 2);
  assert.deepEqual(out.map(function (o) { return o.op === "skip" ? "skip " + o.count : o.op + " " + o.text; }), [
    "skip 8", "same line8", "same line9", "del line10", "add changed", "same line11", "same line12", "skip 7",
  ]);
});

test("instructions diff: a very large middle is shown as one block removed and added, not computed", async function () {
  var diff = await load("instructions-diff.js");
  var a = []; var b = [];
  for (var i = 0; i < 700; i++) { a.push("a" + i); b.push("b" + i); }
  var ops = diff.diffLines(a.join("\n"), b.join("\n"));
  assert.equal(ops.filter(function (o) { return o.op === "del"; }).length, 700);
  assert.equal(ops.filter(function (o) { return o.op === "add"; }).length, 700);
});
