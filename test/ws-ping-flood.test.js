// WebSocket pings through the real server: a signed-in client that pings and
// never reads must not make the server hold an unbounded pile of pongs, and a
// client that does read is served as usual (GHSA-37g9-w4hg-h9qr).

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var net = require("net");
var crypto = require("crypto");
var harness = require("./access-harness");

var MIB = 1024 * 1024;
var HELD_BOUND = 8 * MIB;       // what the server may hold for one connection
var FLOOD_CAP = 32 * MIB;       // the test's own limit on bytes sent
var FLOOD_DEADLINE_MS = 20000;  // and on time

var H = null;

test.before(async function () {
  H = await harness.start({
    users: [{ key: "flooder", username: "flooder" }, { key: "other", username: "other" }],
    projects: [{ slug: "pub", visibility: "public", ownerKey: "other" }],
  });
});

test.after(async function () {
  if (H) await H.stop();
});

function pause(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// Masked ping frames with a 125 byte payload, the largest a control frame takes.
function pingBatch() {
  var frame = Buffer.alloc(2 + 4 + 125);
  frame[0] = 0x89;
  frame[1] = 0x80 | 125;
  return Buffer.concat(new Array(500).fill(frame));
}

// A raw socket that completes the upgrade with a real login cookie and then
// stops reading, so the client holds none of the memory being measured.
function upgradeThenStopReading(userKey) {
  return new Promise(function (resolve, reject) {
    var serverSocket = null;
    H.relay.server.prependOnceListener("upgrade", function (req, socket) { serverSocket = socket; });
    var client = net.connect(H.port, "127.0.0.1", function () {
      client.write(
        "GET /p/pub/ws HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + H.port + "\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: " + crypto.randomBytes(16).toString("base64") + "\r\n" +
        "Sec-WebSocket-Version: 13\r\n" +
        "Cookie: " + H.cookies[userKey] + "\r\n\r\n"
      );
    });
    client.once("error", reject);
    client.once("data", function (data) {
      client.pause();
      client.removeListener("error", reject);
      client.on("error", function () {}); // the server may drop the connection
      var status = data.toString("latin1").split("\r\n")[0];
      if (!/ 101 /.test(status)) return reject(new Error("upgrade refused: " + status));
      resolve({ client: client, serverSocket: serverSocket });
    });
  });
}

async function floodWithoutReading() {
  var conn = await upgradeThenStopReading("flooder");
  var batch = pingBatch();
  var deadline = Date.now() + FLOOD_DEADLINE_MS;
  var sent = 0;
  var held = 0;
  var ended = function () { return conn.serverSocket.destroyed || conn.serverSocket.writableEnded; };
  var measure = function () { held = Math.max(held, conn.serverSocket.writableLength); };

  try {
    while (sent < FLOOD_CAP && held <= HELD_BOUND && !ended() && Date.now() < deadline) {
      sent += batch.length;
      if (!conn.client.write(batch)) {
        await Promise.race([new Promise(function (r) { conn.client.once("drain", r); }), pause(100)]);
      } else {
        await pause(0);
      }
      measure();
    }
    // Let the server finish what is still in flight before judging it.
    var read = -1;
    while (read !== conn.serverSocket.bytesRead && Date.now() < deadline) {
      read = conn.serverSocket.bytesRead;
      await pause(250);
      measure();
    }

    assert.ok(held <= HELD_BOUND, "server held " + held + " bytes of answers for a client that does not read");
    assert.ok(ended() || conn.serverSocket.bytesRead >= sent, "the server neither took the whole flood nor ended the connection");

    var other = await H.connect("pub", "other");
    assert.ok(other.ok, "another client can still connect");
    await other.waitFor(function (m) { return m.type === "info"; });
  } finally {
    conn.client.destroy();
  }
}

async function pingAndRead() {
  var c = await H.connect("pub", "other");
  assert.ok(c.ok);
  for (var i = 0; i < 100; i++) {
    var pong = new Promise(function (resolve) { c.ws.once("pong", resolve); });
    c.ws.ping(String(i));
    assert.equal(String(await pong), String(i));
  }
  assert.equal(c.ws.readyState, c.ws.OPEN, "the client is still connected");
}

[
  { name: "pings without end and no reading: held answers stay bounded and others are served", run: floodWithoutReading },
  { name: "pings at a normal rate with reading: every pong arrives and the client stays connected", run: pingAndRead },
].forEach(function (row) {
  test("WebSocket " + row.name, { timeout: FLOOD_DEADLINE_MS * 2 }, row.run);
});
