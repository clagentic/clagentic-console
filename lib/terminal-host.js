"use strict";
// The process of one terminal (Linux). It opens the pty and holds its
// controlling end, so that the console's process never does and nothing the
// console starts can inherit it. terminal.js starts it and talks to it over the
// channel; it loads nothing else of the console.
//
// From the console: open, write, resize, end. To the console: ready, opened,
// data, exit, failed.
// The shell ends with this process: on `end`, when the channel closes (the
// console is gone) and on a signal that asks this process to end.

// After the hang-up, how long the shell has before it is killed.
var END_GRACE_MS = 500;

var term = null;
var shellGone = false;
var ending = false;
// Not zero when something other than the console asked this process to end.
var status = 0;

function send(message, done) {
  if (!process.connected) {
    if (done) done();
    return;
  }
  // With a callback, a channel that closed meanwhile raises no error event.
  process.send(message, function () { if (done) done(); });
}

function leave() {
  process.exit(status);
}

function signalShell(signal) {
  try {
    process.kill(term.pid, signal);
  } catch (e) {
    if (e.code !== "ESRCH") console.error("could not signal the shell: " + e.message);
  }
}

function end() {
  if (!term) return leave();
  if (ending || shellGone) return;
  ending = true;
  signalShell("SIGHUP");
  setTimeout(function () {
    if (!shellGone) signalShell("SIGKILL");
    leave();
  }, END_GRACE_MS);
}

function open(message) {
  var pty = require("@lydell/node-pty");
  term = pty.spawn(message.file, message.args, message.options);
  term.onData(function (data) {
    send({ type: "data", data: data });
  });
  term.onExit(function (e) {
    shellGone = true;
    send({ type: "exit", exitCode: e.exitCode, signal: e.signal }, leave);
  });
  send({ type: "opened", pid: term.pid });
}

var HANDLERS = {
  open: open,
  write: function (message) { if (term) term.write(message.data); },
  resize: function (message) { if (term) term.resize(message.cols, message.rows); },
  end: end,
};

process.on("message", function (message) {
  try {
    HANDLERS[message.type](message);
  } catch (e) {
    if (message.type === "open") {
      send({ type: "failed", reason: e.message }, leave);
      return;
    }
    // A write or a resize that races the shell's end changes nothing.
    console.error("terminal " + message.type + " failed: " + e.message);
  }
});
process.on("disconnect", end);
["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"].forEach(function (signal) {
  process.on(signal, function () {
    console.error("received " + signal);
    status = 1;
    end();
  });
});
process.on("uncaughtException", function (e) {
  console.error(e && e.stack ? e.stack : String(e));
  status = 1;
  end();
});

if (process.connected) send({ type: "ready" });
else leave();
