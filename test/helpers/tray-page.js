"use strict";
// Test helper, not a test file: one browser tab of the Activity tray over the
// hand-built DOM. The real modules run (the tray, the prompt banners, the
// diagnostics panel, the shared list panel and the overlay registry); the page's
// buttons, the #info-panels column, the toast stack and the socket (a list of the
// frames it was sent) are fakes, and the registry's document listeners are fired
// by hand.

var dom = require("../fake-dom-prompt-cards");
var htmlDom = require("./html-dom");

var HtmlElement = htmlDom.HtmlElement;

async function page(t) {
  // A test may open more than one page: each starts from fresh timers.
  t.mock.timers.reset();
  await dom.setupToolsEnv(t);
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  global.document.createElement = function (tag) { return new HtmlElement(tag); };
  var registry = await import(dom.moduleUrl("overlay-registry.js"));
  registry.closeOpenMenu();
  var listeners = {};
  global.document.addEventListener = function (type, fn) { (listeners[type] = listeners[type] || []).push(fn); };
  var find = function (node, id) {
    return node.id === id ? node : node._children.reduce(function (hit, c) { return hit || find(c, id); }, null);
  };
  global.document.getElementById = function (id) { return find(global.document.body, id); };
  function mount(tag, id, cls) {
    var el = new HtmlElement(tag);
    el.id = id;
    if (cls) el.className = cls;
    global.document.body.appendChild(el);
    return el;
  }
  var p = {
    registry: registry,
    host: mount("div", "info-panels"),
    stack: mount("div", "overlay-stack", "overlay-stack"),
    activityBtn: mount("button", "activity-btn"),
    diagBtn: mount("button", "diagnostics-panel-btn"),
    sent: [],
    focused: [],
  };
  p.countEl = mount("span", "activity-count", "activity-count hidden");
  p.dotEl = mount("span", "activity-dot", "activity-dot hidden");
  mount("span", "diagnostics-panel-badge", "hidden");
  [p.activityBtn, p.diagBtn].forEach(function (btn) { btn.focus = function () { p.focused.push(btn); }; });
  p.store = (await import(dom.moduleUrl("store.js"))).store;
  p.store.set({ currentSlug: "proj-a", activeSessionId: 1 });
  var wsRef = await import(dom.moduleUrl("ws-ref.js"));
  var socket = { readyState: 1, send: function (raw) { p.sent.push(JSON.parse(raw)); } };
  wsRef.setWs(socket);
  p.setConnected = function (up) { socket.readyState = up ? 1 : 3; };
  p.feed = await import(dom.moduleUrl("activity-feed-store.js"));
  p.feed.handleActivitySnapshot({ at: 1, items: [] });
  p.tray = await import(dom.moduleUrl("activity-tray.js"));
  p.notif = await import(dom.moduleUrl("app-notifications.js"));
  p.diagnostics = await import(dom.moduleUrl("diagnostics.js"));
  p.offer = await import(dom.moduleUrl("build-offer.js"));
  p.offer.clearBuildConfirm();
  p.tray.initActivityTray();
  p.notif.initAppNotifications();
  p.diagnostics.initDiagnostics();
  p.trayPanel = global.document.getElementById("activity-tray");
  p.diagPanel = global.document.getElementById("diagnostics-panel");
  // The diagnostics module is shared by every page of this process.
  p.diagPanel.querySelector(".list-panel-clear-all").click();
  p.sent.length = 0;
  p.escape = function () { (listeners.keydown || []).forEach(function (fn) { fn({ key: "Escape" }); }); };
  p.clickAt = function (target) { (listeners.click || []).forEach(function (fn) { fn({ target: target }); }); };
  p.rows = function (panel) { return panel.querySelectorAll(".list-panel-row"); };
  p.isOpen = function (panel) { return registry.isMenuOpen(panel); };
  // The server's messages: the whole feed, then items arriving, leaving or changing.
  p.snapshot = function (items, at) { p.feed.handleActivitySnapshot({ at: at || 5000, items: items }); };
  p.arrive = function (item) { p.feed.handleActivityChanged({ upserts: [item], removed: [] }); };
  p.leave = function (id) { p.feed.handleActivityChanged({ upserts: [], removed: [id] }); };
  return p;
}

module.exports = { page: page };
