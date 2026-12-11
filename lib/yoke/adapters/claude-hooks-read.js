"use strict";

// The hooks a Claude session runs, listed by the settings scope that declares
// them (user, project, local). Read-only: this reads the same settings files the
// CLI loads (settingSources user, project, local) and never writes one.
//
// It runs where the session's files are: in the daemon for an in-process query,
// in the OS-user worker for an isolated one, so the user scope is that user's
// own settings and never another account's.

var fs = require("fs");
var os = require("os");
var path = require("path");
var { redactText, safeOrigin } = require("../../config-redact");

var MAX_FILE_BYTES = 1024 * 1024;
var MAX_HOOKS_PER_SCOPE = 200;
var MAX_TEXT = 300;

// Hook text is the user's own configuration and commonly carries credentials, so
// every string of it is redacted before it is clipped.
function clip(value) {
  var text = redactText(value);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "..." : text;
}

function configDir(env) {
  var e = env || process.env;
  if (typeof e.CLAUDE_CONFIG_DIR === "string" && e.CLAUDE_CONFIG_DIR) return e.CLAUDE_CONFIG_DIR;
  return path.join(typeof e.HOME === "string" && e.HOME ? e.HOME : os.homedir(), ".claude");
}

// What the hook runs, whichever kind it is: a command line, a URL or a prompt.
function actionOf(hook) {
  if (typeof hook.command === "string") return clip(hook.command);
  if (typeof hook.url === "string") return clip(safeOrigin(hook.url) || hook.url);
  if (typeof hook.prompt === "string") return clip(hook.prompt);
  return "";
}

function shapeHooks(scope, hooksValue) {
  var out = [];
  if (!hooksValue || typeof hooksValue !== "object" || Array.isArray(hooksValue)) return out;
  Object.keys(hooksValue).forEach(function (event) {
    var groups = hooksValue[event];
    if (!Array.isArray(groups)) return;
    groups.forEach(function (group) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return;
      group.hooks.forEach(function (hook) {
        if (!hook || typeof hook !== "object" || out.length >= MAX_HOOKS_PER_SCOPE) return;
        out.push({
          scope: scope,
          event: clip(event),
          matcher: typeof group.matcher === "string" ? clip(group.matcher) : null,
          type: typeof hook.type === "string" ? clip(hook.type) : "command",
          action: actionOf(hook),
          condition: typeof hook.if === "string" ? clip(hook.if) : null,
          timeout: typeof hook.timeout === "number" && isFinite(hook.timeout) ? hook.timeout : null,
        });
      });
    });
  });
  return out;
}

function readScope(scope, file) {
  var text;
  try {
    var stat = fs.statSync(file);
    if (!stat.isFile()) return { scope: scope, hooks: [], disabled: false, error: null };
    if (stat.size > MAX_FILE_BYTES) return { scope: scope, hooks: [], disabled: false, error: "The settings file is too large to read." };
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    // A scope with no settings file declares no hooks; any other failure is said.
    if (e && e.code === "ENOENT") return { scope: scope, hooks: [], disabled: false, error: null };
    return { scope: scope, hooks: [], disabled: false, error: "The settings file could not be read." };
  }
  var parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { scope: scope, hooks: [], disabled: false, error: "The settings file is not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { scope: scope, hooks: [], disabled: false, error: null };
  }
  return { scope: scope, hooks: shapeHooks(scope, parsed.hooks), disabled: parsed.disableAllHooks === true, error: null };
}

/**
 * @param {{cwd: ?string, env: ?object}} opts the session's directory and the
 *   environment its CLI runs with
 * @returns {{scopes: {scope: string, hooks: object[], disabled: boolean, error: ?string}[]}}
 */
function readHooks(opts) {
  var cwd = opts && typeof opts.cwd === "string" && opts.cwd ? opts.cwd : null;
  var scopes = [readScope("user", path.join(configDir(opts && opts.env), "settings.json"))];
  if (cwd) {
    scopes.push(readScope("project", path.join(cwd, ".claude", "settings.json")));
    scopes.push(readScope("local", path.join(cwd, ".claude", "settings.local.json")));
  }
  return { scopes: scopes };
}

module.exports = { readHooks: readHooks };
