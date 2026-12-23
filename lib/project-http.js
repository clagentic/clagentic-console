var fs = require("fs");
var path = require("path");
var { execFileSync, spawn } = require("child_process");
var { fsAsUser, asUser, resolveOwnerAccount, resolveUserAccount, OsUserError } = require("./os-users");
var usersModule = require("./users");
var { promptsFor } = require("./prompt-registry");
var { mayAnswerPrompt } = require("./prompt-access");
var promptSource = require("./prompt-source");
var fileScope = require("./project-file-scope");
var projectGit = require("./project-git");
var personFiles = require("./person-files");
var { requireGate } = require("./request-body");

var IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);
// The policy of a project file answered by /api/file, in place of the page's.
// Opened as a page, the file runs no script and is not of the console's origin;
// only what a still image needs is allowed.
var PROJECT_FILE_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
var MIME_TYPES = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
};
var MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
var HTTP_PERMISSION_DECISIONS = ["allow", "deny"];

// The body of a project route, behind its gate (see lib/request-body.js). When
// the gate refuses it has answered, and the promise stays unsettled.
function parseJsonBody(req, gate) {
  requireGate(gate);
  return new Promise(function (resolve, reject) {
    var body = "";
    var bodyBytes = 0;
    // Hard cap: enforce limit while buffering, not only after full accumulation.
    // 1.4x headroom covers base64-encoded payloads (base64 expands by ~4/3).
    var hardCap = MAX_UPLOAD_BYTES * 1.4;
    var rejected = false;
    req.on("data", function (chunk) {
      if (rejected) return;
      bodyBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      if (bodyBytes > hardCap) {
        rejected = true;
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      body += chunk;
    });
    req.on("end", function () {
      if (rejected || !gate()) return;
      try { resolve(JSON.parse(body)); }
      catch (e) { reject(e); }
    });
  });
}

/**
 * Attach HTTP request handler to a project context.
 *
 * ctx fields:
 *   cwd, slug, project, sm, send, sendTo, imagesDir, osUsers, pushModule, projectAccess,
 *   getOsUserInfoForReq, canViewSession,
 *   uploadFolders (lib/upload-folders.js),
 */
function attachHTTP(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var project = ctx.project;
  var sm = ctx.sm;
  var send = ctx.send;
  var imagesDir = ctx.imagesDir;
  var osUsers = ctx.osUsers;
  var pushModule = ctx.pushModule;
  var projectAccess = ctx.projectAccess;
  var getOsUserInfoForReq = ctx.getOsUserInfoForReq;
  var canViewSession = ctx.canViewSession;
  var uploadFolders = ctx.uploadFolders;

  // The caller's OS identity as { info }, or null after answering 403 with the
  // named reason when the identity is refused (unmapped, deleted, lookup error).
  // Nothing is ever served or started as the daemon account in its place.
  function osUserInfoOrRefuse(req, res, asJson) {
    try {
      return { info: getOsUserInfoForReq(req) };
    } catch (e) {
      if (!(e instanceof OsUserError)) throw e;
      res.writeHead(403, asJson ? { "Content-Type": "application/json" } : {});
      res.end(asJson ? JSON.stringify({ error: e.message, code: e.code }) : e.message);
      return null;
    }
  }

  // The account an upload is for: the one that runs the session it names, or
  // the requester's own for no session, one that does not exist yet or one with
  // no owner yet (the requester becomes its owner by writing in it). Returns
  // { account } (null = the console's own, so nothing is handed over) or
  // { refused: why } for a session the requester may not use, or one whose owner
  // has no access to the project.
  function uploadAccount(req, sessionId) {
    var session = sm.sessions.get(sessionId) || null;
    if (session && !canViewSession(req, session)) return { refused: "This session is not available." };
    if (!osUsers) return { account: null };
    var owner = null;
    if (session && session.ownerId) {
      if (ctx.mayStillUse && !ctx.mayStillUse(session.ownerId)) {
        return { refused: "Nothing was stored: the owner of this session has no access to this project, or it could not be checked." };
      }
      owner = resolveOwnerAccount({ osUsers: true, ownerId: session.ownerId, findUserById: usersModule.findUserById });
    } else if (req._clagenticUser) {
      owner = resolveUserAccount(req._clagenticUser);
    }
    return { account: owner ? owner.info : null };
  }

  // Read-only git in the project directory. In os-users mode it runs as
  // `account`, that of the person who asks (and throws without one, so no git
  // starts); otherwise as the daemon, exactly as before.
  function gitRead(account, args, timeoutMs) {
    if (osUsers) return projectGit.runGit(args, { cwd: cwd, osUsers: osUsers, account: account, timeoutMs: timeoutMs });
    return execFileSync("git", args, { cwd: cwd, encoding: "utf8", timeout: timeoutMs });
  }

  // Answers a git route that failed: a folder without a repository gets
  // `withoutRepository`, every other failure says why.
  function gitFailed(res, e, withoutRepository) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(projectGit.hasNoRepository(cwd) ? withoutRepository : { error: projectGit.failureText(e) }));
  }

  // Answers 403 and returns true when this person may not manage skills.
  function lacksSkills(res, user) {
    if (!user || usersModule.getEffectivePermissions(user, osUsers).skills) return false;
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end('{"error":"Skills access is not permitted"}');
    return true;
  }

  // The gate of a project route: the one lib/server.js admitted the request by,
  // asked again, and what the route itself needs. The person it answers takes
  // the place of the one read when the request began.
  function projectGate(req, res, needsSkills) {
    return function () {
      var admitted = req._clagenticAdmit();
      if (!admitted) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"You no longer have access to this project."}');
        return null;
      }
      if (needsSkills && lacksSkills(res, admitted.user)) return null;
      req._clagenticUser = admitted.user;
      return admitted;
    };
  }

  // The gate of the bridge, which its credential alone admits.
  function bridgeGate(req, res) {
    return function () {
      var session = req._clagenticAdmit();
      if (!session) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end('{"error":"unauthenticated"}');
      }
      return session;
    };
  }

  function handleHTTP(req, res, urlPath) {
    // Serve chat images
    if (req.method === "GET" && urlPath.indexOf("/images/") === 0) {
      var imgName = path.basename(urlPath);
      // Sanitize: only allow expected filename pattern
      if (!/^\d+-[a-f0-9]+\.\w+$/.test(imgName)) {
        res.writeHead(400);
        res.end("Bad request");
        return true;
      }
      var imgPath = path.join(imagesDir, imgName);
      try {
        var imgBuf = fs.readFileSync(imgPath);
        var ext = path.extname(imgName).toLowerCase();
        var mime = ext === ".png" ? "image/png" : ext === ".gif" ? "image/gif" : ext === ".webp" ? "image/webp" : "image/jpeg";
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=86400" });
        res.end(imgBuf);
      } catch (e) {
        res.writeHead(404);
        res.end("Not found");
      }
      return true;
    }

    // File upload
    if (req.method === "POST" && urlPath === "/api/upload") {
      parseJsonBody(req, projectGate(req, res)).then(function (body) {
        var fileName = body.name;
        var fileData = body.data; // base64
        if (!fileName || !fileData) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"missing name or data"}');
          return;
        }
        // Sanitize filename — strip path separators
        var safeName = path.basename(fileName).replace(/[\x00-\x1f\/\\:*?"<>|]/g, "_");
        if (!safeName || safeName === "." || safeName === "..") safeName = "upload";

        // Check size
        var estimatedBytes = fileData.length * 0.75;
        if (estimatedBytes > MAX_UPLOAD_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end('{"error":"file too large (max 50MB)"}');
          return;
        }

        try {
          var target = uploadAccount(req, body.sessionId);
          if (target.refused) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: target.refused }));
            return;
          }
          var destPath = uploadFolders.store(safeName, Buffer.from(fileData, "base64"), target.account);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ path: destPath, name: safeName }));
        } catch (e) {
          console.error("[project] upload failed for " + slug + ":", e.message || e);
          res.writeHead(e instanceof OsUserError ? 403 : 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "The file was not stored: " + (e.message || e) }));
        }
      }).catch(function () {
        res.writeHead(400);
        res.end("Bad request");
      });
      return true;
    }

    // Push subscribe
    if (req.method === "POST" && urlPath === "/api/push-subscribe") {
      parseJsonBody(req, projectGate(req, res)).then(function (body) {
        var sub = body.subscription || body;
        // The user is resolved as the top-level route resolves it (the login
        // cookie, set on req by lib/server.js); a subscription stored without
        // one reaches no user-targeted push.
        var pushUser = req._clagenticUser || null;
        if (pushModule && pushModule.addSubscription(sub, body.replaceEndpoint, pushUser ? pushUser.id : null) === false && sub && sub.endpoint) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end('{"error":"sign in to enable push notifications"}');
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }).catch(function () {
        res.writeHead(400);
        res.end("Bad request");
      });
      return true;
    }

    // Permission response from a push notification. Reached only after the
    // server's auth gate and project-access check (lib/server.js); the
    // answering user must also be able to see the prompt's session, the same
    // rule the WS card path applies. Allow-once and deny only: granting a
    // tool for the rest of a session is reserved for the in-app card. A plan
    // answered here gets the same session side effects as one answered on
    // the card, because the registry runs them inside respond().
    if (req.method === "POST" && urlPath === "/api/permission-response") {
      parseJsonBody(req, projectGate(req, res)).then(function (data) {
        var requestId = data.requestId;
        var decision = data.decision;
        if (typeof requestId !== "string" || !requestId || !decision) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"missing requestId or decision"}');
          return;
        }
        if (HTTP_PERMISSION_DECISIONS.indexOf(decision) === -1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"decision must be allow or deny"}');
          return;
        }
        var prompts = promptsFor(sm);
        var found = prompts.lookup(requestId);
        // An answer from a user who cannot see the session is refused as
        // not found, without touching the prompt or its banner.
        var outcome = (found && !mayAnswerPrompt(req._clagenticUser || null, found.session))
          ? { status: "stale" }
          : prompts.respond(requestId, { decision: decision }, {
            kinds: ["permission", "plan"],
            denyMessage: "Denied via push notification",
            source: promptSource.fromPush(req, decision),
          });
        if (outcome.status === "resolved") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
        } else if (outcome.status === "invalid") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"answer refused; the request is still pending"}');
        } else {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end('{"error":"permission request not found"}');
        }
      }).catch(function () {
        res.writeHead(400);
        res.end("Bad request");
      });
      return true;
    }

    // VAPID public key
    if (req.method === "GET" && urlPath === "/api/vapid-public-key") {
      if (pushModule) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache, no-store" });
        res.end(JSON.stringify({ publicKey: pushModule.publicKey }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end('{"error":"push not available"}');
      }
      return true;
    }

    // File browser: serve project images
    if (req.method === "GET" && urlPath.startsWith("/api/file?")) {
      var qIdx = urlPath.indexOf("?");
      var params = new URLSearchParams(urlPath.substring(qIdx));
      var reqFilePath = params.get("path");
      if (!reqFilePath) { res.writeHead(400); res.end("Missing path"); return true; }
      // Same file policy as the WebSocket file messages: a caller without the
      // fileBrowser permission, or without an OS identity in os-users mode,
      // is refused rather than served by a read as the daemon user.
      var fileServeIdentity = osUserInfoOrRefuse(req, res, false);
      if (!fileServeIdentity) return true;
      var fileServeUserInfo = fileServeIdentity.info;
      // No user is the single-user owner only for a request the server marked
      // authenticated (or the local MCP bridge), else a stranger.
      var fileAccessError = projectAccess.principalFor(req._clagenticUser, projectAccess.authOf(req))
        ? fileScope.checkFileAccess({ user: req._clagenticUser, osUsers: osUsers, osUserInfo: fileServeUserInfo, usersModule: usersModule })
        : "Authentication required";
      if (fileAccessError) { res.writeHead(403); res.end(fileAccessError); return true; }
      var absFile = fileScope.resolveProjectPath(cwd, reqFilePath, fileServeUserInfo);
      if (!absFile) { res.writeHead(403); res.end("Access denied"); return true; }
      var fileExt = path.extname(absFile).toLowerCase();
      if (!IMAGE_EXTS.has(fileExt)) { res.writeHead(403); res.end("Only image files"); return true; }
      try {
        var fileContent;
        if (fileServeUserInfo) {
          var binResult = fsAsUser("read_binary", { file: absFile }, fileServeUserInfo);
          fileContent = binResult.buffer;
        } else {
          fileContent = fs.readFileSync(absFile);
        }
        var fileMime = MIME_TYPES[fileExt] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": fileMime,
          "Cache-Control": "no-cache",
          "Content-Security-Policy": PROJECT_FILE_CSP,
        });
        res.end(fileContent);
      } catch (e) {
        res.writeHead(404); res.end("Not found");
      }
      return true;
    }

    // Skills permission gate
    if (urlPath === "/api/install-skill" || urlPath === "/api/uninstall-skill" || urlPath === "/api/installed-skills") {
      if (lacksSkills(res, req._clagenticUser)) return true;
    }

    // Install a skill (background spawn)
    if (req.method === "POST" && urlPath === "/api/install-skill") {
      parseJsonBody(req, projectGate(req, res, true)).then(function (body) {
        var url = body.url;
        var skill = body.skill;
        var scope = body.scope; // "global" or "project"
        if (!url || !skill || !scope) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"missing url, skill, or scope"}');
          return;
        }
        // Validate skill name: alphanumeric, hyphens, underscores only
        if (!/^[a-zA-Z0-9_-]+$/.test(skill)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"invalid skill name"}');
          return;
        }
        // Validate URL: must be https://
        if (!/^https:\/\//i.test(url)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"only https:// URLs are allowed"}');
          return;
        }
        var skillIdentity = osUserInfoOrRefuse(req, res, true);
        if (!skillIdentity) return;
        var skillUserInfo = skillIdentity.info;
        var spawnCwd = scope === "global" ? (skillUserInfo ? skillUserInfo.home : require("./config").REAL_HOME) : cwd;
        var scopeFlag = scope === "global" ? "--global" : "--project";
        var skillSpawnOpts = {
          cwd: spawnCwd,
          stdio: ["ignore", "pipe", "pipe"],
          detached: false,
        };
        var skillCmd = "npx";
        var skillArgs = ["skills", "add", url, "--skill", skill, "--yes", scopeFlag];
        if (skillUserInfo) {
          var skillSpec;
          try {
            skillSpec = asUser(skillUserInfo, skillCmd, skillArgs, Object.assign({}, skillSpawnOpts, {
              env: { npm_config_cache: require("path").join(skillUserInfo.home, ".npm") },
            }));
          } catch (e) {
            if (!(e instanceof OsUserError)) throw e;
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: e.message, code: e.code }));
            return;
          }
          skillCmd = skillSpec.command;
          skillArgs = skillSpec.args;
          skillSpawnOpts = skillSpec.options;
        }
        console.log("[skill-install] spawning: npx skills add " + url + " --skill " + skill + " --yes " + scopeFlag + " (cwd: " + spawnCwd + ")");
        var child = spawn(skillCmd, skillArgs, skillSpawnOpts);
        var stdoutBuf = "";
        var stderrBuf = "";
        child.stdout.on("data", function (chunk) {
          stdoutBuf += chunk.toString();
          console.log("[skill-install] " + skill + " stdout chunk: " + chunk.toString().trim().slice(0, 500));
        });
        child.stderr.on("data", function (chunk) {
          stderrBuf += chunk.toString();
          console.log("[skill-install] " + skill + " stderr chunk: " + chunk.toString().trim().slice(0, 500));
        });
        // Timeout after 60 seconds
        var installTimeout = setTimeout(function () {
          console.error("[skill-install] " + skill + " timed out after 60s, killing process");
          try { child.kill("SIGTERM"); } catch (e) {}
          try {
            send({ type: "skill_installed", skill: skill, scope: scope, success: false, error: "Installation timed out after 60 seconds" });
          } catch (e) {}
        }, 60000);
        child.on("close", function (code) {
          clearTimeout(installTimeout);
          console.log("[skill-install] " + skill + " exited with code " + code + " (stdout=" + stdoutBuf.length + "b, stderr=" + stderrBuf.length + "b)");
          if (stdoutBuf) console.log("[skill-install] stdout: " + stdoutBuf.slice(0, 2000));
          if (stderrBuf) console.log("[skill-install] stderr: " + stderrBuf.slice(0, 2000));
          try {
            var success = code === 0;
            send({
              type: "skill_installed",
              skill: skill,
              scope: scope,
              success: success,
              error: success ? null : "Process exited with code " + code,
            });
          } catch (e) {
            console.error("[project] skill_installed send failed:", e.message || e);
          }
        });
        child.on("error", function (err) {
          clearTimeout(installTimeout);
          console.error("[skill-install] " + skill + " spawn error:", err.message || err);
          try {
            send({
              type: "skill_installed",
              skill: skill,
              scope: scope,
              success: false,
              error: err.message,
            });
          } catch (e) {
            console.error("[skill-install] " + skill + " send failed:", e.message || e);
          }
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }).catch(function () {
        res.writeHead(400);
        res.end("Bad request");
      });
      return true;
    }

    // Uninstall a skill (remove directory)
    if (req.method === "POST" && urlPath === "/api/uninstall-skill") {
      parseJsonBody(req, projectGate(req, res, true)).then(function (body) {
        var skill = body.skill;
        var scope = body.scope; // "global" or "project"
        if (!skill || !scope) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"missing skill or scope"}');
          return;
        }
        // Validate skill name
        if (!/^[a-zA-Z0-9_-]+$/.test(skill)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"invalid skill name"}');
          return;
        }
        var uninstallIdentity = osUserInfoOrRefuse(req, res, true);
        if (!uninstallIdentity) return;
        var uninstallUserInfo = uninstallIdentity.info;
        var baseDir = scope === "global" ? (uninstallUserInfo ? uninstallUserInfo.home : require("./config").REAL_HOME) : cwd;
        var skillDir = path.join(baseDir, ".claude", "skills", skill);
        // Safety: ensure skillDir is inside the expected .claude/skills directory
        var expectedParent = path.join(baseDir, ".claude", "skills");
        var resolved = path.resolve(skillDir);
        if (!resolved.startsWith(expectedParent + path.sep)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end('{"error":"invalid skill path"}');
          return;
        }
        try {
          if (uninstallUserInfo) {
            // Run rm as target user to respect permissions
            var rmScript = "var fs = require('fs'); fs.rmSync(" + JSON.stringify(resolved) + ", { recursive: true, force: true });";
            var rmRun = asUser(uninstallUserInfo, process.execPath, ["-e", rmScript], { timeout: 10000 });
            execFileSync(rmRun.command, rmRun.args, rmRun.options);
          } else {
            fs.rmSync(resolved, { recursive: true, force: true });
          }
          send({
            type: "skill_uninstalled",
            skill: skill,
            scope: scope,
            success: true,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
        } catch (err) {
          send({
            type: "skill_uninstalled",
            skill: skill,
            scope: scope,
            success: false,
            error: err.message,
          });
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch(function () {
        res.writeHead(400);
        res.end("Bad request");
      });
      return true;
    }

    // Installed skills (global + project)
    if (req.method === "GET" && urlPath === "/api/installed-skills") {
      var installed = {};
      // In os-users mode they are read as whoever asks, the global ones from
      // their own home.
      var reader = osUsers ? personFiles.personFor(req._clagenticUser && req._clagenticUser.linuxUser) : null;
      var globalHome = reader ? reader.home : require("./config").REAL_HOME;
      var scanDirs = [{ dir: path.join(cwd, ".claude", "skills"), scope: "project" }];
      if (globalHome) scanDirs.unshift({ dir: path.join(globalHome, ".claude", "skills"), scope: "global" });
      var skillFolders = scanDirs.map(function (scan) { return { dir: scan.dir, sub: "SKILL.md" }; });
      var listInstalled = function (answers) {
        for (var sd = 0; sd < scanDirs.length; sd++) {
          var entries = answers[sd].entries || [];
          for (var si = 0; si < entries.length; si++) {
            var ent = entries[si];
            var mdContent = ent.text;
            if (mdContent === undefined) continue;
            var desc = "";
            // Parse YAML frontmatter for description
            var version = "";
            if (mdContent.startsWith("---")) {
              var endIdx = mdContent.indexOf("---", 3);
              if (endIdx !== -1) {
                var frontmatter = mdContent.substring(3, endIdx);
                var descMatch = frontmatter.match(/^description:\s*(.+)/m);
                if (descMatch) desc = descMatch[1].trim();
                var verMatch = frontmatter.match(/version:\s*"?([^"\n]+)"?/m);
                if (verMatch) version = verMatch[1].trim();
              }
            }
            if (!installed[ent.name]) {
              installed[ent.name] = { scope: scanDirs[sd].scope, description: desc, version: version, path: path.join(scanDirs[sd].dir, ent.name) };
            } else {
              // project-level adds to existing global entry
              installed[ent.name].scope = "both";
              if (desc && !installed[ent.name].description) installed[ent.name].description = desc;
              if (version && !installed[ent.name].version) installed[ent.name].version = version;
            }
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ installed: installed }));
      };
      if (!reader) listInstalled(personFiles.readNow(skillFolders));
      else {
        personFiles.readAs(reader, "installed skills", skillFolders).then(listInstalled).catch(function (e) {
          console.error("[project] installed skills failed:", e && e.message || e);
          res.writeHead(500);
          res.end();
        });
      }
      return true;
    }

    // Skill update check cache (avoid redundant GitHub fetches)
    if (!ctx._skillCheckCache) ctx._skillCheckCache = {};
    var SKILL_CHECK_TTL = 5 * 60 * 1000; // 5 minutes

    // Check skill updates (compare installed vs remote versions)
    if (req.method === "POST" && urlPath === "/api/check-skill-updates") {
      parseJsonBody(req, projectGate(req, res)).then(function (body) {
        var skills = body.skills; // [{ name, url, scope }]
        if (!Array.isArray(skills) || skills.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"missing skills array"}');
          return;
        }
        // Each name is one folder of a skills directory, never a path.
        var isFolderName = function (name) {
          return typeof name === "string" && name !== "" && name !== "." && name !== ".." && name === path.basename(name);
        };
        if (!skills.every(function (skill) { return skill && isFolderName(skill.name); })) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"invalid skill name"}');
          return;
        }
        // Read installed versions (use requesting user's home in multi-user setups)
        var updateIdentity = osUserInfoOrRefuse(req, res, true);
        if (!updateIdentity) return;
        var reader = osUsers ? personFiles.personFor(req._clagenticUser && req._clagenticUser.linuxUser) : null;
        var skillUserHome = updateIdentity.info ? updateIdentity.info.home : require("./config").REAL_HOME;
        if (reader) skillUserHome = reader.home || cwd;
        var globalSkillsDir = path.join(skillUserHome, ".claude", "skills");
        var projectSkillsDir = path.join(cwd, ".claude", "skills");
        var results = [];
        var pending = skills.length;

        function parseVersionFromSkillMd(content) {
          if (!content || !content.startsWith("---")) return "";
          var endIdx = content.indexOf("---", 3);
          if (endIdx === -1) return "";
          var fm = content.substring(3, endIdx);
          var m = fm.match(/version:\s*"?([^"\n]+)"?/m);
          return m ? m[1].trim() : "";
        }

        // The global and the project file of every skill, in that order.
        var skillFiles = [];
        skills.forEach(function (skill) {
          [globalSkillsDir, projectSkillsDir].forEach(function (dir) {
            skillFiles.push({ file: path.join(dir, skill.name, "SKILL.md") });
          });
        });

        function installedVersionIn(answers, index) {
          for (var d = 0; d < 2; d++) {
            var v = parseVersionFromSkillMd(answers[2 * index + d].text);
            if (v) return v;
          }
          return "";
        }

        function compareVersions(a, b) {
          // returns -1 if a < b, 0 if equal, 1 if a > b
          if (!a && !b) return 0;
          if (!a) return -1;
          if (!b) return 1;
          var pa = a.split(".").map(Number);
          var pb = b.split(".").map(Number);
          for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
            var va = pa[i] || 0;
            var vb = pb[i] || 0;
            if (va < vb) return -1;
            if (va > vb) return 1;
          }
          return 0;
        }

        function finishOne() {
          pending--;
          if (pending === 0) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ results: results }));
          }
        }

        var checkAll = function (answers) {
          for (var si = 0; si < skills.length; si++) {
            (function (skill, index) {
              var installedVer = installedVersionIn(answers, index);
              var installed = !!installedVer;

              // Return cached result if fresh
              var cacheKey = skill.name + ":" + (installedVer || "");
              var cached = ctx._skillCheckCache[cacheKey];
              if (cached && (Date.now() - cached.ts) < SKILL_CHECK_TTL) {
                results.push(cached.result);
                finishOne();
                return;
              }

              // Convert GitHub repo URL to raw SKILL.md URL
              var rawUrl = "";
              var ghMatch = skill.url.match(/github\.com\/([^/]+)\/([^/]+)/);
              if (ghMatch) {
                rawUrl = "https://raw.githubusercontent.com/" + ghMatch[1] + "/" + ghMatch[2] + "/main/SKILL.md";
              }
              if (!rawUrl) {
                var r0 = { name: skill.name, installed: installed, installedVersion: installedVer, remoteVersion: "", status: installed ? "ok" : "missing" };
                ctx._skillCheckCache[cacheKey] = { ts: Date.now(), result: r0 };
                results.push(r0);
                finishOne();
                return;
              }
              // Fetch remote SKILL.md
              var https = require("https");
              https.get(rawUrl, function (resp) {
                  var data = "";
                resp.on("data", function (chunk) { data += chunk; });
                resp.on("end", function () {
                  try {
                    var remoteVer = parseVersionFromSkillMd(data);
                    var status = "ok";
                    if (!installed) {
                      status = "missing";
                    } else if (remoteVer && compareVersions(installedVer, remoteVer) < 0) {
                      status = "outdated";
                    }
                    var r1 = { name: skill.name, installed: installed, installedVersion: installedVer, remoteVersion: remoteVer, status: status };
                    ctx._skillCheckCache[cacheKey] = { ts: Date.now(), result: r1 };
                    results.push(r1);
                    finishOne();
                  } catch (e) {
                    console.error("[skill-check] " + skill.name + " version parse failed:", e.message || e);
                    results.push({ name: skill.name, installed: installed, installedVersion: installedVer, remoteVersion: "", status: installed ? "ok" : "error" });
                    finishOne();
                  }
                });
              }).on("error", function (err) {
                console.error("[skill-check] " + skill.name + " fetch error:", err.message || err);
                results.push({ name: skill.name, installed: installed, installedVersion: installedVer, remoteVersion: "", status: installed ? "ok" : "missing" });
                finishOne();
              });
            })(skills[si], si);
          }
        };
        if (!reader) return checkAll(personFiles.readNow(skillFiles));
        return personFiles.readAs(reader, "installed skills", skillFiles).then(checkAll);
      }).catch(function () {
        res.writeHead(400);
        res.end("Bad request");
      });
      return true;
    }

    // Git dirty check
    if (req.method === "GET" && urlPath === "/api/git-dirty") {
      var asker = osUsers ? osUserInfoOrRefuse(req, res, true) : { info: null };
      if (!asker) return true;
      try {
        var out = gitRead(asker.info, ["status", "--porcelain"], 5000);
        var lines = out.trim().split("\n").filter(function (line) {
          return line.trim().length > 0 && !line.startsWith("??");
        });
        var dirty = lines.length > 0;
        var files = lines.map(function (line) { return line.trim(); });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ dirty: dirty, files: files }));
      } catch (e) {
        gitFailed(res, e, { dirty: false });
      }
      return true;
    }

    // List branches for worktree modal
    if (req.method === "GET" && urlPath === "/api/branches") {
      var brAsker = osUsers ? osUserInfoOrRefuse(req, res, true) : { info: null };
      if (!brAsker) return true;
      try {
        var brRaw = gitRead(brAsker.info, ["branch", "-a", "--format=%(refname:short)"], 5000);
        var brList = brRaw.trim().split("\n").filter(Boolean);
        var defBr = "main";
        try {
          var hrRef = gitRead(brAsker.info, ["symbolic-ref", "refs/remotes/origin/HEAD", "--short"], 3000).trim();
          defBr = hrRef.replace(/^origin\//, "");
        } catch (e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ branches: brList, defaultBranch: defBr }));
      } catch (e) {
        gitFailed(res, e, { branches: ["main"], defaultBranch: "main" });
      }
      return true;
    }

    // MCP bridge endpoint: allows Codex's mcp-bridge-server.js to list/call
    // in-app and remote MCP tools via HTTP, for the session its credential
    // stands for. A login alone names no session and is not served.
    if (req.method === "POST" && urlPath === "/api/mcp-bridge") {
      var bridgeSession = req._clagenticBridgeSession;
      if (!bridgeSession) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end('{"error":"unauthenticated"}');
        return true;
      }
      parseJsonBody(req, bridgeGate(req, res)).then(function (body) {
        var action = body.action;
        var getMcpBridgeHandler = ctx.getMcpBridgeHandler;
        if (!getMcpBridgeHandler) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end('{"error":"MCP bridge not configured"}');
          return;
        }
        var handler = getMcpBridgeHandler(bridgeSession);
        if (!handler) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end('{"error":"MCP bridge handler unavailable"}');
          return;
        }

        if (action === "list_tools") {
          handler.listTools().then(function (tools) {
            var serverCounts = {};
            for (var ti = 0; ti < tools.length; ti++) {
              serverCounts[tools[ti].server] = (serverCounts[tools[ti].server] || 0) + 1;
            }
            console.log("[mcp-bridge-http] list_tools:", tools.length, "tools -", Object.keys(serverCounts).map(function(s) { return s + "(" + serverCounts[s] + ")"; }).join(", ") || "(none)");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ tools: tools }));
          }).catch(function (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message || "Failed to list tools" }));
          });
        } else if (action === "call_tool") {
          var server = body.server;
          var tool = body.tool;
          var args = body.args || {};
          console.log("[mcp-bridge-http] call_tool:", server + "/" + tool);
          handler.callTool(server, tool, args).then(function (result) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ result: result }));
          }).catch(function (err) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message || "Tool call failed" }));
          });
        } else {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Unknown action: ' + (action || '') + '"}');
        }
      }).catch(function () {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Invalid JSON body"}');
      });
      return true;
    }

    // Info endpoint
    if (req.method === "GET" && urlPath === "/info") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(JSON.stringify({ cwd: cwd, project: project, slug: slug }));
      return true;
    }

    return false; // not handled
  }

  return {
    handleHTTP: handleHTTP,
  };
}

module.exports = { attachHTTP: attachHTTP, parseJsonBody: parseJsonBody };

