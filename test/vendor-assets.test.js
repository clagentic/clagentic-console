// The browser libraries the page loads at start are exact-pinned dependencies
// served from this origin through a fixed table (lib/vendor-assets.js): the
// page names none of them on a CDN, every listed path is served with its
// content type and an ETag that answers a repeat request with a 304, and any
// other path under the prefix is a 404 that reads no file.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var vm = require("vm");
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
  { name: "material-file-icons.js", ct: /^application\/javascript/, pkg: "material-file-icons", file: "dist/index.es.js", whenNeeded: true },
];

function source(file) {
  var full = path.join(REPO, "lib", "public", file);
  return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
}

// The font files the stylesheet names, each with the package that holds it.
var FONT_PACKAGES = [
  { start: "dm-sans-", pkg: "@fontsource-variable/dm-sans", dir: "files/" },
  { start: "dm-mono-", pkg: "@fontsource/dm-mono", dir: "files/" },
  { start: "roboto-mono-", pkg: "@fontsource-variable/roboto-mono", dir: "files/" },
  { start: "nunito-", pkg: "@fontsource-variable/nunito", dir: "files/" },
  { start: "twemoji.", pkg: "twemoji-colr-font", dir: "" },
];
var FONT_NAMES = Array.from(new Set((source("css/fonts.css").match(/url\([^)]*\)/g) || []).map(function (u) {
  return u.slice(4, -1).replace(/["']/g, "").replace(/^\/vendor\/fonts\//, "");
})));
FONT_NAMES.forEach(function (file) {
  var from = FONT_PACKAGES.filter(function (p) { return file.indexOf(p.start) === 0; })[0] || { pkg: "", dir: "" };
  ASSETS.push({ name: "fonts/" + file, ct: /^font\/woff2$/, pkg: from.pkg, file: from.dir + file, whenNeeded: true });
});

// Every folder icon the file browser can ask for: each name, closed and open.
var FOLDER_BLOCK = /var FOLDER_MAP = \{([\s\S]*?)\};/.exec(source("modules/fileicons.js"))[1];
var FOLDER_NAMES = Array.from(new Set(["folder"].concat((FOLDER_BLOCK.match(/"folder-[a-z-]+"/g) || []).map(function (q) { return q.slice(1, -1); }))));
FOLDER_NAMES.forEach(function (folder) {
  [folder, folder + "-open"].forEach(function (name) {
    var file = name + (folder === "folder-redux-store" ? ".clone.svg" : ".svg");
    ASSETS.push({ name: "folder-icons/" + name + ".svg", ct: /^image\/svg\+xml$/, pkg: "material-icon-theme", file: "icons/" + file, whenNeeded: true });
  });
});

var PICTURES = "@twemoji/svg";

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
  "/vendor/fonts/",
  "/vendor/folder-icons/folder-unknown.svg",
  "/vendor/folder-icons/../package.json",
  "/vendor/emoji/",
  "/vendor/emoji/15.0.0/",
  "/vendor/emoji/15.0.0/license",
  "/vendor/emoji/15.0.0/package.json",
  "/vendor/emoji/15.0.0/readme.md",
  "/vendor/emoji/14.0.2/1f600.svg",
  "/vendor/emoji/1f600.svg",
  "/vendor/emoji/15.0.0/1F600.svg",
  "/vendor/emoji/15.0.0/../../package.json",
  "/vendor/emoji/15.0.0/%2e%2e%2fpackage.json",
  "/vendor/emoji/15.0.0/..%2f15.0.0%2f1f600.svg",
  "/vendor/emoji/15.0.0/%31f600.svg",
];

// If-None-Match forms against one file's ETag, and the status each must get.
var CONDITIONAL = [
  { label: "the ETag", value: function (etag) { return etag; }, status: 304 },
  { label: "a weak form", value: function (etag) { return "W/" + etag; }, status: 304 },
  { label: "a list holding it", value: function (etag) { return '"other", W/' + etag + ' , "last"'; }, status: 304 },
  { label: "*", value: function () { return "*"; }, status: 304 },
  { label: "another value", value: function () { return '"other"'; }, status: 200 },
  { label: "the ETag unquoted", value: function (etag) { return etag.slice(1, -1); }, status: 200 },
];

function get(port, urlPath, ifNoneMatch) {
  var headers = ifNoneMatch === undefined ? {} : { "If-None-Match": ifNoneMatch };
  return new Promise(function (resolve, reject) {
    var req = http.get({ hostname: "127.0.0.1", port: port, path: urlPath, headers: headers }, function (res) {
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
    var etag = viaRoot.headers.etag;
    assert.match(etag || "", /^"[^"]+"$/, a.name + " strong etag");
    assert.equal(viaProject.headers.etag, etag, a.name + " etag under a project");
    for (var prefix of ["/vendor/", "/p/vend/vendor/"]) {
      var again = await get(port, prefix + a.name, etag);
      assert.equal(again.status, 304, prefix + a.name + " repeat");
      assert.equal(again.headers.etag, etag, prefix + a.name + " repeat etag");
      assert.equal(again.headers["cache-control"], "no-cache", prefix + a.name + " repeat cache-control");
      assert.equal(again.body.length, 0, prefix + a.name + " repeat body");
      var stale = await get(port, prefix + a.name, '"stale"');
      assert.equal(stale.status, 200, prefix + a.name + " stale");
      assert.ok(stale.body.equals(onDisk), prefix + a.name + " stale is the package file");
    }
  }
  var sample = "/vendor/" + ASSETS[0].name;
  var sampleTag = (await get(port, sample)).headers.etag;
  for (var row of CONDITIONAL) {
    var res = await get(port, sample, row.value(sampleTag));
    assert.equal(res.status, row.status, "If-None-Match " + row.label);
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
      for (var ifNoneMatch of [undefined, "*"]) {
        var res = await get(port, REFUSED[i], ifNoneMatch);
        assert.equal(res.status, 404, REFUSED[i]);
        assert.equal(res.headers.etag, undefined, REFUSED[i] + " carries an etag");
        assert.ok(!res.body.toString("utf8").includes('"name"'), REFUSED[i] + " leaked a file");
      }
    }
    for (var a of ASSETS) {
      assert.equal((await get(port, "/vendor/" + a.name)).status, 200, a.name);
    }
  } finally {
    fs.readFileSync = realRead;
  }
  assert.deepEqual(read.filter(function (f) { return f.indexOf("package.json") !== -1; }), []);
  var vendorFiles = ASSETS.map(function (a) { return path.join(a.pkg, a.file); });
  assert.deepEqual(read.filter(function (f) {
    return vendorFiles.some(function (v) { return f.endsWith(v); });
  }), [], "a vendor file was read while serving requests");
});

// What a page, a stylesheet or a module would load from somewhere else.
var OUTSIDE = [
  /<(?:script|link)\b[^>]*?\b(?:src|href)=\\?["'](?:https?:)?\/\/[^"'\\]*/g,
  /url\(\s*\\?["']?(?:https?:)?\/\/[a-z][^)]*/g,
  /@import\s+(?:url\()?\s*\\?["']?(?:https?:)?\/\/[^"')]*/g,
  /\b(?:from|import)\s*\(?\s*["'](?:https?:)?\/\/[a-z][^"']*/g,
  /(?:cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdnjs\.cloudflare\.com|esm\.sh\b)[^\s"']*/g,
];

function servedSources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce(function (found, entry) {
    var full = path.join(dir, entry.name);
    if (entry.isDirectory()) return found.concat(servedSources(full));
    return /\.(html|css|js)$/.test(entry.name) ? found.concat(full) : found;
  }, []);
}

test("index.html: the page-start scripts and stylesheet name this origin, in the table's order, and nothing served names an outside one", function () {
  var lib = path.join(REPO, "lib");
  var files = servedSources(path.join(lib, "public")).concat(path.join(lib, "pages.js"), path.join(lib, "external-signin", "pages.js"));
  var external = [];
  files.forEach(function (full) {
    var text = fs.readFileSync(full, "utf8");
    OUTSIDE.forEach(function (pattern) {
      (text.match(pattern) || []).forEach(function (hit) { external.push(path.relative(lib, full) + ": " + hit); });
    });
  });
  assert.deepEqual(external, [], "a script, stylesheet, font or import names an outside host");
  assert.ok(INDEX_HTML.indexOf('href="css/fonts.css"') !== -1, "the page links the font rules");
  var named = (INDEX_HTML.match(/(?:src|href)="\/vendor\/[^"]+"/g) || []).map(function (m) {
    return m.replace(/^(?:src|href)="\/vendor\//, "").replace(/"$/, "");
  });
  // An asset loaded when first needed is imported by its module, not tagged.
  assert.deepEqual(named, ASSETS.filter(function (a) { return !a.whenNeeded; }).map(function (a) { return a.name; }));
  // xterm's addons extend its global, and the addons and the modules read the
  // others, so the load order is part of the contract.
  var order = ["xterm.js", "addon-fit.js", "addon-web-links.js", "addon-webgl.js"].map(function (n) { return named.indexOf(n); });
  assert.deepEqual(order, order.slice().sort(function (x, y) { return x - y; }));
});

test("package: each served library is a runtime dependency at one exact version, locked", function () {
  assert.ok(FONT_NAMES.length > 0, "the font rules name font files");
  var pkgs = Array.from(new Set(ASSETS.map(function (a) { return a.pkg; }).concat(PICTURES)));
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

// The names are the ones the script the page loads makes, asked as the page asks.
test("emoji pictures: each listed emoji drawn as one picture is served, at the version the page names", async function (t) {
  var port = await start(t);
  var page = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(packageDir("twemoji"), "dist", "twemoji.min.js"), "utf8"), page);
  var opts = vm.runInContext("(" + /var twemojiOpts = (\{[^}]*\});/.exec(source("modules/markdown.js"))[1] + ")", page);
  var bare = function (text) { return text.replace(/\ufe0f/g, ""); };
  var one = [];
  JSON.parse(source("emoji-data.json")).forEach(function (entry) {
    var urls = [];
    var matched = [];
    page.twemoji.parse(entry.e, Object.assign({}, opts, { callback: function (icon, how) { urls.push(how.base + how.size + "/" + icon + how.ext); return false; } }));
    page.twemoji.replace(entry.e, function (m) { matched.push(m); return m; });
    if (urls.length === 1 && bare(matched[0]) === bare(entry.e)) one.push({ label: entry.e + " " + entry.l, url: urls[0] });
  });
  assert.ok(one.length > 1000, "emoji drawn as one picture: " + one.length);
  var missing = [];
  for (var row of one) {
    if ((await get(port, row.url)).status !== 200) missing.push(row.label);
  }
  assert.deepEqual(missing, [], "emoji without a picture");
  assert.equal(opts.folder, PKG.dependencies[PICTURES], "the version in the page is the package's");
  var res = await get(port, one[0].url);
  assert.equal(res.headers["content-type"], "image/svg+xml");
  assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.ok(res.body.equals(fs.readFileSync(path.join(packageDir(PICTURES), path.basename(one[0].url)))), "the picture is the package file");
});
