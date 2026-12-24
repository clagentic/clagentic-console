var net = require("net");
var fs = require("fs");

/**
 * Connect-probe a Unix domain socket to see whether a live process is
 * listening on it. Mirrors config.js's checkOldDaemon/isDaemonAliveAsync
 * pattern: absence of the socket file, a connect error, or a timeout are all
 * treated as "not alive" so a genuinely stale socket can still be reclaimed.
 * Resolves true only on a successful TCP-level connect to the socket.
 */
function probeSocket(sockPath, timeoutMs) {
  return probeSocketState(sockPath, timeoutMs).then(function (state) {
    return state === "alive";
  });
}

/**
 * Connect-probe with the outcome kept distinguishable. Resolves one of:
 *   "alive"   - the connect succeeded
 *   "absent"  - nothing at the path (ENOENT)
 *   "refused" - the path exists but nothing listens (ECONNREFUSED)
 *   "timeout" - the connect did not complete in time
 *   "denied"  - the connect was refused by permissions (EPERM or EACCES): the
 *               caller may not reach the socket, which says nothing about the
 *               daemon behind it
 *   "error"   - any other connect error
 * Callers that act destructively on "not alive" must act only on "absent" or
 * "refused": a timeout, a denial or another error is not proof the daemon is gone.
 */
function probeSocketState(sockPath, timeoutMs) {
  return probeSocketDetail(sockPath, timeoutMs).then(function (probe) { return probe.state; });
}

// The probe state a connect error code stands for.
function classifyConnectError(code) {
  if (code === "ENOENT") return "absent";
  if (code === "ECONNREFUSED") return "refused";
  if (code === "EPERM" || code === "EACCES") return "denied";
  return "error";
}

// The same probe with the errno kept, so a caller can name a denial exactly.
// Resolves { state, code } where code is the connect error's code, or null.
//
// The answer must depend on the socket, not on how busy this process is. The
// connect and its timer start once the event loop runs, so work left in the
// caller's turn neither runs down the limit nor ages an answer before it is
// used. Node runs expired timers before it reads socket results, so an expired
// timer lets one more turn pass: an answer already waiting is read first.
function probeSocketDetail(sockPath, timeoutMs) {
  return new Promise(function (resolve) {
    setImmediate(function () {
      var client = net.connect(sockPath);
      var done = false;
      var timer = setTimeout(function () {
        setImmediate(function () {
          if (done) return;
          done = true;
          client.destroy();
          resolve({ state: "timeout", code: null });
        });
      }, timeoutMs || 1000);

      client.on("connect", function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.destroy();
        resolve({ state: "alive", code: null });
      });

      client.on("error", function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        var code = err && err.code ? err.code : null;
        resolve({ state: classifyConnectError(code), code: code });
      });
    });
  });
}

// Binds the socket closed to group and others. A bind on a path happens before
// listen() returns, so the mask set around the call is the mode the socket is
// made with. The chmod covers a folder with a default ACL, where no mask applies.
function listenClosed(server, sockPath) {
  if (process.platform === "win32") {
    server.listen(sockPath);
    return;
  }
  var previous = process.umask(0o077);
  try {
    server.listen(sockPath);
  } finally {
    process.umask(previous);
  }
  if (!server.listening) return;
  try {
    fs.chmodSync(sockPath, 0o700);
  } catch (e) {
    console.error("[ipc] Could not set the mode of " + sockPath + ": " + e.message);
  }
}

/**
 * Create IPC server on a Unix domain socket.
 * handler(msg) should return a response object (or a Promise of one).
 *
 * Before binding, connect-probes sockPath (like checkOldDaemon). If a live
 * process answers, this refuses to start rather than unlinking the socket
 * out from under it — stealing a live daemon's socket left --shutdown/
 * --restart/--add all "not responding" against the orphaned original process
 * (lr-1bdb item A). onLiveDaemon (optional) is invoked in that case instead
 * of binding; callers should treat it as a fatal startup condition. The same
 * refusal applies when the socket neither answers nor refuses (timeout or
 * another error, a permission denial included): nothing is unlinked. Only a socket that is absent or
 * refusing is genuinely stale and is unlinked as before.
 *
 * A start can be long busy after this call, so the probe asks only once the
 * event loop runs: an answer taken earlier could be out of date when it is
 * acted on, and a daemon that bound the path meanwhile would lose its socket.
 * It also reads a waiting answer before it reports a timeout, because Node runs
 * expired timers first and a free path would otherwise refuse the start.
 */
function createIPCServer(sockPath, handler, onLiveDaemon, onStale) {
  // Ensure the socket's parent directory exists (e.g. ~/.clagentic/console/).
  // The daemon may start without a prior CLI invocation, so it must be self-sufficient.
  if (process.platform !== "win32") {
    try { fs.mkdirSync(require("path").dirname(sockPath), { recursive: true, mode: 0o700 }); } catch (e) {}
  }

  // Returned synchronously so callers (e.g. daemon.js's gracefulShutdown) can
  // always call .close() safely, even if invoked before the async probe below
  // resolves and the real server binds.
  // The check may still be pending then, and the file at the path is another
  // daemon's unless this server is listening, so only a listening one unlinks.
  var _server = null;
  var closed = false;
  var handle = {
    close: function () {
      closed = true;
      if (!_server || !_server.listening) return;
      _server.close();
      if (process.platform !== "win32") {
        try { fs.unlinkSync(sockPath); } catch (e) {}
      }
    },
  };

  function doBind() {
    var server = net.createServer(function (conn) {
      var buffer = "";
      conn.setEncoding("utf8");

      conn.on("data", function (chunk) {
        buffer += chunk;
        var lines = buffer.split("\n");
        buffer = lines.pop(); // keep incomplete line

        for (var i = 0; i < lines.length; i++) {
          if (!lines[i].trim()) continue;
          try {
            var msg = JSON.parse(lines[i]);
            var result = handler(msg);
            // Support both sync and async handlers
            if (result && typeof result.then === "function") {
              (function (c) {
                result.then(function (res) {
                  try { c.write(JSON.stringify(res) + "\n"); } catch (e) {}
                }).catch(function (err) {
                  try { c.write(JSON.stringify({ ok: false, error: err.message }) + "\n"); } catch (e) {}
                });
              })(conn);
            } else {
              conn.write(JSON.stringify(result) + "\n");
            }
          } catch (e) {
            try { conn.write(JSON.stringify({ ok: false, error: "parse error" }) + "\n"); } catch (e2) {}
          }
        }
      });

      conn.on("error", function () {});
    });

    var retried = false;
    server.on("error", function (err) {
      if (err.code === "EADDRINUSE" && !retried) {
        retried = true;
        console.log("[ipc] Socket in use, removing stale socket and retrying...");
        try { fs.unlinkSync(sockPath); } catch (e) {}
        listenClosed(server, sockPath);
      } else if (err.code === "ENOENT" && !retried) {
        // Parent directory missing — create it and retry once.
        retried = true;
        console.log("[ipc] Socket directory missing, creating and retrying...");
        try { fs.mkdirSync(require("path").dirname(sockPath), { recursive: true, mode: 0o700 }); } catch (e) {}
        listenClosed(server, sockPath);
      } else {
        console.error("[ipc] Failed to bind socket:", err.message);
        process.exit(1);
      }
    });
    listenClosed(server, sockPath);
    _server = server;
  }

  if (process.platform !== "win32") {
    probeSocketState(sockPath).then(function (state) {
      if (closed) return;
      if (state === "alive" || state === "timeout" || state === "denied" || state === "error") {
        // A socket that did not answer is not proof the daemon is gone: treat
        // it as live rather than unlinking it out from under a busy daemon.
        console.error(state === "alive"
          ? "[ipc] Refusing to start: a live daemon is already listening on " + sockPath
          : "[ipc] Refusing to start: the existing socket at " + sockPath + " did not answer (" + state + ")");
        if (typeof onLiveDaemon === "function") {
          onLiveDaemon();
        } else {
          process.exit(1);
        }
        return;
      }
      // Socket file (if any) is genuinely stale — safe to remove before binding.
      if (typeof onStale === "function") onStale(state);
      try { fs.unlinkSync(sockPath); } catch (e) {}
      doBind();
    });
  } else {
    doBind();
  }

  return handle;
}

/**
 * Send a command to the daemon IPC server and wait for response.
 * Returns a Promise resolving to the parsed response.
 */
function sendIPCCommand(sockPath, message, timeout) {
  var timeoutMs = timeout || 3000;
  return new Promise(function (resolve) {
    var client = net.connect(sockPath);
    var buffer = "";
    var done = false;

    var timer = setTimeout(function () {
      if (!done) {
        done = true;
        client.destroy();
        resolve({ ok: false, error: "timeout" });
      }
    }, timeoutMs);

    client.on("connect", function () {
      client.write(JSON.stringify(message) + "\n");
    });

    client.on("data", function (chunk) {
      buffer += chunk;
      var idx = buffer.indexOf("\n");
      if (idx !== -1 && !done) {
        done = true;
        clearTimeout(timer);
        try {
          var resp = JSON.parse(buffer.substring(0, idx));
          resolve(resp);
        } catch (e) {
          resolve({ ok: false, error: "invalid response" });
        }
        client.destroy();
      }
    });

    client.on("error", function (err) {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err.code === "ECONNREFUSED" ? "daemon not responding" : err.message });
      }
    });
  });
}

module.exports = {
  createIPCServer: createIPCServer,
  sendIPCCommand: sendIPCCommand,
  probeSocket: probeSocket,
  probeSocketState: probeSocketState,
  probeSocketDetail: probeSocketDetail,
  classifyConnectError: classifyConnectError,
};
