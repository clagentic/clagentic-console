"use strict";

// Background task control for a Claude session, shared by the in-process query
// handle and the OS-user worker: stopping one task, and reading a session's
// subagents. The SDK's listSubagents and getSubagentMessages are module
// functions that read the session's transcript files, so on the worker path
// they run in the worker, as the user whose files they are.
//
// Stopping a task is only that: stopTask(taskId) on the live query. Ending the
// session is a separate act (the session abort), never a side effect of this.

var crypto = require("crypto");

var LIST_RESPONSE = "list_subagents_response";
var MESSAGES_RESPONSE = "get_subagent_messages_response";

// The only options a request may carry to the SDK; anything else in an IPC
// message is dropped rather than handed on.
function readOptions(opts) {
  var out = {};
  if (!opts || typeof opts !== "object") return out;
  if (typeof opts.dir === "string" && opts.dir) out.dir = opts.dir;
  if (Number.isInteger(opts.limit) && opts.limit > 0) out.limit = opts.limit;
  if (Number.isInteger(opts.offset) && opts.offset >= 0) out.offset = opts.offset;
  return out;
}

function listSubagents(sdk, sessionId, opts) {
  if (!sdk || typeof sdk.listSubagents !== "function") {
    return Promise.reject(new Error("The installed Claude SDK cannot list subagents."));
  }
  return Promise.resolve(sdk.listSubagents(sessionId, readOptions(opts)));
}

function getSubagentMessages(sdk, sessionId, agentId, opts) {
  if (!sdk || typeof sdk.getSubagentMessages !== "function") {
    return Promise.reject(new Error("The installed Claude SDK cannot read a subagent's messages."));
  }
  return Promise.resolve(sdk.getSubagentMessages(sessionId, agentId, readOptions(opts)));
}

/**
 * The worker's side of the task messages. The worker gives it what it holds
 * (its live query, the SDK loader, the daemon socket) and routes the three
 * request types here.
 * @param {{getQuery: function(): ?object, getSdk: function(): Promise<object>, sendToDaemon: function(object)}} deps
 */
function createWorkerTaskHandlers(deps) {
  async function handleStopTask(msg) {
    var query = deps.getQuery();
    if (!query) {
      deps.sendToDaemon({ type: "worker_error", error: "Failed to stop task: no running query" });
      return;
    }
    try {
      await query.stopTask(msg.taskId);
    } catch (e) {
      console.error("[sdk-worker] stopTask error:", e && e.message);
    }
  }

  async function answer(responseType, msg, read) {
    try {
      var result = await read(await deps.getSdk());
      deps.sendToDaemon({ type: responseType, requestId: msg.requestId, result: result });
    } catch (e) {
      deps.sendToDaemon({ type: responseType, requestId: msg.requestId, error: (e && e.message) ? e.message : String(e) });
    }
  }

  function handleListSubagents(msg) {
    return answer(LIST_RESPONSE, msg, function (sdk) { return listSubagents(sdk, msg.sessionId, msg.opts); });
  }

  function handleGetSubagentMessages(msg) {
    return answer(MESSAGES_RESPONSE, msg, function (sdk) {
      return getSubagentMessages(sdk, msg.sessionId, msg.agentId, msg.opts);
    });
  }

  return {
    handleStopTask: handleStopTask,
    handleListSubagents: handleListSubagents,
    handleGetSubagentMessages: handleGetSubagentMessages,
  };
}

/**
 * The daemon's side of the worker handle: requests sent to the worker and
 * settled by id when it answers. Keyed by ids the worker echoes back, so the
 * table has no prototype to answer for "constructor" or "__proto__".
 * @param {string} endedText why a request still open when the query ends is rejected
 */
function createRequestTable(endedText) {
  var pending = Object.create(null);
  return {
    request: function (worker, type, payload) {
      var requestId = crypto.randomUUID();
      return new Promise(function (resolve, reject) {
        pending[requestId] = { resolve: resolve, reject: reject };
        try {
          worker.send(Object.assign({ type: type, requestId: requestId }, payload));
        } catch (e) {
          delete pending[requestId];
          reject(e);
        }
      });
    },
    settle: function (msg) {
      var open = pending[msg.requestId];
      if (!open) return;
      delete pending[msg.requestId];
      if (msg.error) open.reject(new Error(msg.error));
      else open.resolve(msg.result);
    },
    failAll: function () {
      Object.keys(pending).forEach(function (requestId) {
        var open = pending[requestId];
        delete pending[requestId];
        open.reject(new Error(endedText));
      });
    },
  };
}

module.exports = {
  LIST_RESPONSE: LIST_RESPONSE,
  MESSAGES_RESPONSE: MESSAGES_RESPONSE,
  readOptions: readOptions,
  listSubagents: listSubagents,
  getSubagentMessages: getSubagentMessages,
  createWorkerTaskHandlers: createWorkerTaskHandlers,
  createRequestTable: createRequestTable,
};
