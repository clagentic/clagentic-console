"use strict";

// Loaded into a daemon under test with NODE_OPTIONS=--require; the successor
// of a restart inherits it. In lib/daemon.js processes it records, with times,
// when each one loads and what it writes in the data folder. HARNESS_FAULT
// gives the first one an end of the projects that fails or never finishes, or
// a successor that cannot be started. GET /harness-slow answers after a while.

var fs = require("fs");
var http = require("http");
var Module = require("module");
var path = require("path");

var SLOW_ANSWER_MS = 3000;
var DAEMON = path.resolve(__dirname, "..", "..", "lib", "daemon.js");

function alive(pid) {
  try { process.kill(pid, 0); } catch (e) { return e.code === "EPERM"; }
  if (process.platform !== "linux") return true;
  try {
    var stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2)[0] !== "Z";
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ESRCH") return false;
    throw e;
  }
}

function install() {
  var append = fs.appendFileSync;
  var dataDir = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "console") + path.sep;
  var oldPid = Number(process.env.HARNESS_OLD_PID || 0);
  var successor = !!oldPid;
  if (!successor) process.env.HARNESS_OLD_PID = String(process.pid);
  var wrote = false;

  function record(kind, more) {
    append(process.env.HARNESS_RECORD, JSON.stringify(Object.assign({ kind: kind, pid: process.pid, at: Date.now() }, more)) + "\n");
  }
  function written(what) {
    var entry = { what: what };
    if (successor && !wrote) entry.oldAlive = alive(oldPid);
    wrote = true;
    record("write", entry);
  }
  function watch(owner, name, target) {
    var real = owner[name];
    owner[name] = function () {
      var what = target.apply(null, arguments);
      if (what) written(name + " " + what);
      return real.apply(this, arguments);
    };
  }
  function inDataDir(file) {
    return String(file).indexOf(dataDir) === 0 ? String(file).slice(dataDir.length) : null;
  }

  ["writeFileSync", "writeFile", "appendFileSync", "appendFile", "mkdirSync", "unlinkSync"].forEach(function (name) {
    watch(fs, name, inDataDir);
  });
  watch(fs, "renameSync", function (from, to) { return inDataDir(to); });
  watch(fs, "openSync", function (file, flags) {
    return flags === undefined || flags === "r" || flags === 0 ? null : inDataDir(file);
  });
  // A successor's output is the log file in the data folder.
  if (successor) {
    watch(process.stdout, "write", function () { return "daemon.log"; });
    watch(process.stderr, "write", function () { return "daemon.log"; });
  }
  record("load");

  var emit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (name, req, res) {
    if (name !== "request" || req.url !== "/harness-slow") return emit.apply(this, arguments);
    setTimeout(function () {
      record("answered");
      res.end("the whole answer");
    }, SLOW_ANSWER_MS);
    return true;
  };

  var fault = successor ? null : process.env.HARNESS_FAULT;
  var load = Module._load;
  Module._load = function (request, parent) {
    var loaded = load.apply(this, arguments);
    if (!fault || request !== "./server" || !parent || parent.filename !== DAEMON) return loaded;
    return Object.assign({}, loaded, {
      createServer: function () {
        var relay = loaded.createServer.apply(this, arguments);
        var destroyAll = relay.destroyAll;
        relay.destroyAll = function () {
          if (fault === "end-hangs") return new Promise(function () {});
          if (fault === "end-fails") {
            return destroyAll.apply(this, arguments).then(function () { throw new Error("harness: the end failed"); });
          }
          if (fault === "no-successor") process.execPath = path.join(dataDir, "no-such-node");
          return destroyAll.apply(this, arguments);
        };
        return relay;
      },
    });
  };
}

if (process.argv[1] === DAEMON) install();
