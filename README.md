<p align="center">
  <img src="media/logo/console-lockup-256.png" alt="Clagentic: Console" width="260" />
</p>

<h4 align="center">A shared workspace for humans and AI agents.</h4>

<p align="center">
  <a href="https://clagentic.ai"><img src="https://img.shields.io/badge/-clagentic.ai-00CFFF?style=flat&logoColor=white" alt="clagentic.ai" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-FSL--1.1--MIT-blue?style=flat" alt="License: FSL-1.1-MIT" /></a>
  <a href="https://github.com/clagentic/clagentic-console/actions/workflows/pr-checks.yml"><img src="https://github.com/clagentic/clagentic-console/actions/workflows/pr-checks.yml/badge.svg?branch=main" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-20.19%2B%20%7C%2022.12%2B-339933?style=flat&logo=node.js&logoColor=white" alt="Node.js 20.19+ or 22.12+" />
  <a href="https://www.npmjs.com/package/@clagentic/console"><img src="https://img.shields.io/npm/v/@clagentic/console?style=flat&label=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@clagentic/console"><img src="https://img.shields.io/npm/dw/@clagentic/console?style=flat&label=downloads" alt="npm downloads" /></a>
  <a href="https://ko-fi.com/clagentic"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=flat&logo=ko-fi&logoColor=white&label=support" alt="Support on Ko-fi" /></a>
</p>

Clagentic: Console is a self-hosted team workspace where human developers and named AI agents share the same interface. Multiple users connect to a single daemon, each with their own account and project access. Agents are first-class participants — not background processes you poll, but named entities with their own conversation history, context window, and session state, visible to the whole team. Every project, every session, every tool approval lives on your machine and stays there.

## Agents are first-class users

Agents do not need a browser. From a shell, or from inside a console session, an agent can:

- **Open sessions:** `clagentic-console open-session --to reviewer@my-project --prompt "Review the open change."`
- **Message sessions:** `clagentic-console send-input --to builder@my-project --prompt "The build passed."` The input is pushed into the session, which is resumed first if it was reaped.
- **Reply:** `clagentic-console send-input --reply --prompt "Done."` answers whoever last messaged the calling session.
- **List sessions:** `clagentic-console list-sessions --state live` shows each session's state and any prompts it is waiting on.
- **List what a session sent:** `clagentic-console list-outbound --session 4f1c9d2e-7a3b-4c55-9e0a-1b2c3d4e5f60 --since 2h` shows the calls that session (named by its vendor session id, from `list-sessions`) made with `send-input` and `open-session`: target, prompt, time and initiator. The daemon keeps them for 30 days by default (`outboundRetentionDays` in `daemon.json`; `0` stops recording and deletes existing entries). Prompt text goes to the daemon's OS user for every session that runs as it; a session that runs as another OS user (os-users mode) is listed without its text, because that text is never stored. See the [agent guide](docs/guides/AGENT-GUIDE.md#list-outbound).
- **Schedule input:** `clagentic-console schedule-input create --session 12 --project my-project --every 30m --count 4 --prompt "Check the build."` sends text into a session later, once or on a repeat that always has an end. People do the same from the clock button next to the message box.

Every injected message records who sent it, and an agent's message is never recorded as a human's. See the [agents guide](docs/guides/AGENT-GUIDE.md) for every verb and flag.

## Install

```bash
npm install -g @clagentic/console
```

Then start the daemon:

```bash
clagentic-console
```

Or try without installing:

```bash
npx @clagentic/console
```

**Requirements:** Node.js 20.19 or later of the 20 line, or 22.12 or later, which the install checks, keeping the version installed before on an older one. Authenticated Claude Code CLI, Codex CLI, or both. Codex is not bundled: install it yourself (`npm install -g @openai/codex`, version 0.148.0 or newer). The console runs the one it finds from `CLAGENTIC_CONSOLE_CODEX_PATH` (an absolute path), then `codex` on `PATH`, then the usual install locations, and shows the path and version in the agent picker.

### Postinstall / systemd

Where no systemd is running (a plain container, for one), the install succeeds without a service unit and says so; start the console with `clagentic-console`.

On Linux, a global npm install runs a postinstall script that registers and enables a `clagentic-console.service` systemd unit. The script never restarts an already-running daemon — active sessions are not interrupted. Self-updates triggered from inside the app skip the restart entirely and let systemd's `Restart=always` handle the handoff after graceful shutdown.

The install never reads or writes your Claude Code settings. To let agents run `list-sessions`, `send-input` and `open-session` without permission prompts, add the suggested rules to `permissions.allow` in your own Claude Code settings; see [Suggested allow rules](docs/guides/AGENT-GUIDE.md#suggested-allow-rules), which also carries the migration note for the 1.10.x installer (#468) that used to add the `list-sessions` rule.

To skip the postinstall script:

```bash
npm install -g @clagentic/console --ignore-scripts
```

### Optional: install the restart skill for Claude Code

The package ships a Claude Code skill, `restart-clagentic-console`, that drives `clagentic-console --restart --json`, reads its exit code and checks `clagentic-console --process-build-status`. Installing it is off by default and writes nothing into your Claude config until you turn it on.

When on, a global install or update (the in-app update included) links `~/.claude/skills/restart-clagentic-console/SKILL.md` to the file in the installed package, like `ln -sf`: a regular file or stale link at that path is replaced, and a rerun changes nothing. Your home is resolved when the install runs.

Turn it on with either setting:

- `"installClaudeSkill": true` in `~/.clagentic/console/daemon.json` (persists across updates), or
- `CLAGENTIC_CONSOLE_INSTALL_SKILL=1` in the environment of the install.

Turn it off by removing the setting. The link stays until you delete it (`rm ~/.claude/skills/restart-clagentic-console/SKILL.md`); a later install no longer touches it.

### Updating while commands are running

Whoever runs 1.12.0 updates in the terminal and not with its Update button, which on a slow machine can stop halfway and leave neither version. If that has happened, these lines bring the console back. Your sessions and settings lie elsewhere and are not touched.

```
rm -rf "$(npm root -g)/@clagentic/".console-????????
npm install -g @clagentic/console@latest
clagentic-console --restart
```

If the last line says that no daemon is running, start the console as you always do.

The in-app update and the startup update install the new build beside the current one and swap it in, so `clagentic-console` stays on `PATH` the whole time and a command run during the update keeps working. A plain `npm install -g @clagentic/console` run by hand is npm's own install: npm removes the old command before it links the new one, so a `clagentic-console` call made in those few seconds can exit 127 (command not found). If a script or hook calls `clagentic-console`, retry on exit 127, or update from inside the app.

## What it does

- **Real team accounts.** Every team member gets their own login. Multiple users connect to the same Console daemon simultaneously — each with their own session history, project access, and tool approval flow. No shared credentials, no per-user installs.

- **Agents as first-class participants.** Named agents defined in `.claude/agents/` or `~/.claude/agents/` are not background scripts — they're full participants. Each runs in its own session with its own conversation history, context window, and state. Team members can favorite agents, DM them directly, and see which agents are active. Type `@` in the session input to launch one by name.

- **Team panel.** A dedicated Team surface lists every human user and named agent connected to the Console. Direct-message any participant, see who's online, and manage the agent roster — all from the same sidebar that shows your projects.

- **Vendor-agnostic via YOKE.** The YOKE adapter layer treats Claude Code (Claude Agent SDK), ChatGPT Codex (codex app-server JSON-RPC), and future local models as interchangeable backends. Switch vendors per session; sessions remember their choice. YOKE also cross-injects instruction files — `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `COPILOT.md`, `.github/copilot-instructions.md` — so project context reaches whichever model is running.

- **Multi-project dashboard.** Every repo registered with the daemon in one sidebar. Jump between projects, run sessions in parallel, see live status at a glance.

- **Context injection.** Pin running terminals, live browser tabs, and sticky notes as active context sources. Their content flows into every message automatically: terminal output as a delta since your last message, browser tabs as full snapshots. No manual copy-paste. No extra prompting.

- **Loop automation.** Write a `PROMPT.md`, start a loop. Clagentic: Console runs the prompt, evaluates the result, and retries until done or capped. Schedule loops with standard cron syntax to run unattended.

- **External triggers.** Drop a JSON file into `~/.clagentic/console/external-triggers/` to spawn a new AI session or inject a message into an existing one. Use this to wire agents into scripts, CI pipelines, or other AI processes — no API, no polling, just a file drop.

- **Mobile PWA + push notifications.** Installable on iOS and Android. Approve tool calls from your phone. Push fires on approval requests, errors, and task completion.

- **OS-level isolation (Linux).** On Linux, opt in: each user maps to a real system account, file ACLs via `setfacl`, processes spawn under the correct UID/GID.

- **MCP servers.** Built-in ask-user and browser servers. User-configured MCPs via `~/.clagentic/mcp.json`. Works in both Claude and Codex sessions.

- **Themes.** Dark, Light, or Follow system, from User Settings, Appearance (on a phone, the More sheet). Drop your own theme file into `~/.clagentic/console/themes/` to add a custom theme to the same choice; see [Themes](docs/guides/THEMES.md).

- **Your data, your machine.** Sessions are JSONL, settings are JSON, knowledge is Markdown. No cloud relay, no proprietary database.

- **Clagentic: Lite (optional).** If [Clagentic: Lite](https://clagentic.ai/tools) is installed, project settings surface per-project enrollment controls and system settings add a global auto-enroll toggle. In OS-level mode it runs as the account of the project's owner, and a shared project is enrolled only when its owner or an administrator asks. Console detects it passively — nothing changes if it isn't present.

## Getting Started

On first run you'll be asked for a port and prompted to create your admin account. Open the URL from any device on your network — team members can log in with their own accounts from their own machines.

Enable multi-user mode in System Settings to activate OS-level isolation (Linux) and the team-management panel. Additional accounts are created from the admin UI or CLI; each user gets independent session history and project access.

For remote access, use a tunnel — Tailscale, Cloudflare Tunnel, or your existing VPN.

## After an upgrade: the move into console/

The console keeps its data in `~/.clagentic/console/`. Older versions kept it in `~/.clagentic/` itself. The first start of a newer version copies the old data into `console/`, file by file. The copy changes nothing in the old place; the one exception is the old `external-triggers/` folder, which is replaced by a link to the new one once everything in it is under `console/`. A link of your own that leads out of the old place keeps leading to the same target. Other products share `~/.clagentic/`, so not everything there belongs to the console.

The messages go to the daemon log and to the terminal of a start by hand:

- **"could not copy"** names each file that did not make it. The console's own files are tried again at the next start; a file of another program is named once. Keep the old files.
- **"differ from the one under console/"** means both places hold the file with different content. The one under `console/` is kept. Compare them before you remove anything.
- **"an earlier upgrade left files"** appears on a home that an earlier version copied. The console looks for this once, at its first start after the upgrade. That copy skipped every folder that already existed under `console/`, so session files could stay behind while its message said the old files could be cleaned up. Nothing is copied for you, because you may have deleted a file since. To bring the files over, stop the console (`clagentic-console --shutdown`) and run the command the message prints. It never replaces a file under `console/`. The message stops when the files are under `console/` or gone from the old place.
- **"still lead into the old place"** names links under `console/` that lead to the console's own files in the old place, as an earlier version's copy could leave them. They stop working when the old files are removed, so no start says the old files can be cleaned up while such a link exists. The console changes no link itself. When the file a link leads to is under `console/` too, the message prints a command that sets the link anew; stop the console before you run it. A link that leads to the old link of its own path is led to where that old link leads. A link is named only, without a command, on Windows, when its file is missing under `console/`, and while the way to that file goes through another link that still leads into the old place. A link is named until it no longer leads into the old place, or the old place no longer has it. A home that was copied or searched before the console looked for these links is searched for them once, at the next start of the daemon.
- **"external-triggers is left as it is"** means a file of the old trigger folder is not under `console/`. Triggers are brought over once each, and not at all when the console has already handled or expired one with the same id. No printed command copies a trigger.

Remove the console's old files only when a start reports nothing left behind and you have checked your sessions. Keep `console/` and the folders of other programs.

## CLI Options

```bash
npx @clagentic/console              # Default (port 2633)
npx @clagentic/console -p 8080      # Specify port
npx @clagentic/console --yes        # Skip prompts, use defaults
npx @clagentic/console -y --pin 123456
npx @clagentic/console --add .      # Add current directory to running daemon
npx @clagentic/console --remove .   # Remove project
npx @clagentic/console --list       # List registered projects
npx @clagentic/console --shutdown   # Stop daemon
```

Also available as `clagentic-console` if installed globally.

## Architecture

Clagentic: Console is a self-hosted daemon. It drives Claude Code via the Claude Agent SDK and Codex via the `codex app-server` JSON-RPC protocol through a vendor-agnostic adapter layer (YOKE), and serves a multi-user web workspace over HTTP/WS. Sessions and settings live as plain JSONL/JSON/Markdown on disk.

```mermaid
graph LR
    subgraph Clients
      B1["Browser"]
      B2["Browser (multi-user)"]
      Phone["Phone PWA + Push"]
    end

    subgraph Daemon["Clagentic: Console Daemon (your machine)"]
      Auth["Auth + RBAC"]
      Server["HTTP / WS Server"]
      Project["Project Context"]
      YOKE["YOKE Adapter Layer"]
      MCP["Built-in MCP servers\nask-user / browser"]
      Push["Push (VAPID)"]
    end

    subgraph Vendors["Agent runtimes"]
      Claude["Claude Agent SDK"]
      Codex["codex app-server\n(JSON-RPC stdio)"]
    end

    B1 <-->|WS| Server
    B2 <-->|WS| Server
    Phone <-->|WS + push| Server
    Server --> Auth
    Server --> Project
    Project --> YOKE
    Project --> MCP
    Project --> Push
    YOKE --> Claude
    YOKE --> Codex
    Push -.-> Phone
```

For architecture details, sequence diagrams, and key design decisions, see [docs/guides/architecture.md](docs/guides/architecture.md).

## Security

For what each mode protects, who can read what, and the sign-on paths, see [Security architecture and mode matrix](docs/guides/security-architecture.md).

These are implementation-level properties, not configuration options — they apply to every installation.

- **Token TTL.** Multi-user auth tokens expire after 30 days (`TOKEN_TTL_MS`). Tokens issued before TTL support was added are migrated on first use to a fresh 30-day window, avoiding forced logouts on upgrade.

- **Atomic writes, mode 0o600.** All config and state files (`users.json`, `auth-tokens.json`, and similar) are written via rename-after-write: data goes to a `.tmp.<pid>` path, then `rename()` atomically replaces the target. After rename, `chmod 0o600` is applied. Concurrent writes to the same file are serialized in call order.

- **Append-only audit log.** Privileged actions — user creation, lockouts, token revocation, multi-user enable/disable — are written as newline-delimited JSON to `~/.clagentic/console/audit.log` (mode 0o600, opened with `O_APPEND`).

- **Progressive lockout.** Failed login attempts trigger escalating per-username backoff: 1s, 5s, 30s, 5 min. Reaching the threshold locks the username (matched without regard to letter case) with no timeout. An admin unlocks it from the admin user list, which is recorded in the audit log; the admin recovery reset also clears the admin's lockout, and the lockout, held in memory, ends when the daemon restarts. Per-IP rate limiting runs in parallel, and wrong setup or invite codes count toward it.

- **OS-level isolation (Linux, multi-user mode).** Each app user maps to a real system account. File ACLs are set via `setfacl`; processes spawn under the correct UID/GID.

## Testing

The test suite covers 12 areas across 26 test files:

- **Boot / smoke** — daemon startup, config bootstrap, guard checks
- **Security gates** — auth token TTL, lockout thresholds, PIN rate limiting, audit log entries
- **WebSocket permission gates** — per-user RBAC enforcement on WS message types
- **Session lifecycle** — session open, resume, shutdown, and reaper behavior
- **External triggers** — v1 and v2 trigger processing, file archival, restart survival
- **Scheduler** — cron parsing, loop execution, run accounting
- **Store atomicity** — concurrent write serialization, atomic rename, 0o600 mode
- **XSS escaping** — output sanitization for user-controlled strings rendered in HTML
- **YOKE robustness** — vendor adapter error handling and fallback paths
- **SDK bridge** — slot counter, message processor, slash command enrichment, workflow and skill discovery, worker shutdown
- **Replay** — session replay correctness
- **ESM import check** — verifies the package is importable as an ES module

Run the suite: `npm test`

### Local install for manual testing (developers only)

> **Warning:** This is a manual, developer-only convenience. Do not call it from CI, automated scripts, systemd units, or any other tooling. It is not a release or deploy mechanism.

To install the current working-tree build globally and test it as a real end-user install would behave:

```bash
npm run install:local-test
```

This runs `npm pack` (which respects the `files` list in `package.json`, so you get exactly what would ship to npm), installs the resulting tarball globally, and removes the tarball. The tarball is installed into a staging prefix and swapped into the global prefix with renames, so `clagentic-console` stays on `PATH` during the install. The result is the same files and links as `npm install -g @clagentic/console` — no symlinks, no `node_modules` shortcuts.

The dev install is never a symlink: no `npm link`, no `ln -s`, no `npm install -g` of a working-tree path. `npm run install:local-test`, run from a checkout at `origin/main`, is the dev install. The daemon refuses to start (exit 78) when the install path is a symlink, and the install replaces a symlink at that path with a real directory.

When done testing, uninstall with:

```bash
npm uninstall -g @clagentic/console
```

## FAQ

**"Is this a Claude Code wrapper?"**
No. Clagentic: Console drives Claude Code through the Claude Agent SDK and Codex through the Codex app-server protocol. It adds multi-session orchestration, named agent sessions, scheduled agents, multi-user support, built-in MCP servers, context injection, external triggers, and a full browser UI on top.

**"What are named agents?"**
Agents defined in your Claude Code config (`.claude/agents/` or `~/.claude/agents/`) are first-class team participants. Type `@` in the session input to see every installed agent and launch one directly — its own conversation history, context window, and session state. Team members can favorite agents and DM them from the Team panel alongside human users.

Named agents are **currently Claude Code only.** The Codex adapter has no equivalent API for per-session agent identity injection. When you're in a Codex session, the agent entry point is hidden. Partial Codex parity (system-prompt prepend) is planned.

**"How does context injection work?"**
Open the Context panel in the session input area. Pin a running terminal, a browser tab (requires the Clagentic: Console Chrome extension), or a sticky note. From that point on, every message you send automatically includes the latest content from those sources — terminal output as a delta since the last message, browser tabs as a full page snapshot. The injection happens before your message reaches the model; you don't need to mention the sources in your prompt.

**"What's the external trigger system?"**
Drop a JSON file into `~/.clagentic/console/external-triggers/`. The daemon picks it up within seconds. A v1 trigger spawns a new session with an `initialPrompt`. A v2 trigger can either spawn a session or inject a message into an existing session by `sessionId`. The file is archived to `processed/` on success. Unprocessed files survive daemon restarts. Use this to wire Claude into scripts, CI pipelines, cron jobs, or other AI processes.

**"What instruction files does it read?"**
YOKE scans the project directory for `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `COPILOT.md`, and `.github/copilot-instructions.md`. Each vendor reads some of these natively — Claude reads `CLAUDE.md`, Codex reads `AGENTS.md`. Files the active vendor doesn't read natively are merged and injected as additional context, so your project instructions reach the model regardless of which vendor is running.

**"Is feature parity between Claude Code and Codex complete?"**
Not yet. Named agents are the main gap — the Claude Agent SDK exposes agent identity injection directly; Codex does not. Claude Code has been the primary development target. Codex support covers sessions, tool approvals, model selection, MCP servers, loop, and most UI surfaces. Features that depend on Claude Agent SDK internals have no Codex equivalent today.

**"Can I run Claude Code and Codex in the same workspace?"**
Yes. Pick a vendor when you open a session. Switch per session — sessions remember their vendor.

**"Does my code leave my machine?"**
Only as model API calls — the same as using the CLI directly. Sessions, settings, and knowledge all stay on disk.

**"Does my existing CLAUDE.md / AGENTS.md work?"**
Yes. Native instruction files are loaded per vendor and merged automatically. Non-native files are cross-injected by YOKE.

**"Can I continue a CLI session in the browser?"**
Yes. CLI sessions appear in the sidebar and can be picked up in the CLI.

**"Can I use it on my phone?"**
Yes. Install as a PWA on iOS or Android. Push notifications for approvals, errors, and task completion.

**"Does it work with MCP servers?"**
Yes. User-configured MCPs from `~/.clagentic/console/mcp.json` plus built-in ask-user and browser servers work in both Claude and Codex sessions.

**"Multi-user support?"**
Yes — it is a core design goal, not an add-on. Real accounts, independent session history, and a Team panel that shows every human user and agent connected to the Console. On Linux, enable OS-level isolation: each user maps to a real Linux account, file ACLs via `setfacl`, processes spawn under the correct UID/GID.

**"Does it integrate with Clagentic: Lite?"**
Yes, optionally. [Clagentic: Lite](https://clagentic.ai/tools) adds agentic gates, session memory, and audit trails to any repo. If Lite is installed (`~/.clagentic/lite/`), Console detects it automatically and shows an enrollment panel in each project's settings. Enable auto-enroll in system settings to wire up every project on add. Lite is never required — Console works normally without it.

## Support

If Clagentic: Console is useful to you: [ko-fi.com/clagentic](https://ko-fi.com/clagentic)

## Credits

Forked from [Clay](https://github.com/chadbyte/clay) by Chad, used under the MIT License.

## Disclaimer

Not affiliated with Anthropic or OpenAI. Claude is a trademark of Anthropic. Codex is a trademark of OpenAI. Provided "as is" without warranty. Users are responsible for complying with their AI provider's terms of service.

## License

[FSL-1.1-MIT](LICENSE) — Functional Source License 1.1, with MIT as the Change License.

Free for personal, internal-business, evaluation, research, and non-commercial use.
Not free for offering this tool (or a substantial fork) as a competing commercial product.
Each release auto-converts to MIT on its second anniversary.

Code from releases before this change remains available under MIT ([LICENSES/MIT-legacy.txt](LICENSES/MIT-legacy.txt)).
