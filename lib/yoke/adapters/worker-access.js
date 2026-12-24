// Worker access preparation (OS-level multi-user).
//
// The SDK worker runs as another Linux account and imports its script and
// dependencies in place (ESM import() cannot resolve packages from a copied
// script). That account must be able to traverse the install path and read what
// the worker loads. This runs when the first worker is launched, never when the
// adapter is required, and grants only:
//   - o+x on every ancestor of the package root (and of a dependency package
//     that lives outside it) that lacks it;
//   - o+r on each file of the worker's module closure, o+rx on the directories
//     between that file and the package root;
//   - o+rX on each dependency package directory in the closure.
// The closure is found by resolving what the worker script requires, never by
// listing node_modules or the checkout, so a gitignored .env or a sibling
// package is not touched. A failure on a path is logged and the launch goes on.
//
// Where the way leads through the console's data folder or the folder above it,
// what lies there is closed first (lib/data-folder.js). When something cannot be
// closed, nothing is granted and the launch fails.

var fs = require("fs");
var path = require("path");
var Module = require("module");
var dataFolder = require("../../data-folder");

// Files the worker reads by a computed path, which no require() names.
var EXTRA_WORKER_FILES = [path.join("..", "..", "ipv4-only.js")];

var SPEC_PATTERN = /(?:require(?:\.resolve)?\s*\(|import\s*\(|\bfrom\s+)\s*["']([^"']+)["']/g;

var prepared = new Map();

function packageNameOf(spec) {
  var parts = spec.split("/");
  return spec.charAt(0) === "@" ? parts.slice(0, 2).join("/") : parts[0];
}

function findPackageDir(name, fromDir) {
  var dir = fromDir;
  for (;;) {
    var candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    var parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function packageRootOf(file) {
  var dir = path.dirname(file);
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    var parent = path.dirname(dir);
    if (parent === dir) return path.dirname(file);
    dir = parent;
  }
}

function resolveRelative(spec, fromDir) {
  return require.resolve(path.resolve(fromDir, spec));
}

// The files and dependency package directories the script at `script` loads.
// `onError(path, err)` receives every path that could not be read or resolved.
function resolveClosure(script, root, onError) {
  var files = new Set();
  var packages = new Set();
  var seenPackages = new Set();

  function addPackage(name, fromDir) {
    var dir = findPackageDir(name, fromDir);
    if (!dir) return;
    if (seenPackages.has(dir)) return;
    seenPackages.add(dir);
    packages.add(dir);
    var meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch (e) { onError(dir, e); return; }
    // A peer is loaded at run time when the host installed it; one that is
    // not installed resolves to nothing in addPackage and is skipped.
    var deps = Object.assign({}, meta.dependencies, meta.optionalDependencies, meta.peerDependencies);
    Object.keys(deps).forEach(function (dep) { addPackage(dep, dir); });
  }

  function addFile(file) {
    if (files.has(file)) return;
    files.add(file);
    var src;
    try { src = fs.readFileSync(file, "utf8"); } catch (e) { onError(file, e); return; }
    var dir = path.dirname(file);
    SPEC_PATTERN.lastIndex = 0;
    var m;
    while ((m = SPEC_PATTERN.exec(src)) !== null) {
      var spec = m[1];
      if (Module.isBuiltin(spec)) continue;
      if (spec.charAt(0) === ".") {
        try { addFile(resolveRelative(spec, dir)); } catch (e) { onError(path.resolve(dir, spec), e); }
      } else {
        addPackage(packageNameOf(spec), dir);
      }
    }
  }

  addFile(script);
  EXTRA_WORKER_FILES.forEach(function (rel) {
    var extra = path.resolve(path.dirname(script), rel);
    if (fs.existsSync(extra)) addFile(extra);
  });
  var meta = path.join(root, "package.json");
  if (fs.existsSync(meta)) files.add(meta);
  return { files: files, packages: packages };
}

function within(parent, child) {
  var rel = path.relative(parent, child);
  return rel !== "" && rel.charAt(0) !== "." && !path.isAbsolute(rel);
}

function ancestorsOf(dir) {
  var out = [];
  for (var d = path.dirname(dir); d !== path.dirname(d); d = path.dirname(d)) out.push(d);
  return out;
}

// The chmod plan as { path: bits-to-add }, unioned across the closure.
function planFor(closure, root, onError) {
  var plan = new Map();
  function want(p, bits) { plan.set(p, (plan.get(p) || 0) | bits); }

  want(root, 0o005);
  ancestorsOf(root).forEach(function (a) { want(a, 0o001); });

  closure.files.forEach(function (file) {
    want(file, 0o004);
    var owner = within(root, file) ? root : null;
    for (var d = path.dirname(file); owner && d !== owner; d = path.dirname(d)) want(d, 0o005);
  });

  closure.packages.forEach(function (pkg) {
    ancestorsOf(pkg).forEach(function (a) { want(a, 0o001); });
    walk(pkg, function (p, isDir) { want(p, isDir ? 0o005 : 0o004); }, onError);
  });
  return plan;
}

// Symlinks are not followed: a link in a package tree is not part of it.
function walk(dir, visit, onError) {
  var entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { onError(dir, e); return; }
  visit(dir, true);
  entries.forEach(function (entry) {
    var full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, visit, onError);
    else if (entry.isFile()) visit(full, false);
  });
}

function apply(plan, onError) {
  plan.forEach(function (bits, p) {
    try {
      var mode = fs.statSync(p).mode;
      if ((mode & bits) !== bits) fs.chmodSync(p, mode | bits);
    } catch (e) {
      onError(p, e);
    }
  });
}

// The path set the preparation grants for the worker at `script`.
function accessPlan(script, onError) {
  var root = packageRootOf(script);
  var report = onError || function () {};
  return planFor(resolveClosure(script, root, report), root, report);
}

// The console's own folders among the paths of the plan, as real paths.
function consoleFoldersIn(plan) {
  var config = require("../../config");
  var own = [config.CONFIG_DIR, config.CLAGENTIC_HOME].filter(function (dir) { return fs.existsSync(dir); })
    .map(function (dir) { return fs.realpathSync(dir); });
  var found = [];
  plan.forEach(function (bits, p) {
    if (fs.existsSync(p) && own.indexOf(fs.realpathSync(p)) !== -1) found.push(p);
  });
  return found;
}

function closeConsoleFolders(report) {
  var config = require("../../config");
  var failures = dataFolder.closeForPassing({ dataDir: config.CONFIG_DIR, homeDir: config.CLAGENTIC_HOME });
  if (!failures.length) return;
  dataFolder.failureLines(failures).forEach(report);
  dataFolder.shut(config.CONFIG_DIR);
  var refusal = new Error("Clagentic: Console did not start this. Your account has to reach the console's program files, " +
    "and something in the console's data folder could not be closed to other accounts first. " +
    "Ask an administrator to look for it in the console log, then try again.");
  refusal.code = "DATA_FOLDER_NOT_CLOSED";
  throw refusal;
}

// Runs before the first start of each script, and again when a folder on the way
// has been shut since.
function prepareWorkerAccess(script, log) {
  var gates = prepared.get(script);
  if (gates && gates.every(dataFolder.isPassable)) return;
  var say = log || console.error;
  var report = function (p, e) { say("[yoke] Worker access: could not prepare " + p + ": " + (e && e.message ? e.message : e)); };
  var plan;
  try {
    plan = accessPlan(script, report);
  } catch (e) {
    report(script, e);
    return;
  }
  var folders = consoleFoldersIn(plan);
  if (folders.length) closeConsoleFolders(function (line) { say("[yoke] Worker access: " + line); });
  apply(plan, report);
  prepared.set(script, folders);
}

module.exports = {
  prepareWorkerAccess: prepareWorkerAccess,
  accessPlan: accessPlan,
  _resetForTest: function () { prepared.clear(); },
};
