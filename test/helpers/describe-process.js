// What one process and the host look like at this moment, as text for the
// message of a wait that ran out. A daemon that is silent may be starved of
// processor time, waiting on the disk or hung, and only the state of the
// process and the load of the host at that moment tell these apart.
//
// Reads once and never waits. It never throws: the text is added to a failure
// that must stay the failure reported, so a value that cannot be read (no
// /proc, no pressure accounting, no permission) is named as not available.

"use strict";

var fs = require("fs");
var path = require("path");

function read(procRoot, names) {
  try {
    return { text: fs.readFileSync(path.join.apply(path, [procRoot].concat(names)), "utf8").trim() };
  } catch (e) {
    return { missing: "not available (" + (e.code || e.message) + ")" };
  }
}

function oneLine(result) {
  return result.missing || result.text.split("\n").join("; ") || "empty";
}

function signalZero(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function processLines(pid, procRoot) {
  if (!Number.isInteger(pid) || pid <= 0) return ["process: no pid to describe"];
  var stat = read(procRoot, [String(pid), "stat"]);
  // The command name may hold spaces and parentheses: split after the last ')'.
  var fields = stat.missing ? [] : stat.text.slice(stat.text.lastIndexOf(")") + 2).split(" ");
  var alive = !signalZero(pid) ? "not alive"
    : fields[0] === "Z" ? "not alive (it has ended and is not yet reaped)" : "alive";
  var cpu = fields.length > 12
    ? "user " + fields[11] + ", system " + fields[12] + " clock ticks (usually 100 a second)"
    : stat.missing || "not available (unexpected stat format)";
  return [
    "process: pid " + pid + ": " + alive,
    "  state: " + (fields[0] || stat.missing || "not available"),
    "  processor time: " + cpu,
    "  wait point (wchan): " + oneLine(read(procRoot, [String(pid), "wchan"])),
    "  read/write counts: " + oneLine(read(procRoot, [String(pid), "io"])),
  ];
}

function hostLines(procRoot) {
  return ["host:", "  loadavg: " + oneLine(read(procRoot, ["loadavg"]))].concat(["cpu", "io", "memory"].map(function (kind) {
    return "  pressure/" + kind + ": " + oneLine(read(procRoot, ["pressure", kind]));
  }));
}

/**
 * @param {number|null|undefined} pid
 * @param {object} [o]
 * @param {string} [o.procRoot] stands in for /proc (tests)
 * @returns {string}
 */
function describeProcess(pid, o) {
  var procRoot = (o && o.procRoot) || "/proc";
  return processLines(pid, procRoot).concat(hostLines(procRoot)).join("\n");
}

module.exports = { describeProcess: describeProcess };
