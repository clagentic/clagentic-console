// The browser libraries the page loads at start are exact-pinned dependencies
// served from this origin through a fixed table (lib/vendor-assets.js): the
// page names none of them on a CDN, every listed path is served with its
// content type, and any other path under the prefix is a 404 that reads no
// file.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var http = require("http");
var { removeTempHome } = require("./helpers/remove-temp-home");

var REPO = path.resolve(__dirname, "..");
var PKG = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
var LOCK = JSON.parse(fs.readFileSync(path.join(REPO, "package-lock.json"), "utf8"));
var INDEX_HTML = fs.readFileSync(path.join(REPO, "lib", "public", "index.html"), "utf8");

// One row per page-start asset: its URL name, content type, the package that
// holds it and the file inside it.
var ASSETS = [
  { name: "xterm.css", ct: /^text\/css/, pkg: "@xterm/xterm", file: "css/xterm.css" },
  { name: "dompurify.js", ct: /^application\/javascript/, pkg: "dompurify", file: "dist/purify.min.js" },
  { name: "highlight.js", ct: /^application\/javascript/, pkg: "@highlightjs/cdn-assets", file: "highlight.min.js" },
  { name: "lucide.js", ct: /^application\/javascript/, pkg: "lucide", file: "dist/umd/lucide.min.js" },
  { name: "twemoji.js", ct: /^application\/javascript/, pkg: "twemoji", file: "dist/twemoji.min.js" },
  { name: "mermaid.js", ct: /^application\/javascript/, pkg: "mermaid", file: "dist/mermaid.min.js" },
  { name: "qrcode-generator.js", ct: /^application\/javascript/, pkg: "qrcode-generator", file: "qrcode.js" },
  { name: "xterm.js", ct: /^application\/javascript/, pkg: "@xterm/xterm", file: "lib/xterm.js" },
  { name: "addon-fit.js", ct: /^application\/javascript/, pkg: "@xterm/addon-fit", file: "lib/addon-fit.js" },
  { name: "addon-web-links.js", ct: /^application\/javascript/, pkg: "@xterm/addon-web-links", file: "lib/addon-web-links.js" },
  { name: "addon-webgl.js", ct: /^application\/javascript/, pkg: "@xterm/addon-webgl", file: "lib/addon-webgl.js" },
];

// Paths that must be a 404: unknown names, a directory, traversal in plain and
// encoded form, at the root and under a project.
var REFUSED = [
  "/vendor/",
  "/vendor/unknown.js",
  "/vendor/xterm.js/",
  "/vendor/../package.json",
  "/vendor/%2e%2e/package.json",
  "/vendor/%2e%2e%2fpackage.json",
  "/vendor/..%2fpackage.json",
  "/vendor/xterm.js%00.css",
  "/p/vend/vendor/unknown.js",
  "/p/vend/vendor/%2e%2e/package.json",
  "/p/vend/vendor/../package.json",
];

function get(port, urlPath) {
  return new Promise(function (resolve, reject) {
    var req = http.get({ hostname: "127.0.0.1", port: port, path: urlPath }, function (res) {
      var chunks = [];
      res.on("data", function (c) { chunks.push(c); });
      res.on("end", function () {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    req.setTimeout(10000, function () { req.destroy(new Error("timeout " + urlPath)); });
  });
}

async function start(t) {
  var root = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-vendor-"));
  var home = path.join(root, "home");
  fs.mkdirSync(path.join(home, "userhome", ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, "console"), { recursive: true });
  process.env.CLAGENTIC_CONSOLE_HOME = home;
  process.env.HOME = path.join(home, "userhome");
  var relay = require("../lib/server").createServer({ port: 0 });
  await new Promise(function (resolve) { relay.server.listen(0, "127.0.0.1", resolve); });
  var projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir);
  relay.addProject(projectDir, "vend", "vend", null, null, null);
  t.after(async function () {
    try { await relay.destroyAll(); } catch (e) { t.diagnostic("destroyAll: " + e.message); }
    await new Promise(function (resolve) { relay.server.close(function () { resolve(); }); });
    if (typeof relay.server.closeAllConnections === "function") relay.server.closeAllConnections();
    await removeTempHome(root);
  });
  return relay.server.address().port;
}

function packageDir(pkg) {
  return path.join(REPO, "node_modules", pkg);
}

test("vendor route: each listed path is served from its package with its content type", async function (t) {
  var port = await start(t);
  for (var i = 0; i < ASSETS.length; i++) {
    var a = ASSETS[i];
    var onDisk = fs.readFileSync(path.join(packageDir(a.pkg), a.file));
    var viaRoot = await get(port, "/vendor/" + a.name);
    assert.equal(viaRoot.status, 200, a.name);
    assert.match(viaRoot.headers["content-type"], a.ct, a.name + " content type");
    assert.equal(viaRoot.headers["cache-control"], "no-cache", a.name + " cache-control");
    assert.ok(viaRoot.body.equals(onDisk), a.name + " is the package file");
    var viaProject = await get(port, "/p/vend/vendor/" + a.name);
    assert.equal(viaProject.status, 200, a.name + " under a project");
    assert.ok(viaProject.body.equals(onDisk), a.name + " under a project is the package file");
  }
});

test("vendor route: any other path is a 404 and reads no file outside the table", async function (t) {
  var port = await start(t);
  var read = [];
  var realRead = fs.readFileSync;
  fs.readFileSync = function (file) {
    read.push(String(file));
    return realRead.apply(fs, arguments);
  };
  try {
    for (var i = 0; i < REFUSED.length; i++) {
      var res = await get(port, REFUSED[i]);
      assert.equal(res.status, 404, REFUSED[i]);
      assert.ok(!res.body.toString("utf8").includes('"name"'), REFUSED[i] + " leaked a file");
    }
  } finally {
    fs.readFileSync = realRead;
  }
  assert.deepEqual(read.filter(function (f) { return f.indexOf("package.json") !== -1; }), []);
});

test("index.html: the page-start scripts and stylesheet name this origin, in the table's order, and no CDN", function () {
  var external = INDEX_HTML.match(/<(?:script|link)\b[^>]*\b(?:src|href)="https?:\/\/cdn\.jsdelivr\.net[^"]*"/g) || [];
  assert.deepEqual(external, [], "a script or stylesheet tag still names the CDN");
  var named = (INDEX_HTML.match(/(?:src|href)="\/vendor\/[^"]+"/g) || []).map(function (m) {
    return m.replace(/^(?:src|href)="\/vendor\//, "").replace(/"$/, "");
  });
  assert.deepEqual(named, ASSETS.map(function (a) { return a.name; }));
  // xterm's addons extend its global, and the addons and the modules read the
  // others, so the load order is part of the contract.
  var order = ["xterm.js", "addon-fit.js", "addon-web-links.js", "addon-webgl.js"].map(function (n) { return named.indexOf(n); });
  assert.deepEqual(order, order.slice().sort(function (x, y) { return x - y; }));
});

test("package: each served library is a runtime dependency at one exact version, locked", function () {
  var pkgs = Array.from(new Set(ASSETS.map(function (a) { return a.pkg; })));
  pkgs.forEach(function (name) {
    var range = PKG.dependencies[name];
    assert.match(range, /^\d+\.\d+\.\d+$/, name + " must be an exact version, got " + range);
    var locked = LOCK.packages["node_modules/" + name];
    assert.ok(locked, name + " is in package-lock.json");
    assert.equal(locked.version, range, name + " lock version");
    var installed = JSON.parse(fs.readFileSync(path.join(packageDir(name), "package.json"), "utf8"));
    assert.equal(installed.version, range, name + " installed version");
  });
});
