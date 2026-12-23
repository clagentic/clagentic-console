"use strict";

// A request whose body takes time: login and right are asked again when the body
// is complete. Each row sends half of a body, changes something, and sends the
// rest. The same request, as slow, is carried out for somebody who lost nothing.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var http = require("http");
var path = require("path");

var harness = require("./access-harness");

var H = null;
var usersFile;
var alpha = null;
var session = null;
var sent = [];
var allowedSet = [];
var access = { visibility: "private", ownerId: null, allowedUsers: [] };
var lookupFails = false;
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
