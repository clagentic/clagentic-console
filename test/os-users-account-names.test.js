"use strict";
// Which Linux account a new account gets. No system tool runs: execFileSync is
// replaced by a synthetic account database before the module under test is
// loaded, and PATH names an empty folder.

var test = require("node:test");
var assert = require("node:assert/strict");
var childProcess = require("child_process");
var fs = require("fs");
var os = require("os");
var path = require("path");

var SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "os-users-names-"));
process.env.CLAGENTIC_CONSOLE_HOME = path.join(SANDBOX, "console-home");
process.env.PATH = fs.mkdtempSync(path.join(SANDBOX, "empty-bin-"));
delete process.env.SUDO_USER;

var W = null;

function status(code, message) {
  return Object.assign(new Error(message), { status: code, stderr: message });
}

childProcess.execFileSync = function (command, args) {
  var name = args[args.length - 1];
  if (command === "getent" && args[0] === "passwd") {
    if (W.lookupFails) throw status(1, "getent: the name service is unavailable");
    if (!W.accounts.has(name)) throw status(2, "getent: no such key");
    return name + ":x:1500:1500::" + path.join(W.homes, name) + ":/bin/bash\n";
  }
  if (command === "getent" && args[0] === "group") {
    if (!W.groups.has(name)) throw status(2, "getent: no such key");
    return name + ":x:1500:\n";
  }
  if (command === "id") {
    if (W.lookupFails || !W.accounts.has(name)) throw status(1, "id: no such user");
    return "1500\n";
  }
  if (command === "useradd") {
    W.created.push(name);
    var fail = W.failures.shift() || W.always;
    if (fail) throw status(fail, "useradd: stand-in refusal " + fail);
    if (W.accounts.has(name) || W.groups.has(name)) throw status(9, "useradd: " + name + " is in use");
    W.accounts.add(name);
    fs.mkdirSync(path.join(W.homes, name), { recursive: true });
    return "";
  }
  if (command === "loginctl") return "";
  if (command === "su") throw status(1, "su: stand-in");
  throw new Error("unexpected command: " + command);
};

var readFileSync = fs.readFileSync;
fs.readFileSync = function (file) {
  if (file === "/etc/default/useradd") return "SHELL=/bin/sh\nHOME=" + W.homes + "\n";
  return readFileSync.apply(fs, arguments);
};

var osUsers = require("../lib/os-users");
var users = require("../lib/users");
var config = require("../lib/config");

function person(username, linuxUser) {
  return { id: "u-" + username, username: username, role: "user", linuxUser: linuxUser || null };
}

function newWorld(row) {
  W = {
    accounts: new Set(row.accounts), groups: new Set(row.groups), homes: fs.mkdtempSync(path.join(SANDBOX, "home-")),
    failures: (row.failures || []).slice(), always: row.always, lookupFails: row.lookupFails, created: [],
  };
  (row.homeFolders || []).forEach(function (name) { fs.mkdirSync(path.join(W.homes, name)); });
  users.saveUsers({ users: (row.users || []).map(function (u) { return person(u[0], u[1]); }), invites: [], multiUser: true });
  if (row.userFile !== undefined) fs.writeFileSync(path.join(config.CONFIG_DIR, "users.json"), row.userFile);
}

async function logged(fn) {
  var lines = [];
  var saved = { log: console.log, warn: console.warn, error: console.error };
  Object.keys(saved).forEach(function (k) { console[k] = function () { lines.push(Array.prototype.join.call(arguments, " ")); }; });
  try {
    var value = await fn();
    return { value: value, lines: lines };
  } finally {
    Object.assign(console, saved);
  }
}

function numbered(base, count) {
  var names = [base];
  for (var n = 2; n <= count; n++) names.push(base + "-" + n);
  return names;
}

var LONG = "abcdefghijklmnopqrstuvwxyz012345";
var HYPHEN_AT_CUT = "aaaaaaaaaaaaaaaaaaaaaaaa b";

// What is in use, the user name, and the account that comes out.
var NAME_ROWS = [
  { id: "a free name", username: "Bob", want: "clay-bob" },
  { id: "an account of the name", username: "Bob.", accounts: ["clay-bob"], want: "clay-bob-2" },
  { id: "two accounts of the name", username: "BOB", accounts: ["clay-bob", "clay-bob-2"], want: "clay-bob-3" },
  { id: "a group of the name", username: "bob", groups: ["clay-bob"], want: "clay-bob-2" },
  { id: "a home folder of the name", username: "bob", homeFolders: ["clay-bob"], want: "clay-bob-2" },
  { id: "another user is mapped to the name", username: "bob", users: [["bob.", "clay-bob"]], want: "clay-bob-2" },
  { id: "a name without a Latin letter or digit", username: "Жанна", accounts: ["clay-user"], want: "clay-user-2" },
  { id: "a name over the limit", username: LONG + "xyz", accounts: ["clay-abcdefghijklmnopqrstuvwxyz0"], want: "clay-abcdefghijklmnopqrstuvwxy-2" },
  { id: "a cut that ends in a hyphen", username: HYPHEN_AT_CUT, accounts: ["clay-aaaaaaaaaaaaaaaaaaaaaaaa-b"], want: "clay-aaaaaaaaaaaaaaaaaaaaaaaa-2" },
  { id: "the person's own mapped account is gone", username: "bob", users: [["bob", "clay-bob"]], want: "clay-bob" },
  { id: "the person's own mapped account is there", username: "bob", users: [["bob", "clay-kept"]], accounts: ["clay-kept"], want: "clay-kept", created: [] },
  { id: "the person's own mapped account cannot be looked up", username: "bob", users: [["bob", "clay-kept"]], lookupFails: true, error: /name service is unavailable/, created: [] },
  { id: "the user file cannot be read", username: "bob", userFile: "{", error: /the user file cannot be read/, created: [] },
  { id: "every name is taken", username: "bob", accounts: numbered("clay-bob", 100), error: /no free name from clay-bob to clay-bob-100/, created: [] },
  { id: "the tool says in use after a free look", username: "bob", failures: [9], want: "clay-bob-2", created: ["clay-bob", "clay-bob-2"] },
  { id: "the tool fails another way", username: "bob", failures: [12], error: /Failed to create Linux user clay-bob: useradd: stand-in refusal 12/, created: ["clay-bob"] },
  { id: "the tool always says in use", username: "bob", always: 9, error: /no free name/, created: numbered("clay-bob", 100) },
];

NAME_ROWS.forEach(function (row) {
  test("account name: " + row.id, async function () {
    newWorld(row);
    var result = (await logged(function () { return osUsers.provisionLinuxUser(row.username); })).value;
    if (row.error) assert.match(result.error || "made " + result.linuxUser, row.error);
    else assert.equal(result.linuxUser, row.want, result.error);
    assert.deepEqual(W.created, row.created || (row.want ? [row.want] : []));
    W.created.forEach(function (name) { assert.ok(name.length <= 32, name); });
  });
});

test("several users made in one go each get their own account", async function () {
  newWorld({ accounts: ["clay-bob"], users: [["bob."], ["Bob-", null], ["carol", "clay-bob"]] });
  await logged(function () { return osUsers.provisionAllUsers(users); });
  assert.deepEqual(users.getAllUsers().map(function (u) { return u.linuxUser; }), ["clay-bob-2", "clay-bob-3", "clay-bob"]);
});

test("an account that was not saved with its user stays unused and is named", async function () {
  newWorld({ users: [["bob"]] });
  var fails = Object.assign({}, users, { saveUsers: function () { throw new Error("no room left"); } });
  await logged(function () { assert.throws(function () { osUsers.provisionAllUsers(fails); }, /no room left/); });
  var next = await logged(function () { return osUsers.provisionAllUsers(users); });
  assert.equal(users.getAllUsers()[0].linuxUser, "clay-bob-2");
  assert.match(next.lines.join("\n"), /clay-bob \(an account of that name exists and no user is mapped to it\)/);
});

test("users mapped to one account are named once, and nothing is changed", async function () {
  newWorld({ accounts: ["clay-bob", "clay-eve"], users: [["bob", "clay-bob"], ["bob.", "clay-bob"], ["eve", "clay-eve"]] });
  var run = await logged(function () { return osUsers.provisionAllUsers(users); });
  var named = run.lines.filter(function (line) { return /more than one user/.test(line); });
  assert.deepEqual(named, ['[os-users] The Linux account clay-bob is mapped to more than one user: "bob", "bob.". Nothing was changed. An administrator can give one of them another account on the user page.']);
  assert.deepEqual(users.getAllUsers().map(function (u) { return u.linuxUser; }), ["clay-bob", "clay-bob", "clay-eve"]);
  assert.deepEqual(W.created, []);
});
