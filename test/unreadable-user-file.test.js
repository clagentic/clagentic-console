"use strict";

// A user file that does not parse: every login counts as nobody, the request is
// refused, the console goes on, and the same request works once the file is
// whole again.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var harness = require("./access-harness");
var cred;

var WORDS = /cannot read its user file/;
var H = null;
var usersFile;
var tokensFile;
var bridge;
var logged = [];
var realError = console.error;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "admin", username: "owner-admin", role: "admin" }],
    projects: [{ slug: "alpha", visibility: "public", ownerKey: "admin" }],
  });
  usersFile = path.join(H.home, "console", "users.json");
  tokensFile = path.join(H.home, "console", "auth-tokens.json");
  cred = require("../lib/mcp-bridge-credential");
  var ctx = null;
  H.relay.forEachProject(function (c) { ctx = c; });
  var session = ctx.sm.createSession({ ownerId: H.people.admin.id, activate: false });
  bridge = {};
  bridge[cred.HEADER_NAME] = cred.credentialFor("alpha", session);
});

test.after(async function () {
  console.error = realError;
  if (H) await H.stop();
});

async function withBrokenFile(run) {
  var whole = fs.readFileSync(usersFile, "utf8");
  fs.writeFileSync(usersFile, "{ not json");
  try {
    return await run();
  } finally {
    fs.writeFileSync(usersFile, whole);
  }
}

var ROWS = [
  { name: "a project page with a login", method: "GET", path: "/p/alpha/", who: "admin", status: 200, words: true, after: 200 },
  { name: "a project route with a login", method: "GET", path: "/p/alpha/api/file?path=a", who: "admin", status: 401 },
  { name: "the profile with a login", method: "GET", path: "/api/profile", who: "admin", status: 401, after: 200 },
  { name: "a connection ticket with a login", method: "GET", path: "/api/ws-ticket", who: "admin", status: 401, after: 200 },
  { name: "the login page", method: "GET", path: "/p/alpha/", who: null, status: 200, words: true, after: 200 },
  { name: "the root page", method: "GET", path: "/", who: null, status: 200, words: true, after: 200 },
  { name: "the invite page", method: "GET", path: "/invite/abc", who: null, status: 200, words: true, after: 200 },
  { name: "PIN sign-in", method: "POST", path: "/auth/login", who: null, body: { username: "owner-admin", pin: "000000" }, status: 503, words: true },
  { name: "first setup", method: "POST", path: "/auth/setup", who: null, body: {}, status: 503, words: true },
  { name: "asking for a sign-in code", method: "POST", path: "/auth/request-otp", who: null, body: { email: "a@b.test" }, status: 503, words: true },
  { name: "using a sign-in code", method: "POST", path: "/auth/verify-otp", who: null, body: { email: "a@b.test", code: "1" }, status: 503, words: true },
  { name: "registering with an invite", method: "POST", path: "/auth/register", who: null, body: { inviteCode: "abc" }, status: 503, words: true },
  { name: "mailing an invite without a login", method: "POST", path: "/api/admin/invites/email", who: null, body: {}, status: 403 },
  { name: "the tool bridge", method: "POST", path: "/p/alpha/api/mcp-bridge", who: null, body: { action: "no-such-action" }, bridge: true, status: 401, after: 400 },
];

test("a request is refused while the user file cannot be read, and the console goes on", { timeout: 30000 }, async function () {
  console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  for (var row of ROWS) {
    var send = function () { return H.request(row.method, row.path, row.who, row.body, row.bridge ? bridge : undefined); };
    var tokens = fs.readFileSync(tokensFile, "utf8");
    var res = await withBrokenFile(send);
    assert.equal(res.status, row.status, row.name);
    if (row.words) assert.match(res.body, WORDS, row.name);
    assert.equal(fs.readFileSync(tokensFile, "utf8"), tokens, row.name);
    if (row.after) {
      var again = await send();
      assert.equal(again.status, row.after, row.name + ", file whole again");
      assert.doesNotMatch(again.body, WORDS, row.name + ", file whole again");
    }
  }
});

test("a socket upgrade is refused and keeps its ticket", { timeout: 30000 }, async function () {
  var ticket = JSON.parse((await H.request("GET", "/api/ws-ticket", "admin")).body).ticket;
  var offered = { protocols: ["clagentic.auth." + ticket] };
  var refused = await withBrokenFile(async function () {
    return [await H.connect("alpha", "admin"), await H.connect("alpha", null, offered)];
  });
  assert.deepEqual(refused.map(function (r) { return r.status; }), [401, 401]);
  assert.equal((await H.connect("alpha", "admin")).ok, true);
  assert.equal((await H.connect("alpha", null, offered)).ok, true, "the ticket still works");
});

test("the local sign-in page says so too", { timeout: 30000 }, async function () {
  var settings = path.join(H.home, "console", "external-signin.json");
  fs.writeFileSync(settings, JSON.stringify({ enabled: true, localFallback: true }));
  try {
    var res = await withBrokenFile(function () { return H.request("GET", "/auth/local", null); });
    assert.equal(res.status, 200);
    assert.match(res.body, WORDS);
  } finally {
    fs.rmSync(settings);
  }
});

test("the log says it once until the file can be read again", { timeout: 30000 }, async function () {
  console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  var said = function () { return logged.filter(function (l) { return l.indexOf("[server-auth] the user file") === 0; }).length; };
  await H.request("GET", "/api/profile", "admin");
  logged.length = 0;
  await withBrokenFile(async function () {
    await H.request("GET", "/api/profile", "admin");
    await H.request("GET", "/p/alpha/", "admin");
  });
  assert.equal(said(), 1);
  await H.request("GET", "/api/profile", "admin");
  await withBrokenFile(function () { return H.request("GET", "/api/profile", "admin"); });
  assert.equal(said(), 2);
});

// --- The settings of external sign-in ----------------------------------------
// Cut off, or there and unreadable (a folder in its place, which stops root too).

var UNAVAILABLE = /Sign-in is not available because its settings cannot be read/;
var PIN = "123456";

function signInSettings() { return path.join(H.home, "console", "external-signin.json"); }

var BROKEN = [
  { name: "cut off", put: function () { fs.writeFileSync(signInSettings(), '{"enabled": tru'); } },
  { name: "unreadable", put: function () { fs.mkdirSync(signInSettings()); } },
  { name: "cut off, after external sign-in alone was on", put: function () {
    fs.writeFileSync(signInSettings(), '{"enabled": true, "localFallback": false');
  } },
];

test("nobody gets a login while the sign-in settings cannot be read, and a login stays one", { timeout: 30000 }, async function () {
  console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  var users = require("../lib/users");
  var data = users.loadUsers();
  data.users[0].pinHash = users.hashPin(PIN);
  data.users[0].email = "a@b.test";
  data.setupCode = "setup-code";
  users.saveUsers(data);
  var invite = users.createInvite(H.people.admin.id, "new@b.test");
  var attempts = [
    ["POST", "/auth/login", { username: "owner-admin", pin: PIN }],
    ["POST", "/auth/request-otp", { email: "a@b.test" }],
    ["POST", "/auth/verify-otp", { email: "a@b.test", code: "000000" }],
    ["POST", "/auth/register", { inviteCode: invite.code, username: "newcomer", pin: PIN }],
    ["POST", "/auth/setup", { setupCode: "setup-code", username: "second", pin: PIN }],
    ["GET", "/auth/external/start"],
  ];
  var tokens = fs.readFileSync(tokensFile, "utf8");
  var stored = fs.readFileSync(usersFile, "utf8");
  for (var broken of BROKEN) {
    broken.put();
    try {
      for (var attempt of attempts) {
        var res = await H.request(attempt[0], attempt[1], null, attempt[2]);
        assert.equal(res.status, 500, broken.name + " " + attempt[1] + " " + res.body);
        assert.equal(res.headers["set-cookie"], undefined, attempt[1]);
      }
      assert.equal((await H.request("GET", "/api/profile", "admin")).status, 200, broken.name);
    } finally {
      fs.rmSync(signInSettings(), { recursive: true, force: true });
    }
  }
  assert.equal(fs.readFileSync(tokensFile, "utf8"), tokens);
  assert.equal(fs.readFileSync(usersFile, "utf8"), stored);
});

test("the start page says that sign-in is not available, and the log names the file once", { timeout: 30000 }, async function () {
  console.error = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  for (var broken of BROKEN) {
    assert.equal((await H.request("GET", "/", null)).status, 200);
    logged.length = 0;
    broken.put();
    try {
      for (var url of ["/", "/", "/p/alpha/"]) {
        var res = await H.request("GET", url, null);
        assert.equal(res.status, 200, broken.name);
        assert.match(res.body, UNAVAILABLE, broken.name);
        assert.match(res.body, /in the log of the console/, broken.name);
        assert.doesNotMatch(res.body, /external-signin/, broken.name);
      }
    } finally {
      fs.rmSync(signInSettings(), { recursive: true, force: true });
    }
    assert.equal(logged.length, 1, broken.name + "\n" + logged.join("\n"));
    assert.match(logged[0], /^\[server-auth\] external-signin\.json cannot be read/);
    assert.doesNotMatch(logged[0], /enabled|localFallback|tru/);
  }
});
