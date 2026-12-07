"use strict";

// stdio-jsonrpc-transport.js - the line-delimited JSON-RPC 2.0 transport a yoke
// uses to talk to a vendor CLI server over a child's stdin and stdout. It owns
// the child (spawn, including the os-users spawn-as-user path), line framing,
// request/response correlation, server-initiated requests, notifications,
// classified stderr, crash and exit handling and shutdown. What the messages
// mean stays with the yoke that owns the transport.
//
// opts:
//   command, args, cwd   what to start
//   env                  variables laid over the daemon's own environment
//   osUserInfo           when set, the child runs as that account (os-users)
//   spawn                (command, args, options) -> child; default child_process.spawn
//   label                log prefix, e.g. "codex-app-server"
//   notStartedMessage    error text for a request made before start or after exit
//   onRequest(msg, respond)   a server-initiated request (id + method). Return a
//                        value or a promise of one and it is written back as the
//                        result; a throw or rejection is logged and nothing is
//                        written back. Return undefined to answer later through respond().
//   onNotification(msg)  a server notification (method, no id); nothing is written back
//   onExit(code, signal), onError(err)   surfaced to the owner
//   classifyStderr(line) -> string; the class is logged, the line never is

var childProcess = require("child_process");
var readline = require("readline");

var DEFAULT_TIMEOUT_MS = 30000;
var METHOD_NOT_FOUND = -32601;

// The default stderr classes; a yoke with a richer table passes its own.
function classifyStderrLine(line) {
  if (/\b(error|fatal|panic|exception)\b/i.test(line)) return "error";
  if (/\bwarn(ing)?\b/i.test(line)) return "warning";
  return "output";
}

function StdioJsonRpcTransport(opts) {
  this.opts = opts || {};
  this.label = this.opts.label || "stdio-jsonrpc";
  this.proc = null;
  this.rl = null;
  this.started = false;
  this.nextId = 1;
  // Keyed by ids the server echoes back: no prototype to answer for them.
  this.pendingRequests = Object.create(null);  // id -> { resolve, reject, timer }
  this._stderrBuf = "";
}

StdioJsonRpcTransport.prototype._logStderrLine = function(line) {
  if (!line.trim()) return;
  var classify = this.opts.classifyStderr || classifyStderrLine;
  console.log("[" + this.label + " stderr]", classify(line), "(" + line.length + " chars)");
};

StdioJsonRpcTransport.prototype.start = function() {
  var self = this;
  var o = self.opts;

  return new Promise(function(resolve, reject) {
    try {
      var command = o.command;
      var args = (o.args || []).slice();
      var layered = o.env || {};
      var env = Object.assign({}, process.env, layered);
      var spawnOptions = {
        stdio: ["pipe", "pipe", "pipe"],
        env: env,
        cwd: o.cwd || process.cwd(),
      };
      if (o.osUserInfo) {
        // Under os-users the server is the account's: its uid, gid, groups and
        // HOME, with the helper's minimal environment (the daemon's is not
        // inherited) plus only the variables layered above.
        var spec = require("../os-users").asUser(o.osUserInfo, command, args, {
          stdio: spawnOptions.stdio,
          cwd: spawnOptions.cwd,
          env: layered,
        });
        command = spec.command;
        args = spec.args;
        spawnOptions = spec.options;
      }

      self.proc = (o.spawn || childProcess.spawn)(command, args, spawnOptions);

      self.proc.on("error", function(err) {
        console.error("[" + self.label + "] Process error:", err.message);
        if (!self.started) {
          reject(err);
        }
        self._rejectAllPending(err);
        if (o.onError) o.onError(err);
      });

      self.proc.on("exit", function(code, signal) {
        console.log("[" + self.label + "] Process exited: code=" + code + " signal=" + signal);
        self.started = false;
        self._rejectAllPending(new Error("Process exited: code=" + code));
        if (o.onExit) o.onExit(code, signal);
      });

      self.proc.stderr.on("data", function(chunk) {
        self._stderrBuf += chunk.toString();
        var lines = self._stderrBuf.split("\n");
        while (lines.length > 1) {
          self._logStderrLine(lines.shift());
        }
        self._stderrBuf = lines[0] || "";
      });

      self.rl = readline.createInterface({
        input: self.proc.stdout,
        crlfDelay: Infinity,
      });

      self.rl.on("line", function(line) {
        if (!line.trim()) return;
        var msg;
        try {
          msg = JSON.parse(line);
        } catch (e) {
          console.error("[" + self.label + "] Failed to parse line:", line.substring(0, 200));
          return;
        }
        try {
          self._handleMessage(msg);
        } catch (e) {
          console.error("[" + self.label + "] Message handler failed:", e.message);
        }
      });

      self.rl.on("close", function() {
        console.log("[" + self.label + "] stdout closed");
      });

      self.started = true;
      resolve();
    } catch (e) {
      reject(e);
    }
  });
};

StdioJsonRpcTransport.prototype._handleMessage = function(msg) {
  var hasId = msg.id !== undefined && msg.id !== null;

  // Response to a request we sent
  if (hasId && (msg.result !== undefined || msg.error !== undefined)) {
    var pending = this.pendingRequests[msg.id];
    if (pending) {
      delete this.pendingRequests[msg.id];
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        // The numeric JSON-RPC code rides on the error so a caller can tell a
        // server's explicit refusal from a transport failure (which has none).
        var rpcErr = new Error(msg.error.message || JSON.stringify(msg.error));
        if (typeof msg.error.code === "number") rpcErr.rpcCode = msg.error.code;
        pending.reject(rpcErr);
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }

  if (!msg.method) return;

  if (!hasId) {
    if (this.opts.onNotification) this.opts.onNotification(msg);
    return;
  }

  // Server-initiated request: the owner answers with the same id.
  if (!this.opts.onRequest) {
    this.respondError(msg.id, METHOD_NOT_FOUND, "Method not found: " + msg.method);
    return;
  }
  var self = this;
  var id = msg.id;
  var out;
  try {
    out = this.opts.onRequest(msg, {
      result: function(result) { self.respond(id, result); },
      error: function(code, message) { self.respondError(id, code, message); },
    });
  } catch (e) {
    // A throwing handler is logged and answers nothing, as the Codex client always did.
    console.error("[" + this.label + "] Request handler failed:", e.message);
    return;
  }
  if (out === undefined) return;
  Promise.resolve(out).then(function(result) {
    self.respond(id, result);
  }, function(e) {
    console.error("[" + self.label + "] Request handler failed:", (e && e.message) || e);
  });
};

// Send a JSON-RPC request (expects a response)
StdioJsonRpcTransport.prototype.request = function(method, params, timeoutMs) {
  var self = this;
  var id = this.nextId++;
  timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;

  return new Promise(function(resolve, reject) {
    if (!self.proc || !self.started) {
      return reject(new Error(self.opts.notStartedMessage || "Transport not started"));
    }

    var timer = setTimeout(function() {
      delete self.pendingRequests[id];
      reject(new Error("Request timeout: " + method + " (id=" + id + ")"));
    }, timeoutMs);

    self.pendingRequests[id] = { resolve: resolve, reject: reject, timer: timer };

    var msg = { jsonrpc: "2.0", id: id, method: method };
    if (params !== undefined) msg.params = params;

    self._write(msg);
  });
};

// Send a JSON-RPC notification (no response expected)
StdioJsonRpcTransport.prototype.notify = function(method, params) {
  if (!this.proc || !this.started) return;

  var msg = { jsonrpc: "2.0", method: method };
  if (params !== undefined) msg.params = params;

  this._write(msg);
};

// Respond to a server-initiated request
StdioJsonRpcTransport.prototype.respond = function(id, result) {
  if (!this.proc || !this.started) return;
  this._write({ jsonrpc: "2.0", id: id, result: result });
};

// Respond with an error to a server-initiated request
StdioJsonRpcTransport.prototype.respondError = function(id, code, message) {
  if (!this.proc || !this.started) return;
  this._write({ jsonrpc: "2.0", id: id, error: { code: code || -1, message: message || "Error" } });
};

StdioJsonRpcTransport.prototype._write = function(msg) {
  if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return;
  try {
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  } catch (e) {
    console.error("[" + this.label + "] Write error:", e.message);
  }
};

StdioJsonRpcTransport.prototype._rejectAllPending = function(err) {
  var ids = Object.keys(this.pendingRequests);
  for (var i = 0; i < ids.length; i++) {
    var pending = this.pendingRequests[ids[i]];
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(err);
  }
  this.pendingRequests = Object.create(null);
};

StdioJsonRpcTransport.prototype.stop = function() {
  this.started = false;
  this._rejectAllPending(new Error("Stopped"));

  if (this.rl) {
    this.rl.close();
    this.rl = null;
  }

  if (this.proc) {
    try {
      this.proc.stdin.end();
    } catch (e) {
      // stdin already closed: the kill below still ends the child
    }
    try {
      this.proc.kill("SIGTERM");
    } catch (e) {
      // the child already exited
    }
    this.proc = null;
  }
};

module.exports = {
  StdioJsonRpcTransport: StdioJsonRpcTransport,
  classifyStderrLine: classifyStderrLine,
};
