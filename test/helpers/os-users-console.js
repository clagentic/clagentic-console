"use strict";
// A console of its own for rows that drive a real daemon: its folders, its
// people, its projects and its daemon. `SANDBOX` is the test's own folder.

var assert = require("node:assert/strict");
var childProcess = require("child_process");
var crypto = require("crypto");
var fs = require("fs");
var path = require("path");
var WebSocket = require("ws");
var daemonReady = require("./daemon-readiness");
var { writeMarker } = require("../../lib/console-home-migrate");

var PIN = "135790";

module.exports = function (SANDBOX) {
  function folder(parts, mode) {
    var dir = path.join.apply(path, [SANDBOX].concat(parts));
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, mode === undefined ? 0o755 : mode);
    return dir;
  }

  function script(file, body) {
    fs.writeFileSync(file, "#!/bin/sh\n" + body, { mode: 0o755 });
    fs.chmodSync(file, 0o755);
  }

  function pinHash(pin) {
    var salt = crypto.randomBytes(16).toString("hex");
    return "scrypt:" + salt + ":" + crypto.scryptSync(pin, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
  }

  function person(id, role, linuxUser) {
    return { id: id, username: id, displayName: id, role: role, linuxUser: linuxUser, pinHash: pinHash(PIN), createdAt: 1, permissions: { projectSettings: true, createProject: true } };
  }

  function until(what, predicate) {
    return new Promise(function (resolve, reject) {
      var end = Date.now() + 15000;
      (function poll() {
        var got = predicate();
        if (got) return resolve(got);
        if (Date.now() > end) return reject(new Error("never happened: " + what));
        setTimeout(poll, 50);
      })();
    });
  }

  // A console of its own. `o.people` are its users, `o.projects` its projects,
  // each in the owner's home and given to `o.owner` ({ uid, gid }),
  // `o.standIns(home)` returns the folder put first on the daemon's PATH, and
  // `o.settings` are added to the daemon's.
  async function startConsole(name, o) {
    folder([name]);
    var home = folder([name, "owner-home"]);
    var made = folder([name, "projects"], 0o755);
    function give(target) { childProcess.execFileSync("chown", ["-R", o.owner.uid + ":" + o.owner.gid, target]); }
    give(home);
    var bin = o.standIns(home);
    var consoleHome = folder([name, "console-home"]);
    var data = folder([name, "console-home", "console"], 0o700);
    folder([name, "console-home", "lite"]);
    writeMarker(data);
    fs.writeFileSync(path.join(data, "users.json"), JSON.stringify({ multiUser: true, users: o.people, invites: [], smtp: null }), { mode: 0o600 });

    var entries = o.projects.map(function (p) {
      var dir = folder([name, "owner-home", p.slug]);
      childProcess.execFileSync("git", ["init", "-q", dir]);
      if (p.wait) fs.writeFileSync(path.join(dir, ".wait"), "");
      give(dir);
      if (p.before) p.before(dir);
      var entry = { path: dir, slug: p.slug, addedAt: 1 };
      // null: stored without a visibility.
      if (p.visibility !== null) entry.visibility = p.visibility || "private";
      if (p.ownerId !== null) entry.ownerId = p.ownerId || "own";
      if (p.allowedUsers) entry.allowedUsers = p.allowedUsers;
      return entry;
    });

    var env = Object.assign({}, process.env, {
      CLAGENTIC_CONSOLE_HOME: consoleHome,
      CLAGENTIC_CONSOLE_CONFIG: path.join(data, "daemon.json"),
      CLAGENTIC_CONSOLE_TEST_PROJECTS: made,
      HOME: consoleHome,
      USERPROFILE: consoleHome,
      PATH: bin + path.delimiter + process.env.PATH,
    });
    delete env.SUDO_USER;
    delete env.CLAGENTIC_LITE_HOME;

    var daemon = null;
    var log = null;
    var port = await daemonReady.startOnFreePort(function (p) {
      fs.writeFileSync(path.join(data, "daemon.json"), JSON.stringify(Object.assign({
        port: p, host: "127.0.0.1", tls: false, projects: entries,
      }, o.settings)), { mode: 0o600 });
      daemon = childProcess.spawn(process.execPath,
        ["--require", path.join(__dirname, "sandboxed-system-folders.js"), path.join(__dirname, "..", "..", "lib", "daemon.js")],
        { env: env, stdio: ["ignore", "pipe", "pipe"] });
      log = daemonReady.captureLog(daemon, { tagStderr: true });
      return daemonReady.waitForDaemonListening(daemon, log.getLog, 20000).then(function () { return p; });
    }, function () { return daemon; }, 3);

    var cookies = {};
    async function cookie(who) {
      if (cookies[who]) return cookies[who];
      var res = await daemonReady.boundedRequest("sign in " + who, 10000, {
        hostname: "127.0.0.1", port: port, path: "/auth/login", method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: who, pin: PIN }),
      });
      assert.equal(res.status, 200, res.body);
      cookies[who] = String(res.headers["set-cookie"][0]).split(";")[0];
      return cookies[who];
    }

    // One message on a connection of its own, and the first answer of type `want`.
    async function ask(who, slug, msg, want) {
      var ws = new WebSocket("ws://127.0.0.1:" + port + "/p/" + slug + "/ws", { headers: { Cookie: await cookie(who) } });
      try {
        return await new Promise(function (resolve, reject) {
          var timer = setTimeout(function () { reject(new Error("no " + want + " for " + who + " on " + slug)); }, 10000);
          ws.on("error", reject);
          ws.on("open", function () { ws.send(JSON.stringify(msg)); });
          ws.on("message", function (raw) {
            var got = JSON.parse(raw);
            if (got.type !== want) return;
            clearTimeout(timer);
            resolve(got);
          });
        });
      } finally {
        ws.terminate();
      }
    }

    // A connection that stays open and keeps everything it is sent, its own
    // closing included.
    async function listen(who, slug) {
      var ws = new WebSocket("ws://127.0.0.1:" + port + "/p/" + slug + "/ws", { headers: { Cookie: await cookie(who) } });
      var got = [];
      ws.on("message", function (raw) { got.push(JSON.parse(raw)); });
      ws.on("close", function () { got.push({ type: "closed" }); });
      await new Promise(function (resolve, reject) { ws.on("open", resolve); ws.on("error", reject); });
      return {
        got: got,
        of: function (type) { return got.filter(function (msg) { return msg.type === type; }); },
        send: function (msg) { ws.send(JSON.stringify(msg)); },
        close: function () { ws.terminate(); },
      };
    }

    // One request of the admin API, which has to succeed.
    async function api(who, method, urlPath, body) {
      var res = await daemonReady.boundedRequest(method + " " + urlPath, 10000, {
        hostname: "127.0.0.1", port: port, path: urlPath, method: method,
        headers: { "Content-Type": "application/json", Cookie: await cookie(who) }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, res.body);
      return JSON.parse(res.body);
    }

    return {
      home: home, made: made, bin: bin, ask: ask, api: api, listen: listen,
      dir: function (slug) { return path.join(home, slug); },
      log: function () { return log.getLog(); },
      setVisibility: function (slug, visibility) {
        return api("adm", "PUT", "/api/admin/projects/" + slug + "/visibility", { visibility: visibility });
      },
      stop: function () { return daemonReady.killAndWait(daemon); },
    };
  }

  return { folder: folder, script: script, person: person, until: until, startConsole: startConsole };
};
