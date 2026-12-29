"use strict";
// The agents as stand-ins, whatever the host has installed: the real adapters,
// the Claude one over the stand-in SDK. Require this before lib/ loads the SDK.
// A test that names Codex installs its app-server stand-in itself.

var path = require("path");
var nodeModule = require("node:module");
var { pathToFileURL } = require("url");

nodeModule.register(pathToFileURL(path.join(__dirname, "..", "fixtures", "fake-agent-sdk", "resolve-hook.mjs")).href);

/** For the access harness's beforeServer: every project gets these agents. */
module.exports = function standInAdapters(vendors) {
  var yoke = require("../../lib/yoke");
  yoke.createAdapters = function (opts) {
    var made = { adapters: {}, auth: {} };
    vendors.forEach(function (vendor) {
      made.adapters[vendor] = yoke.createAdapter({ vendor: vendor, cwd: opts.cwd, slug: opts.slug });
      made.auth[vendor] = true;
    });
    return made;
  };
};
