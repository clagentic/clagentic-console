"use strict";
// A resume the agent answers with "No conversation found": a session the agent
// never answered in is started once more under the same id with the messages the
// console holds; any other one is left as it is and says so in plain words.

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
var ID_S = "77777777-7777-4777-8777-777777777777";

function missingText(id) { return "No conversation found with session ID: " + id; }

function tick() { return new Promise(function (resolve) { setImmediate(resolve); }); }
async function settle() { for (var i = 0; i < 30; i++) await tick(); }

// The frame the Claude adapter hands on for one SDK message.
function frame(raw) { return claudeAdapter._test_flattenEvent(raw); }

// A stand-in for the agent: a resume of a lost id ends as Claude ends one, in a
// result or in a thrown error, and a start under that id is taken. `row.second`
// is how such a start fails instead. Every pushed message is a turn of its own,
// as with Claude: what one push holds is all that turn is told.
function standIn(row, out) {
  return function createQuery(queryOpts) {
    var waiting = null;
    var queued = [];
    var answered = false;
    var start = { resume: queryOpts.resumeSessionId, newId: queryOpts.newSessionId, permissionMode: queryOpts.adapterOptions.CLAUDE.permissionMode, pushed: [] };
    out.starts.push(start);
    function deliver(item) {
      if (waiting) { var w = waiting; waiting = null; w(item); } else queued.push(item);
    }
    function send(raw) { deliver({ value: frame(raw) }); }
    function failed(id, words) { send({ type: "result", subtype: "error_during_execution", session_id: "unused-id", errors: [words || missingText(id)] }); }
    function answer() {
      if (answered) return;
      answered = true;
      if (start.resume) {
        if (row.fails) return deliver({ error: row.fails() });
        failed(start.resume, row.error);
      } else if (row.second) {
        row.second(start.newId, { deliver: deliver, failed: failed });
      } else {
        send({ type: "system", subtype: "init", session_id: start.newId });
        start.pushed.forEach(function () { send({ type: "result", subtype: "success", session_id: start.newId, total_cost_usd: 1 }); });
      }
      deliver({ done: true });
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
      pushMessage: function (text, images, initiator, messageId) {
        start.pushed.push({ text: text, images: (images || []).map(function (i) { return i.data; }), initiator: initiator, messageId: messageId });
        setImmediate(answer);
      },
      endInput: function () {},
      close: function () { if (start.resume && row.onClose) row.onClose(out); deliver({ done: true }); },
      rewindFiles: function () { return new Promise(function (resolve, reject) { setImmediate(answer); setTimeout(function () { reject(new Error("Claude Code process exited with code 1")); }, 20); }); },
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
  var out = { starts: [], toSession: [], replies: [], completed: 0 };
  var viewer = { readyState: 1, send: function (data) { out.toSession.push(JSON.parse(data)); } };
  // Signed-in people, each with a page of their own on the session.
  var people = (row.people || []).map(function (id) {
    var page = { id: id, got: [], readyState: 1, _clagenticUser: { id: id }, send: function (data) { page.got.push(JSON.parse(data)); } };
    return page;
  });
  function each(fn) { (people.length ? people : [viewer]).forEach(function (page) { fn(page); }); }
  var sm = require("../lib/sessions").createSessionManager({
    cwd: tmpHome, send: noop,
    sendTo: noop,
    sendEach: each,
  });
  var session = sm.createSessionRaw({});
  session.cliSessionId = OLD_ID;
  session.vendor = "claude";
  session.title = "t";
  out.session = session;
  viewer._clagenticActiveSession = session.localId;
  if (people.length) session.ownerId = people[0].id;
  people.forEach(function (page) { page._clagenticActiveSession = session.localId; });
  sm.saveSessionFile(session);
  (row.history || []).forEach(function (entry) {
    sm.recordHistoryEntry(session, entry, true);
    sm.appendToSessionFile(session, entry);
  });
  if (row.afterRestart) {
    sm.findNewestHistoryEntry(session, function () { return false; });
    reload.forEach(function (m) { delete require.cache[require.resolve(m)]; });
    sm = require("../lib/sessions").createSessionManager({
      cwd: tmpHome, send: noop, sendTo: noop,
      sendEach: function (fn) { fn(viewer); },
    });
    session = Array.from(sm.sessions.values()).find(function (s) { return s.cliSessionId === OLD_ID; });
    sm.loadSessionHistory(session);
    viewer._clagenticActiveSession = session.localId;
    out.session = session;
  }
  var adapter = {
    vendor: "claude",
    createQuery: standIn(row, out),
    forkSession: function () { return Promise.reject(missingConversation.mark(new Error("Session " + OLD_ID + " not found"))); },
    init: function () { return Promise.resolve({ models: [], skills: [] }); },
    supportedModels: function () { return Promise.resolve([]); },
  };
  var imagesDir = path.join(tmpHome, "images");
  fs.mkdirSync(imagesDir);
  fs.writeFileSync(path.join(imagesDir, "kept.png"), "one");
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
    out: out, session: session, sm: sm, imagesDir: imagesDir, people: people,
    bridge: bridge,
    sessionFile: path.join(sm.sessionsDir, OLD_ID + ".jsonl"),
    restarted: function () {
      reload.forEach(function (m) { delete require.cache[require.resolve(m)]; });
      var again = require("../lib/sessions").createSessionManager({ cwd: tmpHome, send: noop, sendTo: noop, sendEach: noop });
      return Array.from(again.sessions.values()).map(function (s) {
        again.loadSessionHistory(s);
        return { id: s.cliSessionId, messages: s.history.filter(function (h) { return h.type === "user_message"; }).length };
      });
    },
    send: function (msg) { handler.handleUserMessage(people[0] || {}, Object.assign({ type: "message" }, msg)); },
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

function withFirstFrame() {
  var history = stopped();
  history.splice(1, 0, { type: "fast_mode_state", state: "off" });
  return history;
}

function answeredBy(entry) { return stopped().concat([entry]); }

function withImages() {
  var history = stopped();
  history[0].imageCount = 2;
  history[0].imageRefs = [{ mediaType: "image/png", file: "kept.png" }, { mediaType: "image/png", file: "gone.png" }];
  return history;
}

// The stopped first message and the one after it, as the agent is given them.
function together(last) {
  return "first message\n\n" + PASTE + "\n[Request interrupted by user]\n\n" + last;
}

// How a turn reaches the bridge when no person typed it.
function inject(initiator, more) {
  return function (h) {
    var entry = { type: "user_message", text: "injected message", messageId: "55555555-5555-4555-8555-555555555555", initiator: initiator };
    h.sm.recordHistoryEntry(h.session, entry, true);
    h.sm.appendToSessionFile(h.session, entry);
    if (more) more(h);
    h.session.isProcessing = true;
    return h.bridge.startQuery(h.session, entry.text, undefined, null, initiator, entry.messageId);
  };
}

var WAYS = [
  { name: "a person's message", run: function (h) { h.send({ text: "corrected message" }); }, last: "corrected message" },
  { name: "send-input or a trigger", run: inject("trigger"), last: "injected message" },
  { name: "a schedule", run: inject("schedule"), last: "injected message" },
  { name: "a loop", run: inject("loop", function (h) {
    h.session.singleTurn = true;
    h.session.acceptEditsAfterStart = true;
    h.session.onQueryComplete = function () { h.out.completed++; };
  }), last: "injected message", loop: true },
  { name: "after a restart of the console", afterRestart: true, run: function (h) { h.send({ text: "corrected message" }); }, last: "corrected message" },
  { name: "after a lost worker", run: function (h) {
    h.session._workerExitPromise = Promise.resolve();
    h.send({ text: "corrected message" });
  }, last: "corrected message" },
];

var ANEW = [
  { name: "a first turn that was stopped", history: stopped() },
  { name: "a thrown error in place of the result", history: stopped(), fails: function () { return missingConversation.mark(new Error("Claude Code returned an error result: " + missingText(OLD_ID))); } },
  { name: "a first turn stopped after the first frame, with its fast mode state", history: withFirstFrame() },
];

var KEPT = [
  { name: "a text of the agent", history: answeredBy({ type: "delta", text: "hello" }) },
  { name: "a thinking", history: answeredBy({ type: "thinking_start" }) },
  { name: "a tool call", history: answeredBy({ type: "tool_start", id: "t1", name: "Bash" }) },
  { name: "a permission request", history: answeredBy({ type: "permission_request", requestId: "r1" }) },
  { name: "a question", history: answeredBy({ type: "tool_executing", id: "t2", name: "AskUserQuestion" }) },
  { name: "a form", history: answeredBy({ type: "elicitation_request", requestId: "r2" }) },
  { name: "a plan", history: answeredBy({ type: "plan_content", content: "plan" }) },
  { name: "the not-logged-in reply", history: answeredBy({ type: "auth_required", text: "Sign in" }) },
  { name: "an entry of an unknown kind", history: answeredBy({ type: "something_new" }) },
  { name: "the line about an id that was not taken", history: answeredBy({ type: "system_info", text: "not taken" }) },
  { name: "output older than the part kept in memory", history: answeredBy({ type: "delta", text: "old" }), before: function (h) { h.session.history.splice(0); h.session._historyBaseIndex = 5; } },
  { name: "output not yet written to the file", history: stopped(), before: function (h) { h.sm.recordHistoryEntry(h.session, { type: "delta", text: "unwritten" }, false); } },
  { name: "a history file with a broken line", history: stopped(), before: function (h) {
    h.sm.findNewestHistoryEntry(h.session, function () { return false; });
    fs.appendFileSync(h.sessionFile, "{\"type\":\"del\n");
  } },
  { name: "a history file that cannot be read", history: stopped(), before: function (h) {
    h.sm.findNewestHistoryEntry(h.session, function () { return false; });
    fs.rmSync(h.sessionFile);
    fs.mkdirSync(h.sessionFile);
  } },
];

var SECOND = [
  { name: "the id is already in use", second: function (id, q) { q.deliver({ error: new Error("Session ID " + id + " is already in use.") }); } },
  { name: "the id is refused in a result", second: function (id, q) { q.failed(id, "Session ID " + id + " is already in use."); } },
  { name: "no conversation is found again", second: function (id, q) { q.failed(id); } },
  { name: "the worker is lost", second: function (id, q) { q.deliver({ error: new Error("Worker exited with code 1") }); } },
  { name: "the stream ends without a word", second: function () {} },
];

var GIVEN_UP = [
  { name: "a stop", onClose: function (out) { out.session.stopCount = (out.session.stopCount || 0) + 1; } },
  { name: "a deletion", onClose: function (out) { out.session.removed = true; } },
];

test("a new start that is refused gives the message back", async function () {
  var h = await harness({ history: stopped(), onClose: function (out) { out.session.settingsFile = "/nonexistent/settings.json"; } });
  try {
    h.send({ text: "corrected message" });
    await settle();
    assert.equal(h.out.starts.length, 1);
    assert.equal(h.entries("error").length, 1);
    assert.deepEqual(h.returned().map(function (m) { return m.text; }), ["corrected message"]);
  } finally { h.done(); }
});

WAYS.forEach(function (way) {
  test("started once more under the same id, each message once and in order: " + way.name, async function () {
    var h = await harness({ history: stopped(), afterRestart: way.afterRestart });
    try {
      way.run(h);
      await settle();
      assert.deepEqual(h.out.starts.map(function (s) { return [s.resume, s.newId]; }), [[OLD_ID, undefined], [undefined, OLD_ID]]);
      assert.deepEqual(h.out.starts[1].pushed.map(function (p) { return p.text; }), [together(way.last)], "one message, so one turn");
      assert.deepEqual(h.entries("error"), [], "no error for the start that failed");
      assert.equal(h.entries("user_message").length, 2);
      assert.equal(h.session.cliSessionId, OLD_ID);
      if (way.loop) {
        assert.equal(h.out.completed, 1, "the iteration ends once");
        assert.equal(h.out.starts[1].permissionMode, "acceptEdits");
      }
      assert.deepEqual(h.restarted(), [{ id: OLD_ID, messages: 2 }], "one session after a restart");
    } finally { h.done(); }
  });
});

WAYS.forEach(function (way) {
  test("a failed turn with the reason where the agent has answered: " + way.name, async function () {
    var h = await harness({ history: answeredBy({ type: "delta", text: "hello" }), afterRestart: way.afterRestart });
    try {
      way.run(h);
      await settle();
      assert.equal(h.out.starts.length, 1);
      assert.match(h.entries("error").slice(-1)[0].text, PLAIN);
      assert.equal(h.entries("done").slice(-1)[0].code, 1);
      if (way.loop) assert.equal(h.out.completed, 1);
    } finally { h.done(); }
  });
});

test("the stopped text is never pushed alone", async function () {
  var h = await harness({ history: stopped() });
  try {
    h.send({ text: "corrected message" });
    await settle();
    var withStopped = h.out.starts[1].pushed.filter(function (p) { return p.text.indexOf("first message") !== -1; });
    assert.deepEqual(withStopped.map(function (p) { return p.text.indexOf("corrected message") !== -1; }), [true]);
  } finally { h.done(); }
});

test("two messages stopped one after the other each carry the note, in one push with the correction", async function () {
  var h = null;
  var row = { history: stopped(), second: function () { h.bridge.stopTurn(h.session, true); } };
  h = await harness(row);
  try {
    h.send({ text: "second message" });
    await settle();
    delete row.second;
    h.send({ text: "corrected message" });
    await settle();
    assert.equal(h.out.starts.length, 4);
    assert.deepEqual(h.out.starts[3].pushed.map(function (p) { return p.text; }), [together("second message\n[Request interrupted by user]\n\ncorrected message")]);
  } finally { h.done(); }
});

test("an earlier message that was not stopped carries no note of a stop", async function () {
  var history = [stopped()[0], { type: "error", text: "Failed to start query" }, { type: "done", code: 1 }];
  var h = await harness({ history: history });
  try {
    h.send({ text: "corrected message" });
    await settle();
    assert.deepEqual(h.out.starts[1].pushed.map(function (p) { return p.text; }), ["first message\n\n" + PASTE + "\n\ncorrected message"]);
  } finally { h.done(); }
});

test("a message that waited for the start goes along, after the one that started it", async function () {
  var h = await harness({ history: stopped() });
  try {
    h.send({ text: "corrected message" });
    h.send({ text: "waiting message" });
    await settle();
    assert.deepEqual(h.out.starts[1].pushed.map(function (p) { return p.text; }), [together("corrected message"), "waiting message"]);
  } finally { h.done(); }
});

ANEW.forEach(function (row) {
  test("started once more: " + row.name, async function () {
    var h = await harness(row);
    try {
      h.send({ text: "corrected message" });
      await settle();
      assert.deepEqual(h.out.starts.map(function (s) { return [s.resume, s.newId]; }), [[OLD_ID, undefined], [undefined, OLD_ID]]);
      assert.deepEqual(h.entries("error"), []);
    } finally { h.done(); }
  });
});

test("the pastes and images of both messages go along, and an image that is gone is named", async function () {
  var h = await harness({ history: withImages() });
  try {
    h.send({ text: "corrected message", pastes: ["second paste"], images: [{ mediaType: "image/png", data: "aGk=" }] });
    await settle();
    var pushed = h.out.starts[1].pushed;
    assert.equal(pushed.length, 1);
    assert.deepEqual(pushed[0].images, [Buffer.from("one").toString("base64"), "aGk="]);
    assert.equal(pushed[0].text, "[Uploaded image: " + path.join(h.imagesDir, "kept.png") + "]\n" + together("[Uploaded image: " + path.join(h.imagesDir, "image-1.png") + "]\ncorrected message\n\nsecond paste"));
    assert.equal(pushed[0].messageId, h.entries("user_message")[1].messageId);
    assert.match(h.entries("info").slice(-1)[0].text, /image gone\.png .* was not sent/);
  } finally { h.done(); }
});

KEPT.forEach(function (row) {
  test("nothing is started over and the page says so: " + row.name, async function () {
    var h = await harness(row);
    try {
      if (row.before) row.before(h);
      h.send({ text: "next message", pastes: [PASTE], images: [{ mediaType: "image/png", data: "aGk=" }], messageId: "44444444-4444-4444-8444-444444444444" });
      await settle();
      assert.equal(h.out.starts.length, 1);
      assert.equal(h.session.cliSessionId, OLD_ID);
      assert.match(h.entries("error").slice(-1)[0].text, PLAIN);
      assert.deepEqual(h.returned().map(function (m) { return [m.cause, m.text, m.pastes, m.images.length]; }), [["conversation_gone", "next message", [PASTE], 1]]);
    } finally { h.done(); }
  });
});

SECOND.forEach(function (row) {
  test("no third start, plain words and the message back once: " + row.name, async function () {
    var h = await harness({ history: stopped(), second: row.second });
    try {
      h.send({ text: "corrected message" });
      await settle();
      assert.equal(h.out.starts.length, 2);
      assert.deepEqual(h.entries("error").map(function (e) { return PLAIN.test(e.text); }), [true]);
      assert.equal(h.entries("done").slice(-1)[0].code, 1);
      assert.deepEqual(h.returned().map(function (m) { return m.text; }), ["corrected message"]);
    } finally { h.done(); }
  });
});

GIVEN_UP.forEach(function (row) {
  test("nothing starts after " + row.name + " that came before the new start", async function () {
    var h = await harness({ history: stopped(), onClose: row.onClose });
    try {
      h.send({ text: "corrected message" });
      await settle();
      assert.equal(h.out.starts.length, 1);
      assert.equal(h.entries("user_message").length, 2);
    } finally { h.done(); }
  });
});

[
  { name: "a fork", run: function (h) { return h.bridge.forkSession(h.session, "u1"); } },
  { name: "a rewind of the files", run: function (h) { return h.bridge.rewindExecuteFiles(h.session, "u1"); } },
].forEach(function (row) {
  test(row.name + " of a conversation the agent does not have is refused in plain words", async function () {
    var h = await harness({ history: answeredBy({ type: "delta", text: "hello" }) });
    try {
      await assert.rejects(row.run(h), { message: PLAIN });
      assert.equal(h.out.starts.filter(function (s) { return s.newId; }).length, 0);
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

// Every message of a session that is started anew ends exactly one way.
[
  { name: "a shared session that cannot go on gives the text back to its author alone", people: ["a", "b"], history: answeredBy({ type: "delta", text: "hello" }),
    run: function (h) { h.send({ text: "mine", pastes: [PASTE], images: [{ mediaType: "image/png", data: "aGk=" }], messageId: ID_S }); },
    check: function (h) {
      function returnedTo(page) { return page.got.filter(function (m) { return m.type === "queued_message_cancelled"; }); }
      assert.deepEqual(returnedTo(h.people[0]).map(function (m) { return [m.result, m.text, m.images.length, m.author]; }), [["dropped", "mine", 1, undefined]]);
      assert.deepEqual(returnedTo(h.people[1]), [{ type: "queued_message_cancelled", messageId: ID_S, result: "cancelled" }]);
    } },
].forEach(function (row) {
  test("each message ends one way: " + row.name, async function () {
    var h = null;
    var live = Object.assign({}, row, { history: row.history || stopped() });
    ["onPush", "onCreate"].forEach(function (hook) { if (row[hook]) live[hook] = function () { row[hook](h); }; });
    h = await harness(live);
    try {
      var result = await row.run(h, live);
      await settle();
      row.check(h, result);
    } finally { h.done(); }
  });
});
