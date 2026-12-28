// boot-error-state.test.js
//
// A page whose module graph fails while loading or booting must show a
// distinct boot-error state (message plus a reload action), never the
// "Reconnecting to server…" overlay. The reconnect text belongs to an app that
// booted and whose socket then dropped.
//
// Two halves:
//   1. The watchdog (the classic inline script in lib/public/index.html) is
//      extracted and run in a vm with a small fake window/document, one table
//      row per failure shape: an import that throws, a module that fails to
//      parse, a missing module, an unhandled rejection, a graph that ends
//      without the boot-complete signal, and a normal boot; plus the shapes
//      that must NOT count (cross-origin and extension errors) and the
//      recovery when the signal arrives after an earlier error, and what a
//      failed start does while it waits for the console.
//   2. The real app.js graph is loaded under Node's ESM loader with the shared
//      browser stub (test/browser-stub.js) to prove it sets the boot-complete
//      signal, that a socket drop after boot still shows the reconnect text,
//      and that app-connection.js never overwrites a boot-error state.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var vm = require("vm");
var { pathToFileURL } = require("url");
var stub = require("./browser-stub");

var makeElement = stub.makeElement;
var fire = stub.fire;

var PUBLIC_DIR = path.join(__dirname, "..", "lib", "public");
var RECONNECT_TEXT = "Reconnecting to server";
var PAGE_URL = "http://localhost/";
var OWN_SCRIPT = PAGE_URL + "modules/theme-colors.js";

// Fake page for the watchdog, built in document order like the parser does:
// the overlay elements exist first (index.html declares them earlier), the
// watchdog classic script runs next, and only then does the module script
// element appear. Resource events on that element do not bubble, so they reach
// only capture-phase window listeners; the window load event reaches all of them.
// The tab's storage; refuses names the calls that throw, as a browser may.
function makeTabStorage(refuses) {
  var kept = new Map();
  function call(name, fn) {
    return function (k, v) {
      if ((refuses || []).indexOf(name) !== -1) throw new Error("SecurityError");
      return fn(k, v);
    };
  }
  return {
    getItem: call("getItem", function (k) { return kept.has(k) ? kept.get(k) : null; }),
    setItem: call("setItem", function (k, v) { kept.set(k, String(v)); }),
    removeItem: call("removeItem", function (k) { kept.delete(k); }),
  };
}

// opts.storage: the tab's storage, shared by the loads of one tab.
// opts.answer(signal): what a question to the console gets.
function makeWatchdogPage(opts) {
  opts = opts || {};
  var els = {};
  ["connect-overlay", "connect-overlay-msg", "connect-overlay-reload-btn",
   "connect-overlay-signin-btn"].forEach(function (id) { els[id] = makeElement(id); });
  els["connect-overlay-msg"].textContent = "Loading Clagentic: Console…";
  els["connect-overlay-reload-btn"].classes.add("hidden");
  els["connect-overlay-signin-btn"].classes.add("hidden");
  var reloads = 0;
  // A virtual clock: nothing the page schedules runs until advance() says so.
  var now = 0;
  var timers = [];
  var asked = [];
  var scrolls = 0;
  function later(fn, ms) { timers.push({ at: now + ms, fn: fn }); }
  function settle() { return new Promise(function (resolve) { setImmediate(resolve); }); }
  async function advance(ms) {
    var end = now + ms;
    for (;;) {
      // Also before the first timer: an answer may just have been given.
      await settle();
      timers.sort(function (a, b) { return a.at - b.at; });
      if (!timers.length || timers[0].at > end) break;
      var next = timers.shift();
      now = next.at;
      next.fn();
    }
    now = end;
  }
  els["connect-overlay-msg"].scrollIntoView = function () { scrolls++; };
  var win = { listeners: {}, captureListeners: {} };
  win.addEventListener = function (type, fn, capture) {
    (win.listeners[type] = win.listeners[type] || []).push(fn);
    if (capture === true || (capture && capture.capture)) {
      (win.captureListeners[type] = win.captureListeners[type] || []).push(fn);
    }
  };
  var context = {
    document: { getElementById: function (id) { return els[id] || null; } },
    location: { href: PAGE_URL, reload: function () { reloads++; } },
    sessionStorage: opts.storage || makeTabStorage(),
    setTimeout: later,
    AbortSignal: {
      timeout: function (ms) {
        var limit = new AbortController();
        later(function () { limit.abort(); }, ms);
        return limit.signal;
      },
    },
    fetch: function (url, init) {
      asked.push({ url: url, at: now });
      return opts.answer ? opts.answer(init && init.signal) : new Promise(function () {});
    },
  };
  context.window = Object.assign(win, context);
  vm.createContext(context);
  var html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  var m = /<script id="boot-watchdog">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, "index.html must carry the boot-watchdog classic script");
  vm.runInContext(m[1], context);
  // The module script is parsed after the watchdog has run.
  els["app-module-script"] = makeElement("app-module-script");
  var script = els["app-module-script"];
  function resourceError(target) {
    (win.captureListeners.error || []).forEach(function (fn) { fn({ type: "error", target: target }); });
  }
  return {
    els: els,
    win: win,
    reloads: function () { return reloads; },
    advance: advance,
    asked: asked,
    scrolls: function () { return scrolls; },
    // A load whose start fails.
    fail: function () {
      fire(win, "error", ownError("x", new Error("boom")));
      fire(win, "load", { type: "load", target: win });
    },
    // A failed fetch or link of the entry or any import: error on the script element.
    moduleError: function () { resourceError(script); },
    // Same event shape for any other element (a CDN script, an image).
    otherResourceError: function (id) { resourceError(makeElement(id)); },
    // The deferred module graph has finished running (or failing): window load.
    graphDone: function () { fire(win, "load", { type: "load", target: win }); },
  };
}

function ownError(message, err) {
  return { message: message, filename: OWN_SCRIPT, error: err };
}

var WATCHDOG_ROWS = [
  {
    name: "an import that throws during evaluation",
    run: function (p) {
      fire(p.win, "error", ownError("Uncaught Error: theme boom", new Error("theme boom")));
      p.graphDone();
    },
    shows: "theme boom",
  },
  {
    name: "a module that fails to parse",
    run: function (p) {
      fire(p.win, "error", ownError("x", new SyntaxError("Unexpected token '}'")));
      p.graphDone();
    },
    shows: "Unexpected token",
  },
  {
    name: "a missing module (404)",
    run: function (p) { p.moduleError(); },
    shows: "could not be loaded",
  },
  {
    name: "an unhandled rejection from the app's own scripts before boot completes",
    run: function (p) {
      var reason = new Error("init rejected");
      reason.stack = "Error: init rejected\n    at init (" + OWN_SCRIPT + ":3:1)";
      fire(p.win, "unhandledrejection", { reason: reason });
    },
    shows: "init rejected",
  },
  {
    name: "a graph that ends without the boot-complete signal",
    run: function (p) { p.graphDone(); },
    shows: "did not finish starting",
  },
];

WATCHDOG_ROWS.forEach(function (row) {
  test("boot failure: " + row.name + " shows the boot-error state, not the reconnect overlay", function () {
    var p = makeWatchdogPage();
    row.run(p);
    var overlay = p.els["connect-overlay"];
    var msg = p.els["connect-overlay-msg"];
    var reload = p.els["connect-overlay-reload-btn"];
    assert.equal(overlay.getAttribute("data-state"), "boot-error");
    assert.equal(overlay.classList.contains("hidden"), false, "overlay must be visible");
    assert.ok(msg.textContent.indexOf("Clagentic: Console failed to start.") === 0, msg.textContent);
    assert.ok(msg.textContent.indexOf(row.shows) !== -1, "message names the failure: " + msg.textContent);
    assert.equal(msg.textContent.indexOf(RECONNECT_TEXT), -1, "no reconnect text");
    assert.equal(reload.classList.contains("hidden"), false, "reload action is shown");
    assert.equal(p.els["connect-overlay-signin-btn"].classList.contains("hidden"), true);
    fire(reload, "click");
    assert.equal(p.reloads(), 1, "the reload action reloads the page");
  });
});

// --- A failed start waits for the console --------------------------------

var WAITING = "Waiting for the console";
var TEN_MINUTES = 600000;

// Each answer is used once, the last one from then on. null: no connection.
function answers() {
  var list = Array.prototype.slice.call(arguments);
  return function () {
    var status = list.length > 1 ? list.shift() : list[0];
    return status === null ? Promise.reject(new TypeError("offline")) : Promise.resolve({ status: status });
  };
}

function said(p) { return p.els["connect-overlay-msg"].textContent; }

// The message of the failure and a button that works, with nothing about waiting.
function standsAsBefore(p) {
  assert.ok(said(p).indexOf("Clagentic: Console failed to start. boom") === 0, said(p));
  assert.equal(said(p).indexOf(WAITING), -1, said(p));
  var reload = p.els["connect-overlay-reload-btn"];
  assert.equal(reload.classList.contains("hidden"), false, "the button is there");
  var before = p.reloads();
  fire(reload, "click");
  assert.equal(p.reloads(), before + 1, "the button works");
}

// A browser that cannot keep the note of its one reload gets none, and is told of no wait.
function refused(calls) {
  return async function () {
    var p = makeWatchdogPage({ storage: makeTabStorage(calls), answer: answers(null, 200) });
    p.fail();
    await p.advance(TEN_MINUTES);
    assert.equal(p.reloads(), 0, "no reload by itself");
    assert.equal(p.asked.length, 0, "no asking without end");
    standsAsBefore(p);
  };
}

// The app starts while a question is under way, and then the answer comes.
function startsUnderWay(settle) {
  return async function () {
    var answer;
    var p = makeWatchdogPage({ answer: function () { return new Promise(function (ok, no) { answer = { ok: ok, no: no }; }); } });
    p.fail();
    await p.advance(2000);
    assert.equal(p.asked.length, 1, "a question is under way");
    p.win.__clagenticConsoleBooted = true;
    settle(answer);
    await p.advance(TEN_MINUTES);
    assert.equal(p.reloads(), 0, "an app that started is never reloaded");
    assert.equal(said(p), "Reconnecting to server…");
    assert.equal(p.asked.length, 1, "nothing more is asked");
  };
}

var WAITING_ROWS = [
  {
    name: "the console away and then back: it says that it waits, then reloads once",
    run: async function () {
      var p = makeWatchdogPage({ answer: answers(null, null, 200) });
      p.fail();
      await p.advance(2000);
      assert.ok(said(p).indexOf(WAITING) !== -1, said(p));
      assert.equal(p.els["connect-overlay-reload-btn"].classList.contains("hidden"), false);
      await p.advance(TEN_MINUTES);
      assert.equal(p.reloads(), 1);
      assert.equal(p.asked[0].url, "/api/health");
      assert.equal(p.scrolls(), 1, "the message is brought into view once");
    },
  },
  {
    name: "an answer from 500 on is still away",
    run: async function () {
      var p = makeWatchdogPage({ answer: answers(503, 502, 500) });
      p.fail();
      await p.advance(TEN_MINUTES);
      assert.equal(p.reloads(), 0);
      assert.ok(p.asked.length > 3 && said(p).indexOf(WAITING) !== -1, said(p));
    },
  },
  {
    name: "the pauses grow, up to about 30 s",
    run: async function () {
      var p = makeWatchdogPage({ answer: answers(null) });
      p.fail();
      await p.advance(TEN_MINUTES);
      var gaps = p.asked.slice(1).map(function (a, i) { return a.at - p.asked[i].at; });
      assert.ok(p.asked[0].at >= 1000 && p.asked[0].at <= 1200, "first after about a second: " + p.asked[0].at);
      assert.ok(gaps[0] >= 2000 && gaps[1] >= 4000, "growing: " + gaps.slice(0, 3));
      assert.ok(gaps.every(function (g) { return g <= 30000; }) && gaps[gaps.length - 1] >= 25000, "capped: " + gaps.slice(-3));
    },
  },
  {
    name: "an error at every start, the console up: one reload, then the message and the button",
    run: async function () {
      var tab = makeTabStorage();
      var first = makeWatchdogPage({ storage: tab, answer: answers(200) });
      first.fail();
      await first.advance(1300);
      assert.equal(first.reloads(), 1, "after about a second");
      var second = makeWatchdogPage({ storage: tab, answer: answers(200) });
      second.fail();
      await second.advance(TEN_MINUTES);
      assert.equal(second.reloads(), 0, "no further reload");
      assert.equal(second.asked.length, 1, "no further question");
      standsAsBefore(second);
      var visit = makeWatchdogPage({ storage: tab, answer: answers(200) });
      visit.fail();
      await visit.advance(1300);
      assert.equal(visit.reloads(), 1, "a new visit has its own one reload");
    },
  },
  {
    name: "the console away again after the one reload: that is a new failure",
    run: async function () {
      var tab = makeTabStorage();
      var first = makeWatchdogPage({ storage: tab, answer: answers(200) });
      first.fail();
      await first.advance(1300);
      var second = makeWatchdogPage({ storage: tab, answer: answers(null, 200) });
      second.fail();
      await second.advance(TEN_MINUTES);
      assert.equal(second.reloads(), 1);
    },
  },
  { name: "the app starts before an answer comes", run: startsUnderWay(function (a) { a.ok({ status: 200 }); }) },
  { name: "the app starts before a question fails", run: startsUnderWay(function (a) { a.no(new TypeError("offline")); }) },
  { name: "storage that cannot be read", run: refused(["getItem", "setItem", "removeItem"]) },
  { name: "storage that can be read and not written", run: refused(["setItem"]) },
  {
    name: "a question that gets no answer counts as away once its time is up",
    run: async function () {
      var p = makeWatchdogPage({
        answer: function (signal) {
          return new Promise(function (ok, no) {
            if (signal) signal.addEventListener("abort", function () { no(new Error("aborted")); });
          });
        },
      });
      p.fail();
      await p.advance(60000);
      assert.ok(p.asked.length > 1, "the next question is asked");
      assert.ok(said(p).indexOf(WAITING) !== -1, said(p));
    },
  },
];

WAITING_ROWS.forEach(function (row) {
  test("a failed start: " + row.name, row.run);
});

// Errors that are not the app's: a CDN script (cross-origin errors arrive with
// no filename), an extension, a rejection that never passed through app code.
var IGNORED_ROWS = [
  {
    name: "a cross-origin script error",
    run: function (p) { fire(p.win, "error", { message: "Script error.", filename: "" }); },
  },
  {
    name: "an error from a CDN script",
    run: function (p) {
      fire(p.win, "error", {
        message: "mermaid boom",
        filename: "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js",
        error: new Error("mermaid boom"),
      });
    },
  },
  {
    name: "a CDN script element that failed to load",
    run: function (p) { p.otherResourceError("cdn-mermaid-script"); },
  },
  {
    name: "an error from a browser extension",
    run: function (p) {
      fire(p.win, "error", { message: "ext", filename: "chrome-extension://abc/content.js", error: new Error("ext") });
    },
  },
  {
    name: "a rejection raised outside the app's scripts",
    run: function (p) {
      var reason = new Error("cdn rejected");
      reason.stack = "Error: cdn rejected\n    at x (https://cdn.jsdelivr.net/npm/lucide.min.js:1:1)";
      fire(p.win, "unhandledrejection", { reason: reason });
    },
  },
];

IGNORED_ROWS.forEach(function (row) {
  test("not a boot failure: " + row.name + " during boot does not show boot-error", function () {
    var p = makeWatchdogPage();
    row.run(p);
    p.win.__clagenticConsoleBooted = true;
    p.graphDone();
    assert.equal(p.els["connect-overlay"].getAttribute("data-state"), null);
    assert.equal(p.els["connect-overlay-msg"].textContent, "Loading Clagentic: Console…");
    assert.equal(p.els["connect-overlay-reload-btn"].classList.contains("hidden"), true);
  });
});

test("an ignored cross-origin error does not hide a real failure that follows", function () {
  var p = makeWatchdogPage();
  fire(p.win, "error", { message: "Script error.", filename: "" });
  p.graphDone();
  assert.equal(p.els["connect-overlay"].getAttribute("data-state"), "boot-error");
});

test("an app error followed by the boot signal ends in the booted state", function () {
  var p = makeWatchdogPage();
  fire(p.win, "error", ownError("early", new Error("early")));
  assert.equal(p.els["connect-overlay"].getAttribute("data-state"), "boot-error");
  p.win.__clagenticConsoleBooted = true;
  var overlay = p.els["connect-overlay"];
  assert.equal(overlay.getAttribute("data-state"), null, "boot-error state cleared");
  assert.equal(p.els["connect-overlay-msg"].textContent, "Reconnecting to server…");
  assert.equal(p.els["connect-overlay-reload-btn"].classList.contains("hidden"), true);
  // The window load event after the signal must not bring the error back.
  p.graphDone();
  assert.equal(overlay.getAttribute("data-state"), null);
});

test("normal boot: the signal set before the module load event leaves the overlay alone", function () {
  var p = makeWatchdogPage();
  p.win.__clagenticConsoleBooted = true;
  p.graphDone();
  // An error after boot is the app's own business, not a boot failure.
  fire(p.win, "error", ownError("late", new Error("late")));
  fire(p.win, "unhandledrejection", { reason: new Error("late") });
  assert.equal(p.els["connect-overlay"].getAttribute("data-state"), null);
  assert.equal(p.els["connect-overlay-msg"].textContent, "Loading Clagentic: Console…");
  assert.equal(p.els["connect-overlay-reload-btn"].classList.contains("hidden"), true);
});

test("the first boot failure wins; later events do not rewrite the message", function () {
  var p = makeWatchdogPage();
  fire(p.win, "error", ownError("x", new Error("root cause")));
  p.graphDone();
  assert.ok(p.els["connect-overlay-msg"].textContent.indexOf("root cause") !== -1);
});

// --- Real module graph -------------------------------------------------

function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

test("after a normal boot the signal is set and a socket drop shows the reconnect text; a boot-error state is never overwritten", { timeout: 20000 }, async function () {
  var els = {};
  stub.installBrowserGlobals({ els: els, label: "boot-error-state-probe" });
  await import(pathToFileURL(path.join(PUBLIC_DIR, "app.js")).href);
  var conn = await import(pathToFileURL(path.join(PUBLIC_DIR, "modules", "app-connection.js")).href);
  var logo = await import(pathToFileURL(path.join(PUBLIC_DIR, "modules", "console-logo.js")).href);
  var overlay = els["connect-overlay"];
  var msg = els["connect-overlay-msg"];
  try {
    assert.equal(global.__clagenticConsoleBooted, true, "app.js sets the boot-complete signal");

    await wait(50);
    assert.equal(overlay.classList.contains("hidden"), true, "connected: overlay hidden");

    conn.setStatus("disconnected");
    await wait(700);
    assert.equal(overlay.classList.contains("hidden"), false, "drop after boot shows the overlay");
    assert.ok(msg.textContent.indexOf(RECONNECT_TEXT) === 0, "reconnect text: " + msg.textContent);
    assert.equal(overlay.getAttribute("data-state"), null);

    // A boot-error state set by the watchdog survives connection changes.
    overlay.setAttribute("data-state", "boot-error");
    msg.textContent = "Clagentic: Console failed to start. boom";
    overlay.classList.remove("hidden");
    conn.setStatus("connected");
    conn.setStatus("disconnected");
    await wait(700);
    assert.equal(msg.textContent, "Clagentic: Console failed to start. boom");
    assert.equal(overlay.classList.contains("hidden"), false);
  } finally {
    logo.stopLogoAnimation();
  }
});
