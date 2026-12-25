// Request-body helpers shared by the HTTP route modules (server-settings.js,
// server-admin.js). One definition each, so every JSON route answers a bad body,
// an oversized body and a persistence failure the same way.

// A body is read behind a gate: a function that returns who may send it, as
// things stand when it is called, or writes the refusal and returns nothing. A
// body can take long to arrive, so a route calls its gate before the body and the
// reader calls the same one again when the body is complete. The handler gets
// that second answer.
function requireGate(gate) {
  if (typeof gate !== "function") throw new TypeError("a request body is read only behind a gate; a route anyone may use passes OPEN");
}

// The end of a web request that threw. No message in the log: it can quote a file.
function requestFailed(req, err) {
  var place = String(err && err.stack).replace(String(err && err.message), "").match(/^\s+at .*:\d+:\d+\)?$/m);
  console.error("[server] a request failed:", req.method, err && (err.code || err.name), String(place || "").trim());
  if (!req.answer.headersSent) req.answer.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"The request failed"}');
  else if (!req.answer.writableEnded) req.answer.destroy();
}

// The same end for a function that runs once the handler has returned.
function caught(req, fn) {
  return function (a, b) {
    return new Promise(function (done) { done(fn(a, b)); }).catch(function (err) { requestFailed(req, err); });
  };
}

function serveRequests(server, handler) {
  return server.on("request", function (req, res) {
    req.answer = res;
    caught(req, handler)(req, res);
  });
}

function onBodyComplete(req, run) {
  req.on("end", caught(req, run));
}

// The gate of a route that needs no login.
function OPEN() {
  return true;
}

// Parse a JSON request body. A body that is not a JSON object is a client error:
// answer 400 here and return null. Only the parse is guarded, so a failure while
// persisting is never reported as a bad request.
function parseJsonObjectBody(body, res) {
  var data = null;
  try {
    data = JSON.parse(body);
  } catch (e) {
    data = null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end('{"error":"Invalid request"}');
    return null;
  }
  return data;
}

// JSON route payloads are a few fields or short lists. The cap is a resource bound
// on what one request can make the daemon buffer, not a validation rule.
var JSON_BODY_CAP_BYTES = 64 * 1024;

// Read a JSON request body with a byte cap, then hand the parsed object and the
// gate's answer to onData. Over the cap: answer 413, pause the request so no further data is
// read, drop what was buffered and close the connection once the answer is out.
// A body that is not a JSON object is answered 400 (see parseJsonObjectBody).
function readJsonObjectBody(req, res, gate, onData) {
  requireGate(gate);
  var chunks = [];
  var size = 0;
  var tooLarge = false;
  req.on("data", function (chunk) {
    if (tooLarge) return;
    var piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += piece.length;
    if (size > JSON_BODY_CAP_BYTES) {
      tooLarge = true;
      chunks = [];
      req.pause();
      res.writeHead(413, { "Content-Type": "application/json", "Connection": "close" });
      res.end('{"error":"Request body too large"}', function () { req.destroy(); });
      return;
    }
    chunks.push(piece);
  });
  onBodyComplete(req, function () {
    if (tooLarge) return;
    var who = gate();
    if (!who) return;
    var data = parseJsonObjectBody(Buffer.concat(chunks).toString("utf8"), res);
    if (!data) return;
    onData(data, who);
  });
}

// Read an uploaded file of at most maxBytes. onData gets the bytes (null when
// there were more, the rest having been dropped), the gate's answer and the size
// received.
function readBinaryBody(req, gate, maxBytes, onData) {
  requireGate(gate);
  var chunks = [];
  var size = 0;
  req.on("data", function (chunk) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  });
  onBodyComplete(req, function () {
    var who = gate();
    if (!who) return;
    onData(size > maxBytes ? null : Buffer.concat(chunks), who, size);
  });
}

// A setter or the users-file write threw: the request was fine, the server could
// not keep it. Log it and answer 500.
function respondPersistFailure(res, what, e) {
  console.error("[request-body] saving " + what + " failed:", e && e.message ? e.message : e);
  res.writeHead(500, { "Content-Type": "application/json" });
  res.end('{"error":"Could not save"}');
}

module.exports = {
  parseJsonObjectBody: parseJsonObjectBody,
  readJsonObjectBody: readJsonObjectBody,
  readBinaryBody: readBinaryBody,
  requireGate: requireGate,
  OPEN: OPEN,
  respondPersistFailure: respondPersistFailure,
  requestFailed: requestFailed,
  serveRequests: serveRequests,
  onBodyComplete: onBodyComplete,
  JSON_BODY_CAP_BYTES: JSON_BODY_CAP_BYTES,
};
