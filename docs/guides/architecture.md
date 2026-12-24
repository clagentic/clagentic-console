# Architecture

Clagentic:Console is not a CLI wrapper. It is a self-hosted daemon that drives **Claude Code** (via the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)) and **Codex** (via the `codex app-server` JSON-RPC protocol) through a vendor-agnostic adapter layer (**YOKE**), and serves a multi-user web workspace over HTTP/WS.

Everything runs on your machine. Sessions and settings live as plain JSONL/Markdown on disk. No cloud relay, no proprietary database.

## System Overview

```mermaid
graph LR
    subgraph Clients
      B1["Browser<br/>User A"]
      B2["Browser<br/>User B"]
      Phone["Phone PWA<br/>+ Push"]
    end

    subgraph Daemon["Clagentic:Console Daemon (your machine)"]
      Auth["Auth + RBAC<br/>users / users-auth /<br/>users-permissions"]
      WS["HTTP / WS Server<br/>server.js + server-*.js"]
      Project["Project Context<br/>project.js + project-*.js"]
      YOKE["YOKE Adapter Layer<br/>lib/yoke"]
      MCP["Built-in MCP servers<br/>ask-user, browser"]
      Push["Push Service<br/>VAPID / web-push"]
    end

    subgraph Vendors["Agent runtimes"]
      Claude["Claude Agent SDK<br/>in-process or worker"]
      Codex["codex app-server<br/>JSON-RPC stdio"]
    end

    B1 <-->|WS| WS
    B2 <-->|WS| WS
    Phone <-->|WS + push| WS
    WS --> Auth
    WS --> Project
    Project --> YOKE
    Project --> MCP
    Project --> Push
    YOKE --> Claude
    YOKE --> Codex
    Push -.->|web-push| Phone
```

## CLI ↔ Daemon

Clagentic:Console decouples the CLI from the long-running server. The CLI starts (or attaches to) a detached daemon over a Unix domain socket.

```mermaid
graph TB
    CLI1["npx @clagentic/console<br/>(Terminal 1)"]
    CLI2["npx @clagentic/console --add ."]
    IPC["Unix socket<br/>~/.clagentic/console/daemon.sock"]
    Daemon["Daemon Process<br/>lib/daemon.js"]
    HTTP["HTTP / WS<br/>:2633"]
    P1["Project A"]
    P2["Project B (worktree)"]
    Sessions1["~/.clagentic/sessions/&lt;cwd&gt;/*.jsonl"]
    Sessions2["~/.clagentic/sessions/&lt;cwd&gt;/*.jsonl"]

    CLI1 <-->|IPC JSON-lines| IPC
    CLI2 <-->|IPC JSON-lines| IPC
    IPC <--> Daemon
    Daemon --- HTTP
    HTTP -->|/p/project-a/| P1
    HTTP -->|/p/project-a--branch/| P2
    P1 --- Sessions1
    P2 --- Sessions2
```

The daemon is spawned with `detached: true` and survives CLI exit. Multiple CLI instances share one daemon. IPC commands include `add_project`, `remove_project`, `set_keep_awake`, `shutdown`, `get_status`, `get_activity_diagnostics`, `get_usage`, `open_session`, `send_session_input`, `end_session`, `list_sessions`, `schedule_input_create`, `schedule_input_list`, `schedule_input_delete`.

### Supervised start: `clagentic-console daemon`

Under systemd the daemon is not detached. `clagentic-console daemon` (`bin/cli.js`) runs `lib/daemon.js` in the foreground, in the same process, so the PID systemd tracks (`Type=simple`) is the daemon. It refuses to start from an `npm link` install (an unscoped `clagentic-console` symlink beside the scoped global install, or a symlink at the scoped install path itself, or a scoped install reached through a symlink) and exits 78 (EX_CONFIG), which the unit lists in `RestartPreventExitStatus`. The dev install is never a symlink (no `npm link`, no `ln -s`, no `npm install -g` of a working-tree path); `npm run install:local-test` run from a checkout at `origin/main` is the dev install, and its atomic swap replaces a symlink at the install path with a real directory without touching the link's target.

#### Release directories: an install does not change what a running daemon serves

An install replaces the package directory the daemon started from, and Node and the server read files lazily. So a production start does not run from the installed package: `lib/release-dir.js` first copies it (`package.json`, `node_modules`, `lib/`, `bin/` and whatever package.json `files` lists) to `<console dir>/releases/<build-id>/`, where the build id is the sha from `lib/build-sha.json` plus a hash of `lib/` and `bin/`, so a same-sha rebuild with different files gets its own directory. The copy is made under a temporary name, checked against the installed tree's hash, marked complete (`.release-complete`) and renamed into place; a directory without the marker is never run from, and one for the same build is reused. Every later `require` and static-file read then resolves inside a tree no install touches. The daemon is started from the copy by `bin/cli.js daemon` and by the CLI's own starts (`lib/cli/daemon-launch.js`; the dev watcher runs the working tree and is the exception). The copy is taken by the starting process, so it holds for `npm install -g`, `install:local-test` and the daemon's self-update alike (`installGlobalAtomically` is unchanged).

The switch is a restart: the new process copies the package installed then. An unsupervised self-restart starts through the installed `bin/cli.js daemon` for the same reason. At each start, releases older than the running one and the one before it are removed (last start order), and temporary copies left by a start that died. When the releases directory cannot be written the daemon starts from the installed package as before and logs one line saying installs will affect it until restart; it is never refused a start.

The link-trap check and `CLAGENTIC_CONSOLE_HOME` resolution run in `bin/cli.js` against the installed package, before the copy. The daemon learns the installed package from `CLAGENTIC_CONSOLE_INSTALLED_ROOT` (set by the CLI, cleared when it starts from the package directly): it reads its loaded build from its own copy and the installed build from there, so `get_build_status` reports loaded and installed truthfully (`stale` while they differ, `adopted` after a restart). Because the process no longer maps files an install unlinks, `staleInodes` stays false across installs when running from a release directory; it remains in the response for the direct-start case.

`scripts/postinstall.js` installs the unit only for a global install (`npm_config_global` / `npm_config_location=global`); a local `npm ci` or `npm install` in a checkout does nothing to the host. It fills the shipped template `deploy/clagentic-console.service` with the absolute path of the global bin (`ExecStart=<prefix>/bin/clagentic-console daemon`) and removes the old hand-placed `/usr/local/bin/clagentic-daemon.sh` only if it is byte-for-byte the known legacy wrapper.

### Host identifiers

Everything console puts on a host is scoped to the product (see `CLAUDE.md` and the clagentic CLI Naming Standard): `CLAGENTIC_CONSOLE_*` env vars (the un-scoped names are read through `lib/env-compat.js` for one release, with a warning), `~/.clagentic/console/` data (including `recent-projects.json`, copied once from the old home-directory dotfile), the `clagentic-console-daemon` Windows pipe, and the `clagentic-console-offline-v<version>` service-worker cache.

New projects go to the directory chosen by `lib/projects-dir.js`: `projectsDir` from `daemon.json` if set; else `~/clagentic-console-projects` if it exists; else a legacy directory (`~/clagentic-projects`, `~/clay-projects`) used in place; else `~/clagentic-console-projects`. In os-users mode: `/var/lib/clagentic-console/projects` if it exists, else a legacy `/var/clagentic/projects` used in place, else the former. Registered project paths, worktrees and session history are absolute-path keyed, so a project directory is never moved, renamed, copied or symlinked.

### Session activity: one flag, one place that sets it per turn

Whether a session is running a turn is the wire field `isProcessing`
(`mapSessionForClient`, `lib/sessions.js`). Every surface reads that one
value: the pickers, sidebar, mobile sheets and home hub through
`sessionActivity` in `lib/public/modules/activity-state.js`, and the
build-update confirm card through `collectInterruptions`
(`lib/build-update-offer.js`). The flag is the registry's derived value
(`lib/session-activity.js`) at turn boundaries: the SDK `result` handler first
releases every token of the turn that is not a tracked background agent
(`releaseTurnActivity`, `lib/sdk-message-processor.js`), so a tool call that
never received its `tool_result` cannot hold an idle session "running" until
the next query. A surface must not derive liveness from anything else.

**Waiting on a prompt.** A session blocked on an operator prompt (a
permission, `ask_user`, plan or elicitation prompt) is not "running a turn"
and not idle. The daemon derives one four-valued activity per session in
`lib/session-liveness.js`, from three facts: a runtime is attached
(`lib/sender-ref.js` `isLive`), a turn is running (`isProcessing`), and the
operator prompts pending in the prompt registry (`lib/pending-prompts.js`,
the same data `list-sessions` serves as `pendingPrompts`):

| Activity | When |
|---|---|
| `reaped` | no runtime attached |
| `waiting` | a runtime is attached and at least one operator prompt is pending (outranks a running turn) |
| `running` | a runtime is attached, a turn is running, nothing pending |
| `idle` | a runtime is attached, nothing running, nothing pending |

Every surface reads that one function. The confirm card
(`collectInterruptions`) labels a session `running a turn`, `waiting on a
prompt` or `idle` and adds `#waiting` to the confirmation keys; the session
list carries `waiting` beside `isProcessing` (`mapSessionForClient`, the
project status in `lib/project.js`, the hub's recent sessions), and
`activity-state.js` turns it into the `waiting` tone and class (a dashed ring
on each dot family; it outranks `alert`, because a blocked session is the one
to act on). The transcript footer ignores it: it shows whether a turn is
running. `list-sessions` projects the activity onto its three `state` values,
with `waiting` and `running` both `live`. A prompt opening or settling
re-broadcasts the session list (coalesced to one per tick) so the indicator
follows it.

Why a blocked session once read idle: `isProcessing` is set to true only by
the input paths (a typed or injected message, a plan answer, a loop start) and cleared at the
turn's `result`. A turn the CLI starts itself, with no such input, never sets
it, so a permission prompt raised there left the flag false while the turn
waited on the operator. A pending operator prompt is owned by the turn or
query that opened it and is cancelled when that turn ends (`endTurn`) or the
query ends (`endQuery`); only a prompt raised by a tracked background agent
survives its parent's query. A prompt on a session with no runtime is
therefore the only orphaned shape: nothing awaits it, so the session is
`reaped`, and the prompt still shows in `pendingPrompts`.

### Agent-readable diagnostics over IPC

Some server-side diagnostic probes (e.g. the activity-source divergence
counter that sizes the `session.isProcessing` vs. registry-derived-active
redesign) are recorded server-side but were historically only reachable
through a live WebSocket client (`process_stats`) — unreachable by a
read-only crew agent holding only `Bash`+`Read`, no browser, no WS client,
no devtools.

The daemon.sock IPC channel above is already reachable by such an agent (it
is a plain Unix socket, no browser or WS client required), and is gated by
filesystem permissions rather than any per-command auth check: `daemon.sock`
is made closed to group and others by its own mode (`lib/ipc.js`), whatever the
umask, so only the daemon's own OS user can connect at all. A read-only diagnostics
command added to this channel inherits that gate for free — it does not
copy the auth gap `process_stats`'s WS handler has (`lib/project-sessions-daemon.js`,
tracked separately), since it is a different transport with its own,
stricter gate.

**The exact command a Bash-only agent runs** to read the activity-divergence
probe from a running daemon:

```
clagentic-console --activity-diagnostics
```

This prints JSON to stdout:

```json
{
  "activeLiveCount": 0,
  "activityDivergenceCount": 0,
  "activityDivergenceRecentSamples": [],
  "activityDelivery": []
}
```

`activityDelivery` is the activity feed's per-item delivery readout (`lib/activity-feed/readout.js`, recorded by the fanout only after a message went out; empty with no feed installed). One entry per item the store holds, plus any item dropped since with its record kept: `id`, `held`, `source`, `kind`, `state`, `audience` (the audience kind), `users` (per user key `{deliveries, withdrawals}`, one delivery per connection sent a snapshot or an upsert; a user never sent the item is not listed) and `checkedNotSent` (connections checked for the item and not sent it). It holds ids, counts and user keys only, never a title, detail or meta, and at most the store's item cap (200) of entries in all, held items first, then the records of dropped items.

Samples carry no session-identifying field (`ts`, `rawIsProcessing`,
`derivedIsActive`, `hasQueryInstance` only) — the same shape
`process_stats` already carries, unchanged by adding this second retrieval
path. See `lib/sdk-bridge.js`'s `buildActivityDiagnosticsResponse()` (the
shared, unit-tested function both retrieval paths can call) and
`lib/daemon.js`'s `get_activity_diagnostics` IPC case.

### Account usage: `clagentic-console --usage`

`lib/usage-store.js` keeps the last rate-limit event per `(vendor, bucket)` in daemon memory (bucket = the adapter's `rateLimitType`, verbatim). `lib/sdk-message-processor.js` records every `rate_limit` event; `--usage` reads it over the `get_usage` IPC command and prints JSON: per vendor and bucket `utilization` (null when the event carried none, never 0), `utilizationObservedAt`, `utilizationConfirmed`, `lastKnownUtilization`, `lastKnownObservedAt`, `lastKnownPreReset`, `lastKnownStale`, `lastKnownAgeSeconds`, `resetsAt`, `status`, `observedAt`, `confirmedAt`, `ageSeconds`, `source` and `state` (`fresh`, `stale`, `expired`, `unknown`), plus `staleReason` on a stale bucket. `observedAt` is the last rate-limit event for the bucket (the value last changed); `confirmedAt` is the last evidence the value still holds, and `ageSeconds` and `state` come from the newer of the two. A reset signal (a changed `resetsAt`, or, with the same `resetsAt`, a status that drops in severity `allowed` < `allowed_warning` < `rejected`; an unknown status never counts) ends the window: an event with no utilization then reports `utilization` null, and the previous value moves to `lastKnownUtilization` with its time in `lastKnownObservedAt` and `lastKnownPreReset: true`, until an event carries a utilization. Within a window the value carries over as before, but only while it is current: at read time, a utilization that is not `utilizationConfirmed` and whose `utilizationObservedAt` is older than the stale horizon (the same `CLAGENTIC_CONSOLE_USAGE_STALE_SECONDS` as the bucket `state`) is reported as `utilization` null, with the value in `lastKnownUtilization`, its time in `lastKnownObservedAt`, `lastKnownStale: true` and `lastKnownAgeSeconds` (its age in seconds). This is separate from `lastKnownPreReset`, which marks a value from before a reset; the two are never both set. A confirmed value, or one inside the horizon, stays current while its window is open; once `resetsAt` is at or before now the value belongs to a closed window and is reported as `utilization` null with `lastKnownUtilization`, `lastKnownObservedAt` and `lastKnownPreReset: true` (confirmed or not, ahead of the stale rule, `lastKnownStale` false), and a bucket with no `resetsAt` is never treated as closed. The rule is applied on read and the stored record is not rewritten, so a record persisted earlier is corrected too; it never produces a 0. Bucket `state` is still computed from the newer of `observedAt` and `confirmedAt`. `five_hour` and `seven_day` are always listed for each registered vendor, `unknown` until seen.  The Claude CLI emits a rate-limit event only when its rate-limit info changes (the embedded comparison covers status, window and per-window utilization rounded to 1%), so a steady value goes silent while sessions keep running. The `result` handler therefore confirms: on each Claude `result`, if the session's current CLI process (its `queryInstance`) has already emitted an event, `confirmedAt` is set for the one bucket that process last reported (`usageStore.confirm`; the CLI reports only the binding bucket, and another bucket becoming binding is itself a change that emits). A session that has not emitted, or whose process was replaced, confirms nothing; `lib/sdk-bridge.js` clears a session's entry when its query ends (`usageStore.endProcess`). Because the change test includes utilization, a confirmation also confirms it (to 1%), shown as `utilizationConfirmed: true` when the latest event carried the value; otherwise `false`, and `utilizationObservedAt` is its age. Each vendor also carries `freshness`: `lastEventAt`, `lastConfirmedAt`, `activeSessions` (live sessions whose current process has emitted) and `reason`: `event`, `confirmed_by_result`, `no_active_session` (stale, and no live session that can confirm), or `no_event_since_start` (nothing seen since daemon start; a persisted load does not count). Only Claude confirms by result; for other vendors silence proves nothing. An event with no `rateLimitType` is dropped with a log line. Because the CLI reports a low utilization in no event, a second source feeds the same store: at the end of a successful Claude turn, `lib/plan-usage-reader.js` asks the query handle for plan usage (`handle.readPlanUsage`, an adapter capability that is off the YOKE interface lists; the OS-user worker handle has none) at most once per 5 minutes per daemon process. The Claude adapter implements it with the SDK's experimental `get_usage` control request (`Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })`, no model turn), the only place that names the method. `rate_limits.five_hour` and `rate_limits.seven_day` are recorded as `utilization / 100` with `resets_at` as `resetsAt`, `utilizationObservedAt` the read time and `source` `claude-sdk:get_usage`; the reading carries no status, so it keeps the status the last event reported for the same window. A missing, renamed or throwing method, `rate_limits_available` false, or a malformed reply records nothing and surfaces nothing, leaving the `rate_limit_event` path as it is; the newer observation wins. A reading whose `resets_at` is already past is a closed window like any other record. Stale after 30 minutes by default; override with `CLAGENTIC_CONSOLE_USAGE_STALE_SECONDS`. The store is persisted to `usage-store.json` in the console home (`CONFIG_DIR`, honoring `CLAGENTIC_CONSOLE_HOME`), written atomically (tmp file + rename) at most once per 5 seconds (a confirmation marks the store dirty through the same throttle) and flushed on graceful shutdown, and loaded at daemon start before `get_usage` is served. Freshness is still computed at read time, so a reloaded record reads `stale` or `expired`, never `fresh`. `confirmedAt` is persisted with each record; a file written before it existed loads it as null. Malformed records are dropped; an unparseable or wrong-shape file is moved to `usage-store.json.corrupt` and the store starts empty, with a log line. A missing file starts empty quietly.

### Vendor CLI updates: `clagentic-console vendor-updates`

Claude Code updates itself through a component of its interactive UI. The console runs the CLI headless through the SDK, so that updater never starts. `lib/yoke/vendor-cli-update.js` does what a native install would: it reads the user's own auto-update setting and, when it allows, runs the vendor's non-interactive updater, `<resolved claude binary> update`, with no shell and a timeout.

- **What is read** (the account's own files and environment; the console never changes them), in the order the Claude Code CLI decides: `DISABLE_UPDATES` or `DISABLE_AUTOUPDATER` set to a truthy value (`1`, `true`, `yes`, `on`), or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set to anything non-empty, in the environment or in the `env` block of `settings.json`, means off. `autoUpdates: false` in `.claude.json` means off, unless `installMethod` is `native` and `autoUpdatesProtectedForNative` is `true`. Anything else is on. `settings.json` is in `$CLAUDE_CONFIG_DIR` when that is set to an absolute path, else in `~/.claude`; `.claude.json` is in `$CLAUDE_CONFIG_DIR` when set, else in the home. The channel (`autoUpdatesChannel`) is left to `claude update`.
- **When it runs:** shortly after the daemon starts, then every 6 hours (`CLAGENTIC_CONSOLE_VENDOR_UPDATE_INTERVAL_MS`, at least 60000), one run at a time. It never runs while any session is running a turn or waiting on an operator prompt (`anyTurnActive`, `lib/build-update-offer.js`); a due update waits, is retried every 30 seconds, and runs at the first idle point. No running Claude process is killed or signalled. Queries that are already running keep the build they started with; the next query spawns the resolved path, which the vendor updater replaced in place.
- **Where the record is:** every run writes a line to the daemon log (`[vendor-update] ...`) and appends a JSON line to `vendor-updates.jsonl` in the console home (`~/.clagentic/console/`) with `time`, `vendor`, `oldVersion`, `newVersion`, `outcome` (`updated`, `current`, `failed`, `skipped`, or `unknown` when the update ran but the old or new version could not be read, in which case `reason` names which read failed and why), `reason` and `trigger`. `clagentic-console vendor-updates` prints the versions in use, whether updates are on and why not, pending state and the latest 20 records as JSON. The agent picker's tooltip shows the same version and on/off line.
- **Codex:** the app-server has no updater, so only the version in use is shown. No pending update is reported and none is applied.
- **Turn it off:** use the vendor's own setting, for example `DISABLE_AUTOUPDATER` in the `env` block of `~/.claude/settings.json`.
- **Accounts:** without per-user OS isolation the daemon's own account is the only one. With it (`osUsers`), every mapped account has its own updater (`lib/vendor-update-service.js`): its decision is read from that account's home, `claude --version` and `claude update` run as that account through `asUser` (`lib/os-users.js`), one run at a time per account, and only while that account's sessions (by session owner) are idle. Each record carries `account` (`null` for the daemon's own), and each identity is shown the state of its own account only. `clagentic-console vendor-updates` lists every account.
- **No lock:** the update does not hold the idle check and refuses no turn. A turn that starts while an update runs spawns whichever build the vendor's path points to at that moment.

### Opening sessions and sending input from outside the browser

Any caller (an operator script, an agent, a person at a shell) can open a session or direct input into one, whatever its kind: a vanilla Claude or Codex session or one running a named agent. This is injection into a human-to-LLM console session, not agent-to-agent messaging. There is one implementation, `lib/session-input.js`, behind two transports:

- **The CLI** (`open-session`, `send-input`, `end-session`, `answer-prompt`, `list-sessions`; `list-outbound` reads the ledger below), over the daemon IPC socket (`open_session`, `send_session_input`, `end_session`, `answer_prompt`, `list_sessions` and `list_outbound` cases in `lib/daemon.js`). The verbs, flags, exit codes and examples are documented in [AGENT-GUIDE.md](./AGENT-GUIDE.md), which is canonical for usage; this section describes the internals behind them and defers to the guide where the two could differ.
- **The file drop** (`lib/project-external-trigger.js`, `external-triggers/` in the console config directory) for writers without the CLI. v1 and v2 files keep their shape; v2 with `sessionId` is send-input, anything else is open-session, and `vendor`, `agentName`, `sessionVisibility`, `initiator`, `from` and `fromSession` are optional fields. The outcome is written into the file's record in `processed/` under `result`.

**Open.** `open-session` (and a send-input or file-drop that opens a session) creates the session with `createSession(..., { activate: false })`, the same option `resumeSession` takes. The session is created, saved and added to the session list every client receives, and no connected client's view changes: no `session_switched`, no history replay, and neither any client's active session nor the project's `activeSessionId` moves. A browser's own new session, fork and plan-accept still switch the tab that asked, and only that tab.

**Loops.** A loop never moves a tab that did not ask for it. The wizard's crafting sessions switch only the tab that completed the wizard, once. The runner's iteration and judge sessions switch only the tab that sent `loop_start`, and only while that tab is still connected; the starter is held in memory and never persisted. A loop started by a cron, a schedule, a rerun or a resume after a restart has no starter and its sessions are created with `activate: false`. Progress still reaches every client through the loop panel broadcasts and the session list.

**A loop's person.** A loop belongs to the person who started it, ran it again, switched it on, converted it, or saved or changed it or its schedule through the console; a new name or colour and a pause change nothing. Moving a schedule to another project makes it the mover's, because its files are read from the folder of the project it is in. The person is recorded in the loop's state and its registry record (`personId`) and survives a restart. In os-users mode the loop's git calls and sessions run as that person, its sessions (those that write its files included) are private to them, so that administrators do not see them either, a person is told when a loop becomes theirs, and only they can queue a message into the running loop. A loop without a recorded person, or whose person or account is gone, does not run: it says so in the loop's error, a schedule also as the result of that run and where schedules are listed. Starting it or saving its schedule makes it that person's. A run that was refused does not count towards a schedule that ends after a number of runs, or towards its runs of a day. A loop runs one at a time in a project: a new loop is refused while another runs, the form staying open with what was typed. A new loop gets a folder of its own. A new run starts without the handoffs of an earlier run of the loop; a resumed run keeps its own. A queued run goes by its record as it is when its turn comes, and does not happen once the schedule is removed. A schedule for one date that has run is armed again only by a new date or time; that also holds for one whose run was refused, which is due again only with a new date or time.

**Who may send what about a loop.** Every message `lib/project-loop.js` handles needs the permission for scheduled tasks, except the two lists of the hub (`hub_schedules_list`, `hub_recent_sessions_list`). The handlers are one table and `handleLoopMessage` is the only way to them, so a new one needs the permission too; `schedule_move` is handled elsewhere and asks for itself. Then whose loop it is (`overLoop` in `lib/rights.js`): removing and renaming a loop or schedule, cancelling a draft and deleting a loop's group are for the loop's person, the project's owner and an administrator, and a loop without a person, or whose person is gone, is left to the last two. A group without a record is taken as that of the one owner of all its sessions. Stopping a running loop and pausing a schedule are for everybody with the permission, and the loop says who did it (`stoppedBy`, `pausedBy`). Deleting a group deletes only the sessions the asker may delete as with `delete_session`; the others stay, the asker is told how many and why, and the record stays with them. So the loop's own person without the permission to delete sessions cannot delete the group of their loop; they can still pause or remove its schedule, and the message says so where there is one. A record also keeps who made it and who took it over and when (`madeBy`, `takenBy`, `takenAt`, names only), which the lists show, and the page asks before an action that makes somebody else's loop the reader's. The text of a queued message of a running loop goes to those who may read the loop's current session and to who wrote it, everybody else gets the number; it is removed by who wrote it, the loop's person, the project's owner or an administrator.

**A loop's text.** In os-users mode a loop runs the text its person took on. The registry record carries, beside `personId`, a fingerprint of `PROMPT.md`, `JUDGE.md` and `LOOP.json` together (`textPrint`, a missing file differing from an empty one), set by the console only and not sent to clients. For any start the files are read once (`lib/loop-files.js`, which reads regular files only and never waits; a file that cannot be read has no text and differs from a missing one), the fingerprint is made of those bytes and the run uses them from memory.

- **Unattended starts** (a schedule, a queued run) happen only when the files are the ones on the record. Otherwise nothing starts: the loop's error, the result of that run and the list say that the files have changed since the person took them on. The run does not count towards the schedule's end.
- **What asks.** Starting a loop, running it again, saving its files or settings, changing or switching on its schedule, making a schedule for it and turning it into a task go through when the files are the ones this person last took on, or the ones the question has just shown them, all three as text. The preview takes nothing on, so a loop whose files an agent wrote is asked about once at its first start. Otherwise nothing is written, changed or started: the page shows the files, says why it asks, and on a yes sends the request again. A save binds the text that results from it. Files the console writes from what a person typed in the new-loop form are that person's at once; a loop with a file an agent wrote is bound at its start.
- **What does not ask.** Pausing or removing a schedule, a new name and a new colour leave the person and the text as they are.
- **A schedule's colour.** A schedule holds a hex colour (`#` and 3, 4, 6 or 8 hex digits) or none. The registry applies this when a record is made, changed or loaded, and the page where it shows one (`lib/schedule-color.js` and its page copy).
- **Moving a schedule** to another project makes it the mover's without a fingerprint, so it runs once they have taken its text on.
- **A run in progress** is complete in itself. Its text is kept in the loop's saved state, in the console's data folder, readable by the console's account only, and is removed when the run ends. After a restart it goes on with its own person, text, settings and queued messages. A saved run without its text is not resumed and says why.
- **Schedules from an earlier version** have no fingerprint. They do not run until their person takes the text on once, and the list says so from the first start.
- A file edited in an editor, or changed by the loop's own agent, therefore makes the next scheduled run wait until the person has taken the text on.

Without os-users mode nothing is compared, asked or kept, and a restart reads the files as they are.

**A loop's files and accounts.** In os-users mode every operation on a loop's folder and files runs in a process of a person's Linux account, with its groups (`lib/loop-files.js`, through `asUser()`): making the folder, reading, writing, renaming and removing. Where a person asks, it is that person; where nobody asks (a schedule, a queued run, the look at a start of the console, the wait for files an agent writes), it is the loop's person. Without a person or a usable account nothing in the folder is touched, and the person who asked, or the loop's entry in the list, is told why.

- One process serves one request, with a time limit and a size limit; a process that fails or is ended is an error with a reason, never the same as a missing file. Paths and texts reach it on its standard input.
- A start, a schedule, a queued run, a save and a yes to the question read the bytes and compare those. Only what is shown (the list, the status of a loop being prepared, what a page gets when it connects) keeps the result of the last read and reads again when the stat values of the files change.
- The console does not watch the folder; while a loop is being prepared it looks on a timer. The look at a start goes by the registry's records, so a folder without a record is not taken up.
- A loop's files are the files in its folder: a link in place of `PROMPT.md`, `JUDGE.md` or `LOOP.json` is not followed. The loop does not run and says that the file is a link; a copy of the file in the link's place solves it, and so does saving that file through the console. Without os-users mode links are followed.
- Files are written under a new name and renamed into place. A write or a removal the account may not do says which file or folder it is. Files an earlier version made as the console's own account are read as far as the person may read them; where they may not change or remove them, an administrator can hand the folder over. The console never changes an owner here.
- Making or saving a loop needs an account that may write in the project's `.claude` folder.
- The contents of a loop's files are sent only to the connection that asked for them.

**Send.** The input becomes the session's next turn. A session with a running query takes it into that query (`delivered`). A session whose runtime has ended (the idle reaper, a daemon restart) is resumed on its own vendor and agent, from the stored meta record, by the same resume the browser's `resume_session` uses (`lib/session-resume.js`), and the input starts its next turn (`resumed-and-delivered`). A resume for injected input does not move any connected client off the session it is viewing. `--session` takes the console session id (`consoleSessionId` in an open result) or the vendor-assigned id. Only the console's own session store is asked about a session that is not in memory: an id it does not hold is `not-found`, and the file moves to `processed/` with that result and is never retried. Sessions started outside the console (a vendor CLI run by hand) are not addressable. A store record that cannot be read, or whose history has any blank, malformed or non-object line (the error names the session and the line; each line must parse to a JSON object, and the single newline ending the file is the only blank allowed) is an `error` instead, and the session is not resumed. A session id is checked against the safe-id allowlist (`lib/session-id.js`: letters, digits, `_` and `-`) before it reaches any file path, on the browser's `resume_session` and on injected input alike, and every path built from an id is checked to stay inside its directory. An unsafe id (`../x`, an absolute path) is `refused` on injected input and an error on the browser path; it is never read as absent.

**A conversation the agent does not have.** When Claude answers a resume with "No conversation found" for the id that was resumed (`lib/yoke/adapters/claude-missing-conversation.js` recognises it and names it `conversationMissing`), `lib/session-lost-conversation.js` decides what follows. A session whose stored history holds nothing from the agent is started once more under the same id (the query option `newSessionId`), without a resume and through the same checks as any start. What it never took in and the message that started the turn are pushed as one message, so as one turn: the earlier texts in order, one whose turn was stopped followed by the line Claude notes after a stop, then the new text, with the pastes and the stored images of all, under the id, initiator and peer of the last. Messages that waited behind it are pushed after it, each by itself. The page and the history keep every message as itself. Claude knows only the last id, so no rewind point is recorded for the earlier ones. An image no longer stored is named in the conversation. The history counts as holding the agent's output when it has any entry other than the ones the console writes around a turn, and also when the file cannot be read whole. In that case, and when the second start fails before the agent has taken it, nothing further is started: the turn ends as failed with a line that says the session cannot be continued, that what is shown stays and that a new session is needed, and a message a person wrote goes back to the composer with its pastes and images, by the return of dropped chat (cause `conversation_gone`), and is kept with the session until a page has it. A rewind or a fork of such a session is refused in the same words.

**Answer: `answer-prompt`.** Resolves its target as end-session does (`resolveSessionTarget` in `lib/session-input.js`, over `resolveSendTarget`) and never resumes a stored session: a session with no runtime holds no pending prompt and answers `not-found`. `lib/prompt-answer.js` looks the request up in the session's prompt registry (a request of another session is `not-found`), refuses a kind `promptKinds.operatorMayAnswer` refuses, shapes the decision into the message the browser sends for that kind (`shapeDecision`; a decision the kind does not accept is `invalid` and the prompt stays pending) and calls `respond()` with `responder: null` and the source `caller:<from>` or `user` (`callerSource` in `lib/prompt-source.js`, shared with end-session). That is the call `project-prompt-responses.js` makes for a browser answer, so the kind's own validation, the settle record (the `prompt_resolved` event carries the source, so the session shows the answerer) and the resolution effects (a plan decision's permission mode or fresh session) are the same. Exactly once is the registry's: `respond()` settles a prompt or reports it stale and runs without yielding, so the browser and the verb cannot both win. A request that is no longer pending is `already-settled` when the session's history records its settle (the recorded source is returned as `settledBy`), else `not-found`. There is no grant, token or per-caller refusal: trust is the daemon's OS user on the socket, as for send-input, and no ownership check applies beyond it. The ledger records the call as verb `answer_prompt` with `requestId` and `promptKind`, never the decision, which can be answer text.

**Discovery: `list-sessions`.** Read-only. Prints `{ "ok": true, "result": "listed", "count": N, "sessions": [...] }`, newest activity first, from the console's own store (`lib/session-directory.js`; every recorded session is loaded at start, so a reaped one is listed like a running one, and a session started outside the console is not). Each session carries `consoleSessionId`, `sessionId` (the vendor's, or `null`), `project`, `agent` (or `null` for a plain session), `vendor`, `label` (`<agent>@<project>`, or `<vendor>@<project>` for a plain session: the label the chat shows for an extracted sender), `name` (the session name set at open, or `null`), `title`, `state`, `lastActivity` (ISO 8601) and `ended`. `ended` is `{ by, at }` when `end-session` stood the session down (`by` is the cancel source, `user` or `caller:<from>`; both fields are `endedBy` and `endedAt` on the session and its meta line, so they survive a daemon restart, and any turn start or pushed message clears them in `lib/sdk-bridge.js`), else `null`. `state` is `live` (a turn is running, or the session is blocked on a pending prompt), `idle` (a runtime is attached, nothing is running and nothing is pending) or `reaped` (no runtime; input resumes it). The state comes from the shared activity derivation in `lib/session-liveness.js` (see "Waiting on a prompt"); `waiting` and `running` are both `live`, so a `--state live` query returns every session that is busy or blocked on the operator, and the existing three values are unchanged. The filters `--project`, `--agent` (compared by slug, so `Reviewer` and `reviewer` are one agent), `--vendor` and `--state` combine; an unknown state or project is `refused`. `--state` is a comma list of `live`, `idle`, `reaped`, or `any`, and, when unset, shows live and idle sessions, plus every reaped agent session with no end record whose `lastActivity` is within `REAPED_LANE_WINDOW_MS` (7 days), plus the newest reaped session of an agent lane (project and named agent) with no live or idle session (`lib/session-directory.js` `withReapedLanes`); an explicit value is an exact match; `--limit <n>` keeps the newest `n` rows after the sort, and the result's `total` counts every row shown. The CLI prints a compact row (`consoleSessionId`, `sessionId`, `project`, `label`, `name`, `state`, `lastActivity`, `ended`, `pendingPrompts`) unless `--verbose` is given; the cut is made in the CLI (`lib/cli/compact-output.js`), and `--verbose` also asks the daemon for the richer fields (`detailOf()` in `lib/session-directory.js`: `openedAt`, `opener`, `lastInjectedSender`, `turnCount`, `midTurn`, `memory`) and the result's `host` (free memory and whether new work is refused). The same richer fields are on the `candidates` of an `ambiguous` refusal; resolution is unchanged. The usage text of every agent verb is one source, `lib/cli/agent-usage.js`, read by each verb's `-h`/`--help` and by the top-level help. Each entry also carries `pendingPrompts`, an array (empty when the session waits on nothing) of the operator prompts the session is blocked on, oldest first. An element is `{ "requestId", "kind", "tool", "summary", "ageSeconds" }`: `kind` is the prompt kind (`permission`, `plan`, `ask_user`, `elicitation`), `tool` the tool name or `null`, `ageSeconds` whole seconds since the prompt opened, and `summary` a single line of at most 120 characters (ellipsis included) with every control character and line separator replaced by a space. The source is the daemon's in-memory prompt registry (`lib/prompt-registry.js`), the same state the banner is raised from, read through `lib/pending-prompts.js`; the caller reads no file, and `notifications.json` is not consulted. A prompt that is answered, expired or cancelled is gone from the next call. The `summary` is the one-line text the permission banner already shows for a tool call (`lib/permission-summary.js`), so it carries no more of the call than the banner; for `ask_user`, `elicitation` and every other kind it is empty. With `--verbose` (daemon request `verbose`) each element also carries `toolInput`: a permission prompt's tool input exactly as the harness received it (for Bash the full command, unbounded and unstripped), `null` for plan, ask_user and elicitation; it is added in `lib/session-directory.js` `list()` (`pendingPrompts(session, now, { full: true })`), so the compact row, a non-verbose request and the candidates of an ambiguous refusal never carry it. `--verbose` therefore returns any secret in a command to any caller that can run `list-sessions` as the daemon's OS user. Never included in any form: the decision reason, a question's or form's text, a plan's content, and, without `--verbose`, tool input beyond that line. A session blocked on an unanswered prompt is `live` in `state` whether or not a turn flag is set; `pendingPrompts` is what tells it from one that is running. Every row carries `pendingPrompts`, whatever the `--state` filter. Background helper sessions are not listed. It is reachable only over `daemon.sock`, by the daemon's own OS user, like `send-input`.

**End: `end-session`.** Resolves its target as send-input does (`resolveSendTarget` in `lib/session-input.js`: id with project, or `--to`, with ambiguity and not-found answered the same way) and never resumes a stored session. A session in memory with a runtime is ended by `lib/session-end.js`: the reclaim announcement first (`announceLiveAgentReclaim`, reason `ended_by_request`, before the prompts are cancelled because cancelling forgets the background agents it names), then `cancelSession` on the prompt registry with reason `ended` and the cancel source `caller:<from>` or `user`, then the stop of the running turn (`stopTurn`), then the query close the idle reaper uses. A session with no runtime answers `already-ended`. History is untouched, so the session is `reaped` in `lib/session-liveness.js` once its stream unwinds and resumes by id. The ledger records the call as verb `end_session`.

**Addressing: `--to`.** `send-input --to <address>` names the target by who it is, with no id. Forms: `<agent>@<project>` (a session running that named agent), `<vendor>@<project>` (a PLAIN session, one with no named agent, on that vendor: `claude@lore`, `codex@lore`) and `@<project>` (any session in the project). `--project` may be given beside `--to` and must be the address's project. The address is resolved in the console's own store, and never guessed:

- Tiers: matches are ranked by `state`, as `list-sessions` reports it: `live` over `idle` over `reaped`. Resolution stops at the highest tier that has any match, and lower tiers are not consulted. A project with a live session and an idle, handed-off session of the same agent therefore delivers to the live one.
- Exactly one match in that tier: the input is delivered, resuming the session first if it is reaped.
- More than one match in that tier: nothing is delivered. The result is `{ "ok": false, "result": "ambiguous", "reason": ..., "to": <address>, "candidates": [ ... ] }` and the exit code is 3. Each candidate has the `list-sessions` fields (`consoleSessionId`, `label`, `title`, `state`, `lastActivity`, `project`, ...); the caller picks one and sends again with `--project <slug> --session <consoleSessionId>`, or with a named address (below). Only the tied tier is listed. This is the normal outcome of `@<project>`, and of `<agent>@<project>` where several sessions of one agent are live at once, not an error.
- No match: `{ "result": "not-found" }`, exit code 4. An unknown project or an address that does not parse is `refused`.

**Naming a session: `/<name>`.** `<agent>@<project>`, `<vendor>@<project>` and `@<project>` are classes, not identities: one project can hold several sessions of one agent (a coordinator and its worker sessions, sequential worker sessions, parallel plain sessions). A session can therefore carry a name, set once at `open-session --name <session-name>` (or by opening with a named address, `open-session --to <agent>@<project>/<name>`), and addressed as `<agent>@<project>/<name>`, `<vendor>@<project>/<name>` or `@<project>/<name>`. A name is 1 to 32 characters of `a-z`, `0-9`, `-` and `_`, starting with a letter or digit; it is compared without regard to case and stored lowercase. It is stored in the session's meta record, so it is stable for the life of the session, survives a daemon restart and a resume, and cannot be changed. `list-sessions` shows it as `name`, and the session's `label` is unchanged. The grammar puts the name after the project because `/` is not a character of a project slug, so the unqualified address is a prefix of the named one and keeps its tiered resolution. A name has at most one holder in a project, in any state. `open-session` refuses a name a non-reaped session of the project holds (the message names that session); a name held only by reaped sessions is taken from all of them when it is claimed (their stored `sessionName` is cleared, saved and logged), and a reaped session coming back to life (a turn starts on it) yields its name to a current holder and returns unnamed. Two reaped sessions revived in the same tick cannot both keep one name: the revival reserves the name in the same synchronous step as its check, and releases the reservation if the start fails. The named form is therefore exact and always resolves to the single holder, live, idle or reaped (a reaped holder is resumed on delivery), and never falls to a different session; a name no session holds is `not-found`. The tiers govern the unqualified forms. A console session id is scoped to a project (a worker session and a coordinator can both be console id 82, in different projects), so a session is addressed by project plus id, or by name, never by an id alone.

`--reply` resolves through the same `resolve`, so the tiers apply to it too; `open-session --to` parses the same address (so it accepts the `/<name>` form, which names the session it opens) but resolves no existing session.

A delivered result of an address or a reply also carries `resolvedBy` (`to` or `reply`), `project` and `label`, so the caller learns which session took it. `open-session --to` opens a new session from the address (`<agent>@<project>` opens that agent in the project, `<vendor>@<project>` a plain session on that vendor, `@<project>` the project default) and takes no `--vendor` or `--agent` beside it; it resolves no existing session, so it cannot be ambiguous.

**Reply: `--reply`.** `send-input --reply`, issued from inside a console session, answers the sender of the most recent injected message in the caller's own session. The caller is the session its `CLAGENTIC_CONSOLE_SESSION_ID` and `CLAGENTIC_CONSOLE_PROJECT` name (see Extracted sender below); the target is found by the sender's recorded identity, `senderProject` + `senderVendor` + `senderCliSessionId` (the vendor's own session id), through `resolve` in `lib/session-directory.js`, the same lookup `--to` uses, over the project's directory entries (live and reaped alike). A reply is then delivered to the console session that matched, exactly as `--to` delivers: into the running query, or by resuming a reaped session. The matched console id is read at request time and never stored: the recorded console id (`senderSessionId`) is never used to route a reply, because it belongs to one run of the store and can name another session later. All three recorded fields come from the daemon's own store at injection time. It is `refused`, saying why, when there is no reference (a terminal outside the console, or a Codex session, which carries none), when the console does not hold the calling session running, when the session has received no injected message, when the most recent one has no recorded sender session (its sender was declared or undeclared), when the message lacks the recorded vendor or vendor session id (entries recorded before they were kept carry none, and are refused, never matched by console id), when the matched session runs as another OS user, or (`ambiguous`, listing the candidates) when the identity matches several sessions; it is `not-found` when no session of the project has that vendor and vendor session id together (the same id under another vendor is not a match). The label is never used to prove the sender. The history searched is the window the console holds in memory first; when that window holds no injected message (a long session trims its head), the stored session file is read backwards in fixed-size chunks (`lib/session-file-scan.js`) and the scan stops at the newest injected entry, so memory is bounded by the chunk and not by the history; an unreadable file or a manager with no reader is logged and refused. A reply is delivered like any other input, so its own sender is recorded the same way and the receiver can reply in turn.

**Open.** `vendor` (any registered vendor), `agentName` (a named agent as the picker offers it) and `sessionVisibility` go to `createSession` as the browser's `new_session` passes them; absent means the default vendor, no agent, shared. The call returns as soon as the first turn has started. The result carries `consoleSessionId` (the console's own id, always present), `sessionId` (the vendor-assigned id, `null` until the vendor has assigned one), `localId`, `vendor` and `agent`; either id is what `send-input --session` takes. If the first turn fails to start, the session the call created is removed and the result is an `error` with `retryable: false`; the caller opens again if it wants to.

**Initiator.** Injected input is never a human turn. Accepted values are `trigger`, `scheduled`, `scheduled-now` and `loop`; absent is `trigger`. `human` and any unknown value are refused by name. Human turns come only from the authenticated browser path.

**Sender.** The recorded user_message names who injected it: `from` (an `injected:<initiator>` id, never a user id), `fromName` and `senderKind`. `--from <name>` (or `from` in a file-drop trigger) declares the caller: at most 64 characters, no control characters, otherwise `refused`. It is self-reported and shown as `declared` (unless an extracted sender applies, below). Without it or an extracted reference the sender is `undeclared`. Entries recorded before senders existed are `unrecorded`. The chat draws every injected message through the other-sender path, with the initiator, context note and sender kind as its label, and never as the local user. `lib/injected-sender.js` applies this to every entry on its way to a client (live and replay). No console-verified (`attested`) sender exists yet.

**Collapsing of pushed-in input.** Input pushed into a session (a trigger `send-input`, a loop turn, a scheduled or scheduled-now message) can arrive unexpectedly and in bulk, so a long one starts collapsed. `isNonTypedInput` in `collapsible-text.js` is the one predicate: it is true for any injected descriptor (`injectedFromMessage`, built from `entryFormat`, `initiator` and `senderKind`), false for the operator's own entry. `addUserMessage` collapses such a message, live and on history replay (both go through the same `user_message` handler), when `needsCollapse` holds: more than three lines or over 280 characters. Collapsed, `collapsible-text.js` shows the first three non-empty lines clamped by CSS, with an Expand button; the full text stays in the DOM, uncut. The operator's typed input and the session agent's replies never collapse. Labels are unchanged. The scheduled outbox row uses the same component and rule.

**Sending session: `--from-session`.** `--from-session <id>` (or `fromSession` in a file-drop trigger) names the session the message comes from, by its id at its own vendor (the field is named after the Claude Agent SDK's `fromSession`): at most 128 characters, no control characters, otherwise `refused`. It is optional and self-reported, a navigation target and never authority. The entry stores it as `fromSession`. When the sender is `extracted` and the console holds the sender's vendor session id, that recorded id is stored instead of the declared one. Every injected message is also published to outside tools in the per-message sender record; see "Integrating other tools".

**Extracted sender.** Precedence is attested > extracted > declared > undeclared. Every Claude process the console starts carries a plain, non-secret reference to its own session in two variables, part of the session-record format and set whatever identity provider is configured: `CLAGENTIC_CONSOLE_PROJECT` (the project slug) and `CLAGENTIC_CONSOLE_SESSION_ID` (the console session id, `localId`). They assert no identity and grant nothing. `clagentic-console send-input` and `open-session` read them automatically and pass them as `senderProject` and `senderSessionId` on the IPC message; a file-drop writer running inside a session copies them into the trigger file under the same two names. The daemon resolves the pair in its own session store (`lib/sender-ref.js`) and records `senderKind` `extracted` with `fromName` `<agent>@<project>` (a session with no named agent uses the vendor name, for example `claude@<project>`, and this holds when the sender is in the receiver's own project), plus `senderProject`, `senderSessionId`, `senderAgent`, `senderAgentSlug` and `senderVendor`. A `--from` that names someone else is kept beside it as `declaredName`; the extracted identity wins the display. The chat shows the full sender session id on hover and on tapping the name, never in the label. A reference the store does not hold, whose session has no live runtime, that is malformed, or whose session runs as another OS user, is ignored: the sender is declared or undeclared. The inherited reference is stripped from every runtime environment (`composeRuntimeEnv`) so a daemon started from inside a session never passes on another session's. `extracted` means derived from the console's own records for a process the console started; a same-user process can copy the variables, and only an attested sender is proof against that. Codex sessions carry no reference: one app-server process serves many threads and an environment belongs to the process, so they fall through to declared or undeclared.

**Results** (`result` in the JSON): `delivered`, `resumed-and-delivered`, `opened`, `listed`, `not-found`, `ambiguous` (an address named several sessions; see Addressing), `refused` (with `reason` naming the vendor, agent, visibility, initiator or project) and `error` (delivery was attempted and failed). `delivered`, `resumed-and-delivered` and `opened` are reported only after the session's query has actually started; a send whose start rejects or throws is an `error` with `retryable: true`, and the session's processing flag is cleared. A file-drop trigger with a retryable `error` stays in the triggers directory (retried after a restart, expiring by TTL); one with `retryable: false` (a failed open, a damaged history) is archived with that result. A handled trigger is archived with one rename into `processed/` after the request is handled, and its result is then written into the processed record. File-drop delivery is therefore at-least-once across a daemon crash: a crash between delivery and the rename leaves the trigger pending, and it is dispatched again on restart. A crash (or write failure) between the rename and the result write leaves a processed record without a `result`; nothing retries it. The prompt of an opened session is recorded in its history once, only after the query has started; a rejected start leaves no entry. A `refused` result with `retryable: true` means the daemon is shedding new work under memory pressure; a file-drop trigger stays in place and is retried until it expires.

**Migration (address tiers and session names).** Additive. Every `--to` form that matches a single session behaves as before. Two behaviours change for callers that relied on the refusal: an address matching a `live` and an `idle` session now delivers to the live one instead of returning `ambiguous`, and an address matching only idle sessions beside a reaped one is unchanged. Everything else is new and optional: the `--name` flag and IPC `sessionName` on `open-session`, the `/<name>` suffix of an address, the `name` field of a `list-sessions` entry and a candidate, the optional `name` of an `opened` result, and the optional `sessionName` of the session meta record. A caller that sends none of them is unaffected, and an older daemon reads a named address as a project that does not exist (`refused`). The file drop takes no name. A caller that must reach one of several live sessions of an agent addresses it by name. Claiming a name now clears it from reaped sessions that held it; that clear is a change to those sessions' stored meta only (the optional `sessionName` is removed), and the named form of an address resolves to the one holder.

**Migration (list-sessions default and compact output).** `list-sessions` without `--state` now lists live and idle sessions only; it listed every state before. A caller that needs the reaped sessions passes `--state any` (or `--state reaped`). The CLI output of `list-sessions`, `list-outbound` and `schedule-input list` is compact by default and carries the full record with `--verbose`. The daemon's IPC `list_sessions` answer is unchanged in shape and gains `total`; `verbose` and `limit` are new optional request fields. The daemon must be restarted for the IPC and daemon-side changes to take effect, and the CLI of one build against a daemon of another reads the older answer: compact rows are cut from whatever fields the daemon sent.

**Migration (pending prompts).** Additive. Every `list-sessions` entry gains the `pendingPrompts` array; no existing field, flag, result or exit code changes, and a caller that does not read it is unaffected. An older daemon's entries lack the field, so a caller treats a missing `pendingPrompts` as "not reported", not as "nothing pending". The installer does not touch Claude Code settings; [AGENT-GUIDE.md](./AGENT-GUIDE.md), "Suggested allow rules", suggests allow rules for the agent verbs and carries the migration note for the 1.10.x installer that used to add the `list-sessions` rule.

**Migration (pending prompt tool input).** Additive. With `--verbose`, each `pendingPrompts` element gains `toolInput`; no existing field, flag, result or exit code changes, and the compact row and a non-verbose request are unchanged. An older daemon's elements lack the field: treat a missing `toolInput` as "not reported". The daemon must be restarted for it to be served.

**Migration.** `list-sessions`, `--to` and `--reply` are additive: the existing verbs, flags, results and exit codes are unchanged, and the file drop takes none of them (it names a session by id only). The CLI shapes above are the contract callers build on. The history entry gains one optional field, `senderCliSessionId`, recorded beside `senderSessionId` and only together with `senderVendor`; `--reply` finds the sender by project + vendor + vendor session id through the session directory, and older entries lack the field, so `--reply` refuses them rather than guess. `--from-session` (CLI and IPC `fromSession`, and `fromSession` in a file-drop trigger) is a further additive field on `open-session`, `send-input` and the file drop, recorded as a migration of the IPC/CLI contract in the same way as `--from`; a caller that does not give it is unaffected, and the history entry gains the optional `fromSession` and the always-present `messageId`.

**Outbound ledger: what a session sent.** Delivery is recorded on the target (a `user_message` in its history, the per-message sender record), and nothing was kept on the sender's side: no listing of one session's calls, and a refused or failed request left nothing with a sender on it. `lib/outbound-ledger.js` is that record. It is written at the two places `session-input.js` already answers a request: `recordInjected()` for a delivery (the same call that builds the history entry, so the ledger and the history share the message id and the sender fields from `senderFields()`), and the `logged()` wrapper for everything else (refused, not-found, ambiguous, error), through `ledgerOutcome()`. Entries are built by `lib/outbound-entry.js` (pure) and carry `ts`, `verb` (`send_input` or `open_session`), `result`, `reason`, `messageId`, `initiator`, `contextNote`, `sender`, `target` and the full `prompt`. A scheduled firing (`req.automation`) is the console's own turn: `recordInjected()` writes its entry through `lib/automation-ledger.js` (verb `send_input`, the automation as sender with `attribution: "console"`, the scheduled-input record id and its `createdBy`), only for a delivery, so a firing answered busy, refused or error writes none. Each loop turn (iteration, judge, judge-writing, loop-file crafting) writes one the same way from `project-loop.js`, through the ledger `project.js` hands the loop; a human message queued into a loop writes none. A `schedule-input create` made over the IPC verb writes one entry per request (`schedule_input_create`, `scheduled` or the refusal, sender resolved as send-input resolves it), from `lib/scheduled-input/ipc.js`; the clock-button create in the browser writes none. `list-sessions` writes nothing. The file drop goes through the same `createSessionInput` instance, so it is covered without a separate hook. Writing never changes the answer to the request: `record()` catches and logs, and `session-input.js` guards the call as well.

*Store.* `<console data dir>/outbound/` (0700, files 0600), appended with one write per line and read skipping any line that does not parse (a torn last line after a crash, or a damaged one): `sessions/<project>/<sender>.jsonl` for a sender the console identified (`senderKind` `extracted`; the file is named by the vendor session id, or `console-<id>` until the vendor has named the session; an entry written in that window carries no `cliSessionId`, so `list-outbound` cannot match it), and `unattributed/declared/<name>.jsonl` and `unattributed/undeclared/undeclared.jsonl` for senders that only named themselves or nobody. The console's own turns are in a separate `automation/<project>/<initiator>.jsonl` area (sender kind `automation`, attribution `console`; the target's project and the initiator are path-safe components), read only through `readAutomation()`, so they are never a session's calls and never unattributed; the same retention, prune and file modes cover it. Every path component is a plain id or a hash of the value, so a project slug or a `--from` name cannot name a path. The unattributed files exist so those calls are not lost, and their entries are labelled `attribution: "unverified"`; they are never filed under a session. *Retention.* `outboundRetentionDays` in `daemon.json` (default 30, whole days 0 to 3650, `0` turns the ledger off and deletes what is there; anything else logs a warning and uses 30), read at each use; an admin sets it from Server Settings or `settings set outboundRetentionDays` (registry key, validated by `pickRetentionDays` in `lib/outbound-ledger.js`, which refuses what the reader would replace with 30). Unlike the trigger `processed/` pruning, which unlinks a whole file by its modification time, a per-sender file is written to for as long as the sender is active, so `prune()` rewrites a file without its expired lines (through a temporary file and a rename, with no await between the read and the rename, so no append interleaves) and removes a file left empty. It runs at daemon start and every six hours from an unreferenced timer, and the reader applies the same cut-off, so an entry past its retention is never returned before it is pruned.

*Read.* `list-outbound` (`list_outbound` on the daemon-owner socket) is `lib/outbound-query.js`: read-only, it matches the sender by its vendor session id only and refuses an all-digit id (a console id is renumbered at a daemon restart), and filters by project, `sinceMs` and kind. It answers `ambiguous` when a vendor id is recorded under several projects. The prompt is passed through `lib/outbound-access.js`, which decides per entry whether the caller could read the target session. The decision for a target that runs as another OS user is made at write time, not read time: `buildEntry()` in `lib/outbound-entry.js` stores no prompt and no `contextNote` for a target whose `target.runsAs` (`daemon` or the OS user name, recorded when the delivery is written) is not `daemon`, or is absent, and records `promptWithheld`, `contextNoteWithheld` and `promptWithheldReason` instead. Text that was never stored cannot be returned by any read path or by a later mode (switching os-users off), and the daemon OS user, which owns the ledger files, cannot read it from them either. The access module therefore has no os-users branch. The IPC socket is proven by the OS gate (`authenticated: true`) but carries no user record: it is the daemon's own OS user and gets each entry as stored. A console id is never used to find a target; a vendor session id is the only identity used to find a live one. `contextNote` is withheld with the prompt. The entry is built under a guard in `ledgerDelivery()`, so a failure to build it is logged and never reaches the send. A caller that is a console user is judged by `canReadSession`, which applies `canAccessSession` (project access, then owner, shared or private); the browser connection of the Team view's agent-messages section (below) is that transport. The sender reference an agent's environment carries (`CLAGENTIC_CONSOLE_PROJECT`, `CLAGENTIC_CONSOLE_SESSION_ID`) is not used to widen access: it asserts no identity. Restart-dependent: the ledger and the verb are daemon code.

**Team view: agent messages.** The Team view's "Agent messages" section (`lib/public/modules/agent-messages.js`, registered through `registerTeamSection`, so the desktop view and the phone Team tab draw it alike) shows the agent-to-agent traffic that went through the console: a map of each sender and target pair with its message count and last-seen time, and, for the selected pair, a thread of its messages in order (kind `open`, `input`, `scheduled`, `reply` or `loop`, time, result, reason and text), each with links to the sender's and the target's session where those sessions still exist. Sender identity and avatar come from `injected-identity.js`, the same adapter injected chat messages use. The section is read-only: the only message it sends is `team_traffic_request`, and cancelling a pending scheduled input stays on the composer outbox.

*Source.* `lib/team-traffic.js` builds the view from the outbound ledger, through `readAttributed()`/`readUnattributed()` and the unchanged `outbound-access.js` decision, so the ledger's retention and read rules apply as they are. It lists only `send_input` and `open_session` entries (an end, an answer or a schedule-input create is not agent traffic). The console's own turns, a delivered scheduled firing and each loop turn, are ledger entries too (`readAutomation()`), with pair key `a:<automation name>><target>` and the sender identity `automation` / `console`, under the same `outbound-access.js` decision; a target that runs as another OS user was never stored with text, so its entry is counted as withheld. The view no longer reads session history for these routes, so turns made before the ledger covered them are not shown. A write the view would list (a send-input, an open-session, a firing or a loop turn) is announced once by `createAnnouncingLedger()` in `lib/team-traffic-ws.js`, which names the verbs through `outboundEntry.VERB`. The file drop (`project-external-trigger.js`) and the CLI verbs are ledger routes. Armed scheduled inputs of the sessions the caller may read are listed as pending in the thread of the `Scheduled message` pair, read-only.

*Read rules.* A browser connection is judged as `{ user, authenticated }` through `canReadPrompt()`: project access, then owner, shared or private. An entry whose text the caller may not read, or that was stored without text because its target runs as another OS user, is not listed: it is counted, and its reason is reported, so the empty state says why. A filled entry follows the same rule, and a session that runs as another OS user is withheld. A message's links are resolved when the snapshot is built, by vendor session id (a console id is renumbered at a restart), and only for a session the caller may read. Text over 4000 characters is cut, and at most the newest 1000 messages are listed (pair counts include all visible messages).

*Wire.* `team_traffic_request` (client to server) is answered with `team_traffic` to that connection alone. `team_traffic_changed` is broadcast to every connection when a ledger entry for an open or a send lands, or a scheduled firing is recorded, and carries no content: the section asks again, so what a connection may read is decided only when it asks. Loop iterations are not announced live; they appear on the next request. Nothing is kept in the browser: a reload or a daemon restart rebuilds the view from the ledger and the held sessions.

**Team view: agent roster and avatars.** The Team view's "Agents" section (`lib/public/modules/agent-roster.js`, registered through `registerTeamSection`) lists every agent identity the console has seen, each with its avatar, first seen, last seen and where it was seen (source and project), and lets the operator change the avatar. The roster is built only from what is observed, under the key exactly as recorded (no trimming, case folding or merging); nothing in the code or its defaults names an agent.

*Recorder.* `lib/agent-roster.js` is the daemon-side store; observation is read-only and never throws into the caller. Three sightings feed it: the session's agent when a query starts with one (`sdk-bridge.js`), the `subagent_type` of a Task or Agent tool call (`observeSubagent()` in `sdk-message-processor.js`, at both places a `tool_executing` is sent), and an injected sender that names itself (`recordInjected()` in `session-input.js`). A declared sender is keyed by the name it gave; an extracted one by its agent name, since its `fromName` is the `<agent or vendor>@<project>` label; undeclared senders and the console's own automations name no agent and are not recorded. `senderKey()` (server) and `senderAgentKey()` (browser) apply that rule and a test holds them together. Per agent it keeps first and last seen and up to 20 places (each only `{source, project, lastSeen}`; a session id is never kept), and the roster holds at most 1000 agents (a further identity is reported in the log and not recorded).

*Persistence.* One file, `agent-roster.json`, in the console data dir, holding the roster and each agent's avatar reference, written through `lib/store.js` (atomic, 0600). `daemon.json` is not used: the daemon rewrites it wholesale from its in-memory config, which would drop entries written from the server. Sightings are written once per half-second burst; an avatar change is written at once; shutdown flushes. A restart reloads both the roster and the choices.

*Avatar reference.* `{style, seed}` (a built-in style from `avatar.js`) or `{custom}` (a slug in the global custom-icon store). Uploaded images live only in that store (`/api/custom-emoji`, the one project icons use); the roster keeps the slug. `custom-icons.js` supplies the list and the upload, the picker (`agent-avatar-picker.js`) adds no second upload or storage path, and `renameCustomIcon()` follows a rename done by the daemon's `onRenameCustomIcon`.

*One resolver.* `lib/public/modules/agent-avatar.js` is the only place that decides which avatar an agent shows. The roster section, the Agent messages section (through `injected-identity.js`), an injected message's sender (`app-rendering.js`) and the Task or Agent label in the transcript (`tools.js`) all ask it by the agent's key. With no choice an agent shows the caller's default (a known mate's or agent's avatar), else the seeded robot. A choice that names a custom icon that is gone (deleted from the store, or failing to load) swaps to that default with no broken image. Avatars drawn by the resolver carry `data-agent-key`, so when a roster message arrives `refreshAgentAvatars()` repaints every one already on the page.

*Wire.* `agent_roster` (server to client) carries the roster as one connection may read it; it is sent on connect and to a connection that sends `agent_roster_request`, so a transcript resolves avatars before the Team view is ever opened. After a change the server broadcasts `agent_roster_changed`, coalesced and with no content, and every client answers it with `agent_roster_request`, so what a connection may read is decided only when it asks (as with `team_traffic_changed`). `agent_avatar_set` (client to server) carries `{key, avatar}` (`avatar: null` clears it) and is answered to the sender alone with `agent_avatar_set_result`; a refusal (an agent the connection cannot see, a malformed reference) is reported there and changes nothing.

*Access.* One primitive decides what a caller may see: `visibleEntry(caller, key)` in `lib/agent-roster.js`, the only place the roster asks `canReadProject()` (`lib/outbound-access.js`, the same principal and project-access decision the agent-messages request applies; wired in through the `mayReadProject` dependency). It returns the entry limited to the places the caller may read, or nothing. `listFor(caller)` and `setAvatar(caller, key, avatar)` both go through it, and `lib/agent-roster-ws.js` makes no access decision of its own. An agent left with no readable place is omitted from a read, and a write to it gets the reply of a key never seen (`NOT_SEEN`), so no reply tells the two apart. The on-connect send and the answer to a request take the same path (`rosterMessage(service, caller)`); a service that cannot filter answers an empty roster, and a roster built with no `mayReadProject` lets no caller read anything. The avatar is one global choice, so `setAvatar` (which resolves once the write has landed) changes it only for a caller who may read every place the agent was seen (any other caller gets `NOT_SEEN`), and a write that fails is rolled back and answered with `SAVE_FAILED`, with no change nudge sent.

*Avatar uploads.* The picker uploads with `POST /api/custom-emoji/:slug?create=1`, which refuses a slug that already exists (409) instead of replacing its image, so choosing an avatar can never overwrite an icon a project, a folder or another agent uses. An upload without the flag replaces, as before; Server Settings does not set it. The picker also shows an error, not an empty store, when the icon list cannot be loaded (`fetchCustomIconListStrict()`).

**Security is unchanged.** Callers must be the daemon's own OS user: the file drop needs write access to the config directory and `daemon.sock` is closed to group and others. Per-user routing in multi-user mode remains future work.

### Scheduled input

Scheduled input is text the console sends into one session later: **once** (at a time) or **recurring** (every N minutes, with a required end, `until` a time or `count` sends). It replaced the browser's single per-session scheduled message with one primitive for people and agents. Usage is in [AGENT-GUIDE.md](./AGENT-GUIDE.md#scheduled-input), which is canonical; this section is the internals.

**One record type.** `lib/scheduled-input/records.js`: `{ id, sessionId, sessionIdKind, kind, text, note, createdBy, createdAt, at | every + until | count, nextAt, lastFiredAt, lastOutcome, firedCount, failures, state, endedAt, endReason }`. `state` is `armed`, `done` (the once fired, or the until/count was reached) or `ended` (the session was closed or deleted). Limits: `every` from 1 minute to 24 hours, at most 5 armed records per session, a recurring record has exactly one end. The rate-limit automatic continue is exempt from the cap (it still counts toward it). There is no cron; interval only.

**The author.** A record made by a person carries `authorId` and `authorName` beside `createdBy`: from the page, that person; from `schedule-input` run out of a console session, that session's owner. The plain command line, the automatic resume and a console with one user give none, and so does a record written before the fields existed; both fields are optional. Before a text with an author is sent by the timer, `authorRefusal` in `lib/rights.js` asks for the author: deleted, without access to the project, or no longer able to read the session, it is not sent and says why (a once input is held for a person to send, a repeat goes on to its next time, nothing missed is made up); while that cannot be checked it waits. Cancel and Send now from the page are for the author, the session's owner and an administrator. The page is sent the author's and the session owner's names, never the id.

**One store.** `lib/scheduled-input/store.js` keeps a project's records in `scheduled-input/{encoded-cwd}.json` in the console config directory (written whole through a temporary file and a rename; an unreadable file is set aside as `*.unreadable-<time>`, never overwritten). Finished records are kept, the newest 20 per project. The browser's WebSocket handler (`lib/scheduled-input/ws.js`) and the CLI's IPC handler (`lib/scheduled-input/ipc.js`) both call the one service (`lib/scheduled-input/service.js`), so a record made by either is in the other's list.

**One session, by a stable id.** A record names exactly one session and never moves. It is stored under the session's vendor session id (`cliSessionId`), which survives a restart; the console's own id (`localId`) restarts at 1 and can name another session later, so it is used only for a session that has run no turn yet, and such a record is upgraded when the vendor id appears and is `ended` at the next daemon start if the daemon restarts first (`endUnstableTargets`; the restart renumbers `localId`, so the console id can no longer be trusted to name the same session). Vendor-keyed records survive a restart. There is no address resolution when a record fires.

**At most once, and a store that cannot be saved.** Every change to a record or to a project's list goes through `commit()` in `service.js`, which applies the change, saves, and on a failed save puts every record back to the state last saved (in place), so memory always equals the disk. A firing advances the record (`nextAt`, `firedCount`, `state`) and saves it before `fireScheduled()` is called; a save that fails means nothing is delivered. A delivery that then does not happen (busy, error, not found) restores the record from the snapshot (`records.snapshot`/`restore`) in one more commit and follows the existing retry rule. While a delivery is in flight the record has one owner, `settle()`. A daemon-made transition with no caller (a session ending, a vendor-id upgrade, ending a console-keyed record at attach) that arrives meanwhile is held in memory (`pending`) and applied by `settle()` in the same commit, after the delivery's own outcome; nobody is told it happened and each heals after a crash. An operation with a caller is never held, because the caller would be told it happened before it is saved: a delete of an in-flight record is refused (`busy`, "that scheduled input is being sent; try again in a moment"; the WebSocket handler shows the reason, the CLI exits 1), and `armResume()` creates (or moves) the resume record durably before answering. The in-flight resume record is already advanced, so it is not an armed resume; if its delivery fails and `settle()` would put it back to armed while the session has a newer armed resume, `settle()` ends it ("replaced by a newer resume") in the same commit, so a session never has two armed resumes. A held op whose commit failed is applied at the next tick. A delivered text records its outcome in a further commit; if that save fails the record stays `sending` and is not delivered again. A failed save marks the project unhealthy: nothing of it fires until a retried save (every 30 seconds) works, `list` reports `store.state`, and a create, delete or resume-arm whose change cannot be saved is refused. Changes the daemon makes by itself (a recurring record past its end, a session ended, a console-keyed record at startup, a vendor-id upgrade) are made again by the normal paths once a save works. When the store file is unreadable and `store.js` cannot rename it aside, the store is read-only for the life of the process: `save()` refuses, the file is never replaced, and no retry timer runs.

**One timer.** The service holds one `setTimeout` for the earliest due time across every armed record of every project, re-armed whenever a record is created, fired, skipped, deleted or ended (and capped at 30 minutes so a clock change is noticed). Nothing is a per-record timer. A firing skipped because the session is mid-turn is retried after 15 seconds (never more than 30); a delivery error after 30 seconds, and a record ends after 10 failures in a row. The loop registry (`lib/scheduler.js`, cron loops that start new sessions) is separate and unchanged.

**One firing path.** The service calls `fireScheduled()` in `lib/session-input.js`, which finds the session (in memory, or in the store, resumed on its own vendor and agent exactly as `send-input` resumes it) and delivers through `deliver()`, the function `send-input` uses. `fireScheduled` is not an IPC verb and is not reachable from a request body. What it adds to `deliver()` is an `automation` field on the request, set only there (`sendInput` and `openSession` delete it from a caller's request): `recordInjected()` then writes the console-composed history entry (`consoleTurnEntry`: initiator `scheduled` or `scheduled-now`, sender kind `automation`, the record's note), `startQuery` is given `ensureProjectAccessForSession` as the scheduled turn always was, and the clients viewing the session are told the turn started. A session that is mid-turn is skipped (`busy`) unless the firing is a person's Send now (`force`), which joins the running turn as `send-input` does. A recurring record's next time is the delivery time plus `every`; missed firings are not caught up.

**Lifecycle.** `ended` is a session closed or deleted (the session manager's `onSessionRemoved` hook; a deleted session's own history is not written to). A session whose runtime was reaped is not ended: the firing resumes it by id. A once record whose time passed while the daemon was down fires once, five seconds after the project is attached; a recurring record fires at most once, then continues from that delivery, and is `done` without a firing if its end passed. A successor session arms its own records; nothing follows a session to its successor. A record whose session may take no turn (its owner has no access to the project) is not delivered and counts neither as a firing nor as a failure: a repeat moves to its next time, and a once record stays armed with `held`, the reason, which the timer skips and Send now ignores.

**Rate-limit auto-continue.** The automatic continue after a rate limit is a `once` record (`createdBy: "rate-limit"`, note `automatic resume after rate limit`, text `continue`) made by `lib/scheduled-input/rate-limit-resume.js`, the only caller that adds the 60 second buffer after the reset (5 seconds when extra usage is available). Its guard is "no armed resume on this session"; it no longer depends on, and no longer blocks, a person's own schedules. It skips mid-turn like every other record.

**Browser.** `schedule_message`, `cancel_scheduled_message` and `send_scheduled_now` keep their names. `schedule_message` keeps `{ text, resetsAt }` for a once record and adds `{ text, kind: "recurring", every, until | count }`; `cancel_scheduled_message` and `send_scheduled_now` gain an optional `id` (without one, the record that fires first, which is what a browser from before ids sends). The server answers with `scheduled_input_list` (`localId`, `limit`, `inputs`: the session's armed records in full), after every change, to the clients viewing the session, and on `scheduled_input_list_request`, which the client sends on every session switch. The client takes all its state from that list, per session: the bubbles, the panel list and the clock button. The button always opens the panel; at the cap only the panel's Schedule control is off (with the reason shown), so a queued input can still be cancelled or sent now. `scheduled_message_queued`, `_sent` and `_cancelled` are still sent and recorded in the session history with `id`, `kind`, `every`, `until` and `count` added, and `queued`'s `resetsAt` is the record's next time; a current client takes no state from them. `lib/public/modules/schedule-time.js` mirrors the CLI's clock-time resolution for the browser, and a test feeds both the same cases.

**Migration.** Additive for the CLI and IPC contract: three new IPC commands (`schedule_input_create`, `schedule_input_list`, `schedule_input_delete`) and a new CLI verb, `schedule-input`; no existing verb, flag, result or exit code changes. `sessions.js` gains an optional `onSessionRemoved(session)` option, and the project context exports `ensureProjectAccessForSession`. The WebSocket names are kept; payload changes are the additions above. Behaviour that changes: a person's "in 10 min" now fires at 10 minutes (the server used to add a minute to every scheduled message; the client's own rate-limit arming still adds its minute); a scheduled message survives a daemon restart (the in-memory slot did not); a due message is skipped while the session is mid-turn instead of being started on top of it; and the rate-limit continue no longer blocks, or is blocked by, a message the person scheduled. A browser still running the previous client until it reloads draws a bubble from `scheduled_message_queued` as before for the one message it knows, ignores `scheduled_input_list`, and sends `cancel_scheduled_message` and `send_scheduled_now` without an id, which the server resolves to the record that fires first. The previous server's in-memory scheduled message is not migrated: a message queued before the update is lost with the restart that installs it, as before.

**Callers of `deliver()`.** Every request that starts or feeds a turn from outside the browser composer goes through `deliver()` in `lib/session-input.js`. The scheduled firing is the only addition; the others pass no `automation` and are unchanged.

| Caller | Reaches `deliver()` through | Before | After |
|---|---|---|---|
| `send-input` (CLI, `send_session_input` IPC) | `sendInput` | yes | yes, unchanged (the lookup is now shared in `withSession`) |
| `send-input --reply`, `--to` | `sendInput` after address resolution | yes | yes, unchanged |
| External trigger file drop (v2 with a session id) | `sendInput` | yes | yes, unchanged |
| Scheduled input firing (timer) | `fireScheduled` | no (own `createScheduledTurn` starter) | yes, initiator `scheduled`, skipped while mid-turn |
| Send now (browser) | `fireScheduled` with `force` | no | yes, initiator `scheduled-now`, joins a running turn |
| Rate-limit automatic continue | `fireScheduled`, via a `once` record | no | yes, initiator `scheduled`, skipped while mid-turn |
| `open-session`, file drop without a session id | `startQuery` directly | no | no, unchanged |

## Integrating other tools

The console is a released product with its own consumers and its own tools around it. This section is the general shape of how any tool works with it: what the console publishes for a tool that reads a session, and what it consumes from the tools it launches. The rule is one-sided on purpose: **the console never names, calls or ships code for any one tool.** It publishes one documented, versioned format and reads a fixed set of standard inputs. Each side works with the other absent: with no reader installed the record is written and nothing else changes; a tool that finds no record falls back to what the vendor transcript alone says.

### What the console publishes

**The per-message sender record** (`lib/message-sender-record.js`). For every user message the console sends into a vendor session, on every vendor, the console appends one line to a file a tool can find from the vendor's own session id:

```
<console data dir>/message-senders/<vendor>/<vendor session id>.jsonl
```

`<console data dir>` is `~/.clagentic/console/` (it follows `CLAGENTIC_CONSOLE_HOME`), `<vendor>` is the vendor id the session runs on (`claude`, `codex`) and `<vendor session id>` is the id the vendor gave the session (the Claude session id, the Codex thread id): the same id that names the transcript or rollout. The file is plain JSON Lines, readable without the console running; each line is written with a single append, so a reader ignores an unparsable final line. The console only appends: it never rewrites, reorders or removes a line.

Every line carries `formatVersion`, `kind`, `vendor`, `vendorSessionId`, `messageId` and `timestamp`. Two kinds exist:

| `kind` | One per | Fields beyond the common ones |
|---|---|---|
| `message` | user message the console sent | `initiator`, `senderName`, `senderKind`, `fromSession` |
| `turn` | message whose turn the vendor numbered (Codex) | `turnId` |

| Field | Meaning |
|---|---|
| `formatVersion` | The format version, `1` today. |
| `messageId` | A UUID the console minted for the message. It is the join key (below). |
| `initiator` | Who started the turn, from the console's one initiator vocabulary (`lib/turn-initiator.js`): `human` (text a person typed into the console's authenticated browser composer, or answered into a prompt), `scheduled`, `scheduled-now`, `loop`, `trigger` (input from `send-input`, `open-session` or a file drop). Only `human` is a person. |
| `senderName` | The sender's display name, or `null`: the person's name in multi-user mode, `Scheduled message` or `Loop` for the console's own automations, the `--from` or extracted `<agent>@<project>` name for injected input. |
| `senderKind` | How far the name can be trusted: `declared` (self-reported with `--from`), `extracted` (derived from the console's own records for a process it started), `undeclared` (the caller named nobody), `automation` (the console composed the turn itself), or `null` for a typed turn. `attested` is reserved for a sender the console verified through an identity provider (see "Identity surface"); nothing produces it yet. |
| `fromSession` | The sending session's id at its own vendor, or `null`. Given by `--from-session`, or recorded by the console for an extracted sender; the vendor's field of the same name. A navigation target, not authority. |
| `turnId` | The vendor's id for the turn this message started. |
| `timestamp` | ISO 8601, UTC, when the console recorded the message. |

**The join key.** `messageId` is stable because the console mints it once, before the message is sent, and it never changes. It reaches the vendor transcript differently per vendor:

- Claude: the console sends it as the `uuid` of the streamed user message (`SDKUserMessage.uuid`), so the transcript line for that message carries it as `uuid`. A tool matches `messageId` to the transcript line `uuid` for a message that started a turn. A message queued into a turn that is already running is persisted by the vendor as an `attachment` record instead, and its `uuid` differs: there the `messageId` is the record's `source_uuid`. A tool therefore tries `uuid` first and `source_uuid` second.
- Codex: the app-server accepts no client message id. When the turn starts the console appends a `turn` line pairing `messageId` with the app-server's `turnId`, which the rollout records as `turn_id` on that turn's events. A tool matches `turnId` to the rollout.

A message with no `turn` line (a turn that never started) has no turn to match. A tool that needs a typed Codex message to count as the person's reads `initiator`: `human` is the operator; `scheduled`, `scheduled-now`, `loop` and `trigger` are never the operator.

**Stability promise.** The location and the file naming do not change within a `formatVersion`. Within a version, fields and `kind` values are only added: a reader ignores a field or a `kind` it does not know. A field removed, renamed or changed in meaning raises `formatVersion`, and the previous location keeps being written for as long as the console says so in its release notes. A message sent before this record existed has no line; a tool treats a missing line as "sender not recorded", never as the operator. Failure to write a line is logged and never delays or fails the turn.

**Session-origin facts.** Beside the record, the console stamps the vendor's own per-turn provenance where the vendor has a field for it (see "Per-turn origin"): for Claude the message origin and `client_composed`; for Codex the single automation trigger. A tool reading the vendor's own files gets those unchanged. The record adds what the vendor's files cannot carry.

**Addressing a session.** A tool that sends input to a session can name it by who it is rather than by id. `--to` resolves live over idle over reaped and stops at the highest tier with a match (`ambiguous` when that tier holds several), and a session can carry a name, set once at open, so `<agent>@<project>/<name>` reaches exactly that session. Both are additive: a caller that uses neither is unaffected, and an older daemon refuses a named address as an unknown project. Usage (the tiers, the name rules, the flags) is documented in [AGENT-GUIDE.md](./AGENT-GUIDE.md); the internals and the migration are in "Opening sessions and sending input from outside the browser", under "Addressing: `--to`" and "Naming a session".

**Pending prompts.** `list-sessions` reports, for each session, the operator prompts it is blocked on (`pendingPrompts`: `requestId`, `kind`, `tool`, `summary`, `ageSeconds`), so a tool that supervises sessions can tell a session waiting on an answer from one that is running, without reading any console file. The field is specified in "Opening sessions and sending input from outside the browser". It is additive, read-only, and a caller that ignores it is unaffected.

### What the console consumes

| Input | From | Used for |
|---|---|---|
| The vendor's origin standard | The vendor's message origin, where the vendor persists it (for example a peer origin with `from`, `name` and `fromSession`) | The console does not depend on a vendor persisting a host-declared sender; where it does not, the record above carries the sender. |
| `--from <name>` and `--from-session <id>` | A tool launching or messaging a session through `open-session` / `send-input`, or a file-drop trigger | `declared` sender name and sending session. |
| `CLAGENTIC_CONSOLE_PROJECT` and `CLAGENTIC_CONSOLE_SESSION_ID` | The environment of a process the console started | `extracted` sender: the console resolves the pair in its own store. |
| An identity assertion | The identity provider configured in `daemon.json` (see "Identity surface") | The assertion delivered to the session; the sender becomes `attested` only when the console itself verifies one. |

### Worked example (an invented consumer)

"Tallyboard" is an invented tool that totals how many messages in a session a person typed. It never talks to the console. Given a Claude session id, it reads `~/.clagentic/console/message-senders/claude/<session id>.jsonl`, keeps the lines with `kind` `message`, and counts those whose `initiator` is `human`. To label one transcript message it looks up the line whose `messageId` equals the transcript line's `uuid`; a transcript message with no such line is shown as "sender not recorded". For a Codex thread it does the same through the `turn` lines: the rollout turn whose `turn_id` equals a line's `turnId` belongs to the `messageId` on that line. With no console on the host there are no files and Tallyboard shows the transcripts as they are; with Tallyboard absent the console writes the same lines and behaves identically. Tallyboard to be started by the console, or named in its configuration, would break the rule above and is not supported.

## YOKE Adapter Layer

YOKE (Yoke Overrides Known Engines) is the vendor abstraction. Each adapter implements the same contract (`init`, `createQuery`, etc.), so `project.js` never has to know which agent runtime is driving a session.

```mermaid
graph LR
    Project["Project Context"]
    Yoke["yoke/index.js<br/>+ instructions merger"]
    ClaudeAdapter["yoke/adapters/claude.js"]
    CodexAdapter["yoke/adapters/codex.js"]
    ClaudeWorker["claude-worker.js<br/>(OS-isolated user, optional)"]
    ClaudeSDK["@anthropic-ai/claude-agent-sdk"]
    CodexBin["codex app-server<br/>(the user's installed Codex)"]
    MCPBridge["mcp-bridge-server.js<br/>(stdio MCP for Codex)"]

    Project --> Yoke
    Yoke --> ClaudeAdapter
    Yoke --> CodexAdapter
    ClaudeAdapter --> ClaudeWorker
    ClaudeAdapter --> ClaudeSDK
    CodexAdapter --> CodexBin
    CodexAdapter --> MCPBridge
    MCPBridge -.->|HTTP /api/mcp-bridge| Project
```

**Vendor registry.** Each adapter registers one descriptor with `yoke/registry.js` (from `yoke/adapters/<name>-vendor.js`, so listing the agents never loads the adapter): its id, display name and icon, install probe and executable names, `installHint`, `loginCommand`, whether it supports per-user OS isolation (`osUsersSupported`), whether every entry point needs `runtimeEnv` (`needsRuntimeEnv`; true for Codex), the environment variables it owns for its endpoint and credentials (`ownedEnvNames` for exact names, `ownedEnvPrefixes` for whole namespaces: Claude owns every `AWS_*`, `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`, `CLOUD_ML_*`, `ANTHROPIC_VERTEX_*` and `ANTHROPIC_FOUNDRY_*` name, so a variable no list mentions is still owned; `yoke/env-ownership.js` is the one matcher), the project instruction files it reads itself, its interrupt wording, its auth check, its factory and its declared capabilities. Everything that needs to know which agents exist reads the registry: `createAdapter`, `createAdapters` and lazy creation, install detection (`yoke/install-probe.js`, whose executable-name allowlist is the registered names and which refuses any other name with `YOKE_DISALLOWED_BINARY`), auth checks, the default agent of a project (lowest `priority` among the available ones), the login command in every "not logged in" message and notification, and the agent picker. An unregistered vendor is `YOKE_UNKNOWN_VENDOR`. Adding an agent is registering a descriptor; the daemon sends the registry to every browser as a `vendor_registry` message (on connect, after warmup and after `recheck_vendors`), and the picker, the login launcher and every capability-gated control render from it.

**Capability ledger.** `yoke/interface.js` defines the capability keys once (`CAPABILITIES`): `effort`, `permissionModes`, `fork`, `rewind`, `rollback`, `sessionList`, `sessionRename`, `sessionArchive`, `sessionDelete`, `sessionImport`, `provisionalTitleSync`, `contextCompacting`, `mcpPanel`, `backgroundTasks`, `steering`, `agentInjection`, `queuedMessageCancel`, `executionPolicy` and the rest. Each descriptor declares all of them; the declaration is exposed for every registered agent whether or not it is the project default, so a Claude session in a Codex-default project is gated on Claude's capabilities. `resolveCapabilities(yoke, connection, sessionAdvertised)` (`yoke/capabilities.js`) starts from the declaration, lays a connection's `capabilityOverrides` over it (an override may widen or narrow; a key outside the ledger is an error) and finally narrows it by what the live session advertises, which can never widen. A control is enabled or disabled from these keys, never from an agent's name: an unsupported control stays visible and disabled with the one-line reason defined beside the key. Every session-facing decision (the agent-injection guard, binding a session to an agent, which permission modes a session accepts) reads the RESOLVED set for the session's agent through one accessor, `capabilitiesFor` in `lib/session-capabilities.js`, over `sm.capabilitiesByVendor`; a declaration is never read directly, and a vendor with nothing recorded has no capabilities. The resolved set of every registered agent is recorded when the bridge is created, narrowed by the live session's advertisement whenever an agent's `init()` runs (warmup, a session's first query, `get_vendor_models`, lazy creation), and the registry is re-sent to the clients when it changes. How the console drives an adapter is a different thing and is not negotiated: `perProjectRuntime` (which adapters a project creates for itself and shuts down with it) and `activityTokens` (which agents hold explicit activity tokens for their tool and thinking blocks) are traits, booleans on the descriptor read with `registry.traitOf`; they are never resolved, narrowed or overridden. `agentInjection` stays a capability: which sessions may take a named agent identity. Displays that differ per agent read the registry, not the agent's id: the ledger keys `effortLevels`, `costReporting`, `rateLimitScheduling` and `modelFamilyAliases`, and the list `terminalOnlyCommands` (built-in slash commands that only act on the agent's own terminal UI; the composer palette drops them in `lib/sdk-slash-enrichment.js`, and the Claude declaration is empty because no source names one), and the optional descriptor fields `resumeCommand` (with a `{sessionId}` placeholder), `usage` (`href`, `title`) and `accentColor`, all carried in `vendor_registry`. The seed in `lib/public/modules/vendor-registry.js` repeats the shipped agents' values only for the moment before that message arrives; `test/vendor-display-registry.test.js` fails on any other agent-id literal under `lib/public`.

**User shell command (optional, interface 0.6.0).** `QueryHandle.runUserShellCommand(command, cwd, timeoutMs, maxOutputBytes, { signal })` runs a shell command the person typed for themselves and records it in the agent's conversation without a model turn, resolving `{ exitCode, durationMs, output, truncated, timedOut, interrupted }`. It is optional (callers test for the method) and the OS-user worker handle does not have it. Claude runs the command in the console (`yoke/user-shell.js`: process-group kill on timeout or abort, output cut at a UTF-8 character boundary after any failure text, timeout disarmed once the child exits) and appends a user message with `shouldQuery: false`; `close()` records an interrupted command's entry before the message queue ends, and a command that has not exited within three seconds of the interrupt gets a "killed, outcome unknown" entry (`interrupted: true`, no exit code) before the queue ends; its real result, if it arrives later, is returned to the caller but never pushed. An abort that arrives after the shell has exited, while its output pipes drain, does nothing: it neither kills the background processes the command left behind nor marks the result interrupted. Codex sends `thread/shellCommand` with `timeoutMs`, and `yoke/adapters/codex-user-shell.js` matches every notification of the command on its turn id, so a model turn's end is delivered and a late end of an earlier command's turn is taken by id, never by count. An abort before the command's turn has started is held, with no timer, until that run's `turn/started` arrives, then the interrupt is sent; with no turn before the timeout plus a fixed margin the result says `timedOut: true`. `interrupted: true` is reported only for an interrupt the app-server accepted (or a turn it ended as interrupted); an interrupt that could not be sent or was rejected leaves it `false`. Codex runs a command only in the thread's own working directory and resolves a refusal result for any other `cwd`. See `docs/roadmaps/completed/yoke/DEVELOPER_GUIDE.md` section 7.1.

**Cross-vendor instruction merging.** On every `createQuery`, YOKE scans the project for instruction files (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, …), drops the ones the current vendor reads natively, and merges the rest into `systemPrompt`. The result: a Codex session sees `CLAUDE.md` content, a Claude session sees `AGENTS.md` content. Switching vendors does not break project context.

**Codex specifics.** Codex talks to the daemon via JSON-RPC 2.0 over its app-server's stdin/stdout (`yoke/codex-app-server.js`). Approval events, skill injection, and MCP tool calls travel as RPC messages. Built-in tools that Codex needs (ask-user, browser) are exposed through a stdio MCP bridge (`yoke/mcp-bridge-server.js`) that proxies to the daemon over HTTP.

For deeper Codex integration patterns and gotchas, see [CODEX-INTEGRATION.md](./CODEX-INTEGRATION.md).

**Sign-in panel.** A vendor login run from the "not logged in" banner opens a console terminal that the browser marks as the login tab (`startLoginCommand` stores the vendor; the next `term_created` is marked through `markLoginTerminal`). The terminal stays the engine: the login CLI runs in the PTY as before, with the PTY's own identity. Only that tab's output is read, in the browser, after xterm has parsed it: `bufferLogicalLines` (`terminal-links.js`) rejoins soft- and hard-wrapped rows with the same rules as the multi-line link provider, and `login-parser.js` applies the vendor's `loginPatterns`, regular expression sources declared in the descriptor beside `loginCommand` (`url`, optional `codePrompt`, optional `userCode` with one capture group). A vendor without `loginPatterns`, or a login that prints no URL, shows no panel. The panel (`login-panel.js`, wired by `login-tab.js`) offers Open link (new tab, `noopener`), Copy link, a code field when the login asks for a pasted code, and the displayed code with Copy when the login shows one; the code field types the code plus a newline into that terminal through the ordinary `term_input` message. The panel is removed, and the URL and code it held dropped, when the terminal exits or closes, the connection resets, or the user dismisses it. It shows the sign-in host, never the URL query. An identity note says where the login lands: in os-users mode, the user's own account; in shared-uid multi-user mode, every user of the host. There is no server-side parsing or storage of terminal output for this, and the URL query and the code are never logged or persisted (`test/login-signin-panel.test.js` checks the console, storage and store).

### The Codex the console runs

The console ships no Codex. Codex is a prerequisite the user installs (`npm install -g @openai/codex`), and the console runs that one, so the models and protocol it offers are the installed version's.

**Resolution** (`yoke/codex-binary.js`) mirrors how a Claude binary is found, minus a bundled fallback. In order, the first one found is used and is then validated by running it with `--version`:

1. `CLAGENTIC_CONSOLE_CODEX_PATH`, an absolute path an administrator sets in the daemon's environment. A value that is not absolute, names no executable file, or cannot report a version is not skipped: the agent is disabled with a message that names the variable and the path (`CODEX_OVERRIDE_INVALID`).
2. `codex` on `PATH`.
3. Common install locations: `~/.npm-global/bin`, `~/.local/bin`, `~/.volta/bin`, `~/.bun/bin`, `~/bin`, `/usr/local/bin`, `/usr/bin`, `/opt/homebrew/bin`.

The oldest supported Codex is **0.148.0** (`yoke/codex-version.js`). No Codex, or one below that, leaves the agent disabled in the picker with the reason beside it ("Codex is not installed. Install it with: npm install -g @openai/codex, then use Re-check." or "Codex 0.147.9 is too old; Clagentic: Console needs 0.148.0 or newer"). A usable Codex shows its version beside the name and its path and version in the tooltip. The registry's install probe carries that outcome (`probeInstalled` returns `{installed, detail: {path, version, source, reason}}`, sent to the browser as `installDetail`); resolutions are remembered for 30 seconds and forgotten on `recheck_vendors`. A resolution runs the binary, so it is never repeated per call.

**Version-gated protocol** (`yoke/codex-protocol.js`). The version that is running decides what the console sends; no decision reads an agent's name. The version is read from the binary's own `--version` when it is resolved and cross-checked against the `userAgent` the app-server returns from `initialize` (`<originator>/<version> (...)`; `initialize` has no version field of its own). Both are parsed defensively; when they differ the app-server's wins and the difference is logged, and a running version below the floor refuses the server. One table maps a feature to the version that has it, and an unreadable version is taken to be the floor:

| Feature | From | What the console does |
|---|---|---|
| rewind | `thread/fork` with `lastTurnId` | `thread/rollback` was removed in 0.156.0 and is never used. Its replacement, `thread/revert`, takes no expected-state argument, so it cannot be made safe against a turn another writer appends while it runs; the console does not call it either. A rewind forks the thread through the last turn before the target (named by the turn id each message records, `lib/thread-cut.js`) and moves the session to the fork, re-keying its session file to the new thread id (`rekeySession`), so the source thread is never changed. A rewind to the first message leaves the session with no thread (the next query starts one); a running turn refuses the rewind. The capability `rewind` is true for Codex and `rollback` false; `rollbackThread` rejects without sending the server anything. See CODEX-INTEGRATION.md section 13. |
| project trust | not set by the console | From Codex 0.150.0 an untrusted project supplies no project `AGENTS.md`. The console never sets project trust, for any version: Codex applies the user's own trust decisions from their Codex configuration, exactly as the Codex CLI does. See "Project trust" below. |
| `turnTrigger` | 0.151.0 | A free-text field on `turn/start`. Codex treats a turn as automated only for the value `automation_heartbeat_scheduled`; any other value, or none, is a user turn. A typed turn omits the field; every other initiator (`scheduled`, `scheduled-now`, `loop`, `trigger`) sends that value. Codex has no finer distinction, so which kind of automation started a turn is not carried to it. |
| plan tool | 0.152.0 | `tools.update_plan.enabled=true` is passed in the app-server config, or Codex does not produce plans. |

The wire-level fields above have no control to gate, so they are gated by the version table where they are sent. A descriptor may give its own one-line reason for a capability it lacks (`capabilityReasons`, sent to the browser per agent), which the control shows in place of the ledger's general one; Codex uses it for `steering`.

**Approval policy.** The default is `on-request` (`lib/codex-defaults.js`). `on-failure` is an alias of `on-request` in current Codex releases and not a variant of its own, so a saved `on-failure` and any value passed on is normalized to what it means (`normalizeApprovalPolicy`); an unrecognized value asks rather than running unattended. The picker offers `never` ("Auto") and `on-request` ("Ask"). The legacy profiles table is not read or written.

**Skills.** One list serves both agents. `sdk-skill-discovery.js` discovers from `.claude/skills` and `.agents/skills` in the user's home and in the project (a project skill beats the user's of the same name; within a level an agent's own directory beats the other's). Codex takes a skill as an input item carrying its `SKILL.md` path, so `$name` in a Codex turn is matched against the whole list; the Codex app-server is also told where Claude's skills are (`skills/list` extra roots). A skill that exists only in the other agent's directory is listed, but Claude Code does not invoke a skill from `.agents/skills` on its own.

**Project trust.** The console never sets it. Trusting a project lets Codex load that project's own configuration, which can name programs to run (an MCP server command, for example) as the daemon user, so opening a repository in the console must not imply that trust. On Codex 0.150.0 and later an untrusted project supplies no project `AGENTS.md`; the user trusts a project through Codex itself, and Codex applies that decision from the user's Codex configuration exactly as the Codex CLI does. There is no console option for it.

**Mid-session controls.** The Claude SDK's `Query` has no `setEffort`; the Claude adapter changes a running session's effort through `applyFlagSettings({effortLevel})` (`yoke/adapters/effort-control.js`, shared by the in-process handle and the worker). A QueryHandle's `setEffort` settles on the real outcome and rejects when the change did not take effect, so the bridge announces a new effort only after the query has taken it and shows the operator the failure otherwise; Codex reads its effort on the next turn. Which permission modes a session accepts is a capability: the Claude adapter lists `permissionModes` (including `dontAsk` and `auto`, which are Claude Code modes) in its declaration, the mode picker (`public/modules/mode-options.js`) offers those two only when the session's vendor declares them, and `set_permission_mode` refuses them for a session whose vendor does not. A vendor whose capabilities are not known is treated as declaring nothing.

**Setting tiers: model, mode, effort, betas, thinking, prompt expiry.** Each of these is a session field saved in the session's meta line (`buildMetaLine`, read back by `loadSessions`): `model`, `permissionMode`, `effort`, `betas` (an empty list is the choice "none"), `thinking` with `thinkingBudget`, and `promptExpiryMinutes`. A session's own value wins; the saved defaults sit behind it as `sm._savedDefaultModel`, `_savedDefaultMode`, `_savedDefaultEffort`, `_savedDefaultBetas`, `_savedDefaultThinking` and `_savedDefaultThinkingBudget`, loaded at project start from the project default, else the server default (`refreshSavedDefaults` in `lib/session-settings.js`, called by `lib/project.js`), and a project default outranks a server default. A server default change made in one project reloads the saved defaults, the mode included, of every other loaded project (`serverDefaultChanged`, then `refreshServerDefaults`), and the change never replaces the saved default of a project that has its own; no session's mode changes (only the explicit `applyToRunning` choice re-modes the sessions of the project it was made in). Effort, betas and thinking have no shared "current" field: `lib/session-settings.js` (`effectiveSessionSettings`) resolves what a session runs with and is shown, and a new session copies the saved defaults when it is created (`giveStartingSettings` in `lib/sessions.js`), so another session's pick never reaches it. At query start the order is loop settings, then the session, then the project default, then the server default, then the fallback (`lib/sdk-bridge.js`); a loop's `effort`, `thinking`, `thinkingBudget` and `betas` win. `set_effort`, `set_betas` and `set_thinking` change the viewed session only and answer that session's clients; `set_server_default_*` and `set_project_default_*` (effort, betas, thinking) save a default only, change no running session, and push to each client the config of the session it views. Every `config_state` for a session is built by `sessionConfigState` (`lib/sessions.js`); a push that describes a default model carries the model alone. The Settings default pickers show the saved defaults and never the viewed session's values: the server sends `saved_defaults` (`savedDefaultsMessage` in `lib/session-settings.js`: `{server, project}`, each the stored model, mode, effort, betas, thinking and thinkingBudget, unmerged) on connect and after any default changes, the client keeps it as `savedDefaults`, and `defaultPickerValues` (`settings-defaults.js`) picks what each page shows (the project page falls back to the server's value). The Codex approval policy, sandbox and web search follow the same tiers: session fields `codexApproval`, `codexSandbox` and `codexWebSearch` in the meta line, saved defaults `sm._savedDefaultCodexApproval`, `_savedDefaultCodexSandbox` and `_savedDefaultCodexWebSearch` (project default, else server default, read through the `onGet*DefaultCodex` callbacks, stored by `lib/codex-default-store.js`), and `getCodexConfig(session, sm)` in `lib/codex-defaults.js` resolving session, then default, then `CODEX_DEFAULTS`. `set_codex_*` change the viewed session and answer its clients with `codex_config`; `set_server_default_codex_*` and `set_project_default_codex_*` save a default only, and `saved_defaults` carries them as `codexApproval`, `codexSandbox` and `codexWebSearch`. `promptExpiryMinutes` has the same two layers: the session's value, set by an admin with `set_session_prompt_expiry`, governs the prompts raised in that session, and a session without one takes the `daemon.json` value (see "Expiry of unanswered prompts").

**Session mode and the permission settings.** A session's permission mode is its own field, `session.permissionMode`, written to the `permissionMode` member of the session's meta line (`buildMetaLine`) and read back by `loadSessions` and `resumeSession`, so a resume and a restart keep it. It is read back through the shared mode check (`lib/permission-mode-policy.js`; a refusal loads as `default` and is logged) and again, with the session's vendor, when a query starts. A new session takes the project default (`sm._savedDefaultMode`) when it is created; a session saved before the field existed takes it in `sm.adoptDefaultMode` when the project starts. Every client-facing push of a session's mode goes through `effectiveSessionMode` (`lib/sessions.js`, next to `effectiveSessionModel`): `config_state` on connect, on `switch_session`, `set_vendor`, `set_model`, `set_permission_mode`, a worker's mode change and a plan answer, and `session_switched`. A push about a default model carries no `mode`, and the client leaves its mode chip alone for a message without one. Changing the project or server default (`set_project_default_mode`, `set_server_default_mode`) updates the default only; with `applyToRunning: true` it also re-modes the project's sessions, each through the check for its own vendor, and answers the requester with `permission_mode_applied` (the count applied and each skipped session with the reason). The server-wide settings (`autoApproveReadOnly`, `openedSessionMode`, `triggerTurnOrigin`) are read by `lib/permission-settings.js` from the daemon configuration at the moment they apply and changed by an admin with `set_permission_settings` (`lib/project-permission-settings.js`). `open-session` resolves the mode a new session starts in (`resolveOpenedSessionMode`: the request's `permissionMode`, then the setting, then `acceptEdits`) in `lib/session-input.js`, which serves the IPC verb and the file drop alike; the file drop forwards no mode. `triggerTurnOrigin` is read in `lib/session-input.js` (`peerFor`) when a trigger turn is delivered; when it is `peer`, the sender (`from`, `fromSession`) is passed as one `peer` argument through `startQuery` and `pushMessage` in `lib/sdk-bridge.js` to the Claude adapter's `buildUserMessage`, and `claudeOrigin` (`lib/turn-initiator.js`) stamps `{kind: 'peer'}` for `INITIATORS.TRIGGER` only. A loop's "Approve tools automatically" is the `approveToolsAutomatically` member of its registry record (`lib/scheduler.js`), copied to `session.loop.approveTools` when each run's sessions are made and read in `handleCanUseTool`. [PERMISSION-SETTINGS.md](./PERMISSION-SETTINGS.md) is the user-facing description.

**Per-turn origin.** Who started a turn is a property of that turn, never of the session: one session can take a typed turn, a scheduled one and a typed one again. Each place that starts a turn names its initiator from one vocabulary (`INITIATORS` in `lib/turn-initiator.js`) and passes it down with the turn: `startQuery(session, text, images, linuxUser, initiator, messageId, leadMessages)` (`leadMessages` is optional: user messages of their own, each with its initiator and message id, sent before the first; a message the operator queued into a running loop is delivered this way, as `human`, ahead of the iteration message, which keeps `loop`) and `pushMessage(session, text, images, initiator, messageId)` in `sdk-bridge.js`, and `QueryHandle.pushMessage(text, images, initiator, messageId)` in YOKE (`messageId` is the optional id of the message, see "Integrating other tools"). The entry points are the WebSocket `message` frame and an answered prompt (`human`), the scheduled-input timer (`scheduled`, see "Scheduled input"), Send now on a scheduled input (`scheduled-now`), every loop iteration and loop judge (`loop`) and an external trigger (`trigger`). A turn whose entry point names none is delivered with no origin, which a vendor that distinguishes the cases reads as unattributed. The console keeps no session-level record of it, and nothing is declared per adapter: the adapter maps the initiator to the vendor's own provenance field, so any tool that reads a vendor's session files sees the same facts it sees for that vendor's own CLI. Where a vendor's transcript cannot carry a fact (the sender of an injected message; any per-message origin for Codex, whose app-server has only the one automation bit), the console publishes it in its own per-message sender record, described in "Integrating other tools".

The Claude adapter follows the Claude Agent SDK's `SDKMessageOrigin` contract. Every pushed user message is stamped: `human` is `{kind: "human"}`; every other turn uses the one automated kind the CLI accepts from a host, `{kind: "task-notification", subkind: "scheduled-trigger", fireReason}`, and is told apart by `fireReason`: `scheduled`, `manual` (`scheduled-now`), `loop`, or `trigger`. The CLI persists a host-supplied origin only when it is `human`, or `scheduled-trigger` in a process started with `CLAUDE_CODE_HOST_SCHEDULED_RUN=1`; it silently drops every other kind (for example `auto-continuation`), leaving the turn with no origin. Every turn except a typed one also carries `client_composed: true`, so the CLI delivers its text as written, with no `@path` expansion and no slash-command dispatch. The environment of every Claude process (in process, in a per-user worker, and the warmup) is the process's own, then the Settings variables, then `CLAUDE_AGENT_SDK_CLIENT_APP=clagentic-console/<package version>` and `CLAUDE_CODE_HOST_SCHEDULED_RUN=1`, the only condition under which the CLI honors a host-declared `scheduled-trigger` origin. It is set on every process, whatever turn starts it: the environment is fixed when a process starts, while turns of any initiator reach a live process (a typed turn starts it and a trigger or scheduled turn is pushed in later, within the idle window or mid-turn), and messages buffered between turns are replayed into whichever process starts next. Read from the installed CLI (2.1.296), the variable has two effects: a host-declared `scheduled-trigger` origin is honored only with it, and an oversized-attachment diagnostic event is switched off. A `human` origin is checked before the variable is consulted and is kept either way, so a typed turn in the same process still persists `human`.

The Codex adapter identifies the product in the app-server `initialize` handshake (`clientInfo.name` is `clagentic-console`, `version` the package version); that value is what Codex records as the rollout's originator. Codex carries one bit of per-turn provenance, `turnTrigger` (from Codex 0.151.0): the adapter reads the initiator from the same `pushMessage` argument the Claude adapter does and maps typed turns to no trigger and every other initiator to the automation trigger, for a Codex that has the field (see "The Codex the console runs"). On an older Codex, and for the finer distinction between kinds of automation, a Codex turn is delivered without one.

### The `!` command line (server side)

A `shell` request (`{command, requestId?}`) is handled by `lib/project-user-shell.js`, attached in `lib/project.js` ahead of the sessions handler (it also sees `stop`, which it uses and then lets the sessions handler have). The composer that sends it is not part of this section. The `!` line is human input: its refusals bound what a person may type, and none of it is offered to an agent.

**Gate order.** The first check that applies decides. Every outcome, a refusal included, is recorded in the session history (`sm.sendAndRecord`) and sent as `shell_result`, so a reconnect or replay shows it.

1. The setting is off: refused, reason `disabled`. An empty command is refused here too, reason `empty`. Only leading whitespace is stripped from the command; the rest reaches the gate and the adapter as received.
2. OS-user isolation is on: refused, reason `os_users`. No run-as-user helper exists, and the daemon's account is never used for a user.
3. The session is in plan mode: refused, reason `plan`. In multi-user mode a user without the terminal permission is refused here, reason `no_terminal`.
4. A turn or another `!` command is running: refused, reason `busy`.
5. The session has no live query: refused, reason `no_query`.
6. The query handle has no `runUserShellCommand`: refused, reason `unsupported`.
7. The permission gate: `sdk.handleCanUseTool(session, "Bash", {command})`, the function every Bash tool call goes through, never `checkToolWhitelist` alone. Modes, allow and deny rules and Allow for Session grants decide as they do for a Bash call; otherwise the permission prompt opens.

**Busy.** The session is not busy while the approval prompt is open, but a second request then is refused as `busy`. On approval the handler re-checks that no turn started during the prompt (a turn that did makes the command a `busy` refusal and leaves that turn's state alone), then sets `session.isProcessing`, the state a model turn uses, and calls `runUserShellCommand(command, cwd, timeoutMs, maxOutputBytes, {signal})`. The state is cleared when the result has been recorded, on every exit path: result, error, timeout, stop, and a failing record.

**Stop** cancels a pending approval prompt and aborts a running command through the signal; the outcome is a recorded result with `interrupted`.

**Chat during a command.** The server holds nothing. A chat send while a command runs takes the path it takes during a busy turn in `lib/project-user-message.js`.

**Settings** (`lib/user-shell-settings.js`, in `daemon.json`, read at each request): `userShellEnabled` (default on), `userShellTimeoutMinutes` (default 10) and `userShellMaxOutputKiB` (default 256). An admin changes them with `set_user_shell_settings`; every client gets `user_shell_settings` on connect and after a change.

### The `!` command line (composer side)

All client modules sit in `lib/public/modules/`: `shell-line.js` (which line is a command, how a result reads), `shell-card.js` (the result card), `shell-queue.js` (the queue of chat and `!` lines), `user-shell.js` (the wiring and the two message handlers) and `shell-settings-controls.js` (the settings page controls).

**Routing.** `sendMessage` in `input.js` reads the composer as typed. A line that starts with `!` (leading whitespace aside) and has a command after it is a `shell` request when the server's `user_shell_settings` say the mode is on; only the `!` and the whitespace after it are removed, so the tail reaches the server exactly as typed. With the mode off, with an attachment, or with nothing after the `!`, the line is ordinary chat and keeps its usual trimming.

**Sending.** A frame counts as sent only when the socket is open and takes it. A `shell` request is marked pending, and its card drawn, only after that; a chat message is recorded in the conversation only after that. A send that fails leaves the line in the composer (or, for a queued message, queued and marked "Not sent"), marks nothing pending, and so never holds later chat.

**Queue.** One ordered queue holds what is typed while the session is not free: chat and `!` lines, each shown as queued. A `!` line typed while a turn runs, while a command of the session is pending, or behind an earlier unsent entry is queued, not sent, as native Claude Code holds `!` commands until the turn ends. Entries are sent one at a time in the order typed: chat goes at once, a `!` entry only when no turn is running, and whatever is behind a `!` entry waits for its `shell_result`, whatever the outcome (result, refusal, denial, error, timeout, stop). The flush runs when the turn ends (`processing` goes false) and when a command ends. Stop on the turn does not drop the queue; it flushes when the session is idle. An entry leaves the queue only by being sent, and is drawn once, so a retry never draws it twice. The server's busy refusal stays as the concurrency backstop: a `!` refused as busy (a turn started first) goes back to the head of the queue with no card and is retried on the next idle, or, when the page already reads idle and no processing change follows, on a timer (500 ms doubling to an 8 s cap, cancelled when the queue empties or the session switches); every other refusal draws its card. After a reconnect, `history_done` redraws the running card and the queued lines and resumes the queue. The server holds nothing.

**Reload and switching.** The queue is saved in `sessionStorage`. Queued messages of a session that is no longer on screen, and everything a reload finds saved, are parked and restored to that session's composer, ahead of its draft, when it is shown; when a `!` line is among them, all of them are queued again in typed order instead, so a command never joins into one composer line. An image attached to a queued message cannot be restored to the composer, as with any draft; the restored text says so.

**Queued `!` controls and keys.** Each queued `!` entry carries three controls, labelled in words and as tall as the send button: Send now, Edit and Cancel. Cancel removes the entry; Edit removes it and puts `!<command>` in the composer (a draft already there is set aside, as for a refused command). Send now follows the one capability table in `send-now.js` (`SEND_NOW_BY_KIND`, read through `sendNowForKind`): chat is steered into the running turn when the agent has the `steering` capability and is a normal send when idle; a `!` command is never put into a turn, so its Send now is unavailable while a turn runs (aria-disabled, the reason "a command runs after the turn" in its title and stated on a tap) and, when idle, moves the entry to the head of the queue so it runs next. The table also holds the chat entry, used by queued chat (see "Queued chat" below); `QUEUED_CONTROLS_BY_KIND` beside it says whether Cancel and Edit work for each kind. Keys: Enter is unchanged. Ctrl/Cmd+Enter sets the queued `!` entries to run next (they still wait for a running turn) and sends the draft right away by the send-now path: into the running turn when the agent can take it, otherwise the unchanged refusal with the draft left in the composer; a draft that is itself a `!` line queues like Enter. Up in an empty composer takes ONE queued entry back per press, never several joined: the last queued `!` entry as one `!` line (the others stay queued; Up again takes the next) while only `!` entries are held on the page, and, with none held there, the last queued chat message (see "Queued chat"); in any other state Up keeps its behaviour. Edit, Cancel and Up put at most one entry in the composer, so one Enter is one command. The one way a composer can hold more than one entry's text is `handleSessionShown`, which joins the plain text of chat parked from a session left behind (a `!` line is never joined: it is queued again as a command) ahead of the composer's own draft; that text is already plain draft, not a queued entry. There is no send-now button in the composer; on touch, a long press of the send button with a draft ready during a turn is send-now.

**Queued chat.** Chat typed during a running turn on an agent with the `queuedMessageCancel` capability (Claude) is sent at once, with no client hold, and drawn as a queued item with the same three controls until the agent takes it in. The page mints a version-4 uuid for the message and sends it as `messageId` on the `message` frame; the server uses it as the message's id and as the SDK message `uuid`. The server records the message in the conversation, and tells other viewers, only when the agent takes it in, so a message withdrawn before then leaves no trace. The Claude CLI folds a pushed message in at its next tool-call boundary and names what it has consumed in `user_message_uuids` on its assistant, stream and result frames (an older CLI sends only `user_message_uuid`, which is the fallback); `flattenEvent` (`yoke/adapters/claude.js`) passes the list on as `userMessageUuids`, and the message processor hands it to `queued-chat.js`, which delivers each tracked id once: the server records the message and sends `message_delivered {messageId}`, and the page turns the queued item into the normal user message. Cancel, Edit and Up send `cancel_queued_message {messageId}`; the server asks the SDK to drop the queued message (`Query.cancelAsyncMessage`, the `cancel_async_message` control request: true only while the message was still in the queue; the OS-user worker answers over IPC like `rewindFiles`) and replies `queued_message_cancelled`: `cancelled` (it is never delivered; Edit and Up then put its text in the composer as one entry, a draft typed meanwhile being set aside), `already_delivered` (the server no longer tracks the message: it was consumed, cancelled before, or the id is unknown, so `message_delivered` follows only in the first case; nothing is handed back), `pending` (the SDK answered false and a false answer does not say whether the message runs, see below; the controls are disabled, the item stays queued), `unsupported` or `error` (it stays queued). Delivery and cancel are mutually exclusive: whichever the session sees first removes the tracked entry, a cancel in flight when delivery is processed answers `already_delivered` whatever the SDK said, and a later report of a cancelled id delivers nothing. Send now on a queued chat is interrupt-and-send, and sends no second copy (the table's `steer` mode for chat is the same push): the message is already in the agent's input queue, so the page sends `send_now_queued_message {messageId}` and the server calls the documented `Query.interrupt()` for the running query with the agent's queue kept (`QueryHandle.interruptKeepingQueued`; never `cancel_queued`, never `cancel_async_message` followed by a re-push, never the undocumented `SDKUserMessage.priority`; the OS-user worker answers over IPC like `cancelQueuedMessage`). The SDK keeps the queued message and runs it as the next input at once, instead of at the next tool round. Stop and its AbortController are a different path and are unchanged. The receipt (`interrupt_receipt_v1`, `still_queued`: the uuids that survive the interrupt and "WILL still run unless cancelled first") decides the item: a uuid in the list, or no receipt at all (an older CLI cannot say, and restoring the text could run it twice), marks the tracked item send-now (`queued-chat.js` `requestSendNow`); it still resolves to delivered on `message_delivered`, exactly as before. A uuid absent from the list while the item was not delivered meanwhile means nothing holds the message: the item is dropped with cause `send_now_missed`, its text goes back to the composer through the `dropped` reply with a notice, and it is never pushed again. A delivery processed before the receipt wins. The answer is `queued_message_send_now {messageId, result}`: `requested`, `already_delivered` (delivered, cancelled or untracked: no interrupt), `no_turn` (no turn runs: no interrupt, the item stays as it was), `missed`, `unsupported` or `error` (the item is drawn queued again; when the interrupt rejects, the same `error` also goes to every other page showing the session, so a page shown while the interrupt was in flight, which drew the item as sending from the tracked frame, draws it queued again). At most once: a second frame while the first is in flight, or after it, asks the agent nothing, so `interrupt()` runs once per message and the text is pushed once. Send now is bound to the query the message was pushed into: `interrupt()` reaches the session's live query, so when the entry's recorded owner is not that query (it was replaced and is still unwinding) nothing is interrupted and the answer is `no_turn`; the old query's close drops the entry as usual. After Send now the item is never drawn queued again: the page draws it as sending (no QUEUED label, no Send now, Edit or Cancel) from the press; the other pages of the session get `queued_message_send_now` with `requested`; and the `queued_message_tracked` replay (a session switch, a reload) carries `sendNow: true` for a marked item, so a redrawn item is sending too. The PR 547 idle-grace settle skips a marked item: while the receipt says the agent still holds it, the grace period's guess must not hand its text back. Interrupting a turn is not free: the SDK documents `interrupt()` as stopping the current query execution, so the running step is cut off (whether the CLI's own send-now keeps in-progress tool work is not established), and other messages queued behind it run with it as the next input; a message folded into the running turn in the same instant but not yet reported as delivered can read as a miss. The text is then restored, and when the agent reports the message consumed after all, the server keeps the missed entry only for that (`queued-chat.js`, dropped with its query) and delivers it once: the page replaces the restore notice with a "delivered after all" note, draws the message in the transcript through the normal delivery renderer (on the sending socket only; other pages take the echo), and clears the composer only while it still holds exactly the restored text, and never sends anything. The page keeps each missed record with its owning session and settles it only while that session is on screen: a delivery that arrives while another session is shown leaves that session's composer alone, and the record settles, without a second draw, once its session is shown again and its history is replayed. Codex is unchanged: it never draws a queued item, and its Send now stays `turn/steer`. A turn ending with a message still waiting is not a drop: the SDK keeps the message in the CLI's command queue (`sdk.d.ts`, the `still_queued` notes on the interrupt response: those messages "WILL run" unless cancelled, and "the drain loop ... starts the next queued turn immediately"), so it runs as the next turn, as in the native CLI, and stays tracked until `message_delivered`, a cancel, or the query closing. `cancelAsyncMessage` resolves only `response.cancelled`, and false does not tell "runs" from "dropped": the SDK also answers false for a non-representative member of a coalesced batch (its content still runs), the batch representative (the whole batch is dropped) and a held-back uuid (marked, dropped later by the drain). So a false answer is `pending`: the message, and the messages that waited with it for the same turn's batch, stay tracked as unconfirmed. An unconfirmed message ends in exactly one of three ways: delivered (a frame names it, in this turn or a later one; the end of a turn settles nothing, since the agent may run it as the next turn), dropped with cause `not_taken` (the 10 s idle grace deadline: each message has its own, armed once when it first becomes unconfirmed and not moved by a cancel resent meanwhile; it drops the message only while no turn is running, and is checked again after another grace period while one runs), or dropped with cause `closed` (the query closes, e.g. a crash or the idle reaper). Each `dropped` reply, `queued_message_cancelled` with `result: "dropped"`, carries the text. The residual: a message the SDK holds past the idle grace while the session is idle is reported dropped though it may still run, so its text comes back to the composer and the message also runs (a duplicate, never a loss). The `dropped` reply, and a `cancelled` reply, carry the message's `text`, `pastes` and `imageCount`, so the page puts the text in the composer as one entry even when it no longer holds the queued item (a session switch, a reload, a reconnect): no path loses queued chat text. A message sent with Ctrl/Cmd+Enter (`sendNow`) is not held as queued: it is recorded after its steer outcome, as before. An agent without the capability (Codex) never draws a queued item: its chat is shown as sent and recorded when sent, exactly as before, and the table marks queued-chat Cancel and Edit unavailable with the ledger's reason. What happens to a waiting message when something other than a cancel ends its wait, case by case. A rewind, or any query restart, that replaces the query while the old stream is still unwinding: every entry records the query it was pushed into (`register`'s `owner`), and the stream's `finally` calls `dropAll(session, myQueryInstance)` outside its ownership check, so the old query's messages are dropped through the `dropped` reply (cause `closed`) while a message pushed into the newer query stays tracked. A worker that dies: the worker handle's `query_error` breaks the stream and the same `finally` runs. A page reload with the daemon alive: showing a session (`switchSession`) sends `queued_message_tracked {messageId, text, pastes, imageCount, unconfirmed}` for each tracked message after the history replay, and the page draws the item again with working controls; it holds no image data, only the count, so a redrawn item hands images back as the usual note. Delivery removes a redrawn item without drawing the message a second time (the transcript gets it from the recorded history entry the server broadcasts to every socket but the sender's), except on the socket that sent the message: it gets no echo, so after a switch away and back (same socket, tracked by identity against the socket the message was sent on) the redrawn item keeps its images and draws the message itself on delivery, while a reloaded or second page (a different socket) takes the echo. A cancel from one page sends the other pages `queued_message_cancelled` with `result: "cancelled"` and no text, so they drop the item and put nothing in their composers. A daemon restart, a crash, or a query that closes with no page showing the session: the tracked messages are written to the session file's meta line as `queuedChat` (on registration, and again whenever one is delivered, withdrawn or dropped), and every `dropped` reply is parked in the session (`queued-chat.js` `park`), whether or not a page was viewing when it was sent live, because a page's socket can close before the frame arrives. Handing text back is at least once: `switchSession` sends each parked record as a `dropped` reply (cause `closed`, or `restart` when it was read back from the file, since no agent holds it any more) on every show, and clears nothing. A page that put the text in its composer sends `queued_message_ack {messageIds}`; the server validates each id with `isMessageId`, reads at most `ACK_MAX_IDS` (50) of them, ignores malformed and unknown ids, removes the named records and saves the session file only when something was removed. A record therefore leaves the session file on the ack, not on the show, so a page whose socket drops before the frame or the ack arrives loses nothing: the next page that shows the session gets the text again, and a restart reads the unacked records back as parked. The page keeps a set of the ids it has restored: a repeated `dropped` reply for an id in the set is acknowledged again but never restored a second time, and restored text only ever goes into the composer, never to the agent. A withdrawal the page wants the text from is kept the same way: `cancel_queued_message` carries `wantsText` (a boolean: true for Edit and take-back, false or absent for a plain Cancel), and only when it is true and the answer is `cancelled` does the server park the text, with cause `cancelled`, until the ack; the next show sends it as a `dropped` reply (notice: withdrawn, back in the composer). The requesting page restores the text from the `cancelled` reply, acknowledges it, and the restored-id set stops a second restore; a plain Cancel parks nothing, since its text is discarded, and its `cancelled` reply carries no text. Every reply that carries text (the live `dropped` reply, the replay on a show, a `cancelled` reply with text) also carries `sessionId`, the session's id as the page knows it; the page restores and acknowledges such a frame only while that session is shown and otherwise ignores it whole (no restore, no ack, not added to the restored-id set), so text for session A that arrives after a switch to B never lands in B's composer, and the server's kept record is sent again on A's next show. A message that the agent reports consumed after a `send_now_missed` drop is removed from the kept records, since it ran. There is no second store: the file's meta line carries the same records the tracker holds. The session loader reads the meta line to its end rather than a fixed 4 KiB, since queued text can be long. A message the agent consumed in the instant before a crash comes back as text as well as being in the history (a duplicate in the composer, never a loss). Two pages on one session, composer duplication: a `dropped` reply goes to every page on the session, so each page that holds the item, or none, puts the text in its own composer. That duplicate is accepted: the text sits in a draft that nothing sends, each page restores an id at most once even when the server sends it again, and the server never pushes the text to the agent again, so two pages cannot make a double send; only the user sending the same text from both composers can. Showing the session again (reload, reconnect, switch) clears the page's queued items before the server's `queued_message_tracked` frames draw those still waiting; the history holds what the agent took in. Optional `QueryHandle.cancelQueuedMessage(messageId)` resolves true when withdrawn, false when it was not in the queue (taken, coalesced into a running batch, held back, or unknown: false says nothing more), and rejects when the agent cannot say.

**Scheduled items.** The session's armed scheduled inputs are drawn as one row per schedule (`scheduled-outbox.js`) in the activity strip above the composer, not in the transcript. The strip (`activity-strip.js`, `#activity-strip` in `index.html`) is one summary line (the count of armed inputs and when the next fires, with the count of running background tasks); it starts collapsed at 768px and below and expanded above it, and expanding it in place shows the schedule rows and the background-task list (`background-tasks-panel.js`) with their own actions. Each row has its fire time (`countdownText`, refreshed each second), its text and two controls sized like the other queued controls, Fire now and Cancel. There is one rendering of a schedule in the composer: this row replaced the pending scheduled-message card (the schedule panel's list is a separate surface and is unchanged). The scheduled-input service stays the store and the scheduler; the page keeps nothing but the last list the server sent. The rows are the `scheduled_input_list` the server sends for the session after every change and on `scheduled_input_list_request` (sent on every session switch), so a reload, a reconnect, a switch back, a timer fire and a cancel from any surface all redraw exactly the service's pending schedules. Fire now sends `send_scheduled_now {id}` (the service's run-now path, delivered as `scheduled-now` and joining a running turn like a person's message; the service refuses a schedule already being sent, so it is delivered once) and Cancel sends `cancel_scheduled_message {id}`, which deletes the record in the service. The capability table (`SEND_NOW_BY_KIND`) holds the `scheduled` kind beside `chat` and `shell`, with the label "Fire now" for its Send now; `QUEUED_CONTROLS_BY_KIND` marks its Cancel available, and a schedule has no Edit here. A text of more than three lines, or over 280 characters, uses the shared expand/collapse of `collapsible-text.js` (the same component and rule as a delivered pushed-in message, see below): collapsed, the row shows about three lines with an ellipsis and an Expand button beside Fire now and Cancel; the whole text stays in the row and is never cut.

Fire now and Cancel carry an optional `requestId` (the page mints one per request). The server answers a request that carried one with `scheduled_request_result {requestId, id, ok}` when it was done, or with the usual `error` frame plus the same `requestId` when it was refused; a request without one is answered as before. The row that sent the request is freed by that answer, so a recurring schedule, which stays listed after Fire now, is enabled again; an `error` without the row's own `requestId` frees no row. A reconnect frees every row and asks for the list again.

**Refused command.** A refusal draws a card with an Edit action that puts the command back in the composer. A draft already there is set aside, never placed behind the `!` (where it would run as part of the command), and returns after the next send.

**Results and replay.** `shell_result` draws one card: the command, its output as text, and a status line (exit code, duration, truncated, timed out, interrupted, or the refusal or denial reason). A replayed result draws the same card and neither sends nor releases the queue; the queue resumes when the replay ends.

## Agent-runtime environment

Settings hold two environment texts of `KEY=VALUE` lines (the pages write each row as `export KEY=VALUE`): the **shared** text (`sharedEnv` on the daemon config, administrators only) and one per **project** (`envrc` on the project's record). `daemon-env-settings.js` stores them; `server.js` hands its callbacks to every project, which is how the Settings pages reach them.

Every agent-runtime start takes its environment from one builder, `lib/runtime-env.js`: the runtime's own environment first, then the shared text, then the project text (a later layer wins). The SDK bridge reads both texts fresh at each start and passes the result down as `runtimeEnv` on the YOKE call, so a change reaches the next runtime without a restart of the daemon.

**Who gets the project text.** The shared text, which only administrators write, goes to every runtime. A project's text is written by the project owner, so in multi-user mode it goes only to sessions owned by the project owner (`projectEnvApplies` in `runtime-env.js`); another user's session in the same project gets the shared text only. A list of refused names cannot make the other rule safe, because the next variable (an API base URL, a tool-options variable, a config directory) would be missing from it. A runtime that serves no one session, such as a model-list warmup, takes the project text in single-user mode only. A project with no owner, and a session with no owner, get none in multi-user mode. A worktree has no settings of its own: it uses its parent project's text and owner, and the Settings page of a worktree reads and writes the parent's. Reading or changing a project's text in multi-user mode is limited to the owner and administrators, and a change of owner removes the text, so the new owner does not inherit what the previous one wrote. Single-user mode applies the text to every session.

| Start | Where the variables are applied |
|---|---|
| Claude query in process (and its rewind query, model-list warmup) | `claude.js` sets the SDK's `options.env` to the complete environment: `process.env` with the variables laid over it |
| Claude query for an OS user | The daemon sends only the variables in `query_start`; `claude-worker.js` lays them over the worker's own (OS user's, `build-user-env.js`) environment and hands the SDK the complete result |
| Codex app-server | `codex.js` keeps one app-server per effective environment (keyed by a digest of it, never logged) and starts each with the complete environment (`CodexAppServer` `opts.env`); an operation runs on the server for its own environment, starting one if there is none (see "Codex servers" below) |

The Claude Agent SDK's `options.env` REPLACES the subprocess environment (it is not merged with `process.env`), so nothing hands it only the additions; `PATH` and `HOME` survive because the base is always the whole environment. Values are never logged (a warning names the variable and the settings layer), never sent to the browser beyond what the Settings lists show, and never written to session files.

**Protected variables.** Settings may not set or override `HOME`, `PATH`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, the loader (`LD_*`, `DYLD_*`), `NODE_OPTIONS`, `NODE_PATH`, the console's own variables (`CLAGENTIC_*`, `CLAY_*`), and every variable that makes a shell, interpreter or tool run code on its own (`BASH_ENV`, `PROMPT_COMMAND`, `PYTHONSTARTUP`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*`, `CLAUDE_CODE_PROCESS_WRAPPER`, ...). This is defense in depth for the host's integrity; what keeps one user's variables from another user's session is the ownership rule above. The list is `lib/runtime-env-keys.js`, grouped by class and compared without regard to case. It is enforced twice: a save that sets one is refused with a message naming the variable and line, and the builder drops one that is already in a saved text (and in the overlay a worker receives), with one warning per variable and layer.

**Applying a change.** A change applies to sessions started after it is saved (the Settings pages say so). A runtime that is running, or idle and still attached to its session, keeps the environment it started with and is never ended because Settings changed; the settings are read again when a runtime starts: a new session, or a session whose runtime the idle reaper ended, on its next message.

**Codex servers.** A Codex app-server's environment is fixed when its process starts, so one process cannot serve two environments. The adapter keeps one instance per environment, keyed by a digest of it (never logged), and everything that depends on the environment lives on the instance: the process and client, its model list and default model, its reference count and its init. The adapter itself holds only the working directory, the project slug, its default init options, the map of instances and the shutdown flags. One lookup resolves the instance for init, queries, model lists, and fork. The bridge always passes `runtimeEnv` on a Codex call, the overlay or `null` for no settings (the daemon's own environment); a call without it is refused, so no operation is ever served by a server of another environment. A thread operation (fork) runs on the instance for the environment the caller states, started again if the idle reclaim ended it, and never on an instance picked by thread id; when that instance cannot operate on the thread the operation fails. A rewind of a Codex session is refused before any instance is looked up (see the protocol table above) and leaves the local history as it was. The model list the project shows everyone is read only in the environment no session adds to (the warmup and the vendor switch), so one user's endpoint models are not shown to others; a session's own model list and default model come from its instance. A server nothing is using is ended by the idle reclaim: the daemon's timer (`idle-adapter-reaper.js`) asks each project context to `reclaimIdleAdapters`, which calls `shutdownIfIdle` on its adapters.

## Identity surface (contract 2.2.0)

Clagentic: Console can attach a signed **Identity Assertion** to each agent session: which actor is running, what started the turn, under which role ceiling, for how long. It is an optional, versioned feature of the console. It implements the published Identity Assertion contract (version 2.2.0, `cia` 1 and 2) from the contract's text, a JWS library (`jose`) and the contract's conformance vectors, vendored under `test/fixtures/identity-contract/v1` and `v2`, each with a pin (`scripts/vendor-identity-vectors.js`). The console contains no code of any issuer and speaks only the contract. The code is `lib/identity/`; the one hook into the session path is `lib/sdk-bridge.js` (`startQuery`).

**Off by default, and then invisible.** With no `identity` block in `daemon.json`, or `identity.provider` `none`, no identity is issued: no provider is asked, no file or directory is made, nothing is logged, the SDK is handed no extra option and the child environment is what it was without the feature, except that an inherited `CLAGENTIC_IDENTITY_DIR` is removed (see Delivery). The session record, the prompts, the titles and every message to the browser are unchanged. A test holds this (`test/identity-session-wiring.test.js`).

**One provider interface.** `obtainSession(definition, origin, rt, ctx)` returns `{ provider, dir, assertion? }` or a typed unavailability `{ unavailable, code, reason }`. `definition` is the session's persona agent, as a plain name, when it has one (the console knows no agent names); `origin` is `human`, `scheduled`, `loop` or `trigger`, mapped from the per-turn initiator (`lib/turn-initiator.js`; a turn that names no initiator is `trigger`, never `human`); `rt` is `claude-code`. `ctx.allocateDir()` makes a delivery directory as the contract's section 6 lays it out (mode 0700 owned by the session's user, `identity.jwt`, `tmp/`), so an assertion can be bound to it through its `dir` claim. The console writes any returned `assertion` into the directory, checks the directory the way a consumer would (private, owned by the session's user, no link, a regular file within the size limit, `dir` equal to the directory, `cia` 1 or 2, a known grade and an origin of that major, not expired; a `driven` assertion must be `workload` grade with an `agent:` or `runtime:` sub; an `act` chain, when present, names only `agent:` or `runtime:` actors at every depth), and refuses a session whose assertion claims the origin `human` or `driven` for a turn nobody typed.

**Three classes** (`identity.provider`):

| Class | `identity.provider` | What supplies the assertion |
|---|---|---|
| 1, an attestation provider | `gatekeeper` | An issuer reached through its published client: `identity.gatekeeper.socket` (required), `.binary` (default `gatekeeper`), `.timeout_ms`. The console runs `<binary> hook process --socket <socket> [--definition <name>] --origin <origin>` directly (no shell), reads `CLAGENTIC_IDENTITY_DIR=<dir>` from its output, and checks the directory. For a session a person started, `<origin>` is `driven`. The issuer binds the assertion to the process that runs the client, which is the console process (the launcher). The issuer derives `rt` from that process, so the console does not send it. |
| 2, the console as its own issuer | `jwks-self`, or `identity.provider_module` | `jwks-self`: the console signs with its own Ed25519 key (`identity.signing_key`, created private under `~/.clagentic/console/identity/` when left at its default; a key you named is never replaced) and publishes the public key set (`identity.jwks_path`, default `~/.clagentic/console/identity/jwks.json`). `iss` is `identity.issuer`, by default the `file://` URL of the key set, which a verifier resolves with no further setup. `identity.roles` is the role ceiling (default none) and `identity.ttl_seconds` the lifetime (default 3600, at most 43200). `identity.provider_module`: an absolute path to a module you supply (for example a workload identity API client) exporting `{ name, obtainSession, release? }`; its `name` is recorded on the session, never one of the built-in names. |
| 3, none | `none` or absent | No assertion, no variable, no change. |

`identity.spawn_root` (default `~/.clagentic/console/identity/spawn`) holds the delivery directories the console creates. It must be owned by the console's user and not writable by group or other. The console delivers an identity only to a session that runs as its own user: under per-user OS isolation, a session of another OS user gets `owner_unsupported`, no provider is asked, no directory is made for it, and the usual notice is shown.

**One owner per session start** (`lib/identity/holder.js`). Everything a single `begin()` yields has one settle-once owner, and every way the call can end goes through it: the provider answered unavailable or failed, the console stopped waiting (the owner is abandoned: its directories are removed and no new one is handed out, and a late answer or failure is settled through the same owner), the session was refused by the checks, or the lease was released. A directory the console created (`ctx.allocateDir()`) is removed at once and whole, independent of any provider promise. The console removes nothing in a directory the provider made: it is the provider's, and ends through its `release` and otherwise the issuer's own reaper. The provider's `release` is called at most once for the session it yielded, after the removal, and is never awaited (a hang or a throw is a warning). A provider module receives `ctx.unavailable(code, reason, options)` to answer that it cannot supply an identity.

**The `jwks-self` assertion never names a person.** The console is the host: its key is readable by its own user, so its assertions are attribution-grade, `grade` `harness` (an actor that exists inside a host process, asserted by that host), and carry `sub` `runtime:claude-code`, `act.sub` `agent:<definition>` (or the runtime again when there is no persona) and a `spawn` identifier. No console provider ever emits a `human:` subject or actor. That a person typed a turn is carried by the `origin` claim alone. The key set contains no private parameter.

**Delivery.** The assertion reaches the session's process through `CLAGENTIC_IDENTITY_DIR` (the contract's name), put in the child environment by `claudeProcessEnv` after Settings are laid over, so Settings cannot name another directory (the variable is protected). The variable is removed from every Claude process's environment, with or without a provider configured, and set only from the directory the console just issued, so a session never carries an identity the console did not issue for it (an inherited value would be trusted by a consumer). A session record that an earlier start left is cleared when a later start issues no identity. A process's environment is fixed at start, so the assertion's `origin` is set by the turn that starts the process; later turns of the same process are stamped with their own origin by the SDK (`turn-initiator.js`) and carry no new assertion. There is no per-command step (process transport): the process holds its assertion for its life.

**Paths.** The in-process path (`claude.js` `createQuery`) and the worker path (the OS-user worker, `claude-worker.js`) both get the directory: the daemon obtains the identity, passes `{ dir }` as `identity` on the query options, and the worker lays the variable into its own environment. Every entry point that starts a session (typed message, `open_session`, `send_session_input`, file drops, scheduled and loop turns, resume from the store) goes through `startQuery`, so each gets its own identity at process start. The temporary query for a rewind starts no agent work and gets none.

**Unavailable never fabricates.** A provider that is configured and cannot supply an identity (an issuer that cannot be reached or refuses the origin, a missing or unsafe key, a module that fails, a bad directory) leaves the session starting normally, without `CLAGENTIC_IDENTITY_DIR`, and the browser shows one `identity` warning ("Clagentic: Console could not obtain an identity for this session ..."); the same failure at that session's next start is not announced again. The notice is for faults only. The issuer in class 1 does not issue the origin `human`, so under `gatekeeper` a session a person started is requested with `--origin driven` (contract major 2): a workload assertion with a `runtime:` or `agent:` sub that names no human. `driven` is never evidence that a person is present; the per-turn origin remains the human signal. Scheduled, loop and trigger sessions are requested with their own origin, which major 1 can carry. `jwks-self` does not emit `driven`, which requires grade `workload`; for a typed session it signs origin `human` under major 1. A provider module decides what it returns.

**Codex.** One Codex server process serves many threads and an environment variable belongs to a process, so a per-session assertion cannot be told apart between threads. A Codex session therefore runs as class 3 even when a provider is configured: no assertion, no notice, and its record says `declared`. This holds under per-user OS isolation too, where Codex servers are also per Linux account.

**The session record.** A session started under a configured provider carries `identity: { provider, grade, origin }` in its session file (`gatekeeper`, `jwks-self`, a module's name, or `declared`, which is the record of a session with no assertion, with the reason in `unavailable`). Read back from disk it is rebuilt from known values only. No token, directory or key is ever stored or logged.

**End of session.** A directory the console made is removed when the query ends or fails to start (`processQueryStream`, the start failure paths). A directory a provider or issuer made is left in place. A console directory orphaned by a crash is swept by the first directory the console allocates after a restart, once it is older than any assertion could still be valid. The issuer's own reaper is unaffected.

### What an attestation provider adds, versus standalone

Every consumer of the contract works without an attestation provider: with class 2 the console declares its actor itself, labeled `harness`, and says so on every record. Pointing the console at an issuer (class 1) adds:

- **Unforgeable agent identity.** The actor is signed by an issuer the agent cannot impersonate (the issuer holds the key, not the session's user), instead of a name the console reports about itself.
- **A delegation chain** and a **role ceiling** the issuer sets, so consumers do not each keep their own list.
- **Cross-tool agreement.** Every tool that verifies the contract reaches the same answer about who acted, and each record names which provider and grade vouched for it.

Without a provider you keep self-reported names, no chain and no ceiling. That is a valid way to run; it is labeled `declared` or `harness`.

## Session Titles

The console never asks a model for a session title: no adapter, and not the bridge, has a title-generation method, and no title query is started for any vendor. A title query would be a saved agent session of its own (a transcript in the vendor's store, and the user's session hooks run for it).

The title shown for a session is, in order:

1. **The operator's rename** (`titleManuallySet`), always.
2. **The name given at open** (`sessionName`, `clagentic-console open-session --name`): an explicit title, ranked under a rename and over the CLI's title. `openSession` sets it as the title and `lib/session-ai-title.js` does not replace a title that is the session's name. The pieces that need no vendor CLI (the first-line title, the placeholder, the name rule, the restore rule) are in `lib/session-title.js`.
3. **The vendor CLI's own title.** The Claude Code CLI titles each session itself and appends `{"type":"ai-title","aiTitle":"...","sessionId":"..."}` to the session's transcript (`<claude dir>/projects/<encoded cwd>/<cli session id>.jsonl`); the last such record wins. The Claude Agent SDK's message stream has no message for it (`sdk.d.ts` declares none, and `SDKSessionInfo.summary` mixes it with the custom title and the first prompt), so the console reads the transcript: `lib/cli-transcript-title.js` scans the file backwards from its end for the newest record naming this session, and `lib/session-ai-title.js` copies it onto the console session. This runs when each turn completes (`sdk-message-processor.js`), so a title the CLI writes during a turn is shown by the end of that turn, and a newer one replaces the older. The transcript is the session owner's own (`<owner home>/.claude` in os-users mode, read by a process of the owner's account, else `CLAUDE_CONFIG_DIR` or the daemon user's `~/.claude`). The title read never writes it.
4. **The first-line title** (`deriveProvisionalTitle`, or an injected session's context note) while the transcript has no `ai-title` record yet: a new session, a session resumed from a transcript older than the CLI's titling, or a vendor with no CLI title. A session opened from outside the console with no name and no context note starts with the first line of its opening prompt, so it is never left on the placeholder.
5. **The placeholder** `External trigger`, only when the opening prompt has no text.

A session saved with the placeholder title takes its name, else the first line of its first recorded prompt, when the daemon loads it (`restoredTitle` in `lib/session-title.js`, read from the head of the session file only).

The result is stored in the session's one `title` field, so every surface that shows a title (the session picker, prompt cards, banners and push, the restart interrupt list, the CLI listings) reads it from there and none has its own source. Codex has no title of its own to use: the app-server's `thread.name` is only set by an explicit `thread/name/set` call and is absent otherwise, so a Codex session shows the first-line title until the operator renames it. Only that rename is sent to Codex (`thread/name/set`, through `setThreadName` in the Codex adapter, which a fork's carried name uses too): the first-line title is a placeholder, and an agent is sent it only when it declares `provisionalTitleSync` (Claude does, Codex does not). `migrateSessionTitles` follows the same rule, for each session's own agent.

### Managing a session in its own agent

Every call about a session's vendor record (rename, archive, unarchive, delete, and a fork) goes to the session's own agent, in the session's own runtime environment, never the project's default adapter: `lib/sdk-bridge.js` `vendorSessionOpts(session)` builds the options (the environment, only for an agent that keeps its own servers, and the owner's Linux account in os-users mode) and `callVendorSession` makes the call. It is gated on the ledger key (`sessionRename`, `sessionArchive`, `sessionDelete`) and answers `{ ran: false }` for an agent that lacks it, so a skipped call is never taken for a done one. A call that was made and failed rejects; the handler tells the client.

**Where a Claude conversation lies.** `lib/conversation-place.js` is the one place that says it: under `<home>/.claude/projects/`, in a folder named for the project's path with every link resolved and every character that is no letter or digit replaced by `-`; a name over 200 characters is cut and given a hash, and is also found by how it starts. Folders of older namings are read after those. The readers of the console's home (`lib/claude-transcripts.js` through `lib/cli-sessions.js`), the copy into an account's home and the look for a conversation id that is taken all go by it.

**Conversations as a person.** In os-users mode the Claude SDK's session functions (list, look-up, rename, fork, helper agents), the history of an import and the title read run in `lib/account-conversations-process.js`, one process per request, started through `asUser()` with the account's home by `lib/account-conversations.js`, at most three at a time for one account. Before the first request the install path and what that script loads are opened to the account by `lib/yoke/adapters/worker-access.js`, as for the worker. The console takes the answer only in the shape that was asked for, up to 64 MB and four million objects and lists, and ends the process after 60 seconds; a request past a limit fails with the reason, and a list that cannot be read is shown empty with the reason in the log. The person is the one who asks for a list or an import, else the session's owner; with nobody to act as, nothing is done. An import makes the session the asker's and private, and an id their home does not hold is not found, nor is one the console's own home holds. Only a session made from its stored record takes such an id.

**Forks.** The copy belongs to the person who forks, for every agent, and is private when the source is. It takes the source's settings file (a fork is refused when the file is gone) and no approvals. In os-users mode only the session's owner forks it (`session_switched` carries `forkRefusal` for anyone else, and the server refuses).

- **Rename.** The console title changes for every agent. The vendor call (`sessionRename`) is made on top, for the operator's rename only.
- **Archive.** `archive_session` / `unarchive_session` run the agent's own `thread/archive` / `thread/unarchive` first (`sessionArchive`); only when it succeeds does the console set the session's `archived` meta flag. The session file is kept. The sidebar (and the phone list) move an archived session into an Archived section under the main list, with Unarchive on the row and in its menu. An agent without `sessionArchive` has Archive shown disabled with the ledger's reason, and the server refuses the message with the same reason.
- **Delete.** Delete stays console-only. For an agent with `sessionDelete`, the confirmation also offers an unchecked "also delete it in the agent" choice, sent as `deleteVendorSession: true`; the agent's delete runs first and a failure keeps the session and tells the operator.
- **Pin.** The Codex app-server has no thread pin (its thread list schema carries no pinned state and there is no pin method), so there is no pin capability and Favorites stay the console's.
- **Import picker.** `list_cli_sessions` asks every loaded agent with `sessionList` (`listAllVendorSessions`), tags each row with its agent and leaves out sessions the console already has; one agent failing does not hide another's rows. A row of an agent without `sessionImport` (Codex: the console has no reader of a thread's history yet) is shown disabled with the ledger reason.

## Multi-User and OS-Level Isolation

Clagentic:Console has one account system, multi-user. Every user has an account, optional invites, an emailed one-time code, RBAC permissions, and (on Linux) an OS-level Linux account. A running daemon is always multi-user: startup migrates an install from before multi-user mode and forces it (`migrateSingleUserToMultiUser`, `lib/daemon.js`). A console with one user is the same system with one entry in the user list; while external sign-in is on, the user list is limited to one user (see "Access Control and Input Trust").

The isolation mode is a separate choice, set by whether OS-level isolation is on:

- **Shared-account.** The default. Every user's sessions, terminals and file reads run as the daemon's account; users are separated by the console's own access rules only.
- **OS-level.** Linux only. Each user is mapped to a Linux account and their agent, terminal and file access run as it.

[Security architecture and mode matrix](./security-architecture.md) states, for each of these, what is protected and who can read what.

When OS-level isolation is enabled on Linux:

```mermaid
graph TB
    Browser["Browser<br/>(authenticated as alice)"]
    Daemon["Daemon<br/>(privileged)"]
    Worker["claude-worker.js<br/>(spawned as alice)"]
    Codex["codex app-server<br/>(spawned as alice)"]
    Files["Project files"]

    Browser -->|WS msg| Daemon
    Daemon -->|spawn under<br/>alice's UID/GID| Worker
    Daemon -->|spawn under<br/>alice's UID/GID| Codex
    Daemon -->|setfacl grants<br/>alice rwx on project| Files
    Worker -->|reads/writes| Files
    Codex -->|reads/writes| Files
```

The daemon and the Claude worker talk over a private two-way pipe that is part of the worker's start call (the fourth `stdio` entry, descriptor 3 in the worker), as JSON lines. It has no name and no file, and the processes the worker starts do not inherit it.

`os-users.js` is the shared utility. It validates Linux usernames, resolves UID/GID and the account's supplementary groups (`resolveOsUserInfo` by name, `resolveOsUserInfoByUid` by uid: `getent passwd` and `id -G`), runs filesystem operations as the target user via a helper subprocess. The kernel enforces isolation: one user's agent cannot read another user's project files even if the application code has a bug.

User provisioning lives in `daemon.js` (`provisionLinuxUser`). Access to project folders is given and taken away by `project-shares.js`. Take a person off their projects before you change their Linux account, because the former account keeps its access.

**Access to a project's folder** (`lib/project-shares.js`). Each account's own files are shared by that account: `setfacl -R` runs as an account in the project's folder and sets the access and default entries of everybody who has access in one call, so the kernel leaves alone what belongs to somebody else. Who has access is asked at that moment: the owner, the people the project names, everybody with a Linux account when it is public, and the person whose session starts it.

- **When.** At an act (a project added, created, cloned, handed over or made public, a person or an account added) there is a run as the folder's owner and one as each person with access. At a person's first session in a project after a start of the console there is one as the folder's owner and one as that person. Only the first run holds up the console; the others follow one after the other for a project, each asking again who has access. Each run has 30 seconds.
- **A folder of uid 0 or of the console's account** is shared by the console itself only when every folder above it belongs to one of the two and lets no other account write, and its run names only people who have no entry on the folder yet. The people's own runs share their own files there; what root moves into such a folder later is not shared by itself. Otherwise nothing is set: hand the folder to the project's owner. Such a folder needs `getfacl` also without a link on its way. A run of the console's own that hits the time limit can leave entries on the folder itself and is then not repeated for that person: take the access away and give it again.
- **Results.** Done; done with entries left out (their number and up to five names, each with its account), which belong to accounts without access; or failed, with the reason. To share a left-out entry, give it to the project's owner with `chown`. A name with no account that can be used gets no run, and nobody else's run takes its place.
- **What the page says** (`lib/file-access-report.js`). The answer to a change of visibility, people or owner, and to add, create and clone, carries `fileAccess` when the files did not follow: who can still open them (a removal that failed, for people who may no longer open the project), who did not get them, and which entries were left as they are, with the reason. What the console lists and who may open the project change either way. Only the person who made the change is told, in one card that stays until it is closed; what the later runs add reaches their open pages as `project_file_access`. A removal counts as done when the runs under way for the folder, and for the folders inside it, have ended.
- **A failed removal is not tried again** by the console, neither at a start nor later. Solve what the card names, then add the person to the project and remove them again.
- **Removing a project from the console** takes nobody's file access away. The question before it names who can still open the files; to end their access, take them off the project first (make a public project private first).
- **Links.** The folder is found by the link rule described below (`lib/link-rule.js`; here the owner of what the path leads to is the folder's owner), held open, and otherwise nothing is started, with the reason logged. Over a link there is one more condition: no folder above any link on the way may have an access entry in force (after the mask) that lets a named account or group write, other than uid 0, the console's account or the link's owner. Default entries and entries that only read or pass through do not count. `getfacl` answers this; where it is missing or not understood, nothing is given behind a link. A project whose path goes through a link in a shared folder is added by its real path instead.
- **A folder of a person that a real group may write to** is that person's own set-up; the console does not judge it.
- **Taking access away** runs as the console over everything in the folder and removes only that person's entries. It holds also while runs that give access are under way or waiting. The owner keeps their entries when they are taken off the named people. A project in a folder inside this one gives the person their access anew at their next session there.
- A home directory is left out, except that access is revoked in one that a link leads to. When `fs.protected_hardlinks` is 0 the log says so once for each start; set it to 1.

**One spawn-as-user helper.** Every process the daemon starts as an account goes through `os-users.asUser(info, command, args, options)`, which returns `{ command, args, options }` for a `child_process` call. No other code sets `uid` or `gid` on a spawn. The sites are the Claude worker (`yoke/adapters/claude.js` `spawnWorker`), the terminal (`terminal.js`, which hands what the helper returns to the terminal's own process, see **Terminals** below), `fsAsUser`, the skill install and uninstall routes (`project-http.js`), the idle-compaction settings child (`idle-compaction-setting.js`), the project `git init` and clone (`project-bootstrap.js`, called by `daemon.js`), git for a project (`project-git.js`, `worktree.js`) and the Codex app-server (`yoke/codex-app-server.js`). The helper gives the child:

- the account's uid, gid and supplementary groups, and none of the daemon's groups. A node child started with only `uid` and `gid` already loses the daemon's groups (libuv clears the list when `gid` is set), but a node-pty child keeps them, so the terminal always goes through the group-setting path;
- an account with supplementary groups starts through `setpriv --reuid --regid --groups=<its gids>`; if `setpriv` is not on the host the spawn is refused with `OS_GROUPS_UNAVAILABLE` and nothing starts. An account with no group beyond its primary one starts with plain `uid` and `gid`;
- the minimal per-user environment of `build-user-env.js` (HOME, USER, LOGNAME, SHELL, PATH, XDG_RUNTIME_DIR and the few variables that builder passes) plus only the explicit additions a site names. The daemon's environment is never inherited.

**Terminals.** On Linux each terminal runs in a small Node process of its own (`terminal-host.js`, started by `terminal.js`) with the console's account. That process opens the pty and is the only one that holds its controlling end, so the console's process holds none and nothing the console starts can inherit one. It loads the terminal library only, and is told over its channel what to start: the shell gets the same command, environment, account, folder and size as a pty started in the console's process, and nothing of the small process. A terminal is therefore opening for a moment: what is typed and the last size reach it in order, it counts towards the limit, and the right to it is asked again before the shell starts. It is read no faster than its output is taken, which the console does once a page that reads has room; a page that takes nothing is not waited for long. A terminal ends with a hang-up, then after a short grace the shell is killed, then the small process ends. That holds when it is closed, when the console ends or restarts, and when the console is killed (the channel closes). If the small process ends by itself, its shell is ended, the page shows the terminal as ended and the console logs why. On macOS and Windows a terminal runs in the console's process.

**What is set up in an account's home.** The console does this in processes of the account, so the account's own access decides what they can change: `os-users.js` runs each as a short node script through `asUser`, from `/` and with a time limit. When a session starts, or an idle one is rewound, one process makes the session's folder under `.claude/projects` and copies in the conversation the console's account holds. The console opens that file and hands it to the process as its standard input. When the account's home holds the conversation under an older folder name, the process copies that one instead; when it already holds it where the agent reads, nothing is copied. The copy gets its name only when it is complete, and an entry that already has the name is left as it is. No process is started when the folder and the copy are there. After Claude Code has been installed for an account, one process adds the PATH line to `.zshrc` if there is one, otherwise `.bashrc`, unless it is there. A step that fails is logged with the account and the reason, and the session start or the set-up goes on. When a conversation could not be copied, the session shows that and the reason.

**Identity fails closed.** In os-users mode a session, request or connection whose owner is set but has no user record, no mapped Linux account, or whose account no longer exists is refused with a named reason (`OS_USER_RECORD_MISSING`, `OS_USER_UNMAPPED`, `OS_USER_ACCOUNT_GONE`) and nothing runs as the daemon account. `sdk-bridge.js` `startQuery` (start, resume, loops, triggers), `forkSession`, the rewind preview and execute, and the title read ask the same check; the file, terminal, settings and HTTP routes get the identity from `project.js` `getOsUserInfoForWs` / `getOsUserInfoForReq`, which throw instead of returning null; project creation and clone resolve the creator the same way. A lookup that fails for any reason other than "no such user" is `OS_USER_LOOKUP_FAILED`, surfaced as such and never reported as an unmapped user. A session with no `ownerId` at all is refused too (`OS_USER_SESSION_UNOWNED`), by the same account rule (`sessionAccount`), so turns, scheduled input, forks and rewinds are all covered by it; what the console recorded of it is still shown, and nothing of the agent's own store is read for it. A scheduled input into one is kept back with that reason. A loop's sessions have the loop's person as owner.

**Whose session an open makes** (`openSession` in `lib/session-input.js`): the owner of the console session the daemon identified as the opener, else the user named by `user` (`--user`), else nobody. An identified opener with an owner cannot name somebody else. The project's owner and administrators are never assumed. Whether that owner may take a turn is asked before a session exists, so a refused open leaves none behind; in os-users mode an open with no owner is refused. Sending has no `user`: a session keeps its own owner. At start in os-users mode the log names the pending trigger files without a user and the armed scheduled inputs into sessions without an owner.

**How a session without an owner gets one** (`lib/session-takeover.js`). Where there are several people (`severalPeople()` in `lib/project-browser.js`: users are on and more than one exists), a connection restored into such a session does not claim it, and a `message` into it is answered with `session_unowned` before anything is recorded, saved, steered or started. The page marks what it sends to be asked about (`askFirst`), and such a message is never carried out, also when the session has an owner by the time it arrives. The question carries whether a turn runs (`isProcessing`, or `streamTurnOpen` for a turn the agent started itself), whether background work runs, and the armed scheduled inputs. The session's stop reaches only a turn with `isProcessing`, so for one the agent started itself the page offers no stop and says it ends by itself; after a stop the page asks again with a marked message once the turn has ended. A background sub-agent keeps `isProcessing` set; background commands, monitors and workflows can run between turns and end with the query that taking over ends. `take_over_session` sets the owner: from a person who may read the session, while it has no owner and no turn runs, with the armed inputs the person was told of and any background work named (else it asks again), and only if a turn could run as that person. It is checked and set without a wait in between, so of two people the first gets it; an agent left waiting between turns is ended, so the next turn starts as the owner. `session_has_owner` goes to the pages that could read the session, and the page that asked then sends the message it kept (`lib/public/modules/session-takeover.js`). With one person or without users, opening or writing claims the session.

**Codex runs one app-server per mapped account.** An adapter created in os-users mode keys its app-servers by the Linux account (alongside the environment digest), so no server is shared across accounts. Each is started through `asUser` with that account's uid, gid, groups and HOME, over the account's minimal environment (the Settings variables are laid over that, never over the daemon's). A caller that names no account is refused (`CODEX_OS_USER_REQUIRED`), so no app-server is ever started as the daemon account; the account is looked up fresh at every start. An agent whose descriptor says `osUsersSupported: false` is still refused in this mode with its reason; Codex declares true.

## Access Control and Input Trust

Authorization is not opt-in per handler. One resolver (`lib/project-access.js`) answers "who is this, and may they use that project?" for every check, and an answer that cannot be given is a refusal: no lookup wired, an unknown slug, a lookup that throws, or a mode that cannot be read all deny, administrators included. A project record with no `visibility` is private; only `"public"` opens a project to everyone. A worktree has no record of its own and takes its parent's (`daemon-projects.js` `getProjectAccessRecord`).

**Authentication precedes, and is separate from, principal resolution.** `principalFor(user, { authenticated })` (and `canAccess`, `isAdmin`, `filterProjectList`, `canReadSession`, which take the same last argument) yields the implicit owner for a missing user only when the caller proved the login: `isRequestAuthed(req)` for an HTTP route, the WebSocket upgrade's cookie/ticket/login check (recorded on the connection as `_clagenticAuthenticated` and read back with `authOf(ws)`), or the local MCP bridge. Without the proof a missing user is nobody in every mode, so a route that forgets its login check refuses instead of serving the owner's data. A route that resolves a principal passes the proof it has; it never assumes one.

**External sign-in** (`lib/external-signin/`) is an optional way to sign in, off by default. Its rules are provider-neutral (`policy.js`, `settings.js`): while it is on, the user list is limited to one user bound to one provider identity (provider kind, issuer, subject; never an email), every writer that adds a user or an invite refuses through one shared check (`policy.userCreationRefusal`) and one shared 403 responder (`policy.refuseUserCreation`, used by `server-auth.js` and `server-admin.js`; `policy.refuseLocalSignIn` is its counterpart for the local routes), turning it on over more than one user is refused, and the local sign-in of the one user stays available unless the admin switches it off. Its settings, including the client secret, are in their own owner-only file, not `daemon.json`. The OpenID Connect step (`oidc.js`) is the first provider: authorization code with PKCE, state and nonce (the pending sign-in store keeps a quota per client address, so one address cannot evict another's sign-in), discovery (provider responses are read under a byte cap enforced while reading), and ID token validation with `jose` through `lib/identity/jose.js`. A successful sign-in ends in `createMultiUserSession`, so the session cookie, the phone app and the WebSocket ticket path are the ones a local sign-in uses.

**Given the proof, "no user" is decided by the daemon's mode (`users.isMultiUser()`), never by absence alone.** The single-user branch below is for a users file that explicitly says `multiUser: false`, which the daemon rewrites at startup before it serves a request; a running daemon takes the multi-user branch. In single-user mode a connection that got past the login gate carries no user record (`_clagenticUser === null`): the connection is the implicit owner, with admin rights and access to every project. In multi-user mode no user means unauthenticated and is refused. Every gate, filter and route asks the resolver instead of dereferencing the user, so a missing user never throws. A project context built without a resolver (unit harnesses) is single-user.

| Where | What it does |
|---|---|
| WebSocket upgrade, HTTP project routes, root redirect | `projectAccess.canAccess(userId, slug, proof)`; the local MCP bridge POST is the one request that carries no login. Every outcome of an upgrade answers or destroys the socket, including an unexpected error |
| `lib/project-message-gate.js`, called first by `handleMessage` | re-checks the connection's user against this project on every message; a `targetSlug` is authorized, resolved to a project that exists, and removed before any handler sees the message; a frame that is not a JSON object is dropped |
| Project lists (`projects_updated`, `info`, hub schedules) | filtered per client: `broadcastAll` turns a `projects_updated` into one filtered message per client, so no call site filters for itself |
| `GET /api/palette/search` | `appHandler` has no login check ahead of it, so the route proves authentication itself (`isRequestAuthed(req)`) before a principal is resolved; no proof is a 401 in every mode |
| Palette results, session rename, delete and search, file history | the session's own owner/visibility rule (`canReadSession`) is applied before anything is read |

**Direct messages** are between two users. Opening a conversation and adding or removing a favorite take the partner's user id in the allowed form: letters, digits, hyphens and underscores, at most 64 of them. Typing and sending take the conversation's key, which is two such ids joined by a colon, and `lib/dm.js` checks the key before it makes a file path from it, for every caller. A request to open a conversation with anything else is answered "This conversation cannot be opened."; the other messages with a malformed id or key, or a text that is not a string, store and send nothing. The partner does not have to exist any more: a user keeps reading their conversation with a removed account.

**A browser message whose handling raises an error** does not end the console or the connection. `lib/project-connection.js`, where browser messages come in, logs one line with the project, the client, the message's type and the error; the message itself is not logged, and answers the sender with an error.

**Session visibility** is set by the session's owner and by no one else. `set_session_visibility` (`canSetSessionVisibility`, `lib/project-access.js`) applies it for the owner; for a session with no owner an administrator may; for anyone else it is refused, and a refusal for a session the caller cannot read does not acknowledge that it exists. An administrator who is not the owner has no more say over an owned session than any member. The single-user implicit owner may change any session.

**A connection's bound session is re-checked on every use, not once at `switch_session`.** Visibility and ownership change after a connection has switched, so `getSessionForWs` (`lib/project.js`) answers no session when the connection's user can no longer read the one it is bound to (`canReadSession`), unbinds the connection and tells it "This session is not available." Every handler that acts on the bound session (message, user mention, history paging, stop, prompts, grants, scheduled input, shell) goes through it, so none carries its own check. Per-session delivery follows the same rule: `sendToSession` and `sendToSessionOthers` (`lib/project.js`) and the session manager's stream and activity sends (`lib/sessions.js`, through the per-client reader passed by `sendEach`) reach only connections that can read the session, and a frame sent by a connection that cannot read it goes nowhere. When the owner makes a session private, `setSessionVisibility` unbinds every other viewer at once, before the session list goes out.

Handlers that key per-session state off the bound session (the terminal-close and context-source messages, the browser tab watchers) take the session from `getSessionForWs` too, and a context-sources state is sent to that session's readers, or to the one connection when none is bound. `session_deleted` is sent per client, carrying only the ids of sessions that client could read: the session manager keeps a deleted session until the broadcast has used it.

**Presence** (`session_presence`) is built per recipient: `broadcastPresence` sends each client only the entries for sessions it can read, so a private session's id, and who has it open, are not sent to anyone else. A connection with no user record (the single-user implicit owner) is not filtered.

**Project management messages** name projects and paths that the connection's own project gate never saw, so each is judged where it is handled. `add_project`, `create_project` and `clone_project` need the `createProject` permission. In os-users mode a non-administrator may browse (`browse_dir`) and add only inside their own Linux home, and one with no Linux account may add nothing; `os-users.isInsideOwnHome` resolves symlinks and `..` before comparing. `remove_project`, `remove_project_check` and the `moveTasksTo` target go through `lib/project-removal-gate.js`: the project removed must be owned by the caller (or the caller is an administrator), the receiving project must be one the caller can reach, and a refusal carries no schedule count or name. A worktree is judged by its parent project. Ownership of a project under `/home/<user>/` in os-users mode is locked (`os-users.isOwnerLockedProject`, reported to every client as `ownerLocked`). The os-users flag is a boolean everywhere in `lib/`.

Global settings (the global CLAUDE.md, shared environment variables) are administrator-only. What those environment variables do once saved is under "Agent-runtime environment" below. The per-project environment messages act on the project the message arrived in, never on a slug the message carries.

**File policy** (`lib/project-file-scope.js`) is shared by the WebSocket `fs_*` handlers, `GET /api/file` and the watchers. The `fileBrowser` permission applies to every `fs_*` message except `fs_unwatch`. A path is resolved once, by one function that refuses non-strings, null bytes and anything outside the project after symlink resolution. In os-users mode a user with no resolved OS identity is refused; there is no fallback to a read as the daemon user. A file operation in that mode is one process of that account, running a fixed script with its request on standard input. Watches (`project-file-watch.js`) belong to the connection that opened them: a change is read as that user and sent to that connection only, and a watch ends when its connection does.

Git history, diff and file-at-commit (`lib/project-git.js`) take only hex revisions, so a client value can never be read as a git option, and only project-relative paths.

**Who git runs as.** In os-users mode git for a project runs as the account of the person who asks, with that account's uid, primary group and supplementary groups (so an account with supplementary groups needs `setpriv`): file history, diff, file at a commit, the branch list, the check for uncommitted changes, the diff of a rewind preview (as the session's owner), adding and removing a worktree, and a loop's calls (as the loop's person, see **Loops**). The caller hands the account over; without a person, or with a person whose account cannot be used, nothing starts. Outside os-users mode git runs as the daemon.

**Rewind and Clagentic: Lite.** The temporary Claude query that a rewind starts for an idle session runs in the session owner's account, after that account is given the project, as for a live query. Enrolling or unenrolling a project in Clagentic: Lite runs `clagentic-lite` in the account of the project's owner, whether a person asks or the console does it by itself, so that account has to be able to run the command (`lib/lite-run.js` is the one place that starts it; see [security-architecture.md](./security-architecture.md#3-mode-matrix)).

**Trust.** Git's own check of who owns a folder stays on, and the console never tells git to trust one. A folder of somebody else is refused until the person trusts it, as in a terminal; the refusal shows the command, `git config --global --add safe.directory <path>`. For the reads, only the `safe.directory` values of the system's and the person's git config are honoured (read as that person, never from the repository's config); nothing else of those two configs applies, so their settings do not change what the console reads. With a git older than 2.38 a folder of somebody else stays refused for the reads even after the person has trusted it. Adding and removing a worktree use the person's whole git config, as a terminal does, and a new worktree belongs to the person who adds it.

**Sharing a project in os-users mode.** Trusting a folder means trusting everybody who can write in it, because git then runs what its config names as you. The members of a shared project therefore trust each other with their accounts as far as git is used in it. A loop's files lie in the project's folder, so everybody who can write in the folder can change them. A changed text does not run unattended as somebody who has not taken it on; they can keep a loop there from running until its person has looked at it (see **A loop's text**).

**Switches.** Every call passes `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external=` and, for `diff`/`show`/`log`, `--no-ext-diff --no-textconv`. In os-users mode the reads also switch off signature display, the fetching of missing objects, the filters named in the repository's config and looking into the working files of nested repositories; the comment on each switch in `lib/project-git.js` names the git version it works from, and an older git ignores it. A filter set up in a repository's config (large file storage, for example) is therefore off for the check for uncommitted changes and for a loop's diff, where such a file can show as changed or with its stored content.

**The worktree search.** The console looks for a project's worktrees at a start and on a timer. Nobody asks for this, so it runs as the account that owns the repository, for read calls only. The repository is looked for from the project's real folder upwards, and the owner is the owner of the real `.git` entry (a folder, or the file a worktree or submodule has; the folder such a file names is left to git). The folder that holds `.git` and that entry must belong to the same account. A link on the way to it, in the project's path or `.git` itself, is followed by the link rule below. When git is not started for one of these reasons, the console logs the reason once for the project's folder, and again only when it changes or after git has started there.

**Which worktrees become projects.** A worktree is inside its project when the folder it really is, links followed, lies inside the folder the project really is; a path written with `..` is not. In os-users mode only those become projects. The search logs each other one once with its path, a registered worktree that is no longer inside is removed, and the app adds none under a directory name that leads outside. Such a worktree stays in the repository, where git commands work on it. Without os-users mode it is listed and marked as not accessible.

**The link rule** (`lib/link-rule.js`, used by the worktree search and by access to a project's folder). A link is followed when it and every folder above it, up to the root, belong to uid 0, to the console's own account or to the owner of what the path leads to. A folder of uid 0 or of the console's account must also give no write access to its group or to others. Otherwise the reason logged names the link and the folder. A link in or below a folder of root in which its group or others may write, `/tmp` for one, is therefore not followed; add the project by its real path.

**Failures are shown.** In every mode a failed git call is shown with its reason where the result would be (file history, diff, file at a commit, branch list, and the check before a loop, which asks whether to start). A folder without a repository shows nothing new.

**WebSocket origin** (`lib/ws-origin.js`): a request with no `Origin` header (CLI, relay, MCP bridge) is accepted, since the login still applies. Otherwise the origin's host and port must equal the request's `Host` header (or `X-Forwarded-Host` when `trustedProxy` is set), or the origin must be in `allowedOrigins` in `daemon.json` (for example `["https://console.example.com", "chrome-extension://<id>"]`). Scheme is compared only where the daemon knows it: it terminates TLS itself, or `trustedProxy` reports `X-Forwarded-Proto`. Extension origins are refused unless listed.

**Names that come from outside** (vendor names, tab ids, MCP server names and call ids, request ids, file names shown in the file tree) never index a plain object: tables keyed by them are prototype-less maps, vendor names are checked against the vendors the daemon can build, and a result for an extension or MCP call is accepted only from the socket the call was sent to.

### When a person's rights change

With several users, a change of a person's rights takes effect at once. After the change is saved (a user deleted, their permissions or Linux account changed, a project's visibility, allowed users or owner changed), one look (`lib/rights.js`, acted on per project by `lib/project-rights.js`) goes over everything that is open or running and reads the stores as they are. It does not need to know what changed, and a worktree project takes its parent's access. Nothing is deleted, and everything that was ended can be started again once the right is back. Nothing starts by itself.

| What the person has | When the right it needs is gone |
|---|---|
| Open pages in the project | Closed. From that moment nothing is sent to them and nothing they send is carried out. The page reconnects, or goes to a project the person may use. |
| Open pages, after a change of permissions | Stay. The next message is judged by the new permissions; file watches end with the file browser permission. |
| Running turns, open questions and background agents of their sessions | Ended. The history stays, and the session says why in one line. |
| Their sessions, afterwards | No turn starts and no files are rewound, whoever asks (composer, `send-input`, `open-session`, trigger file, scheduled text, loop). Who could read them still can. |
| Terminals and `!` commands | Closed and ended, on loss of the project or of the terminal permission. A terminal that is still opening starts no shell. |
| Loops and schedules | A running loop stops as with the Stop button. A schedule stays in the list, does not run, and says why. |
| Scheduled texts in their sessions | A repeat goes on to its next time. A single one stays, marked as not sent, and is never sent late by itself; it can be sent by hand. The automatic continue after a rate limit is removed. |
| Push notifications about the project | Not sent. A deleted person's subscriptions are removed. |
| Codex tool bridge credential | Refused; forgotten when the person is deleted. |

A person who keeps the right another way (administrator, project owner, public project, a permission that os-users mode gives) loses nothing. In os-users mode a changed or removed Linux account ends what runs as the old one. A user file or access record that cannot be read, is missing or does not parse ends nothing: the log says so, and new requests are refused until it can be read. A scheduled text or an automatic continue that falls due meanwhile is tried again shortly, and does not count as a failure.

**The page asks first.** Before an administrator or project owner removes a user, takes somebody off a project, makes a project private, gives it another owner, takes a permission away, or (in os-users mode) changes or removes a Linux account, the page says what stops and asks (`lib/public/modules/rights-questions.js`). Declined, nothing is sent and the control shows what is in force. A change that only gives something is not asked about. The permissions dialog opens on the permissions in force, as `GET /api/admin/users` gives them to an administrator, and offers nothing to save where stored permissions have no effect. The question is on the page only; the routes do not ask.

A reset or changed PIN ends the person's other logins, their unused connection tickets and their open pages, not their work. The device on which they changed it stays signed in.

A program that a turn or a terminal has detached from itself (with `nohup` or `setsid`, for example) is not found and goes on running. A Codex turn is stopped by a request to Codex, and is shown as running until it has ended ([CODEX-INTEGRATION.md](./CODEX-INTEGRATION.md#7-abort-flow)).

## HTML the console did not write

Replies, Markdown files, a loop's prompt files, plans, mentions, run output and skill pages reach the page as HTML. It is cleaned in one module, `lib/public/modules/clean-html.js`, and no other module calls the cleaning library; a test reads the page's sources to hold that.

- **Content** (`cleanContentHtml`) keeps a listed set of HTML elements and attributes. It keeps no style, id, name, `data-*` or `aria-*` attribute, the only class is a code block's `language-*`, and the only form control is a task list's read-only box. A link to another site opens in a new tab with `rel="noopener noreferrer"`; a link within this console stays in the same tab.
- **Diagrams** (`cleanDiagramSvg`) are SVG and are cleaned with the library's SVG profile.
- Without the cleaning library, showing such HTML is an error.
- **Tooltips with HTML** are set with `setHtmlTooltip` (`lib/public/modules/tooltip.js`). A `data-tip` attribute holds text.
- **Project images** are answered by `GET /api/file` with their own Content-Security-Policy (`sandbox` and `default-src 'none'`, plus inline style and `data:` images and fonts). A file opened as a page runs no script and is not of the console's origin; shown as an image it looks as it would without the policy.

## Operator Prompts

Every tool call goes through a vendor-neutral approval gate, and every other point where an agent waits on the operator (plan approval, AskUserQuestion, an MCP elicitation) uses the same machinery.

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Daemon
    participant Y as YOKE Adapter
    participant V as Vendor (Claude / Codex)

    B->>S: user message (WS)
    S->>Y: enqueue prompt
    Y->>V: forward
    V-->>Y: stream deltas + tool requests
    Y-->>S: deltas / tool_start
    S-->>B: real-time broadcast

    Note over Y,S: Approval needed
    V-->>Y: approval request
    Y->>S: prompts.open(session, kind, request)
    S-->>B: prompt_request {kind} (all WS clients)
    S-->>B: web-push to phone (if subscribed)
    B->>S: prompt_response {requestId, kind, answer}
    S->>S: prompts.respond(requestId, answer)
    S->>Y: resolve(answer)
    S-->>B: prompt_resolved (all WS clients)
    Y->>V: continue / abort tool
```

### One owner for every prompt's lifecycle

`lib/prompt-registry.js` is the only code that changes operator-prompt state, for every kind: tool permission, plan approval (ExitPlanMode), AskUserQuestion, MCP elicitation (Claude's `onElicitation` and Codex's `mcpServer/elicitation/request`), and the browser-extension commands the daemon sends a client. A kind (`lib/prompt-kinds/`) is a small adapter: its payload fields, how a response is parsed and validated against the request it answers (an unknown decision fails closed; an AskUserQuestion answer keeps only the questions asked, option labels the question offers and bounded text; elicitation content keeps only the schema's fields, each of its declared type and within its constraints, and an acceptance missing a required field, of a schema outside the supported subset (below), or approving a URL that is not http(s) is refused as `invalid`, which settles nothing and re-offers the prompt to the responder), what the vendor's callback receives for an answer, and what it receives when the prompt ends unanswered (deny for tool calls, reject for elicitation, null for extension commands). No kind keeps its own map or cleanup code. What an answer is for the two kinds the operator types into is defined once and shared with the card: `ask-user-codec.js` (chosen labels, options sharing a label as one choice, "Other" text, the tool's text-keyed answers with questions that share their text keeping every answer) and `elicitation-codec.js` (the requested JSON Schema's fields by type, required or optional, a form control's text read as a typed value, empty as absent, defaults shown only when they fit, URL requests). Each, and `own-key.js` (below), has one source: the ES module the browser is served from `lib/public/modules/prompt-kinds/`. The server loads those same files through `lib/prompt-kinds/codecs.js`, once, when the registry is first required: with `require()` where Node can load an ES module that way, else with `import()`, which the daemon awaits (`prompt-registry.js` `ready()`) before it accepts a connection. A codec that fails to load stops the daemon, and one read before it has loaded throws. `test/shared-codecs.test.js` checks that the server's modules are the browser's (same file, same module instance) and that no server copy exists. A callback whose abort signal has already fired is answered as cancelled at once and never becomes a prompt, so nothing is broadcast or recorded for it. Codex command, file-change and MCP approvals arrive through the same `canUseTool` callback as Claude's.

A prompt is `pending` until exactly one transition settles it — an answer (`resolved`) or the end of the scope that owns it (`cancelled`, with a reason). Every path that ends a prompt calls a registry transition: the WS answer (`project-prompt-responses.js`), the HTTP push answer (`project-http.js`), the parent turn's `result` (`sdk-message-processor.js`), query end (`sdk-bridge.js`'s `processQueryStream` finally), the abort signal (including an expiry relayed from a worker, and the Codex app-server clearing a request it never got an answer to), a kind's timeout, rewind, context clear, session deletion and daemon shutdown. Settling always calls the vendor's resolver once, dismisses the notification banner, and records `prompt_resolved` / `prompt_cancel` so every client — live or replaying later — sees the outcome. Every settle carries a source: an answer records its responder, a cancel one of `user` (a rewind or context clear), `timeout`, `session_end` (turn, query, session abort, close or deletion), `daemon_restart`, `worker` (an expiry relayed from a worker) or `caller:<name>` (a name the caller chose, kept verbatim). A cancel that names none, or an unknown one, is recorded as `unspecified` with a warning, never as undefined; the source is on the `prompt_cancel` event, the journal line and the replayed `promptState`. The session side effects of an answer (a plan decision's permission mode, fresh session or feedback message) are installed with `onResolved()` and run inside `respond()`, so no answer path can settle a prompt and skip them; both answer paths also apply one access rule (`lib/prompt-access.js`). Outside the registry a prompt is visible only as a frozen copy of its request (`lookup()`), never as its record or resolver.

Each journalled prompt leaves one `[prompt-registry]` journal line when it opens and one when it settles, so "was a prompt pending" and "how did it end" are answerable from the journal: project, session, request id, kind, tool name and the owning background agent (`task:<id>` or `none`), plus on a settle the decision word, whether a grant was stored, the cancel reason and the source. Never the tool input, the question, the answer or any prompt text. The source (`lib/prompt-source.js`) says who or what settled the prompt: `ws` (the connection's `clientId`, a per-connection label, and the user id), `push` (the action and user), `timeout`, or `cancel` (the reason). The registry logs it and the `prompt_resolved` event records the same source in session history; an answer whose caller names none is logged `source=unspecified` and its event carries none. Every value in these lines passes `lib/log-field.js`, which keeps a title, tool name or id that came from outside from ending a line or splitting a field.

The same discipline covers the rest of a session's lifecycle: `lib/session-input.js` logs one `[session-input]` line per `open_session` and `send_session_input` request, whichever caller made it (IPC verb or file drop), with the project, console session and result, and the reason for a refusal; a browser `resume_session` failure logs the session and reason; the idle reaper logs the sessions it skipped for an open prompt on each sweep; and every write of `session.lastActivityAt` goes through `lib/activity-clock.js`, which names the source and logs it at debug level (`CLAGENTIC_CONSOLE_DEBUG`). Console session ids repeat across projects, so lines about a query carry the project slug.

Work that must run when the process exits is registered with `lib/exit-flush.js`, which installs a single `process` `exit` listener however many project session managers register, so startup with many projects adds no `MaxListenersExceededWarning`.

Ownership decides scope. A top-level prompt ends with its turn or its query. A prompt whose tool call belongs to a tracked sub-agent (a running Task, or one that reported completion while that prompt was still open) survives the parent's turn and query boundaries, so the operator can still answer a backgrounded sub-agent after its parent finished; it ends only on an answer, its own abort, or the session or daemon ending. A `run_in_background` agent is answered at once with a launch acknowledgement, which is a launch and not an end: the Claude adapter marks it from the SDK's structured `tool_use_result` (`status: "async_launched"`, never the result text) as `asyncLaunch`, and the message processor then keeps the Task tracked and its activity token held until the agent's own terminal `task_notification` (completed, failed or stopped) or the query ending, where `releaseTurnActivity` frees every token no tracked Task owns. A session busy only through such agents is still processing (`isProcessing` derives from the held tokens), so the idle reaper skips it for as long as an agent has not sent its terminal notification, however long that agent is silent. The abort is the vendor's word that the callback is gone: the Claude SDK aborts every callback still waiting when it closes a query, the worker relay does the same when the worker's query ends or the worker cancels a callback, and the Codex adapter when the app-server clears a request or the query ends. The registry never decides on its own that a sub-agent is dead. "Allow for Session" grants are written and consulted only through the registry, keyed by `permissionGrantKey()` (the whole tool), flushed to the session file immediately, and granted only from the authenticated in-app card: the HTTP push route answers tool approvals with allow or deny only.

#### An open prompt is not idleness

The idle reaper (`startIdleReaper`, `lib/sdk-bridge.js`, 30-minute `IDLE_TIMEOUT_MS`) is started by `createProjectContext` when the project is attached, not by the first WebSocket connection, so a project reached only over IPC (open-session, send-input, scheduled input, external trigger, loop) is swept the same as one a browser uses; a second start is a no-op and `destroy()` stops the timer. It never ends a session that is processing, which includes one whose activity token is held by a launched background agent that has not sent its terminal notification (the token is released by that notification or by the query ending; a token leaked with no query is recovered by the `sweepStaleTokens` backstop). It also never ends a session with an open prompt of its own or a background agent's (`prompts.pendingCount(session) > 0`): an agent blocked on a prompt emits no stream events, so its silence is the operator's to break. It never ends a session whose own top-level stream turn is open (`session.streamTurnOpen`, set by the session's own top-level `turn_start`, whoever started the turn, and cleared at that turn's result, at query end, in `detachQuery` and when a query starts): a turn the CLI starts itself, such as the wake turn after a background task ends, sets no `isProcessing` and moves no clock until its result. A subagent's `turn_start` does not set it. The end of a background task (a `task_notification`, or a `background_tasks_changed` that drops an id) bumps the clock with source `background-task-ended`, which covers the gap before that wake turn's first `turn_start`. A top-level turn that never gets its result while the query stays open is therefore not idle-reaped; it ends at query end, by stop or interrupt, or by memory pressure. Memory pressure is `lib/memory-shed.js`'s job, not the idle timer's. When the reaper (a tracked agent whose token is no longer held) or memory shedding (which ends a session under pressure whatever it holds) does end a session that still has registered background agents, both call `announceLiveAgentReclaim` (`lib/session-reclaim.js`): the agents are named (from the Task's description or subagent type, kept in `session.taskLabels` while the Task is tracked), the session gets the durable `pendingAutoResume` marker with its reason (`idle_reap` or `memory_pressure_reclaim`), a Diagnostics-panel entry goes to the project's clients and an inline error is recorded in the session. A daemon shutdown or restart (IPC `shutdown` and `restart`, the web-UI restart, the update handoff, SIGTERM and SIGINT, an uncaught exception) all end in `shutdownProjects` -> `relay.destroyAll()` -> each project's `destroy()`, which kills every claude child. Before `destroy()` aborts a session whose query is running and still tracks background agents, it calls `announceShutdownReclaim`, which goes through `announceLiveAgentReclaim` with reason `daemon_restart` and `deferNotice`: the process is exiting and nobody is connected, so nothing is sent; `pendingAutoResume`, the reason and the agent names (`pendingAutoResumeAgents`, at most 8) are written to the session file synchronously. A session with no tracked agent, or no running query, is untouched. At the next startup `surfaceRestartReclaims` (called when the project context is created) records the inline notice naming the agents in each such session, drops the persisted names so a further restart does not repeat it, and keeps them in memory for the Diagnostics-panel entry that `restartDiagnostics` sends to the first client that connects (only for sessions that client may see): sending it spends the names, so a reload or a reconnect is not told again, and the inline transcript notice stays. The marker itself stays until the operator's first reconnect to the session consumes it. Reap, shed and shutdown share the one announcer; there is no second path.

A prompt raised by a background agent says so: its card carries "Requested by background agent ..." and its notification and push title start with the agent's name.

#### Whose prompt it is

A banner and a push reach every connected client whatever project it is viewing, and a tool request alone does not say whose it is. So every session prompt of every kind carries `label: {project, session, agent}`, built once by the registry when the prompt opens (`lib/prompt-label.js`; the project name is read through the session manager's `getProjectName`, `agent` is the Task description of the owning background agent and is empty for the session's own prompts). The card draws it above its text (`prompts.js`), the notification carries it in `meta.label` and the banner draws it (`app-notifications.js`), and every prompt push (tool permission, AskUserQuestion, elicitation) starts its body with `Project: ... | Session: ... | Agent: ...`. Each part is one bounded line, because a session title and a Task description are authored outside the console. The label rides `prompt_request`, the `prompt_pending` snapshot and history replay; a recorded request from before labels has none and is drawn as it was.

#### The Activity and Diagnostics panels

The Activity and Diagnostics buttons open the same panel, drawn by one module (`lib/public/modules/list-panel.js`) in the `#info-panels` column: a header with the title, "Clear all" and the shared close control; a list of rows, in named sections for Activity; a fixed empty-state line. It opens through `info-panel.js` and the open-menu registry, so a second press closes it, opening any other menu closes it, and outside click and Escape close it; focus returns to the button on Escape or the close control. While a panel holds nothing that can be cleared, "Clear all" stays in place, disabled. While a panel is open its column sits above the Home view, which stays open under it. At 768px and below a panel is a bottom sheet ending above the bottom bar, and the top bar with both buttons is hidden: the rows "Activity" and "Diagnostics" in the More menu press them, and focus returns to the More button. A use passes options (title, empty text, clear-all handler and what counts as clearable, the row's key and renderer, the opener) and keeps no panel chrome of its own. Rows are kept by key across a refresh, so a row waiting for an answer is not redrawn under the operator.

Activity lists the activity feed (below). One rule, `isClearable` (`activity-item.js`), decides what a person can clear: a finished item or a "not logged in" notice. A row's X and "Clear all" both send `activity_ack` for those ids, so a cleared item leaves that person's list on every device until it changes. Prompts, running and scheduled items, the available-update notice and the build-update offer end their own way. Diagnostics are page state only: its "Clear all" sends nothing, and a reload starts with an empty list.

The counts on the Activity, Diagnostics and Terminal buttons are one badge (`count-badge.js`, `.count-badge`), with the tone as its only option; the button's accessible name carries the number. The phone's More button carries the Activity count while something needs the person.

A prompt or a sign-in need also raises a banner in the toast stack as it arrives (`app-notifications.js`), built from the same card content as its row (`notification-card.js`). The stack (`overlay-stack.js`) shows at most one card at 768px and below and three above it, with a max height past which it scrolls; the oldest card that is not a prompt (a permission, question or sign-in banner, marked `data-overlay-prompt`) makes room, and a prompt is never dropped. A finished turn (`response_done`) is announced only when a person started it: `sdk-bridge.js` notes each message's initiator on the session (`turn-initiator.js` `noteTurnInitiator`) and `sdk-message-processor.js` reads it at the turn's result (`takeTurnAutomated`), so a scheduled firing, a loop iteration or an external trigger raises no banner and no push.

#### What Allow for Session grants

Allow for Session grants the whole tool for the rest of the session, for file tools (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, the Codex file-change approval) and `Bash` alike: one click, and every later call of that tool in that session skips the prompt (a grant from a `find` prompt also covers a later `rm`). `lib/grant-keys.js` builds the key, and the same key is what is stored in `session.allowedTools` (value `true`, persisted in the session meta record, so it survives a daemon restart) and what a later call is looked up by: the tool name (MCP tools already carry server and tool), or `Skill:<name>` for the Skill tool, which is one name over many skills. A new session starts with no grants. Allow for Session is offered only on an ask a session grant can answer. `sessionGrantCanAnswer` in `lib/grant-keys.js` is the one definition: an ask carrying none of `suppressAlwaysAllowRule`, `defaultToNo` and `matchedAskRule`. `handleCanUseTool`'s grant auto-answer, the response parser and the request fields read it; the browser modules cannot load that file, so the permission kind applies it and sends `noSessionGrant` on the `prompt_request`, the `prompt_pending` snapshot and the banner's `meta` when no grant can answer the ask, and the card and the banner offer Allow for Session unless that field is set. An ask the grant can answer also carries `grantCover`, the `describeGrantKey` text of the key it would store, which the card shows under its buttons. Nothing offers a grant that cannot answer the next ask, the invariant the Claude Code CLI keeps (its persistent "don't ask again" row appears only for an ask that carries rule suggestions and is not `suppressAlwaysAllowRule`; source: the CLI bundled with `@anthropic-ai/claude-agent-sdk` 0.3.318, and `sdk.d.ts` documenting `suppress_always_allow_rule` as "Hosts rendering approve options should omit any persistent-rule affordance when set"). What a grant covers is unchanged.

An `allow_always` answer that still arrives for an ask the grant cannot answer (an older client, the answer-prompt verb) is settled by the kind's parser, on every path: for `suppressAlwaysAllowRule` it is refused as `always_allow_not_offered`, as before; for `defaultToNo` or `matchedAskRule` the call is allowed once, no grant is stored, nothing is refused, and `prompt_resolved` carries `sessionGrantStored: false`.

Builds that scoped Bash grants to one command line wrote `Bash=<line>` keys. No call produces one now, so `sanitizeAllowedTools` drops them on load; the next Bash prompt asks again and Allow for Session then stores the whole-tool `Bash` key.

##### Caller shapes

Every path that can write, read or answer a grant, and the test that covers it. No row's payload is captured from a live daemon run: the tests drive the real session manager, SDK bridge, registry, notifications module and WS handlers through `test/prompt-harness-world.js` with payloads built by the test. Every row is therefore marked "pending real run after the next restart" until a real Allow for Session click is observed on the restarted daemon. Persisted meta shapes are the shapes observed on real session meta records, written into the session by the test.

| Caller shape | Test file and name | Payload | Real-run status |
|---|---|---|---|
| Browser card (`prompt_response`, `allow_always`) | `test/session-grants.test.js`: "Allow for Session on a <tool> prompt grants the whole tool: a later call on another target does not prompt" (Write, Edit, MultiEdit, NotebookEdit); "a grant from a Bash find prompt covers every later Bash call in the session, a rm included"; `test/prompt-labels-ui.test.js`: "the <layout> card offers Allow for session for every file tool as well" | synthetic | pending real run after the next restart |
| Banner action | `test/prompt-labels-ui.test.js`: "a banner offers Allow for session for any permission ask except a suppressed one"; `test/permission-hints.test.js`: "a banner offers Allow for session only for an ask that allows it, and Deny stays first for defaultToNo" and the "banner prompt_response" path of "a suppressed ask refuses allow_always on every answer path, stays pending and grants nothing" | synthetic | pending real run after the next restart |
| Push action | `test/prompt-lifecycle-logging.test.js`: "an answer from a push notification logs the push action" | synthetic | pending real run after the next restart |
| HTTP permission endpoint (`/api/permission-response`) | `test/session-grants.test.js`: "the push route still answers allow or deny only, so it never writes a grant"; `test/prompt-registry.test.js`: "the HTTP push response answers tool approvals with allow or deny only, and 404s anything else"; `test/prompt-invariants.test.js`: "an HTTP Allow for Session is refused and grants nothing; HTTP never answers a question" | synthetic | pending real run after the next restart |
| Claude vendor (`canUseTool`, with and without hints) | `test/permission-hints.test.js`: "an ask without hints keeps offering and honouring Allow for session (Claude without hints, Codex approvals)"; "a tool-permission ask relayed from a worker carries the hints through to the prompt" | synthetic | pending real run after the next restart |
| Codex Edit approval (file-change approval keyed as `Edit`) | `test/codex-file-change-grant-key.test.js`: "a single-file change set is granted as the whole Edit tool"; "a multi-file change set is granted under the same key"; `test/session-grants.test.js`: the Edit `{changes}` case of the file-tool table above | synthetic | pending real run after the next restart |
| Main-session prompt | `test/session-grants.test.js` and `test/prompt-registry.test.js`: "allow_always writes the grant through the registry and flushes it"; `test/prompt-invariants.test.js`: "Allow for Session on one skill does not approve another" | synthetic | pending real run after the next restart |
| Background-agent prompt | `test/prompt-invariants.test.js`: "a backgrounded sub-agent's prompt survives its parent's turn result and is answered exactly once"; `test/prompt-lifecycle-logging.test.js`: "a prompt raised by a background agent names the owning Task" | synthetic | pending real run after the next restart |
| Variable-carrying Bash ask, no hints, from a background agent or the main session | `test/session-grants.test.js`: "Allow for session on a variable-carrying Bash ask (no hints) answers the next ask of that shape ..." (three rows) | synthetic | pending real run after the next restart |
| Card offer by hint (`matchedAskRule`, `defaultToNo`, `suppressAlwaysAllowRule`, none) | `test/permission-hints.test.js`: "the card offers Allow for session only for an ask a session grant can answer, in a live request and a snapshot"; "the Allow for session card of an ask with no hints says what the grant covers, for a tool and for a skill" | synthetic | pending real run after the next restart |
| Banner and push offer by hint | `test/permission-hints.test.js`: "the banner offers Allow for session only for an ask a session grant can answer" (the push route answers allow or deny only, see the HTTP row) | synthetic | pending real run after the next restart |
| Stored grant versus an ask it cannot answer | `test/permission-hints.test.js`: "a stored grant never answers an ask it cannot answer, and an ask with no hints still takes one" | synthetic | pending real run after the next restart |
| `allow_always` to a `defaultToNo` or `matchedAskRule` ask (card, banner, alias, answer-prompt verb) | `test/permission-hints.test.js`: "allow_always on an ask a grant cannot answer allows once on every path, stores nothing and records it" | synthetic | pending real run after the next restart |
| Persisted meta `{Write: true}` | `test/session-grants.test.js`: "persisted {Write: true}: in force, listed as whole-tool, revocable, and the revoke is persisted" | shape observed on a real meta record, written by the test | pending real run after the next restart |
| Persisted meta `{Bash: true}` | `test/session-grants.test.js`: "persisted {Bash: true}: in force, listed as whole-tool, revocable, and the revoke is persisted" | shape observed on a real meta record, written by the test | pending real run after the next restart |
| Persisted meta `{Write: true, Bash: true}` | `test/session-grants.test.js`: "persisted {Write: true, Bash: true}: in force, listed as whole-tool, revocable, and the revoke is persisted" | shape observed on a real meta record, written by the test | pending real run after the next restart |
| Persisted #451 `Bash=<line>` key | `test/session-grants.test.js`: "a persisted #451-era Bash=<line> key is dropped on load; a whole-tool Bash grant stays and is revocable" and "a persisted Bash=<line> key alone covers nothing after load"; `test/grant-keys.test.js`: "exact-command Bash keys written by #451-era builds are dropped on load" | synthetic | pending real run after the next restart |
| Daemon restart | `test/session-grants.test.js`: "a grant survives a daemon restart, a new session starts with none" and "a revoked grant survives a daemon restart as revoked, and a held one as held"; `test/prompt-invariants.test.js`: "Allow for Session survives a daemon restart"; `test/permission-resolve-server-lr-581c2f.test.js`: "survives the idle reaper and allow_always still resolves and persists the grant" | synthetic | pending real run after the next restart |

The operator lists and revokes a session's grants from the session's context menu ("Permission grants"): `list_session_grants` is answered with `session_grants`, `revoke_session_grant {key}` removes the key through the registry (`revokeGrant`), flushes the session file at once and sends every client viewing the session the new list. The next tool call the grant covered prompts. Both messages apply the answering rule of `lib/prompt-access.js`; a refused revoke is answered to the asker as `session_grants` with an `error` and no grants, and the card keeps its rows and re-enables Revoke (the button is disabled only while a send is in flight, and a row is removed only when the server's list no longer holds the grant). There is no second grant store: the registry, `permissionGrantKey` and the session meta record are the only places grants live.

#### Presentation hints on a tool-permission ask

The Claude Agent SDK may attach three hints to an ask, and the console holds to each wherever it carries, shows or answers one. They travel from the SDK's `canUseTool` options into the prompt record on both Claude paths: in process, and over the worker IPC (`lib/yoke/adapters/permission-relay.js` builds the message in the worker and the options in the daemon, so neither side can drop a field the other carries). Codex approvals arrive through the same callback with no hints and are unchanged.

- `suppressAlwaysAllowRule`: the ask must not offer a persistent choice. The permission kind refuses an `allow_always` answer to it as `invalid` on every response path (the card and its older aliases, the notification banner), which settles nothing, writes no grant and re-offers the prompt to the responder; the HTTP push route answers allow or deny only. Leaving the button off the card and the banner is the presentation of that rule, not its enforcement.
- `defaultToNo`: the ask must not open on an approve choice. The card and the banner lead with the decline choice, mark it the default and mark no approve choice; there is no single-key approve shortcut. No Allow for Session is offered, and an `allow_always` answer that arrives anyway is allowed once with no grant stored (see "What Allow for Session grants").
- `matchedAskRule`: a rule the user wrote forced the prompt, so the user's stated intent is a human prompt. The sdk bridge's host-side auto-approvals (full auto, an autonomous loop, the read-only whitelist, an earlier Allow for session) never answer such an ask. They do not answer an ask marked `suppressAlwaysAllowRule` or `defaultToNo` with a standing approval either, since a standing approval grants more than the ask itself. The rule (bounded text, whatever shape it arrives in) is recorded on the prompt record and on the `prompt_resolved` event, and the card shows it. No Allow for Session is offered for it either, and an `allow_always` answer is allowed once with no grant stored.

The hints are request fields, so the recorded `prompt_request`, the `prompt_pending` snapshot sent on connect and the history pages all carry them, and a replayed card renders the same restrictions. The banner reads them from the notification's `meta`.

A browser-extension command (kind `extension`) is answered by the socket it was sent to and no other: `extension_result` is checked against that socket, and a `prompt_response` naming an extension command is no operator answer on any path.

The registry's state lives where readers already looked for it: one pending map per store (`session.pendingPermissions` for tool and plan approvals, `session.pendingAskUser`, `session.pendingElicitations`), `session.subagentToolOwners`, `session.activeTaskToolIds` (Task tracking), and the session manager's `permissionRequestIndex`. A requestId, message type, decision, cancel reason or kind is whatever a client sent, so every map keyed by one, on the server and in the client, is read through `own-key.js` (`ownValue()` / `hasOwnKey()`: own properties only, strings only) and written through `putOwn()`. A name every object inherits (`constructor`, `__proto__`, `toString`, ...) is no prompt and no table entry: on every answer path it gets the not-found reply (`test/prompt-hostile-request-id.test.js`).

#### Supported elicitation schemas

A form-mode elicitation is drawn and answered only when its requested schema is inside the subset MCP elicitation defines, which `elicitation-codec.js` (`schemaProblem()`) checks before anything else:

- the schema is `{type: "object", properties, required}`, optionally with `$schema`, `title`, `description` and a boolean `additionalProperties`; no schema at all asks for no fields;
- every property is flat and one of: a string (`minLength`, `maxLength`, `format` of `email`, `uri`, `date` or `date-time`), a number or integer (`minimum`, `maximum`), a boolean, or a string enum (`enum` of strings, `enumNames` naming each value); each may carry `title`, `description` and `default`.

Every keyword in the subset is enforced on the card and again on the server: lengths count characters, bounds are inclusive, formats are checked, `enumNames` label the choices, and a default is shown only when it is itself a valid answer. Nothing outside the subset is supported: nested objects, arrays, `pattern`, `oneOf` / `anyOf` / `const`, other formats, numeric enums, untyped properties and any other keyword. A schema that uses any of them is refused whole: the card draws no form, says why, and offers only Deny, and the server answers an acceptance of it as `invalid`, so no half-checked answer reaches the MCP server.

### Clients render server state, not replay order

On connect, session switch and every history page, the server sends the authoritative state of every prompt it renders: a replayed item that opens a prompt (`prompt_request`, the older `permission_request` / `elicitation_request`, or the AskUserQuestion `tool_executing` that draws its card) carries `promptState` (`pending`, `resolved` with its decision, answers or action, or `cancelled` with a reason), and still-pending prompts are re-sent as `prompt_pending`. One client module (`lib/public/modules/prompts.js`) applies every prompt message of every kind and recorded shape; `prompt-state.js` mirrors the state per `requestId` with final terminal states, so a card is a pure function of the state regardless of whether a page delivered the request before or after its outcome. Every kind shares one card shell (`prompt-card.js`: an answer moves the card to "sending" until the server confirms) and supplies only its body and answer controls (`prompt-kinds/`). The notification banner reads the same state and answers through the same state machine (`prompt-banner.js` over `prompt-card.js`: sending until the server settles the prompt, answerable again on an ack timeout or a dropped connection): the registry dismisses it on every transition, and prompt notifications are not restored after a daemon restart because no resolver survives one.

`test/prompt-invariants-random-01.test.js` to `-10` generate interleavings of every event above (one slice of the seeds per file), for every kind, across several clients and daemon restarts, and check the lifecycle invariants after each step; `test/prompt-invariants.test.js` holds the named regression scenarios. `test/prompt-kind-roundtrip.test.js` checks, for generated requests (question sets with shared labels and shared question text; schemas of every field type, required or optional, with fitting and unfitting defaults; URL requests) and generated answers of every kind, that what the operator chose on the card survives answering, settling, JSON serialization, replay and rendering unchanged; a new kind fails it until it supplies its own round-trip spec. `CLAGENTIC_CONSOLE_PROMPT_HARNESS_LIB` points its wire-level checks at another checkout's `lib/`; `npm run test:prompt-history` runs its named regression scenarios against the commits before and after each past fix, and fails unless each fails before its fix and passes after it and on the checkout.

The notify core (`lib/notify/`) fires the push, and mirrors the prompt into the activity feed (`lib/activity-feed/notify-bridge.js`), where the page draws its banner and its Needs-you row.

### Reminders for unanswered prompts

An unanswered prompt is bounded only by the expiry (see "Expiry of unanswered prompts"), 30 minutes by default and off when set to 0, so a prompt nobody sees (the session's own, or a background agent's) can pin its session until then. `lib/prompt-reminders.js` closes the gap before that: it repeats a notification at growing intervals until the prompt is answered or cancelled. It adds no channel; a reminder is a push of type `permission_reminder`; the page shows no reminder of its own, the prompt's banner and Needs-you row stand until it is answered.

**Derived, not timed.** Nothing is scheduled per prompt. A sweep (every 30 seconds, a constant) walks every project's sessions and reads their pending prompts from the prompt registry (`pendingInfo()`: request id, kind, tool, owning agent, opening time). The schedule is a function of the oldest pending prompt's age: the configured steps (5, 15 and 30 minutes by default), then one more every `repeatMinutes` (60). A session keeps how many reminders it has already sent; the next one is due when the age earns more. When the oldest prompt is answered and a newer one remains, the count follows the newer prompt's own age.

**One live reminder per session.** Each reminder replaces the last one (the push replaces the old by its tag), carries the count and the oldest age (`3 prompts waiting, oldest 47 min`) and names the waiting agents and tools. A prompt that settles (an answer, a cancel, a turn end, a session end) reaches the sweep through the feed's prompt-state hook (`onPromptStateChanged`) at once, not at the next tick: the reminder is cleared when nothing is left and recounted, without a new push, when something is. The push carries the tag `prompt-reminder-<project>:<session>`, so a device replaces it too.

**Restart.** The registry ends every prompt at shutdown, so no pending prompt, and no reminder, exists across a restart; reminders are not restored, like the prompts they accompany. A prompt that is pending again afterwards (the agent asked once more) is reminded on its own schedule from its own opening time. The sweep only reads: it never opens or settles a prompt, and the idle reaper does not consult it.

**Configuration.** `daemon.json` `promptReminders` (read on every sweep): `{ "enabled": true, "scheduleMinutes": [5, 15, 30], "repeatMinutes": 60 }`. The only numeric keys are the two intervals, and each must be at least one minute; anything malformed or smaller falls back to the default, with one warning naming the key. An admin sets it from Server Settings or `settings set promptReminders` (registry key `promptReminders`, validated by `pickSettingChange` in `lib/prompt-reminders.js`, which refuses what the sweep would otherwise replace with its default; a value equal to the default removes the key). The sweep tick is not configurable, and a `tickSeconds` key left in the file is ignored. A single session is switched off from its context menu (`set_session_prompt_reminders`, persisted in the session meta as `promptRemindersOff`; switching it off clears a live reminder).

### Expiry of unanswered prompts

The prompt registry (`lib/prompt-registry.js`) ends a prompt nobody answers, on every path that opens one: the in-process bridge, the worker relay and the Codex approval path all open through `open()`, so one bound covers all of them. No adapter keeps its own timer; the worker's former 30-second auto-deny is gone, and the `permission_expired` message the daemon still accepts from a worker is only honoured, not sent.

**Setting.** `daemon.json` `promptExpiryMinutes` (`lib/prompt-expiry.js`), read at each `open()`, daemon-wide unless the session raising the prompt has its own `promptExpiryMinutes` (same values; set with `set_session_prompt_expiry`, admin only, `null` clears it): absent means `30` minutes; `0` turns the expiry off; a positive number is that many minutes (fractions allowed in the file). A malformed value (not a number, negative, not finite, or larger than a timer can hold, about 35,000 minutes) falls back to the default with one warning naming the key. A change applies to the next prompt; a prompt already open keeps its deadline. The default was 1440 (24 hours) before: an install with no key now expires an unanswered prompt after 30 minutes.

An admin sets it in Settings, Security ("Expire unanswered prompts after (minutes)"; 0 disables expiry), or by sending `set_prompt_expiry_settings` with `{promptExpiryMinutes}` (`lib/project-prompt-expiry-settings.js`, validation and the daemon.json update in `lib/prompt-expiry-settings.js`). The API takes a whole number from 0 to 35791; anything else, and any other caller, is refused with an `error` message and nothing is saved. Saving the default (30) removes the key from `daemon.json`, like the other settings. The server answers every client with `prompt_expiry_settings` on connect and after each change. The registry reads the file's value at each `open()`, so no restart path exists.

**Which prompts.** The operator-facing kinds: `permission`, `plan`, `ask_user` and `elicitation`. A prompt that sets its own timeout keeps it (`opts.timeoutMs`, or a kind's `defaultTimeoutMs`, such as the browser extension's 3 seconds); the setting bounds only a prompt that sets none.

**On expiry.** The prompt is cancelled once with reason `expired` and source `timeout`, and the kind's fail-closed value reaches the vendor's callback: deny for `permission` and `plan`, deny for `ask_user` (the tool call is refused), and reject for `elicitation`. The card reads Expired and the banner and push are dismissed, as for any cancel. The deadline is fixed at `open()`: a reconnect, a replay or a history page does not touch it, and an answer that arrives first settles the prompt so the timer never fires. A daemon restart ends every prompt first (source `daemon_restart`).

### Notification preferences

`lib/notification-prefs.js` keeps, per user, a boolean for every (surface, category): the surfaces are the in-app banner, the sound and push; the categories are `turn_done` (a finished turn), `approval` (permission prompts, questions and elicitations), `approval_reminder`, `loop`, `messages` (DMs, mentions) and `system` (login notices). The defaults keep the behaviour from before the preferences existed: every banner and push on, the sound for a finished turn only.

- **Store.** `~/.clagentic/console/notification-prefs.json` (`CONFIG_DIR`, mode 0600), keyed by user id; a daemon without accounts uses the key `_default`. The browser receives its user's copy as `notification_prefs` on connect and after every change, on every connection of that user, so the phone and the desktop agree. Changes arrive as `notification_prefs_set` (a preset name or a per-cell patch). The first load after the upgrade offers the browser's old `notif-sound` switch once (`notification_prefs_migrate`) and only for a user with no stored copy; the browser-alert and push switches describe this browser's permission and subscription, so they stay local.
- **Presets.** "Everything", "Approval prompts only" (prompts, questions and reminders) and "Approval reminders only" (no first notice; from the first reminder on). A preset leaves `system` as it is: a lapsed login needs the operator whatever else is muted.
- **Enforcement.** Push is filtered where it is sent: `push.js` classifies each payload (`categoryOfPush`) and checks the preferences of the user each subscription belongs to, so a muted type never reaches the phone whichever caller raised it; each decision is one journal line (`[push] sending|muted type=... category=... user=...`, no payload text). The banner and the sound are decided in the browser from the same copy (`modules/notification-prefs.js`).
- **Prompt banners.** `permission_request`, `ask_user` and `elicitation` register in `lib/notify/types.js` with the banner surface, all in the `approval` category, so one per-user switch and one set of defaults (banner and push on) govern all three. An `ask_user` or `elicitation` banner is not actionable: it names the question and a click opens the session, where the prompt card answers. The registry closes it, and its push, when the prompt is answered, cancelled or expires (`closeNotifications` in `prompt-registry.js`, keyed by the tool-use id for `ask_user`). A device receives push only after it has subscribed (`push_subscribe`).
- **Muting never hides.** A notification carries its `category`; a muted banner is still added to the list and counted, so it is in the notifications panel, and a prompt's card is untouched. Only the alert, the sound and the push are suppressed.
- **Not in the list.** Build-update offers do not flow through the notification system (they are `diagnostic` messages with an action), so they are not a type here.

### Activity feed

`lib/activity-feed/` is the one server-side registry of what the console is doing, waiting on or has done. The page stores it (`modules/activity-feed-store.js`) and draws the Activity panel, its count and the prompt banners from it.

- **Item.** `{id, source, kind, slug, sessionId, requestId, audience, state, needsAttention, actionable, title, detail, dueAt, createdAt, updatedAt, expiresAt, acked}`. `source` is `prompt`, `task`, `schedule`, `trigger`, `turn`, `message` or `system`; `state` is `waiting`, `running`, `scheduled`, `done`, `failed` or `info`. Only a prompt, a sign-in need and the build-update offer set `needsAttention`. The id is deterministic (source, kind, project slug, session, and for a prompt its request id), so one event raised twice is one item: a prompt is `prompt:permission:<slug>:<session>:<request>`, a task `task:background:<slug>:<session>:<task>`, a schedule `schedule:scheduled_input:<slug>::<record>`.
- **Producers.** The notification core's `notify()` and `resolve()` are mirrored through `notify-bridge.js` (prompts, a finished turn, a loop end, a direct message, a mention, a sign-in need, the build offer, an available update): the core runs first and unchanged, so push tags, collapse, renotify and audiences are what they were. Direct hooks raise the rest: the task panel, the scheduled-input service, `session-input.js` for a trigger file, the message processor for the end of an automated turn, and `session-reclaim.js` for a reclaimed session and the restart notice. A hook never throws into its host.
- **Audience.** Asked at send time for each viewer and item (`audience.js`): the viewer may use the project (`project-access.js`), then the push audience rule (`push-audience.js`: an owned session's items go to its owner, an ownerless one to the admins, a single-user install to its one person). A session's owner is read again at send time, so a change of owner or a revoked project reaches the item without anyone updating it.
- **Wire.** `activity_snapshot` (with the server's time `at`) is sent on connect, after the notification preferences; `activity_changed {upserts, removed}` is coalesced per tick, one message per viewer, and never names an id the viewer does not hold or may not see. `activity_ack {ids}` (at most 50) acks for the user on every device.
- **Stores.** `~/.clagentic/console/activity-feed.json` holds only what has finished and is not about live state (at most 200 items, 30 days); live items are rebuilt from the thing that holds them. `~/.clagentic/console/activity-acks.json` holds each user's acks (30 days), keyed by user id, `_default` for a daemon without accounts.
- **Reclaim and restart notices.** The idle-reap and memory-shed notice goes only to the viewers who may see the session. The restart notice is told once to each person who may see the session.

## Session Storage

Sessions live at `~/.clagentic/sessions/{encoded-cwd}/{cliSessionId}.jsonl`, one JSONL line per event:

```
{"type":"meta","localId":1,"cliSessionId":"...","title":"...","createdAt":...,"vendor":"claude"}
{"type":"user_message","text":"..."}
{"type":"delta","text":"..."}
{"type":"tool_start","id":"...","name":"..."}
...
```

Append-only. At most the last line is lost on a crash. The daemon replays all session files on restart.

A session gets its conversation id from the session manager (`takeConversationId`), for a reported id, a fork, a resume and a rewind alike. An id belongs to one session of a project, and with a Linux account per person an agent's report does not take a conversation from the console's own home; a session that does not get an id keeps the one it has.

Settings are JSON in `~/.clagentic/`. The host's MCP servers live in `~/.clagentic/console/mcp.json`. Scheduled inputs live in `~/.clagentic/console/scheduled-input/{encoded-cwd}.json`, one file per project (see "Scheduled input"). The sender-side record of outbound `open-session`, `send-input` and `schedule-input create` calls, and of the console's own scheduled and loop turns, lives in `~/.clagentic/console/outbound/` (see "Opening sessions and sending input from outside the browser", "Outbound ledger").

## Multi-Project Routing

```
/                    → Dashboard (auto-redirect if only one project)
/p/{slug}/           → Project UI
/p/{slug}/ws         → Project WebSocket
/p/{slug}/api/...    → Project HTTP (push subscribe, file access, image, …)
/p/{parent}--{branch}/ → Worktree (auto-detected child of parent project)
```

Slugs are auto-generated from the directory name. Duplicates get `-2`, `-3`, etc. Worktrees are scanned by the parent slug (`daemon-projects.js`) and registered with a `parent--branch` slug pattern.

## Built-in MCP Servers

| Server | File | Provides |
|---|---|---|
| `browser` | `browser-mcp-server.js` | Open / navigate / click / screenshot / extract via the user's connected browser |

**Whose browser.** `lib/project-browser.js` holds what each connection reported (tabs, extension id, tool servers), with its person, until the connection closes, and answers which browser a session or a connection has, at the time of each use. A session's person is its owner; without one it has a browser only on a console with one user account. A person's browser is the one of their connections that reported last. The browser tools and the proxies of reported servers are made per session, when its query starts or the Codex bridge asks, and each call looks the browser up again. The tab list of a session's context sources records who added each tab; a message carries a tab only when its sender added it and has it open.

User-defined MCP servers from `mcp.json` in the data folder (the host's servers) are offered on top, each only to the projects it is switched on for, which takes the `projectSettings` permission; a browser's server never takes a host server's name. In os-users mode no host server is offered or started, and a person's own agent settings are where their servers go. See [MCP-IMPLEMENTATION.md](./MCP-IMPLEMENTATION.md#host-servers-who-gets-them).

For Codex sessions, built-in MCPs are exposed through a stdio bridge (`yoke/mcp-bridge-server.js`), which proxies tool list / call back to the daemon over HTTP at `/p/{slug}/api/mcp-bridge`. Each conversation is given its own bridge server, with a credential that stands for its session, so the list and the calls are those of that session.

For deeper MCP details, see [MCP-IMPLEMENTATION.md](./MCP-IMPLEMENTATION.md).

## Push Notifications

`push.js` generates a VAPID key pair on first run (`~/.clagentic/vapid.json`, mode 600) and uses `web-push` for delivery. Subscriptions are stored per-user.

Push fires on:
- Permission requests
- Reminders for prompts nobody has answered
- Task completion / errors
- @mentions of the user (only when the user has no live WS connection)

A user's notification preferences filter every push at send time (see "Notification preferences").

The service worker (`lib/public/sw.js`) handles incoming pushes and routes the user back to the right session on tap.

Every push shows something (`handlePush`, `lib/public/notify-sw-logic.js`). Browsers that enforce `userVisibleOnly` fail a push event that shows no notification: Safari revokes the subscription, Chrome (desktop and Android) posts its own generic "updated in the background" notice. So a push with nothing to display (a `notify_close`, a test push, an unmarked, malformed or unreadable payload) shows the minimal silent notice: a close replaces the matched notification under its tag and closes the notice after a short linger, and any other case shows one notice under a fixed tag and closes it at once. No user-agent split applies. A category the user turned off is filtered on the server before sending (`wanted` in `lib/push.js`), including its close pushes, never dropped in the worker. `test/helpers/webkit-push-contract.js` fails any push that shows nothing, per user agent.

## Client Freshness

A browser must run the client code of the daemon it is connected to, including across a restart onto a new build that keeps the same `package.json` version (consecutive betas do). Freshness is therefore keyed on a build id (`lib/client-build-id.js`): the build SHA the daemon loaded at startup, or a per-start nonce when the install has no `lib/build-sha.json`.

- `GET /sw.js` stamps the service-worker cache name with the build id, so a restart onto a new build changes the worker's bytes and the browser installs it.
- **The client files are pinned to the loaded build.** `lib/client-files.js` reads the whole `lib/public` tree into memory when the daemon starts, and `serveStatic` (`lib/server.js`), the themed routes (`/theme-core.js`, `/theme-seed.css`, `/manifest.json`), `/sw.js` and `/api/themes` serve only that set and the bundled themes read at the same time (`lib/theme-seed.js`). An `npm install` without a restart therefore cannot hand an old server a newer client that needs a route the old server lacks; the browser keeps the loaded build's client, including the restart-to-update offer, until the daemon restarts onto the new build. Cost: the tree is held in memory (about 3 MB, 205 files). A file added to `lib/public` after start is not served. `test/client-files-pinned.test.js` swaps an installed copy under a running server and requests every route.
- **Page-start libraries are served from the build's own dependencies.** The ten scripts and the stylesheet `lib/public/index.html` loads before `app.js` (DOMPurify, highlight.js, Lucide, Twemoji, Mermaid, qrcode-generator, xterm.js and its fit, web-links and WebGL addons) are exact-pinned dependencies in `package.json` and `package-lock.json`, never a CDN tag. `lib/vendor-assets.js` is the only route to them: a fixed table from a URL name under `/vendor/` to one file in one package, read once at startup (a missing or unreadable file stops the start and names it). `serveStatic` calls it first, so the files are served ahead of the login gate like the rest of the shell. A request path is only a key of that table, never joined onto a directory: any other path under `/vendor/` (unknown, `..`, encoded traversal) is a 404 and reads nothing. A production start runs from the release copy, which holds its own `node_modules`, so an install cannot change these bytes under a running daemon. The files are answered `Cache-Control: no-cache` with a strong `ETag` hashed from their bytes, and a request whose `If-None-Match` matches gets a 304 with no body, so a browser revalidates on each load, takes a new version at once and does not download an unchanged file again. Adding a library means one `npm install --save-exact`, one table row and one `index.html` tag, in load order. Assets that modules fetch at run time (emoji SVGs, file icons, fonts) are not part of this set. `test/vendor-assets.test.js` requests every row, the refused paths and the lockfile pins.
- The WebSocket `info` message and the authenticated `GET /info` carry `buildId`. The client remembers the id its page booted with; a different id on any connect, including a reconnect while the tab stayed open, reloads the page, or shows a banner when there is unsent input a reload would drop (`lib/public/modules/build-guard.js`).

## Colour: one source, one derivation

A colour for a theme is decided in exactly one place: the theme file (`lib/themes/clagentic-dark.json`, `clagentic-light.json`, or a custom file in the console home, format in `docs/guides/THEMES.md`). One function turns a theme into every colour the console draws: `deriveVars` in `lib/public/theme-core.js`, with `deriveTerminalTheme` and `deriveMermaidVars` beside it. It is a plain script so that Node (`require`) and the browser share the one copy; the browser's handle on it is `lib/public/modules/theme-colors.js`.

Three readers apply it, and none holds a colour of its own:

- **Before scripts run.** The server builds `/theme-seed.css` from the two bundled files (`lib/theme-seed.js`): a root block for Dark, a `light-theme` block, and a system-light block for a visitor with no script. The shell links it before the first-paint script in `index.html`, which only puts the mode class on `<html>` (stored mode, else the system preference; a chosen custom theme paints from its cached variables). The same module fills in the manifest colours, the offline page of the service worker (`GET /sw.js`) and the variables of the sign-in and setup pages (`lib/pages.js`).
- **After scripts load.** `modules/theme.js` applies `deriveVars` of the active theme to `<html>`, and rebuilds the terminal and Mermaid (`base` theme) colours from it.
- **`base.css`** declares no colour.

The client holds no copy of the palettes: `modules/theme-colors.js` takes them from `ClagenticThemeCore.builtin`, which the server appends to `/theme-core.js` from the theme files (`lib/theme-seed.js`, the way it builds `/theme-seed.css`) and which the script reads from the files itself under Node. `test/theme-palette.test.js` fails if a palette value appears in any shipped script, page or manifest. The same test checks that every variable the frontend reads is defined in both themes and in a custom theme, that Dark and Light equal `docs/brand/BRAND.md`, and that text and boundary pairs meet WCAG AA.

## Conversation layout and width

There is one conversation layout. The viewer's own typed messages are on the right; every other speaker (the assistant, input another agent or session injected, an automation, another person) is on the left. The old bubble/channel switch is gone: no source reads a layout mode (`test/chat-width.test.js` fails if one does).

- **One header line.** `modules/message-header.js` (`buildMessageHeader`) is the only place a message header is built: avatar, name, label, time, the collapse control and the copy/fork/rewind actions on one line of `--msg-header-height`. The own side is the same line mirrored by CSS (`.msg-header-own`, `row-reverse`). Options (`side`, `showAvatar`, `compact`, `nameColor`, `extras`, `control`, `actions`) adapt it; nothing forks it. The transcript, the permission card and `mention.js` all use it.
- **Own header.** `modules/message-participants.js` counts the different people who have typed in the transcript on screen (agents and injected input never count). The renderer puts `.multi-human` on `#messages` once two have; until then CSS shows only the time on the viewer's own header. A transcript reset clears the count.
- **Assistant identity.** `modules/assistant-identity.js`: a session cast as a named agent (`agentName` of `session_switched`, kept as `currentAgentName` in the store) shows that agent and its avatar from `agent-avatar.js`; a session with no agent shows the vendor.
- **Width.** The per-user setting `chatWidth` is `compact` (640 px), `comfortable` (820 px, the default), `wide` (1040 px) or `full` (the pane). It is stored on the user (`lib/users-preferences.js`, list in `lib/chat-width.js`), reported by `GET /api/profile`, set by `PUT /api/user/chat-width`, and applied like the theme: cached in `localStorage` for first paint (`index.html` sets `data-chat-width` on `<html>` before any module loads), then reconciled with the profile at load by `modules/chat-width.js`, so another device's choice applies without opening Settings. A choice applies at once, with no reload. `css/base.css` turns the attribute into `--content-width`, which every message type and the composer read; above 768 px only, a phone is always full width. The Appearance choice is one component (`modules/chat-width-choice.js`) used by the Settings page, which the phone Settings list opens as its Appearance section.
- **Server default.** `clagentic-console settings set chatWidth <step>` sets the width a person gets until they choose their own; their own choice always wins. It applies the next time a page loads.
- **Avatars in session list.** The per-user boolean `sessionListAvatars` (default on) puts the agent's avatar, 20 px and round, in place of the generic agent badge on a session run by a named agent, in the desktop sidebar, the phone chat list and Recent Sessions (the name pill stays there). Off shows the badge as before. The avatar is the shared `agent-avatar.js` resolver through `modules/session-list-avatars.js`, so an agent with no picked image shows the resolver default and a roster change repaints the rows. The setting is stored on the user (`lib/users-preferences.js`), reported by `GET /api/profile`, set by `PUT /api/user/session-list-avatars`, cached in `localStorage` for first paint and reconciled at load like the width; saves go through `modules/serialized-save.js`, the one serialized write the width also uses. `clagentic-console settings set sessionListAvatars <true|false>` sets the default for a person who has not chosen. The switch is in the Appearance section of the Settings page, which the phone Settings list opens.
- **Migration.** On start the server rewrites each stored `chatLayout` once: `bubble` becomes `comfortable`, `channel` becomes `full`, with no prompt; a user who never chose keeps no value and gets the default. The browser maps its own stale `clagentic-wide-view` the same way, once.
- **One working indicator.** The transcript footer (`.activity-inline`, driven by `store.processing`) is the only one; the channel layout's separate pre-thinking dots are gone, and the permission prompt has one (conversational) form.

## Settings navigation (phone)

On a phone, settings are one place reached one way: **More, Settings, a section**. The More sheet holds the tools and one Settings entry; no setting is edited in the sheet.

- **`modules/settings-hub.js`** is the Settings list (`#settings-hub`). It lists the areas the user may use, each with its sections: Personal (User Settings), Project (the open project) and Server. Choosing a section opens that area's panel on it. The panel's Back bar returns to the list; the list's own Back leaves Settings.
- **`modules/settings-nav.js`** is the shared component: `readNavGroups` reads an area's sections from its desktop section list in `index.html` (so names, order and grouping equal desktop's by construction), `renderSettingsNav` draws the list, `mountSettingsBack` adds the Back bar each panel shows on a phone. Per-use options (selectors, danger class, area titles) are arguments, not forks. It replaced the section pill and "Jump to setting" overlay copied into Server and Project Settings and the native select in User Settings.
- **`modules/settings-access.js`** decides which areas are offered (`settingsAreaIds`) and holds the project-settings rule (`canOpenProjectSettings`), shared with the desktop project menu. The checks sit at the openers, so every route passes them: `openProjectSettings` checks the permission, `openServerSettings` asks the administrator check that shows the gear button.
- Desktop is unchanged: each panel keeps its section list and close button, and Server Settings keeps its Cmd+K palette. `settings-nav.css` styles nothing above 768px.
- Overlays nest on a phone (the list under a panel), so `overlay-history.js` recognises the popstate caused by its own `history.back()` (`consumeOwnPopstate`) and does not read it as a back swipe.

`test/settings-nav.test.js` and `test/settings-route-permissions.test.js` pin the parity, the Back path, the More sheet contents and the permission checks.

## Server Connection Log

`handleConnection` and `handleDisconnection` (`lib/project-connection.js`) each log one `[connection]` journal line per browser socket: `[connection] connect: project=<slug> client=<id> user=<id|-> session=<localId|->` and `[connection] disconnect: ...` with the same fields plus `duration_s`. `client` is the per-connection label (`c-` and eight hex digits) made once and stored on the socket (`clientIdOf`, `lib/prompt-source.js`), so a connect and its disconnect share it and it matches the `client=` on a prompt-settle line. `user` is the internal user id; `session` is the session the socket is on at that moment. Every value passes `lib/log-field.js`. Never logged: the ws ticket, cookies, headers, tokens, the remote address, the username or the email. A tab that holds two sockets shows as two connect lines without a disconnect.

The same events keep a per-project open-socket count (`lib/open-sockets.js`), returned as `openSockets` (`{ "<slug>": <count> }`, projects with no open socket omitted) by `get_activity_diagnostics` (`clagentic-console --activity-diagnostics`).

## Client Connection Lifecycle

The browser keeps one WebSocket per tab (`lib/public/modules/app-connection.js`, tracked through `ws-ref.js`). `connect()` is single-flight: each call takes a new generation, cancels a pending reconnect timer and detaches the tracked socket, and an attempt still waiting for its ticket when a newer call starts neither opens nor registers a socket. Every handler of a socket checks that it is still the tracked one and returns otherwise, so a replaced socket never feeds `processMessage`. `resetClientState()` (reconnect, session switch, project switch) also calls `resetStreamState()` (`app-rendering.js`), so text buffered for drawing is dropped before the history replays and is never drawn in front of it.

## Team View

The icon-strip Team button opens `#team-view`, a main-panels view that takes the place of the chat pane (the same way project settings does) instead of a small popup in the `#info-panels` stack. It hosts sections; each section is one kind of agentic activity.

`lib/public/modules/team-view.js` owns the registry and the view:

```js
registerTeamSection({
  id: "my-section",            // unique; registering an id again replaces it
  title: "My Section",         // tab label
  render: function (container) { /* draw into container */ },
  isAvailable: function () { return true; },  // optional; false hides the section
});
```

- Sections are listed in registration order. One available section shows no tab strip; two or more show tabs, and the choice is kept while the view stays open.
- When no section is available the view shows an empty state instead of a blank body.
- A section calls `refreshTeamView()` after its data changes; it is a no-op while the view is closed. `openTeamView()` opens the view (a no-op on a phone viewport).
- The mobile Team tab calls `renderTeamSections(listEl)`, so a section registered once appears on desktop and phone with no per-surface code.
- A section registers from its own module and knows nothing of the others. Agent Teams (`team-panel.js`) is the first: it handles `team_state`, `team_member_update`, `team_task_update`, `team_message` and `team_gone`, opens the view on `team_state`, and is available while a team is active.

**Whose team, and which one a page shows.** A team belongs to the session whose agent made it, and a session has one team: a second one replaces the first. The five team messages, and the answer to `team_request_state`, go only to connections that may read that session, asked at each send, whether or not they have it on screen. A page shows one team, the newest running one its person may read. When that changes (a new team, an end, changed access) the connection gets the `team_state` of the team it is shown now, or `team_gone`; other updates reach it only for the team it is shown. A team ends by `TeamDelete`, by its `config.json` going missing, or at the liveness check once its session is gone; removing its project releases its watchers and timers. In os-users mode the console reads no team file, task file or transcript for a reported team, as those are the files of the account the agent runs as: the team is shown with its id as its name and no members. Ids and member lists are the agent's report: a member without a text id is left out, and an id that is not a plain file name gets no transcript tail.

## Background tasks and subagents

A session's live background tasks (a background command, a Monitor, a subagent, a workflow) are one state, `session.liveBackgroundTasks` (`lib/session-background-tasks.js`): `{ type, label, started, status }` per task id, fed by the SDK's `background_tasks_changed` and the Bash launch and notification fallback, cleared when the query ends. The idle reaper, the memory-reclaim notice and the tasks panel all read it. The panel is drawn from that state and never from the events that changed it: `lib/session-task-panel.js` sends every client of the session the whole current list as `background_tasks` after each change that alters it, and `sm.buildBackgroundTasksMessage` sends it to a client that starts viewing the session (a session switch and a reconnect), so a second client and a reconnecting one hold the same list as the first and a task that ended while no page was open is not in it. Only an agent with the `backgroundTasks` capability is told anything; a Codex session gets no message and no panel.

`stop_task {taskId}` calls `stopTask(taskId)` on the session's query handle and nothing else: the session keeps running. Ending the session is its own action, `stop_all_tasks`, which aborts it as `stop` does and is the only panel path that does. An agent without the capability has no per-task stop, so for it a stop request keeps ending the turn, as it did before the panel.

`list_subagents` and `get_subagent_messages` read a session's subagent transcripts through the query handle (`listSubagents`, `getSubagentMessages`; the worker answers over an IPC request/response pair, as the transcript files are its user's), or through the agent's adapter for a session with no live query. They apply the session-read rule, read only an id the session lists, and are read-only. `lib/project-team.js` keeps its file watches: the SDK reads are point-in-time and carry no change notification, so the live team activity (peer messages, current tool, liveness) still comes from tailing the per-teammate transcript files.

## Session MCP servers and extensibility

A live Claude session's MCP servers, plugins, output styles and hooks are controls of its query, reached through the query handle (`mcpServerStatus`, `reconnectMcpServer`, `toggleMcpServer`, `setMcpServers`, `reloadPlugins`, `reloadOutputStyles`, `outputStyles`, `setOutputStyle`, `readHooks`). `lib/yoke/adapters/claude-runtime-control.js` is the one table of them: the in-process handle runs a row on the SDK Query, the worker handle sends one `runtime_control` request and settles on the worker's `runtime_control_response` (rejected when the query ends first, like the subagent reads), and the worker runs the same row. Each row validates its arguments and shapes the SDK's answer where it is read: a server's configuration (arguments, environment, headers) never leaves the adapter; only its transport and an endpoint without credentials do. Hooks are read from the settings files the CLI loads (`claude-hooks-read.js`) by the process that owns them, so an OS-user session lists that user's own user-scope hooks; they are read-only. The controls run beside a turn and never end it.

The capabilities are `mcpRuntime` and `extensibility`, true for Claude and false for Codex, whose MCP is configuration-driven: a Codex session is answered "unsupported" without a trace and the client hides the tool. `lib/project-session-runtime.js` is the WS entry (`session_mcp_request`, `session_extensibility_request`). An answer is the whole current picture, sent to every client of the session after a change and to the asker alone after a read. Reading follows the session-read rule; changing is for the session's owner or an administrator, since an added server is a program the session runs. Servers the user adds are session-scoped: the console keeps that set per query (`lib/session-runtime-state.js`) and every add or remove sends the whole set to `setMcpServers`, which leaves servers from settings, plugins and the folder alone; a name a configured server already uses is refused. The plugin list and output style start from the session's init message and follow reloads and selections. An output style is selected with `applyFlagSettings`, so it applies to that session only and no settings file is written. The SDK's settings writer (`updateSettings`) accepts only `outputStyle` for the local file and `effortLevel` for the user file, so plugins cannot be enabled or disabled through it; the panel lists and reloads them. The client (`session-runtime-panel.js`) draws from the store and offers each half only for its capability.

## Key Design Decisions

| Decision | Rationale |
|---|---|
| Unix socket IPC | CLI ↔ daemon without burning an extra TCP port |
| Detached daemon | Server outlives the CLI; sessions keep running after `exit` |
| JSONL session storage | Append-only, crash-friendly, `cat`/`grep`-friendly |
| Vendor adapters under YOKE | Adding a new agent runtime is an adapter, not a refactor |
| Cross-vendor instruction merge | Switching Claude ↔ Codex doesn't lose project context |
| Codex via JSON-RPC stdio | Approval events and skills need real-time RPC, not exec mode |
| OS-level isolation (Linux) | Trust the kernel for user separation, not application code |
| Slug-based routing | Many projects, one port, predictable URLs |
| `0.0.0.0` + PIN | LAN access by default; use a tunnel for remote |

## Memory Limits (Linux / systemd)

The shipped `deploy/clagentic-console.service` unit carries percentage-based cgroup limits as a **documentation-only fallback**:

```
MemoryHigh=70%   # soft ceiling — kernel begins reclaiming early
MemoryMax=85%    # hard ceiling — triggers per-service OOM (systemd kills and restarts)
OOMPolicy=kill   # kill all cgroup members on OOM; systemd Restart=always handles the restart
```

**Never trust a systemd `%` memory directive inside a container (lr-c10f6d).** systemd resolves `MemoryHigh=70%` / `MemoryMax=85%` against the cgroup-visible MemTotal at the layer it runs — inside an LXC container that is the **host's** RAM, not the container's. Only userspace (via lxcfs) sees the container-true `/proc/meminfo`. On a 12G container behind a ~28G host, the applied cgroup ceiling silently resolved to `high=19.8G max=24.0G` — a "last line of defense" (OOMPolicy=kill) that could never fire before the kernel's host-level OOM killer wedged the whole box.

### Computed absolute defaults (lr-c10f6d)

Because of the above, the installer never relies on the unit file's `%` lines. On every `npm install -g @clagentic/console` (root required), `scripts/postinstall.js` (via `lib/memory-limits.js`) reads `/proc/meminfo` MemTotal directly in userspace and writes a systemd drop-in at `/etc/systemd/system/clagentic-console.service.d/memory-overrides.conf` with **absolute byte values**:

```
MemoryHigh = floor(60% of MemTotal)
MemoryMax  = floor(75% of MemTotal)
```

This is recomputed and rewritten unconditionally on every postinstall, so it tracks RAM changes without any operator action — reinstalling after a RAM upgrade is sufficient (no manual edit needed, unlike a stale absolute pin).

### Optional daemon.json overrides (lr-de07)

Operators who need to pin explicit byte or percentage values can add `memoryHigh` and/or `memoryMax` to `~/.clagentic/console/daemon.json`. An explicit override always takes precedence over the computed default above.

```json
{
  "memoryHigh": "6G",
  "memoryMax":  "8G"
}
```

Accepted formats: `NNN%` (whole number, 1–100) or `NG` / `NM` / `NK` / bare bytes. Note that a `%` value here resolves through the same systemd `%`-inside-a-container caveat as the shipped unit file — prefer an absolute value (`NG`/`NM`) for any container deployment.

**If you pinned an absolute override and added RAM:** update `memoryHigh` / `memoryMax` in `daemon.json` and re-run `npm install -g @clagentic/console` as root (or write the drop-in manually and run `systemctl daemon-reload`).

### Startup applied-ceiling sanity check (lr-c10f6d)

On every Linux startup, the daemon compares the *applied* cgroup `memory.max` (read from `/sys/fs/cgroup/system.slice/clagentic-console.service/memory.max`) against `/proc/meminfo` MemTotal. If the applied ceiling is `max` (unset) or `>=` the container's true RAM, the daemon emits a structured stderr WARN (`event: memory_ceiling_inoperative`, captured by journald) and a UI toast diagnostic ("memory ceiling exceeds container RAM — OOM protection inoperative"). This turns a silent miscalibration — the exact failure mode that caused this task — into a visible fault on any future host, even if the drop-in is stale, hand-edited, or was never applied.

### Bounded in-heap session history (lr-2ea2a7)

On-disk JSONL is the single source of truth for full session history. The in-heap `session.history` array is always a bounded TAIL window — for every session, including one that is actively processing (a long-running Ralph/crew loop). Prior to lr-2ea2a7, a session's `isProcessing` state exempted it from LRU eviction (`lib/sessions.js`) with no other cap on its heap history, so a multi-hour loop accumulated its entire event stream in memory — the root cause of repeated daemon OOM incidents.

Every append to `session.history` routes through `recordHistoryEntry()` (`lib/sessions.js`), which enforces `HISTORY_INMEM_MAX` (default 1000 entries) with hysteresis down to `HISTORY_INMEM_TRIM_TO` (default 800): once the heap array exceeds the cap, the oldest entries are trimmed and `session._historyBaseIndex` advances by the trimmed count. Absolute index (`_historyBaseIndex + heapOffset`) remains the wire/UI contract (`history_meta.total/from`, `load_more_history.before`, `messageUUIDs[].historyIndex`) — no wire-format change.

Operators can override the cap via `~/.clagentic/console/daemon.json`:

```json
{
  "historyInMemMax": 2000
}
```

`process_stats` (admin panel) reports per-session `{heapEntries, baseIndex}` and the top 5 sessions by heap footprint for diagnosing memory pressure without a heap snapshot.

**If you pinned an absolute override and added RAM:** update `memoryHigh` / `memoryMax` in `daemon.json` and re-run `npm install -g @clagentic/console` as root (or write the drop-in manually and run `systemctl daemon-reload`). Operators using the default percentage values need not do anything.

### MemoryHigh watermark log (lr-de07)

The daemon polls for MemoryHigh crossings (every 5 s) using either the cgroup v2 `memory.events high` counter (preferred) or process RSS vs. the resolved threshold (fallback). When a crossing is detected, a single structured log event is emitted to stderr (captured by journald):

```
[memory-limits] WARN memory_high_watermark {"event":"memory_high_watermark","source":"cgroup.memory.events","timestamp":"...","highCounter":1}
```

This signal feeds two independent consumers of `onCrossing` (`lib/daemon.js`), both wired to the same watermark crossing:

- **Pressure (lr-6b30, `lib/drain.js`)** — refuses new sessions and new query processes (`lib/new-work-gate.js`, consulted by `new_session` in `lib/project-sessions.js` and `startQuery` in `lib/sdk-bridge.js`) and broadcasts a `memory-pressure` diagnostic. It **never exits the daemon**: the memory belongs to the sessions' own child processes, which a restart cannot free, only kill. Existing sessions keep running and clients stay connected. When the watcher's `onRecovery` sees usage back below the threshold (5% hysteresis), new work is accepted again. `MemoryMax` and the kernel remain the hard backstop.
- **Graceful drain (`lib/drain.js`)** — entered by SIGUSR1/SIGUSR2 and by SIGTERM/SIGINT, never by memory crossings: refuses new WebSocket connections and new work, and exits once in-flight sessions complete or the bound forces exit. SIGUSR1/SIGUSR2 wait up to `drainTimeoutMs` (default 60 s). SIGTERM/SIGINT wait up to `sigtermDrainTimeoutMs` (daemon config, default 6000 ms, clamped to at most 8000 ms) so the wait plus `gracefulShutdown`'s own 10 s forced exit stays inside the unit's `TimeoutStopSec=20` (default 6 + 10 = 16 s, ceiling 8 + 10 = 18 s). A signal that arrives before the drain controller exists shuts down directly. When the bound expires with a query still running, the shutdown records the session as resumable through `lib/session-reclaim.js` (a running foreground query and any background agents), and the next startup posts the interrupted-work notice into that session.
- **In-process shedding (lr-5e70, `lib/memory-shed.js`)** — an immediate attempt to reduce RSS *before* drain's slower shutdown path completes. Runs first, synchronously, inside the same `onCrossing` callback.

### In-process memory shedding (lr-5e70)

`shedMemory()` (`lib/memory-shed.js`) runs a shedding pass across every open project (`relay.forEachProject`, `lib/server.js`):

1. **Retrim every loaded session's history** to `HISTORY_INMEM_TRIM_TO` via `sm.retrimHistory()` — including the actively-viewed and `isProcessing` sessions, which the lr-2ea2a7 bounded-tail cap makes safe to trim unconditionally (disk remains the full source of truth; a later `load_more_history` scroll-up still serves older content from disk).
2. **Force-evict loaded sessions beyond the normal LRU limit** down to a pressure limit (`LRU_HISTORY_LIMIT / 2`) via `sm.forceEvictToLimit()` (`lib/sessions.js`) — more aggressive than the routine one-at-a-time post-load eviction (`_lruEvictIfNeeded`), since a shedding pass may need to unload many sessions at once. Still never evicts the actively-viewed session or an `isProcessing` session — same invariant as the routine LRU path.
3. **Drop rebuildable caches.** Currently: `lib/server-skills.js`'s `skillsCache` (TTL-cached skills.sh proxy responses — any dropped entry just re-fetches on next request). Other module-level caches surveyed during this task (`lib/pages.js` template cache, `lib/daemon-projects.js` worktree registries, `lib/smtp.js` OTP store, `lib/store.js` queues, `lib/user-presence.js` presence store) were left alone: each holds state that is either short-lived by design or not safely re-derivable without a live client round-trip, unlike the skills proxy cache.
4. **Emit a UI diagnostic** (`type: "diagnostic", source: "memory"`) to every project's connected clients — the same session-independent `ctx.send()` delivery path settings-preflight diagnostics already use — with before/after RSS and counts of what was shed, so operators see pressure in the Diagnostics panel, not just journald.
5. **Emit a structured `memory_shed` log event** to stderr (`beforeBytes`, `afterBytes`, `sessionsTrimmed`, `sessionsEvicted`, `cachesDropped`).
6. **Rate-limited to at most one pass per 60 s** — the watermark watcher's RSS-based strategy B can re-fire on hysteresis, and a shedding pass should not run back-to-back.

Shedding and pressure are independent: a shedding pass that fails, throws, or is rate-limited never blocks pressure from entering, and pressure entering never skips a shedding attempt.

### Post-hardening consolidation audit (lr-b6fa)

Fourth and final leg of the OOM-hardening chain (lr-2ea2a7 -> lr-c10f6d -> lr-5e70 -> lr-b6fa): an audit of every lazy-load/LRU/pagination mechanism added since the Clay fork, checking whether the bounded-history hardening above superseded any of it. Verdicts, one line each:

- **Lazy history load, tail-window replay, scroll-up pagination** (`loadSessionHistory`, `replayHistory`, `load_more_history`) — KEEP (operator directive): fixes full-history scroll on resume, load-bearing for memory; Fix A bounds it, does not replace it.
- **`findLastTurnStart` / `findTurnBoundary` / `extendWindowForVisibility`** (lr-c24b yield guarantees) — KEEP: boundary math re-verified against `_historyBaseIndex` translation post-Fix-A (`load_more_history` in `lib/project-sessions.js` correctly branches heap-relative vs. disk-absolute around `baseIndex`); still the only mechanism preventing all-invisible-yield pages.
- **`_historyPersistedLength` / `historyMatchesDisk`** (lr-f940 N1) — KEEP: Fix A redefined the counter as an absolute on-disk count instead of heap length, but the single-helper length-mismatch invariant (rewind trim, fork wholesale assign) is exactly what the lr-f940 regression suite (`test/session-meta-only-save-loaded-lr-f940.test.js`) still asserts; no simplification found that preserves the guarantee.
- **`LRU_HISTORY_LIMIT` (=50) session-count budget** — KEEP, number unchanged: worst case is now bounded (50 x `HISTORY_INMEM_MAX` instead of unbounded), and lr-5e70's `forceEvictToLimit()` added a second live consumer (`PRESSURE_LRU_FRACTION` halves it under memory pressure) — the budget is more load-bearing after Fix C than before, not less.
- **Sticky-bottom quiet-window timer chain + ResizeObserver** (`lib/public/modules/app-rendering.js`) — KEEP: frontend UI concern, not memory/heap machinery; already minimal (one container-level observer, two timers) after a documented earlier fix for a per-child-observer callback storm; nothing in the Fix A/B/C chain touches it.
- **Search paths** (`searchSessions`, `searchSessionContent`) — already cut by Fix A itself: both stream `readSessionHistoryFromDisk()` with zero heap/LRU retention; audited for residue of the pre-Fix-A `loadSessionHistory()`-based implementation and found none.

No code deletions resulted from this pass — every candidate is either already-consolidated (search paths, eviction helper de-duplication) or independently justified as still load-bearing. Two gaps outside this audit's no-behavior-change scope were surfaced and left for lr-efd60f: `/api/palette/search` (`lib/server-palette.js` -> `lib/session-search.js`) reads `session.history` without a `loadSessionHistory()` call, so palette search is silently incomplete for lazy/unloaded sessions; and `session.messageUUIDs` is never trimmed or cleared on LRU eviction (unlike `session.history`), so it can hold a full-conversation array in heap indefinitely for a session that gets reloaded and evicted repeatedly.

## Context meter (lr-3af675)

The context-window meter (header bar, context panel, popover, and the
Plan-approval "Clear context" label) is **vendor-first**: it never derives a
context-window size from a model name. Each provider reports its own window,
and that report is the only source ever trusted.

- **Claude.** `modelUsage.contextWindow` (sent on every `result` message) and
  `getContextUsage()`'s `maxTokens` (the SDK's own rich breakdown, fetched
  fire-and-forget at the end of a turn — see `lib/sdk-message-processor.js`)
  are both vendor-reported and already reflect any active beta (e.g.
  `context-1m`).
- **Codex.** `modelUsage[model].contextWindow` is sourced from
  `ThreadTokenUsage.modelContextWindow`, delivered on the
  `thread/tokenUsage/updated` notification (`lib/yoke/adapters/codex.js`) —
  schema-verified via `codex app-server generate-json-schema` (codex-cli
  0.124.0). There is no `model_context_window` field on `turn/started` or
  `turn/completed`; that was a research hypothesis from a degraded tier,
  not a real field (lr-872f94). Until the app-server reports a window for
  the session (e.g. before the first `thread/tokenUsage/updated`), the
  meter renders the indeterminate state, same as any other vendor that
  hasn't reported yet.

`lib/public/modules/app-panels.js`'s `resolveContextWindow(vendorWindow)` is
a pure validator — it returns the vendor value unchanged when it is a
positive number, and `0` ("unknown") otherwise. There is no fallback table
and no guessed default: **a resumed session before its first completed turn,
or a daemon restart, is expected to show a blank/indeterminate meter, not a
fabricated `0 / 200K · 0%`.** `getEffectiveContextFill()` is the single
`{used, win}` pair every meter surface reads from, so the header bar,
context panel, popover, and the `tools.js` clear-context label can never
disagree with each other.

Context fill counts all three of Anthropic's (disjoint) usage fields —
`input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`
— since all three occupy the window; omitting `cache_creation_input_tokens`
under-reports fill on cache-write-heavy turns.

On compaction, the daemon re-reads vendor usage and pushes a fresh
`context_usage` message the moment the provider reports the turn as no
longer compacting (see the `status` handler in
`lib/sdk-message-processor.js`) — the meter does not wait for the next
turn's `result` event to reflect the provider's post-compaction accounting.

### Live Codex figure (lr-0087f7)

While a Codex turn runs, each `thread/tokenUsage/updated` also yields a
`context_live` yoke event (`lib/yoke/adapters/codex.js`) carrying the same
input-token figure the turn-end result will report and the vendor's own
`modelContextWindow` only when it is positive. `lib/sdk-message-processor.js`
passes it to a per-session trailing-edge throttle (`lib/live-context.js`):
the first figure of a window starts a timer, later ones replace the pending
figure, and the timer sends the newest as a `context_live` message with
`sendToSession` (live only, never recorded). One constant,
`LIVE_CONTEXT_INTERVAL_MS` (2000 ms), sets the cadence, so a session sends at
most one per interval. The pending push is cancelled when the turn's `result`
is processed (before any early return in that handler) and when the query
ends. The browser handler (`app-messages.js` -> `applyLiveContext` in
`app-panels.js`) writes the same `contextData` the result writes, so the
header meter, context panel and clear-context label agree; it is ignored
during history replay, and a missing or non-positive window leaves the window
unknown. **The turn-end `result` figure remains authoritative** and overwrites
the live one. Codex only: the Claude meter is unchanged (it moves at the
turn's result and on the post-turn `getContextUsage()` read).

### The getContextUsage() dependency (lr-be51e4)

The Claude window size and the rich popover data come only from the SDK's
`query.getContextUsage()`. That method is **not documented upstream**: it
appears in the installed package's type declarations but in no public
Anthropic documentation, so an SDK upgrade can change or drop it without
notice.

- **Fields depended on.** `maxTokens` (the window; the one field a result
  needs to be usable), `totalTokens`, `percentage`, `model`, `categories`,
  `messageBreakdown`, `memoryFiles`, `isAutoCompactEnabled`,
  `autoCompactThreshold`. The list is one constant,
  `CONTEXT_USAGE_FIELDS` in `lib/public/context-usage-shape.js`, read by the
  daemon validator, the browser renderers and the canary.
- **Degradation.** `lib/context-usage.js` judges every result before the
  daemon stores it as `session.lastContextUsage` or sends it as a
  `context_usage` message: the turn-result and post-compaction reads in
  `lib/sdk-message-processor.js`, and the OS-user worker path
  (`lib/yoke/adapters/claude-worker.js` sends, `lib/sdk-bridge.js` receives).
  A call that is absent, throws, rejects, or resolves without a positive
  finite `maxTokens` is dropped: the last good value stays, nothing is sent,
  and the meter shows the unknown state above. A drifted shape (a missing or
  wrong-typed field, other than the two the SDK declares optional) logs one
  line per session naming the fields; it never raises a user-facing error. The
  browser renders only the sections that arrived in their declared type, and
  takes fill and window from `totalTokens` and `maxTokens`.
- **Canary.** `test/context-usage-sdk-canary.test.js` reads the installed SDK
  package's declared types file, resolved through the package, and fails,
  naming the SDK version and each missing member, when `getContextUsage` or one
  of the fields above is no longer declared. Its negative rows run the same
  check over a modified copy of the declaration.
- **Rejected alternatives** (reasons in lr-be51e4). The statusline JSON
  contract: it targets a statusline subprocess whose stdout is a display
  string, with no return channel to an in-process embedder, and its payload
  carries no categories, memory files or message breakdown. A model-to-window
  table or default window: deleted by operator decision in lr-3af675; a guessed
  window is worse than an honest blank.

### Compaction signals

- **Compacting state.** The `compacting` event (`active` true then false, from
  the vendor's status) sets `session.compacting`, and `mapSessionForClient`
  carries it as `compacting` on the session list entry; the daemon rebroadcasts
  the list on each change. The session view shows a header chip and the sidebar
  a badge for exactly that span. The `compact_boundary` notice names only the
  trigger the vendor reports (manual or automatic); any other value is left
  unnamed.
- **Nearing compaction.** `lib/public/modules/compaction-state.js` marks the
  meter as nearing compaction when `getContextUsage` reports
  `isAutoCompactEnabled` and an `autoCompactThreshold` and usage is at or above
  90 percent of that threshold. No threshold or window is hardcoded; absent or
  disabled, the state is hidden.
- **Idle compaction.** `lib/idle-compaction-setting.js` reads and writes the
  `idleCompaction` key of the Claude user settings file, the file the CLI reads.
  It writes `false` or removes the key and never writes `true`, which the SDK
  documents as not turning idle compaction on. Other keys are preserved, the
  write is a temp file and rename that keeps the file mode, a missing file is
  the default, and an unparseable file is reported and left untouched. It acts
  on the requesting account's own file (a child process under that account's
  uid under OS-level isolation); without isolation the one shared file may be
  changed by an administrator only. Claude only.

## Custom emoji icons (lr-a68f)

Projects can use uploaded images as icons instead of Unicode emoji. The icon value stored in `config.projects[].icon` is a `:slug:` sentinel string (pattern `^:[a-z0-9_-]{1,64}:$`) when a custom image is selected.

### Server routes (`lib/server-settings.js`)

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/custom-emoji` | none | List all uploads: `[{slug, url}]` |
| `POST` | `/api/custom-emoji/:slug` | required | Upload image (PNG/JPEG/GIF/WebP, max 512 KB); replaces an existing slug. With `?create=1` an existing slug is refused (409) and left unchanged |
| `GET` | `/api/custom-emoji/:slug` | none | Serve image bytes with immutable `Cache-Control` |
| `DELETE` | `/api/custom-emoji/:slug` | required | Remove an uploaded image |

All routes validate the slug against `/^[a-z0-9_-]{1,64}$/` before any filesystem operation. The POST handler uses magic-byte detection (same pattern as the avatar handler) to determine the file extension; `safePath()` is used as defence-in-depth on GET and DELETE where the file already exists.

### Storage

`CONFIG_DIR/custom-emoji/{slug}.{ext}` where `CONFIG_DIR = ~/.clagentic/console/` (migrated path per lr-12d0). Files are written with `0o644` permissions.

### Frontend render path (`lib/public/modules/project-icon.js`)

`renderProjectIcon(iconStr, el, parseEmojisFn)` is the single shared helper. It:

- Calls `isCustomIcon(iconStr)` (tests `^:[a-z0-9_-]{1,64}:$`).
- If true: creates `<img src="/api/custom-emoji/{slug}" class="project-emoji-img">` via DOM API (no innerHTML).
- Otherwise: sets `el.textContent = iconStr` and calls `parseEmojisFn(el)`.

The helper is wired into every icon render site: `sidebar-projects.js`, `app-home-hub.js`, `project-settings.js`, `sidebar-mobile.js`, `project-switcher.js`, and `app-projects.js` (title bar + input indicator).

### XSS fix

`app-home-hub.js` previously interpolated `proj.icon` directly into `innerHTML`. That site now uses DOM API with `renderProjectIcon`, eliminating the stored-XSS vector.

## Effective external protocol vs. daemon-internal TLS (lr-20e71c)

`tlsOptions` (`lib/daemon.js`) means one specific thing: the daemon itself is
terminating TLS from a cert under `CONFIG_DIR/certs`. It says nothing about
whether the console is actually reached over HTTPS — a deployment fronted by
a reverse proxy (e.g. Caddy) that terminates TLS and forwards plain HTTP to
the daemon is genuinely HTTPS, but `tlsOptions` is correctly `null` there.

`lib/effective-protocol.js`'s `resolveEffectiveProtocol()` is the single
source of truth for the protocol a client actually reached the daemon over,
kept deliberately separate from `tlsOptions`. It resolves one of three
states:

- **`direct`** — the daemon terminates TLS itself (`tlsOptions` set).
- **`proxy`** — no local TLS, but the operator has declared this deployment
  sits behind a trusted proxy (`config.trustedProxy: true` in `daemon.json`)
  and the request carried `X-Forwarded-Proto: https`.
- **`disabled`** — genuinely unencrypted. Stays visibly distinct from the
  other two states rather than being papered over.

`X-Forwarded-Proto` is never trusted unconditionally — an unauthenticated
client could otherwise spoof an "Enabled" readout over what is really plain
HTTP. It is only consulted when `trustedProxy` is set. `lib/server.js`
resolves the effective protocol once per WebSocket connection, at upgrade
time (where `req.headers` is still in scope), and attaches it to
`ws._clagenticEffectiveProtocol`; `lib/project-sessions-daemon.js`'s `get_daemon_config`
handler passes it through to `onGetDaemonConfig()`, which folds it into the
`tlsEffective`/`tlsState` fields on top of the still-accurate `tls` field.

The System Settings HTTPS badge (`lib/public/modules/server-settings.js`)
renders `tlsState` as three visibly distinct states — Enabled / Enabled
(proxy) / Disabled — and stays read-only; this is a readout, not a control.

**Trade-off:** the trust boundary is a single operator-declared boolean
(`trustedProxy`), not a per-proxy IP/CIDR allowlist. An operator who
declares `trustedProxy: true` without actually sitting behind a proxy — or
whose proxy is reachable directly, bypassing it — reopens the spoofing
surface this fix closes. Declaring `trustedProxy: true` is only safe when
the daemon's port is not reachable except through the trusted proxy (e.g.
bound to localhost, or firewalled). This mirrors the trust model of
`X-Forwarded-For`-consuming software generally (nginx `real_ip`, Express
`trust proxy`) rather than inventing a new one.

`lib/client-address.js` answers the client address and locality of a request
for the login, OTP and recovery rate limits, their audit records, and
`ws._clagenticLocal`. With `trustedProxy` set, the address is the
`X-Forwarded-For` value only when it is a single valid IP; a multi-valued,
invalid or absent header falls back to the peer address, never a chosen hop.
Without `trustedProxy` the peer address is used. A connection is local only
when the peer is loopback and none of `X-Forwarded-For`, `Forwarded` or
`X-Real-IP` is present, whatever `trustedProxy` says.

## Build-adoption diagnostic (lr-e85fec)

Installing a new build (`npm install -g @clagentic/console`) never restarts a
running daemon — restart timing is the operator's decision, never an
automation's (see the Memory Limits section above and lr-d22a: killing
sessions out from under an operator is worse than serving old code a while
longer). Before lr-e85fec, that correct restraint had no counterpart: nothing
in the product told the operator a newer build was sitting on disk unused.
lr-22e8 (June 2026) added a stale-inode/journald WARN, but a detector with no
attached actuator does not close the gap — the warning could fire for days
before anyone thought to check `journalctl`, during which every merged fix is
silently inert.

**Why not fully automatic, session-preserving adoption (hot-reload):**
investigated and rejected as infeasible in this codebase, not skipped. A
session's live state — `queryInstance`/child processes (YOKE adapters),
open WebSocket connections, terminal PTYs (`lib/terminal-manager.js`),
in-flight tool-approval promises (`pendingPermissions`) — are live JS objects
and OS handles inside *this* process's heap; Node's `require()` cache has no
supported unload/reload primitive. The only re-exec path that exists today
(`spawnAndRestart()`, used by the "Restart" admin action and update-and-
restart) already demonstrates this: it tears down every project via
`shutdownProjects()` before spawning the replacement process. Making a re-exec
survive a live tool call or open terminal would need mid-turn checkpoint/
restore — lr-0287's Tier 2, explicitly out of scope in that task's own
description and not built.

**What ships instead — detector with an attached actuator, not a bigger
detector:**

1. **Adopted, stale or inconclusive** (`lib/build-identity.js`). The process
   records two things at startup, before it requires anything else from
   `lib/`: the sha in `lib/build-sha.json` and a content hash of every file
   under `lib/` plus `package.json`. "Adopted" means the installed build has
   the same sha *and* the same content hash. A different sha, or the same sha
   over different files, is stale (both shas are reported). A missing piece on
   either side (no embedded sha in a checkout that never ran `npm pack`, an
   unreadable installed tree) is inconclusive, with the reason; it is never
   guessed into stale or adopted. The hash re-reads only files whose inode,
   size or mtime changed, so a check costs a directory walk.

   The kernel's `(deleted)` mapping marker (`checkStaleInodes()`) is **not**
   part of that verdict. The daemon keeps its native module
   (`@lydell/node-pty`'s `pty.node`) mapped from the install directory, so any
   reinstall, including an identical one (`install:local-test`, a post-merge
   reinstall), unlinks the inode the process maps and the marker appears and
   never clears. Before this, that made the periodic "serving STALE code"
   warning fire once a minute for as long as the process lived, after an
   install that changed nothing the process runs. `get_build_status` still
   reports `staleInodes` for diagnosis.
2. **Confirm a stale verdict** (`lib/build-monitor.js`). A check runs every 60
   seconds (`CLAGENTIC_CONSOLE_BUILD_CHECK_MS`). A stale verdict is confirmed
   only after the same installed build is seen on two consecutive checks, so a
   check that lands in the middle of an install never offers a half-written
   build. An inconclusive check breaks an unconfirmed streak but leaves a
   confirmed verdict alone. An adopted verdict clears it. The monitor owns the
   journal: a warning when a verdict is first confirmed, then a reminder every
   30 stale checks, from its own counter. It knows nothing about the UI.
3. **The offer** (`lib/build-update-standing.js`, `lib/build-update-offer.js`,
   `lib/build-changes.js`). After every check the daemon calls
   `reconcile(confirmedStale)`, which derives the desired offer from the
   current confirmed verdict and changes only the difference from what clients
   were last shown: show, refresh in place, or retract. It is idempotent, and
   "nothing changed" compares a small summary (offer key and change-list
   status), recorded only after the broadcast succeeded. The offer is a
   `build_update_offer` notification carrying the two shas and the commits
   between them (`git log loaded..installed`) where history is readable: the
   package directory if it is a checkout, or the repository named by
   `buildSourceRepo` in `daemon.json`. The offer is shown at once with the list
   marked unavailable; the read is cached per loaded:installed pair, one in
   flight at a time, and fills the offer in when it finishes (the core replaces
   the offer under its one tag). A failed
   read caches its reason and is retried at most once per reminder interval. A
   finished read reconciles against the latest verdict, so a result for a
   build that is no longer stale cannot restore an offer. A client that
   connects is sent the held offer in its notification list, and drops a
   diagnostics entry whose offer is no longer listed. The offer carries no
   session content or restart token, and only the admins are sent it (the
   type's audience).

   A package install (`npm install -g`, including `install:local-test`) has no
   `.git` in its package directory, so the change list stays unavailable until
   `buildSourceRepo` names the checkout; the card says so. The confirmation card
   shows the sessions a restart ends as a count line with an expand control
   (`lib/public/modules/build-update-sessions.js`): expanded, the list scrolls in
   a height-bounded region, and the action buttons are siblings of that region,
   never inside it, so they stay reachable at any session count.

   The offer is a system notification (`build_update_offer`, registered in
   `lib/notify/types.js`; raised by `lib/build-update-notify.js`). The core
   collapses every emit of it (the standing reconcile, a repeat) into one
   push, and `resolve()` closes it on the phone when the build is adopted or
   the operator declines it. The notify bridge mirrors it into the activity
   feed as one Needs-you item for the admins (`lib/activity-feed/`), so it is
   a row of the Activity tray on every device (`lib/public/modules/build-offer.js`
   draws its Restart and Decline). It never pops up. A refresh of the offer
   (the change list arriving) replaces the item in place. Decline is its own
   message, `build_update_decline` (admin only): the daemon withdraws the
   item for every admin and the standing offer stays quiet for the cooldown
   (default one hour, `CLAGENTIC_CONSOLE_BUILD_NOTICE_COOLDOWN_MS`) unless a
   different build is installed; a reload or another device sees what the
   snapshot holds, so the offer stays gone with no browser-side memory. Push
   is unchanged: the offer's push follows the user's system push preference.
   The item does not survive a daemon restart (the type is `ephemeral`). The
   restart confirmation (`confirm_build_update_restart`) is a diagnostic
   answering the operator's own click, not a feed item: it carries the
   one-use token and session titles, which must reach the requester alone,
   and the page holds it as the offer row's confirm step.
4. **A restart takes two operator clicks** (`lib/build-update-restart.js`,
   `restart_for_build_update` in `lib/project-sessions-daemon.js`, admin only). The
   first click sends `restart_for_build_update` with no token and gets back an
   offer (the client sets a `requestId` on every request; the daemon echoes it
   unchanged in `restart_for_build_update_result`, and a client settles only
   the pending slot with the matching `requestId`) that adds what a restart
   now would end: every live session (one with
   a running agent process) and each background agent it still tracks, read
   from `session.activeTaskToolIds` through one helper in
   `lib/build-update-offer.js`. The offer carries a one-use token. "Restart
   now" sends the token back; "Not now" closes the offer. The restart is
   scheduled whenever the token is known, unexpired and unspent: the card is
   the explicit consent and states that the restart also ends any session or
   turn that starts before it happens, so a changed session set never refuses
   the click (the daemon journals one line naming what changed). An unknown or
   expired token gets a fresh offer. The restart then fires at once, with no wait:
   the confirm card already names what it ends. The offer is withdrawn
   from every client and replaced by one `persistent` diagnostic (source
   `build-update-restart`) that has no timer; any further request, from any tab,
   gets that state back and never a new offer or a second restart. Nothing times a restart, schedules one, or fires one as a side
   effect of install or merge, and no crew agent restarts the service.
5. **`verify:installed-build`** asks the daemon for its verdict
   (`clagentic-console --process-build-status`) and reports exactly one of
   adopted, stale (with both shas, exit 1) or inconclusive (with the reason,
   exit 0, never read as verified). An identical reinstall over a running
   daemon is adopted.

### Restart under a supervisor

When systemd (or another supervisor that sets `INVOCATION_ID` or
`NOTIFY_SOCKET`) owns the daemon, a restart is an exit with code 120
(`RESTART_EXIT_CODE`, `lib/supervisor.js`) and nothing else: no replacement is
spawned. The unit restarts the daemon (`Restart=always`), and with
`KillMode=mixed` it kills every other process in the cgroup when the main
process exits, so a self-spawned replacement was always killed and the restart
worked only because the unit started another one. An unsupervised daemon (the
CLI's detached start, dev mode) still spawns its replacement and exits 120.
Every daemon the CLI or a restart starts itself gets an environment without
those two variables, so a CLI run from inside a service does not make its
daemon believe it is supervised.

Shutdown (`shutdownProjects` in `lib/daemon.js`) clears every worktree rescan
timer before it destroys a project (`stopWorktreeRescans`,
`lib/daemon-projects.js`), and a rescan or worktree registration that still
arrives after that does nothing.

## See Also

- [MODULE_MAP.md](./MODULE_MAP.md) — where every module lives and what it owns
- [CODEX-INTEGRATION.md](./CODEX-INTEGRATION.md) — Codex-specific patterns and gotchas
- [MCP-IMPLEMENTATION.md](./MCP-IMPLEMENTATION.md) — MCP server architecture (local + bridged)
- [NO-GOD-OBJECTS.md](./NO-GOD-OBJECTS.md) — module size principles
- [STATE_CONVENTIONS.md](./STATE_CONVENTIONS.md) — state management rules

**Auth classification and the effective runtime environment.** The auth probes (`checkClaudeAuth` in `lib/yoke/auth-checks.js`, reached through `yoke.checkAuth(overlay)`) and the provider message (`providerAuthFailure` in `lib/vendor-auth.js`) read the composed environment of the runtime (`runtimeEnv.composeRuntimeEnv(process.env, overlay)`, the same call the spawn makes), never the daemon's `process.env` alone. `sdk-bridge.js` builds it per session (`getEffectiveRuntimeEnv`). When the environment selects Bedrock, Vertex or Foundry (`providerCredentials.configuredProvider`) and the agent owns that credential group, an auth-like error is reported as the provider's credentials failing and no login is offered. The Claude user settings file wins over a Settings value for the same name, so the environment editors are sent `shadowedKeys` (`lib/claude-settings-env.js`). [CLOUD-PROVIDER-AUTH.md](./CLOUD-PROVIDER-AUTH.md) is the administrator-facing description.
