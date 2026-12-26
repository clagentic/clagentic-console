"use strict";

// A request whose body takes time: login and right are asked again when the body
// is complete. Each row sends half of a body, changes something, and sends the
// rest. The same request, as slow, is carried out for somebody who lost nothing.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var http = require("http");
var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");

// A turn that runs while requests fail needs the stand-in SDK.
nodeModule.register(pathToFileURL(path.join(__dirname, "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

var harness = require("./access-harness");

var H = null;
var usersFile;
var alpha = null;
var session = null;
var sent = [];
var allowedSet = [];
var access = { visibility: "private", ownerId: null, allowedUsers: [] };
var lookupFails = false;
var signInFails = false;
var PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

// Who sends each row; each row has a person of its own, so one row's loss
// leaves the others whole.
var PEOPLE = {
  boss: "admin",
  maker: "admin", mailer: "admin", demoted: "admin", reset: "admin", broken: "admin",
  owner: "user", oldOwner: "user", pinner: "user", painter: "user", icons: "user",
  uploader: "user", subscriber: "user", answerer: "user", skilled: "user", unskilled: "user",
  runner: "user", unread: "user",
};

function editUsers(change) {
  var data = JSON.parse(fs.readFileSync(usersFile, "utf8"));
  change(data, function (key) { return data.users.find(function (u) { return u.id === H.people[key].id; }); });
  fs.writeFileSync(usersFile, JSON.stringify(data), { mode: 0o600 });
}

function stored() {
  return JSON.parse(fs.readFileSync(usersFile, "utf8"));
}

test.before(async function () {
  H = await harness.start({
    users: Object.keys(PEOPLE).map(function (key) {
      return { key: key, username: "u-" + key.toLowerCase(), role: PEOPLE[key], permissions: { skills: true } };
    }),
    projects: [{ slug: "alpha", visibility: "private", files: { ".claude/skills/kept/SKILL.md": "x" } }],
    serverOpts: {
      onGetProjectAccess: function () {
        if (lookupFails) throw new Error("the access record cannot be read");
        return { slug: "alpha", visibility: access.visibility, ownerId: access.ownerId, allowedUsers: access.allowedUsers };
      },
      onSetProjectAllowedUsers: function (slug, users) { allowedSet.push(users); return {}; },
    },
    beforeServer: standIns,
  });
  usersFile = path.join(H.home, "console", "users.json");
  access.allowedUsers = Object.keys(PEOPLE).map(function (key) { return H.people[key].id; });
  editUsers(function (data) { data.smtp = { host: "mail.test", user: "u", pass: "p", from: "f@mail.test" }; });
  require("../lib/smtp").sendInviteEmail = function (to) { sent.push(to); return Promise.resolve(); };
  H.relay.forEachProject(function (c) { alpha = c; });
  session = alpha.sm.createSession({ ownerId: H.people.runner.id, activate: false });
});

test.after(async function () {
  if (H) await H.stop();
});

// Sends the first half of a body, runs `between`, then sends the rest.
function slow(row, between) {
  return new Promise(function (resolve, reject) {
    var payload = Buffer.isBuffer(row.body) ? row.body : Buffer.from(JSON.stringify(row.body()));
    var headers = Object.assign({ "Content-Length": payload.length, "Content-Type": "application/json" },
      row.who ? { Cookie: H.cookies[row.who] } : {}, row.headers ? row.headers() : {});
    var req = http.request({ host: "127.0.0.1", port: H.port, method: row.method, path: row.path, headers: headers }, function (res) {
      var chunks = [];
      res.on("data", function (c) { chunks.push(c); });
      res.on("end", function () { resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }); });
    });
    req.on("error", reject);
    var half = Math.floor(payload.length / 2);
    req.write(payload.subarray(0, half));
    harness.settle(100).then(between || function () {}).then(function () { req.end(payload.subarray(half)); }, reject);
  });
}

function asBoss(method, url, body) {
  return H.request(method, url, "boss", body).then(function (res) { assert.equal(res.status, 200, url + " " + res.body); });
}

function remove(key) { return function () { return asBoss("DELETE", "/api/admin/users/" + H.people[key].id); }; }
function resetPin(key) { return function () { return asBoss("POST", "/api/admin/users/" + H.people[key].id + "/reset-pin"); }; }
function leaveProject(key) {
  return function () { access.allowedUsers = access.allowedUsers.filter(function (id) { return id !== H.people[key].id; }); };
}

var made = 0;
function newUser() { made++; return { username: "made" + made }; }
function userCount() { return stored().users.filter(function (u) { return u.username.indexOf("made") === 0; }).length; }
var BRIDGE = function () {
  var cred = require("../lib/mcp-bridge-credential");
  var headers = {};
  headers[cred.HEADER_NAME] = cred.credentialFor("alpha", session);
  return headers;
};

// `did` counts what the request leaves behind: one more after a request that was
// carried out, none after one that was refused.
var ROWS = [
  { name: "a new user, the administrator deleted", who: "maker", method: "POST", path: "/api/admin/users", body: newUser,
    lose: remove("maker"), status: 403, did: userCount },
  { name: "a new user, the administrator's PIN reset", who: "reset", method: "POST", path: "/api/admin/users", body: newUser,
    lose: resetPin("reset"), status: 403, did: userCount },
  { name: "a new user, the role taken", who: "demoted", method: "POST", path: "/api/admin/users", body: newUser,
    lose: function () { editUsers(function (d, user) { user("demoted").role = "user"; }); }, status: 403, did: userCount },
  { name: "an invite by mail", who: "mailer", method: "POST", path: "/api/admin/invites/email", body: function () { return { email: "a@mail.test" }; },
    lose: remove("mailer"), status: 403, did: function () { return sent.length + stored().invites.length; }, by: 2 },
  { name: "the allowed users, the project handed on", who: "oldOwner", method: "PUT", path: "/api/admin/projects/alpha/users",
    before: function () { access.ownerId = H.people.oldOwner.id; }, body: function () { return { allowedUsers: access.allowedUsers }; },
    lose: function () { access.ownerId = H.people.owner.id; }, status: 403, did: function () { return allowedSet.length; } },
  { name: "an own PIN, reset by an administrator", who: "pinner", method: "PUT", path: "/api/user/pin",
    before: function () { editUsers(function (d, user) { user("pinner").mustChangePin = true; user("pinner").pinHash = "unused"; }); },
    body: function () { return { newPin: "111111" }; }, lose: resetPin("pinner"), status: 401,
    after: function () { assert.equal(require("../lib/users").verifyPin("111111", stored().users.find(function (u) { return u.id === H.people.pinner.id; }).pinHash), false); } },
  { name: "an avatar", who: "painter", method: "POST", path: "/api/avatar", body: PNG, lose: remove("painter"), status: 401 },
  { name: "a custom icon", who: "icons", method: "POST", path: "/api/custom-emoji/dot", body: PNG, lose: remove("icons"), status: 401,
    did: function () { try { return fs.readdirSync(path.join(H.home, "console", "custom-emoji")).length; } catch (e) { return 0; } } },
  { name: "an upload", who: "uploader", method: "POST", path: "/p/alpha/api/upload", body: function () { return { name: "a.txt", data: "aGk=" }; },
    lose: leaveProject("uploader"), status: 403, words: "You no longer have access to this project." },
  { name: "a push subscription", who: "subscriber", method: "POST", path: "/p/alpha/api/push-subscribe", body: function () { return {}; },
    lose: remove("subscriber"), status: 403, words: "You no longer have access to this project." },
  { name: "an answer to an open question", who: "answerer", method: "POST", path: "/p/alpha/api/permission-response",
    before: function () {
      var owned = alpha.sm.createSession({ ownerId: H.people.answerer.id, activate: false });
      this.asked = require("../lib/prompt-registry").promptsFor(alpha.sm).open(owned, "permission", { toolName: "Bash", toolInput: { command: "true" } });
    },
    body: function () { return { requestId: this.asked.requestId, decision: "deny" }; },
    lose: leaveProject("answerer"), status: 403, words: "You no longer have access to this project.",
    after: function () { assert.ok(require("../lib/prompt-registry").promptsFor(alpha.sm).lookup(this.asked.requestId), "still pending"); } },
  { name: "a skill removed, the project lost", who: "skilled", method: "POST", path: "/p/alpha/api/uninstall-skill",
    body: function () { return { skill: "kept", scope: "project" }; }, lose: leaveProject("skilled"), status: 403,
    words: "You no longer have access to this project.", skill: true },
  { name: "a skill removed, the permission taken", who: "unskilled", method: "POST", path: "/p/alpha/api/uninstall-skill",
    body: function () { return { skill: "kept", scope: "project" }; },
    lose: function () { editUsers(function (d, user) { user("unskilled").permissions = { skills: false }; }); },
    status: 403, words: "Skills access is not permitted", skill: true },
  { name: "the tool bridge, the session's owner put out", who: null, method: "POST", path: "/p/alpha/api/mcp-bridge", headers: BRIDGE,
    body: function () { return { action: "no-such-action" }; }, lose: leaveProject("runner"), status: 401, carriedOut: 400 },
];

function skillFile() { return path.join(H.dirs.alpha, ".claude", "skills", "kept", "SKILL.md"); }
function restoreSkill() {
  fs.mkdirSync(path.dirname(skillFile()), { recursive: true });
  fs.writeFileSync(skillFile(), "x");
}

ROWS.forEach(function (row) {
  test("asked again when the body is complete: " + row.name, { timeout: 30000 }, async function () {
    if (row.before) row.before();
    if (row.skill) restoreSkill();
    var count = row.did ? row.did() : 0;
    var whole = await slow(row);
    assert.equal(whole.status, row.carriedOut || 200, "carried out for somebody who lost nothing: " + whole.body);
    if (row.did) assert.equal(row.did() - count, row.by || 1);

    if (row.before) row.before();
    if (row.skill) restoreSkill();
    count = row.did ? row.did() : 0;
    var lost = await slow(row, row.lose);
    assert.equal(lost.status, row.status, lost.body);
    if (row.words) assert.equal(JSON.parse(lost.body).error, row.words);
    if (row.did) assert.equal(row.did() - count, 0, "nothing is left behind");
    if (row.skill) assert.ok(fs.existsSync(skillFile()), "the skill is still there");
    if (row.after) row.after();
  });
});

test("a user file or access record that cannot be read at the end refuses the request", { timeout: 30000 }, async function () {
  var newOne = { who: "broken", method: "POST", path: "/api/admin/users", body: newUser };
  var subscribe = { who: "unread", method: "POST", path: "/p/alpha/api/push-subscribe", body: function () { return {}; } };
  var allowed = { who: "unread", method: "PUT", path: "/api/admin/projects/alpha/users", body: function () { return { allowedUsers: [] }; } };

  var whole = fs.readFileSync(usersFile, "utf8");
  var count = userCount();
  try {
    var unreadable = await slow(newOne, function () { fs.writeFileSync(usersFile, "{ not json"); });
    assert.equal(unreadable.status, 403, unreadable.body);
  } finally {
    fs.writeFileSync(usersFile, whole);
  }
  assert.equal(userCount(), count);

  access.ownerId = H.people.unread.id;
  var changes = allowedSet.length;
  try {
    assert.equal((await slow(subscribe, function () { lookupFails = true; })).status, 403);
    lookupFails = false;
    assert.equal((await slow(allowed, function () { lookupFails = true; })).status, 403);
  } finally {
    lookupFails = false;
  }
  assert.equal(allowedSet.length, changes);
});

test("a route without a login answers as before, and asks again whether local sign-in is on", { timeout: 30000 }, async function () {
  var login = { who: null, method: "POST", path: "/auth/login", body: function () { return { username: "u-boss", pin: "000000" }; } };
  assert.equal((await slow(login)).status, 401);
  var settings = path.join(H.home, "console", "external-signin.json");
  try {
    var off = await slow(login, function () { fs.writeFileSync(settings, JSON.stringify({ enabled: true, localFallback: false })); });
    assert.equal(off.status, 403, off.body);
  } finally {
    fs.rmSync(settings, { force: true });
  }
});

// --- A request that throws ---------------------------------------------------
// Stand-ins: routes under /stand-in/ that fail, and an external sign-in whose
// provider rejects. The messages carry a word that no log line may hold.

function boom() { throw new Error("SECRET-in-the-message"); }
function nothing() {}
function tooLarge(res) { return function () { res.writeHead(413); res.end(); }; }
function begun(res) { return function () { res.writeHead(200); res.write("half"); boom(); }; }

var FAILING = {
  "/stand-in/before": boom,
  "/stand-in/begun": function (req, res) { res.writeHead(200); res.write("half"); boom(); },
  "/stand-in/ended": function (req, res) { res.writeHead(200); res.end("whole"); boom(); },
  "/stand-in/json-gate": function (req, res) { require("../lib/request-body").readJsonObjectBody(req, res, boom, nothing); },
  "/stand-in/json": function (req, res) { var b = require("../lib/request-body"); b.readJsonObjectBody(req, res, b.OPEN, boom); },
  "/stand-in/binary-gate": function (req) { require("../lib/request-body").readBinaryBody(req, boom, 10, nothing); },
  "/stand-in/binary": function (req) { var b = require("../lib/request-body"); b.readBinaryBody(req, b.OPEN, 100, boom); },
  "/stand-in/capped-gate": function (req, res) { require("../lib/utils").readCappedBody(req, boom).then(nothing).catch(tooLarge(res)); },
  "/stand-in/capped": function (req, res) { require("../lib/utils").readCappedBody(req, require("../lib/request-body").OPEN).then(boom).catch(tooLarge(res)); },
  "/stand-in/project": function (req, res) { require("../lib/project-http").parseJsonBody(req, require("../lib/request-body").OPEN).then(boom).catch(tooLarge(res)); },
  "/stand-in/capped-begun": function (req, res) { require("../lib/utils").readCappedBody(req, require("../lib/request-body").OPEN).then(begun(res)).catch(tooLarge(res)); },
  "/stand-in/project-begun": function (req, res) { require("../lib/project-http").parseJsonBody(req, require("../lib/request-body").OPEN).then(begun(res)).catch(tooLarge(res)); },
  "/stand-in/project-gate": function (req, res) { require("../lib/project-http").parseJsonBody(req, boom).then(nothing).catch(tooLarge(res)); },
};

function standIns() {
  var serverAuth = require("../lib/server-auth");
  var attach = serverAuth.attachAuth;
  serverAuth.attachAuth = function (deps) {
    var auth = attach(deps);
    return Object.assign({}, auth, {
      handleRequest: function (req, res, url) {
        if (!FAILING[url]) return auth.handleRequest(req, res, url);
        FAILING[url](req, res);
        return true;
      },
    });
  };
  var external = require("../lib/external-signin");
  var create = external.createExternalSignin;
  external.createExternalSignin = function (opts) {
    var core = create(opts);
    var settings = core.getSettings;
    core.getSettings = function () { return signInFails ? { enabled: true, localFallback: true, oidc: {} } : settings(); };
    var reject = function () { return Promise.reject(new Error("SECRET-in-the-message")); };
    core.provider = Object.assign({}, core.provider, { isAvailable: reject, begin: reject });
    return core;
  };
  var yoke = require("../lib/yoke");
  yoke.createAdapters = function (opts) {
    return { adapters: { claude: yoke.createAdapter({ vendor: "claude", cwd: opts.cwd }) }, auth: { claude: true } };
  };
}

// What the client gets. `cut`: the connection closed before the answer was whole.
function hit(row) {
  return new Promise(function (resolve) {
    var payload = row.method === "POST" ? row.payload || '{"token":"SECRET-in-the-body"}' : "";
    var headers = { Cookie: H.cookies[row.who || "boss"], "Content-Length": Buffer.byteLength(payload) };
    var req = http.request({ host: "127.0.0.1", port: H.port, method: row.method || "GET", path: row.path + (row.plain ? "" : "?q=SECRET-in-the-address"), headers: headers, agent: false }, function (res) {
      var body = "";
      res.on("data", function (c) { body += c; });
      res.on("error", nothing);
      res.on("close", function () { resolve(res.complete ? { status: res.statusCode, body: body } : { cut: true }); });
    });
    req.setTimeout(row.wait || 5000, function () { req.destroy(new Error("no answer")); });
    req.on("error", function (e) { resolve(e.code === "ECONNRESET" ? { cut: true } : { error: e.message }); });
    req.end(payload);
  });
}

var FAILED = '{"error":"The request failed"}';
var THROWS = [
  { path: "/stand-in/before", status: 500, body: FAILED },
  { path: "/stand-in/begun", cut: true },
  { path: "/stand-in/ended", status: 200, body: "whole" },
  { path: "/stand-in/json-gate", method: "POST", status: 500, body: FAILED },
  { path: "/stand-in/json", method: "POST", status: 500, body: FAILED },
  { path: "/stand-in/binary-gate", method: "POST", status: 500, body: FAILED },
  { path: "/stand-in/binary", method: "POST", status: 500, body: FAILED },
  { path: "/stand-in/capped-gate", method: "POST", status: 500, body: FAILED },
  // What a route runs from .then() is answered by that route's own .catch.
  { path: "/stand-in/capped", method: "POST", status: 413, body: "", quiet: true },
  { path: "/stand-in/project", method: "POST", status: 413, body: "", quiet: true },
  { path: "/p/alpha/api/upload", method: "POST", payload: "null", plain: true, status: 400, body: "Bad request", quiet: true },
  { path: "/stand-in/project-gate", method: "POST", status: 500, body: FAILED },
  { path: "/auth/external/status", signIn: true, status: 500, body: FAILED },
  { path: "/auth/external/start", signIn: true, status: 500, body: FAILED },
  { path: "/api/admin/invites/%", method: "DELETE", status: 500, body: FAILED },
];

var turn = null;
var other = null;

test("a turn of somebody else runs and a connection is open", { timeout: 30000 }, async function () {
  turn = alpha.sm.createSessionRaw({ ownerId: H.people.owner.id });
  turn.isProcessing = true;
  await alpha.sdk.startQuery(turn, "go", undefined, null);
  for (var i = 0; i < 100 && !turn.queryInstance; i++) await harness.settle(30);
  assert.ok(turn.queryInstance);
  other = await H.connect("alpha", "boss");
  assert.ok(other.ok);
});

THROWS.forEach(function (row) {
  var name = (row.method || "GET") + " " + row.path;
  test((row.quiet ? "the route's own answer stands: " : "a request that throws ends alone, with one line in the log: ") + name, { timeout: 30000 }, async function (t) {
    var lines = [];
    t.mock.method(console, "error", function () { lines.push(Array.from(arguments).join(" ")); });
    signInFails = !!row.signIn;
    var got;
    try {
      got = await hit(row);
      await harness.settle(50);
    } finally {
      signInFails = false;
    }
    assert.deepEqual(got, row.cut ? { cut: true } : { status: row.status, body: row.body });
    assert.equal(lines.length, row.quiet ? 0 : 1, lines.join("\n"));
    if (row.quiet) return;
    assert.match(lines[0], /^\[server\] a request failed: (GET|POST|DELETE) (Error|URIError) at [^\n]+:\d+:\d+\)?$/);
    assert.ok(!/SECRET|relay_auth_user|\/invites\//.test(lines[0]), lines[0]);
  });
});

// daemon.js logs a rejected promise and goes on; the test runner would fail the
// test instead, so its listeners stand aside for these rows.
["/stand-in/capped-begun", "/stand-in/project-begun"].forEach(function (url) {
  test("a throw behind a body's promise, the answer begun, leaves the console answering others: " + url, { timeout: 30000 }, async function () {
    var runners = process.listeners("unhandledRejection");
    var rejected = [];
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", function (reason) { rejected.push(reason); });
    try {
      await hit({ path: url, method: "POST", wait: 1000 });
      var next = await hit({ path: "/api/vapid-public-key", plain: true });
      assert.equal(next.status, 200);
    } finally {
      process.removeAllListeners("unhandledRejection");
      runners.forEach(function (listener) { process.on("unhandledRejection", listener); });
    }
  });
});

test("after those, the turn still runs and ends, and the connection still answers", { timeout: 30000 }, async function () {
  assert.equal(turn.isProcessing, true);
  alpha.sdk.pushMessage(turn, "done");
  for (var j = 0; j < 100 && turn.isProcessing; j++) await harness.settle(30);
  assert.equal(turn.isProcessing, false);
  other.inbox.length = 0;
  other.send({ type: "dm_list" });
  await other.waitFor(function (m) { return m.type === "dm_list"; });
  assert.equal(other.ws.readyState, 1);
});

test("no reader of a body can be called without a gate", function () {
  var requestBody = require("../lib/request-body");
  var req = { on: function () { assert.fail("nothing is read"); } };
  [
    function () { requestBody.readJsonObjectBody(req, {}, undefined, function () {}); },
    function () { requestBody.readBinaryBody(req, undefined, 10, function () {}); },
    function () { require("../lib/utils").readCappedBody(req); },
    function () { require("../lib/project-http").parseJsonBody(req); },
  ].forEach(function (read) { assert.throws(read, /behind a gate/); });
});
