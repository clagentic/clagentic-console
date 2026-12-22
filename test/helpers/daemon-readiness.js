// Shared readiness helpers for tests that spawn the real daemon on a probed port.
//
// findFreePort() closes its probe socket before the daemon binds, so under
// full-suite load (many parallel daemons) another process can take the port in
// that window. The daemon then logs "in use, retrying", and an HTTP-only
// readiness check is satisfied by whatever foreign server owns the port, so
// assertions would run against the wrong server. Readiness here means the
// spawned daemon itself printed its listen line; a bind collision is reported
// as an error with portInUse: true so the caller can start over on a fresh port.

"use strict";

var net = require("net");
var http = require("http");
var { describeProcess } = require("./describe-process");

var LISTEN_LINE = /\[daemon\] Listening on /;
var PORT_IN_USE_LINE = /\[daemon\] Port \d+ in use, retrying/;
var START_WAIT_MS = 20000; // cap on the wait for opts.startWhen, under the shortest row's whole-test timeout

function findFreePort() {
  return new Promise(function (resolve, reject) {
    var srv = net.createServer();
    srv.listen(0, "127.0.0.1", function () {
      var p = srv.address().port;
      srv.close(function () { resolve(p); });
    });
    srv.on("error", reject);
  });
}

// HTTP liveness probe. Only meaningful after waitForDaemonListening has
// confirmed the daemon owns the port.
function waitForServer(port, timeoutMs) {
  var start = Date.now();
  return new Promise(function (resolve, reject) {
    function attempt() {
      if (Date.now() - start > timeoutMs) {
        reject(new Error("daemon did not respond within " + timeoutMs + " ms"));
        return;
      }
      var req = http.get("http://127.0.0.1:" + port + "/", function (res) {
        res.resume();
        if (res.statusCode) { resolve(); }
        else { setTimeout(attempt, 250); }
      });
      req.on("error", function () { setTimeout(attempt, 250); });
      req.setTimeout(500, function () { req.destroy(); });
    }
    attempt();
  });
}

// One HTTP request with its own deadline, for requests made after readiness.
// Without it such a request is bounded only by the whole-test timeout, so under
// load a stalled daemon fails the test as a bare timeout that names no step.
// The deadline covers the whole exchange (connect, headers and body). A failure
// always names `step` and the bound.
//   opts: http.request options (hostname, port, path, method, headers), plus
//     opts.body: string written as the request body (Content-Length is added).
// Resolves { status, headers, body }.
function boundedRequest(step, boundMs, opts) {
  return new Promise(function (resolve, reject) {
    var reqOpts = Object.assign({ method: "GET" }, opts);
    var payload = reqOpts.body;
    delete reqOpts.body;
    if (payload !== undefined) {
      reqOpts.headers = Object.assign({ "Content-Length": Buffer.byteLength(payload) }, reqOpts.headers);
    }
    var settled = false;
    var timer = null;
    var req = null;
    function settle(err, value) {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      if (err) { reject(err); } else { resolve(value); }
    }
    timer = setTimeout(function () {
      settle(new Error("step '" + step + "' got no complete response within " + boundMs + " ms"));
      if (req) { req.destroy(); }
    }, boundMs);
    req = http.request(reqOpts, function (res) {
      var b = "";
      res.setEncoding("utf8");
      res.on("data", function (c) { b += c; });
      res.on("end", function () { settle(null, { status: res.statusCode, headers: res.headers, body: b }); });
      res.on("error", function (e) { settle(new Error("step '" + step + "' failed within its " + boundMs + " ms bound: " + e.message)); });
    });
    req.on("error", function (e) { settle(new Error("step '" + step + "' failed within its " + boundMs + " ms bound: " + e.message)); });
    if (payload !== undefined) { req.write(payload); }
    req.end();
  });
}

// opts.fromOffset: only log text after this character offset counts, so a
//   restarted daemon cannot be satisfied by the previous boot's listen line.
// opts.tolerateInUse: ignore "in use, retrying" lines and keep waiting for the
//   daemon's own retry to bind. For a restart on a fixed port, where moving to a
//   fresh port is not an option; a foreign owner still never yields a listen
//   line, so it ends in a timeout or an exit, never in readiness.
// opts.startWhen: a function; timeoutMs counts from the first poll where it
//   returns true, not from the call. For a short bound that must not expire
//   while a loaded host is still starting the child (the child's first side
//   effect is the condition). The pre-start wait is capped by START_WAIT_MS.
// A timeout says whether the daemon exited or never bound, with its log, the
// state of the child and the host, and the longest gap between two polls here
// (a long one means this test process was held up itself). Output already
// waiting in the pipe is read first and shown, but does not turn the failure
// into a pass: that would be a longer limit.
function waitForDaemonListening(proc, getLog, timeoutMs, opts) {
  var fromOffset = (opts && opts.fromOffset) || 0;
  var tolerateInUse = !!(opts && opts.tolerateInUse);
  var startWhen = (opts && opts.startWhen) || null;
  var called = Date.now();
  var start = startWhen ? null : called;
  var lastPoll = called;
  var longestGap = 0;
  return new Promise(function (resolve, reject) {
    var finished = false;
    function giveUp(headline) {
      // Decided: neither a late line nor a late exit changes the outcome.
      finished = true;
      proc.removeListener("exit", onExit);
      // Two turns, so that one whole I/O phase of the event loop lies between.
      setImmediate(function () {
        setImmediate(function () {
          reject(new Error(headline + ":\n" + getLog() + "\n--- at the time limit ---\n" + describeProcess(proc.pid) +
            "\nlongest gap between two polls: " + longestGap + " ms"));
        });
      });
    }
    function finish(err, value) {
      if (finished) { return; }
      finished = true;
      proc.removeListener("exit", onExit);
      if (err) { reject(err); } else { resolve(value); }
    }
    function onExit(code) {
      finish(new Error("daemon exited with code " + code + " before listening:\n" + getLog()));
    }
    proc.once("exit", onExit);
    (function poll() {
      if (finished) { return; }
      var now = Date.now();
      longestGap = Math.max(longestGap, now - lastPoll);
      lastPoll = now;
      var log = getLog();
      var scoped = fromOffset ? log.slice(fromOffset) : log;
      if (!tolerateInUse && PORT_IN_USE_LINE.test(scoped)) {
        var e = new Error("daemon port was taken before the daemon bound it");
        e.portInUse = true;
        finish(e);
        return;
      }
      if (LISTEN_LINE.test(scoped)) { finish(null); return; }
      if (start === null) {
        if (startWhen()) {
          start = Date.now();
        } else if (Date.now() - called > START_WAIT_MS) {
          giveUp("daemon never started: startWhen did not hold within " + START_WAIT_MS + " ms");
          return;
        }
      }
      if (start !== null && Date.now() - start > timeoutMs) {
        giveUp("daemon never bound: still running, but logged no listen line within " + timeoutMs + " ms");
        return;
      }
      setTimeout(poll, 50);
    })();
  });
}

// One log array per spawned daemon, owned by that process's stream handlers.
// killAndWait resolves on "exit", which does not guarantee stdout is drained,
// so a killed collided attempt can still deliver a late "in use" line. If the
// handlers wrote to a variable shared across attempts, that line would land in
// the retry's log and fail it. Each attempt must call this once and read only
// the returned getLog().
//   opts.tagStderr: prefix stderr chunks with "[err] "
function captureLog(proc, opts) {
  var lines = [];
  var errPrefix = opts && opts.tagStderr ? "[err] " : "";
  proc.stdout.on("data", function (d) { lines.push(d.toString()); });
  proc.stderr.on("data", function (d) { lines.push(errPrefix + d.toString()); });
  return {
    lines: lines,
    getLog: function () { return lines.join(""); },
  };
}

function killAndWait(proc) {
  return new Promise(function (resolve) {
    if (proc.exitCode !== null) { resolve(); return; }
    proc.once("exit", resolve);
    try { proc.kill("SIGTERM"); } catch (_) {}
    setTimeout(function () {
      try { proc.kill("SIGKILL"); } catch (_) {}
      resolve();
    }, 4000);
  });
}

// A bind collision on the probed port is a setup race, not a test result:
// stop the collided daemon, pick a fresh port and start over, at most
// `attempts` times. Any other failure rejects immediately. Callers run their
// assertions only after this resolves, so they never see a collided setup.
//   startOn(port)  -> Promise resolving once the daemon on `port` is ready
//   getProc()      -> the daemon process most recently spawned by startOn
function startOnFreePort(startOn, getProc, attempts) {
  return findFreePort().then(startOn).catch(function (err) {
    if (err && err.portInUse && attempts > 1) {
      var proc = getProc();
      var stopped = proc ? killAndWait(proc) : Promise.resolve();
      return stopped.then(function () { return startOnFreePort(startOn, getProc, attempts - 1); });
    }
    throw err;
  });
}

module.exports = {
  findFreePort: findFreePort,
  waitForServer: waitForServer,
  boundedRequest: boundedRequest,
  waitForDaemonListening: waitForDaemonListening,
  captureLog: captureLog,
  killAndWait: killAndWait,
  startOnFreePort: startOnFreePort,
};
