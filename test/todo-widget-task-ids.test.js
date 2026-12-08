"use strict";
// TaskCreate ids stay unique after a deletion, and the id counter follows the
// widget's save, restore and reset. Rows drive the real handlers; only the
// browser globals the widget touches are faked.

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var { pathToFileURL } = require("url");

var PUBLIC = path.join(__dirname, "..", "lib", "public");

// The widget re-renders into whichever element it holds (a restore swaps it),
// so the last html written is what is on screen.
var lastHtml = "";

function fakeElement() {
  return {
    className: "",
    set innerHTML(v) { lastHtml = v; },
    get innerHTML() { return lastHtml; },
    classList: { add: function () {}, remove: function () {}, toggle: function () {}, contains: function () { return false; } },
    addEventListener: function () {},
    remove: function () {},
  };
}

async function loadWidget() {
  var shown = [];
  global.document = {
    createElement: fakeElement,
    getElementById: function () { return null; },
  };
  global.lucide = { createIcons: function () {} };
  global.requestAnimationFrame = function () { return 0; };
  global.cancelAnimationFrame = function () {};
  var mod = await import(pathToFileURL(path.join(PUBLIC, "modules", "todo-widget.js")).href);
  mod.initTodoWidget({ addToMessages: function (el) { shown.push(el); }, scrollToBottom: function () {} });
  mod.resetTodoState();
  return { mod: mod, shown: shown };
}

// Rendered rows as "subject:status", in list order.
function rows(w) {
  var html = lastHtml;
  var out = [];
  var re = /todo-item (pending|in-progress|completed)">.*?todo-item-text">([^<]*)</g;
  var m;
  while ((m = re.exec(html))) out.push(m[2] + ":" + m[1]);
  return out;
}

var TABLE = [
  {
    name: "a task created after a deletion gets its own id and only it changes",
    run: function (m) {
      m.handleTaskCreate({ subject: "A" });
      m.handleTaskCreate({ subject: "B" });
      m.handleTaskUpdate({ taskId: "1", status: "deleted" });
      m.handleTaskCreate({ subject: "C" });
      m.handleTaskUpdate({ taskId: "3", status: "completed" });
    },
    expect: ["B:pending", "C:completed"],
  },
  {
    name: "ids stay unique after a restore",
    run: function (m) {
      m.handleTaskCreate({ subject: "A" });
      m.handleTaskCreate({ subject: "B" });
      var saved = m.saveTodoState();
      m.resetTodoState();
      m.handleTaskCreate({ subject: "X" });
      m.restoreTodoState(saved);
      m.handleTaskCreate({ subject: "Y" });
      m.handleTaskUpdate({ taskId: "3", status: "completed" });
    },
    expect: ["X:pending", "Y:completed"],
  },
  {
    name: "ids restart from the initial value after a reset",
    run: function (m) {
      m.handleTaskCreate({ subject: "A" });
      m.handleTaskCreate({ subject: "B" });
      m.resetTodoState();
      m.handleTaskCreate({ subject: "C" });
      m.handleTaskUpdate({ taskId: "1", status: "completed" });
    },
    expect: ["C:completed"],
  },
];

TABLE.forEach(function (row) {
  test(row.name, async function () {
    var w = await loadWidget();
    row.run(w.mod);
    assert.deepEqual(rows(w), row.expect);
  });
});
