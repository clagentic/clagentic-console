"use strict";
// The page's side of the optional agent features: the "Agent features" card of
// the two Settings, Model pages, and the agent's sentence on the approval card.

var test = require("node:test");
var assert = require("node:assert/strict");
var { JSDOM } = require("jsdom");

var FEATURES = [
  { id: "artifacts", label: "claude.ai artifacts", description: "What it is.", defaultOn: true },
  { id: "second", label: "Second", description: "One more.", defaultOn: false },
];

async function page() {
  var dom = new JSDOM('<div class="settings-card" id="ss-agent-features"></div><div class="settings-card" id="ps-agent-features"></div>');
  global.window = dom.window;
  global.document = dom.window.document;
  global.localStorage = { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} };
  global.requestAnimationFrame = function () { return 0; };
  global.lucide = { createIcons: function () {} };
  global.marked = { use: function () {}, parse: function (s) { return s; }, setOptions: function () {} };
  global.mermaid = { initialize: function () {}, render: function () { return Promise.resolve({ svg: "" }); } };
  var store = await import("../lib/public/modules/store.js");
  var settings = await import("../lib/public/modules/agent-features-settings.js");
  var card = await import("../lib/public/modules/prompt-kinds/permission.js");
  return { doc: dom.window.document, store: store.store, settings: settings, card: card.default };
}

// Per row of a card: its buttons' words, the pressed one marked with "*".
function rows(doc, prefix) {
  return Array.from(doc.querySelectorAll("#" + prefix + "-agent-features .agent-feature")).map(function (row) {
    return Array.from(row.querySelectorAll("button")).map(function (b) {
      return (b.getAttribute("aria-pressed") === "true" ? "*" : "") + b.textContent;
    }).join(" | ");
  });
}

test("Settings shows each declared feature, what holds, and what is saved on every open page", async function () {
  var p = await page();
  var sent = [];
  function send(type, data) { sent.push(Object.assign({ type: type }, data)); }
  p.store.set({ vendorRegistry: [{ id: "claude", optionalFeatures: [] }], savedDefaults: { server: {}, project: {} } });
  p.settings.renderAgentFeatures("ss", "server", send);
  p.settings.renderAgentFeatures("ps", "project", send);
  assert.equal(p.doc.getElementById("ss-agent-features").textContent, "", "no feature, no heading");
  assert.equal(p.doc.getElementById("ps-agent-features").style.display, "none");

  p.store.set({ vendorRegistry: [{ id: "claude", optionalFeatures: FEATURES }, { id: "codex", optionalFeatures: [] }] });
  assert.deepEqual(rows(p.doc, "ss"), ["*On | Off", "On | *Off"]);
  assert.deepEqual(rows(p.doc, "ps"), ["*As the server (on) | On | Off", "*As the server (off) | On | Off"]);

  var button = p.doc.querySelectorAll("#ps-agent-features button")[2];
  button.focus();
  button.click();
  assert.deepEqual(sent, [{ type: "set_project_default_agent_feature", agent: "claude", feature: "artifacts", value: false }]);
  assert.equal(rows(p.doc, "ps")[0], "*As the server (on) | On | Off", "nothing is marked before the server says so");

  p.store.set({ savedDefaults: { server: { agentFeatures: { claude: { artifacts: false } } }, project: { agentFeatures: { claude: { artifacts: false } } } } });
  assert.deepEqual(rows(p.doc, "ss"), ["On | *Off", "On | *Off"]);
  assert.equal(rows(p.doc, "ps")[0], "As the server (off) | On | *Off");
  assert.equal(p.doc.activeElement.textContent, "Off", "a redraw keeps the keyboard's place");
});

test("the approval card shows the agent's sentence as the agent's words, cut to a length", async function () {
  var p = await page();
  var host = { vendorIdentity: function () { return { name: "Agent", avatar: "" }; }, respond: function () {} };
  var bash = { command: "make", description: "Build it" };
  var cases = [
    { name: "an ask with a sentence", tool: "Artifact", input: { action: "publish" }, description: "Publish <b>report</b>", want: ["Agent's description: Publish <b>report</b>"] },
    { name: "without one", tool: "Artifact", input: { action: "publish" }, want: [] },
    { name: "a long one", tool: "Artifact", input: {}, description: "x".repeat(400), want: ["Agent's description: " + "x".repeat(200) + "..."] },
    { name: "the bare name of the file", tool: "Write", input: { file_path: "/work/out.txt" }, description: "out.txt", want: [] },
    { name: "a Bash call whose own is the same", tool: "Bash", input: bash, description: "Build it", want: ["Agent's description: Build it"] },
  ];
  cases.forEach(function (row) {
    var el = p.card.draw({ toolName: row.tool, toolInput: row.input, description: row.description }, "r", host);
    var said = Array.from(el.querySelectorAll(".perm-description")).map(function (n) { return n.textContent; });
    assert.deepEqual(said, row.want, row.name);
    assert.equal(el.querySelector("b"), null, row.name + ": text, never markup");
    assert.match(el.querySelector(".perm-details pre").textContent, /\{/, row.name + ": the input stays under Details");
  });
});
