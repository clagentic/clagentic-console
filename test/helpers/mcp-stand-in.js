"use strict";
// Stand-ins for the MCP servers of mcp.json: one small program that answers the
// handshake and lists one tool, and the mcp.json that names it.

var fs = require("fs");
var path = require("path");

var PROGRAM = [
  "var fs = require('fs');",
  "if (process.argv[3]) fs.appendFileSync(process.argv[3], process.argv[2] + '\\n');",
  "require('readline').createInterface({ input: process.stdin }).on('line', function (line) {",
  "  var m = JSON.parse(line);",
  "  if (m.id === undefined) return;",
  "  var result = m.method === 'tools/list'",
  "    ? { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] }",
  "    : {};",
  "  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: result }));",
  "});",
].join("\n");

// Writes mcp.json, with one server per name, into the console's data folder.
// Returns the file each started server appends its name to.
function writeConfig(names) {
  var dir = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "console");
  fs.mkdirSync(dir, { recursive: true });
  var program = path.join(dir, "stand-in.js");
  var started = path.join(dir, "stand-ins-started");
  fs.writeFileSync(program, PROGRAM);
  var servers = {};
  names.forEach(function (name) {
    servers[name] = { command: process.execPath, args: [program, name, started], env: { STAND_IN_KEY: "key-of-" + name } };
  });
  fs.writeFileSync(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  return started;
}

// A codex the lookup finds, so the console offers Codex. Nothing runs it: the
// app-server is stood in for.
function standInCodex() {
  var binary = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "codex");
  fs.writeFileSync(binary, "#!/bin/sh\necho 'codex-cli 0.162.1'\n", { mode: 0o755 });
  process.env.CLAGENTIC_CONSOLE_CODEX_PATH = binary;
}

// A claude for a host without one, so that Claude is offered and is the default
// agent, which makes the console's own tools. The program is only there to be
// found: what a warmup asks of Claude's adapter is answered here, so a warmup
// starts no claude. The rest of the adapter is the real one. The sign-in check
// is not stood in for: it runs `claude auth status` by name, so it reaches an
// installed claude where PATH has one. Call before the server is loaded.
function standInClaude() {
  var binary = path.join(process.env.CLAGENTIC_CONSOLE_HOME, "claude");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.CLAUDE_CODE_PATH = binary;
  var claude = require("../../lib/yoke/adapters/claude");
  var create = claude.createClaudeAdapter;
  claude.createClaudeAdapter = function (opts) {
    var adapter = create(opts);
    adapter.init = function () { return Promise.resolve({ models: [], skills: [], slashCommands: [], capabilities: {} }); };
    adapter.supportedModels = function () { return Promise.resolve([]); };
    return adapter;
  };
}

module.exports = { writeConfig: writeConfig, standInCodex: standInCodex, standInClaude: standInClaude };
