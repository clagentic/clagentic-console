var crypto = require("crypto");
var fs = require("fs");
var path = require("path");
var { DEFAULT_AVATAR_COLOR } = require("./default-avatar-color");
var themeSeed = require("./theme-seed");
var { CONFIG_DIR } = require("./config");
var _isDevMode = require("./config").isDevMode;
var store = require("./store");
var audit = require("./audit");
var { resolveClientAddress } = require("./client-address");
var { readCappedBody } = require("./utils");
var { OPEN } = require("./request-body");
var { resolveEffectiveProtocol } = require("./effective-protocol");
var { createExternalSignin } = require("./external-signin");
var { attachExternalSignin } = require("./external-signin/routes");
var signinPolicy = require("./external-signin/policy");
var externalSigninPages = require("./external-signin/pages");

// Default token TTL: 30 days. Tokens issued before expiry support was added are
// treated as valid for one additional TTL cycle to avoid forced logouts on upgrade.
var TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// --- Cookie helpers ---

function parseCookies(req) {
  var cookies = {};
  var header = req.headers.cookie || "";
  header.split(";").forEach(function (part) {
    var pair = part.trim().split("=");
    if (pair.length === 2) cookies[pair[0]] = pair[1];
  });
  return cookies;
}

// --- PIN rate limiting ---

var PIN_MAX_ATTEMPTS = 5;
var PIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

function attachAuth(ctx) {
  var users = ctx.users;
  var smtp = ctx.smtp;
  var pages = ctx.pages;
  var tlsOptions = ctx.tlsOptions;
  var osUsers = ctx.osUsers;
  var provisionLinuxUser = ctx.provisionLinuxUser;
  var onUserProvisioned = ctx.onUserProvisioned;
  var trustedProxy = !!ctx.trustedProxy;

  // --- Multi-user auth tokens (persisted to disk) ---
  var TOKENS_NAME = _isDevMode ? "auth-tokens-dev.json" : "auth-tokens.json";
  var MULTI_USER_COOKIE = _isDevMode ? "relay_auth_user_dev" : "relay_auth_user";
  var multiUserTokens = {};

  function loadTokens() {
    // Synchronous at startup: read directly so the server is ready before accepting
    // connections. store.js is used for all subsequent writes.
    try {
      var raw = fs.readFileSync(path.join(CONFIG_DIR, TOKENS_NAME), "utf8");
      var data = JSON.parse(raw);
      if (data && typeof data === "object") {
        // Migration: tokens stored as plain userId strings (legacy format) or as
        // objects with {userId, issuedAt, expiresAt}. Upgrade legacy entries in
        // place so they are valid for one TTL cycle, then require the field.
        var now = Date.now();
        var migrated = false;
        for (var tok in data) {
          var entry = data[tok];
          if (typeof entry === "string") {
            data[tok] = { userId: entry, issuedAt: now, expiresAt: now + TOKEN_TTL_MS };
            migrated = true;
          } else if (entry && typeof entry === "object" && !entry.expiresAt) {
            entry.expiresAt = (entry.issuedAt || now) + TOKEN_TTL_MS;
            migrated = true;
          }
        }
        multiUserTokens = data;
        if (migrated) saveTokens();
      }
    } catch (e) {
      multiUserTokens = {};
    }
  }

  function saveTokens() {
    // Async atomic write through store.js (queued per file, 0o600).
    store.writeJson(TOKENS_NAME, multiUserTokens).catch(function (err) {
      process.stderr.write("[server-auth] saveTokens failed: " + (err && err.message ? err.message : err) + "\n");
    });
  }

  loadTokens();

  // Secure when the browser reached the console over TLS: the daemon
  // terminating TLS itself, or a trusted proxy that did and said so. The
  // request is optional so a caller with none keeps the daemon-TLS answer.
  function secureAttr(req) {
    var effective = resolveEffectiveProtocol({
      tlsOptions: tlsOptions,
      trustedProxy: trustedProxy,
      forwardedProtoHeader: req && req.headers ? req.headers["x-forwarded-proto"] : null,
    });
    return effective.protocol === "https" ? "; Secure" : "";
  }

  function createMultiUserSession(userId, req) {
    var token = users.generateUserAuthToken(userId);
    var now = Date.now();
    multiUserTokens[token] = { userId: userId, issuedAt: now, expiresAt: now + TOKEN_TTL_MS };
    saveTokens();
    var cookie = MULTI_USER_COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000" + secureAttr(req);
    return { token: token, cookie: cookie };
  }

  // --- A user file that cannot be read ---
  // A login that cannot be judged counts as nobody. loadUsers answers a missing
  // file with an empty list and throws only for one that is there and broken.
  var userFileUnreadable = false;
  var USER_FILE_MESSAGE = "The console cannot read its user file, so nobody can sign in. Ask the administrator to check it.";

  // What `read` answers, or undefined when the user file cannot be read. The
  // parser's message is left out of the log: it can quote the file.
  function fromUserFile(read) {
    try {
      var value = read();
      userFileUnreadable = false;
      return value;
    } catch (e) {
      if (!userFileUnreadable) {
        console.error("[server-auth] the user file cannot be read, so logins are refused (" + (e.code || e.name) + ")");
      }
      userFileUnreadable = true;
      return undefined;
    }
  }

  // Answers 503 and returns true when the user file cannot be read.
  function refuseUnreadableUsers(res) {
    if (fromUserFile(users.loadUsers) !== undefined) return false;
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: USER_FILE_MESSAGE }));
    return true;
  }

  function getMultiUserFromReq(req) {
    var cookies = parseCookies(req);
    var token = cookies[MULTI_USER_COOKIE];
    if (!token) return null;
    var entry = multiUserTokens[token];
    if (!entry) return null;
    var userId = typeof entry === "object" ? entry.userId : entry;
    if (!userId) return null;
    // Reject expired tokens
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      delete multiUserTokens[token];
      saveTokens();
      return null;
    }
    return fromUserFile(function () { return users.findUserById(userId); }) || null;
  }

  function isMultiUserAuthed(req) {
    return !!getMultiUserFromReq(req);
  }

  // --- WS upgrade ticket (lr-de5fcb) ---
  // The relay_auth_user session cookie is HttpOnly (unreadable by JS) and,
  // per MILLER's diagnosis (lr-de5fcb comment #1), a mobile browser does not
  // reliably attach a SameSite=Lax cookie to a script-initiated WebSocket
  // upgrade. A short-TTL, single-use ticket gives the client a non-cookie
  // credential it CAN read (returned as a JSON body from an authenticated
  // HTTP request, which mobile does attach the cookie to) and pass on the
  // upgrade via Sec-WebSocket-Protocol instead. The ticket is never the
  // session token itself — it is a fresh opaque value bound to a userId,
  // consumed on first use, so a leaked ticket has a small blast radius.
  var WS_TICKET_TTL_MS = 30 * 1000;
  var wsTickets = {}; // ticket -> { userId, expiresAt }

  function mintWsTicket(userId) {
    var ticket = crypto.randomBytes(24).toString("hex");
    wsTickets[ticket] = { userId: userId, expiresAt: Date.now() + WS_TICKET_TTL_MS };
    return ticket;
  }

  // Validates and consumes a ticket. Returns the bound user on success, or
  // null on missing/expired/already-used/unknown-user. Single-use: the
  // ticket is deleted on the first lookup that can be judged, so a second call
  // with the same ticket always returns null — this bounds replay even
  // within the TTL window, not just after it. While the user file cannot be
  // read nothing is judged and the ticket is kept.
  function consumeWsTicket(ticket) {
    if (!ticket) return null;
    var entry = wsTickets[ticket];
    if (!entry) return null;
    var expired = Date.now() > entry.expiresAt;
    var user = expired ? null : fromUserFile(function () { return users.findUserById(entry.userId); });
    if (user !== undefined) delete wsTickets[ticket];
    return user || null;
  }

  // Periodic sweep so an unused, expired ticket doesn't linger in memory
  // forever for a client that fetched one and never opened the socket.
  var wsTicketSweepInterval = setInterval(function () {
    var now = Date.now();
    for (var t in wsTickets) {
      if (wsTickets[t].expiresAt < now) delete wsTickets[t];
    }
  }, WS_TICKET_TTL_MS);
  if (wsTicketSweepInterval.unref) wsTicketSweepInterval.unref();

  // The login token a request carries, or null.
  function sessionTokenOf(req) {
    return parseCookies(req)[MULTI_USER_COOKIE] || null;
  }

  // Ends every login of a person, the one named by keepToken excepted, and the
  // connection tickets they have not used.
  function revokeUserTokens(userId, keepToken) {
    for (var ticket in wsTickets) {
      if (wsTickets[ticket].userId === userId) delete wsTickets[ticket];
    }
    var changed = false;
    for (var token in multiUserTokens) {
      var entry = multiUserTokens[token];
      var entryUserId = typeof entry === "object" ? entry.userId : entry;
      if (entryUserId === userId && token !== keepToken) {
        delete multiUserTokens[token];
        changed = true;
      }
    }
    if (changed) {
      saveTokens();
      audit.log("auth.token.revoke_all", {
        actorId: "system",
        target: userId,
      });
    }
  }

  // --- PIN rate limiting (per-instance state) ---
  var pinAttempts = {};

  // Per-username failure tracking with progressive backoff.
  // Backoff thresholds (cumulative failures): 1s, 5s, 30s, 5min, permanent lockout.
  var PIN_USER_BACKOFF_MS = [1000, 5000, 30000, 5 * 60 * 1000];
  var PIN_USER_PERMANENT_THRESHOLD = PIN_USER_BACKOFF_MS.length + 1;
  // No prototype: a username such as "constructor" must not find an inherited
  // property where its failure counter should be.
  var pinAttemptsUser = Object.create(null);
  var lockedUsers = new Set();

  // Usernames match case-insensitively at sign-in (users-auth.js
  // authenticateUser), so the counters and the locked set are keyed the same way:
  // failures typed as ALICE and alice are one account, and one unlock clears it.
  // A name that is not a non-empty string has no key and is never counted.
  function userKey(username) {
    return typeof username === "string" && username ? username.toLowerCase() : null;
  }

  function isUserLockedOut(username) {
    var key = userKey(username);
    return key !== null && lockedUsers.has(key);
  }

  function unlockUser(username) {
    var key = userKey(username);
    if (key === null) return;
    lockedUsers.delete(key);
    delete pinAttemptsUser[key];
  }

  function getUserBackoffMs(username) {
    var entry = pinAttemptsUser[userKey(username)];
    if (!entry) return 0;
    var idx = Math.min(entry.count - 1, PIN_USER_BACKOFF_MS.length - 1);
    return idx >= 0 ? PIN_USER_BACKOFF_MS[idx] : 0;
  }

  function checkPinRateLimit(ip) {
    var entry = pinAttempts[ip];
    if (!entry) return null;
    if (entry.count >= PIN_MAX_ATTEMPTS) {
      var elapsed = Date.now() - entry.lastAttempt;
      if (elapsed < PIN_LOCKOUT_MS) {
        return Math.ceil((PIN_LOCKOUT_MS - elapsed) / 1000);
      }
      delete pinAttempts[ip];
    }
    return null;
  }

  // Answers 429 and returns true when the address is over its limit; the same
  // answer /auth/login gives, for routes that read no username.
  function refuseRateLimited(res, ip) {
    var remaining = checkPinRateLimit(ip);
    if (remaining === null) return false;
    res.writeHead(429, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, locked: true, retryAfter: remaining }));
    return true;
  }

  // Check both IP and username lockouts. Returns seconds to wait, or null if clear.
  function checkPinRateLimitWithUser(ip, username) {
    var ipResult = checkPinRateLimit(ip);
    if (ipResult !== null) return ipResult;
    var key = userKey(username);
    if (key !== null && isUserLockedOut(key)) {
      // Permanent lockout — signal with a sentinel value (an admin must unlock)
      return -1;
    }
    if (key !== null) {
      var entry = pinAttemptsUser[key];
      if (entry && entry.count > 0) {
        var backoff = getUserBackoffMs(key);
        if (backoff > 0) {
          var elapsed = Date.now() - entry.lastAttempt;
          if (elapsed < backoff) return Math.ceil((backoff - elapsed) / 1000);
        }
      }
    }
    return null;
  }

  function recordPinFailure(ip) {
    if (!pinAttempts[ip]) pinAttempts[ip] = { count: 0, lastAttempt: 0 };
    pinAttempts[ip].count++;
    pinAttempts[ip].lastAttempt = Date.now();
  }

  function recordPinFailureWithUser(ip, username) {
    recordPinFailure(ip);
    var key = userKey(username);
    if (key !== null) {
      if (!pinAttemptsUser[key]) pinAttemptsUser[key] = { count: 0, lastAttempt: 0 };
      pinAttemptsUser[key].count++;
      pinAttemptsUser[key].lastAttempt = Date.now();
      if (pinAttemptsUser[key].count >= PIN_USER_PERMANENT_THRESHOLD) {
        lockedUsers.add(key);
      }
    }
  }

  function clearPinFailures(ip) {
    delete pinAttempts[ip];
  }

  function clearPinFailuresWithUser(ip, username) {
    clearPinFailures(ip);
    var key = userKey(username);
    if (key !== null) delete pinAttemptsUser[key];
  }

  // --- Admin password recovery (in-memory, one-time) ---
  var recovery = null;

  function setRecovery(urlPath, password) {
    recovery = { urlPath: urlPath, password: password };
  }

  function clearRecovery() {
    recovery = null;
  }

  function recoveryPageHtml() {
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>Admin Password Recovery</title>'
      + '<style>'
      + themeSeed.systemVarsCss()
      + '*{margin:0;padding:0;box-sizing:border-box}'
      + 'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text-secondary);display:flex;align-items:center;justify-content:center;min-height:100vh}'
      + '.card{background:var(--bg-alt);border:1px solid var(--border);border-radius:12px;padding:32px;width:100%;max-width:380px}'
      + 'h1{font-size:18px;font-weight:600;margin-bottom:4px}'
      + '.sub{font-size:13px;color:var(--text-muted);margin-bottom:24px}'
      + 'label{display:block;font-size:13px;color:var(--text-muted);margin-bottom:6px}'
      + 'input{width:100%;padding:10px 12px;background:var(--input-bg);border:1px solid var(--border-strong);border-radius:8px;color:var(--text);font-size:14px;outline:none;margin-bottom:16px}'
      + 'input:focus{border-color:var(--accent)}'
      + 'button{width:100%;padding:10px;background:var(--accent);color:var(--on-accent);border:none;border-radius:8px;font-size:14px;font-weight:500;cursor:pointer}'
      + 'button:hover{background:var(--accent-hover)}'
      + 'button:disabled{opacity:.5;cursor:not-allowed}'
      + '.error{color:var(--error);font-size:13px;margin-bottom:12px;display:none}'
      + '.success{text-align:center;color:var(--success);font-size:15px}'
      + '.hidden{display:none}'
      + '</style></head><body>'
      + '<div class="card">'
      + '<div id="step-verify">'
      + '<h1>Admin Recovery</h1>'
      + '<p class="sub">Enter the recovery password shown in your terminal.</p>'
      + '<div id="err-verify" class="error"></div>'
      + '<label for="recovery-pw">Recovery password</label>'
      + '<input id="recovery-pw" type="text" autocomplete="off" spellcheck="false" autofocus>'
      + '<button id="btn-verify">Verify</button>'
      + '</div>'
      + '<div id="step-reset" class="hidden">'
      + '<h1>Reset Admin PIN</h1>'
      + '<p class="sub">Enter a new 6-digit PIN for the admin account.</p>'
      + '<div id="err-reset" class="error"></div>'
      + '<label for="new-pin">New PIN</label>'
      + '<input id="new-pin" type="password" maxlength="6" pattern="\\d{6}" inputmode="numeric" placeholder="6 digits">'
      + '<label for="confirm-pin">Confirm PIN</label>'
      + '<input id="confirm-pin" type="password" maxlength="6" pattern="\\d{6}" inputmode="numeric" placeholder="6 digits">'
      + '<button id="btn-reset">Reset PIN</button>'
      + '</div>'
      + '<div id="step-done" class="hidden">'
      + '<p class="success">PIN has been reset successfully. You can now log in with your new PIN.</p>'
      + '</div>'
      + '</div>'
      + '<script>'
      + 'var pw="";\n'
      + 'document.getElementById("btn-verify").onclick=function(){\n'
      + '  var el=document.getElementById("recovery-pw");\n'
      + '  pw=el.value.trim();\n'
      + '  if(!pw)return;\n'
      + '  this.disabled=true;\n'
      + '  fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({step:"verify",password:pw})})\n'
      + '  .then(function(r){return r.json()}).then(function(d){\n'
      + '    if(d.ok){document.getElementById("step-verify").classList.add("hidden");document.getElementById("step-reset").classList.remove("hidden");document.getElementById("new-pin").focus()}\n'
      + '    else{var e=document.getElementById("err-verify");e.textContent=d.error||"Invalid password";e.style.display="block";document.getElementById("btn-verify").disabled=false}\n'
      + '  }).catch(function(){document.getElementById("btn-verify").disabled=false})\n'
      + '};\n'
      + 'document.getElementById("recovery-pw").addEventListener("keydown",function(e){if(e.key==="Enter")document.getElementById("btn-verify").click()});\n'
      + 'document.getElementById("btn-reset").onclick=function(){\n'
      + '  var pin=document.getElementById("new-pin").value;\n'
      + '  var confirm=document.getElementById("confirm-pin").value;\n'
      + '  var errEl=document.getElementById("err-reset");\n'
      + '  if(!/^\\d{6}$/.test(pin)){errEl.textContent="PIN must be exactly 6 digits";errEl.style.display="block";return}\n'
      + '  if(pin!==confirm){errEl.textContent="PINs do not match";errEl.style.display="block";return}\n'
      + '  this.disabled=true;errEl.style.display="none";\n'
      + '  fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({step:"reset",password:pw,pin:pin})})\n'
      + '  .then(function(r){return r.json()}).then(function(d){\n'
      + '    if(d.ok){document.getElementById("step-reset").classList.add("hidden");document.getElementById("step-done").classList.remove("hidden")}\n'
      + '    else{errEl.textContent=d.error||"Failed";errEl.style.display="block";document.getElementById("btn-reset").disabled=false}\n'
      + '  }).catch(function(){document.getElementById("btn-reset").disabled=false})\n'
      + '};\n'
      + 'document.getElementById("confirm-pin").addEventListener("keydown",function(e){if(e.key==="Enter")document.getElementById("btn-reset").click()});\n'
      + '</script></body></html>';
  }

  // --- Auth page selection ---
  var adminSetupPage = pages.adminSetupPageHtml();
  var loginPage = pages.multiUserLoginPageHtml();
  var smtpLoginPage = pages.smtpLoginPageHtml();

  var unreadablePage = externalSigninPages.messagePageHtml(USER_FILE_MESSAGE, false);

  function getLocalAuthPage() {
    return fromUserFile(function () {
      if (!users.hasAdmin()) return adminSetupPage;
      return smtp.isEmailLoginEnabled() ? smtpLoginPage : loginPage;
    }) || unreadablePage;
  }

  function isRequestAuthed(req) {
    return isMultiUserAuthed(req);
  }

  // --- External sign-in ---
  // One object per server; a caller that builds the auth module alone gets its
  // own, which reads the same settings file and is off unless that file says on.
  var externalSignin = ctx.externalSignin || createExternalSignin({ users: users });
  var externalRoutes = attachExternalSignin({
    externalSignin: externalSignin,
    createMultiUserSession: createMultiUserSession,
    secureAttr: secureAttr,
    isAuthed: isRequestAuthed,
    parseCookies: parseCookies,
    getLocalAuthPage: getLocalAuthPage,
    tlsOptions: tlsOptions,
    trustedProxy: trustedProxy,
  });
  var externalLoginPage = externalRoutes.signinPageHtml();

  var noSettingsPage = externalSigninPages.messagePageHtml("Sign-in is not available because its settings cannot be read. The administrator finds the reason in the log of the console.", false);
  var settingsUnreadable = false;

  function getAuthPage() {
    var hasAdmin = fromUserFile(users.hasAdmin);
    if (hasAdmin === undefined) return unreadablePage;
    try {
      var external = hasAdmin && externalSignin.isEnabled();
      settingsUnreadable = false;
    } catch (e) {
      if (!settingsUnreadable) console.error("[server-auth] external-signin.json cannot be read, so nobody can sign in (" + (e.code || e.name) + ")");
      settingsUnreadable = true;
      return noSettingsPage;
    }
    return external ? externalLoginPage : getLocalAuthPage();
  }

  // Refused before the body is read while external sign-in is on, so the
  // stated reason comes back whatever was sent.
  var refuseLocalSignIn = signinPolicy.refuseLocalSignIn;
  var refuseUserCreation = signinPolicy.refuseUserCreation;

  // The gate of the local sign-in routes: nobody has a login yet, but sign-in
  // itself can be turned off, and the user file unreadable, while a body arrives.
  function localSignInGate(res) {
    return function () {
      return !(refuseLocalSignIn(res) || refuseUnreadableUsers(res));
    };
  }

  // --- Route handler ---

  function handleRequest(req, res, fullUrl) {
    // Admin password recovery
    if (recovery && fullUrl === "/recover/" + recovery.urlPath) {
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(recoveryPageHtml());
        return true;
      }
      if (req.method === "POST") {
        var ip = resolveClientAddress(req, trustedProxy).address;
        var remaining = checkPinRateLimit(ip);
        if (remaining !== null) {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, locked: true, retryAfter: remaining }));
          return true;
        }
        readCappedBody(req, OPEN).then(function (body) {
          try {
            var data = JSON.parse(body);
            if (data.step === "verify") {
              if (!data.password || data.password !== recovery.password) {
                recordPinFailure(ip);
                res.writeHead(401, { "Content-Type": "application/json" });
                res.end('{"error":"Invalid recovery password"}');
                return;
              }
              clearPinFailures(ip);
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end('{"ok":true}');
            } else if (data.step === "reset") {
              if (!data.password || data.password !== recovery.password) {
                res.writeHead(401, { "Content-Type": "application/json" });
                res.end('{"error":"Invalid recovery password"}');
                return;
              }
              if (!data.pin || !/^\d{6}$/.test(data.pin)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end('{"error":"PIN must be exactly 6 digits"}');
                return;
              }
              var admin = users.findAdmin();
              if (!admin) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end('{"error":"No admin account found"}');
                return;
              }
              users.updateUserPin(admin.id, data.pin);
              if (ctx.onLoginsReplaced) ctx.onLoginsReplaced(admin.id, null);
              // The sole admin may be the locked-out account; the host-side
              // recovery is the way back in, so it ends the lockout too.
              unlockUser(admin.username);
              recovery = null;
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end('{"ok":true}');
            } else {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end('{"error":"Invalid step"}');
            }
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end('{"error":"Invalid request"}');
          }
        }).catch(function () {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end('{"error":"Request body too large"}');
        });
        return true;
      }
    }

    // External sign-in routes (status, start, callback, local page)
    if (externalRoutes.handleRequest(req, res, fullUrl)) return true;

    // Admin setup (first-time multi-user setup)
    if (req.method === "POST" && fullUrl === "/auth/setup") {
      if (refuseUserCreation(res) || refuseUnreadableUsers(res)) return true;
      if (users.hasAdmin()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"Admin already exists"}');
        return true;
      }
      var setupIp = resolveClientAddress(req, trustedProxy).address;
      if (refuseRateLimited(res, setupIp)) return true;
      readCappedBody(req, OPEN).then(function (body) {
        try {
          var data = JSON.parse(body);
          if (!users.validateSetupCode(data.setupCode)) {
            recordPinFailure(setupIp);
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end('{"error":"Invalid setup code"}');
            return;
          }
          if (!data.username || data.username.trim().length < 1 || data.username.length > 100) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end('{"error":"Username is required"}');
            return;
          }
          if (!data.pin || !/^\d{6}$/.test(data.pin)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end('{"error":"PIN must be exactly 6 digits"}');
            return;
          }
          // Migrate existing profile.json to admin profile
          var adminProfile = undefined;
          try {
            var existingProfile = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "profile.json"), "utf8"));
            adminProfile = {
              name: data.displayName || data.username,
              lang: existingProfile.lang || "en-US",
              avatarColor: existingProfile.avatarColor || DEFAULT_AVATAR_COLOR,
              avatarStyle: existingProfile.avatarStyle || "thumbs",
              avatarSeed: existingProfile.avatarSeed || crypto.randomBytes(4).toString("hex"),
            };
          } catch (e) {}
          var result = users.createAdmin({
            username: data.username.trim(),
            displayName: data.displayName || data.username.trim(),
            pin: data.pin,
            profile: adminProfile,
          });
          if (result.error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: result.error }));
            return;
          }
          // Auto-provision Linux account if OS users mode is enabled
          if (osUsers && !result.user.linuxUser) {
            var provision = provisionLinuxUser(result.user.username);
            if (provision.ok) {
              users.updateLinuxUser(result.user.id, provision.linuxUser);
              if (onUserProvisioned) onUserProvisioned(result.user.id, provision.linuxUser);
            }
          }
          users.clearSetupCode();
          clearPinFailures(setupIp);
          var session = createMultiUserSession(result.user.id, req);
          res.writeHead(200, {
            "Set-Cookie": session.cookie,
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify({ ok: true, user: { id: result.user.id, username: result.user.username, role: result.user.role } }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Invalid request"}');
        }
      }).catch(function () {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end('{"error":"Request body too large"}');
      });
      return true;
    }

    // Multi-user login
    if (req.method === "POST" && fullUrl === "/auth/login") {
      var gate = localSignInGate(res);
      if (!gate()) return true;
      var ip = resolveClientAddress(req, trustedProxy).address;
      // IP-only pre-check (username not yet known — body not read)
      var remaining = checkPinRateLimit(ip);
      if (remaining !== null) {
        audit.log("auth.lockout", {
          metadata: { ip: ip, retryAfterSeconds: remaining },
        });
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, locked: true, retryAfter: remaining }));
        return true;
      }
      readCappedBody(req, gate).then(function (body) {
        try {
          var data = JSON.parse(body);
          var username = data.username || null;
          // Per-username lockout check (after body is available)
          var userRemaining = checkPinRateLimitWithUser(ip, username);
          if (userRemaining !== null) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, locked: true, retryAfter: userRemaining }));
            return;
          }
          var user = users.authenticateUser(username, data.pin);
          if (!user) {
            recordPinFailureWithUser(ip, username);
            var attemptsLeft = PIN_MAX_ATTEMPTS - (pinAttempts[ip] ? pinAttempts[ip].count : 0);
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid username or PIN", attemptsLeft: Math.max(attemptsLeft, 0) }));
            return;
          }
          clearPinFailuresWithUser(ip, user.username);
          var session = createMultiUserSession(user.id, req);
          var loginResp = { ok: true, user: { id: user.id, username: user.username, role: user.role } };
          if (user.mustChangePin) loginResp.mustChangePin = true;
          res.writeHead(200, {
            "Set-Cookie": session.cookie,
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify(loginResp));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Invalid request"}');
        }
      }).catch(function () {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end('{"error":"Request body too large"}');
      });
      return true;
    }

    // Request OTP code (SMTP login)
    if (req.method === "POST" && fullUrl === "/auth/request-otp") {
      var gate = localSignInGate(res);
      if (!gate()) return true;
      if (!smtp.isEmailLoginEnabled()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"OTP login not available"}');
        return true;
      }
      var ip = resolveClientAddress(req, trustedProxy).address;
      var remaining = checkPinRateLimit(ip);
      if (remaining !== null) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, locked: true, retryAfter: remaining }));
        return true;
      }
      readCappedBody(req, gate).then(function (body) {
        try {
          var data = JSON.parse(body);
          if (!data.email) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end('{"error":"Email is required"}');
            return;
          }
          var user = users.findUserByEmail(data.email);
          if (!user) {
            // Don't reveal whether user exists
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end('{"ok":true}');
            return;
          }
          var result = smtp.requestOtp(data.email);
          if (result.error) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: result.error }));
            return;
          }
          smtp.sendOtpEmail(data.email, result.code).then(function () {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end('{"ok":true}');
          }).catch(function () {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end('{"error":"Failed to send email"}');
          });
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Invalid request"}');
        }
      }).catch(function () {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end('{"error":"Request body too large"}');
      });
      return true;
    }

    // Verify OTP code (SMTP login)
    if (req.method === "POST" && fullUrl === "/auth/verify-otp") {
      var gate = localSignInGate(res);
      if (!gate()) return true;
      if (!smtp.isEmailLoginEnabled()) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end('{"error":"OTP login not available"}');
        return true;
      }
      var ip = resolveClientAddress(req, trustedProxy).address;
      var remaining = checkPinRateLimit(ip);
      if (remaining !== null) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, locked: true, retryAfter: remaining }));
        return true;
      }
      readCappedBody(req, gate).then(function (body) {
        try {
          var data = JSON.parse(body);
          if (!data.email || !data.code) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end('{"error":"Email and code are required"}');
            return;
          }
          var otpResult = smtp.verifyOtp(data.email, data.code);
          if (!otpResult.valid) {
            recordPinFailure(ip);
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: otpResult.error, attemptsLeft: otpResult.attemptsLeft }));
            return;
          }
          var user = users.findUserByEmail(data.email);
          if (!user) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end('{"ok":false,"error":"Account not found"}');
            return;
          }
          clearPinFailures(ip);
          var session = createMultiUserSession(user.id, req);
          res.writeHead(200, {
            "Set-Cookie": session.cookie,
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify({ ok: true, user: { id: user.id, username: user.username, role: user.role } }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Invalid request"}');
        }
      }).catch(function () {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end('{"error":"Request body too large"}');
      });
      return true;
    }

    // Invite registration
    if (req.method === "POST" && fullUrl === "/auth/register") {
      if (refuseUserCreation(res) || refuseUnreadableUsers(res)) return true;
      var registerIp = resolveClientAddress(req, trustedProxy).address;
      if (refuseRateLimited(res, registerIp)) return true;
      readCappedBody(req, OPEN).then(function (body) {
        try {
          var data = JSON.parse(body);
          var validation = fromUserFile(function () { return users.validateInvite(data.inviteCode); });
          if (!validation) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: USER_FILE_MESSAGE }));
            return;
          }
          if (!validation.valid) {
            recordPinFailure(registerIp);
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: validation.error }));
            return;
          }
          if (!data.username || data.username.trim().length < 1 || data.username.length > 100) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end('{"error":"Username is required"}');
            return;
          }
          var result;
          if (smtp.isEmailLoginEnabled() && !data.pin) {
            // SMTP mode: username + email required, no PIN
            if (!data.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end('{"error":"A valid email address is required"}');
              return;
            }
            result = users.createUserWithoutPin({
              username: data.username.trim(),
              email: data.email,
              displayName: data.displayName || data.username.trim(),
              role: "user",
            });
          } else {
            // PIN mode: username + PIN, no email required
            if (!data.pin || !/^\d{6}$/.test(data.pin)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end('{"error":"PIN must be exactly 6 digits"}');
              return;
            }
            result = users.createUser({
              username: data.username.trim(),
              email: data.email || null,
              displayName: data.displayName || data.username.trim(),
              pin: data.pin,
              role: "user",
            });
          }
          if (result.error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: result.error }));
            return;
          }
          // Auto-provision Linux account if OS users mode is enabled
          if (osUsers && !result.user.linuxUser) {
            var provision = provisionLinuxUser(result.user.username);
            if (provision.ok) {
              users.updateLinuxUser(result.user.id, provision.linuxUser);
              if (onUserProvisioned) onUserProvisioned(result.user.id, provision.linuxUser);
            }
          }
          users.markInviteUsed(data.inviteCode);
          clearPinFailures(registerIp);
          var session = createMultiUserSession(result.user.id, req);
          res.writeHead(200, {
            "Set-Cookie": session.cookie,
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify({ ok: true, user: { id: result.user.id, username: result.user.username, role: result.user.role } }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end('{"error":"Invalid request"}');
        }
      }).catch(function () {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end('{"error":"Request body too large"}');
      });
      return true;
    }

    // Logout
    if (req.method === "POST" && fullUrl === "/auth/logout") {
      var cookies = parseCookies(req);
      var token = cookies[MULTI_USER_COOKIE];
      if (token && multiUserTokens[token]) {
        delete multiUserTokens[token];
        saveTokens();
      }
      res.writeHead(200, {
        "Set-Cookie": MULTI_USER_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" + secureAttr(req),
        "Content-Type": "application/json",
      });
      res.end('{"ok":true}');
      return true;
    }

    // Invite page (magic link)
    if (req.method === "GET" && fullUrl.indexOf("/invite/") === 0) {
      var inviteCode = fullUrl.substring("/invite/".length);
      var validation = fromUserFile(function () { return users.validateInvite(inviteCode); });
      var emailLogin = fromUserFile(smtp.isEmailLoginEnabled);
      if (!validation || emailLogin === undefined) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(unreadablePage);
        return true;
      }
      if (!validation.valid) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end('<!DOCTYPE html><html><head><title>Clagentic: Console</title>' +
          '<style>' + themeSeed.systemVarsCss() + 'body{background:var(--bg);color:var(--text);font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}' +
          '.c{text-align:center;max-width:360px;padding:20px}h1{color:var(--accent);margin-bottom:16px}p{color:var(--text-muted)}</style></head>' +
          '<body><div class="c"><h1>Clagentic: Console</h1><p>' + (validation.error === "Invite expired" ? "This invite link has expired." : validation.error === "Invite already used" ? "This invite link has already been used." : validation.error === "Invite not found" ? "Invalid invite link." : validation.error) + '</p></div></body></html>');
        return true;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(emailLogin ? pages.smtpInvitePageHtml(inviteCode) : pages.invitePageHtml(inviteCode));
      return true;
    }

    return false;
  }

  return {
    handleRequest: handleRequest,
    getMultiUserFromReq: getMultiUserFromReq,
    fromUserFile: fromUserFile,
    isRequestAuthed: isRequestAuthed,
    parseCookies: parseCookies,
    revokeUserTokens: revokeUserTokens,
    sessionTokenOf: sessionTokenOf,
    setRecovery: setRecovery,
    clearRecovery: clearRecovery,
    getAuthPage: getAuthPage,
    createMultiUserSession: createMultiUserSession,
    isUserLockedOut: isUserLockedOut,
    unlockUser: unlockUser,
    mintWsTicket: mintWsTicket,
    consumeWsTicket: consumeWsTicket,
  };
}

module.exports = { attachAuth: attachAuth };
