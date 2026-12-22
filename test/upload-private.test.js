// Where an uploaded file is stored, through the real HTTP handler of a real
// server without os-users: the folder's and the file's modes, and what is
// removed with the project. The os-users side is in upload-os-users.test.js.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var harness = require("./access-harness");

var H = null;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "alice", username: "alice", role: "admin" }],
    projects: [
      { slug: "pub", visibility: "public", ownerKey: "alice" },
      { slug: "doomed", visibility: "public", ownerKey: "alice" },
    ],
  });
});

test.after(async function () {
  if (H) await H.stop();
});

async function upload(slug, body) {
  var res = await H.request("POST", "/p/" + slug + "/api/upload", "alice", Object.assign({ data: Buffer.from("hello").toString("base64") }, body));
  assert.equal(res.status, 200, res.body);
  return JSON.parse(res.body);
}

function modeOf(p) {
  return fs.lstatSync(p).mode & 0o777;
}

var NAMES = [
  { sent: "notes.txt", stored: "notes.txt" },
  { sent: "notes.txt", stored: "notes.txt" },
  { sent: "../../a b?.txt", stored: "a b_.txt" },
  { sent: "..", stored: "upload" },
];

test("each upload is stored in a folder of its own, 0700, as a 0600 file", async function () {
  var folders = new Set();
  for (var row of NAMES) {
    var out = await upload("pub", { name: row.sent });
    assert.deepEqual(Object.keys(out).sort(), ["name", "path"]);
    assert.equal(modeOf(path.dirname(out.path)), 0o700, "folder mode of " + row.sent);
    assert.equal(modeOf(out.path), 0o600, "file mode of " + row.sent);
    assert.equal(out.name, row.stored);
    assert.equal(path.basename(out.path), row.stored);
    assert.equal(fs.readFileSync(out.path, "utf8"), "hello");
    folders.add(path.dirname(out.path));
  }
  assert.equal(folders.size, NAMES.length, "no folder is used twice");
});

test("removing a project removes the folders it made", async function () {
  var made = [await upload("doomed", { name: "one" }), await upload("doomed", { name: "two" })];
  var kept = await upload("pub", { name: "kept" });
  H.relay.removeProject("doomed");
  made.forEach(function (out) { assert.equal(fs.existsSync(path.dirname(out.path)), false); });
  assert.equal(fs.existsSync(kept.path), true, "another project's upload stays");
});

// The fixed folder name earlier versions used, one per project path.
function earlierFolder(cwd) {
  return path.join(os.tmpdir(), "clagentic-" + crypto.createHash("sha256").update(cwd).digest("hex").substring(0, 12));
}

var LEFTOVERS = [
  { id: "a folder", make: function (old) { fs.mkdirSync(old); fs.writeFileSync(path.join(old, "1-a"), "x"); return null; } },
  {
    id: "a link",
    make: function (old) {
      var target = fs.mkdtempSync(path.join(os.tmpdir(), "linked-"));
      fs.writeFileSync(path.join(target, "stays"), "x");
      fs.symlinkSync(target, old);
      return path.join(target, "stays");
    },
  },
];

test("a project that starts removes the folder an earlier version left", function () {
  LEFTOVERS.forEach(function (row, i) {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-"));
    var old = earlierFolder(dir);
    var untouched = row.make(old);
    H.relay.addProject(dir, "old-" + i, "old-" + i, null, H.people.alice.id);
    assert.throws(function () { fs.lstatSync(old); }, { code: "ENOENT" }, row.id);
    if (untouched) assert.equal(fs.readFileSync(untouched, "utf8"), "x", "what " + row.id + " points to");
  });
});
