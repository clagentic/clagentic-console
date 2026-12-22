"use strict";
// A mermaid diagram rendered at load is drawn with the user's resolved theme,
// not the dark default theme.js holds until initTheme runs, and with HTML labels
// off and locked, since the sanitiser drops HTML inside the SVG. Real markdown.js and
// theme.js over the shared fake page; only the vendored mermaid global is a stub.

var test = require("node:test");
var assert = require("node:assert/strict");

var dom = require("./fake-dom-prompt-cards");

// Each row: name, stored mode, then the mode chosen after load (if any) before
// the diagram is rendered.
var ROWS = [
  ["light preference resolving after markdown.js loaded", "light"],
  ["theme changed to dark after load", "light", "dark"],
];

// What mermaid itself keeps a diagram from setting.
var MERMAID_SECURE = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges"];

ROWS.forEach(function (row) {
  var drawn = row[2] || row[1];
  test("mermaid: " + row[0] + " renders with the " + drawn + "-derived variables", async function (t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    dom.setupGlobals();
    document.documentElement = new dom.FakeElement("html");
    global.localStorage.setItem("clagentic-mode", row[1]);
    global.fetch = function () { return Promise.resolve({ ok: false, json: function () { return Promise.resolve(null); } }); };

    var calls = [];
    global.mermaid = {
      mermaidAPI: { defaultConfig: { secure: MERMAID_SECURE.slice() } },
      initialize: function (cfg) { calls.push({ type: "init", cfg: cfg, vars: cfg.themeVariables }); },
      render: function () { calls.push({ type: "render" }); return Promise.resolve({ svg: "<svg></svg>" }); },
    };

    // The page's order: markdown.js loads first, initTheme runs afterwards.
    var storeMod = await import(dom.moduleUrl("store.js"));
    storeMod.createStore({ connected: true });
    var markdown = await import(dom.moduleUrl("markdown.js"));
    var theme = await import(dom.moduleUrl("theme.js"));
    theme.initTheme();
    assert.equal(theme.getThemeId(), "clagentic-" + row[1]);
    if (row[2]) theme.setThemeMode(row[2]);
    assert.equal(theme.getThemeId(), "clagentic-" + drawn);

    var holder = new dom.FakeElement("div");
    var pre = new dom.FakeElement("pre");
    var code = new dom.FakeElement("code");
    code.className = "language-mermaid";
    code.textContent = "graph TD; A-->B";
    code.parentElement = pre;
    pre.appendChild(code);
    holder.appendChild(pre);
    markdown.renderMermaidBlocks(holder);

    var at = calls.map(function (c) { return c.type; }).indexOf("render");
    assert.notEqual(at, -1, "the diagram was rendered");
    var inEffect = calls.slice(0, at).filter(function (c) { return c.type === "init"; }).pop();
    assert.ok(inEffect, "mermaid was initialised before the render");
    assert.deepEqual(inEffect.vars, theme.getMermaidThemeVars(), "with the resolved theme's variables");
    calls.filter(function (c) { return c.type === "init"; }).forEach(function (c) {
      assert.equal(c.cfg.htmlLabels, false, "HTML labels are off");
      assert.equal(c.cfg.flowchart && c.cfg.flowchart.htmlLabels, false, "and off for flowcharts");
      MERMAID_SECURE.concat("htmlLabels").forEach(function (key) {
        assert.ok((c.cfg.secure || []).includes(key), "a diagram cannot set " + key);
      });
    });
  });
});
