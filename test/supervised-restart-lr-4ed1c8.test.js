"use strict";

// A restart under a supervisor (systemd: INVOCATION_ID / NOTIFY_SOCKET) is an
// exit the supervisor answers. Before, the daemon spawned its own replacement
// and exited 120; with KillMode=mixed the unit then killed that replacement
// along with the rest of its cgroup and started another, so the restart worked
// only by accident. An unsupervised daemon still has to bring itself back.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var http = require("http");
var net = require("net");
var os = require("os");
var path = require("path");

var { bootDaemon, waitForExit, pidAlive, httpRequest } = require("./fixtures/daemon-harness");
var { sendIPCCommand } = require("../lib/ipc");

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function livePid(d) {
  try {
    var r = await sendIPCCommand(d.sock, { cmd: "get_status" });
    return r && r.ok ? r.pid : null;
  } catch (e) {
    return null;
  }
}

async function restartViaWeb(d) {
  var sock = await d.openAdminSocket();
  sock.ws.send(JSON.stringify({ type: "restart_server" }));
  return sock;
}

function supervisedCase(name, env, restart) {
  test(name, { timeout: 90000 }, async function () {
    var d = await bootDaemon({ env: env });
    try {
      var firstPid = d.proc.pid;
      var sock = await restart(d);
      var code = await waitForExit(d.proc, 20000);
      if (sock) sock.ws.terminate();
      assert.equal(code, 120, "exit code; journal:\n" + d.journal().slice(-1500));
      await d.waitForJournalEnd(); // the absence check below needs the whole journal
      await d.waitForJournal(/Running under a supervisor/);
      assert.doesNotMatch(d.journal(), /Spawned new daemon/, "no self-spawned replacement");
      assert.equal(d.successorPid(), null, "no replacement pid is recorded");

      // Nothing else is serving: the port is free until the supervisor acts.
      await sleep(1500);
      assert.equal(await livePid(d), null, "no daemon answers before the supervisor starts one");

      // The supervisor starts exactly one daemon, and it is the one that answers.
      await d.respawn();
      var answering = await livePid(d);
      assert.equal(answering, d.proc.pid, "the daemon that answers is the supervisor's");
      assert.notEqual(answering, firstPid);
      assert.equal(pidAlive(firstPid), false, "the old daemon is gone");
    } finally {
      await d.cleanup();
    }
  });
}

supervisedCase("web-UI restart_server under INVOCATION_ID exits 120 and spawns nothing",
  { INVOCATION_ID: "0123456789abcdef0123456789abcdef" }, restartViaWeb);

supervisedCase("IPC restart under NOTIFY_SOCKET exits 120 and spawns nothing",
  { NOTIFY_SOCKET: "/run/systemd/notify" }, async function (d) {
    var r = await sendIPCCommand(d.sock, { cmd: "restart" });
    assert.equal(r.ok, true);
    return null;
  });

test("an unsupervised web-UI restart still brings the daemon back by itself", { timeout: 90000 }, async function () {
  var d = await bootDaemon();
  d.expectSelfSpawn();
  try {
    var sock = await restartViaWeb(d);
    var code = await waitForExit(d.proc, 20000);
    sock.ws.terminate();
    assert.equal(code, 120);
    await d.waitForJournal(/Spawned new daemon/);
    var successor = d.successorPid();
    assert.ok(successor, "the replacement's pid is recorded");
    var answering = await d.waitForSuccessor();
    assert.equal(answering, successor);
  } finally {
    await d.cleanup();
  }
});

// What the console does at a restart, and at a stop, while something has not
// ended. Every row boots a real daemon; the preload records what each one does.

var PRELOAD = path.join(__dirname, "fixtures", "restart-trial-preload.js");
var LIMIT_MS = 10000;
var REQUESTS = {
  "header lines": "POST /auth/setup HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Ty",
  "body": "POST /auth/setup HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{\"setupCode\":",
  "nothing sent": "",
};

async function holdRequest(d, kind) {
  var socket = net.connect(d.port, "127.0.0.1");
  socket.on("error", function () {}); // the daemon's end resets it
  await new Promise(function (r) { socket.once("connect", r); });
  if (REQUESTS[kind]) socket.write(REQUESTS[kind]);
  return function () { socket.destroy(); };
}

async function livePage(d, reading) {
  var page = await d.openAdminSocket();
  if (!reading) page.ws._socket.pause();
  return page;
}

function slowAnswer(d) {
  return new Promise(function (resolve, reject) {
    http.get({ host: "127.0.0.1", port: d.port, path: "/harness-slow", agent: false }, function (res) {
      var body = "";
      res.on("data", function (c) { body += c; });
      res.on("end", function () { resolve(body); });
    }).on("error", reject);
  });
}

var ORDERS = {
  restart: async function (d) { assert.equal((await sendIPCCommand(d.sock, { cmd: "restart" })).ok, true); },
  "restart from the page": async function (d, page) { page.ws.send(JSON.stringify({ type: "restart_server" })); },
  shutdown: async function (d) { assert.equal((await sendIPCCommand(d.sock, { cmd: "shutdown" })).ok, true); },
  SIGTERM: async function (d) { d.proc.kill("SIGTERM"); },
  "shutdown from the page": async function (d, page) { page.ws.send(JSON.stringify({ type: "shutdown_server" })); },
};

// code is the old process's exit code; a row with code 120 expects one successor,
// every other row none. late: it ends only when the 10 s have passed.
var ROWS = [
  { name: "a restart starts the successor also when header lines are not complete in time", hold: "header lines", code: 120, late: true },
  { name: "a restart starts the successor also when a body is not complete in time", hold: "body", code: 120, late: true },
  { name: "a restart starts the successor also when a connection sends nothing", hold: "nothing sent", code: 120, late: true },
  { name: "a restart with an answering page starts the successor at once", page: "reading", order: "restart from the page", code: 120, late: false },
  { name: "a restart starts the successor also when a page does not close in time", page: "not reading", code: 120, late: true },
  { name: "a restart sends a slow answer whole before the successor starts", slow: true, code: 120, late: false },
  { name: "a restart starts the successor also when the end of the projects fails", fault: "end-fails", code: 120, late: false },
  { name: "a restart starts the successor also when the end of the projects does not finish", fault: "end-hangs", code: 120, late: true },
  { name: "a supervised restart starts no process when a request is not complete", hold: "header lines", env: { INVOCATION_ID: "0123456789abcdef0123456789abcdef" }, code: 1, late: true },
  { name: "a restart whose successor cannot be started ends with code 1 and says so", fault: "no-successor", code: 1, late: false, says: /Restart failed/ },
  { name: "a shutdown by command starts no successor when it ends by force", hold: "header lines", order: "shutdown", code: 1, late: true },
  { name: "a shutdown by SIGTERM starts no successor when it ends by force", hold: "header lines", order: "SIGTERM", code: 1, late: true },
  { name: "a shutdown from the page starts no successor when it ends by force", hold: "header lines", page: "reading", order: "shutdown from the page", code: 1, late: true },
];

async function runRow(t, row) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "restart-record-"));
  var recordFile = path.join(dir, "record.jsonl");
  var d = await bootDaemon({ env: Object.assign({
    NODE_OPTIONS: "--require " + JSON.stringify(PRELOAD),
    HARNESS_RECORD: recordFile,
    HARNESS_FAULT: row.fault || null,
    DISABLE_UPDATES: "1",
  }, row.env) });
  var successorExpected = row.code === 120;
  var release = null;
  var page = null;
  try {
    var firstPid = d.proc.pid;
    if (row.page) page = await livePage(d, row.page === "reading");
    if (row.hold) release = await holdRequest(d, row.hold);
    var answer = row.slow ? slowAnswer(d) : null;
    await sleep(500);
    var ordered = Date.now();
    await ORDERS[row.order || "restart"](d, page);
    if (answer) assert.equal(await answer, "the whole answer");
    var code = await waitForExit(d.proc, 30000);
    var took = Date.now() - ordered;
    await d.waitForJournalEnd();
    var journal = d.journal();
    assert.equal(code, row.code, "exit code; journal:\n" + journal.slice(-1500));
    if (successorExpected) d.expectSelfSpawn();
    assert.equal(took >= LIMIT_MS - 500, row.late, "the old process ended " + took + " ms after the order");
    if (row.says) assert.match(journal, row.says);
    assert.equal((journal.match(/Spawned new daemon/g) || []).length, successorExpected ? 1 : 0);

    if (successorExpected) {
      var answering = await d.waitForSuccessor();
      assert.equal(answering, d.successorPid(), "the successor's pid is in the config");
      assert.equal(pidAlive(firstPid), false, "the old process has ended");
      assert.ok((await httpRequest({ host: "127.0.0.1", port: d.port, path: "/" })).status < 500, "the successor has the port");
    } else {
      await sleep(1500);
      assert.equal(d.successorPid(), null, "no successor is recorded");
      assert.equal(await livePid(d), null, "no daemon answers");
    }

    var records = fs.readFileSync(recordFile, "utf8").trim().split("\n").map(JSON.parse);
    var loads = records.filter(function (r) { return r.kind === "load"; });
    assert.equal(loads.length, successorExpected ? 2 : 1, "daemons started");
    if (successorExpected) {
      var mine = function (pid) { return records.filter(function (r) { return r.kind === "write" && r.pid === pid; }); };
      var last = mine(firstPid).pop();
      var first = mine(loads[1].pid)[0];
      assert.equal(first.oldAlive, false, "the old process is gone at the successor's first write");
      assert.ok(last.at <= first.at, "nothing is written by the old process after that");
      if (row.slow) {
        var answered = records.find(function (r) { return r.kind === "answered"; });
        assert.ok(loads[1].at >= answered.at, "the successor starts after the answer");
      }
      t.diagnostic("after the order: old last write " + (last.at - ordered) + " ms, successor load " +
        (loads[1].at - ordered) + " ms, first write " + (first.at - ordered) + " ms");
    }
  } finally {
    if (release) release();
    if (page) page.ws.terminate();
    await d.cleanup();
  }
}

test.describe("restart and stop with something not ended", { concurrency: 3 }, function () {
  ROWS.forEach(function (row) {
    test(row.name, { timeout: 90000 }, function (t) { return runRow(t, row); });
  });
});
