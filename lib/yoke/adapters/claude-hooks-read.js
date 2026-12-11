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
var { safeOrigin } = require("../../config-redact");

var MAX_FILE_BYTES = 1024 * 1024;
var MAX_HOOKS_PER_SCOPE = 200;
var MAX_TEXT = 300;

// A hook's command, prompt and arguments are free text that commonly carries
// credentials, so none of it is sent: only its shape (event, matcher, type, and
// whether a command, URL or prompt is configured).
function clip(value) {
  return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) + "..." : value;
}

// A condition is the permission-rule text of the hook's "if": it is sent only
// when it is a bare tool name, never when it carries an argument pattern.
var BARE_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

function conditionOf(hook) {
  return typeof hook.if === "string" && BARE_NAME.test(hook.if) ? hook.if : null;
}

function configDir(env) {
  var e = env || process.env;
  if (typeof e.CLAUDE_CONFIG_DIR === "string" && e.CLAUDE_CONFIG_DIR) return e.CLAUDE_CONFIG_DIR;
  return path.join(typeof e.HOME === "string" && e.HOME ? e.HOME : os.homedir(), ".claude");
}

// Whether the hook has a command, a URL or a prompt configured; the text itself
// is never read out.
function isConfigured(hook) {
  return typeof hook.command === "string" || typeof hook.url === "string" || typeof hook.prompt === "string";
}

// A hook's URL as its origin only; empty when it has none or it is unparsable.
function endpointOf(hook) {
  return typeof hook.url === "string" ? safeOrigin(hook.url) || null : null;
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
          configured: isConfigured(hook),
          endpoint: endpointOf(hook),
          condition: conditionOf(hook),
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
