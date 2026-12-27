# External Triggers — Agent Guide

Clagentic: Console watches a directory for JSON trigger files. Any process or
agent running on the same machine can drop a file there to either **spawn a new
session** or **inject a message into a live session**. This document is the
authoritative reference for agents writing trigger files.

## Drop directory

```
~/.clagentic/console/external-triggers/
```

The legacy path `~/.clagentic/external-triggers/` is kept as a symlink to the
above. Use the canonical path.

A real folder at the legacy path has its files brought over, and is replaced by
the symlink once all of them are under the canonical path. In os-users mode
(`osUsers`) a file is brought over only when it and its folder belong to the
console's account or root and neither can be written by group or others, and it
is not a symbolic link. Any other file is not carried out: it stays where it is,
the folder stays a folder, and the console log names the file. Read it, and copy
it into the canonical directory if you want it carried out.

## How it works

1. Write a valid JSON file to the drop directory (name it anything, must end
   in `.json`).
2. The daemon picks it up within milliseconds (inotify watcher) or within 30
   seconds at most (polling backstop).
3. On success the file is moved to `processed/` inside the same directory.
4. A file for a project the console does not have at that moment (the daemon
   is still starting, or a worktree has not been picked up yet) is left in place
   and tried again at later scans.

## Schema

### Spawn a new session (v1 or v2 without `sessionId`)

```json
{
  "version": 2,
  "id": "my-trigger-unique-id",
  "projectSlug": "my-project",
  "initialPrompt": "Pick up where we left off on task lr-1234.",
  "contextNote": "Resuming work",
  "cwd": "/workspace/my-project",
  "createdAt": "2026-06-13T15:00:00Z",
  "user": "my-username"
}
```

`user` is required in os-users mode; see [Whose session](#whose-session).

### Inject into a live session (v2 with `sessionId`)

```json
{
  "version": 2,
  "id": "my-trigger-unique-id",
  "projectSlug": "my-project",
  "sessionId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "initialPrompt": "The build passed. Continue with step 3.",
  "createdAt": "2026-06-13T15:00:00Z"
}
```

## Field reference

| Field | Required | Description |
|---|---|---|
| `version` | yes | `1` or `2`. Use `2`. |
| `id` | yes | Unique string. Used for dedup and archive filename, so it must be a plain file name: no path separator or NUL, not `.` or `..`, and at most 255 bytes (UTF-8) with `.json` appended. Use a slug + timestamp or UUID. |
| `projectSlug` | yes | **The registered project slug** — see critical note below. |
| `initialPrompt` | yes | The message text to send. For a spawn, this is the opening user message. For an inject, it is pushed into the live session as a new user turn. |
| `sessionId` | v2 only, optional | The `cliSessionId` of the target session. Find it in the session's JSONL file under `~/.clagentic/console/sessions/`. When present, injects into that session instead of spawning. |
| `contextNote` | optional | Human-readable label shown in the session title for spawned sessions. Ignored on inject. |
| `cwd` | optional | Working directory for spawned sessions. Ignored on inject. |
| `user` | spawn only; required in os-users mode | The console username the new session belongs to. Not allowed together with `sessionId`. See [Whose session](#whose-session). |
| `from` | optional | Name of the sender, shown in the chat and published in the per-message sender record. Self-reported. |
| `fromSession` | optional | The sending session's id at its own vendor. Stored with the sender and published in the per-message sender record (see architecture.md, "Integrating other tools"). |
| `createdAt` | optional | ISO timestamp. The file's age for expiry; without it the file's modification time is used. |

A spawned session starts in the server setting "Mode for sessions opened by the
CLI or a trigger" (Accept edits unless an admin changed it). A trigger file
cannot name a mode; a field `permissionMode` in it is ignored. The CLI's
`open-session --permission-mode` can, see
[PERMISSION-SETTINGS.md](./PERMISSION-SETTINGS.md).

## Whose session

A spawned session belongs to the user that `user` names, from its first turn. In
os-users mode its agent runs as that user's Linux account, which is given the
project's folder before the agent starts when the user has access, and a file that names
no user opens nothing. A console without os-users mode takes a file with or
without `user`. No project owner or administrator is assumed for a file that
names nobody.

The file is archived with a `refused` result, and no session is made, when:

- it names nobody in os-users mode;
- `user` is not a non-empty string, or names no console user (a console with one
  user has nobody to name);
- the user has no access to the project, or, in os-users mode, no Linux account;
- it gives both `sessionId` and `user`: a session keeps its own owner.

When the user's account or access cannot be looked up for a moment, the file is
not refused: it stays in the drop dir, no session is made, and a later scan
carries it out.

In os-users mode nothing starts for an existing session that belongs to no user,
so an inject into one is `refused`. An administrator can take such a session over
by writing into it in the console, after which injects run as that
administrator. At start the console log names the pending files that name no user.

## Critical: `projectSlug` is NOT a path encoding

`projectSlug` must be the **registered slug** from the daemon's project list —
the short name the daemon uses internally, not a filesystem path or an encoded
path.

**Wrong:**
```
"-workspace-clagentic-relay"   // path encoding — REJECTED
"/workspace/clagentic-relay"   // absolute path — REJECTED
```

**Right:**
```
"clagentic-relay"              // registered slug — accepted
```

To find the correct slug: look at the session JSONL files under
`~/.clagentic/console/sessions/`. The directory name one level above the JSONL
file is the encoded path; the slug is the bare name visible in the daemon log
(`[server] Adding project: clagentic-relay → /workspace/clagentic-relay`) or
in `~/.clagentic/console/daemon.json` under `projects[].slug`, or by running:

```bash
grep '"slug"' ~/.clagentic/console/daemon.json
```

## Finding `sessionId` for an inject

The `sessionId` is the `cliSessionId` field in the session JSONL file, not the
filename and not the `localId`. Example:

```bash
grep -m1 '"cliSessionId"' \
  ~/.clagentic/console/sessions/-workspace-my-project/<session-id>.jsonl
```

That value is what goes in the trigger's `sessionId` field.

## Retry and failure behaviour

- **Refused turn** (the console says why, as it does in the session): the file
  stays and the next scan tries it again when time can lift the reason (limit of
  active sessions, memory pressure); otherwise it is archived with `refused`.
- **Spawn failure** (`startQuery` fails): the new session is removed. When trying
  again can help, the file stays until the daemon restarts; otherwise it is
  archived with an `error` result.
- **Inject — session not found**: the trigger is archived with a `not-found`
  result and not retried.
- **Inject — session found, delivery fails**: the trigger stays in the drop dir
  and is not retried until the daemon restarts (no rapid retry loop).
- **Unknown `projectSlug`**: the trigger stays in the drop dir with one log
  warning, and is delivered once a project with that slug exists. A mistyped
  slug never matches: drop a corrected file.
- **Expiry**: a file still in the drop dir 7 days after `createdAt` is moved to
  `expired/`.

## Checking daemon logs

```bash
journalctl -u clagentic-console -n 100 | grep external-trigger
```

Key log lines:

| Log | Meaning |
|---|---|
| `Trigger <id> delivered` | Inject succeeded |
| `Trigger <id> not-found: <reason>` | No session with that `sessionId` — archived, not retried |
| `Unknown projectSlug '<slug>' ... held` | No such project yet — logged once; fix the slug if it is mistyped |
| `Invalid trigger <file>: <reason>` | Schema validation failed |
| `Trigger <id> opened` | Spawn succeeded |

`delivered` for an input pushed behind a running turn means the agent still has to take it. If that turn ends first, the target session says so and `list-outbound` shows the call as `not-taken`; the console does not send it again. A sender that is a session of the console is told by a notice; a trigger file is not. See [Delivery semantics](./AGENT-GUIDE.md#delivery-semantics).
