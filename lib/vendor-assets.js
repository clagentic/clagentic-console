"use strict";

// vendor-assets.js — the third-party browser libraries the page loads, at start
// or when first needed, served from this origin out of the npm packages the
// console depends on.
//
// The page used to load them from a public CDN at floating versions, so a
// restart could change their behaviour with no commit and the page needed the
// CDN to boot. Each is now an exact-pinned dependency (package-lock.json), and
// this module is the only route to them: a fixed table from a URL name to one
// file inside one package. A request path is only ever looked up as a key of
// that table, never joined onto a directory, so nothing outside the table can
// be read. It is deliberately not a general node_modules route.
//
// The table is built once, when this module is first required: each file's
// bytes and a strong ETag from their hash. A missing or unreadable file stops
// the start naming it, the way lib/client-files.js does for the client files.
// A production start runs from a release copy that holds its own node_modules
// (lib/release-dir.js), so the build a daemon serves does not move under it.
//
// The answers stay no-cache so a new version is used at once; the ETag is what
// keeps an unchanged file from being sent again on every page load.

var crypto = require("crypto");
var fs = require("fs");
var path = require("path");

var VENDOR_PREFIX = "/vendor/";

var MIME = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

// URL name -> file inside a package. The order of the script tags in
// lib/public/index.html is what fixes load order; this table has none. The file
// icons have no tag there: modules/fileicons.js imports them when the file
// browser needs them.
var ASSETS = [
  { name: "xterm.css", pkg: "@xterm/xterm", file: "css/xterm.css" },
  { name: "dompurify.js", pkg: "dompurify", file: "dist/purify.min.js" },
  { name: "highlight.js", pkg: "@highlightjs/cdn-assets", file: "highlight.min.js" },
  { name: "lucide.js", pkg: "lucide", file: "dist/umd/lucide.min.js" },
  { name: "twemoji.js", pkg: "twemoji", file: "dist/twemoji.min.js" },
  { name: "mermaid.js", pkg: "mermaid", file: "dist/mermaid.min.js" },
  { name: "qrcode-generator.js", pkg: "qrcode-generator", file: "qrcode.js" },
  { name: "xterm.js", pkg: "@xterm/xterm", file: "lib/xterm.js" },
  { name: "addon-fit.js", pkg: "@xterm/addon-fit", file: "lib/addon-fit.js" },
  { name: "addon-web-links.js", pkg: "@xterm/addon-web-links", file: "lib/addon-web-links.js" },
  { name: "addon-webgl.js", pkg: "@xterm/addon-webgl", file: "lib/addon-webgl.js" },
  { name: "material-file-icons.js", pkg: "material-file-icons", file: "dist/index.es.js" },
];

// Node's own lookup order, without require.resolve(pkg + "/package.json"):
// packages with an "exports" map (dompurify) do not export their manifest.
function packageRoot(pkg) {
  var dirs = require.resolve.paths(pkg) || [];
  for (var i = 0; i < dirs.length; i++) {
    var root = path.join(dirs[i], pkg);
    if (fs.existsSync(path.join(root, "package.json"))) return root;
  }
  throw new Error("Clagentic: Console cannot start: the browser library package " + pkg +
    " is not installed (searched " + dirs.join(", ") + ")");
}

function buildTable() {
  var table = new Map();
  ASSETS.forEach(function (asset) {
    var filePath = path.join(packageRoot(asset.pkg), asset.file);
    var content;
    try {
      content = fs.readFileSync(filePath);
    } catch (e) {
      throw new Error("Clagentic: Console cannot start: cannot read " + asset.file + " of " +
        asset.pkg + " (" + filePath + "): " + e.message);
    }
    table.set(VENDOR_PREFIX + asset.name, {
      content: content,
      etag: '"' + crypto.createHash("sha256").update(content).digest("base64url") + '"',
      mime: MIME[path.extname(asset.name)],
    });
  });
  return table;
}

var table = buildTable();

/** True when the path is under the vendor prefix, listed or not. */
function isVendorPath(urlPath) {
  return typeof urlPath === "string" && urlPath.indexOf(VENDOR_PREFIX) === 0;
}

// If-None-Match uses weak comparison: a proxy that compresses a response may
// hand the browser our ETag with a W/ prefix.
function matchesIfNoneMatch(header, etag) {
  if (typeof header !== "string") return false;
  return header.split(",").some(function (value) {
    var tag = value.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}

/**
 * Answers a request path under the vendor prefix: the listed file (304 when the
 * request's If-None-Match already names it), or 404 for any other name
 * (unknown, "..", encoded traversal, a directory). Returns false for a path
 * outside the prefix so the caller serves it as usual.
 */
function serve(urlPath, res, req) {
  if (!isVendorPath(urlPath)) return false;
  var entry = table.get(urlPath);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }
  var headers = { "Cache-Control": "no-cache", "ETag": entry.etag };
  if (matchesIfNoneMatch(req.headers["if-none-match"], entry.etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers["Content-Type"] = entry.mime;
  res.writeHead(200, headers);
  res.end(entry.content);
  return true;
}

module.exports = {
  VENDOR_PREFIX: VENDOR_PREFIX,
  names: function () { return Array.from(table.keys()); },
  isVendorPath: isVendorPath,
  serve: serve,
};
