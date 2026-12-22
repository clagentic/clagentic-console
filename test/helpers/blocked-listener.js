"use strict";

var childProcess = require("child_process");
var fs = require("fs");
var net = require("net");

// A listening socket that never answers. A listener in this process would accept
// at once, so the listener is a child that blocks its event loop right after
// listen(); fillers then occupy its one-slot accept queue, and a later connect
// gets no answer (timeout) or an immediate EAGAIN (error). Nothing here depends
// on a clock the load could move: the queue is kernel state, and the child's own
// exit is only a backstop, so the caller sets it well above the longest its test
// can run.
function listenerSource(selfExitMs) {
  return [
    "var net = require('net');",
    "var s = net.createServer();",
    "s.listen({ path: process.argv[1], backlog: 1 }, function () {",
    "  process.stdout.write('ready\\n');",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, " + selfExitMs + ");",
    "  process.exit(0);",
    "});",
  ].join("\n");
}

async function startBlockedListener(sockPath, selfExitMs) {
  try { fs.unlinkSync(sockPath); } catch (e) {}
  var child = childProcess.spawn(process.execPath, ["-e", listenerSource(selfExitMs), sockPath], {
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

module.exports = { startBlockedListener };
