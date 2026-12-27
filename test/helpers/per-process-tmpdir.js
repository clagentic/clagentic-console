"use strict";

// Preload for every `node --test` process (node --require): gives the process
// its own temp root and a home inside it, and removes both on exit. A test file
// that must be safe when started by hand also requires it first.
//
// Tests build their scratch dirs with
// fs.mkdtempSync(path.join(os.tmpdir(), ...)); os.tmpdir() reads TMPDIR on each
// call and child processes inherit the environment, so every such dir, in this
// process and in the processes it spawns, lands inside the one directory this
// file removes. No test file needs its own cleanup for the dirs it leaves.
//
// Limit: a process killed by a signal never runs its exit handlers, so its dir
// stays; it is still one dir under the root, not one per test.

var fs = require("fs");
var os = require("os");
var path = require("path");
var { ALIASES } = require("../../lib/env-compat");

// A Unix socket path holds about 107 bytes, and tests bind sockets at
// <tmp root>/<test dir ~30>/<name ~20>.sock. The per-process dir adds one level,
// so an inherited root longer than this leaves less room for those paths. The
// inherited root is never discarded (the runner's sandbox may allow writes only
// there, and falling back to the platform temp dir fails with EROFS); instead
// the per-process dir drops its "n-" prefix to keep the path as short as it can.
var MAX_INHERITED_ROOT = 40;

var base = os.tmpdir();
var prefix = base.length > MAX_INHERITED_ROOT ? "" : "n-";

// mkdtemp appends its suffix to the string it is given, so the separator must be
// part of the prefix for the dir to be created inside base, not beside it.
var root = fs.mkdtempSync(base + path.sep + prefix);
// mkdtemp makes the dir 0700. Tests that run a child as another OS user chmod
// their own sandbox open and need to traverse into it, as they could under the
// shared tmp root. The dir holds only throwaway test fixtures and is removed on
// exit, so r-x for others exposes nothing beyond what the tests' own modes allow.
fs.chmodSync(root, 0o755);
process.env.TMPDIR = root;
process.env.TMP = root;
process.env.TEMP = root;

// The caller's home is never used: loading lib/config.js looks there for older
// data and copies it, and tests write what they find no other folder for.
var home = path.join(root, "home");
fs.mkdirSync(home, { mode: 0o700 });
process.env.HOME = home;
process.env.USERPROFILE = home;
// Under sudo the console takes the invoking account's home over HOME, and an
// inherited console home or config file wins over both. No console home is set
// here: it would win over the older names that tests set.
delete process.env.SUDO_USER;
delete process.env.SUDO_HOME;
["CLAGENTIC_CONSOLE_HOME", "CLAGENTIC_CONSOLE_CONFIG"].forEach(function (name) {
  [name].concat(ALIASES[name]).forEach(function (known) { delete process.env[known]; });
});

process.on("exit", function () {
  // A test may call process.emit("exit") to exercise its own exit handler; only
  // the real exit (process._exiting) may remove the root the rest of the run uses.
  if (!process._exiting) return;
  // maxRetries covers a spawned child that is still writing as the process ends.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
