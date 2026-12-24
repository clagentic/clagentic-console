"use strict";
// What happens to a terminal while it is still opening, through a real
// Clagentic: Console server with real sign-ins and sockets. The process of a
// terminal is held still (SIGSTOP) while a row acts, so that the terminal is
// opening for certain. Linux only.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var harness = require("./access-harness");

var LINUX = process.platform !== "linux" && "reads /proc";
var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-opening-"));
// A shell that leaves a mark when it is started, so that a row can tell whether
// one ever was.
var STARTED = path.join(SANDBOX, "started");
var MARKING_SHELL = path.join(SANDBOX, "marking-shell");
fs.writeFileSync(MARKING_SHELL, "#!/bin/sh\necho started >> '" + STARTED + "'\necho opened\nsleep 30\n", { mode: 0o755 });

var PERMS = { terminal: true };
var ROWS = ["closes", "noterm", "removed", "deleted", "gone", "unasked"];

var server = null;
var access = {};
// Every process held still, so that a failing row leaves none behind.
var held = [];

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function until(predicate, label) {
  for (var i = 0; i < 500; i++) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error("timed out waiting for " + label);
}

function statOf(pid) {
  try {
    var stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    var fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return { state: fields[0], ppid: Number(fields[1]) };
  } catch (e) {
    return null;
  }
}

// The processes that hold terminals for this one.
function hosts() {
  return fs.readdirSync("/proc").filter(function (n) { return /^\d+$/.test(n); }).map(Number).filter(function (pid) {
    var stat = statOf(pid);
    if (!stat || stat.ppid !== process.pid || stat.state === "Z") return false;
    try {
      return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").indexOf("terminal-host.js") !== -1;
    } catch (e) {
      return false;
    }
  });
}

function id(key) { return server.people[key].id; }

async function admin(method, urlPath, body) {
  var res = await server.request(method, urlPath, "admin", body);
  assert.equal(res.status, 200, method + " " + urlPath + ": " + res.body);
}

test.before(async function () {
  if (LINUX) return;
  process.env.SHELL = "/bin/bash";
  var people = ["admin", "typist", "many"].concat(ROWS);
  server = await harness.start({
    users: people.map(function (key) { return { key: key, username: key, role: key === "admin" ? "admin" : "user", permissions: PERMS }; }),
    projects: people.map(function (key) { return { slug: "p-" + key, visibility: "private", ownerKey: "admin", allowedKeys: [key] }; }),
    serverOpts: {
      onGetProjectAccess: function (slug) { return access[slug] ? Object.assign({ slug: slug }, access[slug]) : { error: "Project not found" }; },
      onSetProjectAllowedUsers: function (slug, allowed) { access[slug].allowedUsers = allowed; return { ok: true }; },
    },
  });
  people.forEach(function (key) {
    access["p-" + key] = { visibility: "private", ownerId: id("admin"), allowedUsers: [id(key)] };
  });
});

test.afterEach(function () {
  held.splice(0).forEach(function (pid) {
    if (hosts().indexOf(pid) !== -1) process.kill(pid, "SIGCONT");
  });
});

test.after(async function () {
  if (server) await server.stop();
});

async function open(slug, key) {
  var page = await server.connect(slug, key);
  assert.equal(page.ok, true, key + " opens " + slug + ": " + page.status);
  return page;
}

// Asks for a terminal and holds its process still before it has started a shell.
async function openingTerminal(page) {
  var before = hosts();
  var seen = page.inbox.length;
  page.send({ type: "term_create", cols: 40, rows: 10, requestId: "t" });
  var answer = await page.waitFor(function (m) { return (m.type === "term_created" || m.type === "term_error") && page.inbox.indexOf(m) >= seen; });
  assert.equal(answer.type, "term_created", answer.error);
  // A process just started can take a moment to read as one in /proc.
  var started = function () { return hosts().filter(function (pid) { return before.indexOf(pid) === -1; }); };
  await until(function () { return started().length > 0; }, "the terminal to have a process of its own");
  var host = started()[0];
  process.kill(host, "SIGSTOP");
  held.push(host);
  return { id: answer.id, host: host };
}

function outputOf(page) {
  return page.inbox.filter(function (m) { return m.type === "term_output"; }).map(function (m) { return m.data; }).join("");
}

async function terminalsOf(slug) {
  var page = await open(slug, "admin");
  var list = await page.waitFor(function (m) { return m.type === "term_list"; });
  page.ws.close();
  return list.terminals;
}

test("what is typed and the last size reach a terminal that is still opening, in order", { skip: LINUX }, async function () {
  var page = await open("p-typist", "typist");
  var t = await openingTerminal(page);
  page.send({ type: "term_input", id: t.id, data: "echo one-$((1+0)); " });
  page.send({ type: "term_resize", id: t.id, cols: 90, rows: 20 });
  page.send({ type: "term_input", id: t.id, data: "echo two-$((1+1)); " });
  page.send({ type: "term_resize", id: t.id, cols: 111, rows: 33 });
  page.send({ type: "term_input", id: t.id, data: "stty size\r" });
  await sleep(200);
  process.kill(t.host, "SIGCONT");
  await until(function () { return /one-1[\s\S]*two-2[\s\S]*33 111/.test(outputOf(page)); }, "the answers in order");
  page.send({ type: "term_close", id: t.id });
});

// Each row takes the terminal away while it is opening. `refused`: the page is
// told why, as at a refusal.
var WAYS = [
  { id: "the page closes it", key: "closes", act: function (page, t) { page.send({ type: "term_close", id: t.id }); } },
  { id: "the person loses the permission", key: "noterm",
    act: function () { return admin("PUT", "/api/admin/users/" + id("noterm") + "/permissions", { permissions: {} }); } },
  { id: "the person loses the project", key: "removed",
    act: function () { return admin("PUT", "/api/admin/projects/p-removed/users", { allowedUsers: [] }); } },
  { id: "the person's account is deleted", key: "deleted",
    act: function () { return admin("DELETE", "/api/admin/users/" + id("deleted")); } },
  { id: "the project is removed", key: "gone", act: function () { server.relay.removeProject("p-gone"); } },
  // Nothing looks over what is open here: only the question at the start does.
  { id: "the permission is gone when its shell is about to start", key: "unasked", refused: true,
    act: function () {
      var users = require("../lib/users");
      var data = users.loadUsers();
      data.users.filter(function (u) { return u.id === id("unasked"); })[0].permissions = {};
      users.saveUsers(data);
    } },
];

WAYS.forEach(function (row) {
  test("no shell is started and nothing is shown when " + row.id, { skip: LINUX }, async function () {
    var slug = "p-" + row.key;
    var page = await open(slug, row.key);
    fs.writeFileSync(STARTED, "");
    var t;
    process.env.SHELL = MARKING_SHELL;
    try {
      t = await openingTerminal(page);
    } finally {
      process.env.SHELL = "/bin/bash";
    }
    await row.act(page, t);
    await sleep(200);
    process.kill(t.host, "SIGCONT");
    await until(function () { return hosts().indexOf(t.host) === -1; }, "the terminal's process to end");
    await sleep(300);
    assert.equal(fs.readFileSync(STARTED, "utf8"), "", "no shell was started");
    assert.equal(outputOf(page), "", "nothing reached the person");
    if (row.key !== "gone") assert.deepEqual(await terminalsOf(slug), [], "the project has no terminal");
    if (row.refused) {
      assert.ok(page.inbox.some(function (m) { return m.type === "term_closed" && m.id === t.id; }), "the tab is taken away");
      await page.waitFor(function (m) { return m.type === "term_error" && m.error === "Terminal access is not permitted"; });
    }
  });
});

test("terminals that are still opening count towards the limit", { skip: LINUX }, async function () {
  var page = await open("p-many", "many");
  var opening = [];
  for (var i = 0; i < 10; i++) opening.push(await openingTerminal(page));
  var before = page.inbox.length;
  page.send({ type: "term_create", cols: 40, rows: 10, requestId: "eleventh" });
  await until(function () {
    return page.inbox.slice(before).some(function (m) { return m.type === "term_error" && /limit reached/.test(m.error); });
  }, "the refusal");
  assert.equal(hosts().length, 10);
  opening.forEach(function (t) {
    process.kill(t.host, "SIGCONT");
    page.send({ type: "term_close", id: t.id });
  });
  await until(function () { return hosts().length === 0; }, "the terminals' processes to end");
});
