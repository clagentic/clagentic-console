"use strict";

// An invite counts only while the person who made it exists and may still
// invite: for the invite page, the registration and the list.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

var harness = require("./access-harness");

var H = null;
var usersFile;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "boss", username: "u-boss", role: "admin" }, { key: "maker", username: "u-maker", role: "admin" }],
    projects: [],
  });
  usersFile = path.join(H.home, "console", "users.json");
});

test.after(async function () {
  if (H) await H.stop();
});

function edit(change) {
  var data = JSON.parse(fs.readFileSync(usersFile, "utf8"));
  change(data);
  fs.writeFileSync(usersFile, JSON.stringify(data), { mode: 0o600 });
}

function maker(data) { return data.users.find(function (u) { return u.id === H.people.maker.id; }); }

function register(code, name) {
  return H.request("POST", "/auth/register", null, { inviteCode: code, username: name, pin: "123456" });
}

var GONE_WORDS = /no longer valid\. Ask for a new one\./;
var ROWS = [
  { name: "maker an administrator", change: function () {}, listed: undefined, counts: true },
  { name: "no maker in the record", change: function (d) { delete d.invites[d.invites.length - 1].createdBy; }, listed: undefined, counts: true },
  { name: "a console with one user", change: function (d) { d.multiUser = false; maker(d).role = "user"; }, listed: undefined, counts: true },
  { name: "maker without the role", change: function (d) { maker(d).role = "user"; },
    listed: "the person who made it is no longer an administrator", counts: false },
  { name: "maker deleted", change: function (d) { d.users = d.users.filter(function (u) { return u.id !== H.people.maker.id; }); },
    listed: "the person who made it no longer has an account", counts: false },
];

ROWS.forEach(function (row, i) {
  test("an invite, " + row.name, { timeout: 30000 }, async function () {
    var whole = fs.readFileSync(usersFile, "utf8");
    try {
      var code = JSON.parse((await H.request("POST", "/api/admin/invites", "maker", {})).body).invite.code;
      edit(row.change);
      var listed = JSON.parse((await H.request("GET", "/api/admin/invites", "boss")).body);
      if (listed.invites) {
        assert.equal(listed.invites.find(function (inv) { return inv.code === code; }).doesNotCount, row.listed);
      }
      var page = await H.request("GET", "/invite/" + code, null);
      assert.equal(GONE_WORDS.test(page.body), !row.counts);
      var made = await register(code, "invited" + i);
      assert.equal(made.status, row.counts ? 200 : 400, made.body);
      if (!row.counts) assert.match(JSON.parse(made.body).error, GONE_WORDS);
    } finally {
      fs.writeFileSync(usersFile, whole);
    }
  });
});

test("an invite counts again once its maker has the role again, or can be read again", { timeout: 30000 }, async function () {
  var code = JSON.parse((await H.request("POST", "/api/admin/invites", "maker", {})).body).invite.code;
  edit(function (d) { maker(d).role = "user"; });
  assert.equal((await register(code, "early")).status, 400);
  edit(function (d) { maker(d).role = "admin"; });

  var whole = fs.readFileSync(usersFile, "utf8");
  var refused;
  try {
    fs.writeFileSync(usersFile, "{\"invites\": []}");
    refused = await register(code, "unread");
    assert.equal(fs.readFileSync(usersFile, "utf8"), "{\"invites\": []}", "nothing is marked or deleted");
  } finally {
    fs.writeFileSync(usersFile, whole);
  }
  assert.equal(refused.status, 503);
  assert.match(refused.body, /cannot read its user file/);
  assert.equal((await register(code, "later")).status, 200);
});
