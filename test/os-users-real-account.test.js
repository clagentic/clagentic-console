"use strict";
// What runs as a person, checked with a real second Linux account and the real
// git. Needs root and an account to run as, named by
// CLAGENTIC_CONSOLE_TEST_ACCOUNT (CI sets both up). Without the variable the
// rows are skipped; with it, anything missing is a failure.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var ACCOUNT = process.env.CLAGENTIC_CONSOLE_TEST_ACCOUNT;
var SKIP = ACCOUNT ? false : "needs root and a second account, named by CLAGENTIC_CONSOLE_TEST_ACCOUNT";

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "os-users-real-"));
fs.chmodSync(SANDBOX, 0o755);
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");

var USER = { id: "u-real", username: "real", role: "admin", linuxUser: ACCOUNT };

function account() {
  assert.equal(process.getuid(), 0, "these rows run as root");
  var info = require("../lib/os-users").resolveOsUserInfo(ACCOUNT);
  assert.notEqual(info.uid, 0, "the account is a second one");
  return info;
}

function give(target, info) {
  childProcess.execFileSync("chown", ["-R", info.uid + ":" + info.gid, target]);
}

// A program that appends the uid it runs as to `marker`, which the account can
// write too, so that a run under any account shows.
function markerProgram(file, marker, info) {
  fs.writeFileSync(marker, "");
  give(marker, info);
  fs.writeFileSync(file, "#!/bin/sh\nid -u >> '" + marker + "'\n", { mode: 0o755 });
}

test("the rewind preview's diff runs no program the repository names, and shows the change", { skip: SKIP }, async function () {
  var info = account();
  var repo = fs.mkdtempSync(path.join(SANDBOX, "repo-"));
  fs.chmodSync(repo, 0o755);
  var marker = path.join(SANDBOX, "diff-program.ran");
  var program = path.join(SANDBOX, "diff-program.sh");
  markerProgram(program, marker, info);
  var git = function () {
    childProcess.execFileSync("git", Array.prototype.slice.call(arguments), { cwd: repo, stdio: "pipe", env: { PATH: process.env.PATH, HOME: SANDBOX, GIT_CONFIG_NOSYSTEM: "1" } });
  };
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "file.txt"), "before\n");
  git("add", "file.txt");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first");
  git("config", "diff.external", program);
  fs.writeFileSync(path.join(repo, "file.txt"), "after\n");
  give(repo, info);

  require("../lib/users").findUserById = function () { return USER; };
  var query = {
    rewindFiles: function () { return Promise.resolve({ filesChanged: ["file.txt"] }); },
    close: function () {},
    [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ done: true }); } }; },
  };
  var adapter = { vendor: "claude", createQuery: function () { return Promise.resolve(query); } };
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: repo, slug: "real", osUsers: true, send: function () {},
    sessionManager: { modelsByVendor: {}, sendAndRecord: function () {}, saveSessionFile: function () {}, broadcastSessionList: function () {} },
    adapter: adapter, adapters: { claude: adapter },
  });
  var out = await bridge.rewindPreview({ localId: 1, vendor: "claude", history: [], ownerId: USER.id }, "uuid-1");

  assert.equal(fs.readFileSync(marker, "utf8"), "", "the program the repository names did not run");
  assert.match(out.diffs["file.txt"], /^-before\n\+after$/m);
});

test("lite enroll and unenroll run as the person who asks", { skip: SKIP }, async function () {
  var info = account();
  var bin = fs.mkdtempSync(path.join(SANDBOX, "bin-"));
  fs.chmodSync(bin, 0o755);
  var marker = path.join(bin, "lite.ran");
  markerProgram(path.join(bin, "clagentic-lite"), marker, info);
  var savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  try {
    var lite = require("../lib/project-sessions-lite").attachLiteIntegration({
      cwd: SANDBOX, slug: "real",
      sendTo: function (ws, msg) { if (ws.answer && msg.type !== "lite_project_status") ws.answer(msg); },
      settingsGate: { refuse: function () { return false; } },
      getOsUserInfoForWs: function () { return require("../lib/os-users").resolveOsUserInfo(ACCOUNT); },
    });
    for (var verb of ["enroll", "unenroll"]) {
      var res = await new Promise(function (resolve) { lite.handleLiteMessage({ answer: resolve }, { type: "lite_" + verb + "_project" }); });
      assert.equal(res.ok, true, res.error);
    }
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(fs.readFileSync(marker, "utf8"), info.uid + "\n" + info.uid + "\n");
});
