"use strict";
// A finished turn is announced (a feed row of the turn and a push) only when a
// person started it. A scheduled firing, a loop iteration and an external trigger
// announce nothing: nobody is waiting on them. The real bridge takes the turn in
// through its entry points with each initiator, the real message processor ends
// it, the push is a spy and the feed is a real one.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var { INITIATORS } = require("../lib/turn-initiator");
var testFeed = require("./helpers/test-feed");

function tick() { return new Promise(function (resolve) { setImmediate(resolve); }); }
async function settle() { for (var i = 0; i < 6; i++) await tick(); }

// A query the bridge can run over: the test feeds it the turn's result frame.
function fakeQuery() {
  var inbox = [];
  var waiting = null;
  function deliver(item) {
    if (waiting) { var w = waiting; waiting = null; w.resolve(item); }
    else inbox.push(item);
  }
  return {
    _adapterState: null,
    [Symbol.asyncIterator]: function () {
      return {
        next: function () {
          if (inbox.length) return Promise.resolve(inbox.shift());
          return new Promise(function (resolve) { waiting = { resolve: resolve }; });
        },
      };
    },
    pushMessage: function () {},
    endInput: function () {},
    close: function () { deliver({ value: undefined, done: true }); },
    abort: function () { deliver({ value: undefined, done: true }); },
    emit: function (frame) { deliver({ value: frame, done: false }); },
  };
}

var world = null;

test.before(function () {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "turn-end-notify-"));
  process.env.CLAGENTIC_HOME = tmpHome;
  ["../lib/config", "../lib/sessions", "../lib/utils"].forEach(function (m) { delete require.cache[require.resolve(m)]; });
  var noop = function () {};
  var sm = require("../lib/sessions").createSessionManager({ cwd: tmpHome, send: noop, sendTo: noop, sendEach: noop });
  world = { tmpHome: tmpHome, sm: sm };
});

// One turn: `enter` hands the bridge the turn's message(s), then the agent ends it.
async function runTurn(enter) {
  var query = fakeQuery();
  var announced = { pushes: [] };
  var feed = testFeed.installFeed();
  try {
    return await runTurnOn(feed, enter, query, announced);
  } finally {
    testFeed.removeFeed(feed);
  }
}

async function runTurnOn(feed, enter, query, announced) {
  var adapter = {
    vendor: "claude",
    createQuery: function () { return Promise.resolve(query); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
    generateTitle: null, renameSession: null, forkSession: null,
  };
  var modPath = require.resolve("../lib/sdk-bridge");
  delete require.cache[modPath];
  var { createSDKBridge } = require("../lib/sdk-bridge");
  var bridge = createSDKBridge({
    cwd: world.tmpHome, slug: "p", sessionManager: world.sm, send: function () {},
    adapter: adapter, adapters: { claude: adapter }, onProcessingChanged: function () {}, getConfig: null,
    pushModule: {
      sendPush: function (p) { announced.pushes.push(p.type); },
      sendPushToUser: function (u, p) { announced.pushes.push(p.type); },
    },
  });
  var session = world.sm.createSessionRaw({});
  session.vendor = "claude";
  session.title = "t";
  // An owned session: its owner is who the push goes to.
  session.ownerId = "owner-1";
  await enter(bridge, session);
  query.emit({ yokeType: "result" });
  await settle();
  var rows = feed.list(function (item) { return item.notifyType === "response_done"; }).length;
  return {
    rows: rows,
    pushes: announced.pushes.filter(function (t) { return t === "response_done"; }).length,
  };
}

var ROWS = [
  { name: "a typed message", announced: true,
    enter: function (b, s) { return b.startQuery(s, "hi", null, null, INITIATORS.HUMAN); } },
  { name: "a turn whose entry names no initiator", announced: true,
    enter: function (b, s) { return b.startQuery(s, "hi", null, null); } },
  { name: "a scheduled message the person sent now", announced: true,
    enter: function (b, s) { return b.startQuery(s, "hi", null, null, INITIATORS.SCHEDULED_NOW); } },
  { name: "a scheduled input firing", announced: false,
    enter: function (b, s) { return b.startQuery(s, "wake", null, null, INITIATORS.SCHEDULED); } },
  { name: "a loop iteration", announced: false,
    enter: function (b, s) { return b.startQuery(s, "again", null, null, INITIATORS.LOOP); } },
  { name: "an external trigger", announced: false,
    enter: function (b, s) { return b.startQuery(s, "ping", null, null, INITIATORS.TRIGGER); } },
  { name: "a trigger's turn a person then typed into", announced: true,
    enter: async function (b, s) {
      await b.startQuery(s, "ping", null, null, INITIATORS.TRIGGER);
      b.pushMessage(s, "and also this", null, INITIATORS.HUMAN);
    } },
];

ROWS.forEach(function (row) {
  test("AC4: the end of " + row.name + (row.announced ? " is announced" : " raises no announced row and no push"), async function () {
    var got = await runTurn(row.enter);
    var want = row.announced ? 1 : 0;
    assert.equal(got.rows, want, "feed row");
    assert.equal(got.pushes, want, "push");
  });
});
