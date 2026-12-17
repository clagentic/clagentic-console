"use strict";

// A permission prompt carries tool input, so what a page is shown of it (its
// feed item, drawn as the prompt banner and its Needs-you row) follows the push
// audience (lib/push-audience.js): live (activity_changed) and on connect
// (activity_snapshot).

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

process.env.CLAGENTIC_CONSOLE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-banner-audience-"));

var { notifyFor } = require("../lib/notify");
var testFeed = require("./helpers/test-feed");

// Every viewer is a connection of the feed; what each is sent is recorded.
var VIEWERS = ["admin-1", "alice", "bob", null];

function world(multi) {
  var live = [];
  var connections = VIEWERS.map(function (userId) {
    return {
      userId: userId,
      ws: { readyState: 1, send: function (raw) { live.push({ to: userId, msg: JSON.parse(raw) }); } },
    };
  });
  var feed = testFeed.installFeed({
    isMultiUser: function () { return multi; },
    listAdmins: function () { return ["admin-1"]; },
    forEachConnection: function (fn) {
      connections.forEach(function (c) { fn(c.ws, { userId: c.userId, proof: { authenticated: true } }); });
    },
    viewerOf: function (ws) {
      return { userId: connections.filter(function (c) { return c.ws === ws; })[0].userId, proof: { authenticated: true } };
    },
  });
  function request(ownerId) {
    notifyFor(null).notify("permission_request", { slug: "proj", sessionId: "s1", requestId: "r-" + Math.random() }, {
      push: { title: "Run Bash", body: "" },
      banner: { title: "Run Bash", toolName: "Bash", toolInput: { command: "cat secrets" } },
    }, { ownerId: ownerId || null, isMultiUser: function () { return multi; }, listAdmins: function () { return ["admin-1"]; } });
    feed.flush();
  }
  // What a connecting viewer's snapshot holds of prompts.
  function connect(userId) {
    var snapshot = null;
    var c = connections.filter(function (x) { return x.userId === userId; })[0];
    feed.connect(c.ws, function (ws, msg) { snapshot = msg; });
    // The snapshot is also what the service worker's reconcile judges a push against: it is stamped.
    assert.equal(typeof snapshot.at, "number");
    return snapshot.items.filter(function (i) { return i.source === "prompt"; }).length;
  }
  function recipients() {
    return live.filter(function (l) { return l.msg.type === "activity_changed" && l.msg.upserts.length; }).map(function (l) { return l.to; });
  }
  // A viewer pressing X on the prompt's item: what each viewer is then told.
  function ack(userId) {
    var id = feed.list(function (i) { return i.source === "prompt"; })[0].id;
    var c = connections.filter(function (x) { return x.userId === userId; })[0];
    live.length = 0;
    feed.handleMessage(c.ws, { type: "activity_ack", ids: [id] });
    feed.flush();
    return live.filter(function (l) { return l.msg.type === "activity_changed"; }).map(function (l) { return l.to; }).sort();
  }
  return { request: request, connect: connect, recipients: recipients, ack: ack, done: function () { return testFeed.removeFeed(feed); } };
}

var ROWS = [
  {
    name: "multi-user, ownerless: the admins get the prompt, a non-admin neither live nor on connect",
    multi: true, owner: null, live: ["admin-1"], connect: { "admin-1": 1, alice: 0, bob: 0, anonymous: 0 },
    ack: { bob: [], "admin-1": ["admin-1"] },
  },
  {
    name: "multi-user, owned: the owner gets the prompt, another user neither live nor on connect",
    multi: true, owner: "alice", live: ["alice"], connect: { alice: 1, bob: 0, "admin-1": 0 },
    ack: { bob: [], "admin-1": [], alice: ["alice"] },
  },
  {
    name: "single-user, ownerless: shown to every connection, as before",
    multi: false, owner: null, live: ["admin-1", "alice", "bob", null], connect: { anonymous: 1, bob: 1 },
  },
];

ROWS.forEach(function (row) {
  test(row.name, async function () {
    var w = world(row.multi);
    try {
      w.request(row.owner);
      assert.deepEqual(w.recipients().sort(), row.live.slice().sort());
      Object.keys(row.connect).forEach(function (who) {
        assert.equal(w.connect(who === "anonymous" ? null : who), row.connect[who], who + " on connect");
      });
      // Clearing it follows the same audience: a viewer who may not see the item
      // changes and is told nothing; one who may is told on their own devices.
      if (row.ack) {
        Object.keys(row.ack).forEach(function (who) {
          assert.deepEqual(w.ack(who === "anonymous" ? null : who), row.ack[who], who + " pressing X");
        });
      }
    } finally {
      await w.done();
    }
  });
});
