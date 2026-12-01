#!/usr/bin/env node
"use strict";
//
// test-impacted.js — the command behind `test.impacted` in
// .clagentic/loadout/profile.yaml, run by `clagentic-loadout test run impacted`.
//
//   node scripts/test-impacted.js <base-sha> <junit-path>
//
// Runs from the repository root. Lists what changed between <base-sha> and the
// working tree, selects the test/*.test.js files those changes can affect, runs
// them with the node flags and JUnit reporter `test.full` uses, and exits with
// the node test runner's exit code.
//
// Selection rule: only a documentation-only change set selects nothing; any
// other change that cannot be tied to specific tests runs the full set.
//   - a changed test/*.test.js runs itself
//   - a changed .js file runs every test/*.test.js that requires or imports it,
//     directly or through other files (relative specifiers only)
//   - everything else runs the full test/*.test.js set: a deleted or missing
//     path (checked first, so a deleted test counts), anything that is not
//     documentation and not .js (package.json, lockfile, the profile,
//     fixtures, assets), test/helpers/**, this script, and a .js file that no
//     test reaches, wherever it lives (a test may spawn it by path)
//   - a documentation-only change set selects nothing: an empty JUnit report
//     is written and the exit code is 0

var fs = require("fs");
var path = require("path");
var { spawnSync } = require("child_process");

var TEST_TIMEOUT_MS = 300000;
var SCAN_SKIP_DIRS = { node_modules: true, ".git": true };
var JS_EXT = /\.(js|cjs|mjs)$/;
var SPECIFIER = /(?:require\s*\(\s*|import\s*\(\s*|\bfrom\s*|\bimport\s*)(["'])(\.{1,2}\/[^"']*|\.{1,2})\1/g;

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function isTestFile(rel) {
  return /^test\/[^/]+\.test\.js$/.test(rel);
}

function isDocFile(rel) {
  return /\.md$/i.test(rel) || /^docs\//.test(rel) || /^LICENSE(\.|$)/.test(rel);
}

function walk(root, dir, out) {
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).forEach(function (entry) {
    var rel = dir ? dir + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      if (!SCAN_SKIP_DIRS[entry.name]) walk(root, rel, out);
    } else if (JS_EXT.test(entry.name)) {
      out.push(rel);
    }
  });
  return out;
}

// resolveSpecifier(root, fromRel, spec) — repo-relative path of the file a
// relative specifier names, or null when it names nothing on disk.
function resolveSpecifier(root, fromRel, spec) {
  var base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  var candidates = [base, base + ".js", base + ".cjs", base + ".mjs", base + "/index.js"];
  for (var i = 0; i < candidates.length; i++) {
    var abs = path.join(root, candidates[i]);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return candidates[i];
  }
  return null;
}

// buildReverseGraph(root) — map from a repo-relative .js file to the set of
// .js files that require or import it.
function buildReverseGraph(root) {
  var importers = Object.create(null);
  walk(root, "", []).forEach(function (rel) {
    var source = fs.readFileSync(path.join(root, rel), "utf8");
    var match;
    SPECIFIER.lastIndex = 0;
    while ((match = SPECIFIER.exec(source))) {
      var target = resolveSpecifier(root, rel, match[2]);
      if (!target) continue;
      if (!importers[target]) importers[target] = new Set();
      importers[target].add(rel);
    }
  });
  return importers;
}

function allTests(root) {
  return fs.readdirSync(path.join(root, "test"))
    .map(function (name) { return "test/" + name; })
    .filter(isTestFile)
    .sort();
}

// selectTests(root, changed) — { tests: [repo-relative test files], full: bool }
// for a list of changed repo-relative paths.
function selectTests(root, changed) {
  var importers = null;
  var selected = new Set();
  var full = false;

  changed.forEach(function (rel) {
    if (full || isDocFile(rel)) return;
    if (!fs.existsSync(path.join(root, rel))) { full = true; return; }
    if (isTestFile(rel)) { selected.add(rel); return; }
    var mappable = JS_EXT.test(rel) && !/^test\/helpers\//.test(rel) && rel !== "scripts/test-impacted.js";
    if (!mappable) { full = true; return; }

    if (!importers) importers = buildReverseGraph(root);
    var seen = new Set([rel]);
    var queue = [rel];
    var reached = false;
    while (queue.length) {
      var current = queue.shift();
      (importers[current] ? Array.from(importers[current]) : []).forEach(function (importer) {
        if (seen.has(importer)) return;
        seen.add(importer);
        queue.push(importer);
        if (isTestFile(importer)) { selected.add(importer); reached = true; }
      });
    }
    if (!reached) full = true;
  });

  return { tests: full ? allTests(root) : Array.from(selected).sort(), full: full };
}

function git(root, args) {
  var result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (result.error ? result.error.message : result.stderr));
  }
  return result.stdout.split("\n").filter(Boolean);
}

// changedFiles(root, base) — paths changed between base and the working tree,
// untracked files included.
function changedFiles(root, base) {
  var tracked = git(root, ["diff", "--name-only", "--no-renames", base]);
  var untracked = git(root, ["ls-files", "--others", "--exclude-standard"]);
  return Array.from(new Set(tracked.concat(untracked))).map(toPosix);
}

var EMPTY_JUNIT = '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<testsuites name="impacted" tests="0" failures="0" errors="0" skipped="0"></testsuites>\n';

function main(argv) {
  var base = argv[0];
  var junit = argv[1];
  if (!base || !junit) {
    process.stderr.write("[test-impacted] usage: node scripts/test-impacted.js <base-sha> <junit-path>\n");
    return 1;
  }
  var root = process.cwd();
  var selection = selectTests(root, changedFiles(root, base));
  process.stderr.write("[test-impacted] " + selection.tests.length + " test file(s)" + (selection.full ? " (full set)" : "") + "\n");

  if (selection.tests.length === 0) {
    fs.writeFileSync(junit, EMPTY_JUNIT);
    return 0;
  }

  var preload = path.join(__dirname, "..", "test", "helpers", "per-process-tmpdir.js");
  var result = spawnSync(process.execPath, [
    "--require", preload,
    "--test",
    "--test-timeout=" + TEST_TIMEOUT_MS,
    "--test-reporter=junit",
    "--test-reporter-destination=" + junit,
  ].concat(selection.tests), { cwd: root, stdio: "inherit" });

  if (result.error) {
    process.stderr.write("[test-impacted] failed to spawn node --test: " + result.error.message + "\n");
    return 1;
  }
  return result.status === null ? 1 : result.status;
}

module.exports = { selectTests: selectTests, changedFiles: changedFiles };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
