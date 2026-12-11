"use strict";
// What the session MCP and extensibility payloads may carry out of a user's
// configuration, the bound on a tool's _meta, and the order and reach of the MCP
// state the server sends. Pure rows for the redaction, then the real runtime
// handler over a fake SDK Query for the rest.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");
var world = require("./prompt-harness-world");
var claudeAdapter = require("../lib/yoke/adapters/claude");
var runtimeControl = require("../lib/yoke/adapters/claude-runtime-control");
var hooksRead = require("../lib/yoke/adapters/claude-hooks-read");
var { redactText, safeOrigin } = require("../lib/config-redact");
var { attachSessionRuntime } = require("../lib/project-session-runtime");

var queue = { push: function () {}, end: function () {} };

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// --- Redaction -----------------------------------------------------------------

var redactRows = [
  { name: "a token in the path of an endpoint is dropped with the path", input: "https://mcp.example.com/t/PATHSECRET12345/sse", secret: "PATHSECRET12345", fn: safeOrigin, want: "https://mcp.example.com" },
  { name: "userinfo, port, query and fragment: only scheme, host and port remain", input: "http://u:PWSECRET@h.example.com:8080/a?token=QSECRET#FRAGSECRET", secret: "SECRET", fn: safeOrigin, want: "http://h.example.com:8080" },
  { name: "a value after a secret-looking key is masked in a command", input: "API_KEY=CMDSECRET9 deploy.sh --db-password=PWSECRET2 --name=ok", secret: "SECRET", fn: redactText, want: "API_KEY=[redacted] deploy.sh --db-password=[redacted] --name=ok" },
  { name: "a URL with a query token inside a command is cut to its origin", input: "curl https://h.example.com/p?token=QSECRET9 -s", secret: "QSECRET9", fn: redactText, want: "curl https://h.example.com -s" },
  { name: "a bearer value is masked", input: "curl -H 'Authorization: Bearer BEARERSECRET1' host", secret: "BEARERSECRET1", fn: redactText },
  { name: "a Basic value of letters alone is masked", input: "send Basic dXNlcjpwYXNz now", secret: "dXNlcjpwYXNz", fn: redactText, want: "send Basic [redacted] now" },
  { name: "credential flags are masked, space or = separated", input: "run --token TOKSECRET1 --api-key=KEYSECRET1 --apikey KEYSECRET2 --password 'PW SECRET3' --secret SSECRET4 --auth AUTHSECRET5 --name ok", secret: "SECRET", fn: redactText, want: "run --token [redacted] --api-key=[redacted] --apikey [redacted] --password [redacted] --secret [redacted] --auth [redacted] --name ok" },
  { name: "a flag followed by another flag masks nothing", input: "run --token --name ok", secret: "\u0000", fn: redactText, want: "run --token --name ok" },
  { name: "an Authorization header value is masked after -H and --header", input: "curl -H \"Authorization: Token HDRSECRET1\" --header 'Authorization: Basic HDRSECRET2' u", secret: "HDRSECRET", fn: redactText },
  { name: "a JWT-shaped run is masked", input: "send eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sigSECRETpart now", secret: "sigSECRETpart", fn: redactText },
  { name: "a long hex run is masked", input: "notify 0123456789abcdef0123456789abcdef0123 done", secret: "0123456789abcdef", fn: redactText },
  { name: "an ordinary command and path are left readable", input: "/usr/local/bin/audit-user.sh --level high", secret: "\u0000", fn: redactText, want: "/usr/local/bin/audit-user.sh --level high" },
];

redactRows.forEach(function (row) {
  test("redaction: " + row.name, function () {
    var out = row.fn(row.input);
    assert.equal(out.indexOf(row.secret), -1, "the secret survived: " + out);
    if (row.want) assert.equal(out, row.want);
  });
});

// --- Redaction where the payloads are shaped -----------------------------------

test("configuration content is not sent: an MCP endpoint is an origin, a stdio command and a plugin path are absent, error text is redacted", async function () {
  var q = {
    mcpServerStatus: function () {
      return Promise.resolve([
        { name: "a", status: "failed", error: "connect https://a.example.com/x?token=ERRSECRET1 refused", config: { type: "http", url: "https://a.example.com/t/PATHSECRET12345/sse" } },
        { name: "b", status: "connected", config: { type: "stdio", command: "node srv.js --api-key=CMDSECRET1" } },
      ]);
    },
    reloadPlugins: function () {
      return Promise.resolve({ plugins: [
        { name: "p", source: "git+https://u:GITSECRET1@git.example.com/r.git" },
        { name: "q", source: "/home/u/plugins/q-PATHSECRET2" },
        { name: "m", source: "marketplace" },
      ], error_count: 0, mcpServers: [] });
    },
  };
  var status = await runtimeControl.run(q, "mcpServerStatus", {});
  var plugins = await runtimeControl.run(q, "reloadPlugins", {});
  var wire = JSON.stringify([status, plugins]);
  ["ERRSECRET1", "PATHSECRET12345", "CMDSECRET1", "GITSECRET1", "PATHSECRET2", "node srv.js"].forEach(function (s) { assert.equal(wire.indexOf(s), -1, s); });
  assert.equal(status.servers[0].endpoint, "https://a.example.com");
  assert.equal(status.servers[1].endpoint, null, "a stdio server has no command line on the wire");
  assert.deepEqual(plugins.plugins.map(function (p) { return p.source; }), ["remote", "local", "marketplace"]);
});

test("a tool annotation the server did not declare stays absent, not false", async function () {
  var q = {
    mcpServerStatus: function () {
      return Promise.resolve([{ name: "a", status: "connected", tools: [{ name: "t", annotations: { readOnly: true } }] }]);
    },
  };
  var annotations = (await runtimeControl.run(q, "mcpServerStatus", {})).servers[0].tools[0].annotations;
  assert.deepEqual(annotations, { readOnly: true });
});

test("a hook's command, prompt and condition arguments are not sent; a URL is its origin", function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "clagentic-hooks-redact-"));
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [
      { type: "command", command: "TOKEN=HOOKSECRET1 notify.sh", if: "Bash(deploy --key IFSECRET1)" },
      { type: "http", url: "https://hooks.example.com/in?key=URLSECRET1", if: "Edit" },
      { type: "prompt", prompt: "Check it, auth Bearer PROMPTSECRET1 and https://p.example.com/z?t=PQSECRET1" },
    ] }] } }));
    var read = hooksRead.readHooks({ cwd: null, env: { CLAUDE_CONFIG_DIR: dir } });
    var hooks = read.scopes[0].hooks;
    assert.equal(hooks[0].configured, true);
    assert.equal(hooks[0].condition, null, "a condition with an argument pattern is omitted");
    assert.equal(hooks[1].endpoint, "https://hooks.example.com");
    assert.equal(hooks[1].condition, "Edit");
    assert.equal(hooks[2].endpoint, null);
    var wire = JSON.stringify(read);
    ["HOOKSECRET1", "URLSECRET1", "PROMPTSECRET1", "PQSECRET1", "IFSECRET1", "notify.sh"].forEach(function (s) { assert.equal(wire.indexOf(s), -1, s); });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool's _meta is bounded: a small one is kept (redacted), a large one becomes a marker with a preview", async function () {
  var big = { blob: "x ".repeat(5000) };
  var q = {
    mcpServerStatus: function () {
      return Promise.resolve([{ name: "a", status: "connected", tools: [
        { name: "small", _meta: { ui: { resourceUri: "ui://files/read", secret: "token=METASECRET1" } } },
        { name: "large", _meta: big },
      ] }]);
    },
  };
  var tools = (await runtimeControl.run(q, "mcpServerStatus", {})).servers[0].tools;
  assert.equal(tools[0]._meta.ui.resourceUri, "ui://files/read", "a resource URI keeps its path");
  assert.equal(JSON.stringify(tools[0]._meta).indexOf("METASECRET1"), -1);
  assert.equal(tools[1]._meta.truncated, true);
  assert.ok(JSON.stringify(tools[1]._meta).length < 2000);
});

// --- The state the server sends -------------------------------------------------

function fakeServers() {
  var servers = [{ name: "files", status: "connected", config: { type: "stdio", command: "npx" } }];
  var q = {
    servers: servers,
    statusCalls: 0,
    // The first read is slow and keeps the picture it took, as a read that
    // overtakes a later change would.
    mcpServerStatus: function () {
      q.statusCalls += 1;
      var snap = JSON.parse(JSON.stringify(servers));
      return q.statusCalls === 1 ? wait(40).then(function () { return snap; }) : Promise.resolve(snap);
    },
    toggleMcpServer: function (name, enabled) {
      servers[0].status = enabled ? "connected" : "disabled";
      return Promise.resolve();
    },
    setMcpServers: function (set) {
      servers.push({ name: Object.keys(set)[0], status: "connected", source: "dynamic", config: { type: "stdio", command: "x" } });
      return Promise.reject(new Error("the CLI stopped after starting it"));
    },
  };
  return q;
}

async function runtimeLane(fn) {
  await world.withServer(async function (server) {
    server.sm.defaultVendor = "claude";
    var q = fakeServers();
    server.session.queryInstance = claudeAdapter._test_createQueryHandle(q, queue, null, {});
    var seen = { to: [], session: [], others: [] };
    var sm = Object.create(server.sm, { sendToSession: { value: function (s, obj) { seen.session.push(obj); } } });
    var runtime = attachSessionRuntime({
      sm: sm,
      sendTo: function (ws, obj) { seen.to.push(obj); },
      sendToSessionOthers: function (ws, id, obj) { seen.others.push(obj); },
      getSessionForWs: function () { return server.session; },
      projectAccess: server.handlerContext.projectAccess,
      adapter: server.adapter,
      cwd: server.home,
    });
    var c = world.client();
    c.ws._clagenticAuthenticated = true;
    await fn({ q: q, runtime: runtime, ws: c.ws, seen: seen });
  });
}

test("an older MCP snapshot is never sent after a newer one: the state is read in the queue", function () {
  return runtimeLane(async function (t) {
    t.runtime.handleRuntimeMessage(t.ws, { type: "session_mcp_request", action: "toggle", name: "files", enabled: false });
    t.runtime.handleRuntimeMessage(t.ws, { type: "session_mcp_request", action: "toggle", name: "files", enabled: true });
    await wait(150);
    assert.equal(t.seen.session.length, 2);
    assert.equal(t.seen.session[0].servers[0].status, "disabled");
    assert.equal(t.seen.session[1].servers[0].status, "connected", "the last picture sent is the last change");
  });
});

test("a change that fails after part of its work sends the recovered list to every client, the error to the asker", function () {
  return runtimeLane(async function (t) {
    t.runtime.handleRuntimeMessage(t.ws, { type: "session_mcp_request", action: "add", name: "docs", config: { type: "stdio", command: "x" } });
    await wait(150);
    assert.equal(t.seen.others.length, 1, "the other clients of the session");
    assert.equal(t.seen.others[0].error, undefined);
    assert.deepEqual(t.seen.others[0].servers.map(function (s) { return s.name; }), ["files", "docs"]);
    assert.match(t.seen.to[0].error, /stopped after starting/);
    assert.equal(t.seen.to[0].servers.length, 2, "the asker's list is the recovered one");
  });
});
