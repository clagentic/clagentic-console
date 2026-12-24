#!/usr/bin/env node
"use strict";
// check-os-users-install.js — before a release: does an agent of a person with
// a Linux account of their own start on an INSTALLED Clagentic: Console in
// os-users mode, also after the console has saved, while that account can
// neither connect to the control socket nor read the data folder? Does a
// terminal of that person open, answer and end as the account, and do neither
// their agent nor their shell hold the controlling end of an open terminal?
//
//   node scripts/check-os-users-install.js <account>
//
// The account may also be named by CLAGENTIC_CONSOLE_CHECK_ACCOUNT. Run as root
// on Linux. The checkout is packed and installed into a throwaway prefix, with a
// throwaway home that also stands in for the account's home. The claude program
// is a stand-in, so no model is asked; so is setfacl where the host has none. The network is needed for the install
// only. The package's own postinstall is not run: it installs the host's
// service. Everything made here is removed again.
//
// Exit 0: every line passed, or something needed to run the check is missing
// (said on the first line). Exit 1: a line failed.

var childProcess = require("child_process");
var crypto = require("crypto");
var fs = require("fs");
var http = require("http");
var net = require("net");
var os = require("os");
var path = require("path");

var REPO = path.join(__dirname, "..");
var SLUG = "check";
var STEP_MS = 60000;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function run(command, args, options) {
  return childProcess.execFileSync(command, args, Object.assign({ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }, options));
}

function has(command) {
  try {
    run("sh", ["-c", "command -v " + command]);
    return true;
  } catch (e) {
    return false;
  }
}

function passable(dir) {
  for (var d = dir; d !== path.dirname(d); d = path.dirname(d)) {
    if (!(fs.statSync(d).mode & 0o001)) return false;
  }
  return true;
}

// The account as the host knows it, or a sentence naming what is missing.
function preconditions(name) {
  if (process.platform !== "linux") return "a Linux host";
  if (process.getuid() !== 0) return "root";
  if (!name) return "an existing account that is not root, as the argument or in CLAGENTIC_CONSOLE_CHECK_ACCOUNT";
  var uid, gid;
  try {
    uid = Number(run("id", ["-u", name]).trim());
    gid = Number(run("id", ["-g", name]).trim());
  } catch (e) {
    return "the account " + name + ", which this host does not have";
  }
  if (!uid) return "an account that is not root";
  var tools = ["npm", "git", "useradd", "getent"].filter(function (tool) { return !has(tool); });
  if (tools.length) return "these programs: " + tools.join(", ");
  var node = childProcess.spawnSync(process.execPath, ["-e", ""], { uid: uid, gid: gid, cwd: "/" });
  if (node.status !== 0) return "a node program the account can run";
  return { name: name, uid: uid, gid: gid };
}

// A folder under a temporary directory that others can already pass through, so
// that the console never has to open a folder of the host.
function throwawayFolder() {
  var base = [os.tmpdir(), "/tmp"].filter(function (dir) { return passable(fs.realpathSync(dir)); })[0];
  if (!base) return null;
  var top = fs.realpathSync(fs.mkdtempSync(path.join(base, "console-check-")));
  fs.chmodSync(top, 0o755);
  return top;
}

// The environment of everything started here: nothing of the caller's console
// or home reaches it.
function cleanEnv(top, standIns) {
  var env = {};
  ["LANG", "LC_ALL", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "npm_config_registry"]
    .forEach(function (key) { if (process.env[key]) env[key] = process.env[key]; });
  env.PATH = standIns + path.delimiter + path.dirname(process.execPath) + path.delimiter + process.env.PATH;
  env.HOME = path.join(top, "home");
  env.TMPDIR = path.join(top, "tmp");
  env.DISABLE_UPDATES = "1";
  env.DISABLE_AUTOUPDATER = "1";
  return env;
}

function install(top, env) {
  var packed = run("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", top], { cwd: REPO, env: env });
  var tarball = path.join(top, packed.trim().split("\n").pop());
  var prefix = path.join(top, "prefix");
  run("npm", ["install", "--global", "--prefix", prefix, "--cache", path.join(top, "npm-cache"),
    "--ignore-scripts", "--no-audit", "--no-fund", tarball], { cwd: top, env: env, timeout: 600000 });
  return path.join(prefix, "lib", "node_modules", "@clagentic", "console");
}

// The claude program's stand-in: it answers the control requests, and for a
// message of the check it notes the uid it runs as.
function claudeStandIn(marker) {
  return [
    "#!" + process.execPath,
    "if (process.argv.indexOf('--input-format') === -1) { console.log('2.0.0 (Claude Code)'); process.exit(0); }",
    "var fs = require('fs');",
    "function say(m) { process.stdout.write(JSON.stringify(m) + '\\n'); }",
    "require('readline').createInterface({ input: process.stdin }).on('line', function (line) {",
    "  var m = JSON.parse(line);",
    "  if (m.type === 'control_request') say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });",
    "  if (m.type === 'user') say({ type: 'system', subtype: 'init', session_id: 'check', model: 'stand-in', slash_commands: [], skills: [] });",
    "  var token = m.type === 'user' && /console-check-[0-9]+/.exec(JSON.stringify(m.message));",
    "  if (!token) return;",
    "  var held = fs.readdirSync('/proc/self/fd').filter(function (fd) {",
    "    try { return /ptmx$/.test(fs.readlinkSync('/proc/self/fd/' + fd)); } catch (e) { return false; }",
    "  }).length;",
    "  fs.appendFileSync(" + JSON.stringify(marker) + ", token[0] + ' ' + process.getuid() + ' ' + held + '\\n');",
    "  say({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'check', num_turns: 1, duration_ms: 1, total_cost_usd: 0, usage: {} });",
    "});",
  ].join("\n") + "\n";
}

// The account is given a home inside the throwaway folder, so that nothing the
// console sets up for it lands in its real one.
function standInsFor(top, account) {
  var bin = path.join(top, "stand-ins");
  var accountHome = path.join(top, "account-home");
  var marker = path.join(top, "ran-as");
  fs.mkdirSync(bin, { mode: 0o755 });
  fs.mkdirSync(accountHome, { mode: 0o755 });
  fs.chownSync(accountHome, account.uid, account.gid);
  fs.writeFileSync(marker, "");
  fs.chownSync(marker, account.uid, account.gid);
  var getent = run("sh", ["-c", "command -v getent"]).trim();
  var line = [account.name, "x", account.uid, account.gid, "", accountHome, "/bin/sh"].join(":");
  var programs = {
    getent: "#!/bin/sh\nif [ \"$1\" = passwd ] && [ \"$2\" = '" + account.name + "' ]; then echo '" + line + "'; else exec " + getent + " \"$@\"; fi\n",
    su: "#!/bin/sh\n",
    loginctl: "#!/bin/sh\n",
    claude: claudeStandIn(marker),
  };
  // The console asks for setfacl before it starts in os-users mode. The project
  // made here is readable without an ACL.
  if (!has("setfacl")) {
    programs.setfacl = "#!/bin/sh\n";
    console.log("This host has no setfacl; a stand-in takes its place, and project ACLs are not looked at.");
  }
  if (!has("getfacl")) programs.getfacl = "#!/bin/sh\nprintf 'user::rwx\\ngroup::r-x\\nother::r-x\\n'\n";
  Object.keys(programs).forEach(function (name) {
    fs.writeFileSync(path.join(bin, name), programs[name]);
    fs.chmodSync(path.join(bin, name), 0o755);
  });
  return { bin: bin, marker: marker };
}

function freePort() {
  return new Promise(function (resolve, reject) {
    var server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", function () {
      var port = server.address().port;
      server.close(function () { resolve(port); });
    });
  });
}

// The home of the console: settings, one project and one person with the account.
// The PIN reaches the child on its standard input, never on a command line.
function prepareHome(top, pkg, env, account, port, pin) {
  var data = path.join(env.HOME, ".clagentic", "console");
  var project = path.join(top, "project");
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { mode: 0o755 });
  // The person's own folder: a folder of root under a temporary directory is
  // not one the console shares.
  fs.chownSync(project, account.uid, account.gid);
  fs.writeFileSync(path.join(data, "daemon.json"), JSON.stringify({
    port: port, host: "127.0.0.1", tls: false, osUsers: true, mode: "multi", setupCompleted: true,
    projects: [{ path: project, slug: SLUG, visibility: "public" }],
  }), { mode: 0o600 });
  run(process.execPath, ["-e", [
    "var users = require(" + JSON.stringify(path.join(pkg, "lib", "users.js")) + ");",
    "var pin = require('fs').readFileSync(0, 'utf8');",
    "var made = users.createAdmin({ username: 'check', pin: pin });",
    "if (made.error) throw new Error(made.error);",
    "var set = users.updateLinuxUser(made.user.id, " + JSON.stringify(account.name) + ");",
    "if (set.error) throw new Error(set.error);",
  ].join("\n")], { env: env, cwd: top, input: pin, stdio: ["pipe", "pipe", "pipe"] });
  return { data: data, project: project };
}

function request(port, options, body) {
  return new Promise(function (resolve, reject) {
    var req = http.request(Object.assign({ host: "127.0.0.1", port: port, timeout: 5000 }, options), function (res) {
      res.resume();
      res.on("end", function () { resolve(res); });
    });
    req.on("timeout", function () { req.destroy(new Error("no answer")); });
    req.on("error", reject);
    req.end(body);
  });
}

async function until(label, probe, ms) {
  var end = Date.now() + (ms || STEP_MS);
  for (;;) {
    var got = await probe();
    if (got) return got;
    if (Date.now() > end) throw new Error("no " + label + " in time");
    await sleep(250);
  }
}

async function signIn(port, pin) {
  var res = await until("answer from the console", function () {
    return request(port, { method: "POST", path: "/auth/login", headers: { "Content-Type": "application/json" } },
      JSON.stringify({ username: "check", pin: pin })).catch(function () { return null; });
  });
  if (res.statusCode !== 200) throw new Error("sign-in answered " + res.statusCode);
  return res.headers["set-cookie"][0].split(";")[0];
}

// One new session over the page's socket, with one message. Resolves what the
// console sent back as errors.
function startSession(WebSocket, port, cookie, token) {
  return new Promise(function (resolve, reject) {
    var errors = [];
    var ws = new WebSocket("ws://127.0.0.1:" + port + "/p/" + SLUG + "/ws", {
      headers: { Cookie: cookie, Origin: "http://127.0.0.1:" + port },
    });
    ws.on("error", reject);
    ws.on("message", function (raw) {
      var msg = JSON.parse(String(raw));
      if (msg.type === "error") errors.push(msg.text);
    });
    ws.on("open", async function () {
      await sleep(1000);
      ws.send(JSON.stringify({ type: "new_session", vendor: "claude" }));
      await sleep(1000);
      ws.send(JSON.stringify({ type: "message", text: token, vendor: "claude" }));
      resolve({ errors: errors, close: function () { ws.close(); } });
    });
  });
}

async function agentRan(marker, token, account, session) {
  var line = await until("agent", function () {
    var found = fs.readFileSync(marker, "utf8").split("\n").filter(function (l) { return l.indexOf(token + " ") === 0; })[0];
    return found || (session.errors.length ? "none" : null);
  }).catch(function () { return "none"; });
  var uid = line.split(" ")[1];
  var held = line.split(" ")[2];
  if (uid === String(account.uid) && held !== "0") return { ok: false, said: "the agent held " + held + " controlling ends of terminals" };
  if (uid === String(account.uid)) return { ok: true, said: "the agent ran as " + account.name + " and held no terminal's controlling end" };
  return { ok: false, said: uid ? "the agent ran as uid " + uid : "no agent ran; " + (session.errors.join("; ") || "nothing was said") };
}

// A terminal asked for over the page's socket. `run` types a line and resolves
// the first match of `wanted` in what the terminal then shows.
function openTerminal(WebSocket, port, cookie) {
  return new Promise(function (resolve, reject) {
    var output = "";
    var exited = false;
    var ws = new WebSocket("ws://127.0.0.1:" + port + "/p/" + SLUG + "/ws", {
      headers: { Cookie: cookie, Origin: "http://127.0.0.1:" + port },
    });
    ws.on("error", reject);
    // No effect once the terminal is there: the promise is settled by then.
    ws.on("close", function (code) { reject(new Error("the console closed the socket (" + code + ") before the terminal opened")); });
    ws.on("message", function (raw) {
      var msg = JSON.parse(String(raw));
      if (msg.type === "term_error") reject(new Error(msg.error));
      if (msg.type === "term_output") output += msg.data;
      if (msg.type === "term_exited") exited = true;
      if (msg.type !== "term_created") return;
      resolve({
        run: function (line, wanted) {
          ws.send(JSON.stringify({ type: "term_input", id: msg.id, data: line + "\r" }));
          return until("answer from the terminal", function () { return wanted.exec(output); });
        },
        ended: function () { return until("end of the terminal", function () { return exited; }); },
        close: function () { ws.close(); },
      });
    });
    ws.on("open", function () { ws.send(JSON.stringify({ type: "term_create", cols: 120, rows: 24 })); });
  });
}

// The shell of a second terminal says who it is and what it holds, and ends.
async function terminalAnswers(terminal, account) {
  var said = await terminal.run("echo uid=$(id -u) held=$(ls -l /proc/$$/fd | grep -c ptmx)", /uid=(\d+) held=(\d+)/);
  await terminal.run("exit", /exit/);
  await terminal.ended();
  if (said[1] !== String(account.uid)) return { ok: false, said: "the shell ran as uid " + said[1] };
  if (said[2] !== "0") return { ok: false, said: "the shell held " + said[2] + " controlling ends of terminals" };
  return { ok: true, said: "it opened, answered as " + account.name + " holding no terminal's controlling end, and ended" };
}

// Run as the account: what it can list, read or connect to, of the paths named.
var REACH = [
  "var fs = require('fs'), net = require('net');",
  "var paths = JSON.parse(fs.readFileSync(0, 'utf8')), got = [], waiting = 0;",
  "function print() { process.stdout.write(JSON.stringify(got)); }",
  "paths.forEach(function (p) {",
  "  var st;",
  "  try { st = fs.statSync(p); } catch (e) { return; }",
  "  if (st.isSocket()) {",
  "    waiting++;",
  "    var s = net.connect(p);",
  "    s.on('connect', function () { got.push(p); s.destroy(); if (--waiting === 0) print(); });",
  "    s.on('error', function () { if (--waiting === 0) print(); });",
  "    return;",
  "  }",
  "  try {",
  "    if (st.isDirectory()) fs.readdirSync(p); else fs.closeSync(fs.openSync(p, 'r'));",
  "    got.push(p);",
  "  } catch (e) {}",
  "});",
  "if (waiting === 0) print();",
].join("\n");

function reaches(account, paths) {
  var out = childProcess.spawnSync(process.execPath, ["-e", REACH], {
    uid: account.uid, gid: account.gid, cwd: "/", input: JSON.stringify(paths), encoding: "utf8", timeout: STEP_MS,
  });
  if (out.status !== 0) throw new Error("the look as the account failed: " + out.stderr);
  return JSON.parse(out.stdout);
}

function everyPath(dir, skip) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce(function (out, entry) {
    var full = path.join(dir, entry.name);
    if (full === skip) return out;
    return out.concat(full, entry.isDirectory() ? everyPath(full, skip) : []);
  }, []);
}

function closedChecks(account, data) {
  var socket = path.join(data, "daemon.sock");
  var programs = path.join(data, "releases");
  var paths = [data, programs].concat(everyPath(data, programs)).filter(function (p) { return p !== socket; });
  var got = reaches(account, paths);
  var connected = reaches(account, [socket]);
  return [
    { label: "the control socket", ok: fs.existsSync(socket) && !connected.length, said: connected.length ? "the account connected" : "refused to the account" },
    {
      label: "the data folder", ok: !got.length,
      said: got.length ? "the account reached " + got.join(", ") : "the account listed and read none of " + paths.length + " paths",
    },
  ];
}

async function check(top, account) {
  var standIns = standInsFor(top, account);
  fs.mkdirSync(path.join(top, "home"), { mode: 0o755 });
  fs.mkdirSync(path.join(top, "tmp"));
  fs.chmodSync(path.join(top, "tmp"), 0o1777);
  var env = cleanEnv(top, standIns.bin);
  console.log("Packing and installing into a throwaway prefix.");
  var pkg = install(top, env);
  var port = await freePort();
  // Six digits, as the console takes a PIN; new for each run and printed nowhere.
  var pin = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  var home = prepareHome(top, pkg, env, account, port, pin);
  var WebSocket = require(require.resolve("ws", { paths: [pkg] }));
  var log = path.join(top, "console.log");
  var logFd = fs.openSync(log, "a", 0o600);
  var daemon = childProcess.spawn(process.execPath, [path.join(pkg, "bin", "cli.js"), "daemon"], {
    env: env, cwd: top, detached: true, stdio: ["ignore", logFd, logFd],
  });
  fs.closeSync(logFd);
  var results = [];
  var sessions = [];
  var terminals = [];
  function report(label, result) {
    results.push(result.ok);
    console.log((result.ok ? "PASS  " : "FAIL  ") + label + ": " + result.said);
  }
  try {
    var cookie = await signIn(port, pin);
    async function session(label, token) {
      var started = await startSession(WebSocket, port, cookie, token);
      sessions.push(started);
      report(label, await agentRan(standIns.marker, token, account, started));
    }
    // Open while everything below is started.
    terminals.push(await openTerminal(WebSocket, port, cookie));
    await session("a session before a save", "console-check-1");
    // A save of the settings, as the Settings page makes one.
    var ipc = require(path.join(pkg, "lib", "ipc.js"));
    var saved = await ipc.sendIPCCommand(path.join(home.data, "daemon.sock"), { cmd: "set_keep_awake", value: false });
    if (!saved.ok) throw new Error("the save was not made: " + saved.error);
    await sleep(1000);
    await session("a session after a save", "console-check-2");
    terminals.push(await openTerminal(WebSocket, port, cookie));
    report("a terminal", await terminalAnswers(terminals[1], account));
    closedChecks(account, home.data).forEach(function (result) { report(result.label, result); });
  } catch (e) {
    report("the check", { ok: false, said: e.message });
  } finally {
    sessions.forEach(function (s) { s.close(); });
    terminals.forEach(function (t) { t.close(); });
    await stop(daemon);
    if (!results.every(Boolean)) {
      console.log("The end of the console's log:\n" + fs.readFileSync(log, "utf8").split("\n").slice(-60).join("\n"));
    }
  }
  return results.every(Boolean);
}

// The daemon is asked to end, so that it ends its agents, and then made to.
async function stop(daemon) {
  if (daemon.exitCode !== null) return;
  var gone = new Promise(function (resolve) { daemon.on("exit", resolve); });
  daemon.kill("SIGTERM");
  await Promise.race([gone, sleep(15000)]);
  try {
    process.kill(-daemon.pid, "SIGKILL");
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
  }
}

async function main() {
  var account = preconditions(process.argv[2] || process.env.CLAGENTIC_CONSOLE_CHECK_ACCOUNT);
  var top = typeof account === "string" ? null : throwawayFolder();
  if (!top) {
    console.log("Not checked: this needs " + (typeof account === "string" ? account : "a temporary directory others can pass through") + ".");
    return;
  }
  process.umask(0o022);
  try {
    if (!(await check(top, account))) process.exitCode = 1;
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
}

main().catch(function (e) {
  console.error("FAIL  the check: " + (e.stderr || e.message));
  process.exitCode = 1;
});
