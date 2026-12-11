// session-runtime-panel.js - a live session's MCP servers, plugins, output style
// and hooks, in one dialog opened from the session tools. The server owns what
// is shown (lib/project-session-runtime.js): every message it sends is the whole
// current picture, kept in the store and drawn from there, so a page that missed
// a refresh shows what a page that saw it shows.
//
// The dialog is offered only for an agent whose capabilities include mcpRuntime
// or extensibility (vendor-registry.js capabilityGate); for any other the tool
// is hidden and nothing is sent. Each half is drawn only for the capability it
// belongs to. Hooks are read-only: they are edited in the settings files.

import { store } from './store.js';
import { sendWs } from './ws-ref.js';
import { showOverlay } from './overlay.js';
import { capabilityGate } from './vendor-registry.js';

var MODAL_ID = "session-runtime-modal";
var BUTTON_ID = "session-runtime-btn";
var MCP_REQUEST = "session_mcp_request";
var EXT_REQUEST = "session_extensibility_request";

var STATUS_LABELS = {
  connected: "Connected",
  failed: "Failed",
  "needs-auth": "Needs sign-in",
  pending: "Connecting",
  disabled: "Disabled",
};
var SCOPE_LABELS = { user: "User settings", project: "Project settings", local: "Local settings" };

var openHandle = null;
// Each change carries a request id and is in flight until the server answers
// that id: the controls stay off while any is, so a second click cannot race the
// first and one answer cannot turn them back on under another.
var inFlight = new Set();
var requestCounter = 0;
var addRequestId = null;

// What the add form holds, kept here so a redraw (every server answer redraws)
// does not empty it. It is cleared only when the server accepted the add.
var DRAFT_FIELDS = ["name", "type", "command", "args", "env", "url", "headers"];
var draft = emptyDraft();

function emptyDraft() {
  var d = {};
  DRAFT_FIELDS.forEach(function (f) { d[f] = f === "type" ? "stdio" : ""; });
  return d;
}

function captureDraft(root) {
  DRAFT_FIELDS.forEach(function (f) {
    var node = root.querySelector(".srt-add-" + f);
    if (node && typeof node.value === "string") draft[f] = node.value;
  });
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, title, onClick) {
  var b = el("button", className, text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

/** Which halves of the dialog the current agent offers. */
export function availableHalves() {
  return { mcp: capabilityGate("mcpRuntime").enabled, ext: capabilityGate("extensibility").enabled };
}

/** Non-empty trimmed lines of a text box. */
export function parseLines(text) {
  return String(text || "").split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
}

// "a<sep>b" lines into a map; null when a line has no separator.
function parsePairs(text, sep) {
  var out = {};
  var lines = parseLines(text);
  for (var i = 0; i < lines.length; i++) {
    var at = lines[i].indexOf(sep);
    if (at < 1) return null;
    out[lines[i].slice(0, at).trim()] = lines[i].slice(at + 1).trim();
  }
  return out;
}

/**
 * The configuration the add form describes, or an error to show.
 * @param {{type: string, command: string, args: string, env: string, url: string, headers: string}} f the form's fields
 * @returns {{config: object}|{error: string}}
 */
export function buildServerConfig(f) {
  if (f.type === "stdio") {
    var env = parsePairs(f.env, "=");
    if (env === null) return { error: "Each environment line must be NAME=value." };
    return { config: { type: "stdio", command: f.command.trim(), args: parseLines(f.args), env: env } };
  }
  var headers = parsePairs(f.headers, ":");
  if (headers === null) return { error: "Each header line must be Name: value." };
  return { config: { type: f.type, url: f.url.trim(), headers: headers } };
}

function note(className, text) {
  return el("div", "srt-note " + className, text);
}

function serverRow(s, host) {
  var row = el("div", "srt-server srt-status-" + String(s.status).replace(/[^a-z-]/g, ""));
  row.dataset.serverName = s.name;
  var head = el("div", "srt-server-head");
  head.appendChild(el("span", "srt-server-name", s.name));
  head.appendChild(el("span", "srt-server-status", STATUS_LABELS[s.status] || s.status));
  if (s.sessionScoped) head.appendChild(el("span", "srt-server-scope", "This session"));
  else if (s.scope || s.source) head.appendChild(el("span", "srt-server-scope", s.source || s.scope));
  row.appendChild(head);

  var meta = [];
  if (s.transport) meta.push(s.transport);
  if (s.endpoint) meta.push(s.endpoint);
  if (s.serverInfo) meta.push(s.serverInfo.name + " " + s.serverInfo.version);
  meta.push(s.tools.length + (s.tools.length === 1 ? " tool" : " tools"));
  row.appendChild(el("div", "srt-server-meta", meta.join("  ·  ")));
  if (s.error) row.appendChild(el("div", "srt-server-error", s.error));

  var actions = el("div", "srt-actions");
  var off = s.status === "disabled";
  var reconnect = button("srt-reconnect", "Reconnect", "Connect this server again",
    function () { host.send(MCP_REQUEST, { action: "reconnect", name: s.name }); });
  var toggle = button("srt-toggle", off ? "Enable" : "Disable", off ? "Turn this server on for the session" : "Turn this server off for the session",
    function () { host.send(MCP_REQUEST, { action: "toggle", name: s.name, enabled: off }); });
  actions.appendChild(reconnect);
  actions.appendChild(toggle);
  if (s.sessionScoped) {
    actions.appendChild(button("srt-remove", "Remove", "Remove this server from the session",
      function () { host.send(MCP_REQUEST, { action: "remove", name: s.name }); }));
  }
  actions.querySelectorAll("button").forEach(function (b) { b.disabled = !!host.pending; });
  row.appendChild(actions);
  return row;
}

function field(label, node) {
  var wrap = el("label", "srt-field");
  wrap.appendChild(el("span", "srt-field-label", label));
  wrap.appendChild(node);
  return wrap;
}

function addForm(host) {
  var held = host.draft || emptyDraft();
  var form = el("div", "srt-add");
  form.appendChild(el("div", "srt-subtitle", "Add a server to this session"));
  var name = el("input", "srt-add-name");
  var type = el("select", "srt-add-type");
  ["stdio", "http", "sse"].forEach(function (t) {
    var o = el("option", "", t);
    o.value = t;
    type.appendChild(o);
  });
  type.value = held.type || "stdio";
  var command = el("input", "srt-add-command");
  var args = el("textarea", "srt-add-args");
  var env = el("textarea", "srt-add-env");
  var url = el("input", "srt-add-url");
  var headers = el("textarea", "srt-add-headers");
  name.value = held.name;
  command.value = held.command;
  args.value = held.args;
  env.value = held.env;
  url.value = held.url;
  headers.value = held.headers;
  var error = el("div", "srt-add-error");

  var stdioFields = el("div", "srt-add-stdio");
  stdioFields.appendChild(field("Command", command));
  stdioFields.appendChild(field("Arguments, one per line", args));
  stdioFields.appendChild(field("Environment, NAME=value per line", env));
  var remoteFields = el("div", "srt-add-remote");
  remoteFields.appendChild(field("URL", url));
  remoteFields.appendChild(field("Headers, Name: value per line", headers));

  function showKind() {
    var stdio = type.value === "stdio";
    stdioFields.classList.toggle("hidden", !stdio);
    remoteFields.classList.toggle("hidden", stdio);
  }
  type.addEventListener("change", showKind);
  showKind();

  form.appendChild(field("Name", name));
  form.appendChild(field("Type", type));
  form.appendChild(stdioFields);
  form.appendChild(remoteFields);
  form.appendChild(error);
  var submit = button("srt-add-submit", "Add server", "Start this server in the session", function () {
    var built = buildServerConfig({
      type: type.value, command: command.value, args: args.value, env: env.value, url: url.value, headers: headers.value,
    });
    if (built.error) { error.textContent = built.error; return; }
    error.textContent = "";
    host.send(MCP_REQUEST, { action: "add", name: name.value.trim(), config: built.config });
  });
  submit.disabled = !!host.pending;
  form.appendChild(submit);
  return form;
}

/**
 * Draw the MCP half into container; exported for tests.
 * @param {Element} container
 * @param {?{servers: object[], error: ?string, notice: ?string, result: ?object}} state the server's last answer
 * @param {{send: function(string, object): boolean, pending: boolean}} host
 */
export function renderMcpSection(container, state, host) {
  container.textContent = "";
  container.appendChild(el("div", "srt-title", "MCP servers"));
  var refresh = button("srt-mcp-refresh", "Refresh", "Read the servers' status again",
    function () { host.send(MCP_REQUEST, { action: "status" }); });
  refresh.disabled = !!host.pending;
  container.appendChild(refresh);
  if (!state) {
    container.appendChild(note("srt-loading", "Loading..."));
    return;
  }
  if (state.error) container.appendChild(note("srt-error", state.error));
  if (state.notice) container.appendChild(note("srt-notice", state.notice));
  if (state.result) {
    var errors = Object.keys(state.result.errors || {});
    errors.forEach(function (n) { container.appendChild(note("srt-error", n + ": " + state.result.errors[n])); });
  }
  var servers = Array.isArray(state.servers) ? state.servers : [];
  if (!state.servers) return;
  if (!servers.length) container.appendChild(note("srt-empty", "This session has no MCP servers."));
  servers.forEach(function (s) { container.appendChild(serverRow(s, host)); });
  container.appendChild(addForm(host));
}

function hookRows(scope) {
  var group = el("div", "srt-hook-scope");
  group.dataset.scope = scope.scope;
  group.appendChild(el("div", "srt-hook-scope-name", SCOPE_LABELS[scope.scope] || scope.scope));
  if (scope.error) group.appendChild(note("srt-error", scope.error));
  if (scope.disabled) group.appendChild(note("srt-notice", "Hooks are turned off in this file."));
  if (!scope.hooks.length && !scope.error) group.appendChild(note("srt-empty", "No hooks."));
  scope.hooks.forEach(function (h) {
    var row = el("div", "srt-hook");
    row.appendChild(el("span", "srt-hook-event", h.event));
    if (h.matcher) row.appendChild(el("span", "srt-hook-matcher", h.matcher));
    row.appendChild(el("span", "srt-hook-action", h.endpoint || (h.configured ? h.type + " configured" : h.type)));
    group.appendChild(row);
  });
  return group;
}

/**
 * Draw the plugins, output style and hooks half into container; exported for tests.
 * @param {Element} container
 * @param {?object} state the server's last session_extensibility_state
 * @param {{send: function(string, object): boolean, pending: boolean}} host
 */
export function renderExtensibilitySection(container, state, host) {
  container.textContent = "";
  if (!state) {
    container.appendChild(note("srt-loading", "Loading..."));
    return;
  }
  if (state.error) container.appendChild(note("srt-error", state.error));
  if (state.notice) container.appendChild(note("srt-notice", state.notice));
  var live = state.live !== false;
  if (!live) container.appendChild(note("srt-notice", "This session has no live query, so these cannot be changed. Send a message to start it."));

  container.appendChild(el("div", "srt-title", "Plugins"));
  var reload = button("srt-plugins-reload", "Reload plugins", "Read the plugins from disk again", function () { host.send(EXT_REQUEST, { action: "reload_plugins" }); });
  reload.disabled = !live || !!host.pending;
  container.appendChild(reload);
  var plugins = Array.isArray(state.plugins) ? state.plugins : [];
  if (!plugins.length) container.appendChild(note("srt-empty", state.plugins === null ? "The session has not reported its plugins yet." : "No plugins are loaded."));
  plugins.forEach(function (p) {
    var row = el("div", "srt-plugin");
    row.appendChild(el("span", "srt-plugin-name", p.name));
    if (p.version) row.appendChild(el("span", "srt-plugin-version", p.version));
    if (p.source) row.appendChild(el("span", "srt-plugin-source", p.source));
    container.appendChild(row);
  });
  (state.pluginErrors || []).forEach(function (e) { container.appendChild(note("srt-error", e.plugin + ": " + e.message)); });
  container.appendChild(note("srt-hint", "Plugins are enabled and disabled in your Claude Code settings; this lists and reloads them."));

  container.appendChild(el("div", "srt-title", "Output style"));
  var styles = Array.isArray(state.styles) ? state.styles : [];
  var select = el("select", "srt-style-select");
  styles.forEach(function (s) {
    var o = el("option", "", s);
    o.value = s;
    select.appendChild(o);
  });
  select.value = state.outputStyle || "";
  select.disabled = !live || !!host.pending || !styles.length;
  container.appendChild(select);
  var apply = button("srt-style-apply", "Use for this session", "Applies to this session only",
    function () { host.send(EXT_REQUEST, { action: "select_output_style", name: select.value }); });
  apply.disabled = select.disabled;
  container.appendChild(apply);
  var reloadStyles = button("srt-style-reload", "Reload styles", "Read the output style files again",
    function () { host.send(EXT_REQUEST, { action: "reload_output_styles" }); });
  reloadStyles.disabled = !live || !!host.pending;
  container.appendChild(reloadStyles);

  container.appendChild(el("div", "srt-title", "Hooks"));
  if (!state.hooks) container.appendChild(note("srt-empty", "Hooks are read from a live session."));
  else state.hooks.scopes.forEach(function (scope) { container.appendChild(hookRows(scope)); });
  container.appendChild(note("srt-hint", "Hooks are read-only here; edit them in your settings files."));
}

function send(type, body) {
  var change = body.action !== "status" && body.action !== "state";
  if (!change) return sendWs(Object.assign({ type: type }, body));
  requestCounter += 1;
  var id = "srt-" + requestCounter;
  var ok = sendWs(Object.assign({ type: type, requestId: id }, body));
  if (ok) {
    inFlight.add(id);
    if (body.action === "add") addRequestId = id;
    draw();
  }
  return ok;
}

function body() {
  var modal = document.getElementById(MODAL_ID);
  return modal ? modal.querySelector(".srt-body") : null;
}

// fresh: the form starts empty instead of keeping what the page shows.
function draw(fresh) {
  var b = body();
  if (!b) return;
  if (fresh === true) draft = emptyDraft();
  else captureDraft(b);
  b.textContent = "";
  var halves = availableHalves();
  var host = { send: send, pending: inFlight.size > 0, draft: draft };
  if (!halves.mcp && !halves.ext) {
    b.appendChild(note("srt-empty", "This agent has nothing to manage here."));
    return;
  }
  if (halves.mcp) {
    var mcp = el("div", "srt-section srt-mcp");
    renderMcpSection(mcp, store.get("sessionMcp") || null, host);
    b.appendChild(mcp);
  }
  if (halves.ext) {
    var ext = el("div", "srt-section srt-ext");
    renderExtensibilitySection(ext, store.get("sessionExt") || null, host);
    b.appendChild(ext);
  }
}

/** Ask the server for both halves the agent offers. */
export function requestState() {
  var halves = availableHalves();
  if (halves.mcp) sendWs({ type: MCP_REQUEST, action: "status" });
  if (halves.ext) sendWs({ type: EXT_REQUEST, action: "state" });
}

export function openSessionRuntime() {
  var halves = availableHalves();
  if (!halves.mcp && !halves.ext) return;
  inFlight.clear();
  addRequestId = null;
  store.set({ sessionMcp: null, sessionExt: null });
  if (!document.getElementById(MODAL_ID)) {
    var head = el("div", "srt-heading", "Session MCP servers and plugins");
    var bodyEl = el("div", "srt-body");
    var done = el("button", "confirm-btn confirm-cancel", "Close");
    done.addEventListener("click", function () { if (openHandle) openHandle.close(); });
    var handle = showOverlay({
      kind: "modal",
      id: MODAL_ID,
      dialogClass: "srt-dialog",
      content: [head, bodyEl, done],
      onRemove: function () { if (openHandle === handle) openHandle = null; },
    });
    openHandle = handle;
  }
  draw(true);
  requestState();
}

function mine(msg) {
  return msg.sessionId === null || msg.sessionId === store.get("activeSessionId");
}

function receive(key, msg) {
  if (!mine(msg)) return;
  // Only the answer to a change of ours ends its wait (whatever the answer is:
  // a state, an error or unsupported); a refresh another client caused, or a
  // read's answer, leaves the controls as they are.
  var mineAnswer = typeof msg.requestId === "string" && inFlight.delete(msg.requestId);
  if (msg.unsupported) {
    if (mineAnswer) draw();
    return;
  }
  var added = mineAnswer && msg.requestId === addRequestId;
  if (added) addRequestId = null;
  // A refusal or failure keeps what was shown and adds its message to it.
  var previous = store.get(key) || {};
  var next = msg.error ? Object.assign({}, previous, msg, { notice: null }) : msg;
  store.set((function () { var o = {}; o[key] = next; return o; })());
  // The add form is emptied only for an add the server accepted.
  draw(added && !msg.error);
}

/** The server's session_mcp_state message. */
export function handleSessionMcpState(msg) { receive("sessionMcp", msg); }

/** The server's session_extensibility_state message. */
export function handleSessionExtensibilityState(msg) { receive("sessionExt", msg); }

/** A session switch drops what the last session showed; the open dialog asks again. */
export function resetSessionRuntime() {
  inFlight.clear();
  addRequestId = null;
  draft = emptyDraft();
  store.set({ sessionMcp: null, sessionExt: null });
  if (document.getElementById(MODAL_ID)) {
    draw(true);
    requestState();
  }
}

function syncButton() {
  var btn = document.getElementById(BUTTON_ID);
  if (!btn) return;
  var halves = availableHalves();
  btn.classList.toggle("hidden", !halves.mcp && !halves.ext);
}

export function initSessionRuntimePanel() {
  var btn = document.getElementById(BUTTON_ID);
  if (btn) btn.addEventListener("click", openSessionRuntime);
  store.subscribe(["currentVendor", "vendorRegistry", "vendorCapabilities"], syncButton);
  syncButton();
}
