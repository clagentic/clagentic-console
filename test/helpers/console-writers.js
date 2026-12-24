"use strict";
// The writers of the console that need its dependencies, run in a process of
// their own from this checkout, on the home CLAGENTIC_CONSOLE_HOME names:
//
//   node console-writers.js <project folder>
//
// Each is reached the way the console reaches it.

var path = require("path");

var LIB = path.join(__dirname, "..", "..", "lib");

function lib(name) {
  return require(path.join(LIB, name));
}

var project = process.argv[2];

// The list of a session's context sources, as the page sends it.
var context = lib("project").createProjectContext({
  cwd: project, slug: "row", title: "row", debug: false, currentVersion: "0.0.0",
  // The server attaches this one for all projects; it takes no part here.
  notificationsModule: { handleNotificationMessage: function () { return false; } },
});
context.handleMessage({ readyState: 1, send: function () {} }, { type: "context_sources_save", active: ["tab:1"] });

// The keys made at the first start and a subscription a browser sends.
var push = lib("push").initPush();
push.addSubscription({ endpoint: "https://push.invalid/row", keys: { p256dh: "k", auth: "a" } }, null, "person");

// The token a sign-in makes.
var auth = lib("server-auth").attachAuth({ users: lib("users"), smtp: null, pages: require(path.join(LIB, "pages")), osUsers: true });
auth.createMultiUserSession("person", { headers: {}, socket: {} });

Promise.resolve(push.flush()).then(function () {
  // The writes above are queued; this one is queued after them.
  return lib("store").writeJson("last-write.json", {});
}).then(function () {
  process.exit(0);
});
