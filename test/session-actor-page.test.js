"use strict";

// What the header and the session info list draw from session_identity, and that
// showing another session takes it away. Drives the page's own message handlers
// over the hand-built DOM.

var test = require("node:test");
var assert = require("node:assert/strict");
var dom = require("./fake-dom-prompt-cards");

var PERSON_DRIVEN = {
  actor: "agent:lead-agent", onBehalfOf: "human:sample-person", via: ["runtime:outer"], cut: false,
  origin: "human", provider: "sample-provider", grade: "workload",
};

test("the header shows the acting agent, the info rows the chain, and a session switch takes both away", async function (t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dom.setupGlobals();
  var header = new dom.FakeElement("span");
  header.className = "hidden";
  header.removeAttribute = function (name) { delete (this._attrs || {})[name]; };
  global.document.getElementById = function (id) { return id === "header-actor" ? header : null; };
  var storeMod = await import(dom.moduleUrl("store.js"));
  var messages = await import(dom.moduleUrl("app-messages.js"));
  var actorMod = await import(dom.moduleUrl("session-actor.js"));
  storeMod.createStore({ activeSessionId: 7, replayingHistory: false });
  var tell = function (actor, id) { messages.processMessage({ type: "session_identity", id: id || 7, actor: actor }); };

  tell(PERSON_DRIVEN);
  assert.equal(header.classList.contains("hidden"), false);
  assert.equal(header.querySelector(".header-actor-name").textContent, "lead-agent");
  assert.ok(header.querySelector(".header-actor-avatar"), "with the avatar");
  assert.equal(header.getAttribute("aria-label"), "Acting agent: lead-agent", "the name stays where only the avatar is drawn");
  assert.deepEqual(actorMod.sessionActorRows(), [
    { label: "Acting agent", value: "agent:lead-agent" },
    { label: "For", value: "human:sample-person" },
    { label: "Earlier actors", value: "runtime:outer" },
    { label: "Started by", value: "human" },
    { label: "Identity stated by", value: "sample-provider, grade workload" },
  ]);

  tell({ actor: "runtime:claude-code", onBehalfOf: "", via: [], cut: true, origin: "loop", provider: "p", grade: "harness" });
  assert.equal(header.classList.contains("hidden"), true, "a runtime is no agent");
  assert.equal(header.querySelector(".header-actor-name"), null);
  assert.deepEqual(actorMod.sessionActorRows()[0], { label: "Acting runtime", value: "runtime:claude-code" });
  assert.deepEqual(actorMod.sessionActorRows()[1], { label: "Earlier actors", value: "and earlier actors not shown" });

  tell(PERSON_DRIVEN);
  tell({ actor: "agent:other", onBehalfOf: "", via: [], cut: false, origin: "human", provider: "p", grade: "harness" }, 8);
  assert.equal(header.querySelector(".header-actor-name").textContent, "lead-agent", "a session not on screen is ignored");
  tell(null);
  assert.equal(header.classList.contains("hidden"), true, "taken back");
  assert.deepEqual(actorMod.sessionActorRows(), []);

  tell(PERSON_DRIVEN);
  // No outgoing session, so no composer draft to save: this DOM holds no
  // composer. The handler goes on to redraw the whole page, which it does not
  // hold either; the actor is gone and the new session on screen before that.
  storeMod.store.set({ activeSessionId: null, sessionDrafts: {} });
  try { messages.processMessage({ type: "session_switched", id: 8, capabilities: {} }); } catch (e) { assert.ok(e instanceof TypeError, String(e)); }
  assert.equal(header.classList.contains("hidden"), true);
  assert.deepEqual(actorMod.sessionActorRows(), []);
  tell(PERSON_DRIVEN, 8);
  assert.equal(header.querySelector(".header-actor-name").textContent, "lead-agent", "the new session's own message, after the switch, is drawn");
});
