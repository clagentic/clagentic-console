"use strict";

// The Activity and Diagnostics buttons open the same list panel
// (modules/list-panel.js). The real modules run over the hand-built DOM: the
// shared panel's behaviour is one table run once per user, then the groups
// option the tray uses and the diagnostics list's own clear-all.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var dom = require("./fake-dom-prompt-cards");
var cssRules = require("./fixtures/css-rules");
var feedItems = require("./helpers/feed-items");

var MENUS_CSS = fs.readFileSync(path.join(__dirname, "../lib/public/css/menus.css"), "utf8");
var page = require("./helpers/tray-page").page;
var seq = 0;

// ---------------------------------------------------------------------------
// The shared panel: one table, run once per user.
// ---------------------------------------------------------------------------

var USERS = [
  {
    name: "activity", panel: "trayPanel", button: "activityBtn", other: "diagBtn", otherPanel: "diagPanel",
    emptyText: "Nothing needs you.", title: "Activity",
    // A re-init draws a new panel and takes the old one out of the page.
    reinit: function (p) {
      p.tray.initActivityTray();
      p.trayPanel = global.document.getElementById("activity-tray");
    },
    arrive: function (p) { p.arrive(feedItems.item()); },
    // The cards the arrival raises in the toast stack: a finished item raises none.
    cards: function (p) { return p.stack.querySelectorAll(".overlay").length; },
    // What the row's own control does: asks the server to clear it for this person.
    dismissed: function (p, rows) {
      p.sent.length = 0;
      rows[0].querySelector(".list-panel-row-dismiss").click();
      assert.deepEqual(p.sent, [{ type: "activity_ack", ids: [rows[0].getAttribute("data-activity-id")] }]);
    },
  },
  {
    name: "diagnostics", panel: "diagPanel", button: "diagBtn", other: "activityBtn", otherPanel: "trayPanel",
    emptyText: "No diagnostics this session.", title: "Diagnostics",
    reinit: function (p) { p.diagnostics.initDiagnostics(); },
    arrive: function (p) { var n = ++seq; p.diagnostics.addDiagnostic({ type: "diagnostic", severity: "warning", source: "s" + n, message: "message " + n }); },
    // A diagnostic raises no card at any severity.
    cards: function (p) { return p.stack.querySelectorAll(".overlay").length; },
    dismissed: function (p, rows) {
      var before = p.rows(p.diagPanel).length;
      rows[0].querySelector(".list-panel-row-dismiss").click();
      assert.equal(p.rows(p.diagPanel).length, before - 1, "the row goes at once: a log has no server to ask");
    },
  },
];

var SHARED = [
  { name: "a press opens the panel in the page's info-panels column, with its header and close",
    run: function (p, u) {
      p[u.button].click();
      var el = p[u.panel];
      assert.equal(p.isOpen(el), true);
      assert.equal(el.classList.contains("hidden"), false);
      assert.equal(el.parentNode, p.host, "same column");
      assert.equal(el.querySelector(".usage-panel-header span").textContent, u.title);
      var clearAll = el.querySelector(".usage-panel-header .list-panel-clear-all");
      assert.equal(clearAll && clearAll.textContent, "Clear all", "the header's clear-all, in both");
      assert.equal(el.querySelectorAll(".overlay-close").length, 1, "one close control");
      assert.equal(el._children[el._children.length - 1].className.indexOf("overlay-close") !== -1, true, "close control last, in its corner");
    } },
  { name: "the same button again closes it, and aria-expanded follows on the button",
    run: function (p, u) {
      assert.equal(p[u.button].getAttribute("aria-expanded"), "false");
      p[u.button].click();
      assert.equal(p[u.button].getAttribute("aria-expanded"), "true");
      p[u.button].click();
      assert.equal(p.isOpen(p[u.panel]), false);
      assert.equal(p[u.button].getAttribute("aria-expanded"), "false");
      assert.equal(p[u.panel].classList.contains("hidden"), true);
    } },
  { name: "an empty list shows its fixed text in the panel, and nothing pops up",
    run: function (p, u) {
      var before = p.stack._children.length;
      p[u.button].click();
      assert.equal(p[u.panel].querySelector(".list-panel-empty").textContent, u.emptyText);
      t_tick(p, 5000);
      assert.equal(p.stack._children.length, before, "no timed card");
    } },
  { name: "the other button closes the first and opens the second (one open)",
    run: function (p, u) {
      p[u.button].click();
      p[u.other].click();
      assert.equal(p.isOpen(p[u.panel]), false);
      assert.equal(p.isOpen(p[u.otherPanel]), true);
      assert.equal(p[u.button].getAttribute("aria-expanded"), "false");
      assert.equal(p[u.other].getAttribute("aria-expanded"), "true");
    } },
  { name: "Escape closes it and focus returns to the button",
    run: function (p, u) {
      p[u.button].click();
      p.focused.length = 0;
      p.escape();
      assert.equal(p.isOpen(p[u.panel]), false);
      assert.deepEqual(p.focused, [p[u.button]]);
    } },
  { name: "the close control closes it and focus returns to the button",
    run: function (p, u) {
      p[u.button].click();
      p.focused.length = 0;
      p[u.panel].querySelector(".overlay-close").click();
      assert.equal(p.isOpen(p[u.panel]), false);
      assert.deepEqual(p.focused, [p[u.button]]);
    } },
  { name: "an outside click closes it and leaves focus where the click went; a click inside does not close it",
    run: function (p, u) {
      p[u.button].click();
      p.clickAt(p[u.panel].querySelector(".list-panel-empty"));
      assert.equal(p.isOpen(p[u.panel]), true, "inside");
      p.focused.length = 0;
      p.clickAt(global.document.body);
      assert.equal(p.isOpen(p[u.panel]), false, "outside");
      assert.deepEqual(p.focused, []);
    } },
  { name: "an arrival while the panel is open is listed in it, and raises no card in the stack",
    run: function (p, u) {
      p[u.button].click();
      var cards = u.cards(p);
      u.arrive(p);
      assert.equal(p.rows(p[u.panel]).length, 1);
      assert.equal(p[u.panel].querySelector(".list-panel-empty"), null, "the empty state is gone");
      assert.equal(u.cards(p), cards, "nothing is raised over the chat");
      assert.equal(p.isOpen(p[u.panel]), true, "still open");
    } },
  { name: "an arrival for this list while the other panel is open is listed, and the other stays open",
    run: function (p, u) {
      p[u.other].click();
      u.arrive(p);
      assert.equal(p.isOpen(p[u.otherPanel]), true);
      assert.equal(p.rows(p[u.panel]).length, 1, "listed for when it opens");
      p[u.button].click();
      assert.equal(p.rows(p[u.panel]).length, 1);
    } },
  { name: "every row has its own dismiss control, named, and it clears just that row",
    run: function (p, u) {
      u.arrive(p); u.arrive(p);
      p[u.button].click();
      var rows = p.rows(p[u.panel]);
      assert.equal(rows.length, 2);
      rows.forEach(function (r) {
        assert.equal(r.querySelectorAll(".list-panel-row-dismiss").length, 1);
        assert.ok(r.querySelector(".list-panel-row-dismiss").getAttribute("aria-label"), "the dismiss control is named");
      });
      u.dismissed(p, rows);
    } },
  { name: "at phone width the same component opens, in the same column",
    run: function (p, u) {
      global.window.innerWidth = 390;
      p[u.button].click();
      assert.equal(p.isOpen(p[u.panel]), true);
      assert.ok(p[u.panel].classList.contains("list-panel"));
      assert.equal(p[u.panel].parentNode, p.host);
    } },
  { name: "a second init leaves one opener listener: one press opens and the panel stays open",
    run: function (p, u) {
      u.reinit(p);
      assert.equal(p[u.button]._listeners.click.length, 1, "one listener on the opener");
      p[u.button].click();
      assert.equal(p.isOpen(p[u.panel]), true);
      p[u.button].click();
      assert.equal(p.isOpen(p[u.panel]), false, "and one more press closes it");
    } },
  // The panel sits in the click-through #info-panels column, so it opts
  // back into pointer events on its own bounds when open, and a closed one is
  // display:none and blocks none. Read from the real stylesheet.
  { name: "an open panel takes pointer events and a closed one is hidden, so blocks none",
    run: function (p, u) {
      var el = p[u.panel];
      assert.ok(el.classList.contains("list-panel"), "styled by the shared class");
      assert.equal(cssRules.valueAt(MENUS_CSS, "#info-panels", "pointer-events", 1280), "none");
      p[u.button].click();
      assert.equal(el.classList.contains("hidden"), false);
      assert.equal(cssRules.valueAt(MENUS_CSS, ".list-panel", "pointer-events", 1280), "auto");
      p[u.button].click();
      assert.equal(el.classList.contains("hidden"), true);
      assert.equal(cssRules.valueAt(MENUS_CSS, ".list-panel.hidden", "display", 1280), "none");
    } },
  // AC5: the control keeps its place and says why it cannot be used.
  { name: "AC5: with nothing to clear, Clear all stays in place, disabled and saying so; a clearable row makes it available",
    run: function (p, u) {
      p[u.button].click();
      var clearAll = p[u.panel].querySelector(".list-panel-clear-all");
      assert.equal(clearAll.disabled, true, "nothing to clear");
      assert.equal(clearAll.getAttribute("title"), "Nothing to clear");
      u.arrive(p);
      assert.equal(clearAll.disabled, false, "a clearable row arrived");
      assert.notEqual(clearAll.getAttribute("title"), "Nothing to clear");
    } },
  { name: "the row dismiss control is styled by the shared stylesheet",
    run: function (p, u) {
      u.arrive(p);
      p[u.button].click();
      var row = p.rows(p[u.panel])[0];
      assert.ok(row.querySelector(".list-panel-row-dismiss"));
      assert.equal(cssRules.valueAt(MENUS_CSS, ".list-panel-row-dismiss", "position", 1280), "absolute");
      assert.equal(cssRules.valueAt(MENUS_CSS, ".usage-panel-header .list-panel-clear-all", "cursor", 1280), "pointer");
    } },
];

var tickRef = null;
function t_tick(p, ms) { tickRef.mock.timers.tick(ms); }

USERS.forEach(function (u) {
  SHARED.forEach(function (row) {
    test(u.name + ": " + row.name, async function (t) {
      tickRef = t;
      var p = await page(t);
      row.run(p, u);
    });
  });
});

test("AC1: both panels are built the same: the same header, list and close control, at desktop and at phone width", async function (t) {
  for (var width of [1280, 390]) {
    var p = await page(t);
    global.window.innerWidth = width;
    var shape = function (node) {
      return [node.tagName, node.className.split(/\s+/).filter(function (c) { return c === "list-panel" || c.indexOf("list-panel-") === 0 || c.indexOf("usage-panel-") === 0 || c === "overlay-close"; }).join(".")]
        .concat(node._children.map(shape));
    };
    var header = function (panel) { return JSON.stringify(shape(panel.querySelector(".usage-panel-header"))); };
    p.activityBtn.click();
    var tray = header(p.trayPanel);
    var trayClose = p.trayPanel._children.map(function (c) { return shape(c)[1]; });
    p.diagBtn.click();
    assert.equal(tray, header(p.diagPanel), "the same header at " + width);
    assert.match(tray, /list-panel-clear-all/);
    assert.deepEqual(trayClose, p.diagPanel._children.map(function (c) { return shape(c)[1]; }), "header, body, close at " + width);
  }
});

// A sheet or a panel is how the shared component presents any list.
test("AC11: both panels are a bottom sheet at phone width, ending above the bottom bar", async function (t) {
  var p = await page(t);
  [[390, "sheet"], [1280, "panel"]].forEach(function (row) {
    global.window.innerWidth = row[0];
    [p.activityBtn, p.diagBtn].forEach(function (btn) { btn.click(); });
    assert.equal(p.diagPanel.getAttribute("data-presentation"), row[1]);
    p.activityBtn.click();
    assert.equal(p.trayPanel.getAttribute("data-presentation"), row[1]);
    p.activityBtn.click();
  });
  var sheet = '.list-panel[data-presentation="sheet"]';
  assert.equal(cssRules.valueAt(MENUS_CSS, sheet, "position", 390), "fixed");
  assert.equal(cssRules.valueAt(MENUS_CSS, sheet, "bottom", 390), "var(--mobile-nav-height)", "the bottom bar lies over what is under it");
  assert.equal(cssRules.valueAt(MENUS_CSS, sheet, "position", 1280), null);
});

// ---------------------------------------------------------------------------
// The groups option.
// ---------------------------------------------------------------------------

async function groupedPanel(t) {
  var p = await page(t);
  var listPanel = await import(dom.moduleUrl("list-panel.js"));
  var panel = listPanel.createListPanel({
    id: "grouped-panel", title: "Grouped", emptyText: "Nothing.", closeLabel: "Close grouped",
    rowKey: function (item) { return item.id; },
    renderRow: function (item) {
      var row = global.document.createElement("div");
      row.className = "list-panel-row";
      row.setAttribute("data-id", item.id);
      return row;
    },
    groups: [
      { id: "a", title: "First" },
      { id: "b", title: "Second" },
    ],
    groupOf: function (item) { return item.group; },
  });
  return { p: p, panel: panel };
}

test("groups: a group draws its title and its count before its rows; an empty group draws nothing", async function (t) {
  var g = await groupedPanel(t);
  g.panel.sync([{ id: "1", group: "b" }, { id: "2", group: "b" }, { id: "3", group: "a" }]);
  var order = g.panel.listEl._children.map(function (n) {
    return n.getAttribute("data-group") ? "head:" + n.getAttribute("data-group") : "row:" + n.getAttribute("data-id");
  });
  assert.deepEqual(order, ["head:a", "row:3", "head:b", "row:1", "row:2"], "the listed groups' order, then the rows of each");
  var headB = g.panel.listEl._children[2];
  assert.equal(headB.querySelector(".list-panel-group-title").textContent, "Second");
  assert.equal(headB.querySelector(".list-panel-group-count").textContent, "2");

  g.panel.sync([{ id: "3", group: "a" }]);
  assert.deepEqual(g.panel.listEl._children.map(function (n) { return n.getAttribute("data-group") || n.getAttribute("data-id"); }), ["a", "3"], "a group with no row goes");
  g.panel.sync([]);
  assert.ok(g.panel.listEl.querySelector(".list-panel-empty"), "no rows at all: the empty line");
  assert.equal(g.panel.listEl.querySelector(".list-panel-group-header"), null);
});

test("groups: a row of no listed group is not drawn, and a panel with no clearLabel has no panel-wide clear-all", async function (t) {
  var g = await groupedPanel(t);
  g.panel.sync([{ id: "1", group: "zzz" }]);
  assert.equal(g.panel.listEl.querySelector('[data-id="1"]'), null);
  assert.equal(g.panel.el.querySelector(".list-panel-clear-all"), null);
});

test("a row keyed like an inherited property (toString) is removed on the next sync", async function (t) {
  var g = await groupedPanel(t);
  g.panel.sync([{ id: "toString", group: "a" }]);
  assert.equal(g.panel.listEl.querySelectorAll(".list-panel-row").length, 1);
  g.panel.sync([]);
  assert.equal(g.panel.listEl.querySelectorAll(".list-panel-row").length, 0);
  assert.ok(g.panel.listEl.querySelector(".list-panel-empty"));
});

// ---------------------------------------------------------------------------
// Diagnostics clear-all and reload.
// ---------------------------------------------------------------------------

test("diagnostics clear-all is client-side: it sends nothing to the server, so a reload starts with an empty list", async function (t) {
  var p = await page(t);
  p.diagnostics.addDiagnostic({ type: "diagnostic", severity: "error", source: "x" + (++seq), message: "boom " + seq });
  p.diagnostics.addDiagnostic({ type: "diagnostic", severity: "error", source: "x" + (++seq), message: "boom " + seq });
  var badge = global.document.getElementById("diagnostics-panel-badge");
  assert.equal(badge.textContent, "2");
  p.diagBtn.click();
  p.rows(p.diagPanel)[0].querySelector(".list-panel-row-dismiss").click();
  assert.equal(badge.textContent, "1", "a dismissal refreshes the badge");
  p.sent.length = 0;
  p.diagPanel.querySelector(".list-panel-clear-all").click();
  assert.equal(badge.classList.contains("hidden"), true, "clear-all hides the badge");
  assert.deepEqual(p.sent, [], "no frame");
  assert.equal(p.rows(p.diagPanel).length, 0);
  var fresh = await import(dom.moduleUrl("diagnostics.js") + "?reload=" + (++seq));
  global.document.getElementById("diagnostics-panel").remove();
  fresh.initDiagnostics();
  var reloaded = global.document.getElementById("diagnostics-panel");
  assert.equal(reloaded.querySelectorAll(".list-panel-row").length, 0, "a new page holds no diagnostics");
});

test("a retired notification message sent by an old daemon draws nothing and raises nothing", async function (t) {
  var p = await page(t);
  var messages = await import(dom.moduleUrl("app-messages.js"));
  var sample = { id: "old1", type: "loop_complete", category: "loop", title: "Loop done", body: "ok", slug: "proj-b", sessionId: 7, meta: {} };
  [
    { type: "notifications_state", notifications: [sample], unreadCount: 1 },
    { type: "notification_created", notification: sample, unreadCount: 1 },
    { type: "notification_dismissed", ids: ["old1"], unreadCount: 0 },
    { type: "notification_dismissed_all", kept: [], unreadCount: 0 },
  ].forEach(function (m) { messages.processMessage(m); });
  p.activityBtn.click();
  assert.equal(p.rows(p.trayPanel).length, 0, "the tray lists only the feed");
  assert.equal(p.stack.querySelectorAll(".notif-banner").length, 0, "no banner");
  assert.deepEqual(p.sent, [], "and nothing is sent back");
});

test("the retired bell is gone: no bell button, no badge, no notifications panel in the page, and no handler for its messages", function () {
  var root = path.join(__dirname, "..", "lib", "public");
  var html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.doesNotMatch(html, /notif-center-btn|notif-center-badge|<button[^>]*data-lucide="bell"/);
  var messages = fs.readFileSync(path.join(root, "modules", "app-messages.js"), "utf8");
  assert.doesNotMatch(messages, /notifications_state|notification_created|notification_dismissed/);
  var app = fs.readFileSync(path.join(root, "modules", "app-notifications.js"), "utf8");
  assert.doesNotMatch(app, /showAllBanners|randomEmptyMessage|createListPanel|notification_dismiss/);
});
