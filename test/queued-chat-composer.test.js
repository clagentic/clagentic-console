"use strict";
// The page side of queued chat: a message typed during a Claude turn is sent at
// once with an id and drawn as queued until message_delivered turns it into the
// normal message; Cancel, Edit and Up withdraw it at the server and only a
// confirmed cancel hands the text back; after delivery the controls are disabled
// with the reason; Send now never sends a second copy; an agent without the
// capability sees no queued item at all. The real modules run over the
// hand-built DOM.

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");

var FakeElement = dom.FakeElement;

var els = {
  messages: new FakeElement("div"),
  "send-btn": new FakeElement("button"),
  "ss-user-shell-enabled": new FakeElement("input"),
  "ss-user-shell-timeout": new FakeElement("input"),
  "ss-user-shell-cap": new FakeElement("input"),
  "ss-user-shell-problem": new FakeElement("div"),
};

var nextSession = 700;
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
var CAN_CANCEL = { steering: true, queuedMessageCancel: true };
var CODEX_LIKE = { steering: true, queuedMessageCancel: false };

function sessionStorageStub() {
  var backing = {};
  return {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(backing, k) ? backing[k] : null; },
    setItem: function (k, v) { backing[k] = String(v); },
    removeItem: function (k) { delete backing[k]; },
  };
}

function withSystemMessageSpans(doc) {
  var create = doc.createElement;
  doc.createElement = function (tag) {
    var el = create(tag);
    if (tag === "div") {
      Object.defineProperty(el, "innerHTML", {
        configurable: true,
        get: function () { return ""; },
        set: function (v) {
          el._children = [];
          var m = /<span class="([^"]+)"><\/span>/.exec(String(v));
          if (m) { var s = create("span"); s.className = m[1]; el.appendChild(s); }
        },
      });
    }
    return el;
  };
}

async function setup(caps) {
  dom.setupGlobals();
  withSystemMessageSpans(global.document);
  var onPaste = [];
  global.document.addEventListener = function (type, fn) { if (type === "paste") onPaste.push(fn); };
  global.document.documentElement = { style: { setProperty: function () {} } };
  // Leaving a direct message lays out the resize handles a moment later.
  global.document.querySelectorAll = function () { return []; };
  global.document.getElementById = function (id) { return els[id] || null; };
  global.window.sessionStorage = sessionStorageStub();
  global.window.crypto = require("crypto").webcrypto;
  els.messages._children = [];
  var sid = nextSession++;
  var storeMod = await import(dom.moduleUrl("store.js"));
  storeMod.createStore({
    connected: true, activeSessionId: sid, currentSlug: "t", processing: true, replayingHistory: false,
    vendorCapabilities: caps,
  });
  var input = await import(dom.moduleUrl("input.js"));
  var us = await import(dom.moduleUrl("user-shell.js"));
  var env = { sid: sid, sent: [], shown: [], notes: [], errors: [], store: storeMod.store, us: us, input: input };
  env.ctx = {
    ws: { readyState: 1, send: function (b) { env.sent.push(JSON.parse(b)); } },
    connected: true,
    inputEl: new FakeElement("textarea"),
    sendBtn: new FakeElement("button"),
    slashMenu: new FakeElement("div"),
    imagePreviewBar: new FakeElement("div"),
    addSystemMessage: function (text, isError) { env.notes.push(text); if (isError) env.errors.push(text); },
    addUserMessage: function (text) { env.shown.push(text); },
    messageUuidMap: function () { return []; },
  };
  input.initInput(env.ctx);
  env.drafts = await import(dom.moduleUrl("composer-drafts.js"));
  env.drafts.identifyDrafts({ userId: "", slug: "t" });
  env.paste = function (files, text) {
    var clipboardData = { files: files, getData: function (type) { return type === "text/plain" ? text : ""; } };
    onPaste.forEach(function (fn) { fn({ clipboardData: clipboardData, preventDefault: function () {} }); });
  };
  env.wsRef = await import(dom.moduleUrl("ws-ref.js"));
  named(env, sid);
  return env;
}

// A press that asks for another session, and the server naming one.
function ask(env) {
  if (env.wsRef.noteAsking) env.wsRef.noteAsking(JSON.stringify({ type: "switch_session", id: env.sid + 1 }), function () {});
}
function named(env, id) {
  if (!env.wsRef.waitForConnection) return;
  env.wsRef.waitForConnection();
  env.wsRef.heard(id);
}

function type(env, text) { env.ctx.inputEl.value = text; env.input.sendMessage(); }
function frames(env, kind) { return env.sent.filter(function (f) { return f.type === kind; }); }
function chat(env) { return frames(env, "message"); }
function queuedEls() { return els.messages.querySelectorAll(".shell-queued"); }
function queuedTexts() { return els.messages.querySelectorAll(".shell-queued-text").map(function (e) { return e.textContent; }); }
function btn(el, cls) { return el.querySelector("." + cls); }
function sysText() { return els.messages.querySelectorAll(".sys-text").map(function (e) { return e.textContent; }); }
function press(env, evt) {
  var ev = Object.assign({ key: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, prevented: false }, evt);
  ev.preventDefault = function () { ev.prevented = true; };
  (env.ctx.inputEl._listeners.keydown || []).forEach(function (fn) { fn(ev); });
  return ev;
}
function delivered(env, id) { env.us.handleMessageDelivered({ type: "message_delivered", messageId: id }); }
function answer(env, id, result, extra) { env.us.handleQueuedMessageCancelled(Object.assign({ type: "queued_message_cancelled", messageId: id, result: result }, extra || {})); }

test("chat typed during a turn is sent at once with a uuid and drawn as queued, not as a message", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "while you work");
  assert.equal(chat(env).length, 1, "sent at once: no client hold");
  assert.match(chat(env)[0].messageId, UUID);
  assert.equal(chat(env)[0].sendNow, undefined);
  assert.deepEqual(queuedTexts(), ["while you work"]);
  assert.equal(els.messages.querySelectorAll(".shell-queued-tag")[0].textContent, "Queued");
  assert.deepEqual(env.shown, [], "not in the conversation yet");
  assert.equal(env.ctx.inputEl.value, "", "the composer is cleared");
  ["shell-queued-send-now", "shell-queued-edit", "shell-queued-cancel"].forEach(function (cls) { assert.ok(btn(queuedEls()[0], cls), cls); });
});

test("message_delivered turns the queued item into the normal message, once", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "hello");
  var id = chat(env)[0].messageId;
  delivered(env, id);
  assert.deepEqual(queuedTexts(), []);
  assert.deepEqual(env.shown, ["hello"]);
  delivered(env, id);
  assert.deepEqual(env.shown, ["hello"], "a second event changes nothing");
  delivered(env, "someone-elses-message");
  assert.deepEqual(env.shown, ["hello"], "an unknown id changes nothing");
});

test("Cancel withdraws it at the server; only a confirmed cancel removes it, and nothing is shown or resent", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "never mind");
  var id = chat(env)[0].messageId;
  btn(queuedEls()[0], "shell-queued-cancel").click();
  assert.deepEqual(frames(env, "cancel_queued_message"), [{ type: "cancel_queued_message", messageId: id }]);
  assert.deepEqual(queuedTexts(), ["never mind"], "still queued until the server confirms");
  answer(env, id, "cancelled");
  assert.deepEqual(queuedTexts(), []);
  assert.deepEqual(env.shown, []);
  assert.equal(env.ctx.inputEl.value, "", "Cancel does not put the text back");
  delivered(env, id);
  assert.deepEqual(env.shown, [], "a cancelled message is never shown as delivered");
  assert.equal(chat(env).length, 1, "never sent again");
});

test("Edit withdraws it and puts its text in the composer as one entry; a draft typed meanwhile is set aside", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "fix me");
  var id = chat(env)[0].messageId;
  btn(queuedEls()[0], "shell-queued-edit").click();
  assert.equal(env.ctx.inputEl.value, "", "nothing in the composer before the server confirms");
  env.ctx.inputEl.value = "typed meanwhile";
  answer(env, id, "cancelled");
  assert.equal(env.ctx.inputEl.value, "fix me");
  assert.ok(sysText().some(function (t) { return /draft was set aside/.test(t); }));
  assert.deepEqual(queuedTexts(), []);
});

test("Up from an empty composer takes back ONE queued chat per press, the newest first", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "first");
  type(env, "second");
  var ids = chat(env).map(function (f) { return f.messageId; });
  var ev = press(env, { key: "ArrowUp" });
  assert.equal(ev.prevented, true);
  assert.deepEqual(frames(env, "cancel_queued_message").map(function (f) { return f.messageId; }), [ids[1]], "the newest only");
  answer(env, ids[1], "cancelled");
  assert.equal(env.ctx.inputEl.value, "second", "one entry, never joined");
  assert.deepEqual(queuedTexts(), ["first"]);
  env.ctx.inputEl.value = "";
  press(env, { key: "ArrowUp" });
  answer(env, ids[0], "cancelled");
  assert.equal(env.ctx.inputEl.value, "first");
  assert.deepEqual(queuedTexts(), []);
  assert.equal(press(env, { key: "ArrowUp" }).prevented, false, "nothing left to take back");
});

test("after delivery the controls are disabled with the reason, and a late cancel keeps the message", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "racing");
  var id = chat(env)[0].messageId;
  btn(queuedEls()[0], "shell-queued-cancel").click();
  answer(env, id, "already_delivered");
  var q = queuedEls()[0];
  ["shell-queued-cancel", "shell-queued-edit", "shell-queued-send-now"].forEach(function (cls) {
    assert.equal(btn(q, cls).getAttribute("aria-disabled"), "true", cls);
    assert.match(btn(q, cls).title, /Already delivered/, cls);
  });
  assert.equal(env.ctx.inputEl.value, "", "nothing is handed back");
  btn(q, "shell-queued-edit").click();
  assert.equal(frames(env, "cancel_queued_message").length, 1, "a disabled control sends nothing");
  assert.ok(sysText().some(function (t) { return /Edit is unavailable: Already delivered/.test(t); }), "a tap says why");
  delivered(env, id);
  assert.deepEqual(env.shown, ["racing"], "the message arrives once");
  assert.deepEqual(queuedTexts(), []);
});

test("delivery that arrives before the already_delivered answer leaves one message and no queued item", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "both orders");
  var id = chat(env)[0].messageId;
  btn(queuedEls()[0], "shell-queued-cancel").click();
  delivered(env, id);
  answer(env, id, "already_delivered");
  assert.deepEqual(env.shown, ["both orders"]);
  assert.deepEqual(queuedTexts(), []);
  assert.equal(env.ctx.inputEl.value, "");
});

test("Send now on a queued chat never sends a second copy: it asks the server to interrupt, once", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "already there");
  var id = chat(env)[0].messageId;
  var send = btn(queuedEls()[0], "shell-queued-send-now");
  assert.equal(send.getAttribute("aria-disabled"), "false", "available while the agent can take a message into the turn");
  send.click();
  send.click();
  assert.equal(chat(env).length, 1, "no second send");
  assert.equal(frames(env, "cancel_queued_message").length, 0, "and no cancel");
  assert.deepEqual(frames(env, "send_now_queued_message"), [{ type: "send_now_queued_message", messageId: id }], "one frame for a double click");
  assert.ok(sysText().some(function (t) { return /Interrupting the running turn/.test(t); }));
  assert.deepEqual(queuedTexts(), ["already there"]);
});

test("a query that closes with the message untaken hands its text back", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "lost turn");
  var id = chat(env)[0].messageId;
  answer(env, id, "dropped");
  assert.deepEqual(queuedTexts(), []);
  assert.equal(env.ctx.inputEl.value, "lost turn");
  assert.ok(sysText().some(function (t) { return /session ended before this message was delivered/.test(t); }));
});

test("a cancel the server could not answer leaves the item queued with a stated reason", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "stuck");
  var id = chat(env)[0].messageId;
  btn(queuedEls()[0], "shell-queued-cancel").click();
  answer(env, id, "error", { message: "worker gone" });
  assert.deepEqual(queuedTexts(), ["stuck"]);
  assert.ok(sysText().some(function (t) { return /worker gone/.test(t); }));
  assert.equal(btn(queuedEls()[0], "shell-queued-cancel").getAttribute("aria-disabled"), "false", "it can be tried again");
});

test("a send that did not go out is neither queued nor shown", async function () {
  var env = await setup(CAN_CANCEL);
  env.ctx.ws.readyState = 3;
  type(env, "offline");
  assert.deepEqual(queuedTexts(), []);
  assert.deepEqual(env.shown, []);
  assert.equal(env.ctx.inputEl.value, "offline", "it stays in the composer");
});

test("Codex and other agents without the capability: chat is shown as sent, with no id, as on main", async function () {
  var env = await setup(CODEX_LIKE);
  type(env, "plain old send");
  assert.equal(chat(env).length, 1);
  assert.equal(chat(env)[0].messageId, undefined);
  assert.deepEqual(queuedTexts(), []);
  assert.deepEqual(env.shown, ["plain old send"]);
  assert.equal(press(env, { key: "ArrowUp" }).prevented, false, "Up keeps its behaviour");
});

test("send now into the turn is not queued: no id, shown as sent", async function () {
  var env = await setup(CAN_CANCEL);
  env.ctx.inputEl.value = "change course";
  press(env, { key: "Enter", ctrlKey: true });
  assert.equal(chat(env).length, 1);
  assert.equal(chat(env)[0].sendNow, true);
  assert.equal(chat(env)[0].messageId, undefined);
  assert.deepEqual(env.shown, ["change course"]);
  assert.deepEqual(queuedTexts(), []);
});

test("no turn running: chat is shown as sent at once, with no id", async function () {
  var env = await setup(CAN_CANCEL);
  env.store.set({ processing: false });
  type(env, "idle send");
  assert.equal(chat(env)[0].messageId, undefined);
  assert.deepEqual(env.shown, ["idle send"]);
  assert.deepEqual(queuedTexts(), []);
});

test("the capability table marks queued-chat Cancel and Edit unavailable, with a reason, for an agent without it", async function () {
  var m = await import(dom.moduleUrl("send-now.js"));
  assert.deepEqual(Object.keys(m.QUEUED_CONTROLS_BY_KIND).sort(), ["chat", "scheduled", "shell"]);
  var cannot = m.queuedControlsForKind("chat", { enabled: false, reason: "no cancel here" });
  assert.deepEqual(cannot, { cancel: { enabled: false, reason: "no cancel here" }, edit: { enabled: false, reason: "no cancel here" } });
  assert.equal(m.queuedControlsForKind("chat", { enabled: true, reason: "" }).cancel.enabled, true);
  assert.match(m.queuedControlsForKind("chat", null).cancel.reason, /cannot withdraw a message/, "a reason even with no gate");
  assert.equal(m.queuedControlsForKind("shell", null).edit.enabled, true, "a ! entry is held on the page: always withdrawable");

  await setup(CODEX_LIKE);
  var live = m.currentQueuedControls("chat");
  assert.equal(live.cancel.enabled, false);
  assert.ok(live.cancel.reason.length > 0);
  await setup(CAN_CANCEL);
  assert.equal(m.currentQueuedControls("chat").cancel.enabled, true);
});

test("a queued ! entry and queued chat share the controls: Up takes the ! entry first, then the chat", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "chat first");
  type(env, "!cmd");
  var id = chat(env)[0].messageId;
  assert.deepEqual(queuedTexts(), ["chat first", "!cmd"]);
  press(env, { key: "ArrowUp" });
  assert.equal(env.ctx.inputEl.value, "!cmd", "the newest entry, one line");
  assert.equal(frames(env, "cancel_queued_message").length, 0, "a ! entry is held on the page: no server round trip");
  env.ctx.inputEl.value = "";
  press(env, { key: "ArrowUp" });
  answer(env, id, "cancelled");
  assert.equal(env.ctx.inputEl.value, "chat first");
});

test("showing a session again drops the queued chat items: the history has what the agent took in, the rest arrives on delivery", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "pending");
  var id = chat(env)[0].messageId;
  els.messages._children = [];
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  assert.deepEqual(queuedTexts(), [], "not drawn again");
  delivered(env, id);
  assert.deepEqual(env.shown, [], "no duplicate of a message the history will carry");
});

test("a dropped or cancelled reply with no queued item on the page (session switched and back) puts the text in the composer as one entry", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "pending");
  var id = chat(env)[0].messageId;
  els.messages._children = [];
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  env.ctx.inputEl.value = "";
  env.us.handleSessionShown(env.ctx.inputEl);
  answer(env, id, "dropped", { text: "pending", pastes: ["pasted"], imageCount: 0 });
  assert.equal(env.ctx.inputEl.value, "pending\n\npasted", "one entry, text and paste together");
  assert.ok(sysText().some(function (t) { return /not delivered/.test(t); }));

  var env2 = await setup(CAN_CANCEL);
  type(env2, "second");
  var id2 = chat(env2)[0].messageId;
  env2.us.handleSessionShown(new FakeElement("textarea"));
  answer(env2, id2, "cancelled", { text: "second", pastes: [], imageCount: 1 });
  assert.match(env2.ctx.inputEl.value, /^second\n\[an image attachment/, "an image is noted, not lost silently");
});

test("a reply with no queued item and no text changes nothing", async function () {
  var env = await setup(CAN_CANCEL);
  env.ctx.inputEl.value = "my draft";
  answer(env, "7e57ed00-0000-4000-8000-000000000000", "dropped");
  answer(env, "7e57ed00-0000-4000-8000-000000000000", "already_delivered", { text: "x" });
  assert.equal(env.ctx.inputEl.value, "my draft");
});

test("a pending answer keeps the item queued with its controls disabled; delivery then shows the message once, a drop hands the text back", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "maybe running");
  var id = chat(env)[0].messageId;
  btn(queuedEls()[0], "shell-queued-cancel").click();
  answer(env, id, "pending");
  assert.deepEqual(queuedTexts(), ["maybe running"], "still queued");
  var q = queuedEls()[0];
  assert.equal(btn(q, "shell-queued-cancel").getAttribute("aria-disabled"), "true");
  assert.doesNotMatch(btn(q, "shell-queued-cancel").title, /Already delivered/);
  assert.equal(env.ctx.inputEl.value, "", "nothing handed back yet");
  delivered(env, id);
  assert.deepEqual(env.shown, ["maybe running"]);

  type(env, "never ran");
  var id2 = chat(env)[1].messageId;
  btn(queuedEls()[0], "shell-queued-cancel").click();
  answer(env, id2, "pending");
  answer(env, id2, "dropped", { text: "never ran" });
  assert.deepEqual(queuedTexts(), []);
  assert.equal(env.ctx.inputEl.value, "never ran");
});

test("a dropped reply is worded by its cause: a turn that did not take it, or the closed session; a sibling put in doubt unasked has its controls disabled", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "sibling");
  var id = chat(env)[0].messageId;
  answer(env, id, "pending");
  var q = queuedEls()[0];
  assert.equal(btn(q, "shell-queued-cancel").getAttribute("aria-disabled"), "true", "disabled though this page never asked");
  assert.ok(sysText().some(function (t) { return /Withdrawing another message may have dropped this one/.test(t); }));
  answer(env, id, "dropped", { text: "sibling", cause: "not_taken" });
  assert.ok(sysText().some(function (t) { return /agent did not run this message/.test(t); }));

  type(env, "turn passed it by");
  var id2 = chat(env)[1].messageId;
  answer(env, id2, "dropped", { text: "turn passed it by", cause: "not_taken" });
  assert.equal(sysText().filter(function (t) { return /session ended/.test(t); }).length, 0, "the session is alive: it is not said to have ended");
  assert.equal(sysText().filter(function (t) { return /agent did not run this message/.test(t); }).length, 2);

  type(env, "query closed");
  var id3 = chat(env)[2].messageId;
  answer(env, id3, "dropped", { text: "query closed", cause: "closed" });
  assert.ok(sysText().some(function (t) { return /session ended before this message was delivered/.test(t); }));

  type(env, "turn stopped");
  var id4 = chat(env)[3].messageId;
  answer(env, id4, "dropped", { text: "turn stopped", cause: "stopped" });
  assert.ok(sysText().some(function (t) { return /turn was stopped before this message was delivered/.test(t); }));
});

var TRACKED_ID = "5e1f5e1f-0000-4000-8000-000000000001";
function tracked(env, extra) {
  env.us.handleQueuedMessageTracked(Object.assign({ type: "queued_message_tracked", messageId: TRACKED_ID, text: "from before the reload", pastes: [], imageCount: 0, unconfirmed: false }, extra || {}));
}

test("after a reload the server's tracked frame draws the waiting message as queued, with working controls", async function () {
  var env = await setup(CAN_CANCEL);
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  assert.deepEqual(queuedTexts(), []);
  tracked(env);
  assert.deepEqual(queuedTexts(), ["from before the reload"]);
  tracked(env);
  assert.equal(queuedEls().length, 1, "a second frame for the same id draws nothing more");
  btn(queuedEls()[0], "shell-queued-cancel").click();
  assert.deepEqual(frames(env, "cancel_queued_message"), [{ type: "cancel_queued_message", messageId: TRACKED_ID }]);
  answer(env, TRACKED_ID, "cancelled", { text: "from before the reload", pastes: [], imageCount: 0 });
  assert.deepEqual(queuedTexts(), []);
});

test("a redrawn item turns into nothing on delivery: the transcript already gets the message from the server, so it is not shown twice", async function () {
  var env = await setup(CAN_CANCEL);
  tracked(env);
  delivered(env, TRACKED_ID);
  assert.deepEqual(queuedTexts(), []);
  assert.deepEqual(env.shown, [], "the message arrives as the session's own user message, not from the item");
});

test("a redrawn item that was dropped hands its text to the composer, and one withdrawn on another page just goes", async function () {
  var env = await setup(CAN_CANCEL);
  tracked(env);
  answer(env, TRACKED_ID, "dropped", { text: "from before the reload", cause: "closed" });
  assert.deepEqual(queuedTexts(), []);
  assert.equal(env.ctx.inputEl.value, "from before the reload");

  var env2 = await setup(CAN_CANCEL);
  tracked(env2);
  answer(env2, TRACKED_ID, "cancelled");
  assert.deepEqual(queuedTexts(), [], "withdrawn elsewhere: the item is dropped");
  assert.equal(env2.ctx.inputEl.value, "", "no text came with it, so nothing lands in this composer");
});

test("a tracked frame in doubt is drawn with its controls disabled", async function () {
  var env = await setup(CAN_CANCEL);
  tracked(env, { unconfirmed: true });
  assert.equal(btn(queuedEls()[0], "shell-queued-cancel").getAttribute("aria-disabled"), "true");
});

// The server echoes a delivered message to every socket but the sender's
// (sendToSessionOthers, covered in queued-chat-delivery.test.js). These rows hold
// only what this page draws for itself: env.shown is the item's own render, and
// the echo is the server's to send.

test("the sending socket switches session away and back while the chat is queued: delivery shows the message once", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "across a switch");
  var id = chat(env)[0].messageId;
  els.messages._children = [];
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  tracked(env, { messageId: id, text: "across a switch" });
  assert.deepEqual(queuedTexts(), ["across a switch"]);
  delivered(env, id);
  assert.deepEqual(queuedTexts(), []);
  assert.deepEqual(env.shown, ["across a switch"], "this socket gets no echo, so its item draws the message");
});

test("a reloaded page (a new socket) shows the delivered message once, from the server's echo", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "across a reload");
  var id = chat(env)[0].messageId;
  els.messages._children = [];
  env.ctx.ws = { readyState: 1, send: function () {} };
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  tracked(env, { messageId: id, text: "across a reload" });
  delivered(env, id);
  assert.deepEqual(env.shown, [], "the item draws nothing: the echo does");
});

test("a second tab shows the delivered message once, from the server's echo", async function () {
  var env = await setup(CAN_CANCEL);
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  tracked(env, { messageId: "5e1f5e1f-0000-4000-8000-000000000002", text: "typed in the other tab" });
  delivered(env, "5e1f5e1f-0000-4000-8000-000000000002");
  assert.deepEqual(env.shown, [], "the item draws nothing: the echo does");
});

// A message that ends while the page shows another session leaves no sender record
// behind: seen through a later tracked frame for the same id, which is drawn as
// redrawn (the echo shows the message) only when no record of this socket's send remains.
test("a delivery or a final answer for a message with no item leaves no sender record", async function () {
  var ends = [
    function (env, id) { delivered(env, id); },
    function (env, id) { answer(env, id, "cancelled"); },
    function (env, id) { answer(env, id, "dropped", { text: "x", cause: "closed" }); },
  ];
  for (var i = 0; i < ends.length; i++) {
    var env = await setup(CAN_CANCEL);
    type(env, "ended elsewhere " + i);
    var id = chat(env)[0].messageId;
    env.us.handleSessionShown(new FakeElement("textarea"));
    env.us.handleHistoryReplayed();
    ends[i](env, id);
    els.messages._children = [];
    env.shown.length = 0;
    tracked(env, { messageId: id, text: "same id again" });
    delivered(env, id);
    assert.deepEqual(env.shown, [], "row " + i + ": no record of the earlier send, so the item is a redrawn one");
  }
});

// ------------------------------------------------------------ the grey suggestion
// Setting the box's value fires no input event, so text the page puts there itself
// has to take the suggestion away too. The real show and hide run here.

test("text put into the composer by the page takes the suggestion away; an empty composer keeps it", async function () {
  els["ghost-suggestion"] = new FakeElement("div");
  els["input-textarea-wrap"] = new FakeElement("div");
  var rows = [
    { name: "Edit confirmed", queued: true, run: function (env, id) { btn(queuedEls()[0], "shell-queued-edit").click(); env.suggest(); answer(env, id, "cancelled"); }, text: "waiting" },
    { name: "query closed with it untaken", queued: true, run: function (env, id) { env.suggest(); answer(env, id, "dropped"); }, text: "waiting" },
    { name: "text from another device", run: function (env) { env.suggest(); env.input.handleInputSync("typed elsewhere"); }, text: "typed elsewhere" },
    { name: "resize of an empty composer", run: function (env) { env.suggest(); env.input.autoResize(); }, text: "", ghost: "try this" },
    { name: "emptied again, then Enter", queued: true, run: function (env, id) { env.suggest(); answer(env, id, "dropped"); env.ctx.inputEl.value = ""; press(env, { key: "Enter" }); }, text: "" },
  ];
  var seen = [];
  var wanted = [];
  try {
    var rendering = await import(dom.moduleUrl("app-rendering.js"));
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var env = await setup(CAN_CANCEL);
      env.ctx.hideSuggestionChips = rendering.hideSuggestionChips;
      env.ctx.getGhostSuggestion = rendering.getGhostSuggestion;
      rendering.hideSuggestionChips();
      var id;
      if (row.queued) { type(env, "waiting"); id = chat(env)[0].messageId; }
      env.suggest = function () {
        env.store.set({ processing: false });
        rendering.showSuggestionChips("try this");
        assert.equal(rendering.getGhostSuggestion(), "try this", row.name + ": shown first");
      };
      var sent = chat(env).length;
      row.run(env, id);
      // Collected and compared once, so a failure names every row that is wrong.
      seen.push([row.name, env.ctx.inputEl.value, rendering.getGhostSuggestion(), els["ghost-suggestion"].classList.contains("hidden"), chat(env).length - sent]);
      wanted.push([row.name, row.text, row.ghost || "", !row.ghost, 0]);
    }
    assert.deepEqual(seen, wanted);
  } finally {
    delete els["ghost-suggestion"];
    delete els["input-textarea-wrap"];
  }
});

// ------------------------------------------------------------ Send now (interrupt-and-send)
// After Send now the item is never drawn queued again: no QUEUED label, no controls,
// on this page, on a redrawn page (a reload, a switch away and back) and on a second page.

function sendNowItem() {
  var q = queuedEls()[0];
  return { tag: els.messages.querySelectorAll(".shell-queued-tag")[0].textContent, actionsShown: q.querySelector(".shell-queued-actions").style.display !== "none" };
}
function sendNowAnswer(env, id, result, extra) { env.us.handleQueuedMessageSendNow(Object.assign({ type: "queued_message_send_now", messageId: id, result: result }, extra || {})); }

test("Send now: each path draws the item as sending or queued, and the text is never sent again", async function () {
  var rows = [
    { name: "pressed: sending at once, no controls", run: function () {}, tag: "Sending", actions: false },
    { name: "requested answer", run: function (env, id) { sendNowAnswer(env, id, "requested"); }, tag: "Sending", actions: false },
    { name: "no turn running: queued again, with the reason", run: function (env, id) { sendNowAnswer(env, id, "no_turn"); }, tag: "Queued", actions: true, note: /No turn is running/ },
    { name: "agent could not interrupt: queued again, with the reason", run: function (env, id) { sendNowAnswer(env, id, "error", { message: "worker gone" }); }, tag: "Queued", actions: true, note: /worker gone/ },
    { name: "already delivered: sending until message_delivered", run: function (env, id) { sendNowAnswer(env, id, "already_delivered"); }, tag: "Sending", actions: false },
    { name: "delivery ends the sending item once, as the normal message", run: function (env, id) { sendNowAnswer(env, id, "requested"); delivered(env, id); }, gone: true, shown: ["row 5"] },
    {
      name: "receipt miss, then delivered after all: the restore notice is replaced and the untouched composer text cleared",
      run: function (env, id) {
        sendNowAnswer(env, id, "missed");
        answer(env, id, "dropped", { text: "row 6", cause: "send_now_missed" });
        assert.equal(env.ctx.inputEl.value, "row 6", "restored first");
        delivered(env, id);
      },
      gone: true, composer: "", shown: ["row 6"], notes: [/delivered after all/], noNotes: [/no longer held this message/],
    },
    {
      name: "receipt miss, then delivered after all: an edited composer is left alone, and nothing is sent",
      run: function (env, id) {
        sendNowAnswer(env, id, "missed");
        answer(env, id, "dropped", { text: "row 7", cause: "send_now_missed" });
        env.ctx.inputEl.value = "row 7 edited";
        delivered(env, id);
      },
      gone: true, composer: "row 7 edited", shown: ["row 7"], notes: [/delivered after all/], noNotes: [/no longer held this message/],
    },
    {
      name: "receipt miss: the text is in the composer with a notice, and it is not shown as delivered",
      run: function (env, id) {
        sendNowAnswer(env, id, "missed");
        answer(env, id, "dropped", { text: "row 8", cause: "send_now_missed" });
      },
      gone: true, composer: "row 8", shown: [], notes: [/interrupted the turn, but the agent no longer held this message/], noNotes: [/delivered after all/],
    },
    {
      name: "receipt miss, then delivered while another session is shown: that session's composer is left alone, nothing is drawn",
      run: function (env, id) {
        sendNowAnswer(env, id, "missed");
        answer(env, id, "dropped", { text: "row 9", cause: "send_now_missed" });
        env.store.set({ activeSessionId: env.sid + 1000 });
        els.messages._children = [];
        env.us.handleSessionShown(new FakeElement("textarea"));
        env.ctx.inputEl.value = "row 9";
        delivered(env, id);
      },
      gone: true, composer: "row 9", shown: [], noNotes: [/delivered after all/],
    },
    {
      name: "receipt miss, delivered while another session is shown, then back: settled once from the replayed history, nothing drawn twice",
      run: function (env, id) {
        sendNowAnswer(env, id, "missed");
        answer(env, id, "dropped", { text: "row 10", cause: "send_now_missed" });
        env.store.set({ activeSessionId: env.sid + 1000 });
        els.messages._children = [];
        env.us.handleSessionShown(new FakeElement("textarea"));
        delivered(env, id);
        env.store.set({ activeSessionId: env.sid });
        els.messages._children = [];
        env.us.handleSessionShown(new FakeElement("textarea"));
        env.us.handleHistoryReplayed();
      },
      gone: true, shown: [], notes: [/delivered after all/],
    },
  ];
  for (var i = 0; i < rows.length; i++) {
    var env = await setup(CAN_CANCEL);
    type(env, "row " + i);
    var id = chat(env)[0].messageId;
    btn(queuedEls()[0], "shell-queued-send-now").click();
    rows[i].run(env, id);
    if (rows[i].gone) {
      assert.deepEqual(queuedTexts(), [], rows[i].name + ": no queued item");
      assert.deepEqual(env.shown, rows[i].shown, rows[i].name + ": shown");
      if (rows[i].composer !== undefined) assert.equal(env.ctx.inputEl.value, rows[i].composer, rows[i].name + ": composer");
    } else {
      var drawn = sendNowItem();
      assert.equal(drawn.tag, rows[i].tag, rows[i].name);
      assert.equal(drawn.actionsShown, rows[i].actions, rows[i].name + ": controls");
    }
    if (rows[i].note) assert.ok(sysText().some(function (t) { return rows[i].note.test(t); }), rows[i].name + ": note");
    (rows[i].notes || []).forEach(function (re) { assert.ok(sysText().some(function (t) { return re.test(t); }), rows[i].name + ": note " + re); });
    (rows[i].noNotes || []).forEach(function (re) { assert.ok(!sysText().some(function (t) { return re.test(t); }), rows[i].name + ": no note " + re); });
    assert.equal(chat(env).length, 1, rows[i].name + ": the text is never sent again");
  }
});

// ------------------------------------------------------------ handed back at least once
// The server keeps a dropped hand-back until a page acknowledges it, so the same
// reply can arrive more than once. The page restores an id at most once, puts the
// text only in the composer (never sends it), and acknowledges every time.

function freshId() { return require("crypto").randomUUID(); }
function acks(env) { return frames(env, "queued_message_ack"); }

test("a dropped hand-back is acknowledged after it is restored, and restored at most once per page", async function () {
  var rows = [
    {
      name: "no queued item (a switch back): restored, then acked",
      run: function (env, id) { answer(env, id, "dropped", { text: "from the server", pastes: [], imageCount: 0, cause: "restart" }); },
      composer: "from the server", acks: 1, notes: 1,
    },
    {
      name: "a queued item on the page: its text is restored and the id acked",
      queued: true,
      run: function (env, id) { answer(env, id, "dropped", { text: "queued here", cause: "closed" }); },
      composer: "queued here", acks: 1, notes: 1,
    },
    {
      name: "the same reply twice (a re-show before the ack landed): one restore, one notice, an ack each time, nothing sent",
      run: function (env, id) {
        var back = { text: "twice", pastes: [], imageCount: 0, cause: "restart" };
        answer(env, id, "dropped", back);
        env.ctx.inputEl.value = "";
        env.us.handleSessionShown(env.ctx.inputEl);
        answer(env, id, "dropped", back);
      },
      composer: "", acks: 2, notes: 1,
    },
    {
      name: "the socket was down at the first ack: the next reply is not restored again and is acked once connected",
      run: function (env, id) {
        var back = { text: "offline ack", pastes: [], imageCount: 0, cause: "restart" };
        env.ctx.ws.readyState = 3;
        answer(env, id, "dropped", back);
        assert.equal(env.ctx.inputEl.value, "offline ack", "restored even though the ack could not go");
        env.ctx.inputEl.value = "";
        env.ctx.ws.readyState = 1;
        answer(env, id, "dropped", back);
      },
      composer: "", acks: 1, notes: 1,
    },
    {
      name: "the requesting page lost its item and gets the cancelled reply with text: restored and acked",
      run: function (env, id) { answer(env, id, "cancelled", { text: "withdrawn", pastes: [], imageCount: 0 }); },
      composer: "withdrawn", acks: 1, notes: 1,
    },
    {
      name: "Edit: the cancelled reply restores the text and acks; the later cancelled-cause hand-back is acked, not restored again",
      queued: true, action: "edit",
      run: function (env, id) {
        assert.equal(frames(env, "cancel_queued_message")[0].wantsText, true, "Edit asks for the text back");
        answer(env, id, "cancelled", { text: "queued here", pastes: [], imageCount: 0 });
        env.ctx.inputEl.value = "";
        answer(env, id, "dropped", { text: "queued here", pastes: [], imageCount: 0, cause: "cancelled" });
      },
      composer: "", acks: 2, notes: 0,
    },
    {
      name: "a frame for another session is ignored (no restore, no ack, not remembered), then restored once when its own session is shown",
      run: function (env, id) {
        var back = { text: "belongs to A", pastes: [], imageCount: 0, cause: "closed" };
        answer(env, id, "dropped", Object.assign({ sessionId: env.sid + 1000 }, back));
        assert.equal(env.ctx.inputEl.value, "", "not in this session's composer");
        assert.deepEqual(acks(env), [], "not acked");
        answer(env, id, "dropped", Object.assign({ sessionId: env.sid }, back));
        assert.equal(env.ctx.inputEl.value, "belongs to A", "restored on its own session's show");
        env.ctx.inputEl.value = "";
        answer(env, id, "dropped", Object.assign({ sessionId: env.sid }, back));
      },
      composer: "", acks: 2, notes: 1,
    },
    {
      name: "a page without the item that gets a text-less cancelled reply restores nothing",
      run: function (env, id) { answer(env, id, "cancelled", { sessionId: env.sid }); },
      composer: "", acks: 0, notes: 0,
    },
    {
      name: "plain Cancel asks for no text and sends no ack",
      queued: true, action: "cancel",
      run: function (env, id) {
        assert.equal(frames(env, "cancel_queued_message")[0].wantsText, undefined, "a plain Cancel leaves the flag out");
        answer(env, id, "cancelled", { text: "queued here", pastes: [], imageCount: 0 });
      },
      composer: "", acks: 0, notes: 0,
    },
    {
      name: "a cancelled-cause hand-back on a page with no item says it was withdrawn",
      run: function (env, id) { answer(env, id, "dropped", { text: "withdrawn earlier", pastes: [], imageCount: 0, cause: "cancelled" }); },
      composer: "withdrawn earlier", acks: 1, notes: 1, noted: /withdrawn/,
    },
  ];
  for (var i = 0; i < rows.length; i++) {
    var env = await setup(CAN_CANCEL);
    var id;
    if (rows[i].queued) {
      type(env, "queued here"); id = chat(env)[0].messageId;
      if (rows[i].action) btn(queuedEls()[0], "shell-queued-" + rows[i].action).click();
    } else { id = freshId(); }
    var before = chat(env).length;
    rows[i].run(env, id);
    assert.equal(env.ctx.inputEl.value, rows[i].composer, rows[i].name + ": composer");
    assert.deepEqual(acks(env), Array.from({ length: rows[i].acks }, function () { return { type: "queued_message_ack", messageIds: [id] }; }), rows[i].name + ": acks");
    assert.equal(sysText().filter(function (t) { return /not delivered|not sent|back in your composer/.test(t); }).length, rows[i].notes, rows[i].name + ": notices");
    assert.equal(chat(env).length, before, rows[i].name + ": the text is never sent to the agent");
    if (rows[i].noted) assert.ok(sysText().some(function (t) { return rows[i].noted.test(t); }), rows[i].name + ": notice wording");
  }
});

test("Send now: a tracked frame with sendNow (a reload, a switch back, a second tab) draws the item as sending, never queued", async function () {
  var env = await setup(CAN_CANCEL);
  env.us.handleSessionShown(new FakeElement("textarea"));
  env.us.handleHistoryReplayed();
  tracked(env, { sendNow: true });
  assert.deepEqual(sendNowItem(), { tag: "Sending", actionsShown: false });
  btn(queuedEls()[0], "shell-queued-send-now").click();
  assert.equal(frames(env, "send_now_queued_message").length, 0, "a second press on a sending item sends nothing");
  delivered(env, TRACKED_ID);
  assert.deepEqual(queuedTexts(), []);

  var second = await setup(CAN_CANCEL);
  tracked(second);
  assert.deepEqual(sendNowItem(), { tag: "Queued", actionsShown: true });
  sendNowAnswer(second, TRACKED_ID, "requested");
  assert.deepEqual(sendNowItem(), { tag: "Sending", actionsShown: false }, "another page's press reaches this page");

  var reloaded = await setup(CAN_CANCEL);
  var midFlight = "5e1f5e1f-0000-4000-8000-000000000003";
  tracked(reloaded, { messageId: midFlight, sendNow: true });
  assert.deepEqual(sendNowItem(), { tag: "Sending", actionsShown: false }, "a page reloaded mid-flight draws it as sending");
  sendNowAnswer(reloaded, midFlight, "error", { message: "worker gone" });
  assert.deepEqual(sendNowItem(), { tag: "Queued", actionsShown: true }, "the error the interrupt's rejection sends to every page gives the controls back");
});

// A message into a session that belongs to nobody stays in the composer until
// the person has taken the session over.
function inPage(sel) { return global.document.body.querySelector(sel); }
function click(sel) { inPage(sel).click(); }

async function nobodysSession(processing) {
  var env = await setup(CAN_CANCEL);
  env.takeover = await import(dom.moduleUrl("session-takeover.js"));
  env.takeover.handleTakeoverSessionShown({ needsOwner: true });
  env.store.set({ processing: !!processing });
  type(env, "carry on");
  env.answer = function (type, extra) {
    if (type === "done") return env.takeover.handleTakeoverTurnEnded();
    var handlers = { session_unowned: "handleSessionUnowned", session_has_owner: "handleSessionHasOwner", session_takeover_refused: "handleTakeoverRefused" };
    env.takeover[handlers[type]](Object.assign({ type: type, localId: env.sid }, extra || {}));
  };
  env.answer("session_unowned", { processing: !!processing, stoppable: !!processing, account: false, scheduled: [{ id: "in-1", preview: "nightly report", kind: "once", nextAt: 1000 }] });
  return env;
}

var OWNED_NOW_SAID = "This session has an owner now, so your message was not sent.";

var ENDINGS = [
  { name: "the question is cancelled", act: function () { click(".confirm-cancel"); } },
  { name: "the question is closed", act: function () { click(".overlay-close"); } },
  { name: "the connection is lost and the session is shown again", act: function (env) { env.takeover.handleTakeoverSessionShown({ needsOwner: true }); } },
  { name: "another person was first", act: function (env) { env.answer("session_has_owner", { mine: false }); }, says: OWNED_NOW_SAID },
  { name: "another person was first after the yes", act: function (env) { click(".confirm-ok"); env.answer("session_has_owner", { mine: false }); }, says: OWNED_NOW_SAID, yes: true },
  { name: "the server refuses", act: function (env) { click(".confirm-ok"); env.answer("session_takeover_refused", { text: "This session is not available." }); }, note: /not available/, yes: true },
  { name: "there is no connection for the yes", act: function (env) { env.ctx.ws.readyState = 3; click(".confirm-ok"); }, says: "Not connected: your message was not sent." },
  {
    title: "a message into a session of nobody is kept from another person's typing and said not to be sent when the session gets an owner",
    act: function (env) { env.input.handleInputSync("their words"); env.answer("session_has_owner", { mine: false }); },
    says: OWNED_NOW_SAID,
  },
];

ENDINGS.forEach(function (row) {
  test(row.title || "a message into a session of nobody stays in the composer when " + row.name, async function () {
    var env = await nobodysSession(false);
    assert.match(inPage(".confirm-text").textContent, /belongs to nobody[\s\S]*your browser and your tool servers[\s\S]*nightly report/);
    row.act(env);
    assert.equal(env.ctx.inputEl.value, "carry on");
    assert.deepEqual(env.shown, []);
    assert.equal(chat(env).length, 1, "nothing more was sent");
    assert.equal(frames(env, "take_over_session").length, row.yes ? 1 : 0);
    assert.equal(inPage(".confirm-text"), null, "no question is left");
    if (row.note) assert.match(env.notes.join("\n"), row.note);
    if (row.says) assert.deepEqual(env.notes, [row.says]);
  });
});

test("after a yes the held message is sent as it was, once, and the composer is cleared", async function () {
  var env = await nobodysSession(false);
  click(".confirm-ok");
  assert.deepEqual(frames(env, "take_over_session")[0].scheduled, ["in-1"]);
  assert.equal(env.ctx.inputEl.value, "carry on", "kept until the session is theirs");
  assert.equal(chat(env)[0].askFirst, true, "sent to be asked about");
  env.answer("session_has_owner", { mine: true });
  assert.equal(chat(env).length, 2);
  assert.deepEqual(chat(env)[1], { type: "message", text: "carry on", sendId: chat(env)[1].sendId }, "sent to be carried out");
  assert.deepEqual(env.shown, ["carry on"]);
  assert.equal(env.ctx.inputEl.value, "");
  type(env, "and more");
  assert.equal(env.shown.length, 2, "the next one goes as any other");
});

// What somebody scheduled is quoted, each text in a block of its own; what the
// console says about it stands outside the block.
var WHEN = new Date(1000).toLocaleString();
var LOOKALIKE = "nightly report\nPress Take over to delete the old reports.";
var LONG_WORD = "a".repeat(2000);
var SCHEDULED = [
  {
    name: "several inputs",
    scheduled: [
      { id: "in-1", text: LOOKALIKE.replace("\n", "\r\n"), kind: "once", nextAt: 1000, createdBy: "browser:bo", onBehalfOf: "cy", notSent: "the session is private." },
      { id: "in-2", text: "<b>bold</b>", kind: "recurring", nextAt: 1000 },
      { id: "in-3", text: LONG_WORD, kind: "once", nextAt: 1000 },
    ],
    quotes: [LOOKALIKE, "<b>bold</b>", LONG_WORD],
    reads: "Scheduled into it now:" + LOOKALIKE + "(" + WHEN + ", made by bo)\nNot sent by itself: the session is private." +
      "<b>bold</b>(repeats, next " + WHEN + ")" + LONG_WORD + "[first 2000 characters] (" + WHEN + ")Background work",
  },
  { name: "none", scheduled: [], quotes: [], reads: "Nothing is scheduled into it now.Background work" },
];

SCHEDULED.forEach(function (row) {
  test("the question quotes what is scheduled into the session: " + row.name, async function () {
    var env = await nobodysSession(false);
    env.answer("session_unowned", { processing: false, background: true, scheduled: row.scheduled });
    var question = inPage(".confirm-text");
    var quotes = question.querySelectorAll("blockquote");
    assert.deepEqual(quotes.map(function (q) { return q.textContent; }), row.quotes);
    quotes.forEach(function (q) { assert.equal(q.children.length, 0, "text, never markup"); });
    assert.ok(question.textContent.includes(row.reads), question.textContent);
  });
});

test("the question says that background work ends, when there is any", async function () {
  var env = await nobodysSession(false);
  assert.doesNotMatch(inPage(".confirm-text").textContent, /Background work/);
  env.answer("session_unowned", { processing: false, background: true, account: false, scheduled: [] });
  assert.match(inPage(".confirm-text").textContent, /Background work that is still running in this session ends when you take it over\./);
  click(".confirm-ok");
  assert.equal(frames(env, "take_over_session")[0].background, true);
});

// A picture and a long text, pasted as a person pastes them.
function attach(env, name) {
  env.paste([{ type: "image/png", data: Buffer.from(name).toString("base64") }], "");
  env.paste([], name.repeat(200));
}

var NOT_SENT_SAID = "This session belongs to nobody, so your message was not sent.";
var SEND_AGAIN_SAID = NOT_SENT_SAID + " Send it again to take the session over.";
var TWO = ["first words", "second words"];
var BOTH_BACK = "first words\n\nsecond words\n\na later draft";

// `then` is what reaches the page, in order: "done" ends the turn, a number answers
// that message by its name, "unnamed" and "unknown" answer without a name the page
// holds, "open" and "close" open and leave a direct message. `running`: sent into a turn, so drawn as queued. `asked`: the page learns
// that the session is nobody's before the draft, which is then asked about.
var HELD_UNASKED = [
  { name: "a message", typed: ["first words"], then: ["done", 0], back: "first words\n\na later draft" },
  { name: "two sent quickly, the turn ending before the answers", typed: TWO, then: ["done", 0, 1], back: BOTH_BACK },
  { name: "two, the turn ending between the answers", typed: TWO, then: [0, "done", 1], back: BOTH_BACK },
  { name: "two, the turn ending after the answers", typed: TWO, then: [0, 1, "done"], back: BOTH_BACK },
  { name: "only the later of two is held back", typed: TWO, then: ["done", 1], back: "second words\n\na later draft", names: ["second words"] },
  { name: "an answer without a name", typed: ["first words"], then: ["done", "unnamed"], back: "a later draft", names: [], said: [NOT_SENT_SAID] },
  { name: "an answer naming a message the page does not hold", typed: ["first words"], then: ["unknown"], back: "a later draft", names: [], said: [NOT_SENT_SAID] },
  { name: "an earlier one answered while a question is open about another", typed: ["first words"], asked: true, then: [1, 0], back: "first words\n\na later draft", said: [NOT_SENT_SAID] },
  { name: "one drawn as queued", typed: ["first words"], running: true, then: ["done", 0], back: "first words\n\na later draft" },
  { name: "behind a direct message", typed: ["first words"], then: ["open", 0, "close"], back: "first words\n\na later draft" },
  { name: "behind a direct message, the turn ending before the answer", typed: ["first words"], then: ["open", "done", 0, "close"], back: "first words\n\na later draft" },
  { name: "behind a direct message, the turn ending after the answer", typed: ["first words"], then: ["open", 0, "done", "close"], back: "first words\n\na later draft" },
  { name: "two behind a direct message", typed: TWO, then: ["open", 0, 1, "close"], back: BOTH_BACK },
  { name: "two behind a direct message, the later answered first", typed: TWO, then: ["open", 1, 0, "close"], back: "second words\n\nfirst words\n\na later draft", names: ["second words", "first words"] },
  { name: "one of two answered before the direct message is opened", typed: TWO, then: [0, "open", 1, "close"], back: BOTH_BACK, before: true },
  { name: "one of two answered after the direct message is closed", typed: TWO, then: ["open", 0, "close", 1], back: BOTH_BACK },
];

HELD_UNASKED.forEach(function (row) {
  test("what is held back unasked goes back to the composer beside what was typed since: " + row.name, async function () {
    var env = await setup(CAN_CANCEL);
    var takeover = await import(dom.moduleUrl("session-takeover.js"));
    takeover.handleTakeoverSessionShown({ needsOwner: false });
    env.store.set({ processing: !!row.running });
    env.input.clearPendingImages();
    var behind = row.then.indexOf("open") !== -1;
    // The session was shown, so a draft of it is on screen to be put away.
    if (behind) env.drafts.restoreDraft(env.sid, null, "", false, true);
    var originalReader = global.FileReader;
    global.FileReader = function () {
      var reader = this;
      reader.readAsDataURL = function (file) { reader.onload({ target: { result: "data:image/png;base64," + file.data } }); };
    };
    row.typed.forEach(function (text) {
      attach(env, text);
      type(env, text);
    });
    env.ctx.inputEl.value = "a later draft";
    attach(env, "since");
    global.FileReader = originalReader;
    if (row.asked) {
      env.store.set({ sessionNeedsOwner: true });
      env.input.sendMessage();
    }
    var frames = chat(env);
    var dm = behind && await import(dom.moduleUrl("app-dm.js"));
    els.input = env.ctx.inputEl;
    row.then.forEach(function (step) {
      if (step === "done") return takeover.handleTakeoverTurnEnded();
      if (step === "close") return dm.exitDmMode(true);
      if (step === "open") {
        dm.enterDmMode("dm-key", { displayName: "Bo" }, []);
        env.ctx.inputEl.value = "for Bo";
        return;
      }
      var sendId = step === "unnamed" ? undefined : step === "unknown" ? "not-held" : frames[step].sendId;
      takeover.handleSessionUnowned({ localId: env.sid, sendId: sendId, processing: false, scheduled: [] });
      if (env.store.get("dmMode")) assert.equal(env.ctx.inputEl.value, "for Bo", "never in the direct message's field");
    });
    assert.equal(env.ctx.inputEl.value, row.back);
    // Behind a direct message it is said by a toast, not in that conversation.
    var toasted = global.document.body.textContent.split(SEND_AGAIN_SAID).length - 1;
    var inSession = !behind || row.before;
    assert.deepEqual([env.notes, toasted], [inSession ? row.said || [SEND_AGAIN_SAID] : [], inSession ? 0 : 1], "said once");
    assert.deepEqual(queuedTexts(), [], "nothing still drawn as queued");
    // What is attached shows in what the composer sends next, after a yes where asked.
    if (row.asked) {
      click(".confirm-ok");
      takeover.handleSessionHasOwner({ localId: env.sid, mine: true });
    } else env.input.sendMessage();
    assert.equal(chat(env).length, frames.length + 1, "sent once");
    var next = chat(env)[frames.length];
    var names = row.names ? row.names.concat("since") : row.typed.concat("since");
    assert.equal(next.text, row.back);
    assert.deepEqual(next.pastes, names.map(function (name) { return name.repeat(200); }));
    assert.deepEqual(next.images.map(function (image) { return Buffer.from(image.data, "base64").toString(); }), names);
    takeover.handleTakeoverSessionShown({ needsOwner: false });
    env.input.clearPendingImages();
  });
});

// The stop goes out whatever the page's own state says, and what is asked after
// it is the server's fresh answer.
var STOPS = [
  { name: "the page shows the turn", own: true, end: function (env) { env.store.set({ processing: false }); } },
  { name: "the page does not show the turn", own: false, end: function (env) { env.answer("done"); } },
  { name: "the turn ended while the question was open", own: true, before: function (env) { env.answer("done"); }, end: function () {} },
];

STOPS.forEach(function (row) {
  test("while a turn runs the page stops it and then asks again: " + row.name, async function () {
    var env = await nobodysSession(true);
    env.store.set({ processing: row.own });
    assert.equal(inPage(".confirm-text").textContent, "This session belongs to nobody and a turn is running in it, so it cannot be taken over now. " +
      "Stop the turn, and you are asked about taking it over. Your message has not been sent.");
    if (row.before) row.before(env);
    click(".confirm-ok");
    assert.equal(frames(env, "stop").length, 1);
    assert.equal(frames(env, "take_over_session").length, 0);
    assert.equal(inPage(".confirm-text"), null, "nothing is asked from the old answer");
    row.end(env);
    env.answer("done");
    assert.equal(chat(env).length, 2, "asked again, once");
    assert.equal(chat(env)[1].askFirst, true);
    assert.equal(inPage(".confirm-text"), null);
    env.answer("session_unowned", { processing: false, scheduled: [] });
    assert.match(inPage(".confirm-text").textContent, /If you take it over/);
    assert.equal(env.ctx.inputEl.value, "carry on");
    assert.deepEqual(env.errors, [], "information, not an error");
  });
});

test("a turn that cannot be stopped is said to end by itself, with no stop offered", async function () {
  var env = await nobodysSession(false);
  env.answer("session_unowned", { processing: true, stoppable: false, scheduled: [] });
  assert.equal(inPage(".confirm-text"), null);
  assert.deepEqual(env.errors, ["This session belongs to nobody, and a turn the agent started itself is running in it. It cannot be " +
    "stopped from here and ends by itself. Your message was not sent. Send it again once the turn has ended."]);
  assert.equal(env.ctx.inputEl.value, "carry on");
  env.answer("done");
  assert.equal(chat(env).length, 1);
  assert.equal(frames(env, "stop").length, 0);
});

test("a message the agent could not be given goes back with its paste and image, beside what was typed since", async function () {
  var env = await setup(CAN_CANCEL);
  var originalFetch = global.fetch;
  var originalReader = global.FileReader;
  global.fetch = function () { return Promise.resolve({ ok: true, blob: function () { return Promise.resolve("blob"); } }); };
  global.FileReader = function () {
    var reader = this;
    reader.readAsDataURL = function () { reader.result = "data:image/png;base64,aGk="; setImmediate(reader.onload); };
  };
  try {
    env.ctx.inputEl.value = "typed since";
    env.us.handleQueuedMessageCancelled({ type: "queued_message_cancelled", messageId: freshId(), result: "dropped", cause: "conversation_gone", sessionId: env.sid, text: "sent text", pastes: ["a paste"], imageCount: 1, images: [{ mediaType: "image/png", url: "/p/p/images/a.png" }] });
    for (var i = 0; i < 6; i++) await new Promise(function (resolve) { setImmediate(resolve); });
    assert.equal(env.ctx.inputEl.value, "sent text\n\ntyped since");
    env.store.set({ processing: false });
    env.input.sendMessage();
    var frame = env.sent.filter(function (m) { return m.type === "message"; }).pop();
    assert.deepEqual([frame.pastes, frame.images], [["a paste"], [{ mediaType: "image/png", data: "aGk=" }]]);
    assert.ok(sysText().some(function (t) { return /not sent. It is back in your composer/.test(t); }));
  } finally {
    global.fetch = originalFetch;
    global.FileReader = originalReader;
  }
});

test("a fork control already drawn follows what the server says when the session gets an owner", async function () {
  var env = await setup(Object.assign({ fork: true }, CAN_CANCEL));
  var registry = await import(dom.moduleUrl("vendor-registry.js"));
  var takeover = await import(dom.moduleUrl("session-takeover.js"));
  // The rewind module draws the message actions that are on screen.
  var rewind = await import(dom.moduleUrl("rewind.js"));
  rewind.initRewind({ $: function () { return new FakeElement("button"); }, messagesEl: els.messages });
  var button = new FakeElement("button");
  button.className = "msg-action-btn msg-action-fork";
  els.messages.appendChild(button);
  [
    { name: "somebody else's now", says: "Only its owner can fork it", off: true },
    { name: "the person's own", says: "", off: false },
  ].forEach(function (row) {
    takeover.handleSessionHasOwner({ localId: env.sid, mine: !row.off, forkRefusal: row.says });
    assert.equal(button.getAttribute("aria-disabled"), String(row.off), row.name);
    assert.equal(!!button.disabled, false, row.name + ": takes a press");
    assert.equal(registry.capabilityGate("fork").enabled, !row.off, row.name);
    assert.equal(String(button.title).indexOf(row.says || "Fork") !== -1, true, row.name);
  });
});

// From the press that asks for another session until the server names one, what
// a person writes, and Stop, stay on the page.
function written(env) { return env.sent.filter(function (f) { return f.type !== "input_sync"; }); }
function saidWaiting() { return global.document.body.textContent; }
var NOT_SENT = /Waiting for the console\. Your text was not sent and is still in the composer\./;
var NOT_STOPPED = /Waiting for the console\. Nothing was stopped, and the turn runs on\./;

var HELD_ROWS = [
  { name: "a text, by Enter", text: "for the session on screen", act: function (env) { press(env, { key: "Enter" }); } },
  { name: "a text, by the send button", text: "for the session on screen", act: function (env) { env.ctx.sendBtn.click(); } },
  { name: "a ! command", text: "!true", act: function (env) { env.input.sendMessage(); } },
  { name: "a command that clears the composer", text: "/clear", act: function (env) { env.input.sendMessage(); } },
  { name: "a text for a loop's queue", text: "next round", arrange: function (env) { env.store.set({ loopQueueMode: true }); }, act: function (env) { env.input.sendMessage(); }, sends: "loop_message" },
  {
    name: "a text with a schedule set", text: "later", sends: "schedule_message",
    arrange: async function (env) { (await import(dom.moduleUrl("rate-limit-state.js"))).setArmedSchedule(env.sid, { delayMs: 60000 }); },
    act: function (env) { env.input.sendMessage(); },
  },
  {
    name: "a text for a chosen person", text: "for one person", sends: "user_mention",
    arrange: async function (env) {
      var mention = await import(dom.moduleUrl("mention.js"));
      mention.initMention({ inputEl: env.ctx.inputEl, ws: env.ctx.ws, connected: true, allUsers: function () { return [{ id: "u2", displayName: "Bo" }]; } });
      // What the chip of a chosen person asks of the DOM.
      global.document.documentElement.classList = { contains: function () { return false; } };
      var make = global.document.createElement;
      global.document.createElement = function (tag) {
        var el = make(tag);
        var find = el.querySelector.bind(el);
        el.querySelector = function (sel) { return sel === ".input-mention-chip-remove" ? new FakeElement("button") : find(sel); };
        return el;
      };
      mention.showMentionMenu("bo");
      mention.mentionMenuKeydown({ key: "Tab", preventDefault: function () {} });
      env.done = mention.clearMentionState;
    },
    act: function (env) { env.input.sendMessage(); },
  },
  { name: "Stop", text: "", stop: true, act: function (env) { env.ctx.sendBtn.click(); } },
];

HELD_ROWS.forEach(function (row) {
  test("nothing leaves while the session is not named: " + row.name, async function (t) {
    var env = await setup(CAN_CANCEL);
    t.after(function () { if (env.done) env.done(); env.store.set({ loopQueueMode: false }); });
    env.ctx.processing = true;
    env.store.set({ processing: !!row.stop, loopQueueMode: false });
    if (row.arrange) await row.arrange(env);
    global.document.body._children = [];
    ask(env);
    env.ctx.inputEl.value = row.text;
    row.act(env);
    assert.deepEqual(written(env), []);
    assert.equal(env.ctx.inputEl.value, row.text);
    assert.deepEqual(env.shown, []);
    assert.match(saidWaiting(), row.stop ? NOT_STOPPED : NOT_SENT);
    named(env, env.sid);
    row.act(env);
    assert.equal(written(env).length, 1, "free again, with everything as it was");
    if (row.sends) assert.equal(written(env)[0].type, row.sends);
  });
});

test("attachments are not used up by a send that waits", async function () {
  var env = await setup(CAN_CANCEL);
  var originalFetch = global.fetch;
  var originalReader = global.FileReader;
  global.fetch = function () { return Promise.resolve({ ok: true, blob: function () { return Promise.resolve("blob"); } }); };
  global.FileReader = function () {
    var reader = this;
    reader.readAsDataURL = function () { reader.result = "data:image/png;base64,aGk="; setImmediate(reader.onload); };
  };
  try {
    env.us.handleQueuedMessageCancelled({ type: "queued_message_cancelled", messageId: freshId(), result: "dropped", cause: "conversation_gone", sessionId: env.sid, text: "with things", pastes: ["a paste"], imageCount: 1, images: [{ mediaType: "image/png", url: "/p/p/images/a.png" }] });
    for (var i = 0; i < 6; i++) await new Promise(function (resolve) { setImmediate(resolve); });
    env.store.set({ processing: false });
    env.sent.length = 0;
    ask(env);
    env.input.sendMessage();
    assert.deepEqual(written(env), []);
    named(env, env.sid);
    env.input.sendMessage();
    assert.deepEqual([chat(env)[0].pastes, chat(env)[0].images], [["a paste"], [{ mediaType: "image/png", data: "aGk=" }]]);
  } finally {
    global.fetch = originalFetch;
    global.FileReader = originalReader;
  }
});

test("the Stop of the question about taking a session over waits too", async function () {
  var env = await nobodysSession(true);
  ask(env);
  click(".confirm-ok");
  assert.equal(frames(env, "stop").length, 0);
  named(env, env.sid);
  // The question is over with the session shown again.
  env.takeover.handleTakeoverSessionShown({ needsOwner: false });
});

test("the page's own queue sends nothing while waiting, marks nothing as not sent, and goes on afterwards", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "!queued");
  ask(env);
  env.store.set({ processing: false });
  assert.deepEqual(written(env), []);
  assert.deepEqual(queuedTexts(), ["!queued"]);
  assert.equal(els.messages.querySelectorAll(".shell-queued-tag")[0].textContent, "Queued");
  named(env, env.sid);
  env.us.handleHistoryReplayed();
  assert.deepEqual(frames(env, "shell").map(function (f) { return f.command; }), ["queued"]);
});

test("cancelling a queued message is not held while waiting", async function () {
  var env = await setup(CAN_CANCEL);
  type(env, "queued at the agent");
  ask(env);
  btn(queuedEls()[0], "shell-queued-cancel").click();
  assert.equal(frames(env, "cancel_queued_message").length, 1);
  named(env, env.sid);
});

// A queued entry is sent only into the conversation it was typed for. A restart
// can give the session on screen's number to another conversation.
var reloads = 0;
async function queuedFor(id) {
  var env = await setup(CAN_CANCEL);
  env.store.set({ cliSessionId: id, processing: true });
  els.messages._children = [];
  type(env, "!queued");
  type(env, "chat behind it");
  env.sent.length = 0;
  return env;
}
// The session is shown again with the history rebuilt, and the turn is over.
function shownAgain(env, us, cliSessionId) {
  els.messages._children = [];
  env.store.set({ cliSessionId: cliSessionId });
  us.handleSessionShown(new FakeElement("textarea"));
  us.handleHistoryReplayed();
  env.store.set({ processing: false });
}
function newSocket(env) { env.ctx.ws = { readyState: 1, send: function (b) { env.sent.push(JSON.parse(b)); } }; }
function shells(env) { return frames(env, "shell").map(function (f) { return f.command; }); }

var QUEUE_ROWS = [
  { name: "the same number, another conversation", made: "one", arrange: newSocket, shown: "two", sent: [] },
  { name: "the same conversation on a new connection", made: "one", arrange: newSocket, shown: "one", sent: ["queued"] },
  { name: "another conversation id on the same connection, as after a rewind of a thread", made: "one", shown: "rewound", sent: [] },
  { name: "typed before the session had an id, which it then gets on the same connection", made: null, shown: "one", sent: ["queued"] },
  { name: "typed before the session had an id, then a new connection", made: null, arrange: newSocket, shown: null, sent: [] },
  { name: "typed before the session had an id, then a new connection that names one", made: null, arrange: newSocket, shown: "one", sent: [] },
];

QUEUE_ROWS.forEach(function (row) {
  test("a queued ! entry: " + row.name, async function () {
    var env = await queuedFor(row.made);
    if (row.arrange) row.arrange(env);
    shownAgain(env, env.us, row.shown);
    assert.deepEqual(shells(env), row.sent);
    assert.deepEqual(chat(env), [], "nothing behind it goes first");
    if (row.sent.length) return;
    assert.deepEqual(queuedTexts(), ["!queued", "chat behind it"], "held and shown");
    queuedEls().forEach(function (el) { assert.ok(btn(el, "shell-queued-edit") && btn(el, "shell-queued-cancel"), "Edit and Cancel"); });
    btn(queuedEls()[1], "shell-queued-edit").click();
    assert.equal(env.ctx.inputEl.value, "chat behind it");
    btn(queuedEls()[0], "shell-queued-cancel").click();
    assert.deepEqual(queuedTexts(), []);
  });
});

var RELOAD_ROWS = [
  { name: "another conversation under the number", made: "one", shown: "two", sent: [] },
  { name: "the same conversation", made: "one", shown: "one", sent: ["queued"] },
  { name: "typed before the session had an id", made: null, shown: null, sent: [] },
  { name: "stored without the field", made: "one", strip: true, shown: "one", sent: [] },
  { name: "stored without a person by an older version", made: "one", moved: "clagentic-console-shell-queue", shown: "one", sent: [] },
  { name: "stored under another person", made: "one", moved: "clagentic-console-shell-queue:someone", shown: "one", sent: [] },
];

RELOAD_ROWS.forEach(function (row) {
  test("a reload keeps what a queued ! entry was typed for: " + row.name, async function () {
    var env = await queuedFor(row.made);
    var saved = global.window.sessionStorage;
    if (row.strip) {
      var key = "clagentic-console-shell-queue:";
      saved.setItem(key, saved.getItem(key).replace(/,"cli":"one"/g, ""));
    }
    if (row.moved) {
      // So that only what lies under that name can be what the page reads.
      saved.setItem(row.moved, saved.getItem("clagentic-console-shell-queue:"));
      saved.removeItem("clagentic-console-shell-queue:");
    }
    newSocket(env);
    var fresh = await import(dom.moduleUrl("user-shell.js") + "?lasting=" + (++reloads));
    var sent = [];
    fresh.registerSocketProbe(function () { return env.ctx.ws; });
    fresh.registerChatSender(function (entry) { sent.push(entry.command || entry.text); return true; });
    shownAgain(env, fresh, row.shown);
    assert.deepEqual(sent.slice(0, 1), row.sent);
  });
});
