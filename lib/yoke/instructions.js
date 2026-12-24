// YOKE Instruction Scanner
// ------------------------
// Scans a project directory for vendor-specific instruction files
// (CLAUDE.md, AGENTS.md, .cursorrules, etc.) and merges them into
// a single string that any adapter can inject as context.
//
// Each adapter declares (in its registered descriptor) which files its vendor
// reads natively so those are excluded from the merged output (no
// double-injection).

var path = require("path");
var personFiles = require("../person-files");
var registry = require("./registry");

// Known instruction files in priority order.
// { file: relative path, label: human-readable label }
var KNOWN_FILES = [
  { file: "CLAUDE.md", label: "CLAUDE.md" },
  { file: "AGENTS.md", label: "AGENTS.md" },
  { file: ".cursorrules", label: ".cursorrules" },
  { file: ".github/copilot-instructions.md", label: ".github/copilot-instructions.md" },
  { file: "COPILOT.md", label: "COPILOT.md" },
];

// The files to read for a vendor: those it does not read natively (its
// registered nativeInstructionFiles); a vendor that is not registered reads
// none.
function filesFor(projectDir, vendor) {
  if (!projectDir) return [];
  var exclude = registry.isKnown(vendor) ? registry.get(vendor).nativeInstructionFiles : [];
  return KNOWN_FILES.filter(function(entry) { return exclude.indexOf(entry.file) === -1; }).map(function(entry) {
    return { file: path.join(projectDir, entry.file), label: entry.label };
  });
}

// A file that is missing or could not be read has no text and is skipped.
function merge(files, answers) {
  var sections = [];
  for (var i = 0; i < files.length; i++) {
    var content = (answers[i].text || "").trim();
    if (content) sections.push("--- Instructions from " + files[i].label + " ---\n" + content);
  }
  return sections.join("\n\n");
}

// Scan projectDir for instruction files and return merged text, "" if no files
// were found (callers can skip injection). Reads in the console's own process.
function scanAndMerge(projectDir, vendor) {
  var files = filesFor(projectDir, vendor);
  return merge(files, personFiles.readNow(files));
}

// The same for a person in os-users mode: a promise of the text of what that
// account may read.
function scanAndMergeAs(who, projectDir, vendor) {
  var files = filesFor(projectDir, vendor);
  return personFiles.readAs(who, "project instructions", files).then(function(answers) { return merge(files, answers); });
}

module.exports = {
  scanAndMerge: scanAndMerge,
  scanAndMergeAs: scanAndMergeAs,
  KNOWN_FILES: KNOWN_FILES,
};
