// Pictures of a Markdown file in the file view. The real viewer draws the file
// with the real Markdown parser and cleaning library, and each address it puts
// on a picture is given to the check the console's file route uses.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");
var { resolveProjectPath } = require("../lib/project-file-scope");

var PUBLIC = path.join(__dirname, "..", "lib", "public");

var PICTURES = ["docs/plain.png", "docs/my picture.png", "docs/Übersicht.png", "docs/100%.png",
  "docs/a%20b.png", "docs/q?x.png", "docs/h#x.png", "docs/dark.png", "docs/sub/my picture.png",
  "docs/sub/Übersicht.png", "docs/sub/100%.png", "top.png", "../outside.png"];

// `shows` names the file the console is to find for each picture address of the
// drawn view, in document order. null: the address leads out and is refused.
// A string starting with "=" is an address the page leaves as it is.
var ROWS = [
  { name: "plain name", md: "![x](plain.png)", shows: ["docs/plain.png"] },
  { name: "space, encoded", md: "![x](my%20picture.png)", shows: ["docs/my picture.png"] },
  { name: "space, in angle brackets", md: "![x](<my picture.png>)", shows: ["docs/my picture.png"] },
  { name: "space, as written in HTML", md: '<img src="my picture.png">', shows: ["docs/my picture.png"] },
  { name: "umlaut", md: "![x](Übersicht.png)", shows: ["docs/Übersicht.png"] },
  { name: "percent, encoded", md: "![x](100%25.png)", shows: ["docs/100%.png"] },
  { name: "percent, as written", md: "![x](100%.png)", shows: ["docs/100%.png"] },
  { name: "percent, as written in HTML", md: '<img src="100%.png">', shows: ["docs/100%.png"] },
  { name: "a name that holds %20", md: "![x](a%2520b.png)", shows: ["docs/a%20b.png"] },
  { name: "a question mark, encoded", md: "![x](q%3Fx.png)", shows: ["docs/q?x.png"] },
  { name: "a hash, encoded", md: "![x](h%23x.png)", shows: ["docs/h#x.png"] },
  { name: "below, space", md: "![x](sub/my%20picture.png)", shows: ["docs/sub/my picture.png"] },
  { name: "below, umlaut", md: "![x](./sub/Übersicht.png)", shows: ["docs/sub/Übersicht.png"] },
  { name: "below, percent", md: "![x](sub/100%25.png)", shows: ["docs/sub/100%.png"] },
  { name: "the folder above, in the project", md: "![x](../top.png)", shows: ["top.png"] },
  { name: "out of the project", md: "![x](../../outside.png)", shows: [null] },
  { name: "out of the project, encoded slashes", md: "![x](..%2F..%2Foutside.png)", shows: [null] },
  { name: "a full address", md: "![x](https://example.com/a%20b.png)", shows: ["=https://example.com/a%20b.png"] },
  { name: "a data address", md: "![x](data:image/png;base64,AAAA)", shows: ["=data:image/png;base64,AAAA"] },
  { name: "a source for dark mode", md: '<picture><source srcset="dark.png"><img src="plain.png"></picture>', shows: ["docs/dark.png", "docs/plain.png"] },
  { name: "addresses with densities and widths", md: '<img srcset="my%20picture.png 1x,sub/100%25.png 2x, ../top.png 640w" src="plain.png">',
    shows: ["docs/plain.png", "docs/my picture.png", "docs/sub/100%.png", "top.png"] },
  { name: "full and data addresses in a srcset", md: '<img srcset="https://example.com/a,b.png 1x, data:image/png;base64,AAAA 2x">',
    shows: ["=https://example.com/a,b.png", "=data:image/png;base64,AAAA"] },
];

var root, project, doc, viewer;

test.before(async function () {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-view-picture-")));
  project = path.join(root, "p");
  PICTURES.forEach(function (name) {
    var file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  });
  var win = new JSDOM('<!doctype html><body><div id="file-viewer"><span id="file-viewer-path"></span>' +
    '<button id="file-viewer-copy"></button><button id="file-viewer-render"></button>' +
    '<button id="file-viewer-pdf"></button><div id="file-viewer-body"></div></div></body>',
    { url: "https://console.example/p/demo/" }).window;
  doc = win.document;
  Object.assign(global, {
    window: win, document: doc, localStorage: win.localStorage, DOMPurify: createDOMPurify(win),
    marked: require(path.join(PUBLIC, "marked.min.js")),
    mermaid: { initialize: function () {}, mermaidAPI: { defaultConfig: { secure: [] } } },
    hljs: { highlightElement: function () {} }, lucide: { createIcons: function () {}, icons: {} },
    getComputedStyle: win.getComputedStyle.bind(win), MutationObserver: win.MutationObserver,
    requestAnimationFrame: function () { return 0; },
  });
  viewer = await import(pathToFileURL(path.join(PUBLIC, "modules", "filebrowser-viewer.js")).href);
  viewer.initViewerControls();
});

test.after(function () { fs.rmSync(root, { recursive: true, force: true }); });

// The picture addresses of the drawn view: each src, then each srcset address.
function drawn(md) {
  viewer.showFileContent({ path: "docs/read me.md", content: md });
  doc.getElementById("file-viewer-render").click();
  var out = [];
  doc.querySelectorAll(".file-viewer-markdown img, .file-viewer-markdown source").forEach(function (el) {
    if (el.hasAttribute("src")) out.push(el.getAttribute("src"));
    (el.getAttribute("srcset") || "").split(/,?\s+(?:\d+[wx],?\s*)?/).filter(Boolean).forEach(function (a) { out.push(a); });
  });
  return out;
}

function found(address) {
  if (address.indexOf("api/file?path=") !== 0) return "=" + address;
  var file = resolveProjectPath(project, new URLSearchParams(address.slice("api/file?".length)).get("path"), null);
  return file && path.relative(project, file).split(path.sep).join("/");
}

ROWS.forEach(function (row) {
  test("a picture in the file view: " + row.name, function () {
    assert.deepEqual(drawn(row.md).map(found), row.shows);
  });
});
