const https = require("https");
const { spawn } = require("child_process");
const nodeVersion = require("./node-version");

// ANSI helpers (mirrors cli.js)
var isBasicTerm = process.env.TERM_PROGRAM === "Apple_Terminal";
var a = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  clay: isBasicTerm ? "\x1b[34m" : "\x1b[38;2;88;87;252m",   // #5857FC Indigo — active interaction
  green: "\x1b[32m",
  yellow: "\x1b[33m",
};

var sym = {
  pointer: a.clay + "\u25C6" + a.reset,
  done: a.green + "\u25C7" + a.reset,
  bar: a.dim + "\u2502" + a.reset,
  warn: a.yellow + "\u25B2" + a.reset,
};

function log(s) { console.log("  " + s); }

// The registry document of a channel's newest release: its version and the Node
// range it names. null when there is no usable answer.
function fetchRelease(channel) {
  var tag = channel === "beta" ? "beta" : "latest";
  return new Promise(function (resolve) {
    var req = https.get("https://registry.npmjs.org/@clagentic%2Fconsole/" + tag, function (res) {
      var data = "";
      res.on("data", function (chunk) { data += chunk; });
      res.on("end", function () {
        try {
          var doc = JSON.parse(data);
          resolve(doc.version ? { version: doc.version, range: doc.engines && doc.engines.node } : null);
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on("error", function () { resolve(null); });
    req.setTimeout(3000, function () {
      req.destroy();
      resolve(null);
    });
  });
}

function fetchVersion(channel) {
  return fetchRelease(channel).then(function (release) { return release && release.version; });
}

function fetchLatestVersion() {
  return fetchVersion("stable");
}

function parseVersion(v) {
  var dashIdx = v.indexOf("-");
  var base = dashIdx === -1 ? v : v.substring(0, dashIdx);
  var pre = dashIdx === -1 ? null : v.substring(dashIdx + 1);
  var parts = base.split(".").map(Number);
  var preNum = null;
  if (pre) {
    var m = pre.match(/\.(\d+)$/);
    preNum = m ? parseInt(m[1], 10) : 0;
  }
  return { parts: parts, pre: pre, preNum: preNum };
}

function isNewer(latest, current) {
  if (!latest || !current) return false;
  var l = parseVersion(latest);
  var c = parseVersion(current);
  // Compare base version (major.minor.patch)
  for (var i = 0; i < 3; i++) {
    var lv = l.parts[i] || 0;
    var cv = c.parts[i] || 0;
    if (lv > cv) return true;
    if (lv < cv) return false;
  }
  // Bases are equal: stable (no pre-release) beats pre-release
  if (!l.pre && c.pre) return true;
  if (l.pre && !c.pre) return false;
  // Both pre-release with same base: compare pre-release number
  if (l.pre && c.pre) {
    return l.preNum > c.preNum;
  }
  return false;
}

// What an update from `current` would do, asked before anything is downloaded.
// `candidate` is the newest release the channels offer, `version` is it when it
// is strictly newer than `current` (never a downgrade), and `refusal` says why
// that version cannot run on this process's Node.
async function findUpdate(current, beta) {
  var tags = beta ? ["beta", "latest"] : ["latest"];
  var best = null;
  for (var i = 0; i < tags.length; i++) {
    var release = await fetchRelease(tags[i]);
    if (release && (!best || isNewer(release.version, best.version))) best = release;
  }
  var version = best && isNewer(best.version, current) ? best.version : null;
  return {
    candidate: best && best.version,
    version: version,
    refusal: version ? nodeVersion.refusal(process.versions.node, best) : null,
  };
}

// Install an EXACT version, never a dist-tag. Installing a tag (@latest/@beta)
// is unsafe: the tag can resolve to a different — even older — version than the
// one isNewer() approved, which is how a beta machine got silently downgraded to
// whatever @latest happened to point at. Pinning the resolved version makes a
// downgrade structurally impossible.
// Goes through the staged install and atomic swap so the command stays on PATH
// while the new build is installed. Resolves null, or why it failed.
async function performUpdate(version) {
  try {
    await require("./atomic-install").installGlobalAtomically({ spec: "@clagentic/console@" + version });
    return null;
  } catch (e) {
    return e.message;
  }
}

// Argument vector handed to node on re-exec: the script path and the original
// arguments, plus --no-update. Split out so a test can read the real argv shape.
function reExecArgs(argv) {
  return argv.slice(1).concat("--no-update");
}

function reExec() {
  var args = reExecArgs(process.argv);
  var child = spawn(process.execPath, args, { stdio: "inherit" });
  child.on("exit", function (code) {
    process.exit(code);
  });
}

async function checkAndUpdate(currentVersion, skipUpdate, channel) {
  if (skipUpdate) return false;

  // A pre-release (e.g. 1.0.5-beta.1) or a saved "beta" channel checks the beta
  // tag, and always latest too so a stable release is never missed.
  var isBeta = channel === "beta" || (currentVersion && currentVersion.includes("-"));
  var update = await findUpdate(currentVersion, isBeta);
  var latest = update.version;
  if (!latest) return false;

  log(sym.pointer + "  " + a.bold + "Update available" + a.reset + "  " + a.dim + currentVersion + " -> " + latest + a.reset);
  if (update.refusal) {
    log(sym.warn + "  " + update.refusal);
    log("");
    return false;
  }
  log(sym.bar + "  Installing...");

  // Install the exact resolved version, not a dist-tag — the announced version
  // and the installed version are then guaranteed identical.
  var failure = await performUpdate(latest);
  if (!failure) {
    log(sym.done + "  Updated to " + a.green + latest + a.reset);
    log("");
    reExec();
    return true;
  }

  log(sym.warn + "  " + a.yellow + "Update failed" + a.reset);
  failure.split("\n").forEach(function (line) { log(sym.bar + "  " + a.dim + line + a.reset); });
  log(sym.bar + "  " + a.dim + "Run manually: npm install -g @clagentic/console@" + latest + a.reset);
  log("");
  return false;
}

module.exports = { checkAndUpdate, findUpdate, fetchLatestVersion, fetchVersion, isNewer, reExecArgs };
