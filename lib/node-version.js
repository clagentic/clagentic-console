// The Node versions the console runs on, as package.json "engines" names them.
// The start, the install step and the update ask here. Runs before the rest of
// the console, so it stays ES5 and needs nothing but package.json.
var pkg = require("../package.json");

var CLAUSE = /^\s*(\^|>=)\s*([1-9]\d*)\.(\d+)\.(\d+)\s*$/;

function clauses(range) {
  return String(range).split("||").map(function (c) { return CLAUSE.exec(c); });
}

// true, false, or "unknown" when the version or the range has a form this does
// not read.
function satisfies(version, range) {
  if (!/^\d+\.\d+\.\d+/.test(String(version))) return "unknown";
  var v = String(version).split(".").map(function (p) { return parseInt(p, 10); });
  var list = clauses(range);
  var answer = false;
  for (var i = 0; i < list.length; i++) {
    var m = list[i];
    if (!m) { answer = "unknown"; continue; }
    var order = v[0] - m[2] || v[1] - m[3] || v[2] - m[4];
    if (order >= 0 && (m[1] === ">=" || v[0] === Number(m[2]))) return true;
  }
  return answer;
}

// `release` is { version, range }; the installed package when left out. Only
// for a range satisfies() answered with false, which it could read in full.
function sentence(nodeVersion, release) {
  var target = release || { version: pkg.version, range: pkg.engines.node };
  var newest = 0;
  var needed = clauses(target.range).map(function (m) {
    newest = Math.max(newest, Number(m[2]));
    var from = m[2] + "." + m[3] + (m[4] === "0" ? "" : "." + m[4]) + " or later";
    return m[1] === "^" ? from + " of the " + m[2] + " line" : from;
  }).join(", or ");
  return "Clagentic: Console " + target.version + " needs Node.js " + needed + " (current: v" + nodeVersion + "). " +
    "Upgrade Node: https://nodejs.org/en/download or nvm install " + newest + " && nvm use " + newest + ".";
}

// What the install step and the update say instead of going on; null unless the
// answer is a clear no.
function refusal(nodeVersion, release) {
  if (satisfies(nodeVersion, release ? release.range : pkg.engines.node) !== false) return null;
  return sentence(nodeVersion, release) + " A version installed before stays as it was.";
}

function isSupported(version) {
  return satisfies(version, pkg.engines.node) !== false;
}

module.exports = function requireSupportedNode(version) {
  if (isSupported(version)) return;
  console.error("\x1b[31m[clagentic-console] " + sentence(version) + "\x1b[0m");
  process.exit(78); // EX_CONFIG: the service unit does not start it again
};
module.exports.isSupported = isSupported;
module.exports.satisfies = satisfies;
module.exports.refusal = refusal;
