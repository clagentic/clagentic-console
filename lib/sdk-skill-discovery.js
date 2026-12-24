var fs = require("fs");
var path = require("path");

// Two-stage containment check mirroring project.js's safePath: a directory
// entry name from readdirSync can be a symlink, so a lexical path.resolve
// check alone (entry.name embedded in a path string that lexically stays
// under base) is NOT sufficient — the subsequent fs.accessSync/readFileSync
// on SKILL.md follows the symlink at read time, escaping base entirely.
// Stage 1 (lexical) rejects a literal ".." style escape before any syscall.
// Stage 2 (fs.realpathSync) resolves the symlink and re-checks containment
// against the REAL target, which is the check that actually defeats a
// symlinked directory entry pointing outside base. Returns the resolved
// real path on success, or null if entry escapes base or doesn't exist.
function resolveContainedSkillDir(base, entryName) {
  var resolvedBase = path.resolve(base);
  var lexical = path.resolve(resolvedBase, entryName);
  if (lexical !== resolvedBase && lexical.indexOf(resolvedBase + path.sep) !== 0) return null;
  try {
    var real = fs.realpathSync(lexical);
    if (real !== resolvedBase && real.indexOf(resolvedBase + path.sep) !== 0) return null;
    return real;
  } catch (e) {
    return null;
  }
}

// The only characters a command may hold and still be auto-approved: letters,
// digits, space, tab and . _ / : @ ^ ~ + , % - | ; and "&" (only as "&&").
// This is an allowlist because every denylist of shell syntax kept missing a
// shape that builds a word after the check (${X:---output}, {--output,f},
// -\-output, "--out""put", a glob matching a file named like a flag). With no
// quote, escape, expansion, brace, glob, redirection, assignment or newline in
// the text, each token is exactly what the command receives, so the per-command
// argument checks see the real arguments. Anything else costs a prompt.
var AUTO_APPROVABLE_SHELL_RE = /^[A-Za-z0-9 \t._\/:@^~+,%|;&-]*$/;

function hasUnapprovableShellSyntax(cmd) {
  if (typeof cmd !== "string" || !AUTO_APPROVABLE_SHELL_RE.test(cmd)) return true;
  // A "&" that is not half of "&&" is a background job.
  return cmd.replace(/&&/g, "").indexOf("&") !== -1;
}

// Split shell command on operators (&&, ||, ;, |) while respecting quotes
// and parentheses. Returns array of command segments.
function splitShellSegments(cmd) {
  var segments = [];
  var current = "";
  var inSingle = false;
  var inDouble = false;
  var parenDepth = 0;
  var i = 0;
  while (i < cmd.length) {
    var ch = cmd[i];

    // Handle escape
    if (ch === "\\" && i + 1 < cmd.length && !inSingle) {
      current += ch + cmd[i + 1];
      i += 2;
      continue;
    }

    // Quote tracking
    if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; i++; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; current += ch; i++; continue; }

    // Inside quotes: no splitting
    if (inSingle || inDouble) { current += ch; i++; continue; }

    // Parentheses/subshell tracking
    if (ch === "(" || ch === "$" && i + 1 < cmd.length && cmd[i + 1] === "(") {
      parenDepth++;
      current += ch;
      i++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      current += ch;
      i++;
      continue;
    }

    // Inside subshell: no splitting
    if (parenDepth > 0) { current += ch; i++; continue; }

    // Check for operators: &&, ||, ;, |
    if (ch === "&" && i + 1 < cmd.length && cmd[i + 1] === "&") {
      segments.push(current);
      current = "";
      i += 2;
      continue;
    }
    if (ch === "|" && i + 1 < cmd.length && cmd[i + 1] === "|") {
      segments.push(current);
      current = "";
      i += 2;
      continue;
    }
    if (ch === "|") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === ";") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }

    current += ch;
    i++;
  }
  if (current) segments.push(current);
  return segments;
}

// YAML block scalar indicators: folded (>) and literal (|), with optional
// chomping modifiers (- or +). When description: is followed by one of these,
// the actual text is on the subsequent indented lines.
var YAML_BLOCK_SCALAR_RE = /^[>|][+-]?$/;

// Collect YAML block scalar continuation lines starting at index `start`.
// Stops at the first non-indented, non-blank line or at a `---` boundary.
// Returns the joined text with parts separated by spaces.
function collectBlockScalar(lines, start) {
  var parts = [];
  for (var j = start; j < lines.length; j++) {
    var cont = lines[j];
    // Stop at a YAML document boundary or any non-indented non-blank line
    if (cont === "---" || (cont.length > 0 && !/^\s/.test(cont))) {
      break;
    }
    parts.push(cont.trim());
  }
  // Drop trailing blank parts introduced by the block scalar end
  while (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts.join(" ").trim();
}

// Strip surrounding single or double quotes from a plain YAML scalar value.
function stripYamlQuotes(value) {
  if (
    (value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') ||
    (value.charAt(0) === "'" && value.charAt(value.length - 1) === "'")
  ) {
    return value.slice(1, -1);
  }
  return value;
}

// Extract a short description from the raw text content of a markdown file.
// Priority:
//   1. YAML frontmatter (--- delimited, line 0 === "---"): scan for
//      description: key within the block (before closing ---), handling both
//      plain string (quoted or unquoted) and block scalar (> |) values.
//   2. Bare frontmatter: description: before the first `#` heading, with block
//      scalar support (lr-2634).
//   3. First non-empty, non-heading prose line after any heading.
//   4. Empty string if none found.
function extractDescriptionFromContent(content) {
  var lines = content.split(/\r?\n/);

  // --- Priority 1: YAML frontmatter (line 0 must be exactly "---") ---
  if (lines[0] === "---") {
    // Find the closing --- and scan for description: within the block
    var closingIdx = -1;
    for (var fi = 1; fi < lines.length; fi++) {
      if (lines[fi] === "---") { closingIdx = fi; break; }
      if (/^description:\s*\S/.test(lines[fi])) {
        // Plain scalar (possibly quoted)
        var fval = lines[fi].replace(/^description:\s*/, "").trim();
        if (YAML_BLOCK_SCALAR_RE.test(fval)) {
          return collectBlockScalar(lines, fi + 1);
        }
        return stripYamlQuotes(fval);
      }
      if (/^description:\s*$/.test(lines[fi])) {
        // Bare key — block scalar follows on indented lines
        return collectBlockScalar(lines, fi + 1);
      }
    }
    // description: absent from frontmatter — fall through to prose after block
    var proseStart = closingIdx >= 0 ? closingIdx + 1 : 1;
    for (var pi = proseStart; pi < lines.length; pi++) {
      if (/^#/.test(lines[pi])) { continue; }
      var ps = lines[pi].replace(/^#+\s*/, "").trim();
      if (ps.length > 0) { return ps; }
    }
    return "";
  }

  // --- Priority 2 & 3: bare frontmatter or prose scan ---
  var pastFirstHeading = false;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    // Bare frontmatter: description: key before the first # heading
    if (!pastFirstHeading && /^description:\s/.test(line)) {
      var value = line.replace(/^description:\s*/, "").trim();
      // YAML block scalar: collect the indented continuation lines
      if (YAML_BLOCK_SCALAR_RE.test(value)) {
        return collectBlockScalar(lines, i + 1);
      }
      return value;
    }
    if (/^#/.test(line)) {
      pastFirstHeading = true;
      continue;
    }
    // First non-empty, non-heading prose line (strip any leading `#` markers)
    var stripped = line.replace(/^#+\s*/, "").trim();
    if (stripped.length > 0) {
      return stripped;
    }
  }
  return "";
}

// Where skills live, lowest precedence first: each agent reads its own native
// location (Claude .claude/skills, Codex .agents/skills), and the console
// presents one list from all of them. A project's skill beats the user's of the
// same name, and within a level the directory of the agent the list is for beats
// the other's: .claude by default, .agents when preferAgentsDir is set (the list
// for a session of the agent that reads .agents/skills natively).
function skillRoots(cwd, globalHome, preferAgentsDir) {
  var first = preferAgentsDir ? ".claude" : ".agents";
  var second = preferAgentsDir ? ".agents" : ".claude";
  var roots = [];
  if (globalHome) {
    roots.push(path.join(globalHome, first, "skills"));
    roots.push(path.join(globalHome, second, "skills"));
  }
  if (cwd) {
    roots.push(path.join(cwd, first, "skills"));
    roots.push(path.join(cwd, second, "skills"));
  }
  return roots;
}

// A directory or file that is simply not there is the ordinary case (a user
// without a .agents directory) and stays quiet. Anything else (permissions, an
// I/O fault) hides skills the user has, so it is named in the log.
function warnUnlessAbsent(what, target, err) {
  if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return;
  console.warn("[skills] could not read " + what + " " + target + ": " + (err && err.code ? err.code : (err && err.message) || err));
}

// name -> the skill's real directory, for every skill in every root. A name
// from a directory listing never indexes an ordinary object.
function collectSkillDirs(cwd, globalHome, preferAgentsDir) {
  var byName = Object.create(null);
  var roots = skillRoots(cwd, globalHome, preferAgentsDir);
  for (var d = 0; d < roots.length; d++) {
    var base = roots[d];
    var entries;
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch (e) {
      warnUnlessAbsent("skills directory", base, e);
      continue;
    }
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      var skillDir = resolveContainedSkillDir(base, entry.name);
      if (!skillDir) continue;
      var skillMd = path.join(skillDir, "SKILL.md");
      try {
        fs.accessSync(skillMd, fs.constants.R_OK);
        byName[entry.name] = skillDir;
      } catch (e) {
        warnUnlessAbsent("skill file", skillMd, e);
      }
    }
  }
  return byName;
}

// Read SKILL.md for a skill directory and extract a short description string.
// Delegates to extractDescriptionFromContent for the actual parsing logic.
function extractSkillDescription(skillDir) {
  var skillMd = path.join(skillDir, "SKILL.md");
  var content;
  try {
    content = fs.readFileSync(skillMd, "utf8");
  } catch (e) {
    return "";
  }
  return extractDescriptionFromContent(content);
}

// Return an array of {name, description, type:'skill'} for all discovered
// skill directories. Reads every SKILL.md to extract a description.
// Project skills override global skills with the same name (global → project
// discovery order, last-write wins).
//
// homeOverride: optional. On a shared multi-user daemon, the caller resolves
// the SESSION OWNER's home (os-users.getLinuxUserHome(linuxUser)) and passes
// it here so the global skills dir is the invoking user's own ~/.claude/skills,
// not the daemon process's REAL_HOME (lr-3ccc78). Falls back to REAL_HOME when
// absent — the single-user / no-OS-isolation case, unchanged behavior.
function discoverSkillsWithMeta(cwd, homeOverride, preferAgentsDir) {
  var byName = collectSkillDirs(cwd, homeOverride || require("./config").REAL_HOME, preferAgentsDir);
  var result = [];
  var names = Object.keys(byName);
  for (var j = 0; j < names.length; j++) {
    var name = names[j];
    result.push({
      name: name,
      description: extractSkillDescription(byName[name]),
      type: "skill",
    });
  }
  return result;
}

// Merge an array of SDK skill names and the enriched fsSkillsWithMeta array
// into a single deduplicated {name, description, type} array.
// FS skills (which carry descriptions) always override SDK-name-only entries.
// SDK-name-only entries get empty description and type 'skill'.
function mergeSkillsWithMeta(sdkSkillNames, fsSkillsWithMeta) {
  var byName = Object.create(null);
  if (Array.isArray(sdkSkillNames)) {
    for (var i = 0; i < sdkSkillNames.length; i++) {
      var n = sdkSkillNames[i];
      if (typeof n === "string" && !byName[n]) {
        byName[n] = { name: n, description: "", type: "skill" };
      }
    }
  }
  if (Array.isArray(fsSkillsWithMeta)) {
    for (var j = 0; j < fsSkillsWithMeta.length; j++) {
      var skill = fsSkillsWithMeta[j];
      if (skill && typeof skill.name === "string") {
        // fs entry always overrides sdk-name-only entry
        byName[skill.name] = {
          name: skill.name,
          description: skill.description || "",
          type: skill.type || "skill",
        };
      }
    }
  }
  return Object.keys(byName).map(function(k) { return byName[k]; });
}

function attachSkillDiscovery(ctx) {
  var cwd = ctx.cwd;

  // homeOverride: optional per-call override (see discoverSkillsWithMeta
  // above) so a caller can resolve the session owner's home instead of the
  // daemon's REAL_HOME on a shared multi-user daemon (lr-3ccc78).
  function discoverSkillDirs(homeOverride) {
    return collectSkillDirs(cwd, homeOverride || require("./config").REAL_HOME);
  }

  function mergeSkills(sdkSkills, fsSkills) {
    var merged = new Set();
    if (Array.isArray(sdkSkills)) {
      for (var i = 0; i < sdkSkills.length; i++) {
        merged.add(sdkSkills[i]);
      }
    }
    var fsNames = Object.keys(fsSkills);
    for (var i = 0; i < fsNames.length; i++) {
      merged.add(fsNames[i]);
    }
    return merged;
  }

  return { discoverSkillDirs: discoverSkillDirs, mergeSkills: mergeSkills };
}

module.exports = {
  splitShellSegments: splitShellSegments,
  hasUnapprovableShellSyntax: hasUnapprovableShellSyntax,
  attachSkillDiscovery: attachSkillDiscovery,
  extractDescriptionFromContent: extractDescriptionFromContent,
  extractSkillDescription: extractSkillDescription,
  discoverSkillsWithMeta: discoverSkillsWithMeta,
  mergeSkillsWithMeta: mergeSkillsWithMeta,
  // Exported so other skill-discovery consumers (yoke/adapters/codex.js)
  // reuse the same two-stage (lexical + realpath) containment check instead
  // of approximating it — see the function's own doc comment.
  resolveContainedSkillDir: resolveContainedSkillDir,
  collectSkillDirs: collectSkillDirs,
  skillRoots: skillRoots,
};
