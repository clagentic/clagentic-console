"use strict";
// The three ways the sidebar starts a session, driven through the page's own
// modules: what each sends, and that the actions draw no text field.

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");
var html = require("./helpers/html-dom");

var AGENT = "helper";

var ROWS = [
  { way: "New Session", pick: "New Session", sent: [{ type: "new_session" }] },
  { way: "the quick start of the preferred agent", pick: AGENT, sent: [{ type: "new_session", agentName: AGENT, agentKind: "agent", agentPluginName: null }] },
  { way: "Agent Chat", pick: "Agent Chat", sent: [{ type: "list_agents" }, { type: "new_session", agentName: AGENT }] },
];

test("a session started from the sidebar is sent plain, and the actions draw no field", async function () {
  dom.setupGlobals();
  var byId = {};
  global.document.createElement = function (tag) { return new html.HtmlElement(tag); };
  global.document.getElementById = function (id) {
    if (id !== "session-list") return null;
    return byId[id] || (byId[id] = new html.HtmlElement("div"));
  };
  global.document.querySelectorAll = function () { return []; };
  global.document.removeEventListener = function () {};
  // The agent picker opens as an overlay, which takes a history entry.
  global.history = { state: null, pushState: function () {}, replaceState: function () {}, back: function () {} };

  var sidebar = await import(dom.moduleUrl("sidebar-sessions.js"));
  var picker = await import(dom.moduleUrl("agent-picker.js"));
  var projects = await import(dom.moduleUrl("app-projects.js"));
  var registry = await import(dom.moduleUrl("vendor-registry.js"));
  var storeMod = await import(dom.moduleUrl("store.js"));
  var wsRef = await import(dom.moduleUrl("ws-ref.js"));

  storeMod.createStore({ connected: true, currentSlug: "p", cachedAllUsers: [] });
  registry.applyVendorRegistry({ vendors: [{ id: "a", displayName: "A", capabilities: { agentInjection: true } }] });
  storeMod.store.set({ currentVendor: "a" });
  projects.setCachedProjects([{ slug: "p", preferredAgent: { name: AGENT, kind: "agent" } }]);
  var sent = [];
  wsRef.setWs({ readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } });
  picker.initAgentPicker();
  sidebar.renderSessionList([]);

  var actions = byId["session-list"].querySelector(".session-top-actions");
  assert.equal(actions.querySelectorAll("input, textarea").length, 0, "no field among the actions");

  ROWS.forEach(function (row) {
    sent.length = 0;
    var button = actions.querySelectorAll("button").filter(function (b) { return b.textContent === row.pick; })[0];
    assert.ok(button, row.way);
    button.click();
    if (row.pick === "Agent Chat") {
      picker.handleAgentsList({ agents: [{ name: AGENT }], favorites: [{ name: AGENT }] });
      global.document.body.querySelector(".agent-picker-item").click();
    }
    assert.deepEqual(sent, row.sent, row.way);
  });
});
