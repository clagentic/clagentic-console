"use strict";

// The offer row's "Restart" / "Restart now" buttons were dead in two ways: a
// click disabled the button before checking that the frame went anywhere, and
// nothing ever gave the button back. A click made while the socket was down (a
// phone resuming a backgrounded tab) sent nothing, logged nothing and left the
// button dimmed for good. A confirmation the daemon answered with a fresh offer
// left the spent step on screen, dimmed, beside the new one.

var test = require("node:test");
var assert = require("node:assert/strict");
var path = require("path");
var { pathToFileURL } = require("url");

var dom = require("./fake-dom-prompt-cards");
var { createBuildUpdateRestart } = require("../lib/build-update-restart");

var MODULES = path.join(__dirname, "..", "lib", "public", "modules");

var BUILDS = {
  loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), reason: "sha",
  changes: { available: true, truncated: false, reason: null, commits: [] },
};

// The offer as the feed sends it to an admin (lib/activity-feed/item.js toWire).
function offerItem() {
  return {
    id: "system:build_update_offer::", source: "system", kind: "build_update_offer", slug: null, sessionId: null, requestId: null,
    audience: "admins", state: "waiting", needsAttention: true, actionable: ["restart", "decline"],
    title: "A newer build is installed", detail: "A newer build is installed.", dueAt: null, createdAt: 1, updatedAt: 1, expiresAt: null,
    notifyType: "build_update_offer", category: "system", meta: { message: "A newer build is installed.", buildUpdate: BUILDS }, acked: false,
  };
}

function confirmOffer(token, message) {
  return {
    type: "diagnostic", severity: "warning", source: "build-update",
    message: message || "A restart now would end 1 live session.",
    buildUpdate: Object.assign({ token: token }, BUILDS),
    actionable: { label: "Restart now", action: "confirm_build_update_restart" },
  };
}

async function client(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dom.setupGlobals();
  var sent = [];
  var socket = { readyState: 0, send: function (body) { sent.push(JSON.parse(body)); } };
  var wsRef = await import(pathToFileURL(path.join(MODULES, "ws-ref.js")).href);
  wsRef.setWs(socket);
  var offer = await import(dom.moduleUrl("build-offer.js"));
  var diagnostics = await import(dom.moduleUrl("diagnostics.js"));
  offer.resetBuildOffer();
  var c = {
    sent: sent,
    socket: socket,
    offer: offer,
    diagnostics: diagnostics,
    // The offer's row body as the tray draws it now.
    draw: function () {
      var host = new dom.FakeElement("div");
      offer.buildOfferNodes(offerItem()).forEach(function (n) { host.appendChild(n); });
      c.container = host;
      return host;
    },
    buttons: function (label) {
      return c.container.querySelectorAll("button").filter(function (b) { return b.textContent === label; });
    },
    button: function (label) { return c.buttons(label)[0] || null; },
  };
  return c;
}

test("a click made while the socket is down sends nothing, keeps the button usable and says why", async function (t) {
  var c = await client(t);
  c.diagnostics.addDiagnostic(confirmOffer("tok-1"));
  c.draw();
  var btn = c.button("Restart now");
  btn.click();
  assert.deepEqual(c.sent, []);
  assert.equal(btn.disabled, false, "a click that sent nothing must not dim the button");
  assert.match(c.container.textContent, /Not connected to Clagentic: Console right now/);

  c.socket.readyState = 1; // the socket came back
  btn.click();
  assert.deepEqual(c.sent, [{ type: "restart_for_build_update", confirmToken: "tok-1", requestId: c.sent[0].requestId }]);
  assert.equal(btn.disabled, true, "a sent request waits for the daemon's answer");
  assert.doesNotMatch(c.container.textContent, /Not connected/, "the note goes once the click went through");
});

test("a daemon answer other than ok gives the button back; ok keeps it dimmed and says so", async function (t) {
  var c = await client(t);
  c.socket.readyState = 1;
  c.draw();
  var offerBtn = c.button("Restart");
  offerBtn.click();
  assert.equal(offerBtn.disabled, true);
  c.offer.settleBuildUpdateRequest({ type: "restart_for_build_update_result", requestId: c.sent[0].requestId, ok: false, needsConfirmation: true });
  assert.equal(offerBtn.disabled, false);

  c.diagnostics.addDiagnostic(confirmOffer("tok-2"));
  c.draw();
  var confirmBtn = c.button("Restart now");
  confirmBtn.click();
  c.offer.settleBuildUpdateRequest({ type: "restart_for_build_update_result", requestId: c.sent[1].requestId, ok: true });
  assert.equal(confirmBtn.disabled, true, "a scheduled restart keeps the button dimmed");
});

test("a request nobody answers (refused by the admin gate, reply lost) frees the button after the wait", async function (t) {
  var c = await client(t);
  c.socket.readyState = 1;
  c.diagnostics.addDiagnostic(confirmOffer("tok-3"));
  c.draw();
  var btn = c.button("Restart now");
  btn.click();
  assert.equal(btn.disabled, true);
  t.mock.timers.tick(14999);
  assert.equal(btn.disabled, true);
  t.mock.timers.tick(1);
  assert.equal(btn.disabled, false);
  assert.match(c.container.textContent, /did not answer, so the restart may not have been requested/);
});

test("a refusal from the daemon is shown to the operator, not swallowed", async function (t) {
  var c = await client(t);
  c.socket.readyState = 1;
  c.diagnostics.addDiagnostic(confirmOffer("tok-9"));
  c.draw();
  c.button("Restart now").click();
  c.offer.settleBuildUpdateRequest({ requestId: c.sent[0].requestId, ok: false, error: "No newer build is installed, so there is nothing to apply." });
  assert.match(c.container.textContent, /nothing to apply/);
  assert.equal(c.button("Restart now").disabled, false);
});

test("a result releases only the request it answers; an uncorrelated result releases nothing", async function (t) {
  var c = await client(t);
  c.socket.readyState = 1;
  c.draw();
  var offerBtn = c.button("Restart");
  offerBtn.click(); // request 0, still waiting when the confirm step arrives
  c.diagnostics.addDiagnostic(confirmOffer("tok-a"));
  c.draw();
  var confirmBtn = c.button("Restart now");
  confirmBtn.click(); // request 1
  assert.equal(c.sent.length, 2);
  assert.notEqual(c.sent[0].requestId, c.sent[1].requestId);

  c.offer.settleBuildUpdateRequest({ ok: false, error: "no id" });
  c.offer.settleBuildUpdateRequest({ requestId: "bu-unknown", ok: false });
  assert.equal(offerBtn.disabled, true);
  assert.equal(confirmBtn.disabled, true, "a result that names no pending request releases nothing");

  c.offer.settleBuildUpdateRequest({ requestId: c.sent[1].requestId, ok: false, needsConfirmation: true });
  assert.equal(confirmBtn.disabled, false, "the answered request is released");
  assert.equal(offerBtn.disabled, true, "the other request still waits for its own answer");
  t.mock.timers.tick(15000);
  assert.equal(offerBtn.disabled, false, "its own timeout still frees it");
});

test("a redraw of the row keeps a waiting or scheduled Restart pending: the new button, not the old node, is what is checked", async function (t) {
  var c = await client(t);
  c.socket.readyState = 1;
  c.draw();
  c.button("Restart").click();
  // The feed changed while the request waits: the row is drawn again.
  c.draw();
  assert.equal(c.button("Restart").disabled, true, "still waiting for the daemon's answer");

  c.offer.settleBuildUpdateRequest({ requestId: c.sent[0].requestId, ok: true });
  c.draw();
  assert.equal(c.button("Restart").disabled, true, "a scheduled restart stays pending across a redraw");
  c.draw();
  assert.equal(c.button("Restart").disabled, true, "and across the next one");

  c.offer.resetBuildOffer();
  c.draw();
  assert.equal(c.button("Restart").disabled, false, "the offer going ends the pending state");
});

test("a re-issued confirmation replaces the spent one, even when its text is identical", async function (t) {
  var c = await client(t);
  c.socket.readyState = 1;
  c.diagnostics.addDiagnostic(confirmOffer("tok-old"));
  c.draw();
  c.button("Restart now").click();
  // The daemon spent tok-old and answered with a fresh offer for the same sessions.
  c.diagnostics.addDiagnostic(confirmOffer("tok-new"));
  c.draw();
  assert.equal(c.buttons("Restart now").length, 1, "one live confirmation, not a dimmed spent step beside it");
  c.button("Restart now").click();
  var last = c.sent[c.sent.length - 1];
  assert.deepEqual(last, { type: "restart_for_build_update", confirmToken: "tok-new", requestId: last.requestId });
});

test("the daemon journals a confirmation that restarted nothing", async function () {
  var lines = [];
  var sessions = new Map();
  var controller = createBuildUpdateRestart({
    assess: function () {
      return {
        state: "stale", reason: "sha", detail: "d", loadedBuildSha: "old", installedBuildSha: "new",
        loadedContentHash: "h-old", installedContentHash: "h-new",
      };
    },
    getProjects: function () { return [{ slug: "lore", sm: { sessions: sessions } }]; },
    listChanges: async function () { return { available: false, commits: [], truncated: false, reason: null }; },
    restart: function () {},
    announce: function () {},
    log: function (line) { lines.push(line); },
  });

  await controller.request("never-issued");
  assert.ok(lines.some(function (l) { return /Restart confirmation not applied: the offer was unknown or expired/.test(l); }), lines.join("\n"));

  var offer = (await controller.request(null)).offer;
  sessions.set("s1", { localId: "s1", title: "late", queryInstance: {}, isProcessing: false, activeTaskToolIds: {} });
  // Ruled contract change (seq 14): a changed session set proceeds and is journaled.
  assert.equal((await controller.request(offer.token)).status, "restarting");
  assert.ok(lines.some(function (l) { return /Restart confirmed after the offer changed \(now live and not offered: lore#s1\)/.test(l); }), lines.join("\n"));

  var again = await controller.request(null);
  assert.equal(again.status, "restarting");
  assert.equal(again.offer, undefined, "a pending restart is never offered again");
  assert.ok(lines.some(function (l) { return /a confirmed restart is already pending/.test(l); }), lines.join("\n"));
});
