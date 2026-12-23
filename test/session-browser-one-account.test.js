// A console with one account has no doubt whose browser is meant: a session
// without an owner, as the command line, a trigger or a schedule opens it, uses
// it, whether the console is stored as multi-user or not.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var harness = require("./access-harness");
var {
  standIns, browser, openSession, claudeTurn, codexTurn, bridge, bridgeNames, callTool,
} = require("./helpers/session-browser");

var H = null;
var realLog = console.log;

test.before(async function () {
  console.log = function () {};
  H = await harness.start({
    users: [{ key: "only", username: "only", role: "admin" }],
    projects: [{ slug: "solo", visibility: "public" }],
    beforeServer: standIns,
    serverOpts: { onGetProjectMcpServers: function () { return ["srv"]; } },
  });
});

test.after(async function () {
  console.log = realLog;
  if (H) await H.stop();
});

test("a session without an owner has the browser of a console with one account", async function () {
  var usersFile = path.join(H.home, "console", "users.json");
  for (var multiUser of [true, false]) {
    var stored = JSON.parse(fs.readFileSync(usersFile, "utf8"));
    stored.multiUser = multiUser;
    fs.writeFileSync(usersFile, JSON.stringify(stored));
    var own = await browser(H, "solo", "only", "only");
    var queryOpts = await claudeTurn(H, "solo", openSession(H, "solo", null, "claude"));
    assert.equal((await callTool(queryOpts, "clay-browser", "browser_read_page", { tabId: 7 })).direct, "page of only", "multi-user " + multiUser);
    var codex = await codexTurn(H, "solo", openSession(H, "solo", null, "codex"));
    assert.ok((await bridgeNames(H, "solo", codex.credential)).indexOf("clay-browser/browser_read_page") !== -1, "multi-user " + multiUser);
    var viaBridge = await bridge(H, "solo", codex.credential, { action: "call_tool", server: "clay-browser", tool: "browser_read_page", args: { tabId: 7 } });
    assert.equal(viaBridge.body.result && viaBridge.body.result.content[0].text, "page of only", "multi-user " + multiUser);
    own.ws.close();
    await harness.settle(150);
  }
});
