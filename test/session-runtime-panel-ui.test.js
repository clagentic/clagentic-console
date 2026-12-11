"use strict";
// The client side of the session MCP and extensibility dialog, on the real module
// over the hand-built DOM: each half is drawn from the state the server sent, its
// controls send the requests the server expects, and an agent without the
// capability gets no tool, no dialog and no message.

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");

async function load(t, storeInit) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dom.setupGlobals();
  var storeMod = await import(dom.moduleUrl("store.js"));
  storeMod.createStore(Object.assign({ activeSessionId: 3 }, storeInit || {}));
  var refWs = await import(dom.moduleUrl("ws-ref.js"));
  var wire = [];
  refWs.setWs({ readyState: 1, send: function (body) { wire.push(JSON.parse(body)); } });
  var panel = await import(dom.moduleUrl("session-runtime-panel.js"));
  return { store: storeMod.store, panel: panel, wire: wire };
}

function host(sent, pending) {
  return { send: function (type, body) { sent.push(Object.assign({ type: type }, body)); return true; }, pending: !!pending };
}

function server(name, status, extra) {
  return Object.assign({
    name: name, status: status, error: null, scope: "project", source: "project", serverInfo: null,
    transport: "stdio", endpoint: "npx", tools: [{ name: "t", description: "" }], sessionScoped: false,
  }, extra || {});
}

function claude() {
  return { currentVendor: "claude", vendorRegistry: [{ id: "claude", capabilities: { mcpRuntime: true, extensibility: true } }] };
}

function codex() {
  return { currentVendor: "codex", vendorRegistry: [{ id: "codex", capabilities: { mcpRuntime: false, extensibility: false } }] };
}

var mcpRows = [
  {
    name: "each server shows its name, status, error and tool count; a failed one shows its error",
    state: { servers: [server("files", "connected"), server("remote", "failed", { error: "connect ECONNREFUSED", transport: "http", endpoint: "https://x.example/mcp" })] },
    check: function (c) {
      var rows = c.querySelectorAll(".srt-server");
      assert.deepEqual(rows.map(function (r) { return r.dataset.serverName; }), ["files", "remote"]);
      assert.equal(rows[0].querySelector(".srt-server-status").textContent, "Connected");
      assert.equal(rows[1].querySelector(".srt-server-status").textContent, "Failed");
      assert.equal(rows[1].querySelector(".srt-server-error").textContent, "connect ECONNREFUSED");
      assert.match(rows[0].querySelector(".srt-server-meta").textContent, /1 tool$/);
      assert.equal(rows[0].querySelector(".srt-server-error"), null);
    },
  },
  {
    name: "Reconnect and Disable send the control for that server; a disabled server offers Enable",
    state: { servers: [server("files", "connected"), server("off", "disabled")] },
    check: function (c, sent) {
      var rows = c.querySelectorAll(".srt-server");
      rows[0].querySelector(".srt-reconnect").click();
      rows[0].querySelector(".srt-toggle").click();
      assert.equal(rows[1].querySelector(".srt-toggle").textContent, "Enable");
      rows[1].querySelector(".srt-toggle").click();
      assert.deepEqual(sent, [
        { type: "session_mcp_request", action: "reconnect", name: "files" },
        { type: "session_mcp_request", action: "toggle", name: "files", enabled: false },
        { type: "session_mcp_request", action: "toggle", name: "off", enabled: true },
      ]);
    },
  },
  {
    name: "only a session-scoped server can be removed, and Remove sends it",
    state: { servers: [server("files", "connected"), server("docs", "connected", { sessionScoped: true })] },
    check: function (c, sent) {
      var rows = c.querySelectorAll(".srt-server");
      assert.equal(rows[0].querySelector(".srt-remove"), null);
      rows[1].querySelector(".srt-remove").click();
      assert.deepEqual(sent, [{ type: "session_mcp_request", action: "remove", name: "docs" }]);
    },
  },
  {
    name: "while a request is in flight every control is off, so a second click cannot race it",
    state: { servers: [server("files", "connected", { sessionScoped: true })] },
    pending: true,
    check: function (c, sent) {
      c.querySelectorAll("button").forEach(function (b) { assert.equal(b.disabled, true, b.className); });
      c.querySelector(".srt-reconnect").click();
      assert.deepEqual(sent, []);
    },
  },
  {
    name: "the add form sends a stdio server with its arguments and environment",
    state: { servers: [] },
    check: function (c, sent) {
      c.querySelector(".srt-add-name").value = " docs ";
      c.querySelector(".srt-add-command").value = "npx";
      c.querySelector(".srt-add-args").value = "-y\n docs-server \n";
      c.querySelector(".srt-add-env").value = "TOKEN=abc=def";
      c.querySelector(".srt-add-submit").click();
      assert.deepEqual(sent, [{ type: "session_mcp_request", action: "add", name: "docs", config: { type: "stdio", command: "npx", args: ["-y", "docs-server"], env: { TOKEN: "abc=def" } } }]);
    },
  },
  {
    name: "the add form sends a remote server with its headers; a malformed line is said and nothing is sent",
    state: { servers: [] },
    check: function (c, sent) {
      c.querySelector(".srt-add-name").value = "remote";
      c.querySelector(".srt-add-type").value = "http";
      c.querySelector(".srt-add-url").value = "https://x.example/mcp";
      c.querySelector(".srt-add-headers").value = "no separator here";
      c.querySelector(".srt-add-submit").click();
      assert.deepEqual(sent, []);
      assert.match(c.querySelector(".srt-add-error").textContent, /Name: value/);
      c.querySelector(".srt-add-headers").value = "X-Key: v";
      c.querySelector(".srt-add-submit").click();
      assert.deepEqual(sent[0].config, { type: "http", url: "https://x.example/mcp", headers: { "X-Key": "v" } });
    },
  },
  {
    name: "an error is shown with the list the server sent beside it, and a result's connection errors are listed",
    state: { servers: [server("files", "connected")], error: "Only the owner", result: { added: [], removed: [], errors: { docs: "spawn failed" } } },
    check: function (c) {
      var text = c.querySelectorAll(".srt-error").map(function (n) { return n.textContent; });
      assert.deepEqual(text, ["Only the owner", "docs: spawn failed"]);
      assert.equal(c.querySelectorAll(".srt-server").length, 1);
    },
  },
  {
    name: "before the server has answered the section says it is loading and offers no control but Refresh",
    state: null,
    check: function (c) {
      assert.equal(c.querySelectorAll("button").length, 1);
      assert.match(c.textContent, /Loading/);
    },
  },
];

mcpRows.forEach(function (row) {
  test("mcp: " + row.name, async function (t) {
    var env = await load(t, claude());
    var c = new dom.FakeElement("div");
    var sent = [];
    env.panel.renderMcpSection(c, row.state, host(sent, row.pending));
    row.check(c, sent);
  });
});

var EXT_STATE = {
  live: true,
  plugins: [{ name: "lint-tools", version: "2.0.1", source: "marketplace" }],
  pluginErrors: [{ plugin: "broken@market", message: "failed to load" }],
  outputStyle: "concise",
  styles: ["default", "concise"],
  hooks: { scopes: [
    { scope: "user", disabled: false, error: null, hooks: [{ scope: "user", event: "PreToolUse", matcher: "Bash", type: "command", configured: true, endpoint: null }] },
    { scope: "project", disabled: true, error: null, hooks: [] },
    { scope: "local", disabled: false, error: "The settings file is not valid JSON.", hooks: [] },
  ] },
};

var extRows = [
  {
    name: "lists plugins and their errors, the styles with the selected one, and hooks by scope",
    state: EXT_STATE,
    check: function (c) {
      assert.equal(c.querySelector(".srt-plugin-name").textContent, "lint-tools");
      assert.match(c.textContent, /broken@market: failed to load/);
      assert.equal(c.querySelector(".srt-style-select").value, "concise");
      var scopes = c.querySelectorAll(".srt-hook-scope");
      assert.deepEqual(scopes.map(function (s) { return s.dataset.scope; }), ["user", "project", "local"]);
      assert.equal(scopes[0].querySelector(".srt-hook-action").textContent, "command configured");
      assert.match(scopes[1].textContent, /turned off/);
      assert.match(scopes[2].textContent, /not valid JSON/);
      assert.equal(c.querySelectorAll(".srt-hook input, .srt-hook textarea, .srt-hook button").length, 0, "hooks have no controls: read-only");
    },
  },
  {
    name: "the buttons reload plugins, reload styles and apply the chosen style to the session",
    state: EXT_STATE,
    check: function (c, sent) {
      c.querySelector(".srt-plugins-reload").click();
      c.querySelector(".srt-style-reload").click();
      c.querySelector(".srt-style-select").value = "default";
      c.querySelector(".srt-style-apply").click();
      assert.deepEqual(sent, [
        { type: "session_extensibility_request", action: "reload_plugins" },
        { type: "session_extensibility_request", action: "reload_output_styles" },
        { type: "session_extensibility_request", action: "select_output_style", name: "default" },
      ]);
    },
  },
  {
    name: "a session with no live query shows what it last reported and offers no change",
    state: Object.assign({}, EXT_STATE, { live: false, hooks: null }),
    check: function (c, sent) {
      assert.match(c.textContent, /no live query/);
      ["srt-plugins-reload", "srt-style-reload", "srt-style-apply"].forEach(function (cls) {
        assert.equal(c.querySelector("." + cls).disabled, true, cls);
      });
      assert.equal(c.querySelector(".srt-style-select").disabled, true);
      assert.deepEqual(sent, []);
    },
  },
  {
    name: "a session that has not reported its plugins says so instead of showing an empty list as fact",
    state: Object.assign({}, EXT_STATE, { plugins: null, pluginErrors: [] }),
    check: function (c) {
      assert.match(c.textContent, /has not reported its plugins/);
    },
  },
];

extRows.forEach(function (row) {
  test("extensibility: " + row.name, async function (t) {
    var env = await load(t, claude());
    var c = new dom.FakeElement("div");
    var sent = [];
    env.panel.renderExtensibilitySection(c, row.state, host(sent, row.pending));
    row.check(c, sent);
  });
});

test("gating: a Codex session is offered neither half and sends nothing; Claude is offered both", async function (t) {
  var env = await load(t, codex());
  assert.deepEqual(env.panel.availableHalves(), { mcp: false, ext: false });
  env.panel.requestState();
  env.panel.openSessionRuntime();
  assert.deepEqual(env.wire, [], "no control message and no request");
  env.store.set(claude());
  assert.deepEqual(env.panel.availableHalves(), { mcp: true, ext: true });
  env.panel.requestState();
  assert.deepEqual(env.wire, [
    { type: "session_mcp_request", action: "status" },
    { type: "session_extensibility_request", action: "state" },
  ]);
});

test("gating: the session tool follows the agent's capabilities", async function (t) {
  var env = await load(t, claude());
  var tool = new dom.FakeElement("button");
  global.document.getElementById = function (id) { return id === "session-runtime-btn" ? tool : null; };
  env.panel.initSessionRuntimePanel();
  assert.equal(tool.classList.contains("hidden"), false);
  env.store.set(codex());
  assert.equal(tool.classList.contains("hidden"), true, "hidden, not disabled with fake data");
  env.store.set(claude());
  assert.equal(tool.classList.contains("hidden"), false);
});

test("state: the server's answer is kept for the session on screen only; an error keeps what was shown", async function (t) {
  var env = await load(t, claude());
  env.panel.handleSessionMcpState({ sessionId: 9, servers: [server("other", "connected")] });
  assert.equal(env.store.get("sessionMcp"), undefined, "another session's state is ignored");
  env.panel.handleSessionMcpState({ sessionId: 3, servers: [server("files", "connected")] });
  assert.deepEqual(env.store.get("sessionMcp").servers.map(function (s) { return s.name; }), ["files"]);
  env.panel.handleSessionMcpState({ sessionId: 3, error: "Only the owner" });
  var kept = env.store.get("sessionMcp");
  assert.equal(kept.error, "Only the owner");
  assert.equal(kept.servers.length, 1, "the list stays beside the error");
  env.panel.handleSessionMcpState({ sessionId: 3, unsupported: true });
  assert.equal(env.store.get("sessionMcp").error, "Only the owner", "an unsupported answer changes nothing");
  env.panel.handleSessionExtensibilityState({ sessionId: 3, live: true, plugins: [], pluginErrors: [], outputStyle: null, styles: [], hooks: null });
  assert.equal(env.store.get("sessionExt").live, true);
  env.panel.resetSessionRuntime();
  assert.equal(env.store.get("sessionMcp"), null, "a session switch starts empty");
});

// The open dialog: the module draws into the body of the modal the page holds.
async function openDialog(t) {
  var env = await load(t, claude());
  var modal = new dom.FakeElement("div");
  var body = new dom.FakeElement("div");
  body.className = "srt-body";
  modal.appendChild(body);
  global.document.getElementById = function (id) { return id === "session-runtime-modal" ? modal : null; };
  env.body = body;
  env.mcp = function (msg) { env.panel.handleSessionMcpState(Object.assign({ sessionId: 3 }, msg)); };
  env.mcp({ servers: [server("files", "connected")] });
  env.sent = function () { return env.wire.filter(function (m) { return m.action !== "status" && m.action !== "state"; }); };
  return env;
}

function controlsOff(body) {
  return body.querySelectorAll(".srt-reconnect, .srt-toggle, .srt-add-submit").every(function (b) { return b.disabled; });
}

test("pending is per change: an answer that is not ours leaves the controls off, ours turns them on", async function (t) {
  var env = await openDialog(t);
  env.body.querySelector(".srt-reconnect").click();
  var sent = env.sent();
  assert.equal(sent.length, 1);
  assert.equal(typeof sent[0].requestId, "string");
  assert.equal(controlsOff(env.body), true);

  env.mcp({ servers: [server("files", "connected")] });
  assert.equal(controlsOff(env.body), true, "a refresh another client caused does not end the wait");
  env.panel.handleSessionExtensibilityState({ sessionId: 3, live: true, plugins: [], pluginErrors: [], outputStyle: null, styles: [], hooks: null });
  assert.equal(controlsOff(env.body), true, "the other panel's answer does not either");

  env.mcp({ servers: [server("files", "connected")], requestId: sent[0].requestId });
  assert.equal(controlsOff(env.body), false, "the answer to the request does");
});

test("pending ends on every reply path of our request: unsupported and error too", async function (t) {
  var env = await openDialog(t);
  env.body.querySelector(".srt-reconnect").click();
  env.mcp({ unsupported: true, requestId: env.sent()[0].requestId });
  assert.equal(controlsOff(env.body), false, "an unsupported answer to our request ends the wait");
  env.body.querySelector(".srt-reconnect").click();
  env.mcp({ error: "refused", requestId: env.sent()[1].requestId });
  assert.equal(controlsOff(env.body), false, "an error answer ends it");
});

test("the add form keeps its contents across redraws and after a failed add, and is emptied by an accepted one", async function (t) {
  var env = await openDialog(t);
  function fill() {
    env.body.querySelector(".srt-add-name").value = "docs";
    env.body.querySelector(".srt-add-command").value = "npx";
    env.body.querySelector(".srt-add-env").value = "TOKEN=abc";
  }
  fill();
  env.mcp({ servers: [server("files", "connected")] });
  assert.equal(env.body.querySelector(".srt-add-name").value, "docs", "a redraw keeps what was typed");
  assert.equal(env.body.querySelector(".srt-add-env").value, "TOKEN=abc");

  env.body.querySelector(".srt-add-submit").click();
  var id = env.sent()[0].requestId;
  env.mcp({ servers: [server("files", "connected")], error: "That server failed to start", requestId: id });
  assert.equal(env.body.querySelector(".srt-add-name").value, "docs", "a failed add keeps the form");
  assert.equal(env.body.querySelector(".srt-add-command").value, "npx");
  assert.match(env.body.textContent, /failed to start/);

  env.body.querySelector(".srt-add-submit").click();
  var again = env.sent()[1].requestId;
  env.mcp({ servers: [server("files", "connected"), server("docs", "connected", { sessionScoped: true })], requestId: again });
  assert.equal(env.body.querySelector(".srt-add-name").value, "", "an accepted add empties it");
  assert.equal(env.body.querySelector(".srt-add-env").value, "");
});
