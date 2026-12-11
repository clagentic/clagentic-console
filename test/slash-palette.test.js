// The composer slash palette: description and argument hint on a row, an alias
// match suggesting its command, and the agent's own built-ins preferred over
// the console's fallback list.

var test = require("node:test");
var assert = require("node:assert/strict");

var palette;
test.before(async function () {
  palette = await import("../lib/public/modules/slash-palette.js");
});

var REPORTED = [
  { name: "usage", desc: "Show <usage>", type: "builtin", argumentHint: "[range]", aliases: ["cost", "stats"] },
  { name: "plain", desc: "", type: "builtin" },
  { name: "my-skill", desc: "A skill", type: "skill" },
];

test("an alias match suggests the command; a row shows description and hint", function () {
  var hits = palette.matchSlashCommands(REPORTED, "cos");
  assert.deepEqual(hits.map(function (c) { return c.name; }), ["usage"]);
  var html = palette.slashItemHtml(hits[0]);
  assert.match(html, /slash-hint">\[range\]</);
  assert.match(html, /slash-desc">Show &lt;usage&gt;</);
});

test("an entry with no description or hint renders neither text", function () {
  var html = palette.slashItemHtml(REPORTED[1]);
  assert.ok(html.indexOf("slash-hint") === -1);
  assert.match(html, /slash-desc"><\/span>/);
});

test("reported built-ins replace the fallback list; with none, the fallback is offered", function () {
  var fallback = [{ name: "usage", desc: "fallback" }, { name: "vim", desc: "fallback" }];
  assert.deepEqual(palette.paletteCommands(fallback, REPORTED).map(function (c) { return c.name; }),
    ["usage", "plain", "my-skill"]);
  var onlySkills = [REPORTED[2]];
  assert.deepEqual(palette.paletteCommands(fallback, onlySkills).map(function (c) { return c.name; }),
    ["usage", "vim", "my-skill"]);
});
