// Item-drop rules of the project icon strip, driven through the real handlers
// in sidebar-projects-dnd.js with a minimal fake DOM and a captured websocket.

var test = require("node:test");
var assert = require("node:assert/strict");

function fakeEl(slug) {
  var classes = new Set();
  var handlers = {};
  return {
    dataset: { slug: slug },
    classList: {
      add: function (c) { classes.add(c); },
      remove: function () { for (var i = 0; i < arguments.length; i++) classes.delete(arguments[i]); },
      contains: function (c) { return classes.has(c); }
    },
    handlers: handlers,
    setAttribute: function () {},
    addEventListener: function (type, fn) { handlers[type] = fn; },
    getBoundingClientRect: function () { return { top: 0, height: 40 }; },
    contains: function () { return false; },
    textContent: slug
  };
}

function dragEvent(clientY) {
  return {
    clientY: clientY,
    preventDefault: function () {},
    stopPropagation: function () {},
    dataTransfer: { setData: function () {}, setDragImage: function () {} }
  };
}

async function setup(projects) {
  var items = projects.map(function (p) { return fakeEl(p.slug); });
  var sent = [];
  var container = { querySelectorAll: function () { return items; } };
  global.document = {
    getElementById: function (id) { return id === "icon-strip-projects" ? container : null; },
    querySelectorAll: function () { return []; },
    createElement: function () { return { style: {}, remove: function () {} }; },
    body: { appendChild: function () {} }
  };
  global.window = { addEventListener: function () {}, removeEventListener: function () {} };
  global.lucide = { createIcons: function () {} };

  var dnd = await import("../lib/public/modules/sidebar-projects-dnd.js");
  var storeMod = await import("../lib/public/modules/store.js");
  var wsRef = await import("../lib/public/modules/ws-ref.js");
  storeMod.store.set({ connected: true });
  wsRef.setWs({ send: function (s) { sent.push(JSON.parse(s)); } });
  dnd.configureSidebarDnd({
    getProjects: function () { return projects; },
    newFolderName: function () { return "New"; },
    renameFolder: function () {}
  });
  var bySlug = {};
  projects.forEach(function (p, i) {
    dnd.setupDragHandlers(items[i], p.slug);
    bySlug[p.slug] = items[i];
  });
  return { dnd: dnd, items: bySlug, sent: sent };
}

var PROJECTS = [
  { slug: "a1", folderName: "A" },
  { slug: "a2", folderName: "A" },
  { slug: "b1", folderName: "B" },
  { slug: "u1", folderName: null }
];

var ROWS = [
  {
    name: "AC1: a folder dropped onto its own member item changes nothing",
    folderDrag: "A", target: "a2", y: 30, expect: []
  },
  {
    name: "AC2: an item from folder A dropped beside folder B's item joins B",
    drag: "a1", target: "b1", y: 30,
    expect: [
      { type: "set_project_folder", slug: "a1", folderName: "B" },
      { type: "reorder_projects", slugs: ["a2", "b1", "a1", "u1"] }
    ]
  },
  {
    name: "AC3: an item dropped beside an unfoldered item leaves its folder",
    drag: "a1", target: "u1", y: 30,
    expect: [
      { type: "set_project_folder", slug: "a1", folderName: null },
      { type: "reorder_projects", slugs: ["a2", "b1", "u1", "a1"] }
    ]
  },
  {
    name: "an unfoldered item dropped beside a folder item joins that folder",
    drag: "u1", target: "b1", y: 30,
    expect: [
      { type: "set_project_folder", slug: "u1", folderName: "B" },
      { type: "reorder_projects", slugs: ["a1", "a2", "b1", "u1"] }
    ]
  }
];

ROWS.forEach(function (row) {
  test("sidebar-projects-dnd.js drop: " + row.name, async function () {
    var ctx = await setup(PROJECTS);
    var source = row.folderDrag ? fakeEl("header") : ctx.items[row.drag];
    if (row.folderDrag) {
      ctx.dnd.setupFolderDragHandlers(source, fakeEl("folder"), row.folderDrag);
    }
    source.handlers.dragstart(dragEvent(0));
    try {
      ctx.items[row.target].handlers.drop(dragEvent(row.y));
      assert.deepEqual(ctx.sent, row.expect);
    } finally {
      // module state must not leak into the next row
      source.handlers.dragend();
    }
  });
});
