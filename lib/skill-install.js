"use strict";

// skill-install.js — opt-in install of the packaged restart-clagentic-console
// Claude Code skill into the user's skills directory.
//
// The link points at the file inside the installed package, never at a per-build
// release directory under the console runtime root (those are pruned). It is
// created with ln -sf semantics: a regular file or a stale link at the target is
// replaced, and a link that already points at the packaged file is left alone.
// Nothing is written unless the user turned the setting on.

const fs = require("fs");
const path = require("path");
const { readConsoleEnv } = require("./env-compat");

const SKILL_NAME = "restart-clagentic-console";
const ENV_NAME = "CLAGENTIC_CONSOLE_INSTALL_SKILL";
const CONFIG_KEY = "installClaudeSkill";

function truthy(v) {
  return v === true || v === "1" || v === "true";
}

/**
 * The opt-in setting: CLAGENTIC_CONSOLE_INSTALL_SKILL=1 in the environment, or
 * "installClaudeSkill": true in daemon.json. Default is off.
 */
function isEnabled(env, config) {
  if (truthy(readConsoleEnv(ENV_NAME, { env: env }))) return true;
  return !!config && truthy(config[CONFIG_KEY]);
}

/**
 * Links <home>/.claude/skills/<name>/SKILL.md to <pkgDir>/skills/<name>/SKILL.md.
 * Returns "linked", "unchanged", "missing-source" or throws on a filesystem error.
 */
function installSkill(opts) {
  const fsx = opts.fs || fs;
  const source = path.join(opts.pkgDir, "skills", SKILL_NAME, "SKILL.md");
  if (!fsx.existsSync(source)) return "missing-source";

  const dir = path.join(opts.home, ".claude", "skills", SKILL_NAME);
  const target = path.join(dir, "SKILL.md");
  fsx.mkdirSync(dir, { recursive: true });

  let existing = null;
  try { existing = fsx.readlinkSync(target); } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "EINVAL") throw err;
  }
  if (existing === source) return "unchanged";

  // Create the new link beside the target and rename it over: the target is
  // never absent, and rename replaces a regular file or an old link in one step.
  const tmp = path.join(dir, ".SKILL.md." + process.pid + ".tmp");
  try {
    fsx.rmSync(tmp, { force: true });
    fsx.symlinkSync(source, tmp);
    fsx.renameSync(tmp, target);
  } catch (err) {
    try { fsx.rmSync(tmp, { force: true }); } catch (_) { /* nothing left to clean */ }
    throw err;
  }
  return "linked";
}

module.exports = { SKILL_NAME, ENV_NAME, CONFIG_KEY, isEnabled, installSkill };
