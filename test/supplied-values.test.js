// The colour of a schedule and the Host header of a request, through a real
// server: real sockets, real users and the real schedule store. Only the mail
// transport is a stand-in, which records what it is given.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var harness = require("./access-harness");
var values = require("./helpers/outside-values");

var SENTENCE = /not a valid host name/;

var H = null;
var mails = [];
var onboarding = null;
var proxied = null;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "alice", username: "alice", role: "admin" }],
    projects: [{ slug: "pub", visibility: "public", ownerKey: "alice" }],
    beforeServer: function () {
      var nodemailerPath = require.resolve("nodemailer");
      require.cache[nodemailerPath] = {
        id: nodemailerPath, filename: nodemailerPath, loaded: true,
        exports: {
          createTransport: function () {
            return { sendMail: function (m) { mails.push(m); return Promise.resolve({}); }, close: function () {} };
          },
        },
      };
    },
  });
  require("../lib/smtp").saveSmtpConfig({ host: "mail.example.test", port: 25, user: "u", pass: "p", from: "f@example.test" });
  // The server that answers plain HTTP beside a TLS one. It is made with TLS
  // options that hold no certificate: only the plain server is asked here.
  onboarding = require("../lib/server").createServer({ port: 0, tlsOptions: {}, onGetProjectAccess: function () { return { error: "none" }; } });
  await new Promise(function (resolve) { onboarding.onboardingServer.listen(0, "127.0.0.1", resolve); });
  // A console behind a proxy it is told to trust.
  proxied = require("../lib/server").createServer({ port: 0, trustedProxy: true, onGetProjectAccess: function () { return { error: "none" }; } });
  await new Promise(function (resolve) { proxied.server.listen(0, "127.0.0.1", resolve); });
});

test.after(async function () {
  if (proxied) {
    await proxied.destroyAll();
    await new Promise(function (resolve) { proxied.server.close(resolve); });
  }
  if (onboarding) {
    await onboarding.destroyAll();
    await new Promise(function (resolve) { onboarding.onboardingServer.close(resolve); });
  }
  if (H) await H.stop();
});

test("a schedule is saved with a hex colour or with none, and every list sends the same", async function () {
  var c = await H.connect("pub", "alice");
  var rows = Object.keys(values.NOT_COLORS).map(function (name) {
    return { name: name, sent: values.NOT_COLORS[name], kept: null };
  });
  rows.push({ name: "a colour of the form", sent: "#ffb86c", kept: "#ffb86c" });
  for (var row of rows) {
    c.send({ type: "schedule_create", data: { name: row.name, date: "2099-01-01", time: "10:00", color: row.sent } });
    var updated = await c.waitFor(function (m) {
      return m.type === "loop_registry_updated" && m.records.some(function (r) { return r.name === row.name; });
    });
    var record = updated.records.filter(function (r) { return r.name === row.name; })[0];
    assert.equal(record.color, row.kept, row.name);
    assert.equal(record.enabled, true, row.name);
  }
  c.send({ type: "hub_schedules_list" });
  var hub = await c.waitFor(function (m) { return m.type === "hub_schedules"; });
  rows.forEach(function (row) {
    assert.equal(hub.schedules.filter(function (r) { return r.name === row.name; })[0].color, row.kept, row.name);
  });
});

test("a change to a repetition the console cannot use is told to the form that waits, and nothing changes", async function () {
  var c = await H.connect("pub", "alice");
  function kept(m) { return m.type === "loop_registry_updated" && m.records.some(function (r) { return r.name === "kept"; }); }
  function record(m) { return m.records.filter(function (r) { return r.name === "kept"; })[0]; }
  c.send({ type: "schedule_create", data: { name: "kept", cron: "0 0 1 1 *" } });
  var before = record(await c.waitFor(kept));
  c.inbox.length = 0;
  c.send({ type: "loop_registry_update", formId: 4, id: before.id, data: { name: "other", cron: "0 9 */-2 * *" } });
  var told = await c.waitFor(function (m) { return m.type === "loop_form_result"; });
  assert.deepEqual([told.request, told.formId, told.ok], ["loop_registry_update", 4, false]);
  assert.match(told.text, /repetition \(cron\) cannot be worked out/);
  c.inbox.length = 0;
  c.send({ type: "loop_registry_list" });
  assert.deepEqual(record(await c.waitFor(kept)), before);
});

function invites() {
  return require("../lib/users").getInvites().length;
}

var ADMIN_PATHS = [
  ["invite link", "/api/admin/invites", undefined],
  ["invite mail", "/api/admin/invites/email", { email: "new@example.test" }],
];

function askAdmin(path, json, host) {
  return values.rawRequest(H.port, { method: "POST", path: path, json: json || {}, host: host, headers: { Cookie: H.cookies.alice } });
}

var HOST_ROWS = values.HOSTS.concat([{ name: "no Host header", host: undefined, hostname: "localhost", inviteHost: "localhost:2633" }]);

test("the setup page, the install guide, the onboarding server and invites name the host of the request", async function (t) {
  for (var row of HOST_ROWS) {
    await t.test(row.name, async function () {
      var link = "http://" + row.hostname + ":2633";
      for (var path of ["/setup", "/pwa"]) {
        var page = await values.rawRequest(H.port, { path: path, host: row.host });
        assert.equal(page.status, 200, path);
        assert.ok(page.text.indexOf('href="' + link + '"') !== -1, path + " links to " + link);
      }
      var plainPort = onboarding.onboardingServer.address().port;
      var setup = await values.rawRequest(plainPort, { path: "/setup", host: row.host });
      assert.ok(setup.text.indexOf('href="https://' + row.hostname + ':2633"') !== -1, "onboarding setup page");
      var moved = await values.rawRequest(plainPort, { path: "/elsewhere", host: row.host });
      assert.equal(moved.headers.location, "https://" + row.hostname + ":2633/setup");
      var forwarded = { "X-Forwarded-Proto": "https" };
      var proxyPort = proxied.server.address().port;
      for (var guide of ["/setup", "/pwa"]) {
        var behind = await values.rawRequest(proxyPort, { path: guide, host: row.host, headers: forwarded });
        assert.ok(behind.text.indexOf('href="https://' + row.hostname + ':2633"') !== -1, guide + " behind a proxy");
      }
      var linked = JSON.parse((await values.rawRequest(proxyPort, {
        method: "POST", path: ADMIN_PATHS[0][1], json: {}, host: row.host,
        headers: Object.assign({ Cookie: H.cookies.alice }, forwarded),
      })).text);
      assert.equal(linked.url, "http://" + (row.inviteHost || row.host) + "/invite/" + linked.invite.code);
      var made = JSON.parse((await askAdmin(ADMIN_PATHS[0][1], undefined, row.host)).text);
      assert.equal(made.url, "http://" + (row.inviteHost || row.host) + "/invite/" + made.invite.code);
      var mailed = JSON.parse((await askAdmin(ADMIN_PATHS[1][1], ADMIN_PATHS[1][2], row.host)).text);
      assert.equal(mailed.url, "http://" + (row.inviteHost || row.host) + "/invite/" + mailed.invite.code);
    });
  }
});

test("a Host header that is not a host gets a sentence, no invite and no mail", async function (t) {
  for (var name of Object.keys(values.NOT_HOSTS)) {
    await t.test(name, async function () {
      var host = values.NOT_HOSTS[name];
      var plainPort = onboarding.onboardingServer.address().port;
      var asked = [
        ["setup page", H.port, "/setup"],
        ["install guide", H.port, "/pwa"],
        ["onboarding setup page", plainPort, "/setup"],
        ["onboarding redirect", plainPort, "/elsewhere"],
      ];
      for (var row of asked) {
        var page = await values.rawRequest(row[1], { path: row[2], host: host });
        assert.equal(page.status, 400, row[0]);
        assert.match(page.text, SENTENCE, row[0]);
        assert.equal(page.headers.location, undefined, row[0]);
      }
      var before = invites();
      var sent = mails.length;
      for (var admin of ADMIN_PATHS) {
        var refused = await askAdmin(admin[1], admin[2], host);
        assert.equal(refused.status, 400, admin[0]);
        assert.match(JSON.parse(refused.text).error, SENTENCE, admin[0]);
      }
      assert.equal(invites(), before, "no invite is made");
      assert.equal(mails.length, sent, "no mail is sent");
    });
  }
});

test("the login page and the PIN sign-in answer whatever the Host header says", async function () {
  var page = await values.rawRequest(H.port, { path: "/", host: values.NOT_HOSTS["a space"] });
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, SENTENCE);
  var login = await values.rawRequest(H.port, { method: "POST", path: "/auth/login", host: values.NOT_HOSTS["a space"], json: { username: "alice", pin: "000000" } });
  assert.equal(login.status, 401);
  assert.doesNotMatch(login.text, SENTENCE);
});
