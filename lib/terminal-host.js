"use strict";
// The process of one terminal (Linux). It opens the pty and holds its
// controlling end, so that the console's process never does and nothing the
// console starts can inherit it. terminal.js starts it and talks to it over the
// channel; it loads nothing else of the console.
//
// From the console: open, write, resize, taken (output it is done with), end.
// To the console: ready, opened, data, exit, failed.
// The shell ends with this process: on `end`, when the channel closes (the
// console is gone) and on a signal that asks this process to end.

// After the hang-up, how long the shell has before it is killed.
var END_GRACE_MS = 500;
// Output sent and not yet taken at which reading stops, and at which it goes on.
var PAUSE_AT = 1024 * 1024;
var RESUME_AT = 256 * 1024;
var EXIT_WATCH_MS = 20;

var term = null;
var shellGone = false;
var ending = false;
var untaken = 0;
var watch = null;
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

function resume() {
  if (!watch) return;
  clearInterval(watch);
  watch = null;
  term.resume();
}

function pause() {
  if (watch || shellGone || ending) return;
  term.pause();
  // The library gives what is left to read a short time once the shell is
  // gone, so a pause must not outlast the shell.
  watch = setInterval(function () {
    try {
      process.kill(term.pid, 0);
    } catch (e) {
      shellGone = true;
      resume();
    }
  }, EXIT_WATCH_MS);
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
  resume();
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
    untaken += data.length;
    send({ type: "data", data: data });
    if (untaken > PAUSE_AT) pause();
  });
  term.onExit(function (e) {
    shellGone = true;
    resume();
    send({ type: "exit", exitCode: e.exitCode, signal: e.signal }, leave);
  });
  send({ type: "opened", pid: term.pid });
}

var HANDLERS = {
  open: open,
  write: function (message) { if (term) term.write(message.data); },
  resize: function (message) { if (term) term.resize(message.cols, message.rows); },
  taken: function (message) {
    untaken -= message.length;
    if (untaken < RESUME_AT) resume();
  },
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
