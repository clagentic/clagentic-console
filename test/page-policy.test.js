// The policy of the console's pages: script-src names this origin and one hash
// for each inline script the console itself writes, no element carries a
// handler attribute, and the listeners that stand for them do what they did.
// The pages are asked from a real server over HTTP.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM, VirtualConsole } = require("jsdom");
var harness = require("./access-harness");
var values = require("./helpers/outside-values");
var trial = require("./helpers/trial-ca");

var ROOT = path.join(__dirname, "..");
var LIB = path.join(ROOT, "lib");
var PUBLIC = path.join(LIB, "public");
var OPEN = String.fromCharCode(60);
var CLOSE = String.fromCharCode(62);
var QUOTE = String.fromCharCode(34);
var RAN = "window.__ran=1";

var H = null;
var onboarding = null;
var unescaped = false;

test.before(async function () {
  var ca = trial.make("rootCA", trial.MKCERT_NAME);
  H = await harness.start({
    users: [{ key: "alice", username: "alice", role: "admin" }, { key: "bob", username: "bob" }],
    projects: [{ slug: "mine", visibility: "private", ownerKey: "alice" }],
    serverOpts: { caCert: ca.pem },
    beforeServer: function () {
      // Lets one row stand for a value that reaches a page without escaping.
      var htmlText = require("../lib/html-text");
      var escape = htmlText.escapeHtml;
      htmlText.escapeHtml = function (value) { return unescaped ? String(value) : escape(value); };
    },
  });
  // The server that answers plain HTTP beside a TLS one; only that one is asked.
  onboarding = require("../lib/server").createServer({ port: 0, tlsOptions: {}, onGetProjectAccess: function () { return { error: "none" }; } });
  await new Promise(function (resolve) { onboarding.onboardingServer.listen(0, "127.0.0.1", resolve); });
});

test.after(async function () {
  if (onboarding) {
    await onboarding.destroyAll();
    await new Promise(function (resolve) { onboarding.onboardingServer.close(resolve); });
  }
  if (H) await H.stop();
});

function directive(headers, name) {
  var policy = headers["content-security-policy"] || "";
  var found = policy.split(";").map(function (part) { return part.trim().split(/\s+/); })
    .filter(function (words) { return words[0] === name; })[0];
  assert.ok(found, "the answer has a " + name);
  return found.slice(1);
}

function hashOf(text) {
  return "'sha256-" + crypto.createHash("sha256").update(text, "utf8").digest("base64") + "'";
}

function read(html) {
  return new JSDOM(html).window.document;
}

function inlineScripts(doc) {
  return Array.from(doc.querySelectorAll("script:not([src])")).map(function (s) { return s.textContent; });
}

function handlerAttributes(doc) {
  var found = [];
  doc.querySelectorAll("*").forEach(function (el) {
    Array.from(el.attributes).forEach(function (a) {
      if (/^on/i.test(a.name)) found.push(el.tagName.toLowerCase() + " " + a.name);
    });
  });
  return found;
}

// --- every page, over HTTP ---

function users() { return require("../lib/users"); }

function usersFile() { return path.join(H.home, "console", "users.json"); }

// One row per page: how the console is set up for it and how it is asked for.
// `scripts` is how many inline scripts the page has; `holds` shows the answer is
// the page meant.
var PAGES = [
  { name: "console page", path: "/p/mine/", as: "alice", scripts: 5, holds: "boot-watchdog" },
  { name: "no projects", path: "/", as: "bob", scripts: 0, holds: "No projects have been assigned" },
  { name: "setup page", path: "/setup", scripts: 1, holds: "steps-bar" },
  { name: "install guide", path: "/pwa", scripts: 1, holds: "steps-bar" },
  { name: "login", path: "/", scripts: 1, holds: "Enter your username" },
  { name: "invite", path: function () { return "/invite/" + users().createInvite(H.people.alice.id).code; }, scripts: 1, holds: "Set a 6-digit PIN" },
  { name: "recovery", path: "/recover/page-policy", before: function () { H.relay.setRecovery("page-policy", "pw"); }, scripts: 1, holds: "Admin Recovery" },
  { name: "mail login", path: "/", before: mailLogin, scripts: 1, holds: "Send Code" },
  { name: "mail invite", path: function () { return "/invite/" + users().createInvite(H.people.alice.id).code; }, scripts: 1, holds: "Add your email" },
  { name: "external sign-in", path: "/", before: externalSignin(true), scripts: 1, holds: "identity provider" },
  { name: "external sign-in message", path: "/auth/external/callback", scripts: 0, holds: "Sign-in refused" },
  { name: "admin setup, no account yet", path: "/", before: noAccounts(true), scripts: 1, holds: "Setup Code" },
  { name: "single-user console, no account", path: "/", before: noAccounts(false), scripts: 1, holds: "Setup Code" },
  { name: "single-user setup page", path: "/setup", scripts: 1, holds: "steps-bar" },
];

function mailLogin() {
  require("../lib/smtp").saveSmtpConfig({ host: "mail.example.test", port: 25, user: "u", pass: "p", from: "f@example.test", emailLoginEnabled: true });
}

function externalSignin(enabled) {
  return function () {
    require("../lib/external-signin/settings").save({
      enabled: enabled, provider: "oidc", localFallback: true,
      oidc: { issuer: "https://issuer.example.test", clientId: "c", clientSecret: "s", allowedSubject: "x" },
    });
  };
}

function noAccounts(multiUser) {
  return function () {
    externalSignin(false)();
    fs.writeFileSync(usersFile(), JSON.stringify({ multiUser: multiUser, setupCode: null, users: [], invites: [], smtp: null }));
  };
}

test("every inline script of every page is named by hash in the answer's own policy", async function (t) {
  var saved = fs.readFileSync(usersFile());
  try {
    for (var row of PAGES) {
      await t.test(row.name, async function () {
        if (row.before) row.before();
        var urlPath = typeof row.path === "function" ? row.path() : row.path;
        var page = await H.request("GET", urlPath, row.as);
        assert.ok(page.body.indexOf(row.holds) !== -1, "the page asked for, got " + page.status);
        var doc = read(page.body);
        var allowed = directive(page.headers, "script-src");
        var scripts = inlineScripts(doc);
        assert.equal(scripts.length, row.scripts, "inline scripts");
        scripts.forEach(function (text) {
          assert.ok(allowed.indexOf(hashOf(text)) !== -1, "no hash for the script starting " + text.slice(0, 60));
        });
        assert.deepEqual(handlerAttributes(doc), []);
        assert.deepEqual(allowed.filter(function (word) { return word !== "'self'" && word.indexOf("'sha256-") !== 0; }), []);
      });
    }
  } finally {
    externalSignin(false)();
    fs.writeFileSync(usersFile(), saved);
  }
});

test("a script that reaches a page through a value is not named in the policy", async function () {
  var code = QUOTE + CLOSE + OPEN + "/div" + CLOSE + OPEN + "script" + CLOSE + RAN + OPEN + "/script" + CLOSE;
  var saved = fs.readFileSync(usersFile());
  var data = JSON.parse(saved);
  data.invites.push({ code: code, createdBy: H.people.alice.id, createdAt: Date.now(), expiresAt: Date.now() + 60000, used: false });
  fs.writeFileSync(usersFile(), JSON.stringify(data));
  unescaped = true;
  try {
    var page = await values.rawRequest(H.port, { path: "/invite/" + code });
    var scripts = inlineScripts(read(page.text));
    assert.ok(scripts.indexOf(RAN) !== -1, "the script of the value is in the page");
    assert.equal(directive(page.headers, "script-src").indexOf(hashOf(RAN)), -1);
  } finally {
    unescaped = false;
    fs.writeFileSync(usersFile(), saved);
  }
});

// --- fixed script text, values from the page ---

// Runs a server-made page as a browser would and hands back its window.
function run(html, url, fetched) {
  var errors = [];
  var virtual = new VirtualConsole();
  virtual.on("jsdomError", function (e) { errors.push(e.message); });
  var dom = new JSDOM(html, {
    url: url || "http://localhost:2633/setup",
    runScripts: "dangerously",
    virtualConsole: virtual,
    beforeParse: function (win) {
      win.matchMedia = function () { return { matches: false }; };
      win.fetch = function (target) {
        if (fetched) fetched.push(String(target));
        return new Promise(function () {});
      };
    },
  });
  return { window: dom.window, document: dom.window.document, errors: errors };
}

var HOSTILE = "x" + QUOTE + "'" + CLOSE + OPEN + "/script" + CLOSE + OPEN + "script" + CLOSE + RAN + OPEN + "/script" + CLOSE + "&amp;";

test("the setup and invite pages have the same script text for every value, and the values arrive unchanged", function () {
  var pages = require("../lib/pages");
  var rows = ["console.example.test:2633", "[::1]:8443", HOSTILE].map(function (value, i) {
    return { value: value, flag: i % 2 === 0 };
  });
  var builders = [
    {
      name: "setup page",
      build: function (row) { return pages.setupPageHtml("https://" + row.value, "http://" + row.value, row.flag, !row.flag); },
      expect: function (row) { return { httpsUrl: "https://" + row.value, httpUrl: "http://" + row.value, hasCert: row.flag, lanMode: !row.flag }; },
    },
    { name: "invite page", build: function (row) { return pages.invitePageHtml(row.value); }, expect: function (row) { return { inviteCode: row.value }; } },
    { name: "mail invite page", build: function (row) { return pages.smtpInvitePageHtml(row.value); }, expect: function (row) { return { inviteCode: row.value }; } },
  ];
  builders.forEach(function (builder) {
    var plain = read(builder.build(rows[0]));
    var texts = inlineScripts(plain);
    rows.forEach(function (row) {
      var html = builder.build(row);
      var doc = read(html);
      assert.deepEqual(inlineScripts(doc), texts, builder.name + " script text");
      assert.equal(doc.querySelectorAll("*").length, plain.querySelectorAll("*").length, builder.name + " elements");
      var ran = run(html);
      var expected = builder.expect(row);
      Object.keys(expected).forEach(function (key) {
        assert.equal(ran.window[key], expected[key], builder.name + " " + key);
      });
      assert.equal(ran.window.__ran, undefined, builder.name);
    });
  });
});

// --- the setup page's buttons ---

var BUTTONS = [
  { name: "retry", id: "#cert-retry", did: function (page, fetched) { return fetched.filter(function (u) { return /\/info$/.test(u); }).length === 1; } },
  { name: "next of the certificate step", id: "#cert-next", did: function (page) { return active(page) === "step-push"; } },
  { name: "skip of the install step", id: "#pwa-skip", did: function (page) { return active(page) === "step-push"; } },
  { name: "enable push", id: "#push-enable-btn", did: function (page) { return /not supported/.test(page.document.getElementById("push-status").textContent); } },
  { name: "finish of the push step", id: "#push-next", did: function (page) { return active(page) === "step-push"; } },
  { name: "skip of the push step", id: "#push-skip", did: function (page) { return active(page) === "step-push"; } },
  { name: "dismiss of the note", id: "#remote-access-note button", did: function (page) { return page.document.getElementById("remote-access-note").style.display === "none"; } },
];

function active(page) {
  var card = page.document.querySelector(".step-card.active");
  return card && card.id;
}

test("each button of the setup page does its work, also on the plain-HTTP server", async function (t) {
  var servers = [["console", H.port], ["plain-HTTP", onboarding.onboardingServer.address().port]];
  for (var server of servers) {
    var served = await values.rawRequest(server[1], { path: "/setup", host: "localhost:2633" });
    for (var row of BUTTONS) {
      await t.test(server[0] + ": " + row.name, async function () {
        var fetched = [];
        var page = run(served.text, "https://localhost:2633/setup", fetched);
        await new Promise(function (resolve) { setTimeout(resolve, 20); });
        assert.equal(active(page), "step-pwa");
        fetched.length = 0;
        var button = page.document.querySelector(row.id);
        button.disabled = false;
        button.click();
        assert.ok(row.did(page, fetched), row.name);
        assert.deepEqual(page.errors, []);
      });
    }
  }
});

// --- the listeners of the console page ---

function installPage(html) {
  var dom = new JSDOM(html, { url: "https://console.example.test/p/demo/" });
  var win = dom.window;
  global.window = win;
  ["document", "localStorage", "Node", "Element", "HTMLElement", "MutationObserver", "history", "location"].forEach(function (name) {
    Object.defineProperty(global, name, { value: win[name], configurable: true, writable: true });
  });
  global.getComputedStyle = win.getComputedStyle.bind(win);
  global.requestAnimationFrame = function (fn) { return setTimeout(fn, 0); };
  win.matchMedia = global.matchMedia = function () {
    return { matches: false, addListener: function () {}, addEventListener: function () {} };
  };
  global.lucide = { createIcons: function () {}, icons: {} };
  global.marked = require(path.join(PUBLIC, "marked.min.js"));
  global.DOMPurify = require("dompurify")(win);
  global.mermaid = { initialize: function () {}, mermaidAPI: { defaultConfig: { secure: [] } } };
  return win;
}

function load(name) {
  return import(pathToFileURL(path.join(PUBLIC, "modules", name)).href);
}

test("the console page's listeners: a picture that cannot be loaded is hidden, and a click in the iterations field stays there", async function (t) {
  var win = installPage(fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8"));
  var doc = win.document;
  var sources = await load("context-sources.js");
  var icons = await load("project-icon.js");
  var broken = { id: 1, title: "Tab", url: "https://a.example.test/", favIconUrl: "not-a-picture" };
  // The error arrives at once, with nothing run since the picture was written.
  function fail(img) {
    assert.ok(img, "the picture is in the page");
    img.dispatchEvent(new win.Event("error"));
  }

  await t.test("the context picker shows the globe in the picture's place", function () {
    sources.updateBrowserTabList([broken]);
    sources.renderPicker();
    var img = doc.querySelector("#context-sources-picker .context-picker-favicon");
    fail(img);
    assert.equal(img.style.display, "none");
    assert.equal(img.nextElementSibling.getAttribute("data-lucide"), "globe");
    assert.equal(img.nextElementSibling.style.display, "");
  });

  await t.test("a tooltip's favicon", async function () {
    (await load("tooltip.js")).initTooltips();
    sources.handleContextSourcesState({ active: ["tab:1"] });
    doc.getElementById("context-sources-add").dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
    await new Promise(function (resolve) { setTimeout(resolve, 250); });
    var img = doc.querySelector(".tooltip .ctx-tip-favicon");
    fail(img);
    assert.equal(img.style.display, "none");
  });

  await t.test("a project picture written as markup", function () {
    var box = doc.createElement("span");
    doc.body.appendChild(box);
    box.innerHTML = icons.projectIconHtml(":logo:");
    fail(box.querySelector("img"));
    assert.equal(box.querySelector("img").style.display, "none");
  });

  await t.test("another picture is left as it is", function () {
    var img = doc.createElement("img");
    doc.body.appendChild(img);
    fail(img);
    assert.equal(img.style.display, "");
  });

  await t.test("the iterations field of the loop preview", async function () {
    var loop = await load("app-loop-ui.js");
    loop.initLoopUi();
    var reached = 0;
    doc.getElementById("ralph-preview-run").addEventListener("click", function () { reached++; });
    doc.getElementById("ralph-preview-iterations").click();
    assert.equal(reached, 0);
  });
});

// --- the source ---

// Every inline script the console writes, by file: in a module the function that
// writes it, in a page the script's first line.
var EXPECTED_SCRIPTS = {
  "external-signin/pages.js": ["signinPageHtml"],
  "pages.js": ["setupPageHtml", "adminSetupPageHtml", "multiUserLoginPageHtml", "invitePageHtml", "smtpLoginPageHtml", "smtpInvitePageHtml"],
  "public/index.html": ["(function(){", "(function(){try{var s=localStorage,k=\"clagentic-th", "if(window.navigator.standalone||window.matchMedia(", "(function(){try{var s=localStorage,w=s.getItem(\"cl", "// Classic script on purpose: a module that fails "],
  "server-auth.js": ["recoveryPageHtml"],
};

var VENDORED = { "public/marked.min.js": true };

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce(function (all, entry) {
    var full = path.join(dir, entry.name);
    if (entry.isDirectory()) return all.concat(sourceFiles(full));
    return /\.(js|html|svg)$/.test(entry.name) ? all.concat(full) : all;
  }, []);
}

// The inline scripts and handler attributes a source holds, each with its line.
function scan(file, text) {
  var lines = text.split("\n");
  var page = /\.(html|svg)$/.test(file);
  var handler = page ? /\son[a-z]+\s*=\s*["']/i : /(?<![\w.$-])on[a-z]+=(?:\\?["']|[a-z])|setAttribute\(\s*["']on/i;
  var found = { scripts: [], handlers: [] };
  var within = "";
  lines.forEach(function (line, i) {
    var at = file + ":" + (i + 1);
    var fn = /^\s*(?:export )?function (\w+)\(/.exec(line);
    if (fn) within = fn[1];
    if (/^\s*(\/\/|\*)/.test(line)) return;
    if (handler.test(line)) found.handlers.push(at);
    if (/<script(?![^>]*\ssrc=)[\s>'"]/i.test(line)) {
      var rest = line.slice(line.toLowerCase().indexOf("<script")).replace(/^[^>]*>/, "").trim();
      found.scripts.push({ at: at, label: page ? (rest || lines[i + 1].trim()).slice(0, 50) : within });
    }
  });
  return found;
}

function unexpected(file, found) {
  var left = (EXPECTED_SCRIPTS[file] || []).slice();
  return found.scripts.filter(function (script) {
    var i = left.indexOf(script.label);
    if (i === -1) return true;
    left.splice(i, 1);
    return false;
  }).map(function (script) { return script.at + " (" + script.label + ")"; });
}

test("the source holds the expected inline scripts and no handler attribute", function () {
  var scripts = [];
  var handlers = [];
  sourceFiles(LIB).forEach(function (full) {
    var file = path.relative(LIB, full).split(path.sep).join("/");
    if (VENDORED[file]) return;
    var found = scan(file, fs.readFileSync(full, "utf8"));
    scripts = scripts.concat(unexpected(file, found));
    handlers = handlers.concat(found.handlers);
  });
  assert.deepEqual(scripts, [], "inline scripts that are not expected");
  assert.deepEqual(handlers, [], "handler attributes");
});

test("the scan names the file and the line of what is added to a source", function () {
  var added = "\n" + OPEN + "script" + CLOSE + RAN + OPEN + "/script" + CLOSE +
    "\n" + OPEN + "a on" + "click=" + QUOTE + RAN + QUOTE + CLOSE;
  ["public/index.html", "public/modules/project-icon.js", "pages.js", "server-auth.js", "external-signin/pages.js"].forEach(function (file) {
    var text = fs.readFileSync(path.join(LIB, file), "utf8");
    var end = text.split("\n").length;
    var found = scan(file, text + added);
    assert.ok(unexpected(file, found).some(function (at) { return at.indexOf(file + ":" + (end + 1) + " ") === 0; }), file + " script");
    assert.ok(found.handlers.indexOf(file + ":" + (end + 2)) !== -1, file + " handler");
  });
});

// --- file icons ---

test("the file icons come from the console itself, and the policy names no outside source for scripts, styles or fonts", async function () {
  var served = await H.request("GET", "/p/mine/modules/fileicons.js", "alice");
  var named = /import\("([^"]+)"\)/.exec(served.body);
  assert.ok(named, "the module loads the icons");
  assert.equal(named[1], "/vendor/material-file-icons.js");
  var file = await H.request("GET", named[1]);
  assert.equal(file.status, 200);
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-icons-"));
  fs.writeFileSync(path.join(dir, "icons.mjs"), file.body);
  var icons = await import(pathToFileURL(path.join(dir, "icons.mjs")).href);
  assert.match(icons.getIcon("a.js").svg, /^<svg /);
  var page = await H.request("GET", "/p/mine/", "alice");
  var outside = function (name) {
    return directive(page.headers, name).filter(function (word) { return word.indexOf(".") !== -1 && word.indexOf("'sha256-") !== 0; });
  };
  ["script-src", "style-src", "font-src"].forEach(function (name) { assert.deepEqual(outside(name), [], name); });
  // The two the home page's weather asks by script.
  assert.deepEqual(outside("connect-src"), ["https://api.open-meteo.com", "https://ipapi.co"], "connect-src");
});
