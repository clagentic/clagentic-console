// Conversations as Claude Code writes them, for the tests that list, import,
// rename, fork and copy them.

"use strict";

var childProcess = require("child_process");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");

var SDK = path.join(__dirname, "..", "..", "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");

// The folder name of a project, by the path the agent runs in.
function folderName(cwd) {
  var name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  var hash = 0;
  for (var i = 0; i < cwd.length; i++) hash = (hash << 5) - hash + cwd.charCodeAt(i) | 0;
  return name.slice(0, 200) + "-" + Math.abs(hash).toString(36);
}

function folderOf(home, cwd) {
  return path.join(home, ".claude", "projects", folderName(cwd));
}

// A file and the folders made for it, owned by `uid` when one is given.
function write(file, content, uid) {
  var made = [];
  for (var dir = path.dirname(file); !fs.existsSync(dir); dir = path.dirname(dir)) made.push(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (uid !== undefined && process.getuid() === 0) made.concat(file).forEach(function (p) { fs.chownSync(p, uid, uid); });
  return file;
}

function line(record) { return JSON.stringify(record) + "\n"; }

/**
 * One exchange under `id`, in the project's folder under `home`.
 * opts: { cwd, words, uid, folder, filler, extra }
 * Returns { file, userUuid, replyUuid }.
 */
function conversation(home, id, opts) {
  var userUuid = crypto.randomUUID();
  var replyUuid = crypto.randomUUID();
  var at = new Date().toISOString();
  var text = line({ type: "user", uuid: userUuid, parentUuid: null, sessionId: id, cwd: opts.cwd, timestamp: at, message: { role: "user", content: opts.words } }) +
    line({ type: "assistant", uuid: replyUuid, parentUuid: userUuid, sessionId: id, cwd: opts.cwd, timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "reply to " + opts.words + (opts.filler || "") }] } }) +
    (opts.extra || []).map(line).join("");
  var file = path.join(opts.folder || folderOf(home, opts.cwd), id + ".jsonl");
  write(file, text, opts.uid);
  return { file: file, userUuid: userUuid, replyUuid: replyUuid };
}

// A helper agent's transcript beside the conversation it belongs to.
function helperAgent(home, id, agentId, opts) {
  var uuid = crypto.randomUUID();
  write(path.join(folderOf(home, opts.cwd), id, "subagents", "agent-" + agentId + ".jsonl"),
    line({ type: "user", uuid: uuid, parentUuid: null, isSidechain: true, agentId: agentId, sessionId: id, cwd: opts.cwd, timestamp: new Date().toISOString(), message: { role: "user", content: opts.words } }),
    opts.uid);
}

// Whether Claude's own library, run with `home` for the project at `cwd`, finds
// the conversation.
function agentFinds(home, cwd, id) {
  var script = "import(" + JSON.stringify(SDK) + ").then(function (sdk) { return sdk.getSessionInfo(" + JSON.stringify(id) +
    ", { dir: " + JSON.stringify(cwd) + " }); }).then(function (info) { process.stdout.write(info ? 'yes' : 'no'); });";
  var env = { PATH: process.env.PATH, HOME: home };
  return childProcess.execFileSync(process.execPath, ["-e", script], { env: env, encoding: "utf8" }) === "yes";
}

module.exports = {
  folderName: folderName,
  folderOf: folderOf,
  write: write,
  conversation: conversation,
  helperAgent: helperAgent,
  agentFinds: agentFinds,
};
