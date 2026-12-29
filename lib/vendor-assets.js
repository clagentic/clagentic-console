"use strict";

// vendor-assets.js — the third-party browser libraries the page loads, at start
// or when first needed, served from this origin out of the npm packages the
// console depends on.
//
// The text and emoji fonts, the folder icons and the emoji pictures come the
// same way.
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
// bytes and a strong ETag from their hash (an emoji picture, of which there are
// thousands, is only named then and read when first asked for). A missing or
// unreadable file stops
// the start naming it, the way lib/client-files.js does for the client files.
// A production start runs from a release copy that holds its own node_modules
// (lib/release-dir.js), so the build a daemon serves does not move under it.
//
// The answers stay no-cache so a new version is used at once; the ETag is what
// keeps an unchanged file from being sent again on every page load. An emoji
// picture's address holds its package's version, so a browser keeps it.

var crypto = require("crypto");
var fs = require("fs");
var path = require("path");

var VENDOR_PREFIX = "/vendor/";

var MIME = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

var PICTURE_PACKAGE = "@twemoji/svg";
var PICTURE_NAME = /^[0-9a-f]+(-[0-9a-f]+)*\.svg$/;
var PICTURE_CACHE = "public, max-age=31536000, immutable";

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

// The files css/fonts.css and css/fonts-print.css name.
function addFonts(pkg, dir, names) {
  names.forEach(function (name) {
    ASSETS.push({ name: "fonts/" + name + ".woff2", pkg: pkg, file: dir + name + ".woff2" });
  });
}

function each(prefix, subsets, suffixes) {
  return subsets.split(" ").reduce(function (names, subset) {
    return names.concat(suffixes.split(" ").map(function (suffix) { return prefix + subset + "-" + suffix; }));
  }, []);
}

var ALL_SUBSETS = "cyrillic-ext cyrillic greek vietnamese latin-ext latin";

addFonts("@fontsource-variable/dm-sans", "files/", each("dm-sans-", "latin-ext latin", "opsz-normal opsz-italic"));
addFonts("@fontsource/dm-mono", "files/", each("dm-mono-", "latin-ext latin", "300-normal 400-normal 500-normal"));
addFonts("@fontsource-variable/roboto-mono", "files/", each("roboto-mono-", ALL_SUBSETS, "wght-normal wght-italic"));
addFonts("@fontsource-variable/nunito", "files/", each("nunito-", "cyrillic-ext cyrillic vietnamese latin-ext latin", "wght-normal"));
addFonts("twemoji-colr-font", "", ["twemoji"]);

// The folder icons modules/fileicons.js asks for, each closed and open.
var FOLDER_ICONS = ("api client components config context controller css database dist docker docs environment " +
  "font git github helper hook i18n images layout lib log middleware mock node packages plugin public " +
  "redux-store resource routes sass scripts server src temp template test theme typescript utils views vscode")
  .split(" ").map(function (kind) { return "folder-" + kind; });

["folder"].concat(FOLDER_ICONS).forEach(function (folder) {
  [folder, folder + "-open"].forEach(function (name) {
    // The package has the redux store icon only under its ".clone" name.
    var file = name + (folder === "folder-redux-store" ? ".clone.svg" : ".svg");
    ASSETS.push({ name: "folder-icons/" + name + ".svg", pkg: "material-icon-theme", file: "icons/" + file });
  });
});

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

function entryFor(filePath, content) {
  return {
    content: content,
    etag: '"' + crypto.createHash("sha256").update(content).digest("base64url") + '"',
    mime: MIME[path.extname(filePath)],
  };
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
    table.set(VENDOR_PREFIX + asset.name, entryFor(filePath, content));
  });
  addPictures(table);
  return table;
}

// The names are listed once from the package; a request is only looked up among
// them. Each entry holds where its file is until it is first asked for.
function addPictures(table) {
  var root = packageRoot(PICTURE_PACKAGE);
  var version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  var names = fs.readdirSync(root).filter(function (name) { return PICTURE_NAME.test(name); });
  if (!names.length) {
    throw new Error("Clagentic: Console cannot start: no emoji picture in " + PICTURE_PACKAGE + " (" + root + ")");
  }
  names.forEach(function (name) {
    table.set(VENDOR_PREFIX + "emoji/" + version + "/" + name, { filePath: path.join(root, name) });
  });
}

function readPicture(urlPath, filePath) {
  try {
    var entry = entryFor(filePath, fs.readFileSync(filePath));
    entry.cacheControl = PICTURE_CACHE;
    table.set(urlPath, entry);
    return entry;
  } catch (e) {
    console.error("[vendor] cannot read " + filePath + ": " + e.message);
    return null;
  }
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
  if (entry && entry.filePath) entry = readPicture(urlPath, entry.filePath);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return true;
  }
  var headers = { "Cache-Control": entry.cacheControl || "no-cache", "ETag": entry.etag };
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
