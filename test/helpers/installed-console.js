"use strict";
// A console that runs from its program folder inside its data folder, with the
// modes an installed console has, and the ways a second Linux account meets it.
// The package is staged from lib/, bin/ and the dependencies that are loaded
// before what is started here says it is ready. For rows that run as root.

var childProcess = require("child_process");
var fs = require("fs");
var path = require("path");

var REPO = path.join(__dirname, "..", "..");
var LOADED_AT_START = ["ajv", "fast-deep-equal", "fast-uri", "json-schema-traverse", "require-from-string", "jose"];

// Folders 0755 and files 0644, or 0755 for a program, as npm installs them.
function installedModes(target) {
  var st = fs.lstatSync(target);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    fs.chmodSync(target, 0o755);
    fs.readdirSync(target).forEach(function (name) { installedModes(path.join(target, name)); });
  } else {
    fs.chmodSync(target, st.mode & 0o111 ? 0o755 : 0o644);
  }
}

function stagePackage(dir) {
  if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
  ["lib", "bin"].forEach(function (name) { fs.cpSync(path.join(REPO, name), path.join(dir, name), { recursive: true }); });
  LOADED_AT_START.forEach(function (name) {
    var from = path.dirname(require.resolve(name + "/package.json", { paths: [REPO] }));
    fs.cpSync(from, path.join(dir, "node_modules", name), { recursive: true });
  });
  installedModes(dir);
  return dir;
}

/**
 * A console home of its own under `sandbox`, its program folder made by the
 * console's own function and its settings written. `before(home, data)` runs
 * before any module of the console loads. Modules are read from the program
 * folder, so each console has its own.
 */
function installedConsole(sandbox, options) {
  var o = options || {};
  var pkg = stagePackage(path.join(sandbox, "package"));
  var top = fs.mkdtempSync(path.join(sandbox, "installed-"));
  fs.chmodSync(top, 0o755);
  var home = path.join(top, "home");
  var data = path.join(home, "console");
  fs.mkdirSync(home);
  fs.chmodSync(home, 0o755);
  fs.mkdirSync(data, { mode: 0o700 });
  var config = { osUsers: o.osUsers !== false, projects: [], port: 1, pid: null };
  fs.writeFileSync(path.join(data, "daemon.json"), JSON.stringify(config), { mode: 0o600 });
  if (o.before) o.before(home, data);
  var releaseDir = require("../../lib/release-dir");
  var release = releaseDir.materialise({ packageRoot: pkg, releasesRoot: releaseDir.releasesRootOf(data) }).dir;
  var saved = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  function lib(name) { return require(path.join(release, "lib", name)); }
  try {
    lib("config");
  } finally {
    if (saved === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME;
    else process.env.CLAGENTIC_CONSOLE_HOME = saved;
  }
  return { top: top, home: home, data: data, pkg: pkg, release: release, lib: lib, config: config };
}

// Starts `script` as the account and waits for `ready` on the stream it writes
// it to. Resolves { loaded, said }.
function startAsAccount(c, info, script, args, o) {
  var spec = c.lib("os-users").asUser(info, process.execPath, [script].concat(args), { cwd: "/", stdio: o.stdio });
  return new Promise(function (resolve) {
    var child = childProcess.spawn(spec.command, spec.args, spec.options);
    var said = "";
    var done = false;
    var timer = setTimeout(function () { finish(false); }, 30000);
    function finish(loaded) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve({ loaded: loaded, said: said });
    }
    child.stderr.on("data", function (chunk) { said += chunk; });
    child.stdio[o.answersOn].on("data", function (chunk) { if (String(chunk).indexOf(o.ready) !== -1) finish(true); });
    child.on("close", function () { finish(false); });
    child.on("error", function (e) { said += e.message; finish(false); });
    if (o.input) child.stdin.write(o.input);
  });
}

function workerScript(c) {
  return path.join(c.release, "lib", "yoke", "adapters", "claude-worker.js");
}

function bridgeScript(c) {
  return path.join(c.release, "lib", "yoke", "mcp-bridge-server.js");
}

// The agent's script says it is ready on the channel it is started with.
function startWorker(c, info) {
  return startAsAccount(c, info, workerScript(c), [], {
    stdio: ["ignore", "pipe", "pipe", "pipe"], answersOn: 3, ready: "\"ready\"",
  });
}

// The tool bridge answers the first request of its protocol once it has loaded.
function startBridge(c, info) {
  return startAsAccount(c, info, bridgeScript(c), ["--port", "1", "--slug", "row"], {
    stdio: ["pipe", "pipe", "pipe"], answersOn: 1, ready: "\"result\"",
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
  });
}

// Every path under `dir`, links not followed, without what `skip` names.
function everyPath(dir, skip) {
  var out = [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
    var full = path.join(dir, entry.name);
    if (full === skip) return;
    out.push(full);
    if (entry.isDirectory()) out = out.concat(everyPath(full, skip));
  });
  return out;
}

// What the account can do with each path it is told by name: list a folder,
// read a file, connect to a socket. Returns those it could.
var REACH = [
  "var fs = require('fs'), net = require('net');",
  "var paths = JSON.parse(fs.readFileSync(0, 'utf8')), got = [];",
  "var waiting = 0;",
  "paths.forEach(function (p) {",
  "  var st;",
  "  try { st = fs.statSync(p); } catch (e) { return; }",
  "  if (st.isSocket()) {",
  "    waiting++;",
  "    var s = net.connect(p);",
  "    s.on('connect', function () { got.push('connect ' + p); s.destroy(); done(); });",
  "    s.on('error', function () { done(); });",
  "    return;",
  "  }",
  "  try {",
  "    if (st.isDirectory()) { fs.readdirSync(p); got.push('list ' + p); }",
  "    else { fs.closeSync(fs.openSync(p, 'r')); got.push('read ' + p); }",
  "  } catch (e) {}",
  "});",
  "function done() { if (--waiting === 0) print(); }",
  "function print() { process.stdout.write(JSON.stringify(got.sort())); }",
  "if (waiting === 0) print();",
].join("\n");

function accountReaches(c, info, paths) {
  var spec = c.lib("os-users").asUser(info, process.execPath, ["-e", REACH], {
    cwd: "/", input: JSON.stringify(paths), encoding: "utf8", timeout: 30000,
  });
  var run = childProcess.spawnSync(spec.command, spec.args, spec.options);
  if (run.status !== 0) throw new Error("the look as the account failed: " + run.stderr);
  return JSON.parse(run.stdout);
}

module.exports = {
  installedConsole: installedConsole,
  startWorker: startWorker,
  startBridge: startBridge,
  workerScript: workerScript,
  bridgeScript: bridgeScript,
  everyPath: everyPath,
  accountReaches: accountReaches,
};
