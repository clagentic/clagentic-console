"use strict";

// The Linux account field of Admin > Users, end to end under node: the real
// admin.js module over a hand-built DOM, a fetch that goes over HTTP to the real
// admin route (PUT /api/admin/users/<id>/linux-user) and the real users store in a
// per-test console home. Nothing in the chain is stubbed: a save is read back from
// the users file, a cleared field removes the mapping, and the route's refusal is
// shown under the field.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var http = require("http");
var os = require("os");
var path = require("path");
var dom = require("./fake-dom-prompt-cards.js");

var LIB = path.join(__dirname, "..", "lib");
var PIN = "123456";

// An account that exists on this host, so the route's own existence check passes.
var ACCOUNT = os.userInfo().username;
var ACCOUNT_USABLE = /^[a-z_][a-z0-9_-]*$/.test(ACCOUNT);

function makeEnv() {
  var home = fs.mkdtempSync(path.join(os.tmpdir(), "console-linux-account-"));
  fs.mkdirSync(path.join(home, "console"), { recursive: true, mode: 0o700 });
  Object.keys(require.cache).forEach(function (key) {
    if (key.indexOf(LIB + path.sep) === 0) delete require.cache[key];
  });
  var saved = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  try {
    return {
      home: home,
      users: require("../lib/users"),
      serverAuth: require("../lib/server-auth"),
      serverAdmin: require("../lib/server-admin"),
      smtp: require("../lib/smtp"),
      pages: require("../lib/pages"),
    };
  } finally {
    if (saved === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = saved;
  }
}

function unescapeHtml(text) {
  return text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// A body whose elements are the tags of the markup the module wrote, so the module
// finds its fields and buttons with the selectors it uses in a browser. The
// elements are kept until the markup changes, so a typed value survives a lookup.
function markupBody() {
  var body = new dom.FakeElement("div");
  var root = new dom.FakeElement("div");
  var builtFor = null;
  function refresh() {
    if (builtFor === body.innerHTML) return;
    builtFor = body.innerHTML;
    root = new dom.FakeElement("div");
    var re = /<(input|button|div)\s([^>]*)>/g;
    var m;
    while ((m = re.exec(builtFor))) {
      var el = new dom.FakeElement(m[1]);
      var attrs = m[2];
      var cls = /class="([^"]*)"/.exec(attrs);
      if (cls) el.className = cls[1];
      var attrRe = /data-([\w-]+)="([^"]*)"/g;
      var a;
      while ((a = attrRe.exec(attrs))) el.setAttribute("data-" + a[1], unescapeHtml(a[2]));
      var value = /\svalue="([^"]*)"/.exec(" " + attrs);
      if (value) el.value = unescapeHtml(value[1]);
      root.appendChild(el);
    }
  }
  body.querySelectorAll = function (sel) {
    refresh();
    return root.querySelectorAll(sel);
  };
  body.querySelector = function (sel) { return body.querySelectorAll(sel)[0] || null; };
  return body;
}

function until(predicate) {
  return (async function () {
    for (var i = 0; i < 5000; i++) {
      if (predicate()) return;
      await new Promise(function (r) { setImmediate(r); });
    }
    throw new Error("the condition never held");
  })();
}

function fetchVia(server, cookie) {
  return function (url, opts) {
    return new Promise(function (resolve, reject) {
      var payload = opts && opts.body ? opts.body : null;
      var headers = { Cookie: cookie, "Content-Type": "application/json" };
      if (payload) headers["Content-Length"] = Buffer.byteLength(payload);
      var req = http.request({
        host: "127.0.0.1", port: server.address().port, method: (opts && opts.method) || "GET", path: url, headers: headers,
      }, function (res) {
        var chunks = [];
        res.on("data", function (c) { chunks.push(c); });
        res.on("end", function () {
          var parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve({ json: function () { return Promise.resolve(parsed); } });
        });
      });
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  };
}

function storedAccount(env, userId) {
  var found = env.users.getAllUsers().filter(function (u) { return u.id === userId; })[0];
  return found ? found.linuxUser : undefined;
}

// Each row types into one user's field and saves: what is typed, then what the
// store holds afterwards (an account name or null) and the text under the field.
var SAVE_ROWS = [
  { name: "an existing account is saved and read back from the store", typed: ACCOUNT, stored: ACCOUNT, problem: "" },
  { name: "a cleared field removes the mapping", typed: "   ", stored: null, problem: "" },
  { name: "a name the route refuses is shown under the field and saves nothing", typed: "Not Valid", stored: null, problem: /Invalid Linux username format/ },
  { name: "an account that does not exist is shown under the field and saves nothing", typed: "no-such-account-zz9", stored: null, problem: /does not exist/ },
];

test("Admin > Users: the Linux account field shows each user's account and saves through the admin route", { skip: !ACCOUNT_USABLE && "the host account name is not a usable Linux name" }, async function (t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dom.setupGlobals();
  var env = makeEnv();
  var auth = env.serverAuth.attachAuth({
    users: env.users, smtp: env.smtp, pages: env.pages, tlsOptions: null, osUsers: false,
    provisionLinuxUser: function () { return { ok: false }; },
    onUserProvisioned: null,
  });
  var admin = env.serverAdmin.attachAdmin({
    users: env.users, smtp: env.smtp, getMultiUserFromReq: auth.getMultiUserFromReq,
    projects: new Map(), osUsers: false, tlsOptions: null, portNum: 0,
    provisionLinuxUser: function () { return { ok: false }; },
    revokeUserTokens: auth.revokeUserTokens,
    isUserLockedOut: auth.isUserLockedOut,
    unlockUser: auth.unlockUser,
  });
  var server = http.createServer(function (req, res) {
    var fullUrl = req.url.split("?")[0];
    if (auth.handleRequest(req, res, fullUrl)) return;
    if (admin.handleRequest(req, res, fullUrl)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve); });
  try {
    var root = env.users.createAdmin({ username: "root", pin: PIN }).user;
    var alice = env.users.createUser({ username: "alice", pin: PIN }).user;
    var bob = env.users.createUser({ username: "bob", pin: PIN }).user;
    assert.deepEqual(env.users.updateLinuxUser(bob.id, ACCOUNT), { ok: true });
    var cookie = auth.createMultiUserSession(root.id).cookie.split(";")[0];
    global.fetch = fetchVia(server, cookie);

    var adminModule = await import(dom.moduleUrl("admin.js"));
    var body = markupBody();
    adminModule.loadAdminSection("admin-users", body);
    await until(function () { return /admin-linux-user-save/.test(body.innerHTML); });

    function field(userId) { return body.querySelector('.admin-linux-user-input[data-user-id="' + userId + '"]'); }
    function problemEl(userId) { return body.querySelector('.admin-linux-user-error[data-user-id="' + userId + '"]'); }
    function save(userId) { body.querySelector('.admin-linux-user-save[data-user-id="' + userId + '"]').click(); }

    assert.equal(field(bob.id).value, ACCOUNT, "a mapped user shows the current account");
    assert.equal(field(alice.id).value, "", "an unmapped user shows an empty field");
    assert.match(body.innerHTML, /placeholder="none"/, "empty reads as none");
    assert.doesNotMatch(body.innerHTML, /clagentic/i, "no bare brand word in the list");

    for (var i = 0; i < SAVE_ROWS.length; i++) {
      var row = SAVE_ROWS[i];
      // Each row starts from the state the previous one left, so the first sets
      // an account and the second clears it.
      var before = storedAccount(env, alice.id);
      field(alice.id).value = row.typed;
      save(alice.id);
      if (row.problem === "") {
        await until(function () { return storedAccount(env, alice.id) === row.stored; });
        assert.equal(problemEl(alice.id).textContent, "", row.name);
      } else {
        await until(function () { return row.problem.test(problemEl(alice.id).textContent); });
        assert.equal(storedAccount(env, alice.id), before, row.name);
        assert.equal(storedAccount(env, alice.id), row.stored, row.name);
      }
    }
    assert.equal(storedAccount(env, bob.id), ACCOUNT, "another user's mapping is untouched");
  } finally {
    server.close();
    fs.rmSync(env.home, { recursive: true, force: true });
  }
});
