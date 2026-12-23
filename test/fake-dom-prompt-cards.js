"use strict";
// Hand-built DOM (no jsdom in this repo) sufficient to drive the real tools.js
// prompt-card exports for every prompt kind. Shared helper, not a test file:
// the runner only collects test/*.test.js.

var path = require("path");
var { pathToFileURL } = require("url");

function FakeClassList(el) { this._el = el; }
FakeClassList.prototype._set = function () {
  return (this._el.className || "").split(/\s+/).filter(Boolean);
};
FakeClassList.prototype.add = function () {
  var s = this._set();
  for (var i = 0; i < arguments.length; i++) if (s.indexOf(arguments[i]) === -1) s.push(arguments[i]);
  this._el.className = s.join(" ");
};
FakeClassList.prototype.remove = function () {
  var rm = Array.prototype.slice.call(arguments);
  this._el.className = this._set().filter(function (c) { return rm.indexOf(c) === -1; }).join(" ");
};
FakeClassList.prototype.contains = function (c) { return this._set().indexOf(c) !== -1; };
FakeClassList.prototype.toggle = function (c, force) {
  var on = force === undefined ? !this.contains(c) : !!force;
  if (on) this.add(c); else this.remove(c);
  return on;
};

function FakeElement(tag) {
  this.tagName = String(tag || "div").toUpperCase();
  this.className = "";
  this.dataset = {};
  this.style = {};
  // Like CSSStyleDeclaration, a custom property is set through setProperty; the
  // method is not an own enumerable key, so a style that was never set is still empty.
  Object.defineProperty(this.style, "setProperty", { value: function (name, value) { this[name] = String(value); } });
  this.disabled = false;
  this.value = "";
  this._children = [];
  this._parent = null;
  this._listeners = {};
  this._text = "";
  this.classList = new FakeClassList(this);
}
FakeElement.prototype.addEventListener = function (t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); };
FakeElement.prototype.removeEventListener = function (t, fn) {
  this._listeners[t] = (this._listeners[t] || []).filter(function (l) { return l !== fn; });
};
FakeElement.prototype.click = function () {
  if (this.disabled) return;
  (this._listeners.click || []).slice().forEach(function (fn) { fn({}); });
};
FakeElement.prototype.focus = function () {};
function dataKey(name) {
  return name.slice(5).replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); });
}
FakeElement.prototype.setAttribute = function (name, value) {
  if (name.indexOf("data-") === 0) this.dataset[dataKey(name)] = String(value);
  else (this._attrs = this._attrs || {})[name] = String(value);
};
FakeElement.prototype.getAttribute = function (name) {
  if (name.indexOf("data-") === 0) {
    var v = this.dataset[dataKey(name)];
    return v === undefined ? null : v;
  }
  return this._attrs && Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
};
// Like the DOM, appending a node that already has a parent moves it.
FakeElement.prototype.appendChild = function (c) {
  if (c._parent) c._parent._children = c._parent._children.filter(function (x) { return x !== c; });
  c._parent = this;
  this._children.push(c);
  return c;
};
FakeElement.prototype.insertBefore = function (c, ref) {
  if (c._parent) c._parent._children = c._parent._children.filter(function (x) { return x !== c; });
  c._parent = this;
  var at = ref ? this._children.indexOf(ref) : -1;
  if (at === -1) this._children.push(c);
  else this._children.splice(at, 0, c);
  return c;
};
FakeElement.prototype.replaceChild = function (next, old) {
  var at = this._children.indexOf(old);
  if (at === -1) throw new Error("the node to replace is not a child");
  this._children[at] = next;
  next._parent = this;
  old._parent = null;
  return old;
};
FakeElement.prototype.removeChild = function (c) {
  c.remove();
  return c;
};
FakeElement.prototype.contains = function (c) {
  for (var n = c; n; n = n._parent) if (n === this) return true;
  return false;
};
Object.defineProperty(FakeElement.prototype, "children", { configurable: true, get: function () { return this._children; } });
Object.defineProperty(FakeElement.prototype, "firstChild", { get: function () { return this._children[0] || null; } });
Object.defineProperty(FakeElement.prototype, "lastElementChild", {
  get: function () { return this._children[this._children.length - 1] || null; },
});
Object.defineProperty(FakeElement.prototype, "nextSibling", {
  get: function () {
    if (!this._parent) return null;
    return this._parent._children[this._parent._children.indexOf(this) + 1] || null;
  },
});
FakeElement.prototype.remove = function () {
  if (!this._parent) return;
  var p = this._parent;
  p._children = p._children.filter(function (c) { return c !== this; }, this);
  this._parent = null;
};
Object.defineProperty(FakeElement.prototype, "parentNode", { get: function () { return this._parent; } });
Object.defineProperty(FakeElement.prototype, "innerHTML", {
  get: function () { return this._text; },
  set: function (v) { this._children = []; this._text = String(v); },
});
Object.defineProperty(FakeElement.prototype, "textContent", {
  get: function () {
    return this._text + this._children.map(function (c) { return c.textContent; }).join("");
  },
  set: function (v) { this._children = []; this._text = String(v); },
});

// One compound selector (tag, classes, data attributes; no combinators).
function matchesCompound(el, compound) {
  var parts = compound.match(/\.[\w-]+|\[[^\]]+\]|^[a-z]+/g) || [];
  return parts.length > 0 && parts.every(function (p) {
    if (p[0] === ".") return el.classList.contains(p.slice(1));
    if (p[0] === "[") {
      var m = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(p);
      var key = m[1].slice(5).replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); });
      return m[2] === undefined ? el.dataset[key] !== undefined : el.dataset[key] === m[2];
    }
    return el.tagName === p.toUpperCase();
  });
}

// A selector list whose selectors may use the descendant combinator, as in
// ".ask-user-other input".
function matches(el, sel) {
  return sel.split(",").some(function (group) {
    var chain = group.trim().split(/\s+/);
    if (!matchesCompound(el, chain[chain.length - 1])) return false;
    var i = chain.length - 2;
    for (var node = el._parent; i >= 0 && node; node = node._parent) {
      if (matchesCompound(node, chain[i])) i--;
    }
    return i < 0;
  });
}

function typeInto(el, text) {
  el.value = text;
  (el._listeners.input || []).slice().forEach(function (fn) { fn({}); });
}
FakeElement.prototype.querySelectorAll = function (sel) {
  var out = [];
  (function walk(n) {
    n._children.forEach(function (c) { if (matches(c, sel)) out.push(c); walk(c); });
  })(this);
  return out;
};
FakeElement.prototype.querySelector = function (sel) { return this.querySelectorAll(sel)[0] || null; };

function setupGlobals() {
  global.document = {
    createElement: function (t) { return new FakeElement(t); },
    getElementById: function () { return null; },
    addEventListener: function () {},
    querySelector: function () { return null; },
    body: new FakeElement("body"),
  };
  global.window = { innerWidth: 1280, innerHeight: 800, addEventListener: function () {}, removeEventListener: function () {} };
  global.lucide = { createIcons: function () {} };
  global.requestAnimationFrame = function () { return 0; };
  global.cancelAnimationFrame = function () {};
  var backing = {};
  global.localStorage = {
    getItem: function (k) { return Object.prototype.hasOwnProperty.call(backing, k) ? backing[k] : null; },
    setItem: function (k, v) { backing[k] = String(v); },
    removeItem: function (k) { delete backing[k]; },
  };
  Object.defineProperty(global, "navigator", { configurable: true, value: { userAgent: "node-test-stub", clipboard: {} } });
  global.marked = { use: function () {}, parse: function (s) { return s; } };
  global.mermaid = { initialize: function () {} };
  // The page asks the cleaning library for a tree; the stand-in's tree holds the
  // string it was given.
  global.DOMPurify = {
    sanitize: function (s, config) {
      return config && config.RETURN_DOM ? { innerHTML: s, querySelectorAll: function () { return []; } } : s;
    },
  };
  global.hljs = { highlightElement: function () {} };
  global.twemoji = { parse: function () {} };
  global.location = { pathname: "/p/test/" };
}

var MODULES = path.join(__dirname, "..", "lib", "public", "modules");
function moduleUrl(name) { return pathToFileURL(path.join(MODULES, name)).href; }

/**
 * One browser's prompt UI: a private tools.js instance (module state such as
 * its prompt controller is per instance) over its own messages container and
 * main input.
 *
 * @param {string} [instanceKey] - distinct keys give independent clients.
 * @param {function(string): boolean} [transmit] - receives each serialized
 *   outbound frame; returning false models an unusable socket.
 */
async function createClient(instanceKey, transmit) {
  var tools = await import(moduleUrl("tools.js") + (instanceKey ? "?client=" + encodeURIComponent(instanceKey) : ""));
  var messagesEl = new FakeElement("div");
  var sent = [];
  var ctx = {
    ws: {
      send: function (body) {
        sent.push(JSON.parse(body));
        if (transmit) transmit(body);
      },
    },
    connected: true,
    messagesEl: messagesEl,
    inputEl: new FakeElement("textarea"),
    finalizeAssistantBlock: function () {},
    addToMessages: function (el) { messagesEl.appendChild(el); },
    scrollToBottom: function () {},
    stopUrgentBlink: function () {},
  };
  tools.initTools(ctx);
  tools.resetToolState();
  tools.clearPromptStates();
  return { tools: tools, ctx: ctx, messagesEl: messagesEl, sent: sent };
}

// Timers are mocked so unconfirmed-card ack timeouts never hold the test
// process open; node:test restores them per test. `timerApis` widens the set
// (for example to add setInterval) for a test that drives the clock.
async function setupToolsEnv(t, timerApis) {
  t.mock.timers.enable({ apis: timerApis || ["setTimeout"] });
  setupGlobals();
  var storeMod = await import(moduleUrl("store.js"));
  storeMod.createStore({ connected: true });
  return createClient();
}

function cardFor(env, id) { return env.messagesEl.querySelector('[data-request-id="' + id + '"]'); }

function enabledButtons(card) {
  return card.querySelectorAll("button").filter(function (b) { return !b.disabled; });
}

// The outcome label a settled card shows: the label element in its actions
// row, or the status element a card without an actions row adds.
function decisionLabel(card) {
  var label = card.querySelector(".permission-decision-label");
  return label ? label.textContent : "";
}

/** Controls of a card an operator could still use. */
function liveControls(card) {
  return card.querySelectorAll("button, input, select, textarea").filter(function (el) { return !el.disabled; });
}

module.exports = {
  FakeElement: FakeElement,
  setupGlobals: setupGlobals,
  moduleUrl: moduleUrl,
  createClient: createClient,
  setupToolsEnv: setupToolsEnv,
  cardFor: cardFor,
  enabledButtons: enabledButtons,
  liveControls: liveControls,
  decisionLabel: decisionLabel,
  typeInto: typeInto,
};
