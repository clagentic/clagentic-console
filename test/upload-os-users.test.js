// Who an uploaded file is handed to in os-users mode, through the real HTTP
// handler of a real server. Accounts are synthetic: getent and id answer for
// them at the child_process boundary, and chown of an upload is recorded
// instead of run, so nothing is created or changed on the host.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");
var harness = require("./access-harness");

var ACCOUNTS = { "acct-owner": { uid: 61001, gid: 61101 }, "acct-writer": { uid: 61002, gid: 61102 } };
var H = null;
var chowns = [];
var refuseChownOf = null; // "file" or "folder"
var owners = new Map(); // upload path -> the account it was handed to
var asAccount = []; // the node processes started with a uid

function isUploadPath(p) {
  return String(p).indexOf(path.join(os.tmpdir(), "clagentic-console-upload-")) === 0;
}

function fakeBoundary() {
  var realExec = childProcess.execFileSync;
  childProcess.execFileSync = function (cmd, args, options) {
    // Recorded, then run for real as the runner, which made these folders.
    if (cmd === process.execPath && options && options.uid !== undefined) {
      asAccount.push({ uid: options.uid, gid: options.gid, limit: options.timeout });
      return realExec.call(childProcess, cmd, args, Object.assign({}, options, { uid: undefined, gid: undefined }));
    }
    var name = cmd === "getent" && args[0] === "passwd" ? args[1] : (cmd === "id" ? args[1] : null);
    if (!name) return realExec.apply(childProcess, arguments);
    name = Object.keys(ACCOUNTS).find(function (n) { return n === name || String(ACCOUNTS[n].uid) === name; }) || name;
    var account = ACCOUNTS[name];
    if (!account) throw Object.assign(new Error("no such account"), { status: cmd === "getent" ? 2 : 1 });
    if (cmd === "getent") return name + ":x:" + account.uid + ":" + account.gid + "::/nonexistent:/bin/sh\n";
    return account.gid + "\n";
  };
  var realLstat = fs.lstatSync;
  fs.lstatSync = function (p) {
    var st = realLstat.apply(fs, arguments);
    return owners.has(p) ? Object.assign(st, owners.get(p)) : st;
  };
  var realChown = fs.chownSync;
  fs.chownSync = function (p, uid, gid) {
    if (!isUploadPath(p)) return realChown.apply(fs, arguments);
    var isFolder = fs.lstatSync(p).isDirectory();
    if (refuseChownOf === (isFolder ? "folder" : "file")) throw Object.assign(new Error("chown refused"), { code: "EPERM" });
    chowns.push({ path: p, uid: uid, gid: gid, mode: fs.lstatSync(p).mode & 0o777, content: isFolder ? null : fs.readFileSync(p, "utf8") });
    owners.set(p, { uid: uid, gid: gid });
  };
}

function uploadFolderNames() {
  return fs.readdirSync(os.tmpdir()).filter(function (n) { return n.indexOf("clagentic-console-upload-") === 0; }).sort();
}

test.before(async function () {
  H = await harness.start({
    osUsers: true,
    beforeServer: fakeBoundary,
    users: [
      { key: "owner", username: "owner", role: "admin", linuxUser: "acct-owner" },
      { key: "writer", username: "writer", linuxUser: "acct-writer" },
      { key: "gone", username: "gone", linuxUser: "acct-gone" },
    ],
    projects: [{ slug: "pub", visibility: "public" }],
  });
});

test.after(async function () {
  if (H) await H.stop();
});

function sessionId(spec) {
  if (spec === undefined) return undefined;
  if (spec === "unknown") return 999999;
  var id = null;
  H.relay.forEachProject(function (ctx, slug) {
    if (slug === "pub") id = ctx.sm.createSessionRaw({ ownerId: spec.owner && H.people[spec.owner].id, sessionVisibility: spec.visibility }).localId;
  });
  return id;
}

// `account` is who must end up with the file; `status` a refusal, after which
// nothing may be left.
var UPLOADS = [
  { id: "the owner, for their session", by: "owner", session: { owner: "owner" }, account: "acct-owner" },
  { id: "another writer, for a shared session", by: "writer", session: { owner: "owner" }, account: "acct-owner" },
  { id: "no session", by: "writer", account: "acct-writer" },
  { id: "a session that does not exist", by: "writer", session: "unknown", account: "acct-writer" },
  { id: "a session with no owner yet", by: "owner", session: {}, account: "acct-owner" },
  { id: "another user's private session", by: "writer", session: { owner: "owner", visibility: "private" }, status: 403, error: /session is not available/ },
  { id: "a session owner whose account is gone", by: "writer", session: { owner: "gone" }, status: 403, error: /acct-gone no longer exists/ },
  { id: "chown of the file refused", by: "owner", session: { owner: "owner" }, refuse: "file", status: 500, error: /chown refused/ },
  { id: "chown of the folder refused", by: "owner", session: { owner: "owner" }, refuse: "folder", status: 500, error: /chown refused/ },
];

test("an upload is handed to the account that runs its session, or not kept", async function () {
  for (var row of UPLOADS) {
    chowns = [];
    refuseChownOf = row.refuse || null;
    var before = uploadFolderNames();
    var res = await H.request("POST", "/p/pub/api/upload", row.by, { name: "a.txt", data: Buffer.from("hello").toString("base64"), sessionId: sessionId(row.session) });
    var out = JSON.parse(res.body);
    assert.equal(res.status, row.status || 200, row.id + ": " + res.body);
    if (row.status) {
      assert.match(out.error, row.error, row.id);
      assert.deepEqual(uploadFolderNames(), before, row.id + ": nothing is left");
      continue;
    }
    var account = ACCOUNTS[row.account];
    // The file first and the folder last, both already private and complete.
    assert.deepEqual(chowns, [
      { path: out.path, uid: account.uid, gid: account.gid, mode: 0o600, content: "hello" },
      { path: path.dirname(out.path), uid: account.uid, gid: account.gid, mode: 0o700, content: null },
    ], row.id);
  }
});

// Runs after the uploads above, which left several folders for each account.
test("removing a project removes each account's upload folders in one process of that account", function () {
  var folders = Array.from(owners.keys()).filter(function (p) { return path.basename(p).indexOf("clagentic-console-upload-") === 0 && fs.existsSync(p); });
  assert.ok(folders.length > 2, "several uploads");
  var recursive = [];
  var realRm = fs.rmSync;
  var realEuid = process.geteuid;
  fs.rmSync = function (p, options) {
    if (options && options.recursive && isUploadPath(p)) recursive.push(p);
    return realRm.apply(fs, arguments);
  };
  process.geteuid = function () { return 0; };
  asAccount = [];
  try {
    H.relay.removeProject("pub");
  } finally {
    fs.rmSync = realRm;
    process.geteuid = realEuid;
  }
  var expected = [ACCOUNTS["acct-owner"], ACCOUNTS["acct-writer"]].map(function (a) { return Object.assign({ limit: 5000 }, a); });
  assert.deepEqual(asAccount.sort(function (a, b) { return a.uid - b.uid; }), expected);
  assert.deepEqual(recursive, [], "the console removes none of them recursively itself");
  assert.deepEqual(folders.filter(function (p) { return fs.existsSync(p); }), []);
});
