"use strict";
// Test helper, not a test file: one browser tab of the Activity tray over the
// hand-built DOM. The real modules run (the tray, the prompt banners, the
// diagnostics panel, the shared list panel and the overlay registry). The header
// buttons, the terminal button, the phone's bottom bar and its sheet are the
// real markup of index.html; the #info-panels column, the toast stack and the
// socket (a list of the frames it was sent) are fakes, and the registry's
// document listeners are fired by hand.

var fs = require("fs");
var path = require("path");
var dom = require("../fake-dom-prompt-cards");
var htmlDom = require("./html-dom");
var cssRules = require("../fixtures/css-rules");

var HtmlElement = htmlDom.HtmlElement;

var PUBLIC = path.join(__dirname, "..", "..", "lib", "public");
var HTML = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
var TITLE_CSS = fs.readFileSync(path.join(PUBLIC, "css", "title-bar.css"), "utf8");

// The element a stretch of index.html draws, with the ids the parser left as
// attributes made findable.
function fromMarkup(pattern) {
  var found = pattern.exec(HTML);
  if (!found) throw new Error("index.html has no " + pattern);
  var el = htmlDom.parseHtml(found[0].replace(/<!--[\s\S]*?-->/g, ""))[0];
  (function ids(node) {
    var id = node.getAttribute("id");
    if (id) node.id = id;
    node._children.forEach(ids);
  })(el);
  return el;
}

function button(id) { return fromMarkup(new RegExp('<button[^>]*id="' + id + '".*?</button>')); }

async function page(t) {
  // A test may open more than one page: each starts from fresh timers.
  t.mock.timers.reset();
  await dom.setupToolsEnv(t);
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  global.document.createElement = function (tag) { return new HtmlElement(tag); };
  global.document.documentElement = new HtmlElement("html");
  var registry = await import(dom.moduleUrl("overlay-registry.js"));
  registry.closeOpenMenu();
  var listeners = {};
  // Capture listeners run before the others, whichever was added first.
  global.document.addEventListener = function (type, fn, capture) {
    (listeners[type] = listeners[type] || []).push({ fn: fn, capture: !!capture });
  };
  function fire(type, event) {
    var all = listeners[type] || [];
    all.filter(function (l) { return l.capture; }).concat(all.filter(function (l) { return !l.capture; }))
      .forEach(function (l) { l.fn(event); });
  }
  var find = function (node, id) {
    return node.id === id ? node : node._children.reduce(function (hit, c) { return hit || find(c, id); }, null);
  };
  global.document.getElementById = function (id) { return find(global.document.body, id); };
  function append(el) {
    global.document.body.appendChild(el);
    return el;
  }
  function mount(tag, id, cls) {
    var el = new HtmlElement(tag);
    el.id = id;
    if (cls) el.className = cls;
    return append(el);
  }
  var p = {
    registry: registry,
    host: mount("div", "info-panels"),
    stack: mount("div", "overlay-stack", "overlay-stack"),
    activityBtn: append(button("activity-btn")),
    diagBtn: append(button("diagnostics-panel-btn")),
    terminalBtn: append(button("terminal-toggle-btn")),
    sent: [],
    focused: [],
  };
  var bar = mount("div", "mobile-tab-bar");
  ["mob-tab-projects", "mob-tab-chat", "mob-tab-team", "mob-tab-more"].forEach(function (id) { bar.appendChild(button(id)); });
  p.moreBtn = global.document.getElementById("mob-tab-more");
  p.sheet = append(fromMarkup(/<div id="mobile-sheet"[\s\S]*?<div class="mobile-sheet-list"><\/div>\s*<\/div>\s*<\/div>/));
  // The two header buttons are in the top bar: they have a box only where the
  // stylesheet shows it.
  [p.activityBtn, p.diagBtn].forEach(function (btn) {
    btn.getClientRects = function () {
      var shown = !/^none/.test(cssRules.valueAt(TITLE_CSS, "#top-bar", "display", global.window.innerWidth) || "");
      return shown ? [{}] : [];
    };
  });
  p.moreBtn.getClientRects = function () { return global.window.innerWidth <= 768 ? [{}] : []; };
  [p.activityBtn, p.diagBtn, p.moreBtn].forEach(function (btn) { btn.focus = function () { p.focused.push(btn); }; });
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
  p.offer.resetBuildOffer();
  p.tray.initActivityTray();
  p.notif.initAppNotifications();
  p.diagnostics.initDiagnostics();
  p.trayPanel = global.document.getElementById("activity-tray");
  p.diagPanel = global.document.getElementById("diagnostics-panel");
  // The diagnostics module is shared by every page of this process.
  p.diagPanel.querySelector(".list-panel-clear-all").click();
  p.sent.length = 0;
  p.escape = function () { fire("keydown", { key: "Escape" }); };
  p.clickAt = function (target) { fire("click", { target: target }); };
  p.rows = function (panel) { return panel.querySelectorAll(".list-panel-row"); };
  p.isOpen = function (panel) { return registry.isMenuOpen(panel); };
  // The server's messages: the whole feed, then items arriving, leaving or changing.
  p.snapshot = function (items, at) { p.feed.handleActivitySnapshot({ at: at || 5000, items: items }); };
  p.arrive = function (item) { p.feed.handleActivityChanged({ upserts: [item], removed: [] }); };
  p.leave = function (id) { p.feed.handleActivityChanged({ upserts: [], removed: [id] }); };
  // The phone's bottom bar, wired by the module the page wires it with.
  p.initPhoneNav = async function () {
    var mobile = await import(dom.moduleUrl("sidebar-mobile.js"));
    mobile.initSidebarMobile();
  };
  p.moreRow = function (label) {
    return p.sheet.querySelectorAll(".mobile-more-item").filter(function (b) {
      return b.querySelector(".mobile-more-item-label").textContent === label;
    })[0];
  };
  return p;
}

module.exports = { page: page };
