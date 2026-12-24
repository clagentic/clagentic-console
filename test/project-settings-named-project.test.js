// Project Settings shows and changes the project it names, whichever project the
// page is on: the page's real modules on the page's real markup in a real DOM,
// once with a recording socket and once against a real server.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");
var harness = require("./access-harness");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
var dom = new JSDOM(fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8"), { url: "https://console.example.test/" });
var win = dom.window;
var doc = win.document;

function installPage() {
  var globals = {
    window: win,
    document: doc,
    navigator: { userAgent: "test", language: "en-US" },
    localStorage: win.localStorage,
    Node: win.Node,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    history: win.history,
    location: win.location,
    requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    cancelAnimationFrame: clearTimeout,
    lucide: { createIcons: function () {}, icons: {} },
    DOMPurify: createDOMPurify(win),
    marked: require(path.join(PUBLIC, "marked.min.js")),
    hljs: { highlightElement: function () {} },
    mermaid: { initialize: function () {}, mermaidAPI: { defaultConfig: { secure: [] } } },
  };
  Object.keys(globals).forEach(function (name) {
    Object.defineProperty(global, name, { value: globals[name], configurable: true, writable: true });
  });
  win.matchMedia = global.matchMedia = function () {
    return { matches: false, addListener: function () {}, addEventListener: function () {} };
  };
}

function load(name) {
  return import(pathToFileURL(path.join(PUBLIC, "modules", name)).href);
}

function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function until(predicate, label) {
  for (var i = 0; i < 400; i++) {
    if (predicate()) return;
    await wait(5);
  }
  throw new Error("the condition never held: " + label);
}

var settings = null;
var store = null;
var registry = null;
var sent = [];
var socket = null;
// The page's socket, as the panel reads and writes it.
var link = {
  readyState: 1,
  send: function (frame) {
    sent.push(JSON.parse(frame));
    if (socket) socket.ws.send(frame);
  },
};
var discard = true;
var asked = 0;

function q(selector) { return doc.querySelector(selector); }
function text(id) { return doc.getElementById(id).textContent; }
function hidden(el) { return !!el.closest(".hidden"); }

function open(slug, section) {
  var name = slug.charAt(0).toUpperCase() + slug.slice(1);
  settings.openProjectSettings(slug, { slug: slug, name: name }, section);
}

// The settings of `slug`, opened while the page is on `page`.
function on(page, slug, section) {
  store.set({ currentSlug: page, permissions: {} });
  open(slug, section);
}

// What app-messages.js does with a message of these types.
function route(msg) {
  var direct = {
    project_env_result: settings.handleProjectEnv,
    set_project_env_result: settings.handleProjectEnvSaved,
    lite_project_status: settings.handleLiteProjectStatus,
    lite_enroll_result: settings.handleLiteEnrollResult,
    lite_unenroll_result: settings.handleLiteUnenrollResult,
  }[msg.type];
  if (direct) direct(msg);
  else registry.dispatchMessage(msg);
}

function envAnswer(slug, envrc) {
  route({ type: "project_env_result", slug: slug, envrc: envrc, hasEnvrc: false, canEdit: true, appliesTo: "owner", shadowedKeys: [] });
}

function envValues() {
  return Array.prototype.map.call(doc.querySelectorAll("#ps-env-list .ps-env-row"), function (row) {
    return row.querySelector(".ps-env-key").value + "=" + row.querySelector(".ps-env-val").value;
  });
}

function type(input, value) {
  input.value = value;
  input.dispatchEvent(new win.Event("input", { bubbles: true }));
}

function typeValue(value) { type(q("#ps-env-list .ps-env-val"), value); }

function of(kind) { return sent.filter(function (m) { return m.type === kind; }); }
function last(kind) { return of(kind).pop(); }

function saves() {
  return of("set_project_env").map(function (m) { return { targetSlug: m.targetSlug, envrc: m.envrc }; });
}

function listed() {
  route({ type: "instructions_list_result", rid: last("instructions_list").rid, ok: true,
    files: [{ id: "f1", label: "CLAUDE.md", scope: "project", path: "CLAUDE.md", exists: true, accessible: true }] });
}

function readAnswer(content) {
  route({ type: "instructions_read_result", rid: last("instructions_read").rid, ok: true, exists: true, content: content, hash: "h", writable: true });
}

function editor() { return q(".instr-editor"); }

var DENIED = "Project not found or access denied";
var NOT_PERMITTED = "Project settings access is not permitted";

// The error the server sends for a message it refuses.
function refuse(type, slug, error, rid) {
  route({ type: "error", text: error, refused: { type: type, slug: slug, rid: rid } });
}

// How often the page has said `words`.
function told(words) { return doc.body.textContent.split(words).length - 1; }

function saveInstructions() {
  type(editor(), "new rules");
  q(".instr-review").click();
  q(".instr-save").click();
  return last("instructions_write").rid;
}

function showAgain() { q('#project-settings .settings-nav-item[data-section="environment"]').click(); }

// Beta's environment with one variable, the page on alpha.
function betaEnv() {
  on("alpha", "beta", "environment");
  envAnswer("beta", "A=1");
}

function betaFile() {
  on("alpha", "beta", "instructions");
  listed();
  readAnswer("beta rules");
}

var ROWS = [
  { name: "Environment asks for the project the panel names and shows its answer", run: function () {
    betaEnv();
    assert.equal(last("get_project_env").targetSlug, "beta");
    assert.deepEqual(envValues(), ["A=1"]);
  } },
  { name: "Environment of the project the page is on asks for that project", run: function () {
    on("alpha", "alpha", "environment");
    assert.equal(last("get_project_env").targetSlug, "alpha");
    envAnswer("alpha", "B=2");
    assert.deepEqual(envValues(), ["B=2"]);
  } },
  { name: "Environment holds nothing of another project until its answer arrives", run: function () {
    on("alpha", "alpha", "environment");
    envAnswer("alpha", "B=2");
    open("beta", "environment");
    assert.deepEqual(envValues(), []);
    assert.ok(q("#ps-env-add-btn").disabled);
    envAnswer("alpha", "B=2");
    assert.deepEqual(envValues(), [], "an answer of another project is not drawn");
  } },
  { name: "a change, an added and a removed variable are saved for the project the panel names", run: async function () {
    betaEnv();
    typeValue("2");
    await until(function () { return saves().length === 1; }, "the change");
    q("#ps-env-add-btn").click();
    await until(function () { return saves().length === 2; }, "the added row");
    q("#ps-env-list .ps-env-del").click();
    await until(function () { return saves().length === 3; }, "the removal");
    assert.deepEqual(saves(), [{ targetSlug: "beta", envrc: "export A=2" }, { targetSlug: "beta", envrc: "export A=2" }, { targetSlug: "beta", envrc: "" }]);
  } },
  { name: "closing the panel saves a typed value at once", run: async function () {
    betaEnv();
    typeValue("typed");
    settings.closeProjectSettings();
    assert.deepEqual(saves(), [{ targetSlug: "beta", envrc: "export A=typed" }]);
    await wait(900);
    assert.equal(saves().length, 1);
  } },
  { name: "opening another project saves a typed value at once, for the project it was typed for", run: async function () {
    betaEnv();
    typeValue("typed");
    open("gamma", "environment");
    envAnswer("gamma", "G=3");
    assert.deepEqual(saves(), [{ targetSlug: "beta", envrc: "export A=typed" }]);
    await wait(900);
    assert.equal(saves().length, 1);
    assert.deepEqual(envValues(), ["G=3"]);
    assert.equal(text("ps-env-save-status"), "");
  } },
  { name: "showing another section saves a typed value at once", run: function () {
    betaEnv();
    typeValue("typed");
    q('#project-settings .settings-nav-item[data-section="profile"]').click();
    assert.deepEqual(saves(), [{ targetSlug: "beta", envrc: "export A=typed" }]);
  } },
  { name: "a failed save that answers late is told with the name of its project and changes nothing on the panel", run: function () {
    betaEnv();
    typeValue("typed");
    open("gamma", "environment");
    route({ type: "set_project_env_result", ok: false, slug: "beta", error: "bad name" });
    assert.equal(text("ps-env-save-status"), "");
    assert.ok(doc.body.textContent.indexOf("Variables of Beta not saved: bad name") !== -1);
  } },
  { name: "a refused save that answers late is told with the name of its project", run: function () {
    betaEnv();
    typeValue("typed");
    open("delta", "environment");
    refuse("set_project_env", "beta", NOT_PERMITTED);
    assert.equal(text("ps-env-save-status"), "");
    assert.ok(told("Variables of Beta not saved: " + NOT_PERMITTED));
  } },
  { name: "a refused request is said in the section that asked", run: function () {
    on("alpha", "beta", "environment");
    refuse("get_project_env", "beta", DENIED);
    assert.equal(text("ps-env-save-status"), "Error: " + DENIED);
    open("beta", "lite");
    refuse("get_lite_project_status", "beta", DENIED);
    assert.equal(text("ps-lite-error"), DENIED);
    open("gamma", "instructions");
    refuse("instructions_list", "gamma", DENIED, last("instructions_list").rid);
    assert.equal(q(".instr-status").textContent, DENIED);
  } },
  { name: "a refused request that answers late is not said under the next project", run: function () {
    on("alpha", "beta", "environment");
    open("gamma", "environment");
    refuse("get_project_env", "beta", DENIED);
    assert.equal(text("ps-env-save-status"), "");
    open("gamma", "lite");
    refuse("get_lite_project_status", "beta", DENIED);
    assert.equal(text("ps-lite-error"), "");
  } },
  { name: "a refused instructions save that answers late leaves the next project's request alone", run: function () {
    betaFile();
    var rid = saveInstructions();
    open("gamma", "instructions");
    refuse("instructions_write", "beta", DENIED, rid);
    assert.equal(q(".instr-status").textContent, "Loading...");
    listed();
    readAnswer("gamma rules");
    assert.equal(editor().value, "gamma rules");
    assert.ok(told("Instructions of Beta not saved: " + DENIED));
  } },
  { name: "of two saves under way, the refused one is told for its own project", run: function () {
    on("alpha", "nu", "environment");
    envAnswer("nu", "N=1");
    typeValue("2");
    open("xi", "environment");
    envAnswer("xi", "X=3");
    typeValue("4");
    showAgain();
    refuse("set_project_env", "nu", NOT_PERMITTED);
    route({ type: "set_project_env_result", ok: true, slug: "xi" });
    assert.equal(text("ps-env-save-status"), "Saved");
    assert.ok(told("Variables of Nu not saved: " + NOT_PERMITTED));
    assert.equal(told("Variables of Xi"), 0);
  } },
  { name: "a lost connection tells each unanswered save once, with the name of its project", run: function () {
    on("alpha", "eta", "instructions");
    listed();
    readAnswer("eta rules");
    saveInstructions();
    on("alpha", "theta", "instructions");
    listed();
    readAnswer("theta rules");
    saveInstructions();
    open("iota", "environment");
    envAnswer("iota", "I=1");
    typeValue("2");
    open("kappa", "environment");
    envAnswer("kappa", "K=1");
    typeValue("2");
    showAgain();
    var words = ["Instructions of Eta may not", "Instructions of Theta may not", "Variables of Iota may not", "Variables of Kappa may not"];
    var before = words.map(told);
    settings.projectSettingsConnectionLost();
    settings.projectSettingsConnectionLost();
    assert.deepEqual(words.map(function (w, i) { return told(w) - before[i]; }), [1, 1, 1, 1]);
    assert.equal(text("ps-env-save-status"), "");
    open("lambda", "environment");
    refuse("set_project_env", "lambda", DENIED);
    assert.equal(text("ps-env-save-status"), "Error: " + DENIED);
    assert.equal(told("Variables of Iota not saved"), 0);
  } },
  { name: "between two connections nothing is sent, and the page says so", run: function () {
    on("alpha", "beta", "environment");
    envAnswer("beta", "A=1");
    link.readyState = 0;
    var before = told("Not connected");
    typeValue("typed");
    settings.closeProjectSettings();
    open("mu", "environment");
    open("mu", "lite");
    assert.deepEqual(sent.map(function (m) { return m.type; }), ["get_project_env"]);
    assert.ok(told("Not connected. The variables of Beta were not saved."));
    assert.equal(told("Not connected") - before, 3);
  } },
  { name: "Instructions are listed, read and saved for the project the panel names", run: function () {
    betaFile();
    type(editor(), "new rules");
    q(".instr-review").click();
    q(".instr-save").click();
    ["instructions_list", "instructions_read", "instructions_write"].forEach(function (kind) {
      assert.equal(last(kind).targetSlug, "beta", kind);
    });
    route({ type: "instructions_write_result", rid: last("instructions_write").rid, ok: true, hash: "h2" });
  } },
  { name: "Instructions of another project start empty", run: function () {
    betaFile();
    open("gamma", "instructions");
    assert.equal(editor().value, "");
    assert.equal(q(".instr-list").children.length, 0);
    assert.equal(asked, 0);
  } },
  { name: "unsaved instructions are asked for before another project is shown, and kept when declined", run: function () {
    betaFile();
    type(editor(), "draft");
    discard = false;
    open("gamma", "instructions");
    assert.equal(asked, 1);
    assert.equal(text("ps-nav-title"), "Beta");
    assert.equal(editor().value, "draft");
    discard = true;
    open("gamma", "instructions");
    assert.equal(text("ps-nav-title"), "Gamma");
    assert.equal(editor().value, "");
  } },
  { name: "a failed instructions save that answers late is told with the name of its project", run: function () {
    betaFile();
    type(editor(), "new rules");
    q(".instr-review").click();
    q(".instr-save").click();
    var rid = last("instructions_write").rid;
    open("gamma", "instructions");
    route({ type: "instructions_write_result", rid: rid, ok: false, error: "changed on disk" });
    assert.equal(q(".instr-result").textContent, "");
    assert.ok(doc.body.textContent.indexOf("Instructions of Beta not saved: changed on disk") !== -1);
  } },
  { name: "Lite is asked, enrolled and unenrolled for the project the panel names", run: function () {
    on("alpha", "beta", "lite");
    route({ type: "lite_project_status", slug: "beta", enrolled: false });
    q("#ps-lite-enroll-btn").click();
    route({ type: "lite_project_status", slug: "beta", enrolled: true });
    q("#ps-lite-unenroll-btn").click();
    ["get_lite_project_status", "lite_enroll_project", "lite_unenroll_project"].forEach(function (kind) {
      assert.equal(last(kind).targetSlug, "beta", kind);
    });
  } },
  { name: "a Lite answer of another project is not drawn, and a late failure names its project", run: function () {
    on("alpha", "beta", "lite");
    route({ type: "lite_project_status", slug: "beta", enrolled: true });
    open("gamma", "lite");
    assert.equal(text("ps-lite-status-text"), "-");
    assert.ok(hidden(q("#ps-lite-unenroll-btn")));
    route({ type: "lite_project_status", slug: "beta", enrolled: true });
    assert.equal(text("ps-lite-status-text"), "-");
    route({ type: "lite_unenroll_result", slug: "beta", ok: false, error: "busy" });
    assert.equal(text("ps-lite-error"), "");
    assert.ok(doc.body.textContent.indexOf("Lite unenroll failed for Beta: busy") !== -1);
  } },
  { name: "what the server says before an enrollment is asked first, and no sends nothing", run: function () {
    on("alpha", "beta", "lite");
    route({ type: "lite_enroll_result", slug: "beta", ok: false, confirm: "Other people can change this folder." });
    assert.equal(q("#confirm-modal .confirm-text").textContent, "Other people can change this folder. Enroll Beta?");
    q("#confirm-modal .confirm-cancel").click();
    assert.deepEqual(of("lite_enroll_project"), []);
    assert.equal(text("ps-lite-error"), "");
  } },
  { name: "after a yes the enrollment is sent again, confirmed, for the project that asked", run: function () {
    on("alpha", "beta", "lite");
    route({ type: "lite_enroll_result", slug: "beta", ok: false, confirm: "Other people can change this folder." });
    open("gamma", "lite");
    q("#confirm-modal .confirm-delete").click();
    assert.equal(last("lite_enroll_project").confirmed, true);
    assert.equal(last("lite_enroll_project").targetSlug, "beta");
  } },
  { name: "Model of a project the page is not on offers no control", run: function () {
    on("alpha", "beta", "defaults");
    var section = q('.ps-section[data-section="defaults"]');
    assert.ok(!hidden(doc.getElementById("ps-model-elsewhere")));
    assert.equal(text("ps-model-elsewhere").trim(), "Open this project to change its model defaults.");
    Array.prototype.forEach.call(section.querySelectorAll("button, input"), function (control) {
      assert.ok(hidden(control), control.id || control.className);
    });
    open("alpha", "defaults");
    assert.ok(hidden(doc.getElementById("ps-model-elsewhere")));
    assert.ok(!hidden(doc.getElementById("ps-mode-list")));
  } },
];

var SERVER = null;
var envStore = Object.create(null);

test.before(async function () {
  SERVER = await harness.start({
    users: [
      { key: "root", username: "root", role: "admin" },
      { key: "member", username: "member", permissions: { projectSettings: true } },
      { key: "plain", username: "plain" },
    ],
    projects: [
      { slug: "alpha", visibility: "public" },
      { slug: "beta", visibility: "public" },
      { slug: "gamma", visibility: "private" },
    ],
    serverOpts: {
      onGetProjectEnv: function (slug) { return { envrc: envStore[slug] || "" }; },
      onSetProjectEnv: function (slug, envrc) { envStore[slug] = envrc; return { ok: true }; },
    },
  });
  installPage();
  win.confirm = function () { asked++; return discard; };
  settings = await load("project-settings.js");
  store = (await load("store.js")).store;
  registry = await load("message-registry.js");
  (await load("filebrowser.js")).initFileBrowser({ fileViewerEl: doc.getElementById("file-viewer"), connected: false });
  settings.initProjectSettings({
    multiUser: false, connected: true, currentModels: [], savedDefaults: {},
    ws: link,
  });
  settings.initLiteButtons();
});

test.after(async function () {
  if (SERVER) await SERVER.stop();
});

async function reset() {
  discard = true;
  link.readyState = 1;
  settings.closeProjectSettings();
  on("alpha", "zero", "profile");
  settings.closeProjectSettings();
  await wait(0);
  sent = [];
  asked = 0;
}

test("Project Settings acts on the project it names", async function (t) {
  for (var row of ROWS) {
    await t.test(row.name, async function () {
      await reset();
      await row.run();
    });
  }
});

async function connect(userKey) {
  await reset();
  socket = await SERVER.connect("alpha", userKey);
  assert.ok(socket.ok, userKey);
  socket.ws.on("message", function (raw) { route(JSON.parse(raw.toString())); });
}

async function disconnect() {
  await reset();
  socket.ws.terminate();
  socket = null;
}

test("over a real server, another project's environment is shown and saved there", async function () {
  envStore.alpha = "export A=alpha";
  envStore.beta = "export B=beta";
  await connect("root");
  try {
    on("alpha", "beta", "environment");
    await until(function () { return envValues().length === 1; }, "the answer");
    assert.deepEqual(envValues(), ["B=beta"]);
    typeValue("changed");
    settings.closeProjectSettings();
    await until(function () { return envStore.beta === "export B=changed"; }, "the save");
    assert.equal(envStore.alpha, "export A=alpha");
  } finally {
    await disconnect();
  }
});

test("over a real server, a person without the right to another project is told in the panel", async function () {
  envStore.beta = "export B=beta";
  await connect("member");
  try {
    on("alpha", "beta", "environment");
    await until(function () { return text("ps-env-scope-hint") !== ""; }, "the answer");
    assert.match(text("ps-env-scope-hint"), /^Only the project owner or an administrator/);
    assert.deepEqual(envValues(), []);
    assert.ok(q("#ps-env-add-btn").disabled);
    open("gamma", "environment");
    await until(function () { return text("ps-env-save-status") !== ""; }, "the refusal");
    assert.equal(text("ps-env-save-status"), "Error: Project not found or access denied");
    assert.deepEqual(envValues(), []);
  } finally {
    await disconnect();
  }
});

test("over a real server, a refusal names the message it refuses", async function () {
  await connect("plain");
  try {
    var errors = [];
    socket.ws.on("message", function (raw) {
      var msg = JSON.parse(raw.toString());
      if (msg.type === "error") errors.push(msg);
    });
    on("alpha", "beta", "environment");
    await until(function () { return errors.length === 1; }, "the settings gate");
    assert.deepEqual(errors[0], { type: "error", text: NOT_PERMITTED, refused: { type: "get_project_env", slug: "beta" } });
    assert.equal(text("ps-env-save-status"), "Error: " + NOT_PERMITTED);
    open("gamma", "instructions");
    await until(function () { return errors.length === 2; }, "the message gate");
    assert.deepEqual(errors[1], { type: "error", text: DENIED, refused: { type: "instructions_list", slug: "gamma", rid: last("instructions_list").rid } });
    assert.equal(q(".instr-status").textContent, DENIED);
  } finally {
    await disconnect();
  }
});
