# Codex Integration Guide

How Clagentic: Console integrates with the OpenAI Codex CLI via the `codex app-server` protocol. Read this before changing anything in `lib/yoke/adapters/codex.js` or `lib/yoke/codex-app-server.js`.

---

## Architecture Overview

```
Clagentic: Console session (vendor=codex)
    |
    v
YOKE Codex Adapter  (lib/yoke/adapters/codex.js)
    |
    v
CodexAppServer      (lib/yoke/codex-app-server.js)
    |  spawn codex app-server
    v  stdin/stdout JSON-RPC (bidirectional)
codex CLI binary    (the user's installed Codex, >= 0.148.0; lib/yoke/codex-binary.js)
    |
    +--> local MCP servers (from ~/.clay/mcp.json)
    +--> clay-tools MCP bridge  (lib/yoke/mcp-bridge-server.js)
           |  HTTP POST
           v
         Global MCP endpoint   (lib/server.js /api/mcp-bridge)
           |
           v
         Project MCP handler  (lib/project.js getMcpBridgeHandler)
           |
           +--> in-app servers (clay-debate, clay-browser, clay-email)
           +--> remote servers (extension-proxied via WS)
```

---

## Why app-server, Not `@openai/codex-sdk`

The SDK package (`@openai/codex-sdk`) runs `codex exec --experimental-json` and **closes stdin immediately** after writing the prompt:

```js
child.stdin.write(args.input);
child.stdin.end();  // <-- one-way pipe
```

This makes **interactive approval impossible**. Every approval request (command execution, file changes, MCP tool calls) is auto-cancelled because the CLI cannot receive a response on a closed stdin.

`codex app-server` is the proper protocol used by the VS Code extension. It uses JSON-RPC 2.0 over stdin/stdout, keeps stdin open, and supports bidirectional messaging.

Do not go back to the SDK exec mode. It is a one-shot pipe wrapper, not a real SDK.

---

## Key Files

| File | Purpose |
|------|---------|
| `lib/yoke/adapters/codex.js` | YOKE adapter. Init, createQuery, event flattening, approval routing, skill injection. |
| `lib/yoke/codex-app-server.js` | Child process manager. Spawn, stdin/stdout JSON-RPC, request ID tracking, pending callbacks. |
| `lib/yoke/codex-binary.js` | Finds the Codex the user installed (override, `PATH`, common locations) and validates its version. The console bundles none. |
| `lib/yoke/codex-version.js` | Reads and compares Codex versions; the supported floor. |
| `lib/yoke/codex-protocol.js` | What the running version accepts: the feature table, the turn trigger, the approval policy, the session config. |
| `lib/yoke/mcp-bridge-server.js` | Stdio MCP server spawned by Codex. Proxies tool list/call to Clagentic: Console via HTTP. |
| `lib/server.js` (`/api/mcp-bridge`) | Global HTTP endpoint. Aggregates MCP servers from all project contexts. |
| `lib/project.js` (`getMcpBridgeHandler`) | Builds per-project MCP tool list + call handler. |
| `lib/project-mcp.js` | Remote MCP proxy server builder (extension-bridged). |
| `lib/sdk-bridge.js` | YOKE-agnostic query orchestration. Handles abort post-loop, vendor routing. |
| `lib/sdk-message-processor.js` | Converts yokeType events to client-facing messages. |
| `lib/sessions.js` | Per-vendor state (slashCommands, capabilities, models). |

---

## Critical Patterns

### 1. Approval response format

App-server expects **structured responses**, not strings:

```js
// Command / file change approval
appServer.respond(msg.id, { decision: "accept" });   // or "decline"

// MCP elicitation (different struct!)
appServer.respond(msg.id, { action: "accept" });     // or "decline"
```

If you send `"accept"` as a plain string, the server logs:
```
failed to deserialize ...: invalid type: string "accept", expected struct
```
and treats it as rejection.

### 2. Config via `--config` CLI flags

App-server reads config from `--config key=value` flags, not env vars:

```js
args.push("--config", 'mcp_servers.clay-tools.command="/path/to/node"');
args.push("--config", 'mcp_servers.clay-tools.args=["script.js", "--flag"]');
```

See `serializeConfig()` in `codex-app-server.js`. Values must be valid TOML literals (strings quoted, arrays in brackets, etc). A key segment with anything but letters, digits, `_` and `-` (a project path under `projects.`) is quoted by `serializeConfig`; do not build such a flag by hand.

Which keys exist depends on the Codex version that is running; `codex-protocol.js` `sessionConfig()` is the one place that decides (`tools.update_plan.enabled`). A key sent to a Codex that predates it is a defect.

The console never sets project trust (`projects."<path>".trust_level`). An untrusted project supplies no project `AGENTS.md` on Codex 0.150.0 and later; the user trusts a project through Codex itself, as with the Codex CLI.

### 3. One bridge server per conversation

The app-server's own config does not name the bridge server. `codex.js` `withToolBridge` adds it to the `config` of `thread/start`, `thread/resume` and `thread/fork`, under the dotted key `mcp_servers.clay-tools`, with the session's bridge credential in its `env`. The key must stay dotted: a nested `mcp_servers` table in a conversation's config replaces the servers the process config names. Codex starts one process of a tool server per conversation, so each conversation reaches `/p/{slug}/api/mcp-bridge` as its own session. The console's port and TLS are given to the adapter when a project's adapters are made (`yoke.createAdapters`), so an app-server the adapter starts by itself gives the bridge the same address.

A resume of a conversation that is still loaded ignores the config, so a session keeps one credential for as long as the daemon runs. A fork given no config has no tools of the console, so a fork and a rewind name the credential too: a rewind that of the same session, a fork one reserved for the new session and bound to it when the fork is back.

### 4. Bridge tool list: always re-fetch

The extension may connect after the bridge server starts. If the bridge caches its first `tools/list` response, it misses remote MCP servers that came online later.

`mcp-bridge-server.js` `handleToolsList` calls `fetchTools()` every time. Do not cache.

### 5. Extension state resend on WS reconnect

`app-misc.js` caches the last `browser_tab_list` and `mcp_servers_available` messages from the extension. On WS reconnect (server restart, project switch), `flushPendingExtMessages()` resends them so the server takes this connection's browser and tool servers up again (`lib/project-browser.js`).

Do not remove this. Without it, server restart leaves MCP permanently broken until page reload.

### 6. Approval events go through `canUseTool`

All three approval types use the same `canUseTool` callback:

```js
// Command execution
canUseTool("Bash", { command }, {}).then(decision => {...});

// File change
canUseTool("Edit", { changes, path }, {}).then(decision => {...});

// MCP tool call
canUseTool("mcp__<server>__<tool>", params, {}).then(decision => {...});
```

The callback returns `{ behavior: "allow" | "deny", updatedInput }`. Use `isApproved(decision)` helper to check (not `decision === true`).

### 7. Abort flow

Every way a turn is stopped goes through `stopTurn` (`lib/session-end.js`): it asks the query (`requestStop()`) and fires the session's abort signal, which fires only once. The Stop button and the background tasks panel also set `session.taskStopRequested`.

A stopped turn that was asked for stays shown as running until it has ended:

1. `turn/interrupt` is sent as a request with `{ threadId, turnId }`; a turn whose id is not known yet is interrupted as soon as it is. Approvals the turn asks for, open ones included, are declined, its output is not shown, and `close()` leaves the stream open.
2. The stream ends when Codex answers the interrupt, the turn completes or fails, `turn/start` fails or the process exits.
3. On a refusal, or no answer within five seconds, the adapter takes the app-server out of use for new conversations. When no turn that nobody stopped is under way on it (a `!` command counts), it ends the process, which ends the turn. Otherwise the session says once that the turn may still be running, and another Stop asks again.
4. A conversation stays with the process that has it loaded for as long as that process lives, because Codex refuses to resume it on another one. Its turns go on there, which postpones the end; when the process ends, its query ends with it and its next message resumes the thread on a new process. A resume that arrives while the process is being ended waits for its exit. The same holds for a process retired because the Codex binary changed. A query under another environment or account does not run on it.
5. A message sent while the turn is stopping, or while the process is being ended, waits in `session.pendingMessages` and is sent afterwards. Ending or deleting the session drops it.

With no turn asked for, and at the shutdown of the adapter, the stream ends at once. A turn nobody stopped whose process exits ends with a line that says so.

`sdk-bridge.js` post-loop sends the interrupted message and the done event when `session.taskStopRequested` is set, or when Codex did not take the stop. `done` triggers `stopThinking()`, `finalizeAssistantBlock()`, etc on the client.

A fork of the thread is refused while a stop is not confirmed.

### 8. Event filter after abort

After `state.aborted = true`, only these are read:
- `turn/completed`
- `turn/failed`
- `serverRequest/resolved`
- `thread/status/changed`

### 9. Thread ID filtering

The app-server is shared across sessions, which may belong to different people. A query handles what names a thread (`params.threadId`, or `params.thread.id` on `thread/started`) only when it is the query's own thread; section 17 says how that holds before a new thread has an id.

### 10. Skills

Codex skills live in `.agents/skills` (the user's home and the project). Clagentic: Console also reads Claude skills from `.claude/skills` at both levels, and `sdk-skill-discovery.js` (`collectSkillDirs`) is the one place that knows all four locations.

At init, the adapter calls `skills/list` with `perCwdExtraUserRoots` pointing to the Claude skills directory. At turn start, if the user text contains `$<skill-name>`, the adapter injects an extra input item:

```js
input.push({ type: "skill", name: "skill-creator", path: "/absolute/path/SKILL.md" });
```

Without the input item, Codex sees `$skill-name` as plain text.

### 11. Vendor-specific slash commands

`sm.slashCommandsByVendor` stores per-vendor command lists. On session switch, `sessions.js` sends the right list for that session's vendor:

```js
_send({ type: "slash_commands", commands: _vendorCmds, vendor: _sessionVendor });
```

Do not go back to a single shared `sm.slashCommands`.

### 12. Sandbox and approval defaults

Stored in `lib/codex-defaults.js`. Do not scatter defaults across multiple files. Server is the single source of truth, clients receive them via `codex_config` message.

`danger-full-access` + `approval_policy: "never"` is a combination the user chose explicitly. Do not auto-upgrade to it from code. It completely disables the sandbox.

The approval default is `on-request`. `on-failure` is only an alias of it in current Codex releases, so it is never sent as a policy of its own (`normalizeApprovalPolicy`).

**Scope: the approval policy, the sandbox and web search belong to the session.** Each session holds its own `codexApproval`, `codexSandbox` and `codexWebSearch`, saved in the session's meta line and read back when the daemon restarts. `set_codex_approval`, `set_codex_sandbox` and `set_codex_websearch` change the session the client views and nothing else, and the answering `codex_config` goes to that session's clients only. There is no shared "current" value: `getCodexConfig(session, sm)` resolves what a query runs with and what a client is shown, and a connect or a session switch sends the viewed session's own values.

**Defaults and precedence.** A session's own value wins. Behind it sit the saved project default, then the saved server default, then `CODEX_DEFAULTS` (`on-request`, `workspace-write`, and for web search no value: nothing chosen, so Codex's own setting applies). Both defaults are set from Settings (the server page, admins only, and the project page) with `set_server_default_codex_*` and `set_project_default_codex_*`, and are stored in `daemon.json` (`defaultCodexApproval`, `defaultCodexSandbox`, `defaultCodexWebSearch`, on the server and on a project). Each Codex value (a session's, a default, and one read back from a meta line or `daemon.json`) must be one of the allowed approval, sandbox and web search values (`lib/codex-values.js`): a client value outside them is refused with an error and never stored, and a stored one is ignored. An empty value clears a default: the project page's "Inherit" choice returns a project to the server's default, and a cleared server default falls back to `CODEX_DEFAULTS`. In the web search pickers the first choice clears the value and is named after what then holds: the saved default, or "Codex's own setting" where none is saved. A server default does not replace the default of a project that has its own; a server default changed in one project is reloaded in every other project. A new session copies the defaults when it is created and keeps them. **A default change reaches new sessions only**: no running session, and none already saved, changes, and its next query still runs with the values it holds.

**When a change of the sandbox, approval policy or web search holds: from the next turn.** Codex keeps a thread loaded while its app-server lives, and a `thread/resume` of a loaded thread joins it as it is. So before a turn whose values differ from the ones the thread was last asked for, and at every resume of a thread the server already holds, the adapter asks `thread/read` whether a turn runs, calls `thread/unsubscribe` and then `thread/resume` (with `excludeTurns`) carrying the values. This is done between turns only, because letting a thread go while a turn runs loses the turn. A turn still running from an earlier query is waited for, and the session says so; a stop ends the wait. An unsubscribe that fails is logged and the resume follows. A thread this query started, on which neither a turn nor a `!` command has run, cannot be resumed: a new thread is started in its place, and a refusal before the first turn names no thread id.

The comparison is made right before `turn/start`, so a change made while a skill question is open holds for that turn. A running turn, a message steered into it and a process started earlier keep the rights they started with. The open query takes a change with `setAccess`; the tool policy `allow-all` asks for approval `never`.

**What Codex answers decides** (`lib/yoke/codex-access.js`). With a looser sandbox or approval policy than chosen, or a sandbox the console does not know, no turn runs: each message is answered with an error that names what Codex kept, and choosing that value, or a new session, lets one run. Tighter values, as an organisation's limits give, run. An answer without the values runs, and the log says once per app-server that they are not told.

### 13. Rewind is a fork

`thread/rollback` (`threadId`, `numTurns`) is gone from current Codex releases (removed in 0.156.0), and `thread/revert` (`threadId`, `beforeTurnId`), which replaces it, takes no expected-state argument: it replaces the thread's history with the prefix before one turn, and a turn another writer appended meanwhile goes with the rest. A Codex thread has more writers than the console can see (other projects, other environment fingerprints, other sessions, the Codex CLI that `codex resume` starts), so no lock the console holds makes an in-place revert safe. The console never calls `thread/revert` or `thread/rollback`.

A rewind is a fork. The session moves to a copy of its thread cut before the target and the source thread is never changed, so no turn is lost whoever else writes to it:

- Each Codex message records the turn it belongs to: the adapter puts the app-server's turn id on the `turn_start` and `result` events (`turnId`), the message processor keeps it on the `session.messageUUIDs` entry and the `message_uuid` history record, and every rebuild of the index from history keeps it. A cut is named by that id, never by counting turns. A message recorded before turn ids were kept cannot be cut at; the rewind is refused with a reason and nothing changes.
- `rewind_execute` finds the last turn before the target's own (`lib/thread-cut.js`) and calls `thread/fork` with `{threadId, lastTurnId}`. `lastTurnId` is inclusive (the named turn is kept, later turns are omitted) and may not be a turn still running. It exists on the app-server's `ThreadForkParams` from 0.143.0, below the 0.148.0 floor, so no version gate is needed. Read from the schema of codex 0.167.2 (`codex app-server generate-json-schema`).
- The local history is trimmed at the target, the session file is written under the fork's thread id and the old file is removed (`rekeySession` in `lib/sessions.js`), so a restart loads one session, on the new thread. The old thread stays in the Codex store, untouched; the console does not delete it.
- A rewind to the first message has no turn before it: the session's `cliSessionId` becomes null and the next query starts a new thread (`thread/start`), never a resume of the old one.
- The server refuses a rewind while a turn of the session runs (`isProcessing` or an open stream turn). It also ends one with nothing changed when a turn is open as the fork comes back, or the session recorded anything of a turn while the thread was being forked. A notice of the agent does not end a rewind: a warning or deprecation notice, recorded as a `diagnostic`, can arrive at any time and holds nothing of the conversation. When so much arrives meanwhile that the history in memory no longer reaches back to the start of the fork, what arrived cannot be looked at, and the rewind ends the same way.
- The fork carries the source thread's name (`thread/read`, then `thread/name/set`) when it has one; a failure to carry it is logged and the fork stands. The thread id changes: a `codex resume <id>` copied before the rewind resumes the pre-rewind thread. Two sessions on one thread that rewind end on two diverged threads, by design.
- The capability `rewind` is true; `rollback`, an in-place rewind, stays false (the ledger's general reason). `rollbackThread` stays declared and always rejects (`CODEX_ROLLBACK_UNAVAILABLE`), sending the server nothing. Which sessions rewind by forking is read from the resolved capabilities (`fork` without `fileCheckpointing`), not from which methods an adapter has.
- Fork at a message is cut the same way: `thread/fork` through the target's turn (inclusive), and the copied history runs to the end of that turn, so the forked thread holds what the copy shows. A fork at a user message therefore includes the reply of its turn.

### 14. Turn provenance

`turn/start` takes `turnTrigger` (Codex 0.151.0 and later). Codex counts a turn as automated only for the exact value `automation_heartbeat_scheduled`. Typed turns omit the field. Do not invent other values: they are treated as a user turn.

### 15. Session list, info, rename, archive and delete

Read from the app-server schema of codex 0.167.2 (`codex app-server generate-json-schema`). Each call runs on the server of the environment the caller states (`runtimeEnv`, as for a fork), and rejects when the server could not do it.

- `listSessions` pages `thread/list` for the project directory (`cwd`) until `nextCursor` is null, 100 threads a page and at most 20 pages (the cut is logged). `sourceKinds` is `cli`, `vscode`, `exec` and `appServer`: `appServer` is the kind of the threads the console's own app-server starts, and the default (interactive sources only) would leave them out. Each thread is mapped to the row every agent lists: `sessionId`, `summary` (name, else preview), `firstPrompt` (preview), `customTitle` (the name, when there is one), `createdAt` and `lastModified` (the app-server counts seconds; the row is milliseconds) and `gitBranch`. Archived threads are not listed (`archived` defaults to false).
- `getSessionInfo` is `thread/read` with `includeTurns: false`, mapped to the same row. A JSON-RPC refusal (no such thread) is `null`; a call that got no answer (a timeout, a dead process) rejects.
- `renameSession` is `thread/name/set`. It is the one helper the fork's carried name uses. The console's first-line title is never sent (capability `provisionalTitleSync` is false); only the operator's rename is.
- `archiveSession` / `unarchiveSession` / `deleteSession` are `thread/archive`, `thread/unarchive` and `thread/delete` with `{ threadId }`. The console runs them before it changes its own state and reports a refusal. Delete is opt-in per deletion; the thread is kept by default.
- There is no thread pin in the schema (no method, no field on `Thread`), so there is no pin capability.
- `sessionImport` is false: the console lists a thread it did not start but has no reader of a Codex thread's history, so such a row is shown disabled with a reason.

### 16. One app-server per account under OS user isolation

In os-users mode each mapped Linux account gets its own app-server, started through `os-users.asUser` with that account's uid, gid, supplementary groups, HOME and minimal environment, and keyed by the account so it is never shared. A caller that names no account is refused (`CODEX_OS_USER_REQUIRED`); never start an app-server as the daemon's account in that mode.

### 17. Web search, usage limits and warnings

Read from the app-server schema of codex 0.167.2 (`codex app-server generate-json-schema`). The mapping is in `lib/yoke/adapters/codex-events.js`.

**What Codex is told about web search.** `thread/start` and `thread/resume` carry `config.web_search` (there is no field of its own, and `turn/start` has none), beside the bridge server in the same `config`. `disabled` is always sent. `cached` and `live` are sent only when somebody chose them and `config/read` for the session's folder tells nothing tighter; when that look fails, or tells a value the console does not know, nothing is sent. With nothing chosen nothing is sent. An organisation's limit holds whatever is sent.

**Web search items.** A `webSearch` item is a tool card that completes. Its input follows `action.type`: the query (`search`), the page URL (`openPage`), or the pattern and URL (`findInPage`). The query may be named only on `item/completed`, so the input is sent again when it changes. Of `results` only the count is shown.

**Usage limits.** `account/rateLimits/read` (`excludeResetCreditDetails: true`) runs once per app-server, after it is ready, and no session waits for it. The server keeps the latest snapshot, updated by `account/rateLimits/updated`, and each session is shown it once when it starts listening (windows whose reset has passed are left out); a refusal (an API-key account) shows nothing. Updates then follow the same `rate_limit` path. A limit notice alone is never `rejected`: a reached window is `allowed_warning`.

**Auto-continue.** It follows the turn the limit stopped. A turn that fails with `TurnError.codexErrorInfo` `usageLimitExceeded` (on `turn/completed` with status `failed`, on `turn/failed`, or on the final `error` before it) emits one `rejected` event for the reached window that resets last, then the failure. With no reached window and reset known, only the failure is shown. `rateLimitExceeded` is not the usage limit and is a plain failure.

**Warnings and errors.** `warning`, `guardianWarning`, `configWarning`, `deprecationNotice` and `error` with `willRetry: true` go to the Diagnostics panel (`source: codex`). A `configWarning` shows `summary` and `details`, never the file path. `error` with `willRetry: false` is not shown on its own: the failed turn that follows shows it once, as the chat error that ends the turn. Warnings sent before any session is listening are kept and shown at each session's first turn.

**Routing.** `account/rateLimits/updated`, `configWarning`, `deprecationNotice` and `warning` without a `threadId` go to every session of the app-server. A notification with a `threadId`, and every server request, goes only to its own thread. A query acts on nothing that names a thread until it knows the thread is its own: a resume knows it from the start, and a new thread's query holds every notification and server request that names one (at most 200 notifications a thread; requests are always kept) until `thread/start` answers, then handles its own in order and drops the rest.

---

## Common Gotchas

**"user cancelled MCP tool call"** 
Response was a string instead of `{ action: "accept" }` object. See pattern 1.

**MCP servers not showing after server restart**
Extension state cache was not resent. See pattern 5.

**Tool call timeout after 30s**
What a connection reported should go when it closes: `handleDisconnection` in `lib/project.js` drops it from `lib/project-browser.js`.

**Codex sees stale tool list**
Bridge server is caching. Always re-fetch (pattern 4).

**Slash commands from wrong vendor**
You reintroduced a shared `sm.slashCommands`. Use `slashCommandsByVendor`.

**Abort leaves typing indicator**
`session.taskStopRequested` is undefined. The `type: "stop"` handler must set it (see `lib/project-sessions.js`).

**`--config` shows up but value is wrong**
Value is not valid TOML. Strings need quotes, arrays need brackets. See `toTomlValue()` in `codex-app-server.js`.

---

## Testing Checklist

When changing Codex adapter code:

- [ ] Text response streams in real time (`item/agentMessage/delta`)
- [ ] Thinking indicator shows and clears
- [ ] Bash command with `approval: on-request` shows approval UI, responds correctly to Sure/Always/No
- [ ] File change outside workspace shows approval UI
- [ ] MCP tool (filesystem) with `approval: on-request` shows approval UI, executes after approval
- [ ] Rewind to a middle message moves the session to a forked thread (new `codex resume` id), the earlier thread still holds every turn, and the next message continues from the cut; rewind to the first message starts a new thread; rewind is refused while a turn runs; fork at a message copies the thread through that message's turn
- [ ] A scheduled or loop turn is recorded by Codex with the automation trigger; a typed one is not
- [ ] The model picker lists the installed Codex's models
- [ ] With Codex absent, or below 0.148.0, the picker shows it disabled with the reason
- [ ] Multi-turn conversation works (2nd message sends to same thread)
- [ ] Session resume works after server restart
- [ ] Switching between Codex and Claude sessions shows correct slash commands for each
- [ ] `$<skill-name>` references inject skill input items
- [ ] Stop button during generation: typing clears, "interrupted" message appears, send button restored
- [ ] Server restart does not break MCP (extension state resends)
- [ ] Second project using Codex routes through global `/api/mcp-bridge` (not per-slug)

---

## Reference Docs

Official Codex docs are copied to `docs/guides/codex-reference/`:

- `llms.txt` - short index
- `llms-full.txt` - full protocol reference, including:
  - App-server protocol (section "Codex App Server")
  - Approval flows (command execution, file change, MCP, requestUserInput)
  - Skills protocol (`skills/list`, `$<skill-name>` input)
  - Configuration reference (`approval_policy`, `sandbox_mode`, MCP servers)

Search these when you need to know the exact JSON-RPC method names, params, or response shapes.

---

## When Things Get Weird

1. Check server console for `[yoke/codex]`, `[codex-app-server]`, `[mcp-bridge-http]` logs.
2. Check browser console for `[mcp]` tool call logs.
3. Check `docs/guides/codex-reference/llms-full.txt` for protocol details.
4. Check extension service worker console (`chrome://extensions` -> Clay -> Service Worker).
5. If the extension seems stuck, reload it in `chrome://extensions`. The content script auto-reconnect should handle most cases but not extension ID changes.

---

## Files You Should Not Casually Change

- `lib/yoke/codex-app-server.js` - JSON-RPC transport. Changes here affect every adapter operation.
- `lib/yoke/mcp-bridge-server.js` - Running as a child process of Codex. Changes only take effect on new app-server spawn.
- `lib/server.js` `/api/mcp-bridge` endpoint - Used by all Codex instances. Do not add per-project state here.
- `lib/codex-defaults.js` - Single source of truth. Do not duplicate defaults elsewhere.
