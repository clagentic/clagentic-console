var path = require('path');
var personFiles = require('./person-files');
var extractDescriptionFromContent = require('./sdk-skill-discovery').extractDescriptionFromContent;

// Regex to locate the meta block and extract string fields from it.
// The meta block always appears as a static literal near the top of the file:
//   export const meta = { name: 'foo', description: 'bar', ... }
// We do NOT require() or eval the file — the regex operates on raw source text.
var RE_META_OPEN = /export\s+const\s+meta\s*=\s*\{/;
var RE_FIELD = function (field) {
  return new RegExp(field + ":\\s*['\"]([^'\"]+)['\"]");
};

// Parse meta.name and meta.description from raw .js file content.
// Scans only the first 40 lines so the regex never runs against large files.
// Returns { name, description } or null if either field cannot be parsed.
function parseWorkflowMeta(content) {
  // Limit scan to first 40 lines for performance and correctness
  // (meta block is always a static literal at the top of the file).
  var lines = content.split('\n');
  var head = lines.slice(0, 40).join('\n');

  if (!RE_META_OPEN.test(head)) return null;

  var nameMatch = RE_FIELD('name').exec(head);
  var descMatch = RE_FIELD('description').exec(head);

  if (!nameMatch || !descMatch) return null;

  return {
    name: nameMatch[1],
    description: descMatch[1],
  };
}

// Adds the .js files with a parseable meta block to the map (name -> entry),
// so later calls override earlier ones.
function addScripts(entries, resultMap) {
  entries.forEach(function (entry) {
    if (path.extname(entry.name) !== '.js' || entry.text === undefined) return;
    var meta = parseWorkflowMeta(entry.text);
    if (!meta) return;
    resultMap[meta.name] = {
      name: meta.name,
      description: meta.description,
      type: 'workflow',
    };
  });
}

// The same for the .md files. Files named exactly "SKILL.md" are skipped —
// those are skill definitions, not user-invocable slash commands.
function addMarkdown(entries, resultMap) {
  entries.forEach(function (entry) {
    if (path.extname(entry.name) !== '.md' || entry.name === 'SKILL.md' || entry.text === undefined) return;
    var name = path.basename(entry.name, '.md');
    resultMap[name] = {
      name: name,
      description: extractDescriptionFromContent(entry.text),
      type: 'workflow',
    };
  });
}

// What to read (lib/person-files.js): <homeDir>/.claude/workflows/ when a home
// is named, then <cwd>/.claude/workflows/, which wins on a name collision.
function workflowWants(cwd, homeDir) {
  var dirs = homeDir ? [homeDir, cwd] : [cwd];
  return dirs.map(function (base) {
    return { dir: path.join(base, '.claude', 'workflows'), ext: ['.js', '.md'] };
  });
}

// An array of { name, description, type: 'workflow' }. Within each directory
// .md entries override .js entries on a name collision (user-facing slash
// commands take priority over internal orchestration scripts).
function workflowsIn(answers) {
  var resultMap = Object.create(null);
  answers.forEach(function (answer) {
    addScripts(answer.entries || [], resultMap);
    addMarkdown(answer.entries || [], resultMap);
  });
  return Object.keys(resultMap).map(function (k) { return resultMap[k]; });
}

// Discover workflow files and return their metadata, read in the console's own
// process. Never throws — missing directories are silently skipped.
//
// The optional second argument _homeDir is for testing only: it overrides
// REAL_HOME so tests can inject a temporary directory without module-cache tricks.
function discoverWorkflows(cwd, _homeDir) {
  var homeDir;
  if (_homeDir) {
    homeDir = _homeDir;
  } else {
    try {
      homeDir = require('./config').REAL_HOME;
    } catch (e) {
      homeDir = require('os').homedir();
    }
  }
  return workflowsIn(personFiles.readNow(workflowWants(cwd, homeDir)));
}

module.exports = { discoverWorkflows: discoverWorkflows, workflowWants: workflowWants, workflowsIn: workflowsIn };
