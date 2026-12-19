"use strict";

// The client half of the offer, driven through the real build-offer module over
// a fake DOM: the first click only asks, only the confirmation carries the token
// the daemon issued, Decline is its own action, and a retraction removes the
// confirm step. The offer's row is drawn by activity-rows.js from the feed item;
// what it holds (its detail and its actions) is build-offer.js's.

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var { pathToFileURL } = require("url");

var dom = require("./fake-dom-prompt-cards");
var page = require("./helpers/tray-page").page;

var MODULES = path.join(__dirname, "..", "lib", "public", "modules");

var BUILDS = {
  loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), reason: "sha",
  changes: { available: true, truncated: false, reason: null, commits: [{ sha: "1234567890ab", subject: "fix a thing" }] },
};

// The build pair the offer below names: what a decline carries.
var BUILD_PAIR = "a".repeat(40) + ":" + "b".repeat(40);

// The offer as the feed sends it to an admin (lib/activity-feed/item.js toWire).
function offerItem() {
  return {
    id: "system:build_update_offer::", source: "system", kind: "build_update_offer", slug: null, sessionId: null, requestId: null,
    audience: "admins", state: "waiting", needsAttention: true, actionable: ["restart", "decline"],
    title: "A newer build is installed", detail: "A newer build is installed.", dueAt: null, createdAt: 1, updatedAt: 1, expiresAt: null,
    notifyType: "build_update_offer", category: "system", meta: { message: "A newer build is installed.", buildUpdate: BUILDS }, acked: false,
  };
}

// What the daemon sends back to the admin who asked: the confirm step.
function confirmOffer(token) {
  return {
    type: "diagnostic", severity: "warning", source: "build-update",
    message: "A restart now would end 2 live sessions and 1 background agent: [lore] build lane (running a turn)",
    buildUpdate: Object.assign({ token: token }, BUILDS),
    actionable: { label: "Restart now", action: "confirm_build_update_restart" },
  };
}

// One browser: fresh build-offer and diagnostics instances over a fake DOM, with
// the websocket frames sent recorded.
async function client(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dom.setupGlobals();
  var sent = [];
  var wsRef = await import(pathToFileURL(path.join(MODULES, "ws-ref.js")).href);
  wsRef.setWs({ readyState: 1, send: function (body) { sent.push(JSON.parse(body)); } });
  // The page's one instance of each: diagnostics hands the confirm step to
  // build-offer, so both are the same module the page loads.
  var offer = await import(dom.moduleUrl("build-offer.js"));
  var diagnostics = await import(dom.moduleUrl("diagnostics.js"));
  offer.resetBuildOffer();
  var c = {
    sent: sent,
    offer: offer,
    diagnostics: diagnostics,
    // The offer's row body as it is now: drawn again each time, as the tray does.
    draw: function () {
      var host = new dom.FakeElement("div");
      offer.buildOfferNodes(offerItem()).forEach(function (n) { host.appendChild(n); });
      c.host = host;
      return host;
    },
    button: function (label) {
      return c.host.querySelectorAll("button").filter(function (b) { return b.textContent === label; })[0] || null;
    },
    settle: function () { t.mock.timers.tick(300); },
  };
  return c;
}

test("the first click only asks for the offer: no token, no restart; the interruptions then show", async function (t) {
  var c = await client(t);
  c.draw();
  c.button("Restart").click();
  assert.deepEqual(c.sent, [{ type: "restart_for_build_update", requestId: c.sent[0].requestId }]);
  assert.equal(typeof c.sent[0].requestId, "string");

  // The daemon's answer to that click arrives as a diagnostic, and the row draws its confirm step.
  c.diagnostics.addDiagnostic(confirmOffer("tok-1"));
  assert.equal(c.offer.buildConfirmHeld(), true);
  c.draw();
  var shown = c.host.textContent;
  assert.ok(shown.indexOf("would end 2 live sessions and 1 background agent") !== -1, shown);
  assert.ok(shown.indexOf("[lore] build lane") !== -1, shown);
  assert.equal(c.sent.length, 1, "showing the list sent nothing further");
  assert.ok(c.sent.every(function (m) { return m.confirmToken === undefined; }), "no frame carries a token yet");
});

test("confirming sends exactly one restart carrying the daemon's token", async function (t) {
  var c = await client(t);
  c.diagnostics.addDiagnostic(confirmOffer("tok-2"));
  c.draw();
  var confirm = c.button("Restart now");
  confirm.click();
  confirm.click(); // a second click on the same button
  assert.deepEqual(c.sent, [{ type: "restart_for_build_update", confirmToken: "tok-2", requestId: c.sent[0].requestId }]);
});

test("a confirmation with no token is not a confirm step: the row stays the offer and sends nothing", async function (t) {
  var c = await client(t);
  c.diagnostics.addDiagnostic(confirmOffer(undefined));
  c.draw();
  assert.equal(c.button("Restart now"), null);
  assert.ok(c.button("Restart"));
  assert.deepEqual(c.sent, []);
});

test("Decline is its own action: it sends build_update_decline, drops the confirm step and asks for nothing else (AC4)", async function (t) {
  var c = await client(t);
  c.diagnostics.addDiagnostic(confirmOffer("tok-3"));
  c.draw();
  c.button("Decline").click();
  assert.deepEqual(c.sent, [{ type: "build_update_decline", build: BUILD_PAIR }]);
  assert.equal(c.offer.buildConfirmHeld(), false, "the held token is not kept for an offer that was declined");
});

test("Decline from the offer itself, before any confirm, sends the same action", async function (t) {
  var c = await client(t);
  c.draw();
  c.button("Decline").click();
  assert.deepEqual(c.sent, [{ type: "build_update_decline", build: BUILD_PAIR }]);
});

test("a diagnostic cannot name an action the client does not know: no confirm step, and the log row is words with only its dismiss", async function (t) {
  var p = await page(t);
  // Even carrying a token and the offer's own source, an action the client does
  // not know is not the confirm step.
  p.diagnostics.addDiagnostic({
    type: "diagnostic", severity: "warning", source: "build-update", message: "m",
    buildUpdate: Object.assign({ token: "tok-x" }, BUILDS),
    actionable: { label: "Do it", action: "shutdown_server" },
  });
  assert.equal(p.offer.buildConfirmHeld(), false, "the unknown action is not wired to anything");
  p.diagBtn.click();
  var rows = p.rows(p.diagPanel);
  assert.equal(rows.length, 1, "the diagnostic is in the log");
  assert.deepEqual(rows[0].querySelectorAll("button").map(function (b) { return b.className; }), ["list-panel-row-dismiss diagnostics-item-dismiss"], "the row holds no action button");
  assert.deepEqual(p.sent, []);
});

test("a retraction removes the confirm step, and leaves other diagnostics alone", async function (t) {
  var p = await page(t);
  p.diagnostics.addDiagnostic(confirmOffer("tok-4"));
  assert.equal(p.offer.buildConfirmHeld(), true);
  p.diagnostics.addDiagnostic({ type: "diagnostic", severity: "warning", source: "preflight", message: "unrelated" });

  p.diagnostics.retractDiagnostics("build-update");
  assert.equal(p.offer.buildConfirmHeld(), false);
  p.diagBtn.click();
  var left = p.rows(p.diagPanel);
  assert.equal(left.length, 1, "only the retracted source's entry went");
  assert.match(left[0].textContent, /unrelated/);
  assert.deepEqual(p.sent, []);
});

test("a re-issued confirmation replaces the spent one: the newer token is the one sent", async function (t) {
  var c = await client(t);
  c.diagnostics.addDiagnostic(confirmOffer("tok-old"));
  c.diagnostics.addDiagnostic(confirmOffer("tok-new"));
  c.draw();
  c.button("Restart now").click();
  assert.equal(c.sent[0].confirmToken, "tok-new");
});

test("the same confirmation shown again after a retraction is not swallowed as a duplicate", async function (t) {
  var c = await client(t);
  c.diagnostics.addDiagnostic(confirmOffer("tok-5"));
  c.diagnostics.retractDiagnostics("build-update");
  c.diagnostics.addDiagnostic(confirmOffer("tok-5"));
  c.draw();
  assert.ok(c.button("Restart now"));
});

// A DOM small enough to read back what build-update-detail.js builds.
function fakeDocument() {
  function el(tag) {
    return {
      tag: tag, className: "", children: [], _text: "",
      set textContent(v) { this._text = String(v); },
      get textContent() { return this._text + this.children.map(function (c) { return c.textContent; }).join(""); },
      appendChild: function (c) { this.children.push(c); return c; },
    };
  }
  return { createElement: el };
}

test("build-update-detail renders both builds and the commits, as text", async function () {
  global.document = fakeDocument();
  try {
    var mod = await import(pathToFileURL(path.join(MODULES, "build-update-detail.js")).href);
    var root = mod.buildUpdateDetailEl({
      loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), reason: "sha",
      changes: { available: true, truncated: true, reason: null, commits: [{ sha: "1234567890abcdef", subject: "<img src=x onerror=alert(1)> fix" }] },
    });
    var text = root.textContent;
    assert.ok(text.indexOf("Running: " + "a".repeat(12)) !== -1, text);
    assert.ok(text.indexOf("Installed: " + "b".repeat(12)) !== -1, text);
    assert.ok(text.indexOf("12345678 <img src=x onerror=alert(1)> fix") !== -1, "the subject is shown literally");
    assert.ok(text.indexOf("More commits not shown") !== -1);
    assert.equal(mod.buildUpdateDetailEl(null), null);
  } finally {
    delete global.document;
  }
});

test("build-update-detail says why the change list is missing instead of showing an empty one", async function () {
  global.document = fakeDocument();
  try {
    var mod = await import(pathToFileURL(path.join(MODULES, "build-update-detail.js")).href);
    var root = mod.buildUpdateDetailEl({
      loadedBuildSha: "a", installedBuildSha: "b", reason: "sha",
      changes: { available: false, commits: [], truncated: false, reason: "no git history is available for this install" },
    });
    assert.ok(root.textContent.indexOf("Change list unavailable: no git history is available for this install.") !== -1);
  } finally {
    delete global.document;
  }
});
