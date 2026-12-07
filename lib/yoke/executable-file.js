"use strict";

// executable-file.js - the one definition of "this path is a program we can
// run", shared by the binary resolvers (codex-binary.js, claude-binary.js).

var fs = require("fs");

function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (e) {
    // A path that is not there, or not ours to run, is not a candidate.
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR" || e.code === "EACCES" || e.code === "EPERM")) return false;
    throw e;
  }
}

module.exports = { isExecutableFile: isExecutableFile };
