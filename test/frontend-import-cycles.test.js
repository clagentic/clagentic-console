// Maps the static import graph of lib/public/modules and records the
// two-module cycles that remain (A imports B and B imports A). The list is an
// exact match: a new cycle fails this test, and a cycle that has been broken
// fails it too until it is removed from RECORDED_TWO_MODULE_CYCLES, so the
// list only ever shrinks.
//
// Static parsing only (no dependency, no DOM): `import ... from`,
// `export ... from` and side-effect `import "x"` with a relative specifier.
// Dynamic import() is not an edge here; it does not run at load.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var MODULES_DIR = path.join(__dirname, "..", "lib", "public", "modules");

var RECORDED_TWO_MODULE_CYCLES = [
  "app-connection.js <-> app-messages.js",
  "app-dm.js <-> app-home-hub.js",
  "app-dm.js <-> app-projects.js",
  "app-dm.js <-> sidebar-mobile.js",
  "app-header.js <-> app-messages.js",
  "app-home-hub.js <-> app-projects.js",
  "app-home-hub.js <-> sidebar-projects.js",
  "app-misc.js <-> mcp-ui.js",
  "app-projects.js <-> sidebar-projects.js",
  "filebrowser-history.js <-> filebrowser.js",
  "filebrowser.js <-> sidebar.js",
  "filebrowser.js <-> terminal.js",
  "sidebar-mobile.js <-> sidebar-sessions.js",
  "sidebar-mobile.js <-> sidebar.js",
  "terminal.js <-> theme.js",
];

var FROM_RE = /^(?:import|export)\s[^;'"]*?\sfrom\s*['"]([^'"]+)['"]/gm;
var SIDE_EFFECT_RE = /^import\s*['"]([^'"]+)['"]/gm;

function relativeImports(source) {
  var specs = [];
  [FROM_RE, SIDE_EFFECT_RE].forEach(function (re) {
    re.lastIndex = 0;
    var m;
    while ((m = re.exec(source))) {
      if (m[1].charAt(0) === ".") specs.push(m[1]);
    }
  });
  return specs;
}

// name -> sorted list of module names it imports, within `dir`.
function buildGraph(dir) {
  var names = fs.readdirSync(dir).filter(function (f) { return /\.js$/.test(f); });
  var known = new Set(names);
  var graph = {};
  names.forEach(function (name) {
    var source = fs.readFileSync(path.join(dir, name), "utf8");
    var targets = new Set();
    relativeImports(source).forEach(function (spec) {
      var target = path.basename(path.resolve(dir, spec));
      if (known.has(target) && target !== name) targets.add(target);
    });
    graph[name] = Array.from(targets).sort();
  });
  return graph;
}

// "a.js <-> b.js" for every pair that imports each other, sorted.
function twoModuleCycles(graph) {
  var found = [];
  Object.keys(graph).forEach(function (a) {
    graph[a].forEach(function (b) {
      if (a < b && graph[b] && graph[b].indexOf(a) !== -1) found.push(a + " <-> " + b);
    });
  });
  return found.sort();
}

function compareToRecorded(found, recorded) {
  return {
    added: found.filter(function (c) { return recorded.indexOf(c) === -1; }),
    removed: recorded.filter(function (c) { return found.indexOf(c) === -1; }),
  };
}

var COMPARE_ROWS = [
  { name: "same list passes", graph: { "a.js": ["b.js"], "b.js": ["a.js"] }, recorded: ["a.js <-> b.js"], added: [], removed: [] },
  { name: "an added cycle is reported", graph: { "a.js": ["b.js"], "b.js": ["a.js"] }, recorded: [], added: ["a.js <-> b.js"], removed: [] },
  { name: "a broken cycle asks the list to shrink", graph: { "a.js": ["b.js"], "b.js": [] }, recorded: ["a.js <-> b.js"], added: [], removed: ["a.js <-> b.js"] },
  { name: "a one-way import is no cycle", graph: { "a.js": ["b.js"], "b.js": [] }, recorded: [], added: [], removed: [] },
];

COMPARE_ROWS.forEach(function (row) {
  test("cycle comparison: " + row.name, function () {
    assert.deepEqual(compareToRecorded(twoModuleCycles(row.graph), row.recorded), { added: row.added, removed: row.removed });
  });
});

test("lib/public/modules two-module import cycles equal the recorded list", function () {
  var result = compareToRecorded(twoModuleCycles(buildGraph(MODULES_DIR)), RECORDED_TWO_MODULE_CYCLES);
  assert.deepEqual(result.added, [], "new two-module import cycle(s); break them with a callback passed down or a store/registry hook");
  assert.deepEqual(result.removed, [], "cycle(s) no longer present; remove them from RECORDED_TWO_MODULE_CYCLES");
});

test("the five lr-d1e3 part 2 pairs are no longer cycles", function () {
  var found = twoModuleCycles(buildGraph(MODULES_DIR));
  [
    "markdown.js <-> theme.js",
    "app-messages.js <-> filebrowser.js",
    "app-messages.js <-> server-settings.js",
    "sidebar-sessions.js <-> sidebar.js",
    "sidebar-projects.js <-> sidebar.js",
  ].forEach(function (pair) {
    assert.ok(found.indexOf(pair) === -1, pair + " is a cycle again");
  });
});
