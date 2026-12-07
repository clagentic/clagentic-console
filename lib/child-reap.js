"use strict";

// Ends the claude processes the daemon started and waits until they are gone.
//
// A claude child that is slow to leave when its session is closed outlives the
// daemon: the SDK's own SIGTERM and SIGKILL timers are unref'd and die with the
// process, so nothing escalates once the daemon has exited. The daemon waits
// here instead, with a bound that fits inside its forced-exit timer.
//
// Two kinds of process are covered:
//  - SDK children of this process (in-process sessions and the model warmup).
//    They are found through /proc: a direct child of this process whose
//    environment carries the entry-point marker the SDK sets on every claude it
//    starts. Without /proc (macOS, Windows) none is found, and the SDK's own
//    close behaviour is all there is.
//  - Process groups of OS-user workers (detached, group id = worker pid), which
//    hold the claude children the worker itself started. These are registered
//    by the code that spawns the worker.

var fs = require("fs");

var EOF_GRACE_MS = 1000;  // after the session closed the child's input: time to leave on its own
var TERM_GRACE_MS = 2000; // after SIGTERM, before SIGKILL
var KILL_WAIT_MS = 1000;  // after SIGKILL, before giving up on the process
var POLL_MS = 50;
var CHILD_MARKER = "CLAUDE_CODE_ENTRYPOINT=";
// A process that left between listing and reading is not an error.
var GONE_CODES = ["ENOENT", "ESRCH", "EACCES", "EPERM"];

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function readProc(pid, file, encoding) {
  try {
    return fs.readFileSync("/proc/" + pid + "/" + file, encoding);
  } catch (e) {
    if (GONE_CODES.indexOf(e.code) === -1) throw e;
    return null;
  }
}

// state, parent pid and start time (the pid plus the start time identify one
// process, so a recycled pid reads as a different one). Null when unreadable.
function readStat(pid) {
  var stat = readProc(pid, "stat", "utf8");
  if (stat === null) return null;
  var f = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), start: f[19] };
}

function isLive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return false;
  }
  var st = readStat(pid);
  return !(st && st.state === "Z"); // a zombie has exited and only waits to be reaped
}

function stillThere(p) {
  if (!isLive(p.pid)) return false;
  var st = readStat(p.pid);
  return st === null || p.start === undefined || st.start === p.start;
}

function carriesMarker(pid) {
  var environ = readProc(pid, "environ", "utf8");
  if (environ === null) return false;
  return environ.split("\0").some(function (entry) { return entry.indexOf(CHILD_MARKER) === 0; });
}

function cwdOf(pid) {
  try {
    return fs.readlinkSync("/proc/" + pid + "/cwd");
  } catch (e) {
    if (GONE_CODES.indexOf(e.code) === -1) throw e;
    return null;
  }
}

function realpathOrNull(p) {
  try { return fs.realpathSync(p); } catch (e) { return null; }
}

/**
 * Live claude children of this process.
 * @param {object} [o]
 * @param {string} [o.cwd] only children whose working directory is exactly this one
 * @returns {Array<{pid: number, start: string}>}
 */
function listClaudeChildren(o) {
  var wantCwd = o && o.cwd ? realpathOrNull(o.cwd) : null;
  if (o && o.cwd && wantCwd === null) return [];
  var names;
  try { names = fs.readdirSync("/proc"); } catch (e) { return []; }
  var out = [];
  names.forEach(function (name) {
    if (!/^\d+$/.test(name)) return;
    var pid = Number(name);
    var st = readStat(pid);
    if (!st || st.ppid !== process.pid || st.state === "Z") return;
    if (!carriesMarker(pid)) return;
    if (wantCwd !== null && cwdOf(pid) !== wantCwd) return;
    out.push({ pid: pid, start: st.start });
  });
  return out;
}

// The processes still running after at most `ms`; returns as soon as none is.
async function waitGone(procs, ms) {
  var left = procs;
  var end = Date.now() + ms;
  for (;;) {
    left = left.filter(stillThere);
    if (left.length === 0 || Date.now() >= end) return left;
    await sleep(Math.min(POLL_MS, Math.max(1, end - Date.now())));
  }
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
  }
}

/**
 * Waits for the claude children of this process to leave: first on their own,
 * then after SIGTERM, then after SIGKILL. Bounded by the sum of the three waits.
 * @param {object} [o]
 * @param {string} [o.cwd] only the children working in this directory
 * @param {number} [o.eofGraceMs] default EOF_GRACE_MS; 0 when the sessions were closed earlier
 * @param {number} [o.termGraceMs] default TERM_GRACE_MS
 * @param {number} [o.killWaitMs] default KILL_WAIT_MS
 * @returns {Promise<{found: number, termed: number, killed: number, left: number}>}
 */
async function reapClaudeChildren(o) {
  var opts = o || {};
  var found = listClaudeChildren({ cwd: opts.cwd });
  var result = { found: found.length, termed: 0, killed: 0, left: 0 };
  if (found.length === 0) return result;
  var left = await waitGone(found, opts.eofGraceMs === undefined ? EOF_GRACE_MS : opts.eofGraceMs);
  result.termed = left.length;
  if (left.length > 0) {
    left.forEach(function (p) { signalPid(p.pid, "SIGTERM"); });
    left = await waitGone(left, opts.termGraceMs === undefined ? TERM_GRACE_MS : opts.termGraceMs);
  }
  result.killed = left.length;
  if (left.length > 0) {
    left.forEach(function (p) { signalPid(p.pid, "SIGKILL"); });
    left = await waitGone(left, opts.killWaitMs === undefined ? KILL_WAIT_MS : opts.killWaitMs);
  }
  result.left = left.length;
  if (result.termed > 0 || result.left > 0) {
    console.log("[child-reap] Clagentic: Console found " + result.found + " claude process(es) still running at shutdown: " +
      result.termed + " needed SIGTERM, " + result.killed + " needed SIGKILL, " + result.left + " still running");
  }
  return result;
}

// --- Process groups (OS-user workers) ---

// Handles, not bare ids: a group id is the pid of the worker that led it, and
// the pid is free for reuse once the group is empty. A late timer or abort
// listener that kept only the number could signal an unrelated group, so every
// signal sent on a stored group goes through its handle (signalHandle), which
// is dropped the moment the group is seen empty.
var trackedGroups = new Set();
var GROUP_WATCH_MS = 500;

// The group id is the pid of a detached worker; the worker's claude children
// share it. Register at spawn; releaseGroup when the worker exits.
function trackGroup(pgid) {
  var handle = { pgid: pgid };
  trackedGroups.add(handle);
  return handle;
}

function isTracked(handle) { return !!handle && trackedGroups.has(handle); }

// Drops the handle if its group is empty (and so its id may be reused).
function dropIfEmpty(handle) {
  if (groupLive(handle.pgid)) return false;
  trackedGroups.delete(handle);
  return true;
}

// The worker (the group leader) exited. Members it started may still run and
// the daemon's last step must still reach them, so the handle stays until the
// group is empty.
function releaseGroup(handle) {
  if (!isTracked(handle) || dropIfEmpty(handle)) return;
  var timer = setInterval(function () {
    if (!isTracked(handle) || dropIfEmpty(handle)) clearInterval(timer);
  }, GROUP_WATCH_MS);
  timer.unref();
}

// Signals the group only while the handle's group is non-empty, so a pid
// recycled after the group ended is never signalled. True when signalled.
function signalHandle(handle, signal) {
  if (!isTracked(handle) || dropIfEmpty(handle)) return false;
  signalGroup(handle.pgid, signal);
  return true;
}

// A group with only zombies in it is gone: they have exited and wait for a
// parent that may never reap them (a container's init), and signal 0 still
// succeeds on them. Without /proc the signal-0 answer is all there is.
function groupLive(pgid) {
  var names;
  try {
    names = fs.readdirSync("/proc");
  } catch (e) {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (killErr) {
      return killErr.code === "EPERM";
    }
  }
  return names.some(function (name) {
    if (!/^\d+$/.test(name)) return false;
    var st = readStat(Number(name));
    return st !== null && st.pgrp === pgid && st.state !== "Z";
  });
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
  }
}

async function waitGroupGone(pgid, ms) {
  var end = Date.now() + ms;
  for (;;) {
    if (!groupLive(pgid)) return true;
    if (Date.now() >= end) return false;
    await sleep(Math.min(POLL_MS, Math.max(1, end - Date.now())));
  }
}

/**
 * SIGTERM to the whole process group, SIGKILL to it when members remain after
 * the grace, then a bounded wait for the group to empty.
 * @param {number} pgid
 * @param {object} [o] termGraceMs, killWaitMs (defaults as above)
 * @returns {Promise<{gone: boolean, killed: boolean}>}
 */
async function reapGroup(pgid, o) {
  var opts = o || {};
  signalGroup(pgid, "SIGTERM");
  if (await waitGroupGone(pgid, opts.termGraceMs === undefined ? TERM_GRACE_MS : opts.termGraceMs)) {
    return { gone: true, killed: false };
  }
  signalGroup(pgid, "SIGKILL");
  var gone = await waitGroupGone(pgid, opts.killWaitMs === undefined ? KILL_WAIT_MS : opts.killWaitMs);
  console.log("[child-reap] Clagentic: Console worker process group " + pgid + " needed SIGKILL" + (gone ? "" : " and is still running"));
  return { gone: gone, killed: true };
}

// reapGroup for a registered group: nothing to do (and nothing signalled) once
// the group is empty or its handle was dropped.
function reapHandle(handle, o) {
  if (!isTracked(handle) || dropIfEmpty(handle)) return Promise.resolve({ gone: true, killed: false });
  return reapGroup(handle.pgid, o);
}

// Every worker group still registered: those with a member still running.
function reapTrackedGroups(o) {
  return Promise.all(Array.from(trackedGroups).map(function (handle) { return reapHandle(handle, o); }));
}

/**
 * The daemon's last step before it exits: no claude child of this process and
 * no worker group may remain. Runs after every project was destroyed, so the
 * sessions are already closed and the children get no further input grace.
 */
async function sweep(o) {
  var opts = Object.assign({ eofGraceMs: 0 }, o);
  await Promise.all([reapTrackedGroups(opts), reapClaudeChildren(opts)]);
}

/** `promise`'s value, or undefined once `ms` has passed. Never rejects after the deadline. */
function withDeadline(promise, ms) {
  var timer;
  var deadline = new Promise(function (resolve) { timer = setTimeout(resolve, ms); });
  return Promise.race([promise, deadline]).then(
    function (v) { clearTimeout(timer); return v; },
    function (e) { clearTimeout(timer); throw e; }
  );
}

module.exports = {
  EOF_GRACE_MS: EOF_GRACE_MS,
  TERM_GRACE_MS: TERM_GRACE_MS,
  KILL_WAIT_MS: KILL_WAIT_MS,
  listClaudeChildren: listClaudeChildren,
  reapClaudeChildren: reapClaudeChildren,
  trackGroup: trackGroup,
  releaseGroup: releaseGroup,
  signalHandle: signalHandle,
  isTracked: isTracked,
  reapGroup: reapGroup,
  reapHandle: reapHandle,
  reapTrackedGroups: reapTrackedGroups,
  sweep: sweep,
  withDeadline: withDeadline,
};
