"use strict";

// page-policy.js — what the console's pages may run script from: this origin,
// and each inline script the console itself writes, named by its hash.
//
// The hashes are computed once, at startup, from the console's own fixed
// sources and never from a page as it is sent, so a script that comes into a
// page through a value has no hash in the policy.

var crypto = require("crypto");
var { publicFiles } = require("./client-files");
var pages = require("./pages");
var externalSigninPages = require("./external-signin/pages");
var { recoveryPageHtml } = require("./server-auth");

// Every page that has an inline script. A server-made page is built here with
// empty values: its script's text does not depend on them.
var SOURCES = [
  { name: "lib/public/index.html", html: function () { return String(publicFiles.read("index.html")); } },
  { name: "the setup page", html: function () { return pages.setupPageHtml("", "", false, false); } },
  { name: "the admin setup page", html: pages.adminSetupPageHtml },
  { name: "the login page", html: pages.multiUserLoginPageHtml },
  { name: "the mail login page", html: pages.smtpLoginPageHtml },
  { name: "the invite page", html: function () { return pages.invitePageHtml(""); } },
  { name: "the mail invite page", html: function () { return pages.smtpInvitePageHtml(""); } },
  { name: "the recovery page", html: recoveryPageHtml },
  { name: "the external sign-in page", html: externalSigninPages.signinPageHtml },
];

// A comment, passed over, or a script element with its attributes and text.
var MARKUP = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

// The text of each script element without a src, as an HTML parser reads it:
// every line end is one line feed.
function inlineScripts(html) {
  var found = [];
  html.replace(/\r\n?/g, "\n").replace(MARKUP, function (all, attributes, text) {
    if (text !== undefined && !/\ssrc\s*=/i.test(attributes)) found.push(text);
    return all;
  });
  return found;
}

function hashSource(text) {
  return "'sha256-" + crypto.createHash("sha256").update(text, "utf8").digest("base64") + "'";
}

function buildScriptSrc() {
  var allowed = new Set(["'self'"]);
  SOURCES.forEach(function (source) {
    var scripts = inlineScripts(source.html());
    if (!scripts.length) {
      throw new Error("Clagentic: Console cannot start: no inline script was found in " + source.name);
    }
    scripts.forEach(function (text) { allowed.add(hashSource(text)); });
  });
  return Array.from(allowed).join(" ");
}

module.exports = { scriptSrc: buildScriptSrc() };
