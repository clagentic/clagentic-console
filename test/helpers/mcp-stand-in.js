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

module.exports = { writeConfig: writeConfig, standInCodex: standInCodex };
