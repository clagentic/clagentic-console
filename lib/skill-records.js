"use strict";
// What the console has installed: a list in one file of its data folder, one
// entry for each folder. Read and written in one go, so no write comes between.

var fs = require("fs");
var path = require("path");
var config = require("./config");

var FILE = path.join(config.CONFIG_DIR, "skill-installs.json");
// Throws when the record is there and cannot be read, so that it is never
// written over.
function read() {
  try {
    var list = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (!Array.isArray(list)) throw new Error("it is not a list");
    return list;
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw new Error("The record of installed skills cannot be read (" + FILE + "): " + e.message);
  }
}

// Replaces the entry of `dir` with `entry`, or takes it out without one.
function set(dir, entry) {
  var list = read().filter(function (r) { return r.dir !== dir; });
  if (entry) list.push(Object.assign({ dir: dir }, entry));
  fs.mkdirSync(config.CONFIG_DIR, { recursive: true, mode: 0o700 });
  var tmp = FILE + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function has(dir) { return read().some(function (r) { return r.dir === dir; }); }
module.exports = { has: has, set: set };
