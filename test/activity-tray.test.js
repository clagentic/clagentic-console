"use strict";

// The Activity indicator and tray, over the hand-built DOM with the real modules
// (test/helpers/tray-page.js). Each row is one behaviour of the feed's one quiet
// surface: the count badge, the four sections, the per-person acks, the build
// offer, the prompts that stay the only interruption, and the shape the service
// worker's reconcile reads.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var cssRules = require("./fixtures/css-rules");
var dom = require("./fake-dom-prompt-cards");
var feedItems = require("./helpers/feed-items");
var page = require("./helpers/tray-page").page;

var item = feedItems.item;
var prompt = feedItems.prompt;

var PUBLIC = path.join(__dirname, "..", "lib", "public");

// Every stylesheet the page imports, as one text.
var STYLES = fs.readdirSync(path.join(PUBLIC, "css")).filter(function (n) { return /\.css$/.test(n); })
  .map(function (n) { return fs.readFileSync(path.join(PUBLIC, "css", n), "utf8"); }).join("\n");

function signIn(id, over) {
  return item(Object.assign({ id: id, source: "system", kind: "auth_required", state: "waiting", needsAttention: true,
    notifyType: "auth_required", category: "system", meta: { vendor: "unregistered-agent" }, title: "Not logged in" }, over));
}

function updateNotice() {
  return item({ id: "system:update_available:1", source: "system", kind: "update_available", slug: null, sessionId: null, audience: "admins",
    state: "waiting", needsAttention: false, actionable: [], title: "Update", notifyType: "update_available", category: "system", meta: { version: "9.9.9", current: "1.0.0" } });
}

// The same item as the server sends it once this person's ack is recorded.
function acked(done) { return Object.assign({}, done, { acked: true }); }

function clearAllOf(panel) { return panel.querySelector(".list-panel-clear-all"); }

function badgeOf(button) { return button.querySelector(".count-badge"); }

function shownBadge(button) {
  var badge = badgeOf(button);
  return badge && !badge.classList.contains("hidden") ? badge.textContent : null;
}

function offer(over) {
  return item(Object.assign({
    id: "system:build_update_offer:1", source: "system", kind: "build_update_offer", slug: null, sessionId: null, audience: "admins",
    state: "waiting", needsAttention: true, actionable: [], title: "Update ready", notifyType: "build_update_offer", category: "system",
    meta: { buildUpdate: { loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), summary: "a build" } },
  }, over));
}

// The offer for another installed build: a newer offer than offer().
function newerOffer() {
  return offer({ meta: { buildUpdate: { loadedBuildSha: "a".repeat(40), installedBuildSha: "c".repeat(40), summary: "a newer build" } } });
}

var OFFER_A = "a".repeat(40) + ":" + "b".repeat(40);

function running(id) { return item({ id: id, state: "running", title: "Working " + id, detail: "" }); }
function scheduled(id, dueAt) { return item({ id: id, source: "schedule", kind: "scheduled", state: "scheduled", dueAt: dueAt, title: "Due " + id }); }

function headers(p) {
  return p.trayPanel.querySelectorAll(".list-panel-group-header").map(function (h) { return h.getAttribute("data-group"); });
}

function rowOf(p, id) {
  return p.rows(p.trayPanel).filter(function (r) { return r.getAttribute("data-activity-id") === id; })[0];
}

var ROWS = [
  { name: "the indicator counts what needs the person in its badge",
    run: async function (p) {
      assert.equal(shownBadge(p.activityBtn), null);
      p.snapshot([prompt("a"), prompt("b"), running("r1"), item()]);
      assert.equal(shownBadge(p.activityBtn), "2", "only the waiting items count");
      assert.match(p.activityBtn.getAttribute("aria-label"), /2 items need you/);
      p.leave("a");
      p.leave("b");
      assert.equal(shownBadge(p.activityBtn), null, "no badge at zero");
    } },
  { name: "AC1: the tray has four sections in order, each only while it has a row",
    run: async function (p) {
      p.snapshot([item({ id: "done-1" }), scheduled("s1", 9e12), running("r1"), prompt("a")]);
      p.activityBtn.click();
      assert.deepEqual(headers(p), ["needs", "running", "scheduled", "recent"]);
      p.leave("s1");
      p.leave("r1");
      assert.deepEqual(headers(p), ["needs", "recent"]);
    } },
  { name: "AC1: the tray is a panel on a desktop and a bottom sheet at 768px and below",
    run: async function (p) {
      global.window.innerWidth = 1280;
      p.snapshot([prompt("a")]);
      assert.equal(p.trayPanel.getAttribute("data-presentation"), "panel");
      global.window.innerWidth = 768;
      p.arrive(item());
      assert.equal(p.trayPanel.getAttribute("data-presentation"), "sheet");
      global.window.innerWidth = 769;
      p.arrive(item());
      assert.equal(p.trayPanel.getAttribute("data-presentation"), "panel");
    } },
  { name: "AC4: a row's X sends activity_ack; the row leaves once the server has recorded it, and is listed again when the item changes",
    run: async function (p) {
      var done = item({ id: "done-x" });
      p.snapshot([done]);
      p.activityBtn.click();
      rowOf(p, "done-x").querySelector(".list-panel-row-dismiss").click();
      assert.deepEqual(p.sent, [{ type: "activity_ack", ids: ["done-x"] }]);
      p.arrive(acked(done));
      assert.equal(rowOf(p, "done-x"), undefined, "a cleared item is not listed");
      assert.deepEqual(headers(p), [], "nor is its section");
      p.arrive(Object.assign({}, done, { updatedAt: done.updatedAt + 1 }));
      assert.ok(rowOf(p, "done-x"), "it ended again: listed again");
    } },
  { name: "AC2: Clear all sends exactly the finished items and the sign-in notice, and nothing about the others",
    run: async function (p) {
      p.snapshot([item({ id: "done" }), item({ id: "failed", state: "failed" }), item({ id: "info", state: "info" }), signIn("auth"),
        item({ id: "gone-already", acked: true }), prompt("waiting"), running("run"), scheduled("sched", 9e12), updateNotice(), offer()]);
      p.activityBtn.click();
      clearAllOf(p.trayPanel).click();
      assert.equal(p.sent.length, 1);
      assert.equal(p.sent[0].type, "activity_ack");
      assert.deepEqual(p.sent[0].ids.slice().sort(), ["auth", "done", "failed", "info"]);
      // Exactly the rows with an X are what goes.
      var withX = p.rows(p.trayPanel).filter(function (r) { return r.querySelector(".list-panel-row-dismiss"); })
        .map(function (r) { return r.getAttribute("data-activity-id"); });
      assert.deepEqual(withX.sort(), p.sent[0].ids.slice().sort());
    } },
  { name: "AC5: Clear all is unavailable over rows none of which can be cleared, and available when one arrives",
    run: async function (p) {
      p.snapshot([prompt("a"), running("r"), scheduled("s", 9e12), updateNotice(), offer()]);
      p.activityBtn.click();
      assert.equal(p.rows(p.trayPanel).length, 5);
      assert.equal(clearAllOf(p.trayPanel).disabled, true);
      assert.equal(clearAllOf(p.trayPanel).getAttribute("title"), "Nothing to clear");
      clearAllOf(p.trayPanel).click();
      assert.deepEqual(p.sent, []);
      p.arrive(item({ id: "late" }));
      assert.equal(clearAllOf(p.trayPanel).disabled, false);
    } },
  { name: "AC6: more than 50 clearable items are all sent, at most 50 in one message",
    run: async function (p) {
      var many = [];
      for (var i = 0; i < 120; i++) many.push(item({ id: "m" + i }));
      p.snapshot(many);
      p.activityBtn.click();
      clearAllOf(p.trayPanel).click();
      assert.deepEqual(p.sent.map(function (m) { return [m.type, m.ids.length]; }), [["activity_ack", 50], ["activity_ack", 50], ["activity_ack", 20]]);
      assert.equal(new Set([].concat.apply([], p.sent.map(function (m) { return m.ids; }))).size, 120);
    } },
  { name: "an item acked on another device leaves this list when the feed says so",
    run: async function (p) {
      var done = item({ id: "other-dev" });
      p.snapshot([done]);
      p.activityBtn.click();
      p.arrive(acked(done));
      assert.equal(rowOf(p, "other-dev"), undefined);
    } },
  { name: "a sign-in cleared from the tray leaves its banner where it was",
    run: async function (p) {
      var sign = signIn("auth-banner", { slug: "proj-b" });
      p.snapshot([]);
      p.arrive(sign);
      var standing = function () {
        return p.stack.querySelectorAll(".notif-banner").filter(function (b) { return !b.classList.contains("hide"); }).length;
      };
      assert.equal(standing(), 1);
      p.arrive(acked(sign));
      assert.equal(standing(), 1);
    } },
  { name: "AC3: nothing but a prompt draws a card in the overlay stack",
    run: async function (p) {
      p.snapshot([]);
      [item(), running("r1"), scheduled("s1", 9e12), offer()].forEach(function (i) { p.arrive(i); });
      assert.equal(p.stack.querySelectorAll(".overlay").length, 0, "the quiet items raise nothing");
      p.arrive(prompt("a", { slug: "proj-b" }));
      assert.equal(p.stack.querySelectorAll(".notif-banner").length, 1, "the prompt interrupts");
    } },
  { name: "AC1: a second init of the tray leaves exactly one tray in the document, and it is the working one",
    run: async function (p) {
      p.snapshot([prompt("a")]);
      p.tray.initActivityTray();
      var trays = p.host._children.filter(function (n) { return n.id === "activity-tray"; });
      assert.equal(trays.length, 1, "the old panel left with its init");
      p.activityBtn.click();
      assert.equal(p.tray.trayElement(), trays[0]);
      assert.equal(p.isOpen(trays[0]), true);
      assert.equal(p.rows(trays[0]).length, 1);
    } },
  { name: "AC3: a second init of the banners takes down the ones the first drew, so none is orphaned",
    run: async function (p) {
      p.snapshot([]);
      p.arrive(prompt("a", { slug: "proj-b" }));
      // A banner leaving the stack is marked "hide" at once and unhooked after its exit.
      var standing = function () {
        return p.stack.querySelectorAll(".notif-banner").filter(function (b) { return !b.classList.contains("hide"); }).length;
      };
      assert.equal(standing(), 1);
      p.notif.initAppNotifications();
      assert.equal(standing(), 0, "the earlier init's banner is on its way out with its memory");
      p.snapshot([prompt("a", { slug: "proj-b" })]);
      assert.equal(standing(), 0, "and a snapshot draws no banner of its own");
    } },
  { name: "AC3: a prompt of the session on screen is answered in the tray, and another session's prompt only opens",
    run: async function (p) {
      p.snapshot([
        prompt("mine", { slug: "proj-a", sessionId: "1" }),
        prompt("theirs", { slug: "proj-b", sessionId: "7" }),
      ]);
      p.activityBtn.click();
      var mine = rowOf(p, "mine");
      var theirs = rowOf(p, "theirs");
      assert.ok(mine.querySelector(".notif-banner-actions"), "own session: the answers");
      assert.equal(theirs.querySelector(".notif-banner-actions"), null, "another session: none");
      assert.ok(theirs.querySelector(".activity-row-action"), "Open is there");
    } },
  { name: "rows keep their actions: an own-session permission prompt is answered in its row with the frame the banner sends",
    run: async function (p) {
      p.snapshot([prompt("own", { slug: "proj-a", sessionId: "1" })]);
      p.activityBtn.click();
      var row = rowOf(p, "own");
      assert.deepEqual(row.querySelectorAll("button[data-decision]").map(function (b) { return b.getAttribute("data-decision"); }), ["allow", "allow_always", "deny"]);
      row.querySelector('button[data-decision="deny"]').click();
      assert.equal(p.sent.length, 1);
      assert.equal(p.sent[0].type, "prompt_response");
      assert.equal(p.sent[0].requestId, "r-own");
      assert.equal(p.sent[0].decision, "deny");
      assert.equal(p.sent[0].targetSlug, "proj-a");
    } },
  { name: "rows keep their actions: Open on another session's prompt switches to that session, and leaves the tray",
    run: async function (p) {
      p.snapshot([prompt("far", { slug: "proj-a", sessionId: "9" })]);
      p.activityBtn.click();
      var open = rowOf(p, "far").querySelectorAll(".activity-row-action").filter(function (b) { return b.textContent === "Open"; })[0];
      assert.ok(open, "the row offers Open");
      open.click();
      assert.equal(p.sent.length, 1);
      assert.equal(p.sent[0].type, "switch_session");
      assert.equal(String(p.sent[0].id), "9");
      assert.equal(p.isOpen(p.trayPanel), false, "an Open leaves the tray");
    } },
  { name: "rows keep their actions: the update notice's Update now sends update_now and waits",
    run: async function (p) {
      p.snapshot([item({ id: "system:update_available:1", source: "system", kind: "update_available", slug: null, sessionId: null, audience: "admins",
        state: "waiting", needsAttention: false, actionable: [], title: "Update", notifyType: "update_available", category: "system", meta: { version: "9.9.9", current: "1.0.0" } })]);
      p.activityBtn.click();
      var row = rowOf(p, "system:update_available:1");
      assert.equal(row.querySelector(".notif-banner-title").textContent, "v9.9.9 is available");
      var btn = row.querySelector(".notif-banner-update-now");
      btn.click();
      assert.deepEqual(p.sent, [{ type: "update_now" }]);
      assert.equal(btn.disabled, true);
      assert.equal(btn.textContent, "Updating...");
    } },
  { name: "rows keep their actions: a sign-in row's login becomes a reminder row that offers a new session, and clears itself",
    run: async function (p) {
      // An agent with no registered login command: the terminal is not started
      // (it needs the whole terminal UI); the row's change is what is checked.
      var sign = item({ id: "system:auth:2", source: "system", kind: "auth_required", state: "waiting", needsAttention: true,
        slug: "proj-a", sessionId: "1",
        notifyType: "auth_required", category: "system", meta: { vendor: "unregistered-agent" }, title: "Not logged in" });
      p.snapshot([sign]);
      p.activityBtn.click();
      rowOf(p, "system:auth:2").querySelector(".notif-banner-auth-login").click();
      var reminder = rowOf(p, "system:auth:2");
      assert.ok(reminder.getAttribute("data-auth-reminder"), "the row now says what to do once the login ends");
      p.snapshot([sign], 6000);
      assert.ok(rowOf(p, "system:auth:2").getAttribute("data-auth-reminder"), "and outlasts a refresh");
      p.sent.length = 0;
      rowOf(p, "system:auth:2").querySelector(".notif-banner-new-session").click();
      assert.deepEqual(p.sent, [{ type: "new_session" }, { type: "activity_ack", ids: ["system:auth:2"] }]);
    } },
  { name: "a sign-in row of the session on screen has its actions, and another session's row has only Open",
    run: async function (p) {
      var make = function (id, slug, sessionId) {
        return item({ id: id, source: "system", kind: "auth_required", state: "waiting", needsAttention: true, slug: slug, sessionId: sessionId,
          notifyType: "auth_required", category: "system", meta: { vendor: "unregistered-agent" }, title: "Not logged in" });
      };
      p.snapshot([make("auth:own", "proj-a", "1"), make("auth:far", "proj-a", "9")]);
      p.activityBtn.click();
      var own = rowOf(p, "auth:own");
      var far = rowOf(p, "auth:far");
      assert.ok(own.querySelector(".notif-banner-auth-login"), "the session on screen: Open terminal & log in");
      assert.ok(own.querySelector(".notif-banner-actions"));
      assert.equal(far.querySelector(".notif-banner-auth-login"), null, "another session: no sign-in action");
      assert.equal(far.querySelector(".notif-banner-actions"), null);
      var labels = far.querySelectorAll(".activity-row-action").map(function (b) { return b.textContent; });
      assert.deepEqual(labels, ["Open"], "only Open");
      // Switching to the other session redraws the rows: the actions follow.
      p.store.set({ activeSessionId: 9 });
      assert.ok(rowOf(p, "auth:far").querySelector(".notif-banner-auth-login"), "now on screen: its actions are there");
      assert.equal(rowOf(p, "auth:own").querySelector(".notif-banner-auth-login"), null);
    } },
  { name: "AC4: an offer whose loaded build is unknown can be declined, and the decline withdraws it",
    run: async function (p) {
      var noLoaded = offer({ meta: { buildUpdate: { loadedBuildSha: null, installedBuildSha: "b".repeat(40) } } });
      p.snapshot([noLoaded]);
      p.activityBtn.click();
      rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[1].click();
      // The daemon reads the pair as String() of each side, so a null reads "null".
      var sentPair = p.sent[0].build;
      assert.equal(sentPair, "null:" + "b".repeat(40));
      var buildNotify = require("../lib/build-update-notify");
      assert.equal(buildNotify.offerIdentity(noLoaded.meta.buildUpdate), sentPair, "client and daemon name the offer the same way");
    } },
  { name: "rows keep their actions: a clear pressed while offline sends nothing and leaves the row, and works once connected",
    run: async function (p) {
      var done = item({ id: "done-offline" });
      p.snapshot([done]);
      p.activityBtn.click();
      p.setConnected(false);
      rowOf(p, "done-offline").querySelector(".list-panel-row-dismiss").click();
      assert.deepEqual(p.sent, []);
      assert.ok(rowOf(p, "done-offline"), "the clear is the server's to confirm: the row stays");
      p.setConnected(true);
      rowOf(p, "done-offline").querySelector(".list-panel-row-dismiss").click();
      assert.deepEqual(p.sent, [{ type: "activity_ack", ids: ["done-offline"] }]);
    } },
  { name: "AC4: the build offer is a Needs-you row with Restart and Decline; Decline sends the decline",
    run: async function (p) {
      p.snapshot([offer()]);
      assert.equal(shownBadge(p.activityBtn), "1");
      p.activityBtn.click();
      var row = rowOf(p, "system:build_update_offer:1");
      var labels = row.querySelectorAll(".activity-row-action").map(function (b) { return b.textContent; });
      assert.deepEqual(labels, ["Restart", "Decline"]);
      row.querySelectorAll(".activity-row-action")[1].click();
      assert.deepEqual(p.sent, [{ type: "build_update_decline", build: OFFER_A }], "the decline names the offer the admin saw");
    } },
  { name: "AC4: a Decline pressed offline for one offer sends nothing when the reconnect's snapshot holds a newer one, and nothing when it holds none",
    run: async function (p) {
      p.snapshot([offer()]);
      p.activityBtn.click();
      p.setConnected(false);
      rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[1].click();
      p.setConnected(true);
      p.snapshot([newerOffer()]);
      assert.deepEqual(p.sent, [], "the newer offer was never seen by the admin: not declined");
      p.snapshot([offer()]);
      assert.deepEqual(p.sent, [], "and the pending decline is dropped, not kept for later");
      p.setConnected(false);
      rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[1].click();
      p.setConnected(true);
      p.snapshot([]);
      p.snapshot([offer()]);
      assert.deepEqual(p.sent, [], "an offer that went in between drops it too");
    } },
  { name: "AC4: a Decline pressed while disconnected is kept, says so, and is sent when the connection is back",
    run: async function (p) {
      p.snapshot([offer()]);
      p.activityBtn.click();
      p.setConnected(false);
      var button = rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[1];
      button.click();
      assert.deepEqual(p.sent, [], "nothing reached the socket");
      assert.match(button.parentNode.querySelector(".build-update-send-failed").textContent, /Decline will be sent when it reconnects/);
      assert.ok(rowOf(p, "system:build_update_offer:1"), "the row stays");
      p.setConnected(true);
      p.snapshot([offer()]);
      assert.deepEqual(p.sent, [{ type: "build_update_decline", build: OFFER_A }], "sent on the reconnect's snapshot for the same offer, once");
      p.snapshot([offer()]);
      assert.equal(p.sent.length, 1, "and not again");
    } },
  { name: "AC4: the offer's buttons work from the keyboard's click and do not close the tray; Escape still does",
    run: async function (p) {
      p.snapshot([offer()]);
      p.activityBtn.click();
      var restart = rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[0];
      restart.click();
      p.clickAt(restart);
      assert.equal(p.sent.length, 1, "the button sent its request");
      assert.equal(p.isOpen(p.trayPanel), true, "a press inside the row leaves the tray open");
      p.focused.length = 0;
      p.escape();
      assert.equal(p.isOpen(p.trayPanel), false, "Escape closes the tray");
      assert.deepEqual(p.focused, [p.activityBtn]);
    } },
  { name: "AC4: the same offer arriving again (a reconnect's snapshot, a re-issue) leaves one row and the confirm step the operator is reading",
    run: async function (p) {
      p.snapshot([offer()]);
      p.activityBtn.click();
      p.diagnostics.addDiagnostic({
        type: "diagnostic", severity: "warning", source: "build-update", message: "A restart now would end 1 live session.",
        buildUpdate: { token: "tok-again", loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), reason: "sha" },
        actionable: { label: "Restart now", action: "confirm_build_update_restart" },
      });
      p.snapshot([offer()]);
      p.arrive(offer({ updatedAt: 99999 }));
      var rows = p.rows(p.trayPanel).filter(function (r) { return r.getAttribute("data-activity-id") === "system:build_update_offer:1"; });
      assert.equal(rows.length, 1, "one row for one offer");
      assert.deepEqual(rows[0].querySelectorAll(".activity-row-action").map(function (b) { return b.textContent; }), ["Restart now", "Decline"]);
      assert.deepEqual(p.sent, []);
    } },
  { name: "AC4: withdrawing the offer removes its row and its confirm step, and sends nothing",
    run: async function (p) {
      p.snapshot([offer()]);
      p.diagnostics.addDiagnostic({
        type: "diagnostic", severity: "warning", source: "build-update", message: "A restart now would end 1 live session.",
        buildUpdate: { token: "tok-gone", loadedBuildSha: "a".repeat(40), installedBuildSha: "b".repeat(40), reason: "sha" },
        actionable: { label: "Restart now", action: "confirm_build_update_restart" },
      });
      assert.equal(p.offer.buildConfirmHeld(), true);
      p.leave("system:build_update_offer:1");
      assert.equal(p.offer.buildConfirmHeld(), false, "the confirm step went with its offer");
      p.activityBtn.click();
      assert.equal(rowOf(p, "system:build_update_offer:1"), undefined);
      assert.deepEqual(p.sent, [], "withdrawing is local: it asks the server nothing");
    } },
  { name: "AC4: a pending Decline is dropped when the offer is gone by the time the connection is back",
    run: async function (p) {
      p.snapshot([offer()]);
      p.setConnected(false);
      p.activityBtn.click();
      rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[1].click();
      p.setConnected(true);
      p.snapshot([]);
      assert.deepEqual(p.sent, [], "the offer is already withdrawn: nothing to decline");
    } },
  { name: "AC4: Restart asks the daemon to restart, and the row leaves with the offer when the server withdraws it",
    run: async function (p) {
      p.snapshot([offer()]);
      p.activityBtn.click();
      rowOf(p, "system:build_update_offer:1").querySelectorAll(".activity-row-action")[0].click();
      assert.equal(p.sent.length, 1);
      assert.equal(p.sent[0].type, "restart_for_build_update");
      p.leave("system:build_update_offer:1");
      assert.equal(rowOf(p, "system:build_update_offer:1"), undefined);
      assert.equal(shownBadge(p.activityBtn), null);
    } },
  { name: "AC4: after a reload the offer is whatever the snapshot says: gone once declined",
    run: async function (p) {
      p.snapshot([offer()]);
      p.snapshot([]);
      p.activityBtn.click();
      assert.equal(p.rows(p.trayPanel).length, 0);
    } },
  { name: "AC5: no bell, and a diagnostic of any severity draws no toast",
    run: async function (p) {
      assert.equal(global.document.getElementById("notif-center-btn"), null);
      ["info", "warning", "error"].forEach(function (severity, i) {
        p.diagnostics.addDiagnostic({ type: "diagnostic", severity: severity, source: "sev" + i, message: "m" + i });
      });
      assert.equal(p.stack.querySelectorAll(".overlay").length, 0);
      assert.equal(shownBadge(p.diagBtn), "3", "the log still counts");
    } },
  { name: "AC6: a reclaim notice the feed lists is a Recent row here, with its own X",
    run: async function (p) {
      p.snapshot([item({ id: "reclaim:1", source: "task", kind: "reclaim", title: "Session restarted", notifyType: null, category: "system" })]);
      p.activityBtn.click();
      var row = rowOf(p, "reclaim:1");
      assert.ok(row);
      assert.ok(row.querySelector(".list-panel-row-dismiss"));
    } },
  { name: "AC7: the feed gives the service worker its reconcile list: a prompt entry and a reminder entry per waiting prompt",
    run: async function (p) {
      var entries = p.feed.reconcileEntriesOf([prompt("a", { slug: "p", sessionId: "3" }), item(), running("r1")], function (i) { return i.slug + ":" + i.sessionId; });
      assert.deepEqual(entries, [
        { key: null, slug: "p", sessionId: "3", meta: { requestId: "r-a" } },
        { key: null, meta: { reminderKey: "p:3" } },
      ]);
    } },
  { name: "AC8: a resolved prompt leaves the tray and the count with the removal",
    run: async function (p) {
      p.snapshot([prompt("a")]);
      p.leave("a");
      assert.equal(shownBadge(p.activityBtn), null);
      p.activityBtn.click();
      assert.equal(p.rows(p.trayPanel).length, 0);
    } },
  { name: "a sign-in row is a Needs-you row with an X that clears it for this person",
    run: async function (p) {
      var sign = item({ id: "system:auth:1", source: "system", kind: "auth_required", state: "waiting", needsAttention: true,
        notifyType: "auth_required", category: "system", meta: { vendor: "claude" }, title: "Not logged in" });
      p.snapshot([sign]);
      assert.equal(shownBadge(p.activityBtn), "1");
      p.activityBtn.click();
      rowOf(p, "system:auth:1").querySelector(".list-panel-row-dismiss").click();
      assert.deepEqual(p.sent, [{ type: "activity_ack", ids: ["system:auth:1"] }]);
      p.arrive(Object.assign({}, sign, { acked: true, updatedAt: sign.updatedAt + 1 }));
      assert.equal(shownBadge(p.activityBtn), null, "acked, it no longer needs this person");
      assert.equal(rowOf(p, "system:auth:1"), undefined);
    } },
];

ROWS.push({ name: "the store's selectors: sections and count read the same list",
  run: async function (p) {
    var list = [prompt("a"), prompt("b", { acked: true }), running("r"), scheduled("s2", 200), scheduled("s1", 100), item({ id: "n1" }), item({ id: "c1", acked: true })];
    var s = p.feed.sectionsOf(list);
    assert.deepEqual(s.needs.map(function (i) { return i.id; }), ["a"], "an acked prompt is in no section");
    assert.deepEqual(s.scheduled.map(function (i) { return i.id; }), ["s1", "s2"], "soonest first");
    assert.deepEqual(s.recent.map(function (i) { return i.id; }), ["n1"], "a cleared item is in no section");
    assert.equal(p.feed.needsCount(list), 1);
  } });

// The Home view as the page wires it, over the DOM of the current page.
async function homeView() {
  var hub = global.document.createElement("div");
  hub.id = "home-hub";
  hub.className = "hidden";
  global.document.body.appendChild(hub);
  global.history = { pushState: function () {}, replaceState: function () {} };
  global.document.querySelector = function () { return null; };
  var home = await import(dom.moduleUrl("app-home-hub.js"));
  home.initHomeHub();
  return home;
}

ROWS.push({ name: "AC15: with the Home view open, a panel is seen over it, the view stays open, and closing the panel leaves it",
  run: async function (p, t) {
    await p.initPhoneNav();
    var home = await homeView();
    home.showHomeHub();
    var lifted = "#info-panels:has(> .list-panel:not(.hidden))";
    // What the selector of the lifting rule matches.
    var holdsOpenPanel = function () {
      return p.host._children.some(function (c) { return c.classList.contains("list-panel") && !c.classList.contains("hidden"); });
    };
    assert.equal(cssRules.valueAt(STYLES, "#home-hub", "z-index", 1280), "var(--z-nav)");
    for (var width of [1280, 390]) {
      global.window.innerWidth = width;
      for (var row of [["Activity", p.activityBtn, p.trayPanel], ["Diagnostics", p.diagBtn, p.diagPanel]]) {
        if (width === 390) {
          p.moreBtn.click();
          p.moreRow(row[0]).click();
          t.mock.timers.tick(300);
        } else {
          row[1].click();
        }
        var at = row[0] + " at " + width;
        assert.equal(p.isOpen(row[2]), true, at);
        assert.equal(holdsOpenPanel(), true, at);
        assert.equal(cssRules.valueAt(STYLES, lifted, "z-index", width), "calc(var(--z-nav) + 1)", at + ": the column is above the Home view");
        assert.equal(home.isHomeHubVisible(), true, at + ": the Home view stays open");
        p.escape();
        assert.equal(holdsOpenPanel(), false, at + ": the column is back in its layer");
        assert.equal(home.isHomeHubVisible(), true, at + ": and the Home view is as it was");
      }
    }
  } });

ROWS.push({ name: "AC15: Escape closes what is open over the Home view and leaves the view; the next Escape leaves the view",
  run: async function (p) {
    // The registry's own listener is the older one: the order that needs the check
    // to look first.
    p.activityBtn.click();
    p.activityBtn.click();
    var home = await homeView();
    var overlay = await import(dom.moduleUrl("overlay.js"));
    var dialog = global.document.createElement("div");
    global.document.body.appendChild(dialog);
    var over = [
      ["a panel", function () { p.activityBtn.click(); return function () { return p.isOpen(p.trayPanel); }; }],
      ["a dialog", function () {
        overlay.showOverlay({ kind: "modal", el: dialog, retain: true });
        return function () { return p.registry.getTopModal() === dialog; };
      }],
    ];
    for (var row of over) {
      home.showHomeHub();
      var isOpen = row[1]();
      assert.equal(isOpen(), true, row[0]);
      p.escape();
      assert.equal(isOpen(), false, row[0] + " closed");
      assert.equal(home.isHomeHubVisible(), true, row[0] + ": the Home view stays");
      p.escape();
      assert.equal(home.isHomeHubVisible(), false, "with nothing over it, Escape leaves the Home view");
    }
  } });

// The three buttons with a count: how each gets one, and the name it then says.
var COUNTED = [
  { button: "activityBtn", tone: "error", plain: "Activity",
    set: async function (p, n) {
      var list = [];
      for (var i = 0; i < n; i++) list.push(prompt("c" + i));
      p.snapshot(list);
    },
    name: function (n) { return "Activity, " + n + (n === 1 ? " item needs you" : " items need you"); } },
  { button: "diagBtn", tone: "warning", plain: "Diagnostics",
    set: async function (p, n) {
      clearAllOf(p.diagPanel).click();
      for (var i = 0; i < n; i++) p.diagnostics.addDiagnostic({ type: "diagnostic", severity: i ? "info" : "warning", source: "n" + n + "-" + i, message: "m" + i });
    },
    name: function (n) { return "Diagnostics, " + n + (n === 1 ? " entry" : " entries"); } },
  { button: "terminalBtn", tone: "success", plain: "Terminal",
    set: async function (p, n) {
      var tabs = global.document.getElementById("terminal-tabs");
      if (!tabs) {
        tabs = global.document.createElement("div");
        tabs.id = "terminal-tabs";
        global.document.body.appendChild(tabs);
      }
      var terminal = await import(dom.moduleUrl("terminal.js"));
      var list = [];
      for (var i = 0; i < n; i++) list.push({ id: i + 1, title: "t" + i, exited: false });
      terminal.handleTermList({ terminals: list });
    },
    name: function (n) { return "Terminal, " + n + (n === 1 ? " open terminal" : " open terminals"); } },
];

ROWS.push({ name: "AC7, AC8, AC9: the three counts are one badge: a tone each, hidden at zero, 99+ above 99, and the button says the number once",
  run: async function (p) {
    for (var row of COUNTED) {
      var btn = p[row.button];
      await row.set(p, 2);
      assert.equal(shownBadge(btn), "2", row.plain);
      var badge = badgeOf(btn);
      assert.ok(badge.classList.contains("count-badge-" + row.tone), row.plain + " tone");
      assert.equal(badge.getAttribute("aria-hidden"), "true", row.plain);
      assert.equal(btn.getAttribute("aria-label"), row.name(2));
      assert.equal(btn.querySelectorAll("span").length, 1, row.plain + ": the badge and no dot beside it");
      await row.set(p, 1);
      assert.equal(btn.getAttribute("aria-label"), row.name(1));
      await row.set(p, 100);
      assert.equal(shownBadge(btn), "99+", row.plain);
      await row.set(p, 0);
      assert.equal(shownBadge(btn), null, row.plain + ": hidden at zero");
      assert.equal(btn.getAttribute("aria-label"), row.plain);
    }
  } });

ROWS.push({ name: "AC7, AC10: place, size, font and shape are the shared block's alone, and nothing of the old badges is left",
  run: async function () {
    ["position", "top", "right", "min-width", "height", "border-radius", "font-size", "font-family", "font-weight"].forEach(function (prop) {
      assert.notEqual(cssRules.valueAt(STYLES, ".count-badge", prop, 1280), null, ".count-badge " + prop);
    });
    ["neutral", "warning", "error", "success"].forEach(function (tone) {
      var own = cssRules.rules(STYLES).filter(function (r) { return r.selector === ".count-badge-" + tone; });
      assert.equal(own.length, 1, tone);
      assert.deepEqual(own[0].body.split(";").map(function (d) { return d.split(":")[0].trim(); }).filter(Boolean).sort(), ["background", "color"], tone + " is colour only");
    });
    var selectors = cssRules.rules(STYLES).map(function (r) { return r.selector; }).join(",");
    assert.doesNotMatch(selectors, /#terminal-count|#diagnostics-panel-badge|#activity-count|diagnostics-panel-badge|diagnostics-badge-|\.activity-count|\.activity-dot|sticky-notes-count|sticky-notes-toggle|list-panel-group-action|data-acked/);
    var shipped = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8") + fs.readdirSync(path.join(PUBLIC, "modules"))
      .map(function (n) { return /\.js$/.test(n) ? fs.readFileSync(path.join(PUBLIC, "modules", n), "utf8") : ""; }).join("\n");
    assert.doesNotMatch(shipped, /activity-dot|sticky-notes-count|sticky-notes-toggle|activity_ack_all|clearableRecentIds|list-panel-group-action|data-acked|mobile-terminal-count/);
  } });

// AC11: each More row, by each way of closing the panel it opens.
ROWS.push({ name: "AC11: a More row closes More and opens its panel as the sheet; closing it leaves focus on the More button",
  run: async function (p, t) {
    global.window.innerWidth = 390;
    await p.initPhoneNav();
    var home = await homeView();
    home.showHomeHub();
    var rows = [["Activity", p.trayPanel], ["Diagnostics", p.diagPanel]];
    for (var i = 0; i < rows.length; i++) {
      var panel = rows[i][1];
      for (var close of ["control", "escape"]) {
        p.moreBtn.click();
        assert.ok(p.moreRow(rows[i][0]), "More has a row for " + rows[i][0]);
        p.moreRow(rows[i][0]).click();
        t.mock.timers.tick(300);
        assert.equal(p.sheet.classList.contains("hidden"), true, "More closed");
        assert.equal(p.isOpen(panel), true, rows[i][0] + " is open");
        assert.equal(panel.getAttribute("data-presentation"), "sheet");
        assert.equal(home.isHomeHubVisible(), true, "the Home view stays open under the sheet");
        p.focused.length = 0;
        if (close === "escape") p.escape(); else panel.querySelector(".overlay-close").click();
        assert.equal(p.isOpen(panel), false);
        assert.deepEqual(p.focused, [p.moreBtn], close + ": the header button is not on the page");
      }
      // The browser's Back closes an open menu through the registry.
      p.moreBtn.click();
      p.moreRow(rows[i][0]).click();
      t.mock.timers.tick(300);
      assert.equal(p.registry.closeTopBlockingOverlay(), true, "Back is taken by the panel");
      assert.equal(p.isOpen(panel), false);
    }
  } });

ROWS.push({ name: "AC12: the More button carries the count and says it while something needs the person, and More's Activity row too",
  run: async function (p, t) {
    global.window.innerWidth = 390;
    await p.initPhoneNav();
    assert.equal(shownBadge(p.moreBtn), null);
    p.snapshot([prompt("a"), signIn("s"), item()]);
    assert.equal(shownBadge(p.moreBtn), "2");
    assert.equal(p.moreBtn.getAttribute("aria-label"), "More, 2 items need you");
    p.moreBtn.click();
    var row = p.moreRow("Activity");
    assert.equal(shownBadge(row), "2");
    assert.equal(row.getAttribute("aria-label"), "Activity, 2 items need you");
    p.leave("a");
    assert.equal(shownBadge(row), "1", "the open sheet's row follows");
    p.leave("s");
    assert.equal(shownBadge(p.moreBtn), null);
    assert.equal(p.moreBtn.getAttribute("aria-label"), "More");
    assert.equal(row.getAttribute("aria-label"), "Activity");
  } });

ROWS.forEach(function (row) {
  test(row.name, async function (t) {
    var p = await page(t);
    await row.run(p, t);
  });
});

test("the module is in the page's client files and under the size ceiling", function () {
  ["activity-tray.js", "activity-rows.js", "activity-indicator.js", "activity-item.js", "activity-feed-store.js", "build-offer.js", "login-command.js"].forEach(function (name) {
    var text = fs.readFileSync(path.join(__dirname, "..", "lib", "public", "modules", name), "utf8");
    assert.ok(text.split("\n").length < 500, name + " stays under 500 lines");
  });
});
