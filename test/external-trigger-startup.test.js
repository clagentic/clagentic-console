// A trigger file dropped while the daemon was down, through the real start
// order: createServer (which runs the startup scan) first, addProject after it.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");

var H = null;
var triggersDir = null;

var TRIGGER = {
  version: 2,
  id: "dropped-while-down",
  projectSlug: "p",
  sessionId: "cli-waiting-session",
  initialPrompt: "written before the daemon started",
  createdAt: new Date().toISOString(),
};

test.before(async function () {
  H = await harness.start({
    multiUser: false,
    users: [],
    projects: [{ slug: "p" }],
    serverOpts: { isMultiUser: function () { return false; } },
    beforeServer: function () {
      triggersDir = require("../lib/config").EXTERNAL_TRIGGERS_DIR;
      fs.mkdirSync(triggersDir, { recursive: true });
      fs.writeFileSync(path.join(triggersDir, TRIGGER.id + ".json"), JSON.stringify(TRIGGER));
    },
  });
});

test.after(async function () {
  await H.stop();
});

test("a trigger file present before the daemon starts is delivered once its project is added", async function () {
  var ctx = null;
  H.relay.forEachProject(function (c, slug) { if (slug === "p") ctx = c; });
  var session = ctx.getSessionManager().createSessionRaw({});
  session.cliSessionId = TRIGGER.sessionId;
  session.queryInstance = { close: function () {} };
  var pushed = [];
  // The vendor process is the only thing replaced.
  ctx.sdk.pushMessage = function (s, text) { pushed.push(text); };

  var file = path.join(triggersDir, TRIGGER.id + ".json");
  var archived = path.join(triggersDir, "processed", TRIGGER.id + ".json");
  // A second file makes the watcher scan now instead of at the 30 s poll; the
  // second round shows the delivered trigger is not delivered again.
  for (var round = 0; round < 2; round++) {
    fs.writeFileSync(path.join(triggersDir, "poke-" + round + ".json"), "x");
    await harness.settle(600);
  }

  assert.deepEqual(pushed, [TRIGGER.initialPrompt]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(JSON.parse(fs.readFileSync(archived, "utf8")).result.result, "delivered");
});
