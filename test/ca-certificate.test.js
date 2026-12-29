// The CA certificate a console offers for download: only the certificate that
// issued the one in use, with its SHA-256 fingerprint. The table asks the module;
// the rows after it start a real daemon and ask its ports and its socket.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var http = require("http");
var https = require("https");
var { spawn } = require("child_process");
var { JSDOM } = require("jsdom");
var ready = require("./helpers/daemon-readiness");
var trial = require("./helpers/trial-ca");

var ROOT = path.join(__dirname, "..");
var made = null;

test.before(function () {
  var ca = trial.make("rootCA", trial.MKCERT_NAME);
  var other = trial.make("rootCA", "/O=Example/CN=Example CA");
  made = {
    ca: ca,
    twin: trial.make("rootCA", trial.MKCERT_NAME),
    other: other,
    leaf: trial.make("cert", "/CN=localhost", ca),
    otherLeaf: trial.make("cert", "/CN=localhost", other),
    fingerprint: trial.fingerprint(ca.cert),
  };
});

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-ca-row-"));
}

function write(text) {
  var file = path.join(scratch(), "rootCA.pem");
  fs.writeFileSync(file, text);
  return file;
}

// A file with the CA's key before the certificate and another certificate after it.
function bundle() {
  return write(fs.readFileSync(made.ca.key, "utf8") + made.ca.pem + made.other.pem);
}

// Puts the CA where mkcert keeps it below `dir` and returns the variable to set.
function place(variable, parts) {
  var dir = scratch();
  var folder = path.join.apply(path, [dir].concat(parts));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "rootCA.pem"), made.ca.pem);
  var env = {};
  env[variable] = dir;
  return env;
}

var HOME_FOLDER = process.platform === "darwin" ? ["Library", "Application Support", "mkcert"] : [".local", "share", "mkcert"];
var PLACE_VARIABLES = ["CAROOT", "XDG_DATA_HOME", "HOME", "LocalAppData"];

// saved: the path in the config. offered: whether the CA is given. logged: what
// the one line says, or null for silence.
var ROWS = [
  { name: "the issuer of the certificate in use", saved: function () { return made.ca.cert; }, offered: true },
  { name: "a file with a key and another certificate", saved: bundle, offered: true },
  { name: "another CA", saved: function () { return made.other.cert; }, logged: /did not issue/ },
  { name: "the same name with another key", saved: function () { return made.twin.cert; }, logged: /did not issue/ },
  { name: "a certificate that is no CA", saved: function () { return made.leaf.cert; }, logged: /is not a CA/ },
  { name: "no certificate in the file", saved: function () { return write("nothing here"); }, logged: /cannot be read/ },
  { name: "no file", saved: function () { return path.join(scratch(), "rootCA.pem"); }, logged: /cannot be read/ },
  { name: "no path: CAROOT", env: function () { return place("CAROOT", []); }, offered: true },
  { name: "no path: XDG_DATA_HOME", env: function () { return place("XDG_DATA_HOME", ["mkcert"]); }, offered: true },
  { name: "no path: below the home folder", env: function () { return place("HOME", HOME_FOLDER); }, offered: true },
  { name: "no path, nothing there, issued by mkcert", env: function () { return { HOME: scratch() }; }, logged: /no CA certificate found/ },
  { name: "no path, nothing there, another issuer", leaf: "otherLeaf", env: function () { return { HOME: scratch() }; } },
];

test("the CA is offered only if it issued the certificate in use", { skip: process.platform === "win32" }, async function (t) {
  for (var row of ROWS) {
    await t.test(row.name, function () {
      var load = require("../lib/ca-certificate").load;
      var kept = {};
      var env = row.env ? row.env() : {};
      PLACE_VARIABLES.forEach(function (name) {
        kept[name] = process.env[name];
        if (name !== "HOME") delete process.env[name];
      });
      Object.assign(process.env, env);
      var lines = [];
      var offered;
      try {
        offered = load(made[row.leaf || "leaf"].pem, row.saved && row.saved(), function (line) { lines.push(line); });
      } finally {
        PLACE_VARIABLES.forEach(function (name) {
          if (kept[name] === undefined) delete process.env[name];
          else process.env[name] = kept[name];
        });
      }
      if (row.offered) {
        assert.equal(offered.pem.trim(), made.ca.pem.trim());
        assert.equal(offered.fingerprint, made.fingerprint);
      } else {
        assert.equal(offered, null);
      }
      assert.equal(lines.length, row.logged ? 1 : 0, lines.join("\n"));
      if (row.logged) assert.match(lines[0], row.logged);
    });
  }
});

// --- a real daemon ---

function get(client, port, urlPath) {
  return new Promise(function (resolve, reject) {
    var req = client.get({ host: "127.0.0.1", port: port, path: urlPath, rejectUnauthorized: false }, function (res) {
      var body = "";
      res.setEncoding("utf8");
      res.on("data", function (c) { body += c; });
      res.on("end", function () { resolve({ status: res.statusCode, body: body }); });
    });
    req.on("error", reject);
  });
}

// The daemon's answer to get_status. It binds its socket after a check that
// listening does not wait for, so an early question finds none.
async function socketStatus(sock, boundMs) {
  var send = require("../lib/ipc").sendIPCCommand;
  var end = Date.now() + boundMs;
  for (;;) {
    var status = await send(sock, { cmd: "get_status" }, boundMs);
    if (status.ok) return status;
    assert.ok(Date.now() < end, "the socket never answered: " + status.error);
    await new Promise(function (resolve) { setTimeout(resolve, 50); });
  }
}

// Starts lib/daemon.js with TLS on and `caPath` in its config, runs `body`, ends it.
async function withDaemon(caPath, body) {
  var home = scratch();
  var consoleDir = path.join(home, "console");
  fs.mkdirSync(path.join(consoleDir, "certs"), { recursive: true });
  fs.copyFileSync(made.leaf.cert, path.join(consoleDir, "certs", "cert.pem"));
  fs.copyFileSync(made.leaf.key, path.join(consoleDir, "certs", "key.pem"));
  var port = await ready.findFreePort();
  var config = path.join(consoleDir, "daemon.json");
  fs.writeFileSync(config, JSON.stringify({ port: port, host: "127.0.0.1", tls: true, caPath: caPath, projects: [] }), { mode: 0o600 });
  var env = Object.assign({}, process.env, {
    HOME: home, USERPROFILE: home, CLAGENTIC_CONSOLE_HOME: home, CLAGENTIC_CONSOLE_CONFIG: config, DISABLE_UPDATES: "1",
  });
  delete env.SUDO_USER;
  var proc = spawn(process.execPath, [path.join(ROOT, "lib", "daemon.js")], { env: env, stdio: ["ignore", "pipe", "pipe"] });
  var log = ready.captureLog(proc);
  try {
    await ready.waitForDaemonListening(proc, log.getLog, 20000);
    var status = await socketStatus(path.join(consoleDir, "daemon.sock"), 10000);
    await ready.waitForServer(port + 1, 5000);
    await body({ port: port, status: status, log: log.getLog });
  } finally {
    await ready.killAndWait(proc);
  }
}

var FINGERPRINT = /(?:[0-9A-F]{2}:){31}[0-9A-F]{2}/;

test("a daemon offers the CA on both ports, and the socket names openssl's fingerprint of it", async function () {
  await withDaemon(bundle(), async function (d) {
    var secure = await get(https, d.port, "/ca/download");
    var plain = await get(http, d.port + 1, "/ca/download");
    assert.equal(secure.body.trim(), made.ca.pem.trim(), "HTTPS");
    assert.equal(plain.body, secure.body, "plain HTTP");
    assert.equal(d.status.caFingerprint, trial.fingerprint(write(plain.body)));
    var beside = await get(http, d.port + 1, "/certs/key.pem");
    assert.equal(beside.body.indexOf("PRIVATE KEY"), -1);
    var setup = await get(http, d.port + 1, "/setup");
    assert.match(setup.body, /data-has-cert="true"/);
    assert.match(setup.body, /SHA-256 fingerprint/);
    assert.doesNotMatch(setup.body, FINGERPRINT);
  });
});

// A link without a colour is the browser's own blue, which cannot be read on a dark theme.
test("the download link in the settings takes the theme's accent colour", function () {
  var page = new JSDOM(fs.readFileSync(path.join(ROOT, "lib", "public", "index.html"), "utf8")).window.document;
  assert.match(page.querySelector("#settings-ca a").getAttribute("style") || "", /(^|;)\s*color:\s*var\(--accent\)/);
});

test("a daemon whose saved CA did not issue its certificate starts and offers nothing", async function () {
  await withDaemon(made.twin.cert, async function (d) {
    for (var target of [[https, d.port], [http, d.port + 1]]) {
      var answer = await get(target[0], target[1], "/ca/download");
      assert.equal(answer.body.indexOf("CERTIFICATE-----"), -1);
    }
    assert.equal("caFingerprint" in d.status, false);
    assert.match((await get(http, d.port + 1, "/setup")).body, /data-has-cert="false"/);
    assert.equal(d.log().split("\n").filter(function (l) { return /did not issue/.test(l); }).length, 1);
  });
});
