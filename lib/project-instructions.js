"use strict";

// The Instructions panel's messages: list the instruction files the project's
// agent loads, read one, save one.
//
// Every request is answered through the file policy in
// lib/project-file-scope.js, the same one fs_read and fs_write use:
//   - fileAccess.authorize(ws): authenticated principal, fileBrowser permission,
//     and in os-users mode a resolved OS identity (never the daemon's);
//   - fileAccess.readFile(ws, file) and fileAccess.listDir(ws, dir): reads and
//     listings as the caller;
//   - safePath (through lib/project-instructions-files.js): every path is
//     resolved inside the project directory or the user directory, symlinks
//     followed, so nothing outside those roots is read or written;
//   - fsAsUser("write", ...) in os-users mode: the file is written as the
//     caller's own account, so ownership is theirs.
// A file is requested by the id the server listed, never by a path, and the list
// is rebuilt for each request.
//
// The user directory (~/.claude: user CLAUDE.md and the auto-memory) belongs to
// one account. In os-users mode that is the caller's own; otherwise it is the
// daemon account's, shared by every user, so only an administrator (the
// implicit owner in single-user mode) reaches it, as with the global CLAUDE.md.

var crypto = require("crypto");
var fs = require("fs");
var path = require("path");
require("./yoke"); // registers the built-in agents the registry answers for
var registry = require("./yoke/registry");
var files = require("./project-instructions-files");
var worktree = require("./worktree");
var { REAL_HOME } = require("./config");

var MAX_CONTENT_BYTES = 1024 * 1024;
var DENIED = "Access denied";
var CONFLICT = "This file changed on disk after you opened it, so nothing was saved. Reload to see the current version.";

function hashText(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// What the client is told about a write failure: never the host path in the
// system's message.
function writeFailure(e) {
  if (e && (e.code === "EACCES" || e.code === "EPERM")) return "Permission denied: this file cannot be changed by your account";
  if (e && e.code === "EROFS") return "The file system is read-only";
  return "The file could not be written";
}

function publicEntry(entry) {
  var out = {
    id: entry.id, label: entry.label, scope: entry.scope, path: entry.path,
    exists: entry.exists, accessible: entry.accessible, writable: entry.writable,
  };
  if (entry.reason) out.reason = entry.reason;
  return out;
}

/**
 * ctx: cwd, osUsers, sendTo, fileAccess (project-file-scope.createFileAccess),
 *      projectAccess (lib/project-access.js), getOsUserInfoForWs, fsAsUser,
 *      homeDir (the daemon account's home; defaults to the real home)
 */
function attachInstructions(ctx) {
  var cwd = ctx.cwd;
  var osUsers = !!ctx.osUsers;
  var sendTo = ctx.sendTo;
  var fileAccess = ctx.fileAccess;
  var projectAccess = ctx.projectAccess;
  var homeDir = ctx.homeDir || REAL_HOME;

  // The request id the page sent comes back unchanged, so the page can accept
  // only the answer to the request it is waiting on.
  function reply(ws, msg, type, body) {
    var out = Object.assign({ type: type }, body);
    if (typeof msg.rid === "string") out.rid = msg.rid;
    sendTo(ws, out);
  }

  // The caller's view of the files for one agent.
  function envFor(ws, vendor) {
    var info = ctx.getOsUserInfoForWs(ws);
    var ownsUserDir = osUsers
      ? !!(info && info.home)
      : projectAccess.isAdmin(ws._clagenticUser, projectAccess.authOf(ws));
    var home = osUsers ? (info && info.home) : homeDir;
    return {
      cwd: cwd,
      vendor: vendor,
      projectFiles: registry.get(vendor).nativeInstructionFiles,
      claude: vendor === "claude",
      user: ownsUserDir && home ? { home: home } : null,
      userDenied: !ownsUserDir,
      // Git is asked as the caller.
      memoryRoot: function (folder) { return worktree.memoryRoot(folder, { osUsers: osUsers, account: info }); },
      // Scanning reads a file for its @imports: one that is not readable text
      // simply has none, so a failure is not an error here.
      readText: function (abs) {
        try {
          var r = fileAccess.readFile(ws, abs);
          return r.kind === "text" ? r.content : null;
        } catch (e) {
          return null;
        }
      },
      listDir: function (dir) { return fileAccess.listDir(ws, dir); },
    };
  }

  // Answer and return null when the request may not go on; else the context.
  function begin(ws, msg, resultType) {
    var fail = function (error) {
      reply(ws, msg, resultType, { id: typeof msg.id === "string" ? msg.id : null, ok: false, error: error });
      return null;
    };
    var denied = fileAccess.authorize(ws);
    if (denied) return fail(denied);
    if (!registry.isKnown(msg.vendor)) return fail("Unknown agent");
    var env;
    try {
      env = envFor(ws, msg.vendor);
    } catch (e) {
      if (e && typeof e.code === "string" && e.code.indexOf("OS_USER_") === 0) return fail(e.message);
      throw e;
    }
    return { env: env, fail: fail, info: ctx.getOsUserInfoForWs(ws) };
  }

  function listFiles(ws, msg) {
    var c = begin(ws, msg, "instructions_list_result");
    if (!c) return;
    var entries = files.listInstructionFiles(c.env);
    reply(ws, msg, "instructions_list_result", { ok: true, vendor: msg.vendor, files: entries.map(publicEntry), truncated: !!entries.truncated });
  }

  // The listed, accessible file for a request, or null (already answered).
  function entryFor(c, msg) {
    if (typeof msg.id !== "string") return c.fail(DENIED);
    var found = files.listInstructionFiles(c.env).filter(function (e) {
      return e.id === msg.id && e.accessible;
    })[0];
    return found || c.fail(DENIED);
  }

  function readFileMsg(ws, msg) {
    var c = begin(ws, msg, "instructions_read_result");
    if (!c) return;
    var entry = entryFor(c, msg);
    if (!entry) return;
    if (!entry.exists) {
      reply(ws, msg, "instructions_read_result", { ok: true, id: entry.id, exists: false, content: "", hash: null, writable: entry.writable });
      return;
    }
    var r;
    try {
      r = fileAccess.readFile(ws, entry.abs);
    } catch (e) {
      c.fail("The file could not be read");
      return;
    }
    if (r.kind !== "text") {
      c.fail(r.kind === "too_large" ? "The file is too large to edit here" : "The file is not text");
      return;
    }
    reply(ws, msg, "instructions_read_result", { ok: true, id: entry.id, exists: true, content: r.content, hash: hashText(r.content), writable: entry.writable });
  }

  function writeFileMsg(ws, msg) {
    var c = begin(ws, msg, "instructions_write_result");
    if (!c) return;
    var entry = entryFor(c, msg);
    if (!entry) return;
    if (typeof msg.content !== "string") { c.fail("Invalid content"); return; }
    if (Buffer.byteLength(msg.content, "utf8") > MAX_CONTENT_BYTES) { c.fail("The file is too large to save here"); return; }
    if (msg.base !== null && typeof msg.base !== "string") { c.fail("Invalid base"); return; }

    // The base check and the write run back to back in this tick; in os-users
    // mode the read and the write are two calls as the user.
    var current = null;
    if (entry.exists) {
      var r;
      try {
        r = fileAccess.readFile(ws, entry.abs);
      } catch (e) {
        c.fail("The file could not be read");
        return;
      }
      if (r.kind !== "text") { c.fail("The file is not text, so it is not replaced"); return; }
      current = hashText(r.content);
    }
    if (current !== msg.base) {
      reply(ws, msg, "instructions_write_result", { ok: false, id: entry.id, conflict: true, error: CONFLICT });
      return;
    }

    try {
      if (c.info) {
        ctx.fsAsUser("write", { file: entry.abs, content: msg.content, mkdir: entry.mkdir }, c.info);
      } else {
        if (entry.mkdir) fs.mkdirSync(path.dirname(entry.abs), { recursive: true });
        fs.writeFileSync(entry.abs, msg.content, { encoding: "utf8", flag: entry.exists ? "w" : "wx" });
      }
    } catch (e) {
      if (e && e.code === "EEXIST") {
        reply(ws, msg, "instructions_write_result", { ok: false, id: entry.id, conflict: true, error: CONFLICT });
      } else {
        console.warn("[project-instructions] write refused by the file system: " + (e && e.code ? e.code : "error"));
        c.fail(writeFailure(e));
      }
      return;
    }
    reply(ws, msg, "instructions_write_result", { ok: true, id: entry.id, created: !entry.exists, hash: hashText(msg.content) });
  }

  var HANDLERS = {
    instructions_list: listFiles,
    instructions_read: readFileMsg,
    instructions_write: writeFileMsg,
  };

  function handleInstructionsMessage(ws, msg) {
    var handler = Object.prototype.hasOwnProperty.call(HANDLERS, msg.type) ? HANDLERS[msg.type] : null;
    if (!handler) return false;
    handler(ws, msg);
    return true;
  }

  return { handleInstructionsMessage: handleInstructionsMessage };
}

module.exports = { attachInstructions: attachInstructions, hashText: hashText };
