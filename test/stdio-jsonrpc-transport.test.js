"use strict";

// The shared stdio JSON-RPC transport, driven through its real start() against
// a small child process: framing, correlation, server requests, notifications
// and crash handling. Each row is one acceptance behaviour.

var test = require("node:test");
var assert = require("node:assert/strict");
var { StdioJsonRpcTransport } = require("../lib/yoke/stdio-jsonrpc-transport");
var { CodexAppServer } = require("../lib/yoke/codex-app-server");

// The child reads one JSON message per line and acts on the method it is sent.
var CHILD = [
  "var rl = require('readline').createInterface({ input: process.stdin });",
  "function out(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }",
  "var waiting = null;",
  "rl.on('line', function(line) {",
  "  var m = JSON.parse(line);",
  "  if (m.method === undefined) {",
  "    if (waiting) { out({ jsonrpc: '2.0', id: waiting, result: { got: m.result } }); waiting = null; }",
  "    return;",
  "  }",
  "  if (m.method === 'split') {",
  "    var s = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { whole: true } }) + '\\n';",
  "    process.stdout.write(s.slice(0, 10));",
  "    setTimeout(function() { process.stdout.write(s.slice(10)); }, 30);",
  "  } else if (m.method === 'burst') {",
  "    var a = JSON.stringify({ jsonrpc: '2.0', method: 'note', params: { n: 1 } });",
  "    var b = JSON.stringify({ jsonrpc: '2.0', method: 'note', params: { n: 2 } });",
  "    var c = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: 'done' });",
  "    process.stdout.write(a + '\\n' + b + '\\n' + c + '\\n');",
  "  } else if (m.method === 'slow') {",
  "    setTimeout(function() { out({ jsonrpc: '2.0', id: m.id, result: 'slow-result' }); }, 100);",
  "  } else if (m.method === 'fast') {",
  "    out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'fast-error' } });",
  "  } else if (m.method === 'ask') {",
  "    waiting = m.id;",
  "    out({ jsonrpc: '2.0', id: 'srv-1', method: 'approve', params: { what: 'x' } });",
  "  } else if (m.method === 'notify') {",
  "    out({ jsonrpc: '2.0', method: 'heads-up', params: { v: 7 } });",
  "    out({ jsonrpc: '2.0', id: m.id, result: 'after-notify' });",
  "  } else if (m.method === 'hang') {",
  "    return;",
  "  } else if (m.method === 'crash') {",
  "    process.stderr.write('fatal: secret-token-123\\n', function() { process.exit(3); });",
  "  }",
  "});",
].join("\n");

function newTransport(extra) {
  return new StdioJsonRpcTransport(Object.assign({
    label: "test-transport",
    command: process.execPath,
    args: ["-e", CHILD],
  }, extra || {}));
}

function withTransport(extra, body) {
  var t = newTransport(extra);
  return t.start().then(function() {
    return body(t);
  }).then(function(v) { t.stop(); return v; }, function(e) { t.stop(); throw e; });
}

function waitFor(pred) {
  return new Promise(function(resolve, reject) {
    var left = 100;
    (function tick() {
      if (pred()) return resolve();
      if (--left === 0) return reject(new Error("condition not met"));
      setTimeout(tick, 20);
    })();
  });
}

var ROWS = [
  {
    id: "AC1 a message split across two chunks is parsed once",
    run: function() {
      return withTransport({}, function(t) { return t.request("split"); }).then(function(r) {
        assert.deepEqual(r, { whole: true });
      });
    },
  },
  {
    id: "AC1 two messages in one chunk arrive once each, in order, before the response",
    run: function() {
      var seen = [];
      return withTransport({ onNotification: function(m) { seen.push(m.params.n); } }, function(t) {
        return t.request("burst").then(function(r) {
          assert.equal(r, "done");
          assert.deepEqual(seen, [1, 2]);
        });
      });
    },
  },
  {
    id: "AC2 concurrent requests settle by id when answered out of order",
    run: function() {
      return withTransport({}, function(t) {
        var slow = t.request("slow");
        var fast = t.request("fast");
        return Promise.all([
          slow.then(function(v) { return { ok: v }; }),
          fast.then(function() { return { ok: null }; }, function(e) { return { err: e.message, code: e.rpcCode }; }),
        ]).then(function(r) {
          assert.deepEqual(r[0], { ok: "slow-result" });
          assert.deepEqual(r[1], { err: "fast-error", code: -32000 });
        });
      });
    },
  },
  {
    id: "AC3 a server request reaches the handler and its result is written back with the same id",
    run: function() {
      var asked = [];
      return withTransport({
        onRequest: function(m) { asked.push(m); return { approved: true }; },
      }, function(t) {
        return t.request("ask").then(function(r) {
          assert.equal(asked.length, 1);
          assert.equal(asked[0].id, "srv-1");
          assert.equal(asked[0].method, "approve");
          assert.deepEqual(r, { got: { approved: true } });
        });
      });
    },
  },
  {
    id: "AC3 a handler that answers later through respond() is written back with the same id",
    run: function() {
      return withTransport({
        onRequest: function(m, reply) { setTimeout(function() { reply.result("later"); }, 20); },
      }, function(t) {
        return t.request("ask").then(function(r) { assert.deepEqual(r, { got: "later" }); });
      });
    },
  },
  {
    id: "AC4 a notification reaches the notification handler and nothing is written back",
    run: function() {
      var notes = [];
      var requests = [];
      return withTransport({
        onNotification: function(m) { notes.push(m); },
        onRequest: function(m) { requests.push(m); },
      }, function(t) {
        var written = [];
        var write = t._write.bind(t);
        t._write = function(msg) { written.push(msg); write(msg); };
        return t.request("notify").then(function(r) {
          assert.equal(r, "after-notify");
          assert.equal(notes.length, 1);
          assert.equal(notes[0].method, "heads-up");
          assert.equal(requests.length, 0);
          assert.equal(written.length, 1, "only the request itself was written");
        });
      });
    },
  },
  {
    id: "AC5 a crash rejects every pending request, surfaces the exit and never logs stderr raw",
    run: function() {
      var logged = [];
      var realLog = console.log;
      console.log = function() { logged.push(Array.prototype.join.call(arguments, " ")); };
      var exit = null;
      var t = newTransport({ onExit: function(code) { exit = code; } });
      return t.start().then(function() {
        var a = t.request("hang");
        var b = t.request("hang");
        t.request("crash").catch(function() {});
        return Promise.all([a, b].map(function(p) {
          return p.then(function() { return "resolved"; }, function(e) { return e.message; });
        }));
      }).then(function(msgs) {
        assert.deepEqual(msgs, ["Process exited: code=3", "Process exited: code=3"]);
        return waitFor(function() { return exit !== null; });
      }).then(function() {
        assert.equal(exit, 3);
        assert.equal(t.started, false);
        console.log = realLog;
        var text = logged.join("\n");
        assert.ok(/stderr\] error/.test(text), "the stderr line was classified");
        assert.ok(text.indexOf("secret-token-123") === -1, "the stderr text was not logged");
      }).then(function() { t.stop(); }, function(e) { console.log = realLog; t.stop(); throw e; });
    },
  },
  {
    id: "a throwing request handler is logged and nothing is written back",
    run: function() {
      var realError = console.error;
      var errors = [];
      console.error = function() { errors.push(Array.prototype.join.call(arguments, " ")); };
      return withTransport({
        onRequest: function() { throw new Error("handler-boom"); },
      }, function(t) {
        var written = [];
        var write = t._write.bind(t);
        t._write = function(msg) { written.push(msg); write(msg); };
        t.request("ask").catch(function() {});
        return waitFor(function() { return errors.length > 0; }).then(function() {
          assert.ok(/Request handler failed: handler-boom/.test(errors.join("\n")));
          assert.equal(written.length, 1, "only the request itself was written");
        });
      }).then(function() { console.error = realError; }, function(e) { console.error = realError; throw e; });
    },
  },
  {
    id: "stop() right after a CodexAppServer start() leaves started false",
    run: function() {
      var server = new CodexAppServer(process.execPath, {});
      var starting = server.start();
      server.stop();
      assert.equal(server.started, false);
      return starting.then(function() {
        assert.equal(server.started, false);
      });
    },
  },
  {
    id: "a request before start is refused with the owner's message",
    run: function() {
      var t = newTransport({ notStartedMessage: "App-server not started" });
      return t.request("ping").then(function() {
        assert.fail("should reject");
      }, function(e) {
        assert.equal(e.message, "App-server not started");
      });
    },
  },
];

ROWS.forEach(function(row) {
  test(row.id, function() { return row.run(); });
});
