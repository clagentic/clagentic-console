// What the page shows of values it did not make itself: the page's real modules
// on the page's real markup, in a real DOM.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");
var values = require("./helpers/outside-values");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
var dom = new JSDOM(fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8"), { url: "https://console.example.test/" });
var win = dom.window;
var doc = win.document;
var copied = [];

function installPage() {
  global.window = win;
  global.document = doc;
  var globals = {
    navigator: { userAgent: "test", language: "en-US", clipboard: { writeText: function (t) { copied.push(t); return Promise.resolve(); } } },
    localStorage: win.localStorage,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    history: win.history,
    location: win.location,
    fetch: function () { return Promise.reject(new Error("no network in this test")); },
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

test.before(installPage);

test("home page: an upcoming schedule shows a hex colour or none", async function () {
  var hub = await load("app-home-hub.js");
  var rows = Object.keys(values.NOT_COLORS).map(function (name) {
    return { name: name, color: values.NOT_COLORS[name], style: null };
  }).concat([{ name: "a colour of the form", color: "#ff5555", style: "background:#ff5555" }]);
  for (var row of rows) {
    hub.handleHubSchedules({ schedules: [{ name: row.name, color: row.color, enabled: true, nextRunAt: Date.now() + 3600000 }] });
    hub.renderHomeHub([]);
    var list = doc.getElementById("hub-upcoming-list");
    assert.equal(list.querySelectorAll("*").length, 5, row.name + ": the item and its four parts");
    var dot = list.querySelector(".hub-upcoming-dot");
    assert.equal(dot.getAttribute("style"), row.style, row.name);
    assert.equal(dot.attributes.length, row.style ? 2 : 1, row.name);
    assert.equal(list.querySelector(".hub-upcoming-name").textContent, row.name);
  }
});

test("schedule form: a record shows its hex colour, or the colour of a new schedule", async function () {
  var form = await load("scheduler-config.js");
  var popover = doc.getElementById("schedule-create-popover");
  form.initSchedulerConfig({
    getCreatePopover: function () { return popover; },
    getRecords: function () { return []; },
    getContentEl: function () { return doc.body; },
    esc: String,
    pad: function (n) { return n < 10 ? "0" + n : String(n); },
    detectInterval: function () { return "none"; },
    send: function () {},
    getDragState: function () { return {}; },
    clearDragState: function () {},
    getContentCalEl: function () { return doc.body; },
  });
  var dot = doc.getElementById("sched-create-color-dot");
  var rows = Object.keys(values.NOT_COLORS).map(function (name) {
    return { name: name, color: values.NOT_COLORS[name], shown: "rgb(255, 184, 108)" };
  }).concat([{ name: "a colour of the form", color: "#ff5555", shown: "rgb(255, 85, 85)" }]);
  for (var row of rows) {
    form.openCreateModalWithRecord({ id: "loop_1", name: row.name, color: row.color }, null);
    assert.equal(dot.style.background, row.shown, row.name);
    form.closeCreateModal();
  }
});

test("browser setup steps: the command shown is the command copied", async function () {
  var mcp = await load("mcp-ui.js");
  // The button is made by the tool palette, which this test does not load.
  var button = doc.body.appendChild(doc.createElement("button"));
  button.id = "mcp-btn";
  mcp.initMcp();
  var rows = [
    { name: "no extension id is known", id: null, shown: "npx clay-mcp-bridge install <extension-id>" },
    { name: "an extension id", id: "abcdefghijklmnopabcdefghijklmnop", shown: "npx clay-mcp-bridge install abcdefghijklmnopabcdefghijklmnop" },
  ];
  mcp.handleMcpServersState({ servers: [], hostConnected: false });
  doc.getElementById("mcp-btn").click();
  for (var row of rows) {
    mcp.handleMcpServersState({ servers: [], hostConnected: false, extensionId: row.id });
    var command = doc.querySelector(".mcp-install-cmd");
    assert.equal(command.textContent, row.shown, row.name);
    assert.equal(command.children.length, 0, row.name);
    doc.querySelector(".mcp-install-copy-btn").click();
    assert.equal(copied[copied.length - 1], row.shown, row.name);
  }
});

// The MCP Servers panel: a host server's row says which server each agent gets.
test("MCP servers panel: a row says which server each agent gets", async function () {
  var mcp = await load("mcp-ui.js");
  if (!doc.getElementById("mcp-btn")) {
    var button = doc.body.appendChild(doc.createElement("button"));
    button.id = "mcp-btn";
    mcp.initMcp();
  }
  var host = function (name, over) {
    return Object.assign({ name: name, source: "local", toolCount: 1, extensionEnabled: true, projectEnabled: true }, over || {});
  };
  var rows = [
    { name: "both servers, the host's runs", server: host("s", { browserServerLeftOut: true }),
      text: /console host's server serves Claude and Codex.*browser's server.*not used/ },
    { name: "both, the host's not started", server: host("s", { browserServerLeftOut: true, hostDown: "not started" }),
      text: /Claude uses your browser's server.*not started.*Codex uses the console host's server/ },
    { name: "no browser server, the host's not started", server: host("s", { hostDown: "not started" }),
      text: /console host's server is not started, so Claude does not get it/ },
    { name: "both, switched off", server: host("s", { browserServerLeftOut: true, projectEnabled: false }), text: /off for both/ },
  ];
  mcp.handleMcpServersState({ servers: [rows[0].server], hostConnected: false });
  doc.getElementById("mcp-btn").click();
  for (var row of rows) {
    for (var on of [true, false]) {
      var server = Object.assign({}, row.server, row.name === "both, switched off" ? {} : { projectEnabled: on });
      // With no server switched on the console's note names it, as for a
      // project that has used Codex.
      mcp.handleMcpServersState({ servers: [server], hostConnected: false, codexUnswitched: on ? [] : ["s"] });
      var content = doc.getElementById("mcp-content");
      assert.equal(content.querySelectorAll(".mcp-server-row input").length, 1, row.name + ": the switch");
      assert.ok(content.querySelectorAll(".mcp-step").length > 0, row.name + ": the steps below");
      if (on) assert.match(content.querySelector(".mcp-server-meta").textContent, row.text, row.name);
    }
  }
});
