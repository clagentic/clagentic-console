"use strict";
// Codex's app-server, seen at its seam: what each one was started with.

var servers = [];

function StandIn(executablePath, opts) {
  this.opts = opts || {};
  this.resolution = { path: executablePath, version: "0.162.1", source: "path" };
  servers.push(this);
}
["stop", "notify", "respond", "removeEventHandler", "updateHandlerThreadId"].forEach(function (name) { StandIn.prototype[name] = function () {}; });
StandIn.prototype.addEventHandler = function () { return {}; };
StandIn.prototype.start = function () { this.started = true; return Promise.resolve(); };
StandIn.prototype.send = function (method) {
  if (method === "initialize") return Promise.resolve({ userAgent: "clagentic-console/0.162.1 (test)" });
  if (method === "model/list") return Promise.resolve({ data: [{ model: "m", displayName: "M", isDefault: true }] });
  if (method === "skills/list") return Promise.resolve({ data: [] });
  return Promise.resolve({});
};

module.exports = {
  // Call before anything loads the Codex adapter, which binds the class when required.
  install: function () { require("../../lib/yoke/codex-app-server").CodexAppServer = StandIn; },
  // The names of the host servers the latest one was started with.
  hostServers: function () {
    return Object.keys((servers[servers.length - 1].opts.config || {}).mcp_servers || {});
  },
};
