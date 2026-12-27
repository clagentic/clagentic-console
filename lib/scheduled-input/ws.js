// ws.js - the browser's side of scheduled input, both directions.
//
// From the browser (createWsHandlers): the messages the clock button and the
// scheduled-message bubble send.
//
//   schedule_message              arm an input on the session on screen
//                                 { text, resetsAt }                     once (the original shape)
//                                 { text, kind: "recurring", every, until | count }
//   cancel_scheduled_message      { id?, requestId? } delete one of its inputs
//   send_scheduled_now            { id?, requestId? } deliver one now
//   scheduled_input_list_request  answer the session's armed inputs
//
// A requestId is optional and opaque to the server. When one is sent, the
// answer to that request carries it back: scheduled_request_result { requestId,
// id, ok: true } when it was done, or the error frame with requestId added when
// it was refused, so a page can tell which of its requests an answer is for.
// Without one the messages behave as they always did.
//
// An id names the record. A browser still running the client from before
// records had ids sends none, and gets the input that fires first. A browser
// only ever acts on the session it has on screen; the CLI is the path that can
// name any session.
//
// To the browser (createPublisher): what happened to a session's scheduled
// inputs, for the session's viewers only. Two kinds of message:
//
//   scheduled_input_list     the session's armed inputs, in full, after every
//                            change; the client takes its state from this alone
//   scheduled_message_queued / _sent / _cancelled
//                            the names the scheduled message always used, kept
//                            for a browser still running an older client until
//                            it reloads; recorded in the session's history as
//                            before. A current client takes no state from them.

var records = require("./records");

var KIND = records.KIND;

// What the chat and the bubble call each kind.
var KIND_NOTE = Object.freeze({
  [KIND.ONCE]: "scheduled message",
  [KIND.RECURRING]: "scheduled repeat",
});

// A Set, not an object: the type is the browser's string, and "toString" or
// "constructor" must not find a property on Object.prototype.
var HANDLED = new Set([
  "schedule_message",
  "cancel_scheduled_message",
  "send_scheduled_now",
  "scheduled_input_list_request",
]);

// The session's armed inputs, in full, with the cap the server applies, so the
// client holds no copy of the limit.
function listMessage(session, inputs) {
  return {
    type: "scheduled_input_list",
    localId: session.localId,
    limit: records.LIMITS.MAX_ARMED_PER_SESSION,
    inputs: inputs,
  };
}

// deps: { slug, service, getSessionForWs(ws), sendTo(ws, obj) }
function createWsHandlers(deps) {
  var slug = deps.slug;
  var service = deps.service;

  function createdBy(ws) {
    var user = ws && ws._clagenticUser;
    if (!user) return "browser";
    return "browser:" + String(user.username || user.displayName || user.id || "user").slice(0, 60);
  }

  function refuse(ws, reason) {
    deps.sendTo(ws, { type: "error", text: "Clagentic: Console could not schedule that: " + reason });
  }

  // The requestId a browser sent, if it is a usable string; else undefined.
  function requestIdOf(msg) {
    return typeof msg.requestId === "string" && msg.requestId && msg.requestId.length <= 64 ? msg.requestId : undefined;
  }

  // An error naming the request it answers, when the request had an id.
  function refuseRequest(ws, requestId, text) {
    var frame = { type: "error", text: text };
    if (requestId !== undefined) frame.requestId = requestId;
    deps.sendTo(ws, frame);
  }

  function confirmRequest(ws, requestId, id) {
    if (requestId === undefined) return;
    deps.sendTo(ws, { type: "scheduled_request_result", requestId: requestId, id: id, ok: true });
  }

  function kindOf(msg) {
    if (msg.kind === undefined || msg.kind === KIND.ONCE) return KIND.ONCE;
    if (msg.kind === KIND.RECURRING) return KIND.RECURRING;
    return null;
  }

  function schedule(ws, session, msg) {
    var kind = kindOf(msg);
    if (!kind) return refuse(ws, "unknown kind");
    var result = service.create(slug, {
      target: records.targetOf(session),
      session: session,
      kind: kind,
      text: msg.text,
      note: KIND_NOTE[kind],
      createdBy: createdBy(ws),
      authorId: ws && ws._clagenticUser ? ws._clagenticUser.id : undefined,
      authorName: ws && ws._clagenticUser ? ws._clagenticUser.username : undefined,
      at: kind === KIND.ONCE ? msg.resetsAt : undefined,
      every: kind === KIND.RECURRING ? msg.every : undefined,
      until: kind === KIND.RECURRING ? msg.until : undefined,
      count: kind === KIND.RECURRING ? msg.count : undefined,
    });
    if (!result.ok) refuse(ws, result.reason);
  }

  function idFor(session, msg) {
    if (typeof msg.id === "string" && msg.id) return msg.id;
    var armed = service.armedForSession(slug, session).sort(function (a, b) { return a.nextAt - b.nextAt; });
    return armed.length ? armed[0].id : null;
  }

  // Answers true when the message was one of ours.
  function handle(ws, msg) {
    if (!msg || !HANDLED.has(msg.type)) return false;
    var session = deps.getSessionForWs(ws);
    // Only the two request-shaped messages are answered by id; the others
    // behave as they always did.
    var asked = msg.type === "cancel_scheduled_message" || msg.type === "send_scheduled_now"
      ? requestIdOf(msg) : undefined;
    if (!session) {
      if (asked !== undefined) refuseRequest(ws, asked, "Clagentic: Console could not find a session to act on");
      return true;
    }
    if (!service) {
      if (asked !== undefined) refuseRequest(ws, asked, "Clagentic: Console could not schedule that: scheduling is not available here");
      else refuse(ws, "scheduling is not available here");
      return true;
    }
    if (msg.type === "scheduled_input_list_request") {
      deps.sendTo(ws, listMessage(session, service.armedForSession(slug, session)));
      return true;
    }
    if (msg.type === "schedule_message") {
      schedule(ws, session, msg);
      return true;
    }
    var requestId = requestIdOf(msg);
    var id = idFor(session, msg);
    if (!id) {
      // Silent for a caller without a request id, as before; one with an id is told.
      if (requestId !== undefined) refuseRequest(ws, requestId, "Clagentic: Console could not find a scheduled input to act on");
      return true;
    }
    var user = ws && ws._clagenticUser;
    if (user && !service.mayChange(slug, user.id, session, id)) {
      refuseRequest(ws, requestId, "Clagentic: Console: only its author, the session's owner or an administrator can " +
        (msg.type === "cancel_scheduled_message" ? "cancel it" : "send it now"));
      return true;
    }
    if (msg.type === "cancel_scheduled_message") {
      var removed = service.remove(slug, id, session);
      // Refused while the text is being sent: the person is told, and the bubble
      // stays because nothing changed.
      // Any other refusal was silent; a request with an id is told, so its row is freed.
      if (!removed.ok && (removed.result === "busy" || requestId !== undefined)) {
        refuseRequest(ws, requestId, "Clagentic: Console could not cancel that: " + removed.reason);
      } else if (removed.ok) {
        confirmRequest(ws, requestId, id);
      }
      return true;
    }
    // send_scheduled_now: a person forced it, so it joins a running turn.
    var pending;
    try {
      pending = Promise.resolve(service.sendNow(slug, id, session));
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending.then(function (res) {
      // Anything but an object is a failure of the service, answered like a rejection.
      if (res === null || typeof res !== "object") {
        throw new Error("send now resolved to " + (res === null ? "null" : typeof res));
      }
      return res;
    }).then(function (res) {
      if (!res.ok) refuseRequest(ws, requestId, "Clagentic: Console could not send that now: " + res.reason);
      else confirmRequest(ws, requestId, id);
    }, function (e) {
      // The detail stays in the log; the client gets a reason that names nothing internal.
      // The id may be the browser's own string, so it is capped and stripped before logging.
      var loggedId = String(id).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 64);
      console.error("[scheduled-input] " + slug + ": send now failed for " + loggedId + ":", e && e.message ? e.message : String(e));
      if (requestId !== undefined) refuseRequest(ws, requestId, "Clagentic: Console could not send that now");
    });
    return true;
  }

  return { handle: handle };
}

// deps: { getProject(slug), listFor(slug, session) -> the session's inputs }
function createPublisher(deps) {
  function sessionFor(event, project) {
    return event.session || records.liveSessionOf(project.sm, event.record);
  }

  function fields(record) {
    return {
      id: record.id,
      kind: record.kind,
      every: record.every === undefined ? null : record.every,
      until: record.until === undefined ? null : record.until,
      count: record.count === undefined ? null : record.count,
    };
  }

  function legacy(event, session) {
    var record = event.record;
    var base = Object.assign({ localId: session.localId }, fields(record));
    if (event.type === "queued") {
      return Object.assign(base, {
        type: "scheduled_message_queued",
        text: record.text,
        resetsAt: record.nextAt,
        scheduledAt: record.createdAt,
      });
    }
    if (event.type === "sent") {
      return Object.assign(base, { type: "scheduled_message_sent", final: record.state !== records.STATE.ARMED });
    }
    if (event.type === "cancelled" || event.type === "ended") {
      return Object.assign(base, { type: "scheduled_message_cancelled", reason: record.endReason || null });
    }
    return null;
  }

  return function publish(event) {
    var project = deps.getProject(event.slug);
    if (!project || !project.sm) return;
    var session = sessionFor(event, project);
    if (!session) return;
    if (event.waitedFor) project.sm.sendAndRecord(session, { type: "system_info", text: "A scheduled message was not sent: its end time came while it waited. " + event.waitedFor });
    var old = legacy(event, session);
    if (old) project.sm.sendAndRecord(session, old);
    project.sm.sendToSession(session, listMessage(session, deps.listFor(event.slug, session)));
  };
}

module.exports = {
  createWsHandlers: createWsHandlers,
  createPublisher: createPublisher,
  listMessage: listMessage,
  KIND_NOTE: KIND_NOTE,
};
