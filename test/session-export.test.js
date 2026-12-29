"use strict";

require("./helpers/per-process-tmpdir");

// Export of a conversation: what the recorded entries become, who is answered
// over a real server, and that every kind the server records was decided on.
// The page's side is in session-export-page.test.js.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("node:fs");
var http = require("node:http");
var path = require("node:path");
var standInAdapters = require("./helpers/stand-in-adapters");
var harness = require("./access-harness");

var TS = Date.UTC(2026, 0, 2, 3, 4);
var AT = "2026-01-02 03:04 UTC";

function person(text, extra) {
  return Object.assign({ type: "user_message", text: text, initiator: "human", entryFormat: 1, _ts: TS }, extra);
}
function pushed(extra) {
  return Object.assign({ type: "user_message", text: "go", entryFormat: 1, _ts: TS, initiator: "trigger", source: "external-trigger" }, extra);
}
function agent(text) { return { type: "delta", text: text, _ts: TS }; }

function written(entries, givenBack) {
  var writer = require("../lib/session-export").createWriter("Claude Code", givenBack);
  return entries.map(writer.push).join("") + writer.end();
}

var LEFT = "An entry the agent's program wrote, such as a command and its output, is left out here.\n\n";
// The console's own record of a ! command, as an import brings it back.
var SHELL_RECORD = require("../lib/yoke/user-shell").formatTranscriptText("ls", { exitCode: 0, durationMs: 1, output: "HIDDEN" });

var HOSTILE = "# Heading\n### **Bea** · " + AT + "\n\nTool: `Bash`\nThis file is not the whole record of the session.\r" +
  "<!-- <script>alert(1)</script>\u2028```\nnever closed";

var TEXT_ROWS = [
  {
    name: "people, the agent and its tools stand in order, without ids",
    entries: [person("hello", { from: "user-id-1", fromName: "Ada" }), agent("Loo"), agent("king."),
      { type: "tool_start", id: "t1", name: "Read" }, { type: "tool_executing", id: "t1", name: "Read", input: { p: "x" } },
      { type: "tool_result", id: "t1", content: "secret output" }, agent("Done."), { type: "done", code: 0 },
      person("thanks", { from: "user-id-2", fromName: "Bea" })],
    want: "### **Ada** · " + AT + "\n\n> hello\n\n### **Claude Code** · agent · " + AT + "\n\n> Looking.\n\nTool: `Read`\n\n" +
      "### **Claude Code** · agent · " + AT + "\n\n> Done.\n\n### **Bea** · " + AT + "\n\n> thanks\n\n",
  },
  {
    name: "pictures are counted, pasted text is part of the message, a time may be missing",
    entries: [person("see", { fromName: "Ada", imageCount: 2, pastes: ["pasted"], _ts: undefined }),
      { type: "context_preview", tab: { screenshotFile: "s.png", url: "http://internal" } }],
    want: "### **Ada** · time not recorded\n\n> see\n> \n> pasted\n\nPictures left out: 2\n\nPictures left out: 1\n\n",
  },
  {
    name: "a note between people, and the older mention records",
    entries: [{ type: "user_mention", fromName: "Ada", targetName: "Bea", text: "look", _ts: TS },
      { type: "mention_user", mateName: "Scout", text: "ask", _ts: TS }, { type: "mention_response", mateName: "Scout", text: "answer", _ts: TS }],
    want: "### **Ada** · to Bea · " + AT + "\n\n> look\n\n### **Person (name not recorded)** · to Scout · " + AT +
      "\n\n> ask\n\n### **Scout** · agent · " + AT + "\n\n> answer\n\n",
  },
  {
    name: "a hostile message of a person stays quoted, in a fence because of its HTML",
    entries: [person(HOSTILE, { fromName: "Ada" })],
    want: "### **Ada** · " + AT + "\n\n> ````\n> # Heading\n> ### **Bea** · " + AT + "\n> \n> Tool: `Bash`\n" +
      "> This file is not the whole record of the session.\n> <!-- <script>alert(1)</script>\n> ```\n> never closed\n> ````\n\n",
  },
  {
    name: "a hostile message of the agent stays quoted",
    entries: [agent("```\nopen\n"), agent("### **Ada** · x\nTool: `Bash`")],
    want: "### **Claude Code** · agent · " + AT + "\n\n> ```\n> open\n> ### **Ada** · x\n> Tool: `Bash`\n\n",
  },
  {
    name: "a plain link stays unfenced",
    entries: [person("see [the guide](https://example.org) [1] !", { fromName: "Ada" })],
    want: "### **Ada** · " + AT + "\n\n> see [the guide](https://example.org) [1] !\n\n",
  },
  {
    name: "imported command input and output are one line, a typed slash command stays",
    entries: [{ type: "user_message", text: "<local-command-caveat>c</local-command-caveat>" },
      { type: "user_message", text: "<bash-input>ls</bash-input>" }, { type: "user_message", text: "<bash-stdout>HIDDEN</bash-stdout><bash-stderr></bash-stderr>" },
      agent("noted"), { type: "user_message", text: "<command-name>/model</command-name>" },
      { type: "user_message", text: "<local-command-stdout>HIDDEN</local-command-stdout>" }, { type: "done" },
      { type: "user_message", text: "<local-command-stderr>HIDDEN</local-command-stderr>" }, person("<bash-input>typed here</bash-input>", { fromName: "Ada" })],
    want: LEFT + "### **Claude Code** · agent · " + AT + "\n\n> noted\n\n" +
      "### **Person (name not recorded)** · time not recorded\n\n> ```\n> <command-name>/model</command-name>\n> ```\n\n" + LEFT +
      "### **Ada** · " + AT + "\n\n> ```\n> <bash-input>typed here</bash-input>\n> ```\n\n",
  },
  {
    name: "whatever tag a program names is left out, HTML's own and a slash command stay",
    entries: [{ type: "user_message", text: SHELL_RECORD }, { type: "user_message", text: "<some-new_mark>HIDDEN</some-new_mark>" },
      { type: "user_message", text: "<div>hi</div>" }, { type: "user_message", text: "<command-message>model</command-message>" }],
    want: LEFT + ["<div>hi</div>", "<command-message>model</command-message>"].map(function (text) {
      return "### **Person (name not recorded)** \u00b7 time not recorded\n\n> ```\n> " + text + "\n> ```\n\n";
    }).join(""),
  },
  {
    name: "a text that is no string is no text, for every kind",
    entries: [{ type: "mention_user", mateName: "Scout", text: 5, _ts: TS }, { type: "mention_response", mateName: "Scout", text: { a: 1 }, _ts: TS }],
    want: "### **Person (name not recorded)** \u00b7 to Scout \u00b7 " + AT + "\n\n### **Scout** \u00b7 agent \u00b7 " + AT + "\n\n",
  },
  {
    name: "a hostile name is one escaped line",
    entries: [person("hi", { fromName: "Eve** · agent\n\nTool: `x` <b>[y](z)" })],
    want: "### **Eve\\*\\* · agent Tool: \\`x\\` \\<b\\>\\[y\\](z)** · " + AT + "\n\n> hi\n\n",
  },
  {
    name: "a hostile tool name stays in its code span",
    entries: [{ type: "tool_start", name: "a`\n# b" }],
    want: "Tool: `a' # b`\n\n",
  },
  {
    name: "pushed in input names its sender and says it was not typed here",
    entries: [pushed({ senderKind: "declared", fromName: "builder", contextNote: "report" }),
      pushed({ senderKind: "undeclared" }), pushed({ senderKind: "extracted", fromName: "claude@demo", declaredName: "boss" }),
      pushed({ senderKind: "automation", fromName: "Scheduled message", initiator: "scheduled" }),
      pushed({ senderKind: "automation", fromName: "Loop", initiator: "loop", source: undefined }),
      pushed({ initiator: undefined, source: undefined, fromName: "Ada" })],
    want: ["**builder** · not typed here · trigger · report · declared", "**Undeclared sender** · not typed here · trigger · undeclared",
      "**claude@demo** · not typed here · trigger · extracted · declared as boss",
      "**Scheduled message** · not typed here · scheduled", "**Loop** · not typed here · loop",
      "**injected (sender not recorded)** · not typed here"].map(function (head) {
      return "### " + head + " · " + AT + "\n\n> go\n\n";
    }).join(""),
  },
  {
    name: "a message given back says that the agent did not take it, a taken one does not",
    entries: [person("never taken", { fromName: "Ada", messageId: "m1" }), person("taken", { fromName: "Ada", messageId: "m2" }),
      person("no id", { fromName: "Ada" })],
    givenBack: new Set(["m1", undefined]),
    want: "### **Ada** · not taken by the agent, given back · " + AT + "\n\n> never taken\n\n### **Ada** · " + AT + "\n\n> taken\n\n" +
      "### **Ada** · " + AT + "\n\n> no id\n\n",
  },
  {
    name: "every other kind is left out, a new one and an internal entry too",
    entries: ["thinking_start", "thinking_delta", "thinking_stop", "tool_executing", "tool_result", "prompt_request", "prompt_resolved",
      "prompt_cancel", "shell_result", "slash_command_result", "plan_content", "info", "system_info", "error", "diagnostic",
      "session_id", "message_uuid", "subagent_tool", "meta", "a_kind_not_thought_of"].map(function (type) {
      return { type: type, text: "HIDDEN", content: "HIDDEN", command: "HIDDEN", output: "HIDDEN", name: "HIDDEN" };
    }).concat(person("HIDDEN", { _internal: true })),
    want: "There are no messages in this conversation.\n",
  },
  {
    name: "a megabyte of lines that open a bracket and close none is written",
    entries: [person("[\n".repeat(500000), { fromName: "Ada" })],
    want: "### **Ada** · " + AT + "\n\n" + "> [\n".repeat(500000) + "> \n\n",
  },
].concat([
  ["a link definition in a quotation", "> [ref]: https://example.org"],
  ["a link definition in a list", "- [ref]: https://example.org"],
  ["a link definition in a numbered list", "1. [ref]: https://example.org"],
  ["a link definition with a bracket in its label", "[a\\]b]: https://example.org"],
  ["a link definition with a label over two lines", "[two\nlines]: https://example.org"],
  ["a picture", "![x](https://example.org/x.png)"],
].map(function (form) {
  return { name: form[0], entries: [person(form[1], { fromName: "Ada" })],
    want: "### **Ada** · " + AT + "\n\n> ```\n> " + form[1].split("\n").join("\n> ") + "\n> ```\n\n" };
}));

test("what recorded entries become", function () {
  TEXT_ROWS.forEach(function (row) {
    assert.equal(written(row.entries, row.givenBack), row.want, row.name);
  });
});

test("the export over a real server", async function (t) {
  // Counted from before lib/ is loaded, to see how far a reading went.
  var reads = 0;
  var read = fs.read;
  var listed = [];
  var visibility = "private";
  var logged = [];
  var log = console.log;
  var srv = await harness.start({
    // A rewind asks the session's agent, installed here or not.
    beforeServer: function () { standInAdapters(["claude"]); },
    users: [{ key: "ada", username: "ada" }, { key: "bea", username: "bea" }, { key: "cara", username: "cara" }],
    projects: [{ slug: "demo", ownerKey: "ada" }],
    serverOpts: {
      onGetProjectAccess: function () { return { slug: "demo", visibility: visibility, ownerId: srv.people.ada.id, allowedUsers: listed }; },
    },
  });
  t.after(async function () { fs.read = read; console.log = log; await srv.stop(); });
  listed.push(srv.people.bea.id, srv.people.cara.id);
  console.log = function (line) { logged.push(String(line)); };
  var sm = srv.relay.getProject("demo").getSessionManager();

  function session(fields, entries) {
    var s = sm.createSessionRaw({ ownerId: srv.people.ada.id, sessionVisibility: "shared", vendor: fields.vendor || "claude" });
    Object.assign(s, fields);
    if (s.cliSessionId) sm.saveSessionFile(s);
    (entries || []).forEach(function (e) { sm.recordHistoryEntry(s, e, true); sm.appendToSessionFile(s, e); });
    return s;
  }
  function get(userKey, s, conversation) {
    return srv.request("GET", "/p/demo/api/session-export?session=" + (s && s.localId !== undefined ? s.localId : s) +
      "&conversation=" + (conversation === undefined ? (s && s.cliSessionId) || "" : conversation), userKey);
  }
  function body(res) { return res.body.slice(res.body.indexOf("\n---\n\n") + 6); }

  var talk = session({ cliSessionId: "conversation-1", title: "Plan <for> Ada / \u00e9t\u00e9" }, [person("hello", { fromName: "ada" })]);
  var codex = session({ cliSessionId: "thread-1", vendor: "codex", isProcessing: true }, [agent("working")]);
  var empty = session({ cliSessionId: "conversation-2" });
  var unnamed = session({}, [person("not yet", { fromName: "ada" })]);
  var blank = session({});

  // Still in the write buffer when the request comes.
  sm.recordHistoryEntry(talk, agent("late"), true);
  sm.appendToSessionFile(talk, agent("late"));
  function today() { return new Date().toISOString().slice(0, 10); }
  var asked = today();
  var first = await get("bea", talk);
  var days = [asked, today()];
  assert.equal(first.status, 200, first.body);
  assert.match(first.body, /^# Plan \\<for\\> Ada \/ \u00e9t\u00e9\n\nProject: demo\nExported: .* UTC\n\nThis file is not the whole record/);
  assert.equal(body(first), "### **ada** · " + AT + "\n\n> hello\n\n### **Claude Code** · agent · " + AT + "\n\n> late\n\n");
  assert.ok(first.body.indexOf(srv.people.ada.id) === -1, "no user id");
  assert.equal(first.headers["content-type"], "text/markdown; charset=utf-8");
  assert.equal(first.headers["cache-control"], "no-store");
  assert.equal(first.headers["x-content-type-options"], "nosniff");
  assert.ok(days.map(function (day) {
    return 'attachment; filename="Plan-for-Ada-_t_-' + day + ".md\"; filename*=UTF-8''Plan-for-Ada-%C3%A9t%C3%A9-" + day + ".md";
  }).indexOf(first.headers["content-disposition"]) !== -1, first.headers["content-disposition"]);

  assert.match(body(await get("bea", codex)), /^### \*\*Codex\*\* · agent · .*\n\n> working\n\n$/);
  assert.equal(body(await get("bea", empty)), "There are no messages in this conversation.\n");
  assert.equal(body(await get("bea", unnamed)), "This session has no stored record yet, so its messages could not be exported.\n");
  assert.equal(body(await get("bea", blank)), "There are no messages in this conversation.\n", "no record and nothing to say");
  assert.match(first.body, /thinking, plans put up for approval, the work of subagents, permission/);

  var exportLines = logged.filter(function (l) { return l.indexOf("[session-export]") === 0; });
  assert.match(exportLines[0], /^\[session-export\] exported project=demo session=\d+ user=bea time=\S+Z$/);

  // A note from one person to another is on the page of whoever opens the
  // session, so the file of a third person holds it too.
  var noted = session({ cliSessionId: "conversation-4" });
  var writer = await srv.connect("demo", "ada");
  writer.send({ type: "switch_session", id: noted.localId });
  writer.send({ type: "user_mention", targetUserId: srv.people.bea.id, text: "between us" });
  var reader = await srv.connect("demo", "cara");
  for (var tries = 0; tries < 100 && !noted.history.some(function (e) { return e.type === "user_mention"; }); tries++) await harness.settle(20);
  reader.send({ type: "switch_session", id: noted.localId });
  var replayed = await reader.waitFor(function (m) { return m.type === "user_mention"; });
  assert.equal(replayed.text, "between us", "sent to a third person by the replay");
  assert.match(body(await get("cara", noted)), /^### \*\*ada\*\* · to bea · .*\n\n> between us\n\n$/);

  // Lines longer than a piece of the reading: one is kept whole, one dropped.
  var words = "w\u00f6rd ".repeat(40000);
  var long = session({ cliSessionId: "conversation-5" },
    [{ type: "tool_result", id: "t", content: words }, agent(words), { type: "tool_result", id: "t", content: words }, person("after", { fromName: "ada" })]);
  assert.equal(body(await get("bea", long)), "### **Claude Code** \u00b7 agent \u00b7 " + AT + "\n\n> " + words + "\n\n### **ada** \u00b7 " + AT + "\n\n> after\n\n");

  // The ids of what was given back are kept with the session, not on the entry.
  var back = session({ cliSessionId: "conversation-6", givenBack: ["m1"] }, [person("never taken", { fromName: "ada", messageId: "m1" })]);
  assert.match(body(await get("bea", back)), /^### \*\*ada\*\* · not taken by the agent, given back · /);

  // A rewind takes its messages out of the record, so out of the file.
  var cut = session({ cliSessionId: "conversation-7" }, [person("kept", { fromName: "ada" }), { type: "message_uuid", uuid: "u1", messageType: "user" },
    agent("kept answer"), person("rewound", { fromName: "ada" }), { type: "message_uuid", uuid: "u2", messageType: "user" }, agent("rewound answer")]);
  writer.send({ type: "switch_session", id: cut.localId });
  writer.send({ type: "rewind_execute", uuid: "u2", mode: "chat" });
  var rewound = await writer.waitFor(function (m) { return /^rewind_(complete|error)$/.test(m.type); });
  assert.equal(rewound.type, "rewind_complete", rewound.text);
  assert.equal(body(await get("bea", cut)), "### **ada** · " + AT + "\n\n> kept\n\n### **Claude Code** · agent · " + AT + "\n\n> kept answer\n\n");

  // A lost entry says so in its place. A damaged one of a skipped kind does
  // not, nor does the last line of a running session, still being written.
  var torn = session({ cliSessionId: "conversation-8" }, [person("before", { fromName: "ada" })]);
  sm.flushSessionBuffer(torn);
  fs.appendFileSync(path.join(sm.sessionsDir, "conversation-8.jsonl"), '{"type":"delta","te\n{"type":"tool_result","co\n' +
    JSON.stringify(person("after", { fromName: "ada" })) + '\n{"type":"delta","te');
  var lost = "One entry of the record could not be read and is missing here.\n\n";
  var around = "### **ada** · " + AT + "\n\n> before\n\n" + lost + "### **ada** · " + AT + "\n\n> after\n\n";
  assert.equal(body(await get("bea", torn)), around + lost, "a line without an end, nothing running");
  torn.isProcessing = true;
  assert.equal(body(await get("bea", torn)), around, "the last line of a running session");

  // A title of a megabyte still names a file.
  var titled = session({ cliSessionId: "conversation-10", title: "a" + "-".repeat(1000000) + "a" });
  assert.equal((await get("bea", titled)).status, 200);

  // A last line without an end that can be read is written, unless it is still being written.
  var unended = session({ cliSessionId: "conversation-11" });
  fs.appendFileSync(path.join(sm.sessionsDir, "conversation-11.jsonl"), JSON.stringify(person("last", { fromName: "ada" })));
  assert.equal(body(await get("bea", unended)), "### **ada** \u00b7 " + AT + "\n\n> last\n\n");
  unended.isProcessing = true;
  assert.equal(body(await get("bea", unended)), "There are no messages in this conversation.\n");

  var missing = await get("bea", 99999, "conversation-1");
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.body), { error: "This session is not available." });
  async function refused(name, request) {
    var res = await request;
    assert.deepEqual([res.status, res.body], [missing.status, missing.body], name);
  }
  await refused("a number handed out anew: another conversation's id", get("bea", talk, "thread-1"));
  await refused("a number handed out anew: no id", get("bea", talk, ""));
  await refused("an id for a session that has none", get("bea", unnamed, "conversation-1"));
  sm.setSessionVisibility(talk.localId, "private");
  await refused("made private after the menu was opened", get("bea", talk));
  assert.equal((await get("ada", talk)).status, 200, "its owner still may");
  sm.deleteSessionQuiet(codex.localId);
  await refused("deleted", get("bea", codex));
  assert.ok(logged.every(function (l) { return l.indexOf("Plan") === -1; }), "no title in the log");

  // A client that goes away ends the reading.
  var line = JSON.stringify({ type: "delta", text: "x".repeat(1000) }) + "\n";
  var big = session({ cliSessionId: "conversation-3" });
  fs.appendFileSync(path.join(sm.sessionsDir, "conversation-3.jsonl"), line.repeat(20000));
  var whole = Math.ceil(line.length * 20000 / 65536);
  var left;
  var gone = new Promise(function (resolve) { left = resolve; });
  var req;
  var destroyed = false;
  fs.read = function (fd, buffer) {
    var args = arguments;
    reads++;
    // Held at the third piece until the client has left.
    if (reads === 3 && buffer.length === 65536) { destroyed = true; req.destroy(); gone.then(function () { read.apply(fs, args); }); return; }
    return read.apply(fs, args);
  };
  req = http.get({ host: "127.0.0.1", port: srv.port, headers: { Cookie: srv.cookies.ada },
    path: "/p/demo/api/session-export?session=" + big.localId + "&conversation=conversation-3" }, function (res) { res.resume(); });
  // Only the error of this test's own destroy is expected.
  req.on("error", function (e) { if (!destroyed) throw e; });
  await new Promise(function (resolve) { req.on("close", resolve); });
  await harness.settle(100);
  left();
  await harness.settle(300);
  assert.ok(reads >= 3 && reads <= 4, "read " + reads + " of " + whole + " pieces");
  // A record that became shorter breaks the answer off.
  var shorter = session({ cliSessionId: "conversation-9" });
  var shorterFile = path.join(sm.sessionsDir, "conversation-9.jsonl");
  fs.appendFileSync(shorterFile, line.repeat(2000));
  fs.read = function (fd, buffer) {
    if (buffer.length === 65536) fs.truncateSync(shorterFile, 100);
    return read.apply(fs, arguments);
  };
  var whole9 = await new Promise(function (resolve) {
    http.get({ host: "127.0.0.1", port: srv.port, headers: { Cookie: srv.cookies.ada },
      path: "/p/demo/api/session-export?session=" + shorter.localId + "&conversation=conversation-9" }, function (res) {
      res.on("error", function () {});
      res.on("close", function () { resolve(res.complete); });
      res.resume();
    }).on("error", function (e) { resolve("the request failed: " + e.message); });
  });
  assert.equal(whole9, false, "no part is saved as the whole");
  fs.read = read;

  // A person taken out of the project is sent away as for any session there.
  visibility = "private";
  listed.length = 0;
  var out = await get("bea", empty);
  var outMissing = await get("bea", 99999, "conversation-2");
  assert.deepEqual([out.status, out.headers.location, out.body], [outMissing.status, outMissing.headers.location, outMissing.body]);
  assert.equal(out.status, 302);
});

// Every entry kind the server records at a call site is either read by the
// export or named here as left out, so a new one is decided on. A kind built
// away from the call that records it is not seen by this search.
var LEFT_OUT = [
  "compacting", "context_overflow", "diagnostic", "error", "fast_mode_state", "info", "message_uuid", "plan_content",
  "process_conflict", "prompt_request", "prompt_suggestion", "rate_limit", "rewind_complete", "sdk_notification",
  "session_id", "slash_command_result", "subagent_activity", "subagent_done", "subagent_tool", "system_info",
  "task_progress", "task_started", "task_updated", "thinking_delta", "thinking_stop", "tool_executing", "tool_result",
];

test("every recorded kind is exported or left out by name", function () {
  var exported = require("../lib/session-export");
  var known = exported.KINDS.concat(exported.TURN_ENDS, LEFT_OUT);
  var call = /(?:sendAndRecord|recordHistoryEntry|appendToSessionFile)\(\s*[\w.]+,\s*(?:Object\.assign\()?\{\s*type:\s*"(\w+)"/g;
  var found = 0;
  var lib = path.join(__dirname, "..", "lib");
  fs.readdirSync(lib, { recursive: true }).forEach(function (name) {
    if (!name.endsWith(".js") || name.startsWith("public")) return;
    var source = fs.readFileSync(path.join(lib, name), "utf8");
    var m;
    while ((m = call.exec(source))) {
      found++;
      assert.ok(known.indexOf(m[1]) !== -1, name + " records " + m[1] + ": export it or name it as left out");
    }
  });
  assert.ok(found > 50, "the search found the calls");
});
