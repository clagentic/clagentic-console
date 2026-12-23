"use strict";

// A file or image for a session is handed to the account of its owner only while
// the owner has access to the project. The account is a stand-in: no real one is
// looked up or changed.

var test = require("node:test");
var assert = require("node:assert/strict");
var EventEmitter = require("events");

var osUsersModule = require("../lib/os-users");
osUsersModule.resolveOwnerAccount = function () { return { info: { user: "stand-in" } }; };

var { attachHTTP } = require("../lib/project-http");
var { imageAccount } = require("../lib/project-image");
var { attachUserMention } = require("../lib/project-user-mention");

function upload(ownerHasAccess) {
  var stored = [];
  var routes = attachHTTP({
    cwd: "/p", slug: "p", osUsers: true,
    sm: { sessions: new Map([[1, { localId: 1, ownerId: "owner" }]]) },
    canViewSession: function () { return true; },
    mayStillUse: function () { return ownerHasAccess; },
    uploadFolders: { store: function (name, bytes, account) { stored.push(account); return "/stored/" + name; } },
  });
  var req = new EventEmitter();
  req.method = "POST";
  req._clagenticUser = { id: "colleague" };
  req._clagenticAdmit = function () { return { user: req._clagenticUser }; };
  return new Promise(function (resolve) {
    var out = { stored: stored };
    routes.handleHTTP(req, {
      writeHead: function (status) { out.status = status; },
      end: function (body) { out.body = JSON.parse(body); resolve(out); },
    }, "/api/upload");
    req.emit("data", JSON.stringify({ name: "a.txt", data: "aGk=", sessionId: 1 }));
    req.emit("end");
  });
}

test("an upload for a session whose owner has no access is not stored, and says why", async function () {
  var refused = await upload(false);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, "Nothing was stored: the owner of this session has no access to this project, or it could not be checked.");
  assert.deepEqual(refused.stored, []);
  var allowed = await upload(true);
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.stored, [{ user: "stand-in" }]);
});

test("an image is kept from the account of an owner without access", function () {
  var rows = [
    { name: "access", account: "stand-in", refusal: null, handed: "stand-in", told: false },
    { name: "no access, or not checkable", account: "stand-in", refusal: { text: "no" }, handed: null, told: true },
    { name: "no account to hand to", account: null, refusal: { text: "no" }, handed: null, told: false },
  ];
  rows.forEach(function (row) {
    var got = imageAccount({}, function () { return row.account; }, function () { return row.refusal; });
    assert.equal(got.account, row.handed, row.name);
    assert.equal(!!got.kept, row.told, row.name);
  });
});

test("a mention with an image that was kept tells the sender", function () {
  var told = [];
  var saved = [];
  var mention = attachUserMention({
    slug: "p",
    sm: { recordHistoryEntry: function () {}, appendToSessionFile: function () {} },
    sendTo: function (ws, msg) { told.push(msg); },
    sendToSessionOthers: function () {},
    getSessionForWs: function () { return { localId: 1 }; },
    getLinuxUserForSession: function () { return null; },
    imageKeptReason: function () { return "kept"; },
    saveImageFile: function (type, data, account) { saved.push(account); return "1-ab.png"; },
    usersModule: { findUserById: function (id) { return { id: id, username: id }; } },
    getProjectTitle: function () { return "p"; },
    isUserOnline: function () { return true; },
  });
  mention.handleUserMention({ _clagenticUser: { id: "colleague", username: "colleague" } }, { targetUserId: "other", images: [{ mediaType: "image/png", data: "aGk=" }] });
  assert.deepEqual(saved, [null]);
  assert.deepEqual(told, [{ type: "user_mention_error", error: "kept" }]);
});
