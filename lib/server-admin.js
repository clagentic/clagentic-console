// Admin API endpoints (multi-user mode only)
// Extracted from server.js

var audit = require("./audit");
var requestBody = require("./request-body");
var signinPolicy = require("./external-signin/policy");
var { requestHost, HOST_REFUSED_MESSAGE } = require("./request-host");
var readJsonObjectBody = requestBody.readJsonObjectBody;
var respondPersistFailure = requestBody.respondPersistFailure;

function attachAdmin(ctx) {
  var users = ctx.users;
  var smtp = ctx.smtp;
  var getMultiUserFromReq = ctx.getMultiUserFromReq;
  var projects = ctx.projects;
  var osUsers = ctx.osUsers;
  var tlsOptions = ctx.tlsOptions;
  var portNum = ctx.portNum;
  var provisionLinuxUser = ctx.provisionLinuxUser;
  var onUserProvisioned = ctx.onUserProvisioned;
  var onUserDeleted = ctx.onUserDeleted;
  var revokeUserTokens = ctx.revokeUserTokens;
  var onSetProjectVisibility = ctx.onSetProjectVisibility;
  var onSetProjectAllowedUsers = ctx.onSetProjectAllowedUsers;
  var onGetProjectAccess = ctx.onGetProjectAccess;
  var onProjectOwnerChanged = ctx.onProjectOwnerChanged;
  var externalSignin = ctx.externalSignin;
  // Called after a change of somebody's rights has been saved.
  function rightsChanged() {
    if (ctx.onRightsChanged) ctx.onRightsChanged();
  }
  var isUserLockedOut = ctx.isUserLockedOut;
  var unlockUser = ctx.unlockUser;

  // Every route that would add a user or an invite stops here while external
  // sign-in is on, with the reason in the answer.
  var refuseUserCreation = signinPolicy.refuseUserCreation;

  // An invite is a link to this console, so it needs a host to name.
  function refuseHost(res, named) {
    if (!named || !named.refused) return false;
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: HOST_REFUSED_MESSAGE }));
    return true;
  }

  function handleRequest(req, res, fullUrl) {

    // --- Admin API endpoints (multi-user mode only) ---

    // List all users (admin only)
    if (req.method === "GET" && fullUrl === "/api/admin/users") {
      var mu = getMultiUserFromReq(req);
      if (!mu) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end('{"error":"Authentication required"}');
        return true;
      }
      // Admins get full user list; project owners get limited list (id, displayName, username)
      if (mu.role === "admin") {
        res.writeHead(200, { "Content-Type": "application/json" });
        var adminUsers = users.getAllUsers().map(function (u) {
          // The lockout is held by the auth module; only an admin sees it.
          return Object.assign({}, u, { locked: isUserLockedOut(u.username) });
        });
        res.end(JSON.stringify({ users: adminUsers }));
      } else {
        var allU = users.getAllUsers();
        var safeUsers = allU.map(function (u) {
          return { id: u.id, displayName: u.displayName, username: u.username };
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ users: safeUsers }));
      }
      return true;
    }

    // Remove user (admin only)
    if (req.method === "DELETE" && fullUrl.indexOf("/api/admin/users/") === 0) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var targetUserId = fullUrl.substring("/api/admin/users/".length);
      if (targetUserId === mu.id) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Cannot remove yourself"}');
        return true;
      }
      // Look up the user before deletion to get linuxUser for deactivation
      var targetUser = users.findUserById(targetUserId);
      var targetLinuxUser = targetUser ? targetUser.linuxUser : null;
      var result = users.removeUser(targetUserId);
      if (result.error) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error }));
        return true;
      }
      // Remove auth tokens for deleted user
      revokeUserTokens(targetUserId);
      if (ctx.onUserRemoved) ctx.onUserRemoved(targetUserId);
      // Before the account goes, so that what runs as it is ended first.
      rightsChanged();
      // Deactivate the Linux account if applicable
      if (onUserDeleted && targetLinuxUser) {
        onUserDeleted(targetUserId, targetLinuxUser);
      }
      audit.log("user.delete", {
        actorId: mu.id,
        actorName: mu.username,
        target: targetUserId,
        metadata: targetUser ? { username: targetUser.username, role: targetUser.role } : null,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return true;
    }

    // Create user (admin only) — generates a temporary PIN that must be changed on first login
    if (req.method === "POST" && fullUrl === "/api/admin/users") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      if (refuseUserCreation(res)) return true;
      readJsonObjectBody(req, res, function (data) {
        if (!data.username || typeof data.username !== "string" || data.username.trim().length < 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Username is required"}');
          return;
        }
        // A non-string name or email used to throw inside the combined try and
        // answer 400; it is still a client error, so it is checked up front.
        if ((data.displayName && typeof data.displayName !== "string") || (data.email && typeof data.email !== "string")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Invalid request"}');
          return;
        }
        var result;
        try {
          result = users.createUserByAdmin({
            username: data.username.trim(),
            displayName: data.displayName ? data.displayName.trim() : data.username.trim(),
            email: data.email ? data.email.trim() : null,
            role: data.role === "admin" ? "admin" : "user",
          });
          if (!result.error) {
            // Auto-provision Linux account if OS users mode is enabled
            if (osUsers && !result.user.linuxUser) {
              var provision = provisionLinuxUser(result.user.username);
              if (provision.ok) {
                users.updateLinuxUser(result.user.id, provision.linuxUser);
                if (onUserProvisioned) onUserProvisioned(result.user.id, provision.linuxUser);
              }
            }
            audit.log("user.create", {
              actorId: mu.id,
              actorName: mu.username,
              target: result.user.id,
              metadata: { username: result.user.username, role: result.user.role },
            });
          }
        } catch (e) {
          respondPersistFailure(res, "user", e);
          return;
        }
        if (result.error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          user: {
            id: result.user.id,
            username: result.user.username,
            displayName: result.user.displayName,
            role: result.user.role,
          },
          tempPin: result.tempPin,
        }));
      });
      return true;
    }

    // Reset user PIN (admin only) — generates a new temp PIN
    if (req.method === "POST" && fullUrl.match(/^\/api\/admin\/users\/[^/]+\/reset-pin$/)) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var urlParts = fullUrl.split("/");
      var targetUserId = urlParts[4]; // /api/admin/users/{userId}/reset-pin
      var targetUser = users.findUserById(targetUserId);
      if (!targetUser) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end('{"error":"User not found"}');
        return true;
      }
      var newPin = users.generatePin();
      var pinResult = users.updateUserPin(targetUserId, newPin);
      if (pinResult.error) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: pinResult.error }));
        return true;
      }
      // Mark as must change on next login
      var data = users.loadUsers();
      for (var i = 0; i < data.users.length; i++) {
        if (data.users[i].id === targetUserId) {
          data.users[i].mustChangePin = true;
          users.saveUsers(data);
          break;
        }
      }
      // An administrator resetting their own stays signed in where they are.
      if (ctx.endLogins) ctx.endLogins(targetUserId, targetUserId === mu.id ? ctx.sessionTokenOf(req) : null);
      audit.log("user.pin.reset", {
        actorId: mu.id,
        actorName: mu.username,
        target: targetUserId,
        metadata: { username: targetUser.username },
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tempPin: newPin }));
      return true;
    }

    // Unlock a username locked out by repeated wrong PINs (admin only)
    if (req.method === "POST" && fullUrl.match(/^\/api\/admin\/users\/[^/]+\/unlock$/)) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var targetUserId = fullUrl.split("/")[4]; // /api/admin/users/{userId}/unlock
      var targetUser = users.findUserById(targetUserId);
      if (!targetUser) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end('{"error":"User not found"}');
        return true;
      }
      unlockUser(targetUser.username);
      audit.log("user.unlock", {
        actorId: mu.id,
        actorName: mu.username,
        target: targetUserId,
        metadata: { username: targetUser.username },
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return true;
    }

    // Set Linux user mapping (admin only, OS-level multi-user)
    if (req.method === "PUT" && fullUrl.match(/^\/api\/admin\/users\/[^/]+\/linux-user$/)) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var urlParts = fullUrl.split("/");
      var targetUserId = urlParts[4]; // /api/admin/users/{userId}/linux-user
      readJsonObjectBody(req, res, function (parsed) {
        var result;
        try {
          result = users.updateLinuxUser(targetUserId, parsed.linuxUser || null);
        } catch (e) {
          respondPersistFailure(res, "linux user", e);
          return;
        }
        if (result.error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error }));
        } else {
          rightsChanged();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
        }
      });
      return true;
    }

    // Update user permissions (admin only)
    if (req.method === "PUT" && fullUrl.match(/^\/api\/admin\/users\/[^/]+\/permissions$/)) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var urlParts = fullUrl.split("/");
      var targetUserId = urlParts[4]; // /api/admin/users/{userId}/permissions
      readJsonObjectBody(req, res, function (parsed) {
        var result;
        try {
          result = users.updateUserPermissions(targetUserId, parsed.permissions || {});
        } catch (e) {
          respondPersistFailure(res, "permissions", e);
          return;
        }
        if (result.error) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error }));
        } else {
          rightsChanged();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, permissions: result.permissions }));
        }
      });
      return true;
    }

    // Create invite (admin only)
    if (req.method === "POST" && fullUrl === "/api/admin/invites") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      if (refuseUserCreation(res)) return true;
      var named = requestHost(req);
      if (refuseHost(res, named)) return true;
      var invite = users.createInvite(mu.id);
      var proto = tlsOptions ? "https" : "http";
      var host = named ? named.host : "localhost:" + portNum;
      var inviteUrl = proto + "://" + host + "/invite/" + invite.code;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, invite: invite, url: inviteUrl }));
      return true;
    }

    // List invites (admin only)
    if (req.method === "GET" && fullUrl === "/api/admin/invites") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ invites: users.getInvites() }));
      return true;
    }

    // Revoke invite (admin only)
    if (req.method === "DELETE" && fullUrl.indexOf("/api/admin/invites/") === 0) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var inviteCode = decodeURIComponent(fullUrl.replace("/api/admin/invites/", ""));
      if (!inviteCode) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Invite code is required"}');
        return true;
      }
      var result = users.revokeInvite(inviteCode);
      if (result.error) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: result.error }));
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return true;
    }

    // Send invite via email (admin only)
    if (req.method === "POST" && fullUrl === "/api/admin/invites/email") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      // Asked after the login: the mail settings are kept in the user file.
      if (!smtp.isSmtpConfigured()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"SMTP not configured"}');
        return true;
      }
      if (refuseUserCreation(res)) return true;
      var named = requestHost(req);
      if (refuseHost(res, named)) return true;
      readJsonObjectBody(req, res, function (data) {
        if (!data.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Valid email is required"}');
          return;
        }
        var invite;
        try {
          invite = users.createInvite(mu.id, data.email);
        } catch (e) {
          respondPersistFailure(res, "invite", e);
          return;
        }
        var proto = tlsOptions ? "https" : "http";
        var host = named ? named.host : "localhost:" + portNum;
        var inviteUrl = proto + "://" + host + "/invite/" + invite.code;
        smtp.sendInviteEmail(data.email, inviteUrl, mu.displayName || mu.username).then(function () {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, invite: invite, url: inviteUrl }));
        }).catch(function (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Failed to send email: " + (err.message || "unknown error") }));
        });
      });
      return true;
    }

    // Get external sign-in settings (admin only). The client secret is never
    // part of the answer, only whether one is set.
    if (req.method === "GET" && fullUrl === "/api/admin/external-signin" && externalSignin) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var signinView;
      try {
        signinView = externalSignin.getView();
      } catch (e) {
        respondPersistFailure(res, "external sign-in settings read", e);
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ externalSignin: signinView }));
      return true;
    }

    // Save external sign-in settings (admin only). Turning it on with more than
    // one user is refused and changes nothing.
    if (req.method === "PUT" && fullUrl === "/api/admin/external-signin" && externalSignin) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      readJsonObjectBody(req, res, function (data) {
        var outcome;
        try {
          outcome = externalSignin.update(data, mu);
        } catch (e) {
          respondPersistFailure(res, "external sign-in settings", e);
          return;
        }
        if (outcome.error) {
          res.writeHead(outcome.status || 400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: outcome.error }));
          return;
        }
        audit.log("settings.external_signin.update", {
          actorId: mu.id,
          actorName: mu.username,
          // Which settings were touched, never their values.
          metadata: {
            fieldsUpdated: ["enabled", "localFallback", "provider", "oidc"].filter(function (k) { return data[k] !== undefined; }),
            enabled: outcome.view.enabled,
          },
        });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, externalSignin: outcome.view }));
      });
      return true;
    }

    // Get SMTP config (admin only)
    if (req.method === "GET" && fullUrl === "/api/admin/smtp") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var cfg = smtp.getSmtpConfig();
      if (cfg) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ smtp: { host: cfg.host, port: cfg.port, secure: cfg.secure, user: cfg.user, pass: "••••••••", from: cfg.from, emailLoginEnabled: !!cfg.emailLoginEnabled } }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"smtp":null}');
      }
      return true;
    }

    // Save SMTP config (admin only)
    if (req.method === "POST" && fullUrl === "/api/admin/smtp") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      readJsonObjectBody(req, res, function (data) {
        // Allow clearing SMTP config by sending empty fields
        if (!data.host && !data.user && !data.pass && !data.from) {
          try {
            smtp.saveSmtpConfig(null);
            audit.log("settings.smtp.update", {
              actorId: mu.id,
              actorName: mu.username,
              metadata: { cleared: true },
            });
          } catch (e) {
            respondPersistFailure(res, "smtp config", e);
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
          return;
        }
        if (!data.host || !data.user || !data.pass || !data.from) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Host, user, password, and from address are required"}');
          return;
        }
        try {
          // If password is masked, keep existing
          var existingCfg = smtp.getSmtpConfig();
          var pass = data.pass;
          if (pass === "••••••••" && existingCfg) {
            pass = existingCfg.pass;
          }
          smtp.saveSmtpConfig({
            host: data.host,
            port: parseInt(data.port, 10) || 587,
            secure: !!data.secure,
            user: data.user,
            pass: pass,
            from: data.from,
            emailLoginEnabled: !!data.emailLoginEnabled,
          });
          audit.log("settings.smtp.update", {
            actorId: mu.id,
            actorName: mu.username,
            // Log field names only — never log host credentials, passwords, or secrets.
            metadata: { fieldsUpdated: ["host", "port", "secure", "user", "from", "emailLoginEnabled"] },
          });
        } catch (e) {
          respondPersistFailure(res, "smtp config", e);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
      return true;
    }

    // Test SMTP connection (admin only)
    if (req.method === "POST" && fullUrl === "/api/admin/smtp/test") {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      readJsonObjectBody(req, res, function (data) {
        // Use provided config or fall back to saved
        var existingCfg;
        try {
          existingCfg = smtp.getSmtpConfig();
        } catch (e) {
          respondPersistFailure(res, "smtp config read", e);
          return;
        }
        var pass = data.pass;
        if (pass === "••••••••" && existingCfg) {
          pass = existingCfg.pass;
        }
        var cfg = {
          host: data.host || (existingCfg && existingCfg.host),
          port: parseInt(data.port, 10) || (existingCfg && existingCfg.port) || 587,
          secure: data.secure !== undefined ? !!data.secure : (existingCfg && !!existingCfg.secure),
          user: data.user || (existingCfg && existingCfg.user),
          pass: pass || (existingCfg && existingCfg.pass),
          from: data.from || (existingCfg && existingCfg.from),
        };
        if (!cfg.host || !cfg.user || !cfg.pass || !cfg.from) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"SMTP configuration is incomplete"}');
          return;
        }
        var testTo = mu.email || cfg.from;
        // A failed test send is an external call, not persistence: it keeps its own answer.
        smtp.sendTestEmail(cfg, testTo).then(function (result) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, message: "Test email sent to " + testTo }));
        }).catch(function (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: err.message || "Connection failed" }));
        });
      });
      return true;
    }

    // --- Project access control (admin only, multi-user) ---

    // Set project visibility (admin only)
    if (req.method === "PUT" && /^\/api\/admin\/projects\/[a-z0-9_-]+\/visibility$/.test(fullUrl)) {
      var mu = getMultiUserFromReq(req);
      var _visSlug = fullUrl.split("/")[4];
      var _visAccess = onGetProjectAccess ? onGetProjectAccess(_visSlug) : null;
      var _isOwner = mu && _visAccess && _visAccess.ownerId && mu.id === _visAccess.ownerId;
      if (!mu || (mu.role !== "admin" && !_isOwner)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin or project owner access required"}');
        return true;
      }
      var projSlug = fullUrl.split("/")[4];
      if (projSlug.indexOf("--") !== -1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Worktree projects inherit parent visibility"}');
        return true;
      }
      readJsonObjectBody(req, res, function (data) {
        if (data.visibility !== "public" && data.visibility !== "private") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Visibility must be public or private"}');
          return;
        }
        if (!onSetProjectVisibility) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end('{"error":"Visibility handler not configured"}');
          return;
        }
        var result;
        try {
          result = onSetProjectVisibility(projSlug, data.visibility);
        } catch (e) {
          respondPersistFailure(res, "project visibility", e);
          return;
        }
        if (result && result.error) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error }));
          return;
        }
        rightsChanged();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
      return true;
    }

    // Set project owner (admin only)
    if (req.method === "PUT" && /^\/api\/admin\/projects\/[a-z0-9_-]+\/owner$/.test(fullUrl)) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var projSlug = fullUrl.split("/")[4];
      if (projSlug.indexOf("--") !== -1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Worktree projects inherit parent settings"}');
        return true;
      }
      readJsonObjectBody(req, res, function (data) {
        var targetCtx = projects.get(projSlug);
        if (!targetCtx) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end('{"error":"Project not found"}');
          return;
        }
        var ownerId = data.userId || null;
        try {
          targetCtx.setProjectOwner(ownerId);
          if (onProjectOwnerChanged) {
            onProjectOwnerChanged(projSlug, ownerId);
          }
          // Before the announcement, which the previous owner may not be sent.
          rightsChanged();
          // Broadcast to project clients
          var ownerName = null;
          if (ownerId) {
            var ownerUser = users.findUserById(ownerId);
            ownerName = ownerUser ? (ownerUser.displayName || ownerUser.username) : ownerId;
          }
          targetCtx.send({ type: "project_owner_changed", ownerId: ownerId, ownerName: ownerName });
        } catch (e) {
          respondPersistFailure(res, "project owner", e);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
      return true;
    }

    // Set project allowed users (admin only)
    if (req.method === "PUT" && /^\/api\/admin\/projects\/[a-z0-9_-]+\/users$/.test(fullUrl)) {
      var mu = getMultiUserFromReq(req);
      var _usrSlug = fullUrl.split("/")[4];
      var _usrAccess = onGetProjectAccess ? onGetProjectAccess(_usrSlug) : null;
      var _isOwnerU = mu && _usrAccess && _usrAccess.ownerId && mu.id === _usrAccess.ownerId;
      if (!mu || (mu.role !== "admin" && !_isOwnerU)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin or project owner access required"}');
        return true;
      }
      var projSlug = fullUrl.split("/")[4];
      if (projSlug.indexOf("--") !== -1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Worktree projects inherit parent settings"}');
        return true;
      }
      readJsonObjectBody(req, res, function (data) {
        if (!Array.isArray(data.allowedUsers)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"allowedUsers must be an array"}');
          return;
        }
        if (!onSetProjectAllowedUsers) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end('{"error":"AllowedUsers handler not configured"}');
          return;
        }
        var result;
        try {
          result = onSetProjectAllowedUsers(projSlug, data.allowedUsers);
        } catch (e) {
          respondPersistFailure(res, "project allowed users", e);
          return;
        }
        if (result && result.error) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.error }));
          return;
        }
        rightsChanged();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
      return true;
    }

    // Get project access info (admin or project owner)
    if (req.method === "GET" && /^\/api\/admin\/projects\/[a-z0-9_-]+\/access$/.test(fullUrl)) {
      var mu = getMultiUserFromReq(req);
      var _accSlug = fullUrl.split("/")[4];
      var _accAccess = onGetProjectAccess ? onGetProjectAccess(_accSlug) : null;
      var _isOwnerA = mu && _accAccess && _accAccess.ownerId && mu.id === _accAccess.ownerId;
      if (!mu || (mu.role !== "admin" && !_isOwnerA)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin or project owner access required"}');
        return true;
      }
      var projSlug = fullUrl.split("/")[4];
      if (!onGetProjectAccess) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end('{"error":"Access handler not configured"}');
        return true;
      }
      var access = onGetProjectAccess(projSlug);
      if (access && access.error) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: access.error }));
        return true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(access));
      return true;
    }

    // GET /api/admin/audit — tail the audit log (admin only, read-only)
    if (req.method === "GET" && fullUrl.indexOf("/api/admin/audit") === 0) {
      var mu = getMultiUserFromReq(req);
      if (!mu || mu.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end('{"error":"Admin access required"}');
        return true;
      }
      var auditPath = require("./audit").auditLogPath();
      var fs = require("fs");
      try {
        var raw = fs.readFileSync(auditPath, "utf8");
        var allLines = raw.split("\n").filter(function (l) { return l.trim().length > 0; });
        var N = 200;
        var tail = allLines.slice(-N);
        var entries = [];
        for (var li = 0; li < tail.length; li++) {
          try { entries.push(JSON.parse(tail[li])); } catch (_) {}
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ entries: entries, total_lines: allLines.length }));
      } catch (e) {
        if (e.code === "ENOENT") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"entries":[],"total_lines":0}');
        } else {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Failed to read audit log" }));
        }
      }
      return true;
    }

    return false;
  }

  return {
    handleRequest: handleRequest,
  };
}

module.exports = { attachAdmin: attachAdmin };
