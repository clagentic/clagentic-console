"use strict";
// The process of one terminal (Linux). It opens the pty and holds its
// controlling end, so that the console's process never does and nothing the
// console starts can inherit it. terminal.js starts it and talks to it over the
// channel; it loads nothing else of the console.
//
// It holds the shell's side of the terminal open too, until the shell has ended
// and what it printed has been read. A side that nobody holds is a hang-up to
// the reading side, which takes it for the end while text still waits.
//
// From the console: open, write, resize, taken (output it is done with), end.
// To the console: ready, opened, data, exit, failed.
// The shell ends with this process: on `end`, when the channel closes (the
// console is gone) and on a signal that asks this process to end.

var fs = require("fs");

// After the hang-up, how long the shell has before it is killed.
var END_GRACE_MS = 500;
// Output sent and not yet taken at which reading stops, and at which it goes on.
var PAUSE_AT = 1024 * 1024;
var RESUME_AT = 256 * 1024;
// The most read in one go once the shell has ended: far more than a terminal
// holds, and an end for a program left behind that goes on printing.
var LAST_READ_MAX = 1024 * 1024;

var term = null;
var shellGone = false;
var ending = false;
var untaken = 0;
var paused = false;
// The shell's side of the terminal, while this process holds it.
var shellSide = null;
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
  if (!paused) return;
  paused = false;
  term.resume();
}

function pause() {
  if (paused || shellGone || ending) return;
  paused = true;
  term.pause();
}

// Reads all that waits, here and now: the library closes the terminal a short
// time after the shell's end, whatever is still unread.
function readWaiting() {
  var stream = term._socket;
  if (stream.destroyed) return;
  while (stream.read() !== null);
  var chunk = Buffer.alloc(64 * 1024);
  for (var total = 0, length; total < LAST_READ_MAX; total += length) {
    try {
      length = fs.readSync(term.fd, chunk);
    } catch (e) {
      // EAGAIN: nothing waits. EIO: nothing waits and nobody holds the other side.
      if (e.code !== "EAGAIN" && e.code !== "EIO") console.error("could not read the terminal: " + e.message);
      return;
    }
    if (!length) return;
    // Through the library's stream, which keeps a character split between two
    // reads in one piece.
    stream.push(chunk.subarray(0, length));
    while (stream.read() !== null);
  }
}

function hasEnded(pid) {
  try {
    return /\) [ZX] /.test(fs.readFileSync("/proc/" + pid + "/stat", "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ESRCH") throw e;
    return true;
  }
}

// On SIGCHLD, which also says that the shell stopped or went on.
function childChanged() {
  if (!term || shellGone || !hasEnded(term.pid)) return;
  shellGone = true;
  // A pause must not outlast the shell.
  resume();
  if (shellSide === null) return;
  readWaiting();
  fs.closeSync(shellSide);
  shellSide = null;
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
  try {
    shellSide = fs.openSync(term.ptsName, fs.constants.O_RDONLY | fs.constants.O_NOCTTY);
  } catch (e) {
    console.error("the end of the shell's output may be lost: " + e.message);
  }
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
process.on("SIGCHLD", childChanged);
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
