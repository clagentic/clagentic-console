// What the page asks before a change takes something away from somebody: the
// page's real modules on the page's real markup, in a real DOM.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var http = require("http");
var os = require("os");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");

var LIB = path.join(__dirname, "..", "lib");
var PUBLIC = path.join(LIB, "public");
var dom = new JSDOM(fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8"), { url: "https://console.example.test/" });
var win = dom.window;
var doc = win.document;

function installPage() {
  global.window = win;
  global.document = doc;
  var globals = {
    navigator: { userAgent: "test", language: "en-US" },
    localStorage: win.localStorage,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    history: win.history,
    location: win.location,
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

async function until(predicate, label) {
  for (var i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
  }
  throw new Error("the condition never held: " + label);
}

function settle() { return new Promise(function (resolve) { setTimeout(resolve, 30); }); }

// --- The server the table answers from ---

var DEFAULTS = require("../lib/users-permissions").DEFAULT_PERMISSIONS;
var world = null;

function person(id, over) {
  return Object.assign({
    id: "u-" + id, username: id, displayName: id, role: "user", createdAt: 1700000000000, linuxUser: null,
    permissionsInForce: Object.assign({}, DEFAULTS), permissionsApply: true,
  }, over);
}

function freshWorld(over) {
  world = Object.assign({
    fail: false,
    sent: [],
    users: [
      person("root", { role: "admin" }),
      person("ada", { role: "admin" }),
      person("alice", { linuxUser: "al" }),
      person("bob"),
      person("carl", { permissionsInForce: Object.assign({}, DEFAULTS, { terminal: true, scheduledTasks: true }) }),
    ],
    access: { visibility: "public", allowedUsers: [], ownerId: null },
  }, over);
}

// As the route sends it: roles and the rest of an account go to an administrator
// only. Without a viewer the reader is one.
function listSent() {
  var viewer = world.users.find(function (u) { return u.id === world.viewer; });
  if (!viewer || viewer.role === "admin") return world.users;
  return world.users.map(function (u) { return { id: u.id, displayName: u.displayName, username: u.username }; });
}

function answer(url, opts) {
  var method = (opts && opts.method) || "GET";
  var status = 200;
  var data = {};
  if (method !== "GET") {
    var body = opts && opts.body ? JSON.parse(opts.body) : null;
    world.sent.push(body ? [method, url, body] : [method, url]);
    if (world.fail) { status = 400; data = { error: "refused" }; }
    else data = { ok: true, permissions: body && body.permissions, fileAccess: world.fileAccess };
  } else if (url === "/api/admin/users" && world.listFails) status = 500;
  else if (url === "/api/admin/users") data = { users: listSent() };
  else if (url === "/api/me") data = { user: { id: "u-root", role: "admin" } };
  else if (/\/access$/.test(url)) data = world.access;
  return Promise.resolve({ ok: status === 200, status: status, json: function () { return Promise.resolve(JSON.parse(JSON.stringify(data))); } });
}

// --- The controls ---

var modules = {};
var section = null;
var frames = [];
var anchor = null;

function q(selector) { return doc.querySelector(selector); }
function confirmBox() { return doc.getElementById("confirm-modal"); }
function change(el) { el.dispatchEvent(new win.Event("change", { bubbles: true })); }
function checkedValues(selector, key) {
  return Array.prototype.map.call(doc.querySelectorAll(selector + ":checked"), function (c) { return key ? c.dataset[key] : c.value; }).join(",");
}

function closeAll() {
  var open;
  while ((open = q("#confirm-modal .overlay-close, .admin-modal .overlay-close, .project-access-popover .overlay-close"))) open.click();
  if (section) section.remove();
  section = null;
}

async function adminSection(name, ready) {
  section = doc.body.appendChild(doc.createElement("div"));
  await modules.admin.checkAdminAccess();
  modules.admin.loadAdminSection(name, section);
  await until(function () { return section.querySelector(ready); }, name);
}

async function linuxField(userId, value) {
  await adminSection("admin-users", ".admin-linux-user-save");
  var input = section.querySelector('.admin-linux-user-input[data-user-id="' + userId + '"]');
  input.value = value;
  section.querySelector('.admin-linux-user-save[data-user-id="' + userId + '"]').click();
}

async function permissions(flips) {
  await adminSection("admin-users", ".admin-perms-btn");
  section.querySelector('.admin-perms-btn[data-user-id="u-carl"]').click();
  await until(function () { return q("#admin-perms-save"); }, "the permissions dialog");
  flips.forEach(function (key) {
    var box = q('.admin-perm-toggle[data-perm="' + key + '"]');
    box.checked = !box.checked;
  });
  q("#admin-perms-save").click();
}

function shownPermissions() { return checkedValues(".admin-perm-toggle", "perm"); }

async function projectsTab(selector, value) {
  modules.admin.initAdmin({ projectList: [{ slug: "alpha", title: "Alpha", projectOwnerId: world.access.ownerId }] });
  await adminSection("admin-projects", selector);
  var select = section.querySelector(selector);
  select.value = value;
  change(select);
}

async function projectUsers(flips) {
  modules.admin.initAdmin({ projectList: [{ slug: "alpha", title: "Alpha" }] });
  await adminSection("admin-projects", ".admin-manage-users-btn");
  section.querySelector(".admin-manage-users-btn").click();
  await until(function () { return q(".admin-user-check input"); }, "the access dialog");
  flips.forEach(function (id) {
    var box = q('.admin-user-check input[value="' + id + '"]');
    box.checked = !box.checked;
  });
  q(".admin-modal .admin-modal-save").click();
}

async function popover() {
  modules.access.showProjectAccessPopover(anchor, "alpha");
  await until(function () { return q(".project-access-popover .project-access-vis-btn"); }, "the access popover");
}

async function popoverVisibility(value) {
  await popover();
  q('.project-access-vis-btn[data-vis="' + value + '"]').click();
}

async function popoverUser(id) {
  await popover();
  q('.project-access-user-item input[data-uid="' + id + '"]').click();
}

function shownVisibility() {
  var active = q(".project-access-popover .project-access-vis-btn.active");
  return active ? active.dataset.vis : null;
}

// The page is on alpha, `me` is signed in, and the settings of `slug` are opened.
function openSettings(slug, me, owner, locked) {
  world.viewer = me;
  modules.store.set({ currentSlug: "alpha", permissions: {}, currentProjectOwnerId: owner, myUserId: me });
  var name = slug.charAt(0).toUpperCase() + slug.slice(1);
  modules.settings.openProjectSettings(slug, { slug: slug, name: name, projectOwnerId: owner, ownerLocked: !!locked });
}

function offersHandOver() {
  return q("#ps-owner-field").style.display === "" && q("#ps-transfer-btn").style.display === "";
}

async function handOver(to, me) {
  openSettings("alpha", me || "u-root", world.access.ownerId);
  await until(offersHandOver, "the Transfer button");
  q("#ps-transfer-btn").click();
  await until(function () { return q('#ps-transfer-select option[value="' + to + '"]'); }, "the hand-over form");
  q("#ps-transfer-select").value = to;
  q("#ps-transfer-save").click();
}

var TAIL = "What is running there in the name of people who lose access stops. Nothing is deleted, and it can be started again when the access is back.";
var AGAIN = "Nothing is deleted, and it can be started again when the permission is back.";
var PRIVATE_Q = "Make Alpha private? " + TAIL;
var PRIVATE = { visibility: "private", allowedUsers: ["u-alice", "u-carl", "u-ada"], ownerId: null };
var OWNED = { visibility: "public", allowedUsers: [], ownerId: "u-alice" };
var P = "/api/admin/projects/alpha";

function perms(over) {
  return Object.assign({}, DEFAULTS, { terminal: true, scheduledTasks: true }, over);
}

// question null: the change only gives, so it is sent without one. shown: what
// the control reads while the stored state is in force.
var ROWS = [
  { name: "user list: remove a user", run: function () {
    return adminSection("admin-users", ".admin-linux-user-save").then(function () {
      section.querySelector('.admin-remove-btn[title="Remove user"][data-user-id="u-alice"]').click();
    });
  }, question: "Remove alice? This cannot be undone. What is running in their name stops. Their sessions stay, and nothing in them is deleted.",
    button: "Remove user", sent: ["DELETE", "/api/admin/users/u-alice"], failure: "refused" },

  { name: "Linux account: another one", osUsers: true, run: function () { return linuxField("u-alice", "al2"); },
    question: "Change the Linux account of alice from al to al2? What is running under al in their name stops. Nothing is deleted, and it can be started again.",
    button: "Change account", sent: ["PUT", "/api/admin/users/u-alice/linux-user", { linuxUser: "al2" }], failure: "refused",
    shown: function () { return q('.admin-linux-user-input[data-user-id="u-alice"]').value; }, inForce: "al" },
  { name: "Linux account: cleared", osUsers: true, run: function () { return linuxField("u-alice", ""); },
    question: "Take the Linux account al away from alice? What is running under it in their name stops. Nothing is deleted, and it can be started again.",
    button: "Remove account", sent: ["PUT", "/api/admin/users/u-alice/linux-user", { linuxUser: "" }], failure: "refused",
    shown: function () { return q('.admin-linux-user-input[data-user-id="u-alice"]').value; }, inForce: "al" },
  { name: "Linux account: a first one", osUsers: true, run: function () { return linuxField("u-bob", "bo"); },
    question: null, sent: ["PUT", "/api/admin/users/u-bob/linux-user", { linuxUser: "bo" }] },
  { name: "Linux account: the same one", osUsers: true, run: function () { return linuxField("u-alice", "al"); },
    question: null, sent: ["PUT", "/api/admin/users/u-alice/linux-user", { linuxUser: "al" }] },
  { name: "Linux account: outside os-users mode, where it gives no access", run: function () { return linuxField("u-alice", ""); },
    question: null, sent: ["PUT", "/api/admin/users/u-alice/linux-user", { linuxUser: "" }] },

  { name: "permissions: two that stop running work", run: function () { return permissions(["terminal", "scheduledTasks"]); },
    question: "Take Terminal and Scheduled Tasks away from carl? What is running with them in their name stops. " + AGAIN,
    button: "Take away", sent: ["PUT", "/api/admin/users/u-carl/permissions", { permissions: perms({ terminal: false, scheduledTasks: false }) }],
    failure: "refused", shown: shownPermissions, inForce: "terminal,fileBrowser,createProject,skills,scheduledTasks" },
  { name: "permissions: one that runs nothing", run: function () { return permissions(["fileBrowser"]); },
    question: "Take File Browser away from carl? They can no longer use it.",
    button: "Take away", sent: ["PUT", "/api/admin/users/u-carl/permissions", { permissions: perms({ fileBrowser: false }) }],
    shown: shownPermissions, inForce: "terminal,fileBrowser,createProject,skills,scheduledTasks" },
  { name: "permissions: one of each kind", run: function () { return permissions(["terminal", "fileBrowser"]); },
    question: "Take Terminal and File Browser away from carl? They can no longer use them. What is running with Terminal in their name stops. " + AGAIN,
    button: "Take away", sent: ["PUT", "/api/admin/users/u-carl/permissions", { permissions: perms({ terminal: false, fileBrowser: false }) }],
    shown: shownPermissions, inForce: "terminal,fileBrowser,createProject,skills,scheduledTasks" },
  { name: "permissions: one given", run: function () { return permissions(["deleteProject"]); },
    question: null, sent: ["PUT", "/api/admin/users/u-carl/permissions", { permissions: perms({ deleteProject: true }) }] },
  { name: "permissions: saved unchanged", run: function () { return permissions([]); },
    question: null, sent: ["PUT", "/api/admin/users/u-carl/permissions", { permissions: perms() }] },

  { name: "project list: made private", run: function () { return projectsTab(".admin-vis-select", "private"); },
    question: PRIVATE_Q, button: "Make private", sent: ["PUT", P + "/visibility", { visibility: "private" }], failure: "refused",
    shown: function () { return q(".admin-vis-select").value; }, inForce: "public" },
  { name: "project list: made public", world: { access: PRIVATE }, run: function () { return projectsTab(".admin-vis-select", "public"); },
    question: null, sent: ["PUT", P + "/visibility", { visibility: "public" }] },
  { name: "project list: another owner", world: { access: OWNED }, run: function () { return projectsTab(".admin-owner-select", "u-bob"); },
    question: "Change the owner of Alpha from alice (al) to bob? " + TAIL, button: "Change owner",
    sent: ["PUT", P + "/owner", { userId: "u-bob" }], failure: "refused",
    shown: function () { return q(".admin-owner-select").value; }, inForce: "u-alice" },
  { name: "project list: no owner any more", world: { access: OWNED }, run: function () { return projectsTab(".admin-owner-select", ""); },
    question: "Remove alice (al) as the owner of Alpha? " + TAIL, button: "Remove owner",
    sent: ["PUT", P + "/owner", { userId: null }], shown: function () { return q(".admin-owner-select").value; }, inForce: "u-alice" },
  { name: "project list: a first owner", run: function () { return projectsTab(".admin-owner-select", "u-bob"); },
    question: null, sent: ["PUT", P + "/owner", { userId: "u-bob" }] },

  { name: "project access dialog: two people taken off", world: { access: PRIVATE }, run: function () { return projectUsers(["u-alice", "u-carl"]); },
    question: "Remove alice and carl from Alpha? What is running there in their name stops. Nothing is deleted, and it can be started again when the access is back.",
    button: "Remove from project", sent: ["PUT", P + "/users", { allowedUsers: [] }], failure: "refused",
    shown: function () { return checkedValues(".admin-user-check input"); }, inForce: "u-alice,u-carl" },
  { name: "project access dialog: a person added", world: { access: PRIVATE }, run: function () { return projectUsers(["u-bob"]); },
    question: null, sent: ["PUT", P + "/users", { allowedUsers: ["u-alice", "u-bob", "u-carl"] }] },

  { name: "access popover: made private", run: function () { return popoverVisibility("private"); },
    question: PRIVATE_Q, button: "Make private", sent: ["PUT", P + "/visibility", { visibility: "private" }],
    failure: "Failed to update project visibility", shown: shownVisibility, inForce: "public" },
  { name: "access popover: made public", world: { access: PRIVATE }, run: function () { return popoverVisibility("public"); },
    question: null, sent: ["PUT", P + "/visibility", { visibility: "public" }] },
  { name: "access popover: a person taken off", world: { access: PRIVATE }, run: function () { return popoverUser("u-alice"); },
    question: "Remove alice from Alpha? What is running there in their name stops. Nothing is deleted, and it can be started again when the access is back.",
    button: "Remove from project", sent: ["PUT", P + "/users", { allowedUsers: ["u-ada", "u-carl"] }],
    failure: "Failed to update allowed users",
    shown: function () { return checkedValues(".project-access-user-item input", "uid"); }, inForce: "u-ada,u-alice,u-carl" },
  { name: "access popover: a person added", world: { access: PRIVATE }, run: function () { return popoverUser("u-bob"); },
    question: null, sent: ["PUT", P + "/users", { allowedUsers: ["u-ada", "u-alice", "u-bob", "u-carl"] }] },
  { name: "access popover: an administrator taken off, who keeps access", world: { access: PRIVATE }, run: function () { return popoverUser("u-ada"); },
    question: null, sent: ["PUT", P + "/users", { allowedUsers: ["u-alice", "u-carl"] }] },

  { name: "hand-over in Project Settings: another owner", world: { access: OWNED }, run: function () { return handOver("u-bob"); },
    question: "Change the owner of Alpha from alice (al) to bob? " + TAIL, button: "Change owner",
    sent: ["WS", { type: "transfer_project_owner", slug: "alpha", userId: "u-bob" }] },
  { name: "hand-over in Project Settings: by an owner who is no administrator", world: { access: OWNED }, run: function () { return handOver("u-bob", "u-alice"); },
    question: "Change the owner of Alpha from alice to bob? " + TAIL, button: "Change owner",
    sent: ["WS", { type: "transfer_project_owner", slug: "alpha", userId: "u-bob" }] },
  { name: "hand-over in Project Settings: a first owner", run: function () { return handOver("u-bob"); },
    question: null, sent: ["WS", { type: "transfer_project_owner", slug: "alpha", userId: "u-bob" }] },
  { name: "hand-over in Project Settings: the same owner", world: { access: OWNED }, run: function () { return handOver("u-alice"); },
    question: null, sent: ["WS", { type: "transfer_project_owner", slug: "alpha", userId: "u-alice" }] },
];

var DECLINES = [
  { name: "Cancel", act: function () { q("#confirm-modal .confirm-cancel").click(); } },
  { name: "the close control", act: function () { q("#confirm-modal .overlay-close").click(); } },
  { name: "Escape", act: function () { doc.body.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } },
  { name: "the scrim", act: function () { q("#confirm-modal .overlay-modal-backdrop").click(); } },
];

test.before(async function () {
  installPage();
  modules.admin = await load("admin.js");
  modules.access = await load("sidebar-project-access.js");
  modules.settings = await load("project-settings.js");
  modules.store = (await load("store.js")).store;
  freshWorld();
  global.fetch = answer;
  // Opening Project Settings closes the file viewer.
  (await load("filebrowser.js")).initFileBrowser({ fileViewerEl: doc.getElementById("file-viewer"), connected: false });
  anchor = doc.body.appendChild(doc.createElement("button"));
  modules.access.configureProjectAccess({ projectName: function () { return "Alpha"; } });
  modules.settings.initProjectSettings({
    connected: true,
    ws: { send: function (text) { world.sent.push(["WS", JSON.parse(text)]); } },
  });
});

async function ask(row, over) {
  closeAll();
  freshWorld(Object.assign({}, row.world, over));
  global.fetch = answer;
  modules.store.set({ isOsUsers: !!row.osUsers });
  await row.run();
}

test("a change that takes something away is asked first, and one that only gives is not", async function (t) {
  for (var row of ROWS) {
    await t.test(row.name, async function () {
      if (row.question === null) {
        await ask(row);
        await until(function () { return world.sent.length === 1; }, "the change");
        assert.equal(confirmBox(), null, "nothing is asked");
        assert.deepEqual(world.sent, [row.sent]);
        return;
      }
      for (var way of DECLINES) {
        await ask(row);
        await until(confirmBox, "the question");
        assert.equal(confirmBox().querySelector(".confirm-text").textContent, row.question);
        assert.equal(confirmBox().querySelector(".confirm-delete").textContent, row.button);
        assert.equal(q(".project-access-popover"), null, "nothing lies over the question");
        way.act();
        await settle();
        assert.equal(confirmBox(), null, way.name);
        assert.deepEqual(world.sent, [], way.name + ": nothing is sent");
        if (row.shown) {
          await until(function () { return row.shown() === row.inForce; }, way.name + ": the control shows " + row.inForce + ", not " + row.shown());
        }
      }
      await ask(row);
      await until(confirmBox, "the question");
      confirmBox().querySelector(".confirm-delete").click();
      await settle();
      assert.deepEqual(world.sent, [row.sent], "sent once");
      if (!row.failure) return;
      await ask(row, { fail: true });
      await until(confirmBox, "the question");
      confirmBox().querySelector(".confirm-delete").click();
      await until(function () { return doc.body.textContent.indexOf(row.failure) !== -1; }, "the failure is shown");
      if (row.shown) await until(function () { return row.shown() === row.inForce; }, "the control goes back");
      Array.prototype.forEach.call(doc.querySelectorAll(".overlay-stack .overlay-close"), function (b) { b.click(); });
      await new Promise(function (resolve) { setTimeout(resolve, 400); });
    });
  }
  closeAll();
});

test("Project Settings of a project the page is not on names no owner and offers no hand-over", async function () {
  closeAll();
  freshWorld({ access: OWNED });
  global.fetch = answer;
  modules.store.set({ currentSlug: "alpha", permissions: {}, currentProjectOwnerId: "u-alice" });
  modules.settings.openProjectSettings("beta", { slug: "beta", name: "Beta", projectOwnerId: "u-alice" });
  await settle();
  function shown() {
    assert.equal(q("#ps-owner-field").style.display, "");
    assert.equal(q("#ps-owner-name").textContent, "Open this project to see or change its owner.");
    assert.equal(q("#ps-transfer-btn").style.display, "none");
    assert.ok(q("#ps-transfer-form").classList.contains("hidden"));
  }
  shown();
  // An owner change of the project the page is on says nothing about this one.
  modules.settings.handleProjectOwnerChanged({ ownerId: "u-bob", ownerName: "bob" });
  shown();
});

// --- What the page says when the access to the project's files did not follow ---

var TOLD = {
  kept: [{ people: ["<img src=x> (bob)", "Carl (carl)"], reason: "setfacl is not installed" }],
  notGiven: [{ people: ["Dan (dan)"], reason: "the link /x belongs to another account." }, { people: [], reason: "setfacl did not end in 30 seconds" }],
  leftOut: { count: 12, entries: [{ name: "build/out.log", owner: "root" }, { name: "b", owner: "uid 7" }] },
};
var CARD_TEXT = [
  "<img src=x> (bob) and Carl (carl) can still open the files of Alpha on this host.",
  "The access could not be taken away: setfacl is not installed. When that is solved, add them to the project and remove them again.",
  "Dan (dan) did not get access to the files of Alpha: the link /x belongs to another account.",
  "It could not be checked who has access to the files of Alpha: setfacl did not end in 30 seconds.",
  "12 files of Alpha belong to other accounts and were not shared, for example build/out.log (root), b (uid 7). To share one, give it to the project's owner with chown.",
];

function cards() { return doc.querySelectorAll(".overlay-stack .file-access-notice:not(.hide)"); }
function cardText(card) { return Array.prototype.map.call(card.querySelectorAll(".overlay-text"), function (el) { return el.textContent; }); }
async function clearCards() {
  Array.prototype.forEach.call(doc.querySelectorAll(".overlay-stack .overlay-close"), function (b) { b.click(); });
  await new Promise(function (resolve) { setTimeout(resolve, 400); });
}
function added(mode) {
  return function () {
    modules.projects.setCachedProjects([{ slug: "alpha", title: "Alpha" }]);
    modules.projects.handleAddProjectResult(Object.assign({ type: "add_project_result", ok: true, existing: mode }, { slug: "alpha" }, world.fileAccess && { fileAccess: world.fileAccess }));
  };
}

var TELLING = [
  "project list: another owner", "project list: made private", "project list: made public",
  "project access dialog: two people taken off", "project access dialog: a person added",
  "access popover: made private", "access popover: made public", "access popover: a person taken off", "access popover: a person added",
].map(function (name) { return ROWS.find(function (row) { return row.name === name; }); }).concat([
  { name: "a project added, created or cloned", question: null, run: added(true) },
  { name: "the message of its own, as after a hand-over", question: null, run: function () {
    modules.projects.setCachedProjects([{ slug: "alpha", title: "Alpha" }]);
    if (world.fileAccess) modules.messages.processMessage({ type: "project_file_access", slug: "alpha", fileAccess: world.fileAccess });
  } },
]);

test("what did not follow is said in one card that stays until it is closed", async function (t) {
  modules.projects = await load("app-projects.js");
  modules.messages = await load("app-messages.js");
  modules.projects.initProjects();
  modules.admin.initAdmin({ projectList: [{ slug: "alpha", title: "Alpha" }] });
  async function make(row, told) {
    closeAll();
    await clearCards();
    await ask(row, { fileAccess: told });
    if (row.question === null) return;
    await until(confirmBox, "the question");
    confirmBox().querySelector(".confirm-delete").click();
  }
  for (var row of TELLING) {
    await t.test(row.name, async function () {
      await make(row, TOLD);
      await until(function () { return cards().length; }, "the card");
      await settle();
      assert.equal(cards().length, 1);
      assert.deepEqual(cardText(cards()[0]), CARD_TEXT);
      assert.equal(cards()[0].querySelector("img"), null, "names are text");
      assert.equal(cards()[0].getAttribute("data-severity"), "warn");
      assert.ok(cards()[0].querySelector(".overlay-close"));
      await make(row, undefined);
      await settle();
      assert.equal(cards().length, 0, "nothing is told");
    });
  }
  closeAll();
  await clearCards();
});

test("the card stays when other messages arrive, and on another project, until it is closed", async function (t) {
  var notice = await load("file-access-notice.js");
  var toast = (await load("utils.js")).showToast;
  var width = win.innerWidth;
  function others() {
    return Array.prototype.map.call(doc.querySelectorAll(".overlay-stack .overlay:not(.hide):not(.file-access-notice)"), function (el) { return el.textContent; });
  }
  for (var row of [{ name: "on a phone", width: 390, shown: ["five"] }, { name: "on a wide page", width: 1280, shown: ["three", "four", "five"] }]) {
    await t.test(row.name, async function () {
      await clearCards();
      win.sessionStorage.clear();
      Object.defineProperty(win, "innerWidth", { value: row.width, configurable: true, writable: true });
      notice.showFileAccess(TOLD, "Alpha");
      ["one", "two", "three", "four"].forEach(function (text) { toast(text); });
      toast("five", "error");
      // Beside the card, the newest of the others is shown as ever.
      assert.deepEqual(others(), row.shown);
      await new Promise(function (resolve) { setTimeout(resolve, 2000); });
      assert.equal(cards().length, 1);
      // A page that is loaded again, as for somebody sent to another project.
      doc.getElementById("overlay-stack").innerHTML = "";
      notice.restoreFileAccessNotices();
      assert.equal(cards().length, 1);
      assert.deepEqual(cardText(cards()[0]), CARD_TEXT);
      cards()[0].querySelector(".overlay-close").click();
      await new Promise(function (resolve) { setTimeout(resolve, 400); });
      notice.restoreFileAccessNotices();
      assert.equal(cards().length, 0, "a closed card does not come back");
    });
  }
  Object.defineProperty(win, "innerWidth", { value: width, configurable: true, writable: true });
});

var STILL = [
  { name: "two named people", stillOpen: { people: ["Bob (bob)", "Carl (carl)"], count: 2, public: false },
    says: "Bob (bob) and Carl (carl) can still open its files on this host afterwards. If you do not want that, take them off the project first." },
  { name: "a public project", stillOpen: { people: ["a (a)", "b (b)", "c (c)", "d (d)", "e (e)"], count: 8, public: true },
    says: "a (a), b (b), c (c), d (d), e (e) and 3 more can still open its files on this host afterwards. If you do not want that, make it private first." },
  { name: "nobody else", says: null },
];

test("the question before a project is removed says who can still open its files", async function (t) {
  for (var row of STILL) {
    for (var count of [0, 2]) {
      await t.test(row.name + (count ? ", with schedules" : ""), async function () {
        closeAll();
        modules.projects.handleRemoveProjectCheckResult({ slug: "alpha", name: "Alpha", count: count, stillOpen: row.stillOpen });
        var box = await (async function () {
          var selector = count ? ".remove-project-task-dialog" : "#confirm-modal";
          await until(function () { return q(selector); }, "the question");
          return q(selector);
        })();
        if (count) {
          var said = box.querySelector(".remove-project-still-open");
          assert.equal(said && said.textContent, row.says);
        } else {
          assert.equal(box.querySelector(".confirm-text").textContent,
            'Remove "Alpha"? You can re-add it later.' + (row.says ? "\n\n" + row.says : ""));
        }
        var close = box.querySelector("#rpt-cancel-btn, .confirm-cancel");
        close.click();
        await settle();
      });
    }
  }
});

// name: what the Owner field reads, null while it is hidden. transfer: whether
// the hand-over is offered. then: the same after project_owner_changed.
var OWNER_ROWS = [
  { name: "the owner, who is no administrator", me: "u-alice", owner: "u-alice", shows: { name: "alice", transfer: true } },
  { name: "an administrator who is not the owner", me: "u-root", owner: "u-alice", shows: { name: "alice", transfer: true } },
  { name: "an administrator, no owner", me: "u-root", owner: null, shows: { name: "Not set", transfer: true } },
  { name: "another member", me: "u-bob", owner: "u-alice", shows: { name: "alice", transfer: false } },
  { name: "another member, no owner", me: "u-bob", owner: null, shows: { name: "Not set", transfer: false } },
  { name: "one person on the console", me: "u-alice", owner: "u-alice", people: ["u-alice"], shows: { name: null } },
  { name: "a list that could not be loaded", me: "u-root", owner: "u-alice", world: { listFails: true }, shows: { name: null } },
  { name: "ownership locked, the owner", me: "u-alice", owner: "u-alice", locked: true, shows: { name: "alice", transfer: false } },
  { name: "ownership locked, an administrator", me: "u-root", owner: "u-alice", locked: true, shows: { name: "alice", transfer: false } },
  { name: "the owner who has just handed over", me: "u-alice", owner: "u-alice", shows: { name: "alice", transfer: true },
    then: { owner: "u-bob", shows: { name: "bob", transfer: false } } },
  { name: "the new owner, panel open", me: "u-bob", owner: "u-alice", shows: { name: "alice", transfer: false },
    then: { owner: "u-bob", shows: { name: "bob", transfer: true } } },
];

test("Project Settings name the owner and offer the hand-over to who may make it", async function (t) {
  for (var row of OWNER_ROWS) {
    await t.test(row.name, async function () {
      closeAll();
      freshWorld(row.world);
      if (row.people) world.users = world.users.filter(function (u) { return row.people.indexOf(u.id) !== -1; });
      global.fetch = answer;
      async function reads(shows) {
        await settle();
        assert.equal(q("#ps-owner-field").style.display, shows.name === null ? "none" : "");
        if (shows.name === null) return;
        assert.equal(q("#ps-owner-name").textContent, shows.name);
        assert.equal(offersHandOver(), shows.transfer, "Transfer");
        assert.equal(q("#ps-owner-locked-hint").classList.contains("hidden"), !row.locked, "the locked hint");
        assert.ok(q("#ps-transfer-form").classList.contains("hidden"), "no form is open");
        if (!shows.transfer) return;
        q("#ps-transfer-btn").click();
        await settle();
        var listed = Array.prototype.map.call(q("#ps-transfer-select").options, function (o) { return o.value; });
        assert.deepEqual(listed, world.users.map(function (u) { return u.id; }), "the form lists the people");
      }
      openSettings("alpha", row.me, row.owner, row.locked);
      assert.equal(q("#ps-owner-field").style.display, "none", "hidden until the list is there");
      await reads(row.shows);
      if (!row.then) return;
      // What app-messages.js does with project_owner_changed.
      modules.store.set({ currentProjectOwnerId: row.then.owner });
      modules.settings.handleProjectOwnerChanged({ ownerId: row.then.owner });
      await reads(row.then.shows);
    });
  }
  closeAll();
});

// --- The permissions dialog against the real admin route ---

function realAdmin(osUsers) {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "console-permissions-dialog-"));
  fs.mkdirSync(path.join(home, "console"), { recursive: true, mode: 0o700 });
  Object.keys(require.cache).forEach(function (key) {
    if (key.indexOf(LIB + path.sep) === 0) delete require.cache[key];
  });
  var saved = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  try {
    var users = require("../lib/users");
    var auth = require("../lib/server-auth").attachAuth({
      users: users, smtp: require("../lib/smtp"), pages: require("../lib/pages"), tlsOptions: null, osUsers: osUsers,
      provisionLinuxUser: function () { return { ok: false }; }, onUserProvisioned: null,
    });
    var admin = require("../lib/server-admin").attachAdmin({
      users: users, smtp: require("../lib/smtp"), getMultiUserFromReq: auth.getMultiUserFromReq,
      projects: new Map(), osUsers: osUsers, tlsOptions: null, portNum: 0,
      provisionLinuxUser: function () { return { ok: false }; },
      revokeUserTokens: auth.revokeUserTokens, isUserLockedOut: auth.isUserLockedOut, unlockUser: auth.unlockUser,
    });
    var server = http.createServer(function (req, res) {
      var url = req.url.split("?")[0];
      // The dialog's page also asks who is signed in.
      if (url === "/api/me") { res.end(JSON.stringify({ user: auth.getMultiUserFromReq(req) })); return; }
      if (auth.handleRequest(req, res, url) || admin.handleRequest(req, res, url)) return;
      res.writeHead(404);
      res.end("{}");
    });
    return { home: home, users: users, auth: auth, server: server };
  } finally {
    if (saved === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = saved;
  }
}

function fetchVia(server, cookie, sent) {
  return function (url, opts) {
    var method = (opts && opts.method) || "GET";
    if (method !== "GET") sent.push(method + " " + url);
    return new Promise(function (resolve, reject) {
      var payload = opts && opts.body ? opts.body : null;
      var headers = { Cookie: cookie, "Content-Type": "application/json" };
      if (payload) headers["Content-Length"] = Buffer.byteLength(payload);
      var req = http.request({ host: "127.0.0.1", port: server.address().port, method: method, path: url, headers: headers }, function (res) {
        var chunks = [];
        res.on("data", function (c) { chunks.push(c); });
        res.on("end", function () {
          var parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve({ ok: res.statusCode === 200, json: function () { return Promise.resolve(parsed); } });
        });
      });
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  };
}

var DIALOG_ROWS = [
  { name: "a user without stored permissions", who: "plain" },
  { name: "a user with stored permissions", who: "stored" },
  { name: "a person with a Linux account in os-users mode", who: "linux", osUsers: true,
    says: "linux has every permission through their Linux account, so there is nothing to change here." },
  { name: "a person with a Linux account outside os-users mode", who: "linux" },
];

// The store accepts only an account that exists on this host.
var ACCOUNT = os.userInfo().username;

test("the permissions dialog starts from what the server says is in force", async function (t) {
  for (var row of DIALOG_ROWS) {
    await t.test(row.name, async function () {
      closeAll();
      var env = realAdmin(!!row.osUsers);
      await new Promise(function (resolve) { env.server.listen(0, "127.0.0.1", resolve); });
      try {
        var root = env.users.createAdmin({ username: "root", pin: "123456" }).user;
        var target = env.users.createUser({ username: row.who, pin: "123456" }).user;
        if (row.who === "stored") env.users.updateUserPermissions(target.id, { terminal: true, fileBrowser: false });
        if (row.who === "linux") assert.deepEqual(env.users.updateLinuxUser(target.id, ACCOUNT), { ok: true });
        var record = function () { return env.users.findUserById(target.id); };
        var before = env.users.getEffectivePermissions(record(), !!row.osUsers);
        var storedBefore = record().permissions;
        var sent = [];
        global.fetch = fetchVia(env.server, env.auth.createMultiUserSession(root.id).cookie.split(";")[0], sent);
        await adminSection("admin-users", ".admin-perms-btn");
        section.querySelector('.admin-perms-btn[data-user-id="' + target.id + '"]').click();
        await until(function () { return q(".admin-perm-toggle"); }, "the permissions dialog");
        var shown = {};
        Array.prototype.forEach.call(doc.querySelectorAll(".admin-perm-toggle"), function (box) { shown[box.dataset.perm] = box.checked; });
        assert.deepEqual(shown, before);
        if (row.says) {
          assert.equal(q(".admin-modal .admin-modal-desc").textContent, row.says);
          assert.equal(q("#admin-perms-save"), null, "nothing to save");
          assert.equal(q(".admin-perm-toggle:not([disabled])"), null);
          assert.deepEqual(sent, []);
          assert.deepEqual(record().permissions, storedBefore);
          return;
        }
        q("#admin-perms-save").click();
        await until(function () { return !q(".admin-perm-toggle"); }, "saved");
        assert.equal(confirmBox(), null, "nothing is asked");
        assert.deepEqual(env.users.getEffectivePermissions(record(), !!row.osUsers), before);
      } finally {
        closeAll();
        env.server.closeAllConnections();
        env.server.close();
        fs.rmSync(env.home, { recursive: true, force: true });
      }
    });
  }
});
