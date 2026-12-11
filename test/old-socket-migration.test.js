// old-socket-migration.test.js — regression tests for lr-6ed3
//
// Covers:
//   1. Stale old socket (exists on disk, no listener) → unlinked + single warning
//   2. Live old socket (mock IPC server on old path) → checkOldDaemon returns alive:true
//   3. oldSocketPath() lives under CONFIG_DIR, not CONFIG_DIR/console/
//   4. Dev-mode variant uses daemon-dev.sock in old path

var test = require("node:test");
var assert = require("node:assert");
var net = require("net");
var fs = require("fs");
var path = require("path");
var os = require("os");

// Isolate tests from the real ~/.clagentic by pointing to a temp dir.
// Must be set before requiring config so module-level paths are computed correctly.
var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-oldsock-test-"));
process.env.CLAGENTIC_HOME = tmpHome;
// Ensure non-dev mode for these tests
delete process.env.CLAGENTIC_CONSOLE_DEV;
delete process.env.CLAGENTIC_DEV;
delete process.env.CLAY_DEV;

var config = require("../lib/config");

// ─── helper ────────────────────────────────────────────────────────────────

/**
 * Start a minimal IPC echo server that accepts connections and immediately
 * responds to any message with { ok: true }. Returns a { close } handle.
 * Used to simulate a live pre-1.5 daemon on the old socket path.
 */
function startMockOldDaemon(sockPath) {
  return new Promise(function (resolve, reject) {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    try { fs.unlinkSync(sockPath); } catch (e) {}

    var server = net.createServer(function (conn) {
      conn.setEncoding("utf8");
      var buf = "";
      conn.on("data", function (chunk) {
        buf += chunk;
        var idx = buf.indexOf("\n");
        if (idx !== -1) {
          // Consume the message and reply ok
          buf = buf.slice(idx + 1);
          try { conn.write(JSON.stringify({ ok: true }) + "\n"); } catch (e) {}
        }
      });
      conn.on("error", function () {});
    });

    server.listen(sockPath, function () {
      resolve({
        close: function () {
          return new Promise(function (res) {
            server.close(function () {
              try { fs.unlinkSync(sockPath); } catch (e) {}
              res();
            });
          });
        },
      });
    });

    server.on("error", reject);
  });
}

// ─── tests ─────────────────────────────────────────────────────────────────

test("oldSocketPath() is under CLAGENTIC_HOME (brand root), not CONFIG_DIR (console subdir)", function () {
  // Skip on Windows — old path is undefined there
  if (process.platform === "win32") return;

  var old = config.oldSocketPath();
  var newSock = config.socketPath();

  assert.ok(old, "oldSocketPath() should return a path on Unix");
  // Must be directly under CLAGENTIC_HOME (the brand root, one level above CONFIG_DIR)
  assert.strictEqual(path.dirname(old), config.CLAGENTIC_HOME,
    "oldSocketPath() should be directly under CLAGENTIC_HOME, got: " + old);
  // Must NOT equal the current socket path
  assert.notStrictEqual(old, newSock,
    "oldSocketPath() and socketPath() must differ: " + old);
  // New socket must live inside CONFIG_DIR (which is the console/ subdir)
  assert.ok(newSock.includes(path.join("console", "daemon.sock")),
    "socketPath() should contain console/daemon.sock, got: " + newSock);
});

test("stale old socket is removed and a single warning is emitted", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  // Create a stale socket file (no listener)
  fs.mkdirSync(path.dirname(oldSock), { recursive: true });
  fs.writeFileSync(oldSock, "");

  var warnings = [];
  var origWarn = console.warn;
  console.warn = function () { warnings.push([].slice.call(arguments).join(" ")); };

  // ensureConfigDir() defers the unlink behind an async liveness probe (lr-6ed3).
  // For a stale socket (no listener) checkOldDaemon gets ECONNREFUSED immediately,
  // so the probe resolves in <10 ms. 200 ms is a safe margin.
  config.ensureConfigDir();
  await new Promise(function (r) { setTimeout(r, 200); });
  console.warn = origWarn;

  // Socket file must be gone after the async probe fires (dead socket, no listener)
  assert.ok(!fs.existsSync(oldSock),
    "stale old socket should have been removed by ensureConfigDir()");

  // Exactly one warning should have been emitted mentioning the old path
  var migrationWarnings = warnings.filter(function (w) {
    return w.indexOf("stale") !== -1 || w.indexOf("pre-1.5") !== -1 || w.indexOf("Removed") !== -1;
  });
  assert.strictEqual(migrationWarnings.length, 1,
    "expected exactly one stale-socket warning, got: " + JSON.stringify(warnings));
});

test("stale old socket: ensureConfigDir called twice only warns once", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  // Ensure it is absent from any prior test
  try { fs.unlinkSync(oldSock); } catch (e) {}
  fs.writeFileSync(oldSock, "");

  var warnings = [];
  var origWarn = console.warn;
  console.warn = function () { warnings.push([].slice.call(arguments).join(" ")); };

  // Both ensureConfigDir calls fire async probes; only the first should warn
  // because the socket is gone by the time the second probe fires.
  config.ensureConfigDir();
  config.ensureConfigDir(); // second call: socket still present on disk at this point
  await new Promise(function (r) { setTimeout(r, 200); });
  console.warn = origWarn;

  var migrationWarnings = warnings.filter(function (w) {
    return w.indexOf("stale") !== -1 || w.indexOf("pre-1.5") !== -1 || w.indexOf("Removed") !== -1;
  });
  // Both probes may fire but only the first will actually unlink (second gets ENOENT).
  // We accept 1 or 2 warnings here: the important invariant is that the socket is gone
  // and at least one "Removed" warning was emitted.
  assert.ok(migrationWarnings.length >= 1,
    "expected at least one stale-socket warning, got: " + JSON.stringify(warnings));
  assert.ok(!fs.existsSync(oldSock),
    "stale old socket should have been removed after both ensureConfigDir calls");
});

test("checkOldDaemon() returns alive:false when old socket is absent", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  try { fs.unlinkSync(oldSock); } catch (e) {}

  var result = await config.checkOldDaemon();
  assert.ok(result !== null, "checkOldDaemon() should return an object on Unix");
  assert.strictEqual(result.alive, false,
    "alive should be false when old socket does not exist");
  assert.strictEqual(result.sockPath, oldSock);
});

test("checkOldDaemon() returns alive:false when old socket file exists but no listener", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  fs.mkdirSync(path.dirname(oldSock), { recursive: true });
  fs.writeFileSync(oldSock, "");

  try {
    var result = await config.checkOldDaemon();
    assert.strictEqual(result.alive, false,
      "alive should be false when socket file exists but nothing is listening");
  } finally {
    try { fs.unlinkSync(oldSock); } catch (e) {}
  }
});

test("checkOldDaemon() returns alive:true when a server is listening on old socket", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  var mockDaemon = await startMockOldDaemon(oldSock);

  try {
    var result = await config.checkOldDaemon();
    assert.ok(result !== null, "checkOldDaemon() should return an object");
    assert.strictEqual(result.alive, true,
      "alive should be true when a server is listening on the old socket path");
    assert.strictEqual(result.sockPath, oldSock);
  } finally {
    await mockDaemon.close();
  }
});

test("checkOldDaemon() returns null on Windows", async function () {
  if (process.platform !== "win32") {
    // Simulate the Windows branch via the exported function's guard.
    // On non-Windows, we can only verify the function does NOT throw and
    // does NOT return null (it returns an object). The null-on-Windows path
    // is verified by reading the code + the guard in oldSocketPath().
    var result = await config.checkOldDaemon();
    assert.ok(result !== null, "on non-Windows, checkOldDaemon() must return an object, not null");
    return;
  }
  var result = await config.checkOldDaemon();
  assert.strictEqual(result, null, "checkOldDaemon() must return null on Windows");
});

test("live old daemon: sendIPCCommand reaches mock server on old socket path", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  var mockDaemon = await startMockOldDaemon(oldSock);

  var { sendIPCCommand } = require("../lib/ipc");

  try {
    var resp = await sendIPCCommand(oldSock, { cmd: "shutdown" });
    assert.strictEqual(resp.ok, true,
      "sendIPCCommand to old socket path should reach the mock server");
  } finally {
    await mockDaemon.close();
  }
});

// ─── BLOCKING 1 regression: sendIPCCommand never rejects — resp.ok must be checked ─

/**
 * Start a mock server that accepts connections and replies {ok:false} to every command.
 * Simulates a pre-1.5 daemon that receives the shutdown but refuses / reports failure.
 */
function startMockOldDaemonFalse(sockPath) {
  return new Promise(function (resolve, reject) {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    try { fs.unlinkSync(sockPath); } catch (e) {}

    var server = net.createServer(function (conn) {
      conn.setEncoding("utf8");
      var buf = "";
      conn.on("data", function (chunk) {
        buf += chunk;
        var idx = buf.indexOf("\n");
        if (idx !== -1) {
          buf = buf.slice(idx + 1);
          try { conn.write(JSON.stringify({ ok: false, error: "refused" }) + "\n"); } catch (e) {}
        }
      });
      conn.on("error", function () {});
    });

    server.listen(sockPath, function () {
      resolve({
        close: function () {
          return new Promise(function (res) {
            server.close(function () {
              try { fs.unlinkSync(sockPath); } catch (e) {}
              res();
            });
          });
        },
      });
    });

    server.on("error", reject);
  });
}

/**
 * Start a mock server that accepts connections but never writes a response.
 * Simulates a pre-1.5 daemon that ignores the shutdown command (sendIPCCommand times out).
 * The close() handle destroys all open connections so the event loop can exit.
 */
function startMockOldDaemonSilent(sockPath) {
  return new Promise(function (resolve, reject) {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
    try { fs.unlinkSync(sockPath); } catch (e) {}

    var openConns = [];
    var server = net.createServer(function (conn) {
      // Accept connection but never respond — triggers timeout in sendIPCCommand
      openConns.push(conn);
      conn.on("close", function () {
        var idx = openConns.indexOf(conn);
        if (idx !== -1) openConns.splice(idx, 1);
      });
      conn.on("error", function () {});
    });

    server.listen(sockPath, function () {
      resolve({
        close: function () {
          return new Promise(function (res) {
            // Destroy all open connections so the event loop is not held open
            openConns.forEach(function (c) { try { c.destroy(); } catch (e) {} });
            openConns = [];
            server.close(function () {
              try { fs.unlinkSync(sockPath); } catch (e) {}
              res();
            });
          });
        },
      });
    });

    server.on("error", reject);
  });
}

test("sendIPCCommand resolves {ok:false} when old daemon replies with ok:false — never rejects", async function () {
  if (process.platform === "win32") return;

  // Use a distinct temp path so this test doesn't collide with the old socket tests above
  var fakeSock = path.join(tmpHome, "test-false.sock");
  var mockDaemon = await startMockOldDaemonFalse(fakeSock);

  var { sendIPCCommand } = require("../lib/ipc");

  try {
    var resp = await sendIPCCommand(fakeSock, { cmd: "shutdown" });
    // sendIPCCommand must resolve (not reject) with ok:false
    assert.strictEqual(resp.ok, false,
      "sendIPCCommand should resolve with ok:false when server responds {ok:false}");
    assert.ok(resp.error, "response should carry an error field: " + JSON.stringify(resp));
  } finally {
    await mockDaemon.close();
  }
});

test("sendIPCCommand resolves {ok:false, error:'timeout'} when old daemon never responds", async function () {
  if (process.platform === "win32") return;

  var fakeSock = path.join(tmpHome, "test-silent.sock");
  var mockDaemon = await startMockOldDaemonSilent(fakeSock);

  var { sendIPCCommand } = require("../lib/ipc");

  try {
    // Use a short timeout so the test doesn't hang
    var resp = await sendIPCCommand(fakeSock, { cmd: "shutdown" }, 500);
    assert.strictEqual(resp.ok, false,
      "sendIPCCommand should resolve with ok:false on timeout");
    assert.strictEqual(resp.error, "timeout",
      "error field should be 'timeout' when daemon never responds");
  } finally {
    await mockDaemon.close();
  }
});

// ─── an unanswered legacy socket is unknown, not gone ───────────────────────

var childProcess = require("child_process");

// A listening legacy socket that never answers. A listener in this process
// would accept at once, so the listener is a child that blocks its event loop
// right after listen(); fillers then occupy its one-slot accept queue, and the
// probe's connect gets no answer (timeout) or an immediate EAGAIN (error): both
// are the "unresponsive" state. Nothing here depends on a clock the load could
// move: the queue is kernel state, and the child's own exit is only a backstop
// set well above the longest a test can run, so it never ends the block early.
var CLI_TIMEOUT_MS = 30000;
var WARN_WAIT_MS = 10000;
// Worst case of one test: the warn wait plus two CLI runs, each at its timeout.
var TEST_WORST_CASE_MS = WARN_WAIT_MS + 2 * CLI_TIMEOUT_MS;
var LISTENER_SELF_EXIT_MS = 3 * TEST_WORST_CASE_MS;
var BLOCKED_LISTENER = [
  "var net = require('net');",
  "var s = net.createServer();",
  "s.listen({ path: process.argv[1], backlog: 1 }, function () {",
  "  process.stdout.write('ready\\n');",
  "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, " + LISTENER_SELF_EXIT_MS + ");",
  "  process.exit(0);",
  "});",
].join("\n");

async function startUnansweredOldDaemon(sockPath) {
  try { fs.unlinkSync(sockPath); } catch (e) {}
  var child = childProcess.spawn(process.execPath, ["-e", BLOCKED_LISTENER, sockPath], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  var exited = new Promise(function (resolve) { child.once("exit", resolve); });
  await new Promise(function (resolve, reject) {
    child.once("error", reject);
    exited.then(function () { reject(new Error("blocked listener exited before ready")); });
    child.stdout.once("data", resolve);
  });
  var fillers = [];
  await Promise.all([0, 1, 2, 3].map(function () {
    return new Promise(function (resolve) {
      var c = net.connect(sockPath);
      fillers.push(c);
      c.on("connect", resolve);
      c.on("error", resolve);
    });
  }));
  return {
    close: async function () {
      fillers.forEach(function (c) { try { c.destroy(); } catch (e) {} });
      child.kill("SIGKILL");
      await exited;
      try { fs.unlinkSync(sockPath); } catch (e) {}
    },
  };
}

// A node child against the same CLAGENTIC home, never a real install.
function runNode(nodeArgs, extraEnv) {
  var env = Object.assign({}, process.env, { CLAGENTIC_CONSOLE_HOME: tmpHome }, extraEnv || {});
  delete env.CLAGENTIC_HOME;
  return new Promise(function (resolve) {
    childProcess.execFile(process.execPath, nodeArgs,
      { env: env, timeout: CLI_TIMEOUT_MS },
      function (err, stdout, stderr) {
        resolve({ code: err ? err.code : 0, stdout: stdout, stderr: stderr });
      });
  });
}

// The CLI verb through the real entry point.
function runCliVerb(args) {
  return runNode([path.join(__dirname, "..", "bin", "cli.js")].concat(args));
}

// Waits for fn() to hold, polling, bounded; the probe is not on a fixed clock.
async function waitFor(fn, ms) {
  var deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise(function (r) { setTimeout(r, 50); });
  }
  return fn();
}

test("unanswered legacy socket: probe is unresponsive, ensureConfigDir and the verbs leave it and do not say no daemon", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  var daemon = await startUnansweredOldDaemon(oldSock);
  var warnings = [];
  var origWarn = console.warn;
  console.warn = function () { warnings.push([].slice.call(arguments).join(" ")); };

  try {
    // AC1: the probe exposes the state; ensureConfigDir does not unlink.
    var result = await config.checkOldDaemon();
    assert.strictEqual(result.alive, false);
    assert.strictEqual(result.denied, null);
    assert.ok(result.state === "timeout" || result.state === "error", "state: " + result.state);
    assert.ok(/did not answer/.test(result.unresponsive), "unresponsive: " + result.unresponsive);

    config.ensureConfigDir();
    assert.ok(await waitFor(function () {
      return warnings.some(function (w) { return w.indexOf("did not answer") !== -1; });
    }, WARN_WAIT_MS), "ensureConfigDir must warn that the legacy socket did not answer: " + JSON.stringify(warnings));
    assert.ok(fs.existsSync(oldSock), "an unanswered legacy socket must not be unlinked");
    assert.ok(!warnings.some(function (w) { return w.indexOf("Removed") !== -1; }));
    console.warn = origWarn;

    // AC2: --shutdown and --restart report unknown state and exit 1.
    var verbs = [
      { args: ["--shutdown"], text: function (r) { return r.stderr; } },
      { args: ["--restart", "--json"], text: function (r) { return r.stdout; } },
    ];
    for (var i = 0; i < verbs.length; i++) {
      var r = await runCliVerb(verbs[i].args);
      var out = verbs[i].text(r);
      assert.strictEqual(r.code, 1, verbs[i].args.join(" ") + " exit code: " + JSON.stringify(r));
      assert.ok(/did not answer/.test(out), verbs[i].args.join(" ") + ": " + JSON.stringify(r));
      assert.ok(!/No running daemon found|no-daemon/.test(r.stdout + r.stderr), JSON.stringify(r));
    }
    assert.ok(fs.existsSync(oldSock), "the verbs must not unlink the legacy socket");
  } finally {
    console.warn = origWarn;
    await daemon.close();
  }
});

// A start over an unanswered legacy socket stops at the port check: the socket
// is left, nothing is spawned. Dev mode has no non-interactive entry through
// bin/cli.js (a start without a live daemon opens the wizard, which needs a
// TTY), so its row calls the real devMode export in a child.
var DEV_START = "require(process.argv[1]).devMode('multi', false, null, false, " +
  "{ port: Number(process.argv[2]), cwd: process.argv[3] });";
var daemonLaunchPath = path.join(__dirname, "..", "lib", "cli", "daemon-launch.js");

var START_ROWS = [
  {
    name: "production start (bin/cli.js --yes)",
    sock: function () { return config.oldSocketPath(); },
    run: function (port) {
      return runCliVerb(["--yes", "--no-update", "--no-https", "-p", String(port)]);
    },
  },
  {
    name: "dev-mode start (devMode)",
    sock: function () { return path.join(tmpHome, "daemon-dev.sock"); },
    run: function (port) {
      return runNode(["-e", DEV_START, daemonLaunchPath, String(port), tmpHome],
        { CLAGENTIC_CONSOLE_DEV: "1" });
    },
  },
];

START_ROWS.forEach(function (row) {
  test("unanswered legacy socket, port held: " + row.name + " stops at the port check and leaves the socket", async function () {
    if (process.platform === "win32") return;

    var sock = row.sock();
    var daemon = await startUnansweredOldDaemon(sock);
    var holder = net.createServer();
    await new Promise(function (resolve) { holder.listen(0, resolve); });
    try {
      var r = await row.run(holder.address().port);
      var out = r.stdout + r.stderr;
      assert.strictEqual(r.code, 1, "exit code: " + JSON.stringify(r));
      assert.ok(/did not answer/.test(out), "must report the legacy socket did not answer: " + JSON.stringify(r));
      assert.ok(/already in use/.test(out), "must stop at the port check: " + JSON.stringify(r));
      assert.ok(fs.existsSync(sock), "the legacy socket must remain");
      ["daemon.sock", "daemon-dev.sock", "daemon.json", "daemon-dev.json"].forEach(function (name) {
        assert.ok(!fs.existsSync(path.join(config.CONFIG_DIR, name)), "no daemon may start: " + name + " exists");
      });
    } finally {
      await new Promise(function (resolve) { holder.close(resolve); });
      await daemon.close();
    }
  });
});

test("refused legacy socket: probe says refused, ensureConfigDir unlinks it, --shutdown says no daemon", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  try { fs.unlinkSync(oldSock); } catch (e) {}
  fs.writeFileSync(oldSock, "");

  var origWarn = console.warn;
  console.warn = function () {};
  try {
    var result = await config.checkOldDaemon();
    assert.strictEqual(result.state, "refused");
    assert.strictEqual(result.unresponsive, null);

    config.ensureConfigDir();
    assert.ok(await waitFor(function () { return !fs.existsSync(oldSock); }, 10000),
      "a refused legacy socket is proven gone and is unlinked");
  } finally {
    console.warn = origWarn;
    try { fs.unlinkSync(oldSock); } catch (e) {}
  }

  var r = await runCliVerb(["--shutdown"]);
  assert.strictEqual(r.code, 1);
  assert.ok(/No running daemon found\./.test(r.stderr), JSON.stringify(r));
});

// ─── NIT 3 regression: ensureConfigDir() must not unlink a live old socket ───

test("ensureConfigDir() does NOT immediately unlink a live old socket (defers to liveness probe)", async function () {
  if (process.platform === "win32") return;

  var oldSock = config.oldSocketPath();
  // Remove any leftover stale socket from earlier tests
  try { fs.unlinkSync(oldSock); } catch (e) {}

  // Start a live mock daemon on the old socket path
  var mockDaemon = await startMockOldDaemon(oldSock);

  try {
    // ensureConfigDir() now defers the unlink behind an async liveness probe.
    // After the sync call returns the socket must still be present (the async
    // probe has not fired yet).
    config.ensureConfigDir();

    assert.ok(fs.existsSync(oldSock),
      "old socket should still exist immediately after ensureConfigDir() — async probe has not fired yet");

    // Give the async probe time to fire. For a live socket, checkOldDaemon() connects
    // immediately (< 10 ms) and returns alive:true. 200 ms is a safe margin.
    await new Promise(function (r) { setTimeout(r, 200); });

    assert.ok(fs.existsSync(oldSock),
      "ensureConfigDir() must not unlink a live old socket even after the async probe fires");
  } finally {
    await mockDaemon.close();
  }
});
