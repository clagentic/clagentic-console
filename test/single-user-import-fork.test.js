"use strict";
// On a console with one user, a conversation is imported, read and forked
// without ownership getting in the way.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");

delete process.env.SUDO_USER;
delete process.env.CLAUDE_CONFIG_DIR;

var harness = require("./access-harness");
var browsers = require("./helpers/session-browser");
var transcripts = require("./helpers/claude-transcript");

var server;

test.before(async function () {
  server = await harness.start({
    users: [{ key: "only", username: "only", role: "admin" }],
    projects: [{ slug: "p", visibility: "public" }],
    beforeServer: browsers.standIns,
  });
});

test.after(async function () {
  if (server) await server.stop();
});

async function answerTo(client, message, types) {
  function answers() { return client.inbox.filter(function (m) { return types.indexOf(m.type) !== -1; }); }
  var before = answers().length;
  client.send(message);
  return browsers.until(function () { return answers()[before]; });
}

// The real server and the real SDK: what the console writes into a transcript.
// Runs first, so its connection is the one that warms the project up.
test("AC5, AC6, AC10: opening a project and a first message leave the transcript's titles as they were", async function () {
  var cwd = fs.realpathSync(server.dirs.p);
  var sm = browsers.contextOf(server, "p").sm;
  var rows = [
    { name: "a name the console has not shown", title: "first words", records: ["A name of mine"] },
    { name: "the agent's own title", title: "Claude's title", records: [] },
    { name: "a name in the sidecar, written over", title: "first words", records: ["Kept name", "first words"], sidecar: "Kept name" },
    { name: "a first message of a session without a title", title: "", records: [], message: true },
  ];
  rows.forEach(function (row) {
    row.id = require("crypto").randomUUID();
    var extra = [{ type: "ai-title", aiTitle: "Claude's title", sessionId: row.id }].concat(row.records.map(function (title) {
      return { type: "custom-title", customTitle: title, sessionId: row.id };
    }));
    row.file = transcripts.conversation(process.env.HOME, row.id, { cwd: cwd, words: "first words", extra: extra }).file;
    if (row.sidecar) {
      transcripts.write(path.join(path.dirname(row.file), row.id, "custom-title.json"), JSON.stringify({ customTitle: row.sidecar, by: "command" }));
    }
    row.session = sm.createSession({ activate: false });
    row.session.cliSessionId = row.id;
    row.session.title = row.title;
    delete row.session.titleSettled;
    sm.saveSessionFile(row.session);
    row.before = fs.readFileSync(row.file, "utf8");
  });
  var client = await server.connect("p", "only");
  await harness.settle(6000);
  for (var row of rows) {
    if (!row.message) continue;
    await answerTo(client, { type: "switch_session", id: row.session.localId }, ["session_switched"]);
    client.send({ type: "message", text: "first words" });
    await browsers.until(function () { return row.session.title; });
    await harness.settle(500);
  }
  await browsers.contextOf(server, "p").sdk.refreshAiTitle(rows[2].session);
  assert.equal(rows[2].session.title, "Kept name");
  rows.forEach(function (row) { assert.equal(fs.readFileSync(row.file, "utf8"), row.before, row.name); });
});

test("the one user imports a conversation and forks it", async function () {
  var id = require("crypto").randomUUID();
  var cwd = fs.realpathSync(server.dirs.p);
  var made = transcripts.conversation(process.env.HOME, id, { cwd: cwd, words: "one person's words" });
  var client = await server.connect("p", "only");
  assert.equal(client.ok, true, "connect: status " + client.status);
  await harness.settle();
  var answer = await answerTo(client, { type: "resume_session", cliSessionId: id }, ["session_switched", "error"]);
  assert.equal(answer.type, "session_switched", answer.error);
  var sm = browsers.contextOf(server, "p").sm;
  var session = sm.sessions.get(answer.id);
  assert.match(JSON.stringify(session.history), /one person's words/);
  var forked = await answerTo(client, { type: "fork_session", uuid: made.replyUuid }, ["fork_complete", "error"]);
  assert.equal(forked.type, "fork_complete", forked.text);
  var copy = sm.sessions.get(forked.sessionId);
  assert.match(JSON.stringify(copy.history), /one person's words/);
  await answerTo(client, { type: "switch_session", id: copy.localId }, ["session_switched"]);
  assert.ok(fs.existsSync(path.join(transcripts.folderOf(process.env.HOME, cwd), copy.cliSessionId + ".jsonl")));
});
