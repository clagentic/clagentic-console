"use strict";

// Clearing a project's cross-project unread count from the UI. The real menu
// modules run over the fake DOM and send through the real ws-ref; the
// server-side row runs a real server (test/access-harness.js) with real
// WebSocket clients. Each table row is one case.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var dom = require("./fake-dom-prompt-cards");
var harness = require("./access-harness");

var instance = 0;

// One browser: the menus module over the fake DOM, a connected socket that
// records what it is sent, and a project list the menus read.
async function browser(t, projects, currentSlug) {
  await dom.setupToolsEnv(t);
  global.requestAnimationFrame = function (fn) { fn(); return 0; };
  var storeMod = await import(dom.moduleUrl("store.js"));
  storeMod.store.set({ currentSlug: currentSlug, connected: true });
  var sent = [];
  var wsRef = await import(dom.moduleUrl("ws-ref.js"));
  wsRef.setWs({ readyState: 1, send: function (raw) { sent.push(JSON.parse(raw)); } });
  var menus = await import(dom.moduleUrl("sidebar-projects-menus.js") + "?mark=" + (++instance));
  menus.configureSidebarProjectsMenus({
    getProjects: function () { return projects; },
    getFolderMeta: function () { return {}; },
    newFolderName: function () { return "New folder"; },
    openWorktreeModal: function () {},
    canManageProjectAccess: function () { return false; },
    showProjectAccessPopover: function () {},
  });
  var anchor = global.document.createElement("div");
  // The fake element has no layout; the menu only needs boxes to place itself.
  var proto = Object.getPrototypeOf(anchor);
  if (!proto.getBoundingClientRect) {
    proto.getBoundingClientRect = function () { return { top: 0, left: 0, right: 40, bottom: 40, width: 40, height: 40 }; };
  }
  global.document.body.appendChild(anchor);
  return {
    menus: menus, sent: sent, store: storeMod.store, wsRef: wsRef, anchor: anchor,
    // The menu handlers read the event, which the fake element's click() does not pass.
    press: function (el) {
      (el._listeners.click || []).slice().forEach(function (fn) { fn({ stopPropagation: function () {} }); });
    },
    item: function (label) {
      return global.document.body.querySelectorAll(".project-ctx-item").filter(function (b) {
        // The fake DOM keeps innerHTML as text, so the label is read from its span.
        return b.innerHTML.indexOf("<span>" + label + "</span>") !== -1;
      })[0] || null;
    },
  };
}

var LIST = [
  { slug: "alpha", name: "Alpha", unread: 3, folderName: "work" },
  { slug: "beta", name: "Beta", unread: 0, folderName: "work" },
  { slug: "gamma", name: "Gamma", unread: 2, folderName: "work" },
  { slug: "delta", name: "Delta", unread: 0, folderName: "idle" },
  { slug: "home", name: "Home", unread: 5, folderName: null },
];

var MENU_ROWS = [
  { name: "project with unread, not the open project: item shown, one message",
    open: function (b) { b.menus.showProjectCtxMenu(b.anchor, "alpha", "Alpha", null, "right"); },
    label: "Mark as read", shown: true, sends: [{ type: "mark_cross_project_read", slug: "alpha" }] },
  { name: "project with no unread: no item",
    open: function (b) { b.menus.showProjectCtxMenu(b.anchor, "beta", "Beta", null, "right"); },
    label: "Mark as read", shown: false },
  { name: "the open project, even with a count: no item",
    open: function (b) { b.menus.showProjectCtxMenu(b.anchor, "home", "Home", null, "right"); },
    label: "Mark as read", shown: false },
  { name: "folder with unread members: item shown, one message per unread member, none for the rest",
    open: function (b) { b.menus.showFolderCtxMenu(b.anchor, "work"); },
    label: "Mark folder as read", shown: true,
    sends: [{ type: "mark_cross_project_read", slug: "alpha" }, { type: "mark_cross_project_read", slug: "gamma" }] },
  { name: "folder with no unread members: no item",
    open: function (b) { b.menus.showFolderCtxMenu(b.anchor, "idle"); },
    label: "Mark folder as read", shown: false },
];

test("the mark-as-read menu items appear only for unread, and a click sends one message per affected project", async function (t) {
  for (var i = 0; i < MENU_ROWS.length; i++) {
    var row = MENU_ROWS[i];
    t.mock.timers.reset();
    var b = await browser(t, LIST, "home");
    row.open(b);
    var item = b.item(row.label);
    assert.equal(!!item, row.shown, row.name);
    if (!row.shown) continue;
    assert.deepEqual(b.sent, [], row.name + ": nothing is sent before the click");
    b.press(item);
    assert.deepEqual(b.sent, row.sends, row.name);
  }
});

test("the mark-as-read send is guarded like the other menu items: a closed connection sends nothing", async function (t) {
  var b = await browser(t, LIST, "home");
  b.menus.showProjectCtxMenu(b.anchor, "alpha", "Alpha", null, "right");
  b.store.set({ connected: false });
  b.press(b.item("Mark as read"));
  assert.deepEqual(b.sent, []);
});

// The mobile pieces: the Projects sheet is built by sidebar-mobile.js, which
// cannot be imported under node:test, so its wiring is pinned by source and the
// shared helper it calls is driven for real.
test("mobile: the Projects tab offers Mark all as read only when its total is above 0, through the shared helper", async function (t) {
  var src = fs.readFileSync(path.join(__dirname, "..", "lib", "public", "modules", "sidebar-mobile.js"), "utf8");
  assert.match(src, /var unreadAll = unreadSlugs\(projectsOverride \|\| getCachedProjectList\(\)\);\s*if \(unreadAll\.length > 0\) \{/);
  assert.match(src, /textContent = "Mark all as read"/);
  assert.match(src, /markProjectsRead\(unreadAll\)/);
  assert.match(src, /renderSheetProjects\(listEl, projects\)/, "an open sheet repaints from the broadcast");
  var projectMenuCalls = src.match(/showProjectCtxMenu\(/g) || [];
  assert.ok(projectMenuCalls.length >= 2, "the phone rows open the shared project menu");
  assert.doesNotMatch(src, /mark_cross_project_read/, "the message is built in the helper only");

  await dom.setupToolsEnv(t);
  var helper = await import(dom.moduleUrl("project-unread.js"));
  var storeMod = await import(dom.moduleUrl("store.js"));
  var wsRef = await import(dom.moduleUrl("ws-ref.js"));
  var sent = [];
  storeMod.store.set({ connected: true });
  wsRef.setWs({ readyState: 1, send: function (raw) { sent.push(JSON.parse(raw)); } });
  assert.deepEqual(helper.unreadSlugs(LIST), ["alpha", "gamma", "home"], "the tab total counts every project with unread");
  assert.deepEqual(helper.unreadSlugs([{ slug: "a", unread: 0 }]), [], "total 0: no control");
  assert.equal(helper.markProjectsRead(helper.unreadSlugs(LIST)), 3);
  assert.deepEqual(sent.map(function (m) { return m.slug; }), ["alpha", "gamma", "home"]);
  assert.ok(sent.every(function (m) { return m.type === "mark_cross_project_read"; }));
});

test("a mark clears that slug for that client only, and the re-broadcast list shows it at 0 with the others unchanged", async function (t) {
  var H = await harness.start({
    users: [{ key: "alice", username: "alice" }],
    projects: [
      { slug: "home", visibility: "public" },
      { slug: "alpha", visibility: "public" },
      { slug: "gamma", visibility: "public" },
    ],
  });
  t.after(function () { return H.stop(); });

  function finish(slug) {
    var sm = H.relay.getProject(slug).sm;
    sm.sendAndRecord(sm.createSessionRaw({}), { type: "done" });
  }
  function unreadOf(msg, slug) {
    return msg.projects.filter(function (p) { return p.slug === slug; })[0].unread;
  }

  var one = await H.connect("home", "alice");
  var two = await H.connect("home", "alice");
  assert.ok(one.ok && two.ok, JSON.stringify([one.status, one.error, two.status]));
  finish("alpha");
  finish("alpha");
  finish("gamma");
  var bothSeen = function (m) { return m.type === "projects_updated" && unreadOf(m, "alpha") === 2 && unreadOf(m, "gamma") === 1; };
  await one.waitFor(bothSeen);
  await two.waitFor(bothSeen);
  one.inbox.length = 0;
  two.inbox.length = 0;

  one.send({ type: "mark_cross_project_read", slug: "alpha" });
  var after = await one.waitFor(function (m) { return m.type === "projects_updated" && unreadOf(m, "alpha") === 0; });
  assert.equal(unreadOf(after, "gamma"), 1, "a project that was not marked keeps its count");

  var other = await two.waitFor(function (m) { return m.type === "projects_updated" && unreadOf(m, "alpha") !== undefined; });
  assert.equal(unreadOf(other, "alpha"), 2, "another client's count is its own");
});
