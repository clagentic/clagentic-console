// The versions package.json "engines" names. Runs before the rest of the console, so it stays ES5.
function isSupported(version) {
  var n = String(version).split(".").map(function (p) { return parseInt(p, 10); });
  return n[0] > 22 || (n[0] === 22 && n[1] >= 12) || (n[0] === 20 && n[1] >= 19);
}
module.exports = function requireSupportedNode(version) {
  if (isSupported(version)) return;
  console.error("\x1b[31m[clagentic-console] Node.js 20.19 or later of the 20 line, or 22.12 or later, is required (current: v" + version + ")\x1b[0m");
  console.error("  Upgrade Node:  nvm install 22 && nvm use 22");
  process.exit(78); // EX_CONFIG: the service unit does not start it again
};
module.exports.isSupported = isSupported;
