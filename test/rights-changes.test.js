"use strict";
// A change of a person's rights reaches what is open and running: their pages,
// sessions, terminals, loops, schedules and logins. A real Clagentic: Console
// server with real sign-ins, sockets, project contexts, SDK bridge and Claude
// adapter; only the Claude Agent SDK is the stand-in in
// test/fixtures/fake-agent-sdk, whose turn stays open until it is ended.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");
var WebSocket = require("ws");

nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

var harness = require("./access-harness");

var PIN = "123456";
var NEW_PIN = "654321";

// Each row that takes something away has its own person, so rows do not meet.
var PEOPLE = ["deleted", "removed", "closed", "handed", "noterm", "nosched", "starter", "bridge", "pins", "reset", "unread", "owner", "member", "watcher", "moved", "queued", "resumer", "rewound", "pushed", "later"];
var PERMS = { terminal: true, scheduledTasks: true };

function project(slug, extra) {
  return Object.assign({ slug: slug, visibility: "public", ownerKey: "admin" }, extra || {});
}

var PROJECTS = [
  project("keep"),
  project("p-deleted"),
  project("p-removed", { visibility: "private", allowedKeys: ["removed", "alice"] }),
  { slug: "p-removed--wt", parent: "p-removed" },
  project("p-closed"),
  project("p-handed", { visibility: "private", ownerKey: "handed", allowedKeys: ["alice"] }),
  project("p-noterm"),
  project("p-nosched"),
  project("p-starter"),
  project("p-bridge"),
  project("p-unread"),
  project("p-kept", { ownerKey: "owner" }),
  project("p-watch", { files: { "seen.txt": "one\n" } }),
  project("p-moved", { visibility: "private", ownerKey: "moved", allowedKeys: ["alice"] }),
  project("p-queue", { visibility: "private", allowedKeys: ["queued", "alice"] }),
  project("p-resume"),
  project("p-rewind"),
  project("p-push", { visibility: "private", allowedKeys: ["pushed"] }),
  project("p-later"),
  project("p-wiz"),
];

var server = null;
var ctxs = {};
var access = {};
var lookupBroken = false;
var pushes = [];

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function until(predicate, label) {
  for (var i = 0; i < 100; i++) {
    if (predicate()) return;
    await sleep(30);
  }
  throw new Error("timed out waiting for " + label);
}

function id(key) { return server.people[key].id; }

function usersFile() { return path.join(server.home, "console", "users.json"); }

function lookup(slug) {
  if (lookupBroken) throw new Error("the access record cannot be read");
  var record = access[slug === "p-removed--wt" ? "p-removed" : slug];
  return record ? Object.assign({ slug: slug }, record) : { error: "Project not found" };
}

test.before(async function () {
  var users = [{ key: "admin", username: "boss", role: "admin" }, { key: "alice", username: "alice", permissions: PERMS }];
  users.push({ key: "unsched", username: "unsched", permissions: PERMS });
  PEOPLE.forEach(function (key) { users.push({ key: key, username: key, permissions: PERMS }); });
  server = await harness.start({
    users: users,
    projects: PROJECTS,
    serverOpts: {
      onGetProjectAccess: lookup,
      onSetProjectVisibility: function (slug, visibility) { access[slug].visibility = visibility; return { ok: true }; },
      onSetProjectAllowedUsers: function (slug, allowed) { access[slug].allowedUsers = allowed; return { ok: true }; },
      onProjectOwnerChanged: function (slug, ownerId) { access[slug].ownerId = ownerId; },
    },
    beforeServer: function () {
      // Nothing leaves the machine; what would have is kept.
      require("web-push").sendNotification = function (sub, json) {
        var type = JSON.parse(json).type;
        if (type !== "test") pushes.push({ endpoint: sub.endpoint, type: type });
        return Promise.resolve();
      };
      var yoke = require("../lib/yoke");
      yoke.createAdapters = function (opts) {
        return { adapters: { claude: yoke.createAdapter({ vendor: "claude", cwd: opts.cwd }) }, auth: { claude: true } };
      };
      var authUsers = require("../lib/users");
      var data = authUsers.loadUsers();
      data.users.forEach(function (u) { u.pinHash = authUsers.hashPin(PIN); });
      authUsers.saveUsers(data);
    },
  });
  PROJECTS.forEach(function (p) {
    if (p.parent) return;
    access[p.slug] = {
      visibility: p.visibility,
      ownerId: id(p.ownerKey),
      allowedUsers: (p.allowedKeys || []).map(id),
    };
  });
  server.relay.forEachProject(function (ctx, slug) { ctxs[slug] = ctx; });
});

// Printed only if the process is still here a few seconds after the last test:
// what is keeping it, and which child processes are alive. Unref'd, so the note
// itself keeps nothing.
function reportLingering() {
  var children;
  try {
    children = fs.readdirSync("/proc/self/task").flatMap(function (tid) {
      return fs.readFileSync("/proc/self/task/" + tid + "/children", "utf8").split(" ").filter(Boolean);
    }).map(function (pid) {
      return pid + " " + fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0").join(" ").trim();
    });
  } catch (e) {
    children = "not readable: " + e.message;
  }
  process.stderr.write("still running after the last test: " +
    JSON.stringify({ resources: process.getActiveResourcesInfo(), children: children }) + "\n");
}

test.after(async function () {
  if (server) await server.stop();
  setTimeout(reportLingering, 3000).unref();
});

async function open(slug, key, opts) {
  var page = await server.connect(slug, key, opts);
  assert.equal(page.ok, true, key + " opens " + slug + ": " + page.status);
  return page;
}

function isClosed(page) { return page.ws.readyState !== WebSocket.OPEN; }

// A session of `key` in the project with a turn that is running.
async function runningSession(slug, key) {
  var sm = ctxs[slug].sm;
  var session = sm.createSessionRaw({ ownerId: id(key) });
  session.isProcessing = true;
  await ctxs[slug].sdk.startQuery(session, "go", undefined, null);
  await until(function () { return !!session.queryInstance; }, "the turn of " + key);
  return session;
}

function textsOf(session) {
  return session.history.filter(function (e) { return e.type === "error"; }).map(function (e) { return e.text; });
}

// The terminals a project has, as an administrator's new page is told them.
async function terminalOwners(slug) {
  var page = await open(slug, "admin");
  var list = await page.waitFor(function (m) { return m.type === "term_list"; });
  page.ws.close();
  return list.terminals.map(function (t) { return t.ownerUserId; });
}

async function openTerminal(page) {
  page.send({ type: "term_create", cols: 40, rows: 10, requestId: "t" });
  var answer = await page.waitFor(function (m) { return m.type === "term_created" || m.type === "term_error"; });
  assert.equal(answer.type, "term_created", answer.error);
}

async function admin(method, urlPath, body) {
  var res = await server.request(method, urlPath, "admin", body);
  assert.equal(res.status, 200, method + " " + urlPath + ": " + res.body);
}

// --- What is open and running ----------------------------------------------

var CHANGES = [
  { name: "the person is deleted", key: "deleted", slug: "p-deleted", gone: true,
    change: function () { return admin("DELETE", "/api/admin/users/" + id("deleted")); } },
  { name: "the person is removed from a private project", key: "removed", slug: "p-removed", gone: true, worktree: "p-removed--wt",
    change: function () { return admin("PUT", "/api/admin/projects/p-removed/users", { allowedUsers: [id("alice")] }); },
    back: function () { return admin("PUT", "/api/admin/projects/p-removed/users", { allowedUsers: [id("removed"), id("alice")] }); } },
  { name: "the project is made private without the person", key: "closed", slug: "p-closed", gone: true,
    change: async function () {
      await admin("PUT", "/api/admin/projects/p-closed/users", { allowedUsers: [id("alice")] });
      await admin("PUT", "/api/admin/projects/p-closed/visibility", { visibility: "private" });
    },
    back: function () { return admin("PUT", "/api/admin/projects/p-closed/visibility", { visibility: "public" }); } },
  { name: "the owner of a private project is changed", key: "handed", slug: "p-handed", gone: true,
    change: function () { return admin("PUT", "/api/admin/projects/p-handed/owner", { userId: id("admin") }); } },
  { name: "the ownership is handed over from a page", key: "moved", slug: "p-moved", gone: true,
    change: async function () {
      var page = await open("p-moved", "admin");
      page.send({ type: "transfer_project_owner", userId: id("admin") });
      await page.waitFor(function (m) { return m.type === "project_owner_changed"; });
      page.ws.close();
    } },
  { name: "the terminal permission is taken away", key: "noterm", slug: "p-noterm", gone: false,
    change: function () { return admin("PUT", "/api/admin/users/" + id("noterm") + "/permissions", { permissions: { fileBrowser: true, scheduledTasks: true } }); },
    back: function () { return admin("PUT", "/api/admin/users/" + id("noterm") + "/permissions", { permissions: PERMS }); } },
];

CHANGES.forEach(function (row) {
  test("when " + row.name + ", their page, turn and terminal follow and everybody else goes on", async function () {
    var page = await open(row.slug, row.key);
    var kept = await open("keep", row.key);
    var alice = await open(row.slug, "alice");
    var session = await runningSession(row.slug, row.key);
    var inWorktree = row.worktree ? await runningSession(row.worktree, row.key) : null;
    var others = await runningSession(row.slug, "alice");
    await openTerminal(page);
    await openTerminal(alice);
    // A person deleted loses every project.
    if (row.key === "deleted") kept.lost = true;

    await row.change();
    await sleep(200);

    var before = page.inbox.length;
    ctxs[row.slug].send({ type: "probe_after_change" });
    await alice.waitFor(function (m) { return m.type === "probe_after_change"; });
    await sleep(100);

    var terminals = await terminalOwners(row.slug);
    assert.equal(terminals.indexOf(id(row.key)), -1, "the person's terminal is closed");
    assert.notEqual(terminals.indexOf(id("alice")), -1, "the other terminal is left");
    assert.equal(isClosed(alice), false);
    assert.ok(others.queryInstance, "the other turn goes on");
    assert.equal(isClosed(kept), !!kept.lost, "the page in a project they keep");

    if (!row.gone) {
      assert.equal(isClosed(page), false);
      assert.ok(session.queryInstance, "the turn goes on");
      page.send({ type: "term_create", cols: 40, rows: 10 });
      await page.waitFor(function (m) { return m.type === "term_error"; });
      await givenBack(row);
      return;
    }
    assert.equal(isClosed(page), true, "the page is closed");
    assert.equal(page.inbox.slice(before).some(function (m) { return m.type === "probe_after_change"; }), false);
    [session, inWorktree].filter(Boolean).forEach(function (s) {
      assert.equal(s.queryInstance, null, "the turn ended");
      assert.ok(textsOf(s).some(function (t) { return /owner no longer has access/.test(t); }), "the session says why: " + textsOf(s).join(" | "));
    });
    if (row.back) await givenBack(row);
  });
});

// Once the right is back nothing has started by itself, and a new page, turn
// and terminal work.
async function givenBack(row) {
  var queries = (globalThis.__fakeAgentSdkQueries || []).length;
  await row.back();
  await sleep(200);
  assert.equal((globalThis.__fakeAgentSdkQueries || []).length, queries, "nothing started by itself");
  var page = await open(row.slug, row.key);
  await openTerminal(page);
  var session = await runningSession(row.slug, row.key);
  session.queryInstance.close();
}

test("the console's tools refuse a session's credential once its owner is deleted, and forget it", async function () {
  var credential = require("../lib/mcp-bridge-credential");
  var session = ctxs["p-bridge"].sm.createSessionRaw({ ownerId: id("bridge") });
  var token = credential.credentialFor("p-bridge", session);
  var headers = {};
  headers[credential.HEADER_NAME] = token;
  var ask = function () { return server.request("POST", "/p/p-bridge/api/mcp-bridge", null, { action: "list_tools" }, headers); };
  assert.equal((await ask()).status, 200);

  await admin("DELETE", "/api/admin/users/" + id("bridge"));

  assert.equal((await ask()).status, 401);
  assert.equal(credential.sessionFor("p-bridge", token), null);
});

test("nobody who keeps the right another way loses anything", async function () {
  var kept = [];
  for (var key of ["admin", "owner", "member"]) {
    var page = await open("p-kept", key);
    await openTerminal(page);
    kept.push({ key: key, page: page, session: await runningSession("p-kept", key) });
  }
  await admin("PUT", "/api/admin/projects/p-kept/users", { allowedUsers: [id("member")] });
  await admin("PUT", "/api/admin/projects/p-kept/visibility", { visibility: "private" });
  await sleep(200);
  var terminals = await terminalOwners("p-kept");
  kept.forEach(function (k) {
    assert.equal(isClosed(k.page), false, k.key);
    assert.ok(k.session.queryInstance, k.key + "'s turn goes on");
    assert.notEqual(terminals.indexOf(id(k.key)), -1, k.key + "'s terminal is left");
    k.session.queryInstance.close();
  });
});

test("a person created later under a deleted name gets nothing of the old sessions", async function () {
  var session = ctxs.keep.sm.createSessionRaw({ ownerId: id("watcher") });
  await admin("DELETE", "/api/admin/users/" + id("watcher"));
  var made = await server.request("POST", "/api/admin/users", "admin", { username: "watcher" });
  assert.equal(made.status, 200, made.body);
  var page = await open("keep", "admin");
  page.send({ type: "switch_session", id: session.localId });
  await page.waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
  page.send({ type: "message", text: "carry on" });
  await page.waitFor(function (m) { return m.type === "error" && /owner no longer has access/.test(m.text); });
  assert.equal(session.ownerId, id("watcher"));
  assert.notEqual(JSON.parse(made.body).user.id, session.ownerId);
});

test("the file watches end with the file browser permission, and the page stays", async function () {
  var page = await open("p-watch", "member");
  var file = path.join(server.dirs["p-watch"], "seen.txt");
  var changes = function () { return page.inbox.filter(function (m) { return m.type === "fs_file_changed"; }).length; };
  page.send({ type: "fs_watch", path: "seen.txt" });
  await sleep(200);
  fs.writeFileSync(file, "two\n");
  await until(function () { return changes() > 0; }, "the watched change");

  await admin("PUT", "/api/admin/users/" + id("member") + "/permissions", { permissions: { terminal: true } });
  var seen = changes();
  fs.writeFileSync(file, "three\n");
  await sleep(700);

  assert.equal(changes(), seen);
  assert.equal(isClosed(page), false);
});

// --- Turns -----------------------------------------------------------------

var STARTS = [
  { name: "the composer of an administrator", start: async function (s, slug) {
    var page = await open(slug, "admin");
    page.send({ type: "switch_session", id: s.localId });
    await page.waitFor(function (m) { return m.type === "session_switched" && m.id === s.localId; });
    page.send({ type: "message", text: "carry on" });
    await page.waitFor(function (m) { return m.type === "error" && /owner no longer has access/.test(m.text); });
  } },
  { name: "send-input", start: async function (s, slug) {
    var out = await server.relay.sessionInput.sendInput({ projectSlug: slug, sessionId: String(s.localId), prompt: "carry on" });
    assert.equal(out.ok, false);
    assert.match(out.reason, /owner no longer has access/);
  } },
  { name: "open-session from another session of the owner", start: async function (s, slug) {
    // A sender has to be live for its owner to be taken over.
    var sender = ctxs[slug].sm.createSessionRaw({ ownerId: s.ownerId });
    sender.isProcessing = true;
    var out = await server.relay.sessionInput.openSession({ projectSlug: slug, prompt: "carry on", senderProject: slug, senderSessionId: String(sender.localId) });
    assert.equal(out.ok, false);
    assert.match(out.reason, /owner no longer has access/);
  } },
  { name: "a scheduled text sent now", start: async function (s, slug) {
    var service = server.relay.scheduledInput;
    var made = service.create(slug, { target: { sessionId: String(s.localId), sessionIdKind: "console" }, session: s, kind: "once", text: "later", createdBy: "test", at: Date.now() + 3600000 });
    assert.equal(made.ok, true, made.reason);
    var out = await service.sendNow(slug, made.record.id, s);
    assert.equal(out.ok, false);
    assert.match(out.reason, /owner no longer has access/);
  } },
  { name: "the bridge's own start", start: async function (s, slug) {
    await ctxs[slug].sdk.startQuery(s, "carry on", undefined, null);
  } },
  { name: "a message pushed into the session", start: async function (s, slug) {
    ctxs[slug].sdk.pushMessage(s, "carry on");
  } },
];

test("a session whose owner has no access takes no turn, whoever asks and however", async function (t) {
  var session = ctxs["p-starter"].sm.createSessionRaw({ ownerId: id("starter") });
  access["p-starter"].visibility = "private";
  // The queries the refused text reached, whatever else the server started.
  var queries = function () {
    return (globalThis.__fakeAgentSdkQueries || []).filter(function (q) { return JSON.stringify(q.messages).indexOf("carry on") !== -1; }).length;
  };
  for (var i = 0; i < STARTS.length; i++) {
    await t.test(STARTS[i].name, async function () {
      var before = queries();
      var messages = session.history.filter(function (e) { return e.type === "user_message" && e.source; }).length;
      await STARTS[i].start(session, "p-starter");
      await sleep(100);
      assert.equal(queries(), before, "no query started");
      assert.equal(!!session.queryInstance, false);
      assert.equal(!!session.isProcessing, false);
      assert.equal(session.history.filter(function (e) { return e.type === "user_message" && e.source; }).length, messages, "nothing is recorded as delivered");
    });
  }
  assert.equal(session.ownerId, id("starter"), "nobody became the owner");
  access["p-starter"].visibility = "public";
  await ctxs["p-starter"].sdk.startQuery(session, "go", undefined, null);
  await until(function () { return !!session.queryInstance; }, "a turn once the right is back");
  session.queryInstance.close();
});

test("a scheduled text that falls due is not sent late, and stays to be sent by hand", async function () {
  var service = server.relay.scheduledInput;
  var session = ctxs["p-starter"].sm.createSessionRaw({ ownerId: id("starter") });
  access["p-starter"].visibility = "private";
  var target = { sessionId: String(session.localId), sessionIdKind: "console" };
  var once = service.create("p-starter", { target: target, session: session, kind: "once", text: "due", createdBy: "test", at: Date.now() });
  assert.equal(once.ok, true, once.reason);
  var listed = function () { return service.armedForSession("p-starter", session); };
  service.tick();
  await until(function () { return listed().some(function (r) { return !!r.notSent; }); }, "the text to be marked");
  assert.equal(listed()[0].notSent, "the owner of this session had no access to this project when it was due");
  assert.equal(listed()[0].firedCount, 0);

  access["p-starter"].visibility = "public";
  service.tick();
  await sleep(100);
  assert.equal(!!session.queryInstance, false, "nothing was sent by itself");
  var sent = await service.sendNow("p-starter", once.record.id, session);
  assert.equal(sent.ok, true, sent.reason);
  await until(function () { return !!session.queryInstance; }, "the text sent by hand");
  session.queryInstance.close();
});

// --- Loops and schedules ---------------------------------------------------

test("a running loop stops and a schedule says why once its person may no longer use scheduled tasks", async function () {
  var dir = server.dirs["p-nosched"];
  fs.mkdirSync(path.join(dir, ".claude", "loops", "loop_t"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "loops", "loop_t", "PROMPT.md"), "do it\n");
  fs.writeFileSync(path.join(dir, ".claude", "loops", "loop_t", "LOOP.json"), JSON.stringify({ loopMode: "simple" }));
  ["init -q", "-c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m start"].forEach(function (args) {
    childProcess.execFileSync("git", args.split(" "), { cwd: dir });
  });
  var ctx = ctxs["p-nosched"];
  ctx.importSchedule({ id: "loop_t", name: "task", source: "ralph", personId: id("nosched") });
  ctx.importSchedule({ id: "loop_s", name: "nightly", source: "schedule", linkedTaskId: "loop_t", cron: "0 0 1 1 *", personId: id("nosched") });

  var page = await open("p-nosched", "nosched");
  var watcher = await open("p-nosched", "admin");
  page.send({ type: "loop_registry_rerun", id: "loop_t" });
  await watcher.waitFor(function (m) { return m.type === "loop_iteration"; });

  await admin("PUT", "/api/admin/users/" + id("nosched") + "/permissions", { permissions: { terminal: true, fileBrowser: true } });

  await watcher.waitFor(function (m) { return m.type === "loop_finished" && m.reason === "stopped"; }, 8000);
  var scheduled = function () { return ctx.getSchedules().filter(function (r) { return r.id === "loop_s"; })[0]; };
  assert.match(scheduled().notRunning, /scheduled tasks/);
  assert.equal(scheduled().runs.length, 0, "no run is counted");
  var store = require("../lib/users");
  var read = store.readStoredUsers;
  var reads = 0;
  store.readStoredUsers = function () { reads++; return read(); };
  try {
    ctx.getSchedules();
  } finally {
    store.readStoredUsers = read;
  }
  assert.equal(reads, 1, "one read of the user file for the list");
  page.send({ type: "schedule_create", data: {} });
  await page.waitFor(function (m) { return m.type === "error" && /not permitted/.test(m.text); });

  await admin("PUT", "/api/admin/users/" + id("nosched") + "/permissions", { permissions: { terminal: true, scheduledTasks: true } });
  assert.equal(scheduled().notRunning, undefined);

  // A restart with a loop running: what is saved is not resumed once the
  // permission is gone, and the schedule says why as before.
  page.send({ type: "loop_registry_rerun", id: "loop_t" });
  await until(function () { return watcher.inbox.filter(function (m) { return m.type === "loop_iteration"; }).length > 1; }, "the loop again");
  await ctx.destroy({ reason: require("../lib/session-reclaim").RESTART_REASON });
  var saved = loopStateFile(dir);
  var state = fs.readFileSync(saved, "utf8");
  server.relay.removeProject("p-nosched");
  fs.writeFileSync(saved, state);
  await admin("PUT", "/api/admin/users/" + id("nosched") + "/permissions", { permissions: { terminal: true } });
  server.relay.addProject(dir, "p-nosched", "p-nosched", null, id("admin"), null);
  ctx = ctxs["p-nosched"] = server.relay.getProject("p-nosched");
  var turns = (globalThis.__fakeAgentSdkQueries || []).length;
  await open("p-nosched", "admin");
  await sleep(1000);
  assert.equal((globalThis.__fakeAgentSdkQueries || []).length <= turns + 1, true, "only the warmup");
  assert.equal(JSON.parse(fs.readFileSync(saved, "utf8")).active, false, "the loop is not resumed");
  assert.match(scheduled().notRunning, /scheduled tasks/);
});

function loopStateFile(dir) {
  var loops = path.join(require("../lib/config").CONFIG_DIR, "loops");
  return path.join(loops, require("../lib/utils").resolveEncodedFile(loops, dir, ".json") + ".json");
}

// --- Preparing and cancelling a loop ----------------------------------------

var WIZARD = { name: "prepared", task: "prepared", mode: "own", promptText: "do it", loopMode: "simple" };

var PREPARING = [
  { type: "ralph_preview_files", done: "ralph_files_content" },
  { type: "ralph_wizard_complete", done: "loop_form_result", extra: { formId: 7, data: WIZARD }, form: true },
  { type: "ralph_cancel_crafting", done: "ralph_phase" },
  { type: "ralph_wizard_cancel", done: "ralph_phase" },
];

// The files of every loop of the project, the loop state and the schedules.
function loopSnapshot(dir) {
  var loops = path.join(dir, ".claude", "loops");
  var files = fs.readdirSync(loops, { recursive: true }).sort().map(function (name) {
    var file = path.join(loops, name);
    return [name, fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : null];
  });
  var records = ctxs["p-wiz"].getSchedules().map(function (r) { return [r.id, r.enabled, r.nextRunAt]; });
  var state = fs.existsSync(loopStateFile(dir)) ? fs.readFileSync(loopStateFile(dir), "utf8") : null;
  return { files: files, state: state, records: records };
}

async function ask(page, msg, type) {
  page.inbox.length = 0;
  page.send(msg);
  return page.waitFor(function (m) { return m.type === type; });
}

// A loop that waits to be started, and a schedule of it that is armed.
async function prepareLoop(page) {
  var made = await ask(page, { type: "ralph_wizard_complete", formId: 1, data: WIZARD }, "loop_form_result");
  assert.equal(made.ok, true, made.text);
  await page.waitFor(function (m) { return m.type === "ralph_files_status"; });
  var taskId = ctxs["p-wiz"].getSchedules().filter(function (r) { return r.source === "ralph"; }).pop().id;
  ctxs["p-wiz"].importSchedule({ name: "nightly", source: "schedule", linkedTaskId: taskId, cron: "0 0 1 1 *" });
  var saved = loopStateFile(server.dirs["p-wiz"]);
  await until(function () {
    if (!fs.existsSync(saved)) return false;
    var state = JSON.parse(fs.readFileSync(saved, "utf8"));
    return state.loopId === taskId && state.phase === "approval";
  }, "the loop state to be saved");
}

test("preparing and cancelling a loop ask for the permission for scheduled tasks", async function (t) {
  var dir = server.dirs["p-wiz"];
  var boss = await open("p-wiz", "admin");
  var member = await open("p-wiz", "unsched");
  await admin("PUT", "/api/admin/users/" + id("unsched") + "/permissions", { permissions: { terminal: true } });
  for (var row of PREPARING) {
    await t.test(row.type + " without it changes nothing and says why", async function () {
      await prepareLoop(boss);
      var before = loopSnapshot(dir);
      var refused = await ask(member, Object.assign({ type: row.type }, row.extra), "error");
      assert.equal(refused.text, "Scheduled tasks access is not permitted");
      if (row.form) {
        var told = await member.waitFor(function (m) { return m.type === "loop_form_result"; });
        assert.deepEqual([told.request, told.formId, told.ok, told.text], [row.type, 7, false, refused.text]);
      }
      await sleep(150);
      assert.deepEqual(loopSnapshot(dir), before);
      assert.equal(member.inbox.some(function (m) { return m.type === "ralph_files_content"; }), false, "no file contents");
    });
  }
  var alice = await open("p-wiz", "alice");
  for (var who of [["a member with it", alice], ["an administrator", boss]]) {
    for (var allowed of PREPARING) {
      await t.test(allowed.type + " from " + who[0] + " is done", async function () {
        // A loop is its person's to cancel, so each one cancels what they prepared.
        await prepareLoop(who[1]);
        var answer = await ask(who[1], Object.assign({ type: allowed.type }, allowed.extra), allowed.done);
        if (allowed.form) assert.equal(answer.ok, true, answer.text);
        assert.equal(who[1].inbox.some(function (m) { return m.type === "error"; }), false);
      });
    }
  }
});

// --- A store that cannot be read ---------------------------------------------

var UNREADABLE = [
  { name: "the user file is missing", break: function (file) { fs.renameSync(file, file + ".away"); }, mend: function (file) { fs.renameSync(file + ".away", file); } },
  { name: "the user file is half written", break: function (file) { fs.copyFileSync(file, file + ".away"); fs.writeFileSync(file, "{\"users\": ["); }, mend: function (file) { fs.renameSync(file + ".away", file); } },
  { name: "the user file holds no list of users", break: function (file) { fs.copyFileSync(file, file + ".away"); fs.writeFileSync(file, "{}"); }, mend: function (file) { fs.renameSync(file + ".away", file); } },
  { name: "the access record cannot be read", break: function () { lookupBroken = true; }, mend: function () { lookupBroken = false; } },
];

// The look the server takes after a change, over the same projects.
function lookAtRights() {
  var users = require("../lib/users");
  require("../lib/rights").createRights({
    users: users,
    projectAccess: require("../lib/project-access").createProjectAccess({ users: users, onGetProjectAccess: lookup, isMultiUser: users.isMultiUser }),
    osUsers: false,
    projects: new Map(Object.keys(ctxs).map(function (slug) { return [slug, ctxs[slug]]; })),
  }).look();
}

test("nothing that runs is ended while rights cannot be read", async function (t) {
  var page = await open("p-unread", "unread");
  var session = await runningSession("p-unread", "unread");
  await openTerminal(page);
  for (var i = 0; i < UNREADABLE.length; i++) {
    await t.test(UNREADABLE[i].name, async function () {
      UNREADABLE[i].break(usersFile());
      try {
        lookAtRights();
        // A list built for every page asks who may see what.
        server.relay.broadcastAll({ type: "projects_updated", projects: server.relay.getProjects() });
        await sleep(400);
      } finally {
        UNREADABLE[i].mend(usersFile());
      }
      assert.equal(isClosed(page), false);
      assert.ok(session.queryInstance, "the turn goes on");
      assert.notEqual((await terminalOwners("p-unread")).indexOf(id("unread")), -1);
    });
  }
  session.queryInstance.close();
});

// --- What else follows a change ---------------------------------------------

function recordOf(slug, recordId) {
  return server.relay.scheduledInput.list(slug, { state: "any" }).inputs.filter(function (r) { return r.id === recordId; })[0];
}

function armResume(slug, session, at) {
  var made = server.relay.scheduledInput.armResume(slug, session, { at: at, text: "continue", note: "resume" });
  assert.equal(made.ok, true, made.reason);
  return made.record.id;
}

test("a due text and resume wait while the user file cannot be read, and are sent once it can", async function () {
  var service = server.relay.scheduledInput;
  var ctx = ctxs["p-later"];
  var one = ctx.sm.createSessionRaw({ ownerId: id("later") });
  var two = ctx.sm.createSessionRaw({ ownerId: id("later") });
  var made = service.create("p-later", { target: { sessionId: String(one.localId), sessionIdKind: "console" }, session: one, kind: "once", text: "due", createdBy: "test", at: Date.now() + 300 });
  assert.equal(made.ok, true, made.reason);
  var resume = armResume("p-later", two, Date.now() + 300);
  var file = usersFile();
  fs.copyFileSync(file, file + ".away");
  fs.writeFileSync(file, "{");
  var waiting = function (recordId) { return /could not be checked/.test(recordOf("p-later", recordId).lastOutcome || ""); };
  try {
    service.tick();
    await until(function () { return waiting(made.record.id) && waiting(resume); }, "both to wait");
  } finally {
    fs.renameSync(file + ".away", file);
  }
  [made.record.id, resume].forEach(function (recordId) {
    var record = recordOf("p-later", recordId);
    assert.equal(record.state, "armed");
    assert.equal(record.notSent, undefined);
    assert.equal(record.firedCount, 0);
  });
  // The timer tries again by itself.
  for (var i = 0; i < 100 && !(one.queryInstance && two.queryInstance); i++) await sleep(250);
  assert.ok(one.queryInstance, "the text was sent");
  assert.ok(two.queryInstance, "the session was resumed");
  one.queryInstance.close();
  two.queryInstance.close();
});

test("the automatic resume ends when the session's owner loses access", async function () {
  var session = await runningSession("p-resume", "resumer");
  var resume = armResume("p-resume", session, Date.now() + 3600000);
  access["p-resume"].allowedUsers = [];
  await admin("PUT", "/api/admin/projects/p-resume/visibility", { visibility: "private" });
  assert.equal(recordOf("p-resume", resume).state, "ended");
});

test("a rewind of a session whose owner has no access is refused to whoever asks, and starts nothing", async function () {
  var session = ctxs["p-rewind"].sm.createSessionRaw({ ownerId: id("rewound") });
  session.cliSessionId = "cli-rewound";
  var page = await open("p-rewind", "admin");
  page.send({ type: "switch_session", id: session.localId });
  await page.waitFor(function (m) { return m.type === "session_switched" && m.id === session.localId; });
  await admin("PUT", "/api/admin/projects/p-rewind/visibility", { visibility: "private" });
  await sleep(400);
  var queries = (globalThis.__fakeAgentSdkQueries || []).length;
  for (var type of ["rewind_preview", "rewind_execute"]) {
    page.inbox.length = 0;
    page.send({ type: type, uuid: "u1" });
    await page.waitFor(function (m) { return m.type === "rewind_error" && /owner no longer has access/.test(m.text); });
  }
  assert.equal((globalThis.__fakeAgentSdkQueries || []).length, queries, "no process started");
});

test("queued loop messages of a removed person are dropped and the others are kept", async function () {
  var dir = server.dirs["p-queue"];
  fs.mkdirSync(path.join(dir, ".claude", "loops", "loop_q"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "loops", "loop_q", "PROMPT.md"), "do it\n");
  fs.writeFileSync(path.join(dir, ".claude", "loops", "loop_q", "LOOP.json"), JSON.stringify({ loopMode: "simple" }));
  ["init -q", "-c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m start"].forEach(function (args) {
    childProcess.execFileSync("git", args.split(" "), { cwd: dir });
  });
  ctxs["p-queue"].importSchedule({ id: "loop_q", name: "task", source: "ralph", personId: id("alice") });
  var mine = await open("p-queue", "alice");
  var theirs = await open("p-queue", "queued");
  mine.send({ type: "loop_registry_rerun", id: "loop_q" });
  await mine.waitFor(function (m) { return m.type === "loop_iteration"; });
  theirs.send({ type: "loop_message", text: "from the person removed" });
  mine.send({ type: "loop_message", text: "from the other" });
  await mine.waitFor(function (m) { return m.type === "loop_pending_messages" && m.messages.length === 2; });
  mine.inbox.length = 0;

  await admin("PUT", "/api/admin/projects/p-queue/users", { allowedUsers: [id("alice")] });

  var left = await mine.waitFor(function (m) { return m.type === "loop_pending_messages"; });
  assert.deepEqual(left.messages.map(function (m) { return m.text; }), ["from the other"]);
  mine.send({ type: "loop_stop" });
  await mine.waitFor(function (m) { return m.type === "loop_finished"; }, 8000);
});

test("push about a project is withheld from somebody who lost it, sent while that cannot be checked, and a deleted person's devices are forgotten", async function () {
  var push = server.relay.notifyEnv().push;
  push.addSubscription({ endpoint: "https://push.invalid/device" }, null, id("pushed"));
  var send = function (slug) {
    pushes.length = 0;
    push.sendPushToUser(id("pushed"), { type: "response_done", title: "t", body: "b", target: { slug: slug } });
    return pushes.length;
  };
  assert.equal(send("p-push"), 1);
  await admin("PUT", "/api/admin/projects/p-push/users", { allowedUsers: [] });
  assert.equal(send("p-push"), 0, "lost");
  var file = usersFile();
  fs.copyFileSync(file, file + ".away");
  fs.writeFileSync(file, "{");
  try {
    assert.equal(send("p-push"), 1, "cannot be checked");
  } finally {
    fs.renameSync(file + ".away", file);
  }
  await admin("DELETE", "/api/admin/users/" + id("pushed"));
  fs.copyFileSync(file, file + ".away");
  fs.writeFileSync(file, "{");
  try {
    assert.equal(send(null), 0, "no device is left to send to");
  } finally {
    fs.renameSync(file + ".away", file);
  }
});

// What one project ends, over stand-ins: a Linux account needs no host account
// to have changed or gone.
var ACCOUNTS = [
  { name: "the account is changed", now: "second", ends: true },
  { name: "the account is removed", now: null, ends: true },
  { name: "the account is the same", now: "first", ends: false },
];

test("a changed or removed Linux account ends the session and the terminal that ran as it", async function (t) {
  var createProjectRights = require("../lib/project-rights").createProjectRights;
  for (var row of ACCOUNTS) {
    await t.test(row.name, async function () {
      var closed = false;
      var session = { localId: 1, ownerId: "u1", lastLinuxUser: "first", isProcessing: true, history: [],
        queryInstance: { close: function () { closed = true; } } };
      var terminals = [{ ownerUserId: "u1", linuxUser: "first" }];
      var cancelled = 0;
      var lines = [];
      var rights = createProjectRights({
        slug: "s", osUsers: true, clients: new Set(), users: require("../lib/users"),
        sm: { sessions: new Map([[1, session]]), sendAndRecord: function (s, e) { lines.push(e.text); }, saveSessionFile: function () {} },
        tm: { closeWhere: function (picks) { var n = terminals.filter(picks).length; terminals = terminals.filter(function (x) { return !picks(x); }); return n; } },
        loop: { loopState: {}, dropQueued: function () {} },
        userShell: { stopWhere: function () {} },
        scheduledInput: { cancelResume: function () { cancelled++; } },
        sendTermLists: function () {}, sendSchedules: function () {},
      });
      rights.cutRights(function () { return { may: "yes", user: { id: "u1", linuxUser: row.now } }; })();
      assert.equal(closed, row.ends);
      assert.equal(terminals.length, row.ends ? 0 : 1);
      assert.equal(lines.some(function (l) { return /Linux account/.test(l); }), row.ends);
      assert.equal(cancelled, 0, "the owner keeps access, so the automatic resume stays");
    });
  }
});

// --- Logins ------------------------------------------------------------------

async function signIn(username) {
  var res = await server.request("POST", "/auth/login", null, { username: username, pin: PIN });
  assert.equal(res.status, 200, res.body);
  return String(res.headers["set-cookie"][0]).split(";")[0];
}

function me(cookie) {
  return server.request("GET", "/api/ws-ticket", null, undefined, { Cookie: cookie });
}

var PIN_CHANGES = [
  { name: "the person changes their own PIN", key: "pins", keepsDevice: true,
    change: async function (cookie) {
      var res = await server.request("PUT", "/api/user/pin", null, { currentPin: PIN, newPin: NEW_PIN }, { Cookie: cookie });
      assert.equal(res.status, 200, res.body);
    } },
  { name: "an administrator resets it", key: "reset", keepsDevice: false,
    change: function () { return admin("POST", "/api/admin/users/" + id("reset") + "/reset-pin"); } },
  // Recovery resets the first administrator, so this row comes last.
  { name: "recovery sets it", key: "admin", username: "boss", keepsDevice: false,
    change: async function () {
      server.relay.setRecovery("test", "recovery-password");
      var res = await server.request("POST", "/recover/test", null, { step: "reset", password: "recovery-password", pin: NEW_PIN });
      assert.equal(res.status, 200, res.body);
    } },
];

PIN_CHANGES.forEach(function (row) {
  test("when " + row.name + ", the other logins, tickets and open pages end and the work goes on", async function () {
    var here = await signIn(row.username || row.key);
    var there = await signIn(row.username || row.key);
    var ticket = JSON.parse((await me(there)).body).ticket;
    var page = await open("keep", null, { headers: { Cookie: there } });
    var mine = await open("keep", null, { headers: { Cookie: here } });
    var session = await runningSession("keep", row.key);

    await row.change(here);
    await sleep(200);

    assert.equal(isClosed(page), true);
    assert.equal(isClosed(mine), true, "the page reconnects");
    assert.equal((await me(there)).status, 401);
    assert.equal((await me(here)).status, row.keepsDevice ? 200 : 401);
    var late = await server.connect("keep", null, { headers: { "Sec-WebSocket-Protocol": "clagentic.auth." + ticket } });
    assert.equal(late.ok, false, "the unused ticket is gone");
    assert.ok(session.queryInstance, "the turn goes on");
    session.queryInstance.close();
  });
});
