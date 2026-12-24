"use strict";
// A resume the agent answers with "No conversation found": the session is left
// as it is, says so in plain words, and a person's message goes back to them.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var os = require("os");
var path = require("path");

var claudeAdapter = require("../lib/yoke/adapters/claude");
var missingConversation = require("../lib/yoke/adapters/claude-missing-conversation");

var OLD_ID = "old-conversation";
var PLAIN = /Clagentic: Console cannot continue this session, because the agent no longer has its conversation/;
var PASTE = "a pasted block";

function missingText(id) { return "No conversation found with session ID: " + id; }

function tick() { return new Promise(function (resolve) { setImmediate(resolve); }); }
async function settle() { for (var i = 0; i < 30; i++) await tick(); }

// The frame the Claude adapter hands on for one SDK message.
function frame(raw) { return claudeAdapter._test_flattenEvent(raw); }

// A stand-in for the agent: every resume ends as Claude ends one for an id it
// does not have, in a result or in a thrown error.
function standIn(row, starts) {
  return function createQuery(queryOpts) {
    var waiting = null;
    var queued = [];
    starts.push(queryOpts.resumeSessionId);
    function deliver(item) {
      if (waiting) { var w = waiting; waiting = null; w(item); } else queued.push(item);
    }
    return Promise.resolve({
      [Symbol.asyncIterator]: function () {
        return {
          next: function () {
            return new Promise(function (resolve, reject) {
              function take(item) {
                if (item.error) reject(item.error);
                else resolve(item.done ? { value: undefined, done: true } : { value: item.value, done: false });
              }
              if (queued.length) take(queued.shift()); else waiting = take;
            });
          },
        };
      },
      pushMessage: function () {
        setImmediate(function () {
          if (row.fails) return deliver({ error: row.fails() });
          deliver({ value: frame({ type: "result", subtype: "error_during_execution", session_id: "unused-id", errors: [row.error || missingText(queryOpts.resumeSessionId)] }) });
          deliver({ done: true });
        });
      },
      endInput: function () {},
      close: function () { deliver({ done: true }); },
    });
  };
}

async function harness(row) {
  var tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lost-conversation-"));
  var origHome = process.env.CLAGENTIC_CONSOLE_HOME;
  process.env.CLAGENTIC_CONSOLE_HOME = tmpHome;
  var reload = ["../lib/config", "../lib/sessions", "../lib/utils", "../lib/sdk-bridge"];
  reload.forEach(function (m) { delete require.cache[require.resolve(m)]; });
  var noop = function () {};
  var out = { starts: [], toSession: [] };
  var viewer = { readyState: 1, send: function (data) { out.toSession.push(JSON.parse(data)); } };
  var sm = require("../lib/sessions").createSessionManager({
    cwd: tmpHome, send: noop,
    sendTo: noop,
    sendEach: function (fn) { fn(viewer); },
  });
  var session = sm.createSessionRaw({});
  session.cliSessionId = OLD_ID;
  session.vendor = "claude";
  session.title = "t";
  viewer._clagenticActiveSession = session.localId;
  sm.saveSessionFile(session);
  (row.history || []).forEach(function (entry) {
    sm.recordHistoryEntry(session, entry, true);
    sm.appendToSessionFile(session, entry);
  });
  var adapter = {
    vendor: "claude",
    createQuery: standIn(row, out.starts),
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var imagesDir = path.join(tmpHome, "images");
  fs.mkdirSync(imagesDir);
  function hydrate(entry) {
    if (!entry.imageRefs) return entry;
    return Object.assign({}, entry, { images: entry.imageRefs.map(function (r) { return { mediaType: r.mediaType, url: "/p/p/images/" + r.file }; }) });
  }
  var bridge = require("../lib/sdk-bridge").createSDKBridge({
    cwd: tmpHome, slug: "p", sessionManager: sm, send: noop, adapter: adapter, adapters: { claude: adapter },
    onProcessingChanged: noop, getConfig: null, imagesDir: imagesDir, hydrateImageRefs: hydrate,
  });
  var saved = 0;
  var handler = require("../lib/project-user-message").attachUserMessage({
    cwd: tmpHome, slug: "p", osUsers: false, sm: sm, sdk: bridge, nm: {}, tm: {},
    send: noop, sendTo: noop,
    sendToSession: function (id, obj) { out.toSession.push(obj); },
    sendToSessionOthers: noop, clients: new Set(), opts: {}, usersModule: {},
    getSessionForWs: function () { return session; },
    getLinuxUserForSession: function () { return null; },
    ensureProjectAccessForSession: function () { return null; },
    getOsUserInfoForWs: noop, hydrateImageRefs: hydrate, imagesDir: imagesDir,
    saveImageFile: function (mediaType, data) {
      var name = "image-" + (++saved) + ".png";
      fs.writeFileSync(path.join(imagesDir, name), Buffer.from(data, "base64"));
      return name;
    },
    onProcessingChanged: noop, _loop: { handleLoopMessage: function () { return false; } },
    scheduledInput: {}, loadContextSources: function () { return []; }, saveContextSources: noop,
    adapter: { renameSession: function () { return Promise.resolve(); } },
  });
  return {
    out: out, session: session, sm: sm, imagesDir: imagesDir,
    send: function (msg) { handler.handleUserMessage({}, Object.assign({ type: "message" }, msg)); },
    entries: function (type) { return session.history.filter(function (h) { return h.type === type; }); },
    returned: function () { return out.toSession.filter(function (m) { return m.type === "queued_message_cancelled"; }); },
    done: function () {
      if (origHome === undefined) delete process.env.CLAGENTIC_CONSOLE_HOME; else process.env.CLAGENTIC_CONSOLE_HOME = origHome;
      reload.forEach(function (m) { delete require.cache[require.resolve(m)]; });
      fs.rmSync(tmpHome, { recursive: true, force: true });
    },
  };
}

// The history a first turn leaves when it is stopped before anything came back.
function stopped() {
  return [
    { type: "user_message", text: "first message", pastes: [PASTE], messageId: "33333333-3333-4333-8333-333333333333", initiator: "human" },
    { type: "thinking_stop" },
    { type: "info", text: "Interrupted." },
    { type: "done", code: 0 },
  ];
}

function answeredBy(entry) { return stopped().concat([entry]); }

var KEPT = [
  { name: "a first turn that was stopped", history: stopped() },
  { name: "a thrown error in place of the result", history: stopped(), fails: function () { return missingConversation.mark(new Error("Claude Code returned an error result: " + missingText(OLD_ID))); } },
  { name: "a text of the agent", history: answeredBy({ type: "delta", text: "hello" }) },
  { name: "a thinking", history: answeredBy({ type: "thinking_start" }) },
  { name: "a tool call", history: answeredBy({ type: "tool_start", id: "t1", name: "Bash" }) },
  { name: "a permission request", history: answeredBy({ type: "permission_request", requestId: "r1" }) },
  { name: "a question", history: answeredBy({ type: "tool_executing", id: "t2", name: "AskUserQuestion" }) },
  { name: "a plan", history: answeredBy({ type: "plan_content", content: "plan" }) },
  { name: "the not-logged-in reply", history: answeredBy({ type: "auth_required", text: "Sign in" }) },
  { name: "output older than the part kept in memory", history: answeredBy({ type: "delta", text: "old" }), trimmed: true },
  { name: "a history file with a broken line", history: stopped(), broken: true },
];

KEPT.forEach(function (row) {
  test("nothing is started over and the page says so: " + row.name, async function () {
    var h = await harness(row);
    try {
      if (row.broken) {
        h.sm.sendAndRecord(h.session, { type: "info", text: "flush" });
        h.sm.findNewestHistoryEntry(h.session, function () { return false; });
        fs.appendFileSync(path.join(h.sm.sessionsDir, OLD_ID + ".jsonl"), "{\"type\":\"del\n");
      }
      if (row.trimmed) { h.session.history.splice(0); h.session._historyBaseIndex = row.history.length; }
      h.send({ text: "next message", pastes: [PASTE], images: [{ mediaType: "image/png", data: "aGk=" }], messageId: "44444444-4444-4444-8444-444444444444" });
      await settle();
      assert.deepEqual(h.out.starts, [OLD_ID]);
      assert.equal(h.session.cliSessionId, OLD_ID);
      assert.match(h.entries("error").slice(-1)[0].text, PLAIN);
      var back = h.returned();
      assert.deepEqual(back.map(function (m) { return [m.cause, m.text, m.pastes, m.images.length]; }), [["conversation_gone", "next message", [PASTE], 1]]);
    } finally { h.done(); }
  });
});

test("an execution error of another kind is shown as it is", async function () {
  var h = await harness({ history: stopped(), error: "the tool server is down" });
  try {
    h.send({ text: "next message" });
    await settle();
    assert.equal(h.out.starts.length, 1);
    assert.match(h.entries("error").slice(-1)[0].text, /error: the tool server is down/);
  } finally { h.done(); }
});

test("both query handles name the missing conversation on a thrown error", async function () {
  var thrown = new Error(missingText(OLD_ID));
  var inProcess = claudeAdapter._test_createQueryHandle({
    [Symbol.asyncIterator]: function () { return { next: function () { return Promise.reject(thrown); } }; },
  }, { push: function () {}, end: function () {} }, null);
  await assert.rejects(inProcess[Symbol.asyncIterator]().next(), { conversationMissing: OLD_ID });

  var worker = { handler: null, process: null, exitPromise: null, send: function () {} };
  worker.onMessage = function (fn) { worker.handler = fn; };
  var relayed = claudeAdapter._test_createWorkerQueryHandle(worker, null, null, null);
  worker.handler({ type: "query_error", error: "exited with code 1", stderr: missingText(OLD_ID) });
  await assert.rejects(relayed[Symbol.asyncIterator]().next(), { conversationMissing: OLD_ID });
});
